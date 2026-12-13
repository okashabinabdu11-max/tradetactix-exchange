// A+ filter: decides whether a BUY or SELL from the signal engine is good
// enough to send. The engine finds setups; this keeps only the best ones.
//
// Setup checks (gradeSignal), shared by the website and the Telegram alerts:
//   1. Trend: the 4H and 1H trends (EMA 20 vs EMA 50 on closes, with price on
//      the same side) must both point the way of the trade.
//   2. Session: only during the London or New York session, Monday to Friday.
//   3. Stop room: the stop must be at least `minStopAtr15` 15M ATRs from the
//      entry, so normal noise does not take it out.
//   4. Order-block setups: only 30M blocks, with clear candle pressure.
//
// Daily limits (dailyLimits), used by the Telegram alerts only:
//   - one running signal per market (one already at breakeven does not count),
//   - at most `maxPerDay` signals per market per day (Ethiopia time),
//   - no more signals that day after `maxLossesPerDay` stop-losses.
//
// Pure functions, so they are unit tested.

import { closedOnly, tradingOnly, fifteenFromFive, atr, INTERVAL_MS } from './signals.js';
import { SESSIONS, localParts } from './sessions.js';
import { marketOf } from './markets.js';

export const APLUS = Object.freeze({
  emaFast: 20,
  emaSlow: 50,
  sessions: ['london', 'newyork'],
  minStopAtr15: 0.75,
  orderBlockTimeframes: ['30M'],
  orderBlockMinPressure: 0.3,
  maxPerDay: 3,
  maxLossesPerDay: 2,
  dayTimeZone: 'Africa/Addis_Ababa',
});

export function ema(values, period) {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let e = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i += 1) e = values[i] * k + e * (1 - k);
  return e;
}

/** 'up', 'down' or 'flat' from closed candles. */
export function trendOf(candles, rules = APLUS) {
  const closes = candles.map((c) => c.c);
  const fast = ema(closes, rules.emaFast);
  const slow = ema(closes, rules.emaSlow);
  if (fast === null || slow === null) return 'flat';
  const last = closes[closes.length - 1];
  if (fast > slow && last > slow) return 'up';
  if (fast < slow && last < slow) return 'down';
  return 'flat';
}

/** True during the London or New York session on a weekday. */
export function inPrimeSession(date, rules = APLUS) {
  return SESSIONS.filter((s) => rules.sessions.includes(s.id)).some((s) => {
    const { weekday, hour } = localParts(date, s.timeZone);
    return weekday >= 1 && weekday <= 5 && hour >= s.openHour && hour < s.closeHour;
  });
}

/**
 * Grades a BUY or SELL. Returns { ok: true } or { ok: false, failed: [reasons] }.
 * Any other state passes through untouched.
 */
export function gradeSignal({ signal, h4, h1, m5, now = Date.now(), rules = APLUS }) {
  if (signal.state !== 'buy' && signal.state !== 'sell') return { ok: true, failed: [] };
  const m = marketOf(signal.symbol);
  const long = signal.state === 'buy';
  const want = long ? 'up' : 'down';
  const hours = (list, ms) => (m.alwaysOpen ? list : tradingOnly(list, ms));
  const c4 = hours(closedOnly(h4 || [], INTERVAL_MS['4h'], now), INTERVAL_MS['4h']);
  const c1 = hours(closedOnly(h1 || [], INTERVAL_MS['1h'], now), INTERVAL_MS['1h']);
  const c15 = hours(closedOnly(fifteenFromFive(m5 || []), INTERVAL_MS['15min'], now), INTERVAL_MS['15min']);
  const failed = [];

  const t4 = trendOf(c4, rules);
  const t1 = trendOf(c1, rules);
  if (t4 !== want || t1 !== want) failed.push(`trend does not agree (4H ${t4}, 1H ${t1})`);

  if (!inPrimeSession(new Date(now), rules)) failed.push('outside the London and New York sessions');

  const risk = Math.abs(Number(signal.entry) - Number(signal.stop));
  const a15 = atr(c15);
  if (a15 > 0 && risk < a15 * rules.minStopAtr15) failed.push(`stop-loss too tight (${risk.toFixed(2)}, needs ${(a15 * rules.minStopAtr15).toFixed(2)})`);

  if (signal.setup === 'order-block') {
    const tf = signal.orderBlock?.tf;
    if (!rules.orderBlockTimeframes.includes(tf)) failed.push(`order block on ${tf || '?'}, only ${rules.orderBlockTimeframes.join('/')} counts`);
    const p = Number(signal.pressure) || 0;
    if ((long ? p : -p) < rules.orderBlockMinPressure) failed.push(`candle pressure too weak (${Math.round(Math.abs(p) * 100)}%)`);
  }
  return { ok: failed.length === 0, failed };
}

/** Turns a BUY or SELL that is not A+ into "no-setup", with the reason. */
export function applyQuality(signal, candles, now = Date.now(), rules = APLUS) {
  const grade = gradeSignal({ signal, ...candles, now, rules });
  if (grade.ok) return signal;
  const { entry, stop, target, rr, confirmedAt, filledAt, targetBasis, ...rest } = signal;
  return { ...rest, state: 'no-setup', notAPlus: grade.failed, reason: `A ${signal.state === 'buy' ? 'buy' : 'sell'} setup formed but it is not A+: ${grade.failed.join('; ')}.` };
}

/** Start of the current day (midnight) in `timeZone`, as a Date. */
export function startOfDay(now = new Date(), timeZone = APLUS.dayTimeZone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  const since = ((get('hour') * 60 + get('minute')) * 60 + get('second')) * 1000 + now.getMilliseconds();
  return new Date(now.getTime() - since);
}

/**
 * Whether one more signal may be sent for `symbol` today.
 *   openTrades: rows of signal_trades with status 'open' (all markets)
 *   today: { wins, losses, breakeven } closed today for this market
 */
export function dailyLimits({ symbol, openTrades = [], today = {}, now = new Date(), rules = APLUS }) {
  const sym = marketOf(symbol).symbol;
  const mine = openTrades.filter((t) => (t.symbol || 'XAUUSD') === sym);
  if (mine.some((t) => !t.be_sent_at)) return { ok: false, reason: 'a signal is still running on this market' };
  const dayStart = startOfDay(now, rules.dayTimeZone).getTime();
  const openedToday = mine.filter((t) => new Date(t.opened_at).getTime() >= dayStart).length;
  const closedToday = (Number(today.wins) || 0) + (Number(today.losses) || 0) + (Number(today.breakeven) || 0);
  if ((Number(today.losses) || 0) >= rules.maxLossesPerDay) return { ok: false, reason: `${rules.maxLossesPerDay} stop-losses today, paused until tomorrow` };
  if (openedToday + closedToday >= rules.maxPerDay) return { ok: false, reason: `daily limit of ${rules.maxPerDay} signals reached` };
  return { ok: true };
}
