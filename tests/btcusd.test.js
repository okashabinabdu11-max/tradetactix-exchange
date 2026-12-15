import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, INTERVAL_MS, pressure, paramsFor, PARAMS } from '../src/lib/signals.js';
import { marketOf, moveText, moveUnits, MARKET_LIST } from '../src/lib/markets.js';
import { normalizeKraken, normalizeCoinbase, joinCandles, fetchBitcoinCandles } from '../api/_lib/candles.js';
import candlesHandler from '../api/candles.js';
import { signalKey, gateSignal } from '../api/_lib/gate.js';
import { alertMessage } from '../api/_lib/telegram.js';
import { nextEvent, eventMessage } from '../api/_lib/tracker.js';
import { tradeView } from '../api/_lib/tradeView.js';
import { weeklyMessage, dailyMessage } from '../api/_lib/reports.js';

// Synthetic candles for testing the rules only. They are never shown in the app.
const SAT = Date.UTC(2026, 10, 21, 12, 0, 0); // a Saturday: gold is closed, bitcoin trades
const WED = Date.UTC(2026, 10, 18, 12, 0, 0);

/** Continuous candles (no closed hours) ending just before `end`, prices times k, with volume. */
function cont(closes, intervalMs, end, k = 25, shape = () => null) {
  const n = closes.length;
  return closes.map((c, i) => {
    const o = i === 0 ? c : closes[i - 1];
    const x = shape(i) || {};
    return { t: new Date(end - (n - i) * intervalMs).toISOString(), o: (x.o ?? o) * k, h: (x.h ?? Math.max(o, c) + 1) * k, l: (x.l ?? Math.min(o, c) - 1) * k, c: (x.c ?? c) * k, v: 12 };
  });
}
// Same shapes as the gold engine tests, priced like bitcoin (x25: about 100,000).
const wave = [4050, 4030, 4010, 4000, 4020, 4050, 4080, 4100, 4085, 4060, 4030, 4012, 4001, 4025, 4055, 4082, 4099, 4080, 4055, 4030];
const h4Closes = [...Array(12).fill(0).map((_, i) => 4060 - i), ...wave, 4018, 4008];
const h1Closes = [...Array(14).fill(4020), 4014, 4009, 4007, 4012, 4018, 4024, 4029, 4024, 4018, 4014, 4012, 4011, 4010, 4010];
const h1Shape = (i) => (i === 16 ? { l: 4005 } : i === 20 ? { h: 4031 } : null);
// The structure setup (MSS, BOS, IRL, Fib pullback) on 5M, as in the gold tests.
const WAY = [[0, 4060], [10, 4048], [16, 4055], [24, 4044], [30, 4050], [40, 4040], [52, 4058], [56, 4054], [62, 4063], [68, 4052], [78, 4067], [82, 4057]];
function m5At(end, k) {
  const closes = Array(30).fill(WAY[0][1]);
  for (let j = 0; j < WAY.length - 1; j += 1) {
    const [a, va] = WAY[j]; const [b, vb] = WAY[j + 1];
    for (let i = a; i < b; i += 1) closes.push(va + ((vb - va) * (i - a)) / (b - a));
  }
  closes.push(WAY[WAY.length - 1][1]);
  return closes.map((c, i) => {
    const o = i ? closes[i - 1] : c;
    return { t: new Date(end - (closes.length - i) * 300e3).toISOString(), o: o * k, h: Math.max(o, c + 0.3) * k, l: Math.min(o, c - 0.3) * k, c: c * k, v: 12 };
  });
}
const btcAt = (end, k = 25) => ({
  h4: cont(h4Closes, INTERVAL_MS['4h'], end, k),
  h1: cont(h1Closes, INTERVAL_MS['1h'], end, k, h1Shape),
  m5: m5At(end, k),
});

test('markets: gold and bitcoin, with their own units and largest stop', () => {
  assert.deepEqual(MARKET_LIST, ['XAUUSD', 'BTCUSD']);
  assert.equal(marketOf('btc/usd').symbol, 'BTCUSD');
  assert.equal(marketOf('nonsense').symbol, 'XAUUSD');
  assert.equal(moveText('XAUUSD', moveUnits('XAUUSD', 8)), '80 pips');
  assert.equal(moveText('BTCUSD', moveUnits('BTCUSD', 1234.4)), '$1,234');
  assert.equal(moveText('BTCUSD', -450, true), '−$450');
  assert.equal(paramsFor('XAUUSD'), PARAMS);
  assert.equal(paramsFor('BTCUSD').maxStopUsd, Infinity);
});

