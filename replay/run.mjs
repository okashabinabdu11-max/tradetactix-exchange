// Strategy replay: runs the live signal engine, the A+ filter and the daily
// limits every 5 minutes over past candles, exactly as /api/alerts-run does,
// then follows each signal with the live tracker (BE at 1R, TP, SL, 48h expiry).
// Usage: node replay/run.mjs [XAUUSD|BTCUSD] [--from=2026-12-14] [--to=2026-12-19]
// The news pause is not replayed (it needs the news table).
import { readFileSync } from 'node:fs';
import { evaluate, INTERVAL_MS } from '../src/lib/signals.js';
import { applyQuality, dailyLimits, startOfDay } from '../src/lib/quality.js';
import { nextEvent, EXPIRE_MS } from '../api/_lib/tracker.js';
import { signalKey } from '../api/_lib/gate.js';
import { joinCandles } from '../api/_lib/candles.js';

const args = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => a.slice(2).split('=')));
const symbol = (process.argv.slice(2).find((a) => !a.startsWith('--')) || 'BTCUSD').toUpperCase();
const load = (n) => JSON.parse(readFileSync(new URL(`./data/${n}.json`, import.meta.url), 'utf8'));
const ms = (c) => new Date(c.t).getTime();

let m5, h1, h4;
if (symbol === 'BTCUSD') { m5 = load('btc_5min'); h1 = load('btc_1h'); h4 = joinCandles(h1, 240); }
else { m5 = load('xau_5min'); h1 = load('xau_1h'); h4 = load('xau_4h'); }
// Same history lengths the live candle endpoint serves.
const KEEP = { m5: 600, h1: 120, h4: 150 };
const upTo = (list, n, now) => { let i = list.length; while (i > 0 && ms(list[i - 1]) >= now) i -= 1; return list.slice(Math.max(0, i - n), i); };
const closedBy = (list, now, len) => list.filter((c) => ms(c) + len <= now);

const first = Math.max(ms(m5[0]) + 3 * 86400e3, args.from ? Date.parse(args.from) : 0);
const last = Math.min(ms(m5.at(-1)) + 5 * 60e3, args.to ? Date.parse(args.to) : Infinity);

const blocks = {};
const stages = {};
const bump = (o, k) => { o[k] = (o[k] || 0) + 1; };
const sent = new Set();
const trades = [];
let runs = 0;

for (let now = Math.ceil(first / 300e3) * 300e3; now <= last; now += 300e3) {
  runs += 1;
  const c5 = upTo(m5, KEEP.m5, now);
  const sig = applyQuality(evaluate({ h4: upTo(h4, KEEP.h4, now), h1: upTo(h1, KEEP.h1, now), m5: c5, now, minRewardToRisk: 3, market: symbol }), { h4: upTo(h4, KEEP.h4, now), h1: upTo(h1, KEEP.h1, now), m5: c5 }, now);
  // Follow open trades with closed 5M candles, as the tracker does every run.
  const done5 = closedBy(c5, now, INTERVAL_MS['5min']);
  for (const t of trades.filter((x) => x.status === 'open')) {
    const ev = nextEvent(t, done5, now);
    if (!ev) continue;
    if (ev.event === 'be_move') { t.be_sent_at = new Date(now).toISOString(); continue; }
    Object.assign(t, { status: ev.event, result: ev.pips, closed_at: new Date(now).toISOString() });
  }
  bump(stages, sig.state);
  if (sig.notAPlus) for (const f of sig.notAPlus) bump(blocks, f.replace(/\(.*\)/, '').trim());
  if (sig.state !== 'buy' && sig.state !== 'sell') continue;
  const key = signalKey(sig);
  if (sent.has(key)) continue;
  const dayStart = startOfDay(new Date(now)).getTime();
  const closedToday = trades.filter((t) => t.closed_at && Date.parse(t.closed_at) >= dayStart);
  const today = { wins: closedToday.filter((t) => t.status === 'tp').length, losses: closedToday.filter((t) => t.status === 'sl').length, breakeven: closedToday.filter((t) => t.status === 'be').length };
  const limit = dailyLimits({ symbol, openTrades: trades.filter((t) => t.status === 'open'), today, now: new Date(now) });
  if (!limit.ok) { bump(blocks, `daily limit: ${limit.reason}`); continue; }
  sent.add(key);
  const opened = sig.filledAt || new Date(Date.parse(sig.confirmedAt) + 15 * 60e3).toISOString();
  trades.push({ key, symbol, direction: sig.state, entry: sig.entry, stop: sig.stop, target: sig.target, rr: sig.rr, opened_at: opened, sent_at: new Date(now).toISOString(), status: 'open' });
}

const count = (s) => trades.filter((t) => t.status === s).length;
const report = {
  symbol, from: new Date(first).toISOString(), to: new Date(last).toISOString(), runs,
  engineStates: stages, blockedBy: blocks,
  signals: trades.length, tp: count('tp'), sl: count('sl'), be: count('be'), expired: count('expired'), open: count('open'),
  trades: trades.map((t) => ({ sent: t.sent_at.slice(0, 16), side: t.direction, entry: +t.entry.toFixed(2), stop: +t.stop.toFixed(2), target: +t.target.toFixed(2), rr: +t.rr.toFixed(1), result: t.status, pips: t.result ?? null })),
};
console.log(JSON.stringify(report, null, 1));
