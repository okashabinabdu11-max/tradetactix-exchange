import test from 'node:test';
import assert from 'node:assert/strict';
import { ema, trendOf, inPrimeSession, gradeSignal, applyQuality, dailyLimits, startOfDay, APLUS } from '../src/lib/quality.js';

// Synthetic candles for testing the rules only.
const NOW = Date.UTC(2026, 10, 18, 14, 0, 0); // Wednesday 14:00 UTC: London and New York both open
const mk = (count, ms, start, step, wiggle = 1) => Array.from({ length: count }, (_, i) => {
  const c = start + i * step;
  return { t: new Date(NOW - (count - i) * ms).toISOString(), o: c - step, h: Math.max(c, c - step) + wiggle, l: Math.min(c, c - step) - wiggle, c };
});
const up = { h4: mk(120, 4 * 3600e3, 3800, 2), h1: mk(120, 3600e3, 3900, 1), m5: mk(600, 300e3, 4000, 0.02, 0.5) };
const down = { h4: mk(120, 4 * 3600e3, 4200, -2), h1: mk(120, 3600e3, 4100, -1), m5: mk(600, 300e3, 4000, -0.02, 0.5) };
const buy = { symbol: 'XAUUSD', state: 'buy', setup: 'support-resistance', entry: 4010, stop: 4005, target: 4025, confirmedAt: new Date(NOW - 900e3).toISOString() };

test('ema and trend', () => {
  assert.equal(ema([1, 2, 3], 5), null);
  assert.equal(trendOf(up.h4), 'up');
  assert.equal(trendOf(down.h4), 'down');
  assert.equal(trendOf(up.h4.slice(0, 10)), 'flat');
});

test('sessions: London/New York on weekdays only', () => {
  assert.equal(inPrimeSession(new Date(NOW)), true);
  assert.equal(inPrimeSession(new Date(Date.UTC(2026, 10, 18, 2, 0))), false); // Asian session
  assert.equal(inPrimeSession(new Date(Date.UTC(2026, 10, 21, 14, 0))), false); // Saturday
});

test('a buy with the trend, in session, with room passes', () => {
  assert.deepEqual(gradeSignal({ signal: buy, ...up, now: NOW }), { ok: true, failed: [] });
});

test('a buy against the trend is not A+', () => {
  const g = gradeSignal({ signal: buy, ...down, now: NOW });
  assert.equal(g.ok, false);
  assert.match(g.failed.join(), /trend/);
});

test('a buy outside the sessions is not A+', () => {
  const at = Date.UTC(2026, 10, 18, 2, 0);
  const g = gradeSignal({ signal: buy, ...up, now: at });
  assert.ok(g.failed.some((f) => /session/.test(f)));
});

test('a stop tighter than the 15M noise is not A+', () => {
  const g = gradeSignal({ signal: { ...buy, stop: 4009.9 }, ...up, now: NOW });
  assert.ok(g.failed.some((f) => /tight/.test(f)));
});

test('order blocks: 15M blocks and weak pressure are not A+', () => {
  const ob = { ...buy, setup: 'order-block', orderBlock: { tf: '15M' }, pressure: 0.1 };
  const g = gradeSignal({ signal: ob, ...up, now: NOW });
  assert.ok(g.failed.some((f) => /order block/.test(f)));
  assert.ok(g.failed.some((f) => /pressure/.test(f)));
  assert.equal(gradeSignal({ signal: { ...ob, orderBlock: { tf: '30M' }, pressure: 0.5 }, ...up, now: NOW }).ok, true);
});

test('applyQuality strips the levels from a rejected signal', () => {
  const s = applyQuality(buy, down, NOW);
  assert.equal(s.state, 'no-setup');
  assert.equal(s.entry, undefined);
  assert.match(s.reason, /not A\+/);
  assert.equal(applyQuality({ state: 'waiting' }, down, NOW).state, 'waiting');
});

test('startOfDay is midnight Ethiopia time', () => {
  assert.equal(startOfDay(new Date(NOW)).toISOString(), '2026-11-17T21:00:00.000Z');
});

test('daily limits', () => {
  const now = new Date(NOW);
  assert.equal(dailyLimits({ symbol: 'XAUUSD', now }).ok, true);
  // a running gold signal blocks gold but not bitcoin
  const running = [{ symbol: 'XAUUSD', opened_at: new Date(NOW - 3600e3).toISOString(), be_sent_at: null }];
  assert.equal(dailyLimits({ symbol: 'XAUUSD', openTrades: running, now }).ok, false);
  assert.equal(dailyLimits({ symbol: 'BTCUSD', openTrades: running, now }).ok, true);
  // one already at breakeven does not block, but counts for the day
  const atBe = [{ ...running[0], be_sent_at: new Date(NOW - 600e3).toISOString() }];
  assert.equal(dailyLimits({ symbol: 'XAUUSD', openTrades: atBe, now }).ok, true);
  assert.equal(dailyLimits({ symbol: 'XAUUSD', openTrades: atBe, today: { wins: 1, breakeven: 1 }, now }).ok, false);
  // two stop-losses pause the day
  assert.match(dailyLimits({ symbol: 'XAUUSD', today: { losses: APLUS.maxLossesPerDay }, now }).reason, /stop-losses/);
});