test('bitcoin trades at the weekend: the structure route reads it', () => {
  const r = evaluate({ ...btcAt(SAT), now: SAT, market: 'BTCUSD' });
  assert.equal(r.symbol, 'BTCUSD');
  assert.equal(r.state, 'buy', r.reason);
  assert.equal(r.state, 'buy', r.reason);
  assert.equal(r.setup, 'structure');
  assert.ok(r.rr >= 3 && r.entry > 90000, `rr ${r.rr}, entry ${r.entry}`);
});

test('the same weekend candles read as gold are offline (gold is closed)', () => {
  const r = evaluate({ ...btcAt(SAT), now: SAT });
  assert.equal(r.symbol, 'XAUUSD');
  assert.equal(r.state, 'offline');
});

test('bitcoin has no dollar limit on the stop', () => {
  const r = evaluate({ ...btcAt(WED, 250), now: WED, market: 'BTCUSD' });
  assert.equal(r.state, 'buy', r.reason);
  assert.ok(r.entry - r.stop > 900);
});

test('pressure counts busier candles more when every candle has volume', () => {
  const up = { o: 1, h: 2, l: 1, c: 2 }; const down = { o: 2, h: 2, l: 1, c: 1 };
  assert.equal(pressure([up, down]), 0);
  assert.equal(pressure([{ ...up, v: 3 }, { ...down, v: 1 }]), 0.5);
  assert.equal(pressure([{ ...up, v: 3 }, down]), 0, 'missing volume: equal weights');
});

const kraken = { error: [], result: { XXBTZUSD: [
  [1763715600, '98000.0', '98200.5', '97900.0', '98100.0', '98050.0', '12.5', 300],
  [1763716500, '98100.0', '98300.0', '98050.0', '98250.0', '98200.0', '8.25', 210],
], last: 1763716500 } };

test('Kraken candles: oldest first, UTC times, real volume', () => {
  const r = normalizeKraken(kraken);
  assert.equal(r.ok, true);
  assert.deepEqual(r.candles[1], { t: new Date(1763716500e3).toISOString(), o: 98100, h: 98300, l: 98050, c: 98250, v: 8.25 });
  assert.equal(normalizeKraken({ error: ['EGeneral:Too many requests'], result: {} }).error, 'rate_limited');
  assert.equal(normalizeKraken({ error: [], result: { XXBTZUSD: [[1, '10', '9', '11', '10', '0', '1', 1]] } }).ok, false, 'high below low is rejected');
});

test('Coinbase candles (newest first) and joining 1H into 4H', () => {
  const r = normalizeCoinbase([[1763719200, 97950, 98300, 98000, 98250, 4], [1763715600, 97900, 98200, 98000, 98100, 5]]);
  assert.equal(r.ok, true);
  assert.equal(r.candles[0].c, 98100);
  const hours = [0, 1, 2, 3, 4].map((i) => ({ t: new Date(Date.UTC(2026, 10, 21, i)).toISOString(), o: 100 + i, h: 110 + i, l: 90 - i, c: 101 + i, v: 1 }));
  const four = joinCandles(hours, 240);
  assert.equal(four.length, 2);
  assert.deepEqual(four[0], { t: '2026-11-21T00:00:00.000Z', o: 100, h: 113, l: 87, c: 104, v: 4 });
});

test('bitcoin candles fall back to Coinbase when Kraken fails', async () => {
  const urls = [];
  const fetcher = async (url) => {
    urls.push(String(url));
    if (String(url).includes('kraken')) return { json: async () => ({ error: ['EService:Unavailable'], result: {} }) };
    return { json: async () => [[1763719200, 97950, 98300, 98000, 98250, 4], [1763715600, 97900, 98200, 98000, 98100, 5]] };
  };
  const r = await fetchBitcoinCandles('4h', fetcher);
  assert.equal(r.source, 'Coinbase');
  assert.ok(urls[1].includes('granularity=3600'), '4H is built from 1H');
  await assert.rejects(fetchBitcoinCandles('4h', async () => ({ json: async () => ({}) })), (e) => e.status === 502);
});

test('candles handler serves bitcoin without the Twelve Data key', async () => {
  const k = 'internal-secret-0123456789';
  process.env.CANDLES_KEY = k;
  const saved = process.env.TWELVEDATA_API_KEY;
  delete process.env.TWELVEDATA_API_KEY;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => kraken });
  const res = { headers: {}, setHeader(n, v) { this.headers[n] = v; }, status(c) { this.code = c; return this; }, send(b) { this.body = JSON.parse(b); } };
  await candlesHandler({ method: 'GET', query: { tf: '15min', symbol: 'BTCUSD', k } }, res);
  const bad = { ...res, headers: {} };
  await candlesHandler({ method: 'GET', query: { tf: '15min', symbol: 'EURUSD', k } }, bad);
  globalThis.fetch = realFetch;
  if (saved !== undefined) process.env.TWELVEDATA_API_KEY = saved;
  assert.equal(res.code, 200);
  assert.equal(res.body.source, 'Kraken');
  assert.equal(res.body.candles.length, 2);
  assert.equal(bad.code, 400);
});

const btcBuy = { symbol: 'BTCUSD', state: 'buy', direction: 'buy', entry: 98000, stop: 97600, target: 99800, rr: 4.5, confirmedAt: '2026-11-21T10:00:00Z', setup: 'structure', mss: { tf: '30M' }, entryZone: [98100, 97950] };

test('bitcoin signals have their own key and alert text', () => {
  assert.equal(signalKey(btcBuy), 'BTCUSD-buy-2026-11-21T10:00:00Z');
  assert.equal(signalKey({ ...btcBuy, symbol: 'XAUUSD' }), 'buy-2026-11-21T10:00:00Z', 'gold keys unchanged');
  const text = alertMessage(btcBuy);
  assert.match(text, /BTCUSD BUY/);
  assert.match(text, /Entry: <b>98000.00<\/b>[\s\S]*Take-profit: <b>99800.00<\/b>/);
  assert.doesNotMatch(text, /\$|^Risk:|\blots?\b/im, 'price levels only');
  assert.match(text, /signals\?m=BTCUSD/);
  assert.equal(gateSignal(btcBuy, { shows_levels: true }).symbol, 'BTCUSD');
});

test('bitcoin trades are followed in dollars of price', () => {
  const trade = { symbol: 'BTCUSD', direction: 'buy', entry: 98000, stop: 97600, target: 99800, opened_at: '2026-11-21T10:15:00Z', be_sent_at: null };
  const ev = nextEvent(trade, [{ t: '2026-11-21T10:30:00Z', o: 98000, h: 99900, l: 97900, c: 99850 }], Date.parse('2026-11-21T11:00:00Z'));
  assert.deepEqual([ev.event, ev.pips], ['tp', 1800]);
  assert.match(eventMessage(trade, ev), /BTCUSD BUY[\s\S]*99800.00 hit[\s\S]*Target smashed/);
  for (const e of ['be_move', 'tp', 'sl', 'be']) assert.doesNotMatch(eventMessage(trade, { ...ev, event: e }), /\$/);
  const v = tradeView({ ...trade, signal_key: 'k', status: 'open' }, 98450, Date.parse('2026-11-21T11:00:00Z'));
  assert.deepEqual([v.symbol, v.pips], ['BTCUSD', 450]);
});

test('weekly results list bitcoin separately; gold-only weeks look as before', () => {
  const from = Date.parse('2026-11-15T15:00:00Z'); const to = Date.parse('2026-11-22T15:00:00Z');
  const gold = { wins: 4, losses: 2, breakeven: 1, pips: 1240 };
  assert.equal(weeklyMessage(gold, from, to, { wins: 0, losses: 0, breakeven: 0, pips: 0 }), weeklyMessage(gold, from, to));
  const both = weeklyMessage(gold, from, to, { wins: 2, losses: 1, breakeven: 0, pips: 3100 });
  assert.match(both, /XAUUSD[\s\S]*1,240 pips[\s\S]*BTCUSD[\s\S]*Win rate: <b>67%<\/b>[\s\S]*\+\$3,100/);
  const d = dailyMessage({ pending_requests: 0, active_members: 1, telegram_members: 1, new_accounts: 0, signals_sent: 2 }, gold, [], Date.parse('2026-11-20T18:05:00Z'), { wins: 1, losses: 0, breakeven: 0, pips: 900 });
  assert.match(d, /BTCUSD \(24h\): ✅ 1 · ❌ 0 · ⚪ 0 · \+\$900/);
});

// ---------------------------------------------------------------- price, sessions, journal
import { normalizeKrakenTicker, normalizeCoinbaseStats } from '../api/_lib/quote.js';
import quoteHandler from '../api/quote.js';
import { sessionStatus } from '../src/lib/sessions.js';
import { tradeMetrics, validateTrade, fromTradeRow, toTradeRow } from '../src/lib/journal.js';

const ticker = { error: [], result: { XXBTZUSD: { a: ['98010.0', '1', '1.0'], b: ['98000.0', '1', '1.0'], c: ['98005.5', '0.01'], v: ['900', '2000'], p: ['97800', '97700'], t: [1, 2], l: ['96500.0', '96100.0'], h: ['98400.0', '99000.0'], o: '97000.0' } } };

test('bitcoin quote: Kraken day range (UTC day), Coinbase 24-hour range', () => {
  const k = normalizeKrakenTicker(ticker, 0);
  assert.equal(k.ok, true);
  assert.deepEqual([k.quote.price, k.quote.low, k.quote.high, k.quote.open], [98005.5, 96500, 98400, 97000]);
  assert.ok(Math.abs(k.quote.change - 1005.5) < 1e-9 && k.quote.marketOpen === true);
  assert.match(k.quote.rangeLabel, /Day range/);
  const c = normalizeCoinbaseStats({ open: '97000', high: '99000', low: '96000', last: '98000', volume: '1' }, 0);
  assert.deepEqual([c.ok, c.quote.price, c.quote.rangeLabel], [true, 98000, '24-hour range']);
  assert.equal(normalizeKrakenTicker({ error: ['EGeneral:Internal error'], result: {} }).ok, false);
});

test('quote handler: bitcoin needs no Twelve Data key and is cached for a minute', async () => {
  const saved = process.env.TWELVEDATA_API_KEY;
  delete process.env.TWELVEDATA_API_KEY;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => ticker });
  const res = { headers: {}, setHeader(n, v) { this.headers[n] = v; }, status(c) { this.code = c; return this; }, send(b) { this.body = JSON.parse(b); } };
  await quoteHandler({ method: 'GET', query: { symbol: 'BTCUSD' } }, res);
  globalThis.fetch = realFetch;
  if (saved !== undefined) process.env.TWELVEDATA_API_KEY = saved;
  assert.equal(res.code, 200);
  assert.equal(res.body.symbol, 'BTCUSD');
  assert.match(res.headers['Cache-Control'], /s-maxage=60/);
});

test('sessions: bitcoin is open at the weekend, gold is closed', () => {
  const sat = new Date(Date.UTC(2026, 10, 21, 12));
  assert.equal(sessionStatus(sat).marketOpen, false);
  assert.equal(sessionStatus(sat, { alwaysOpen: true }).marketOpen, true);
  const wed = new Date(Date.UTC(2026, 10, 18, 14));
  assert.ok(sessionStatus(wed, { alwaysOpen: true }).sessions.some((s) => s.open), 'London/New York open on a weekday');
});

test('journal: bitcoin trades use 1 BTC per lot; gold 100 oz per lot', () => {
  const base = { direction: 'buy', openedAt: '2026-11-21T08:00:00Z', closedAt: '2026-11-21T10:00:00Z', lots: 0.01, level4h: true, liquidity1h: true, retest15m: true };
  const btc = tradeMetrics({ ...base, symbol: 'BTCUSD', entryPrice: 98000, stopLoss: 97600, takeProfit: 99800, exitPrice: 99800 });
  assert.ok(Math.abs(btc.pnl - 18) < 1e-9, `btc pnl ${btc.pnl}`);
  const gold = tradeMetrics({ ...base, entryPrice: 4000, stopLoss: 3995, takeProfit: 4015, exitPrice: 4015 });
  assert.ok(Math.abs(gold.pnl - 15) < 1e-9);
  const v = validateTrade({ ...base, symbol: 'BTCUSD', entryPrice: '98000', stopLoss: '97600', takeProfit: '', exitPrice: '', closedAt: '', lots: '0.05' });
  assert.equal(v.ok, true, v.errors.join(' '));
  assert.equal(toTradeRow(v.values).symbol, 'BTCUSD');
  assert.equal(fromTradeRow({ ...toTradeRow(v.values), id: 'x' }).symbol, 'BTCUSD');
  assert.equal(validateTrade({ ...base, symbol: 'EURUSD', entryPrice: '1', stopLoss: '0.5', lots: '1', exitPrice: '', closedAt: '' }).values.symbol, 'XAUUSD');
});
