// Signal engine: a rules-based reading of the trading plan.
//
//   4H  support/resistance = a price where the line chart (closes) has turned
//       at least twice.
//   1H  liquidity = the most recent swing high and swing low.
//   15M entry = price sweeps the 1H liquidity, returns to the 4H level and
//       closes back in the trade direction.
//   Stop goes just beyond the 15M retest and the 4H level, never more than
//   PARAMS.maxStopUsd from the entry. The target must offer at least 1:3.
//
// When no support or resistance is in play, the structure setup is used:
//   30M or 15M market structure shift (MSS) sets the direction, then a 5M
//   break of structure (BOS), then a pullback that takes the internal range
//   liquidity (IRL), then price continues past the BOS move. A Fib is drawn
//   from the pullback extreme (1) to the new extreme (0): entry in the
//   0.62-0.79 zone, stop just beyond Fib 1, take-profit at Fib -1.
//
// The same rules run on every market in markets.js (gold and bitcoin). Each
// market sets its own largest stop and trading hours; bitcoin trades 24/7 and
// its exchange candles carry real volume, which weights the delta estimate.
//
// Pure functions over candle arrays ({ t, o, h, l, c, v? }, oldest first), so the
// whole engine is unit tested. It reads prices; it never places a trade.

import { MIN_REWARD_TO_RISK } from './risk.js';
import { isGoldMarketOpen } from './sessions.js';
import { marketOf } from './markets.js';

export const PARAMS = Object.freeze({
  pivotSpan: 2, // bars on each side that a swing point must beat
  levelToleranceAtr: 0.25, // turns closer than this (in 4H ATRs) are one level
  zoneAtr: 0.5, // "at the level" means within this many 4H ATRs
  minTouches: 2,
  lookback15: 16, // 15M candles examined for the sweep and retest (4 hours)
  freshBars: 2, // a confirmation older than this many candles is stale
  stopBufferAtr15: 0.1,
  // Largest stop-loss allowed, in US dollars of price. At 0.01 lot (1 oz) on a
  // standard account this is also the most one trade can lose. A setup whose
  // stop would be wider is not a signal.
  maxStopUsd: 9,
  // Structure setup (30M/15M MSS, 5M BOS, IRL, Fib pullback)
  htfMaxAgeBars: 64, // the MSS must be within this many 15M candles (16 hours)
  fibEntry: [0.62, 0.705, 0.79], // entry zone, as Fib retracements: 1 = pullback extreme, 0 = new extreme
  fibStop: 1, // the stop goes just beyond Fib 1 (stopBufferAtr15 past it)
  fibTarget: -1,
  // Order blocks (still drawn on the chart)
  obDisplacementAtr: 0.8,
});

/** The engine settings for one market: its own largest stop. */
export function paramsFor(market) {
  const m = typeof market === 'object' && market ? market : marketOf(market);
  return m.maxStopUsd === PARAMS.maxStopUsd ? PARAMS : Object.freeze({ ...PARAMS, maxStopUsd: m.maxStopUsd });
}

export const INTERVAL_MS = { '4h': 4 * 3600e3, '1h': 3600e3, '30min': 1800e3, '15min': 900e3, '5min': 300e3 };

/**
 * 15M candles built from 5M candles. A 15M candle is only kept once all of
 * its 5M candles are in (cached 5M data can be a few minutes behind).
 */
export function fifteenFromFive(m5) {
  const out = [];
  for (const c of m5 || []) {
    const t = new Date(c.t).getTime();
    const start = Math.floor(t / 900e3) * 900e3;
    const last = out[out.length - 1];
    if (last && last._s === start) {
      last.h = Math.max(last.h, c.h); last.l = Math.min(last.l, c.l); last.c = c.c; last.v += Number(c.v) || 0; last._end = t + 300e3;
    } else {
      out.push({ _s: start, _end: t + 300e3, t: new Date(start).toISOString(), o: c.o, h: c.h, l: c.l, c: c.c, v: Number(c.v) || 0 });
    }
  }
  if (out.length && out[out.length - 1]._end < out[out.length - 1]._s + 900e3) out.pop();
  const hasVolume = (m5 || []).some((c) => Number(c.v) > 0);
  return out.map(({ _s, _end, v, ...c }) => (hasVolume ? { ...c, v } : c));
}

/** Drops the candle that is still forming. */
export function closedOnly(candles, intervalMs, now = Date.now()) {
  return candles.filter((c) => new Date(c.t).getTime() + intervalMs <= now);
}

/**
 * Drops candles from hours when gold does not trade. The data provider fills
 * weekends with flat placeholder candles, which would distort levels and ATR.
 */
export function tradingOnly(candles, intervalMs) {
  return candles.filter((c) => {
    const start = new Date(c.t).getTime();
    return isGoldMarketOpen(new Date(start)) || isGoldMarketOpen(new Date(start + intervalMs - 60e3));
  });
}

export function atr(candles, period = 14) {
  if (candles.length < 2) return 0;
  const start = Math.max(1, candles.length - period);
  let sum = 0;
  for (let i = start; i < candles.length; i += 1) {
    const prev = candles[i - 1].c;
    sum += Math.max(candles[i].h - candles[i].l, Math.abs(candles[i].h - prev), Math.abs(candles[i].l - prev));
  }
  return sum / (candles.length - start);
}

/** Indexes where `values` makes a swing high or low against `span` bars each side. */
export function pivots(values, span = PARAMS.pivotSpan) {
  const out = [];
  for (let i = span; i < values.length - span; i += 1) {
    let high = true;
    let low = true;
    for (let k = 1; k <= span; k += 1) {
      if (!(values[i] > values[i - k] && values[i] > values[i + k])) high = false;
      if (!(values[i] < values[i - k] && values[i] < values[i + k])) low = false;
    }
    if (high) out.push({ i, v: values[i], kind: 'high' });
    if (low) out.push({ i, v: values[i], kind: 'low' });
  }
  return out;
}

/** 4H levels: prices where the closing line turned at least `minTouches` times. */
export function findLevels(h4, params = PARAMS) {
  const tolerance = atr(h4) * params.levelToleranceAtr;
  const turns = pivots(h4.map((c) => c.c), params.pivotSpan).sort((a, b) => a.v - b.v);
  const clusters = [];
  for (const turn of turns) {
    const last = clusters[clusters.length - 1];
    if (last && turn.v - last.sum / last.count <= tolerance) {
      last.sum += turn.v;
      last.count += 1;
      last.lastIndex = Math.max(last.lastIndex, turn.i);
    } else {
      clusters.push({ sum: turn.v, count: 1, lastIndex: turn.i });
    }
  }
  return clusters
    .filter((c) => c.count >= params.minTouches)
    .map((c) => ({ price: c.sum / c.count, touches: c.count, lastTouch: h4[c.lastIndex].t }));
}

/** Most recent 1H swing high and low that formed before `before` (ms). */
export function findLiquidity(h1, before = Infinity, params = PARAMS) {
  const formedBy = (p) => new Date(h1[p.i + params.pivotSpan].t).getTime() < before;
  const lastOf = (kind, values) => {
    const list = pivots(values, params.pivotSpan).filter((p) => p.kind === kind && formedBy(p));
    const p = list[list.length - 1];
    return p ? { price: p.v, t: h1[p.i].t } : null;
  };
  return { high: lastOf('high', h1.map((c) => c.h)), low: lastOf('low', h1.map((c) => c.l)) };
}


// ---------------------------------------------------------------- order blocks

/** Joins 15M candles into 30M candles on :00 and :30 boundaries. */
export function aggregate30(c15) {
  const out = [];
  for (const c of c15) {
    const t = new Date(c.t).getTime();
    const start = Math.floor(t / 1800e3) * 1800e3;
    const last = out[out.length - 1];
    if (last && last._s === start) {
      last.h = Math.max(last.h, c.h); last.l = Math.min(last.l, c.l); last.c = c.c;
    } else {
      out.push({ _s: start, t: new Date(start).toISOString(), o: c.o, h: c.h, l: c.l, c: c.c });
    }
  }
  return out.map(({ _s, ...c }) => c);
}

/**
 * Estimated delta of candles, from -1 (sellers closed every candle at its low)
 * to 1 (buyers closed every candle at its high). Spot gold has no central
 * exchange volume, so this reads pressure from where each candle closed. When
 * every candle carries real traded volume (bitcoin), busier candles count more.
 */
export function pressure(candles) {
  if (!candles.length) return 0;
  const weighted = candles.every((c) => Number(c.v) > 0);
  let sum = 0;
  let weight = 0;
  for (const c of candles) {
    const w = weighted ? Number(c.v) : 1;
    sum += (c.h > c.l ? (c.c - c.o) / (c.h - c.l) : 0) * w;
    weight += w;
  }
  return weight > 0 ? sum / weight : 0;
}

/**
 * Order blocks: the last opposite candle before a strong move. A bullish block
 * is a red candle followed, within three candles, by a close at least
 * `obDisplacementAtr` ATRs above its high. A block that price later closed
 * through is spent and dropped.
 */
export function findOrderBlocks(candles, params = PARAMS, tf = '15M') {
  const a = atr(candles);
  const out = [];
  if (!(a > 0)) return out;
  for (let i = 1; i < candles.length - 1; i += 1) {
    const b = candles[i];
    for (const dir of ['buy', 'sell']) {
      const long = dir === 'buy';
      if (long ? !(b.c < b.o) : !(b.c > b.o)) continue;
      let formed = -1;
      for (let j = i + 1; j <= Math.min(i + 3, candles.length - 1); j += 1) {
        if (long ? candles[j].c - b.h >= a * params.obDisplacementAtr : b.l - candles[j].c >= a * params.obDisplacementAtr) { formed = j; break; }
      }
      if (formed === -1) continue;
      const spent = candles.slice(formed + 1).some((c) => (long ? c.c < b.l : c.c > b.h));
      if (spent) continue;
      out.push({ dir, tf, top: b.h, bottom: b.l, t: b.t, formedAt: candles[formed].t });
    }
  }
  return out;
}

const fibAt = (one, zero, x) => zero + (one - zero) * x; // 1 = swing start, 0 = swing end

// ------------------------------------------------------------- structure route
//
//   1. 30M or 15M: a market structure shift (MSS), a close through the last
//      swing against the old direction. It sets the direction.
//   2. 5M: a break of structure (BOS) in that direction, after the MSS.
//   3. 5M: the pullback takes the internal range liquidity (IRL), the last
//      5M swing inside the BOS move.
//   4. Price turns and closes beyond the BOS move's high (low for a sell).
//      Fib: the pullback low (high) = 1, the new high (low) = 0.
//   5. Entry when price pulls back into 0.62-0.79. Stop just beyond Fib 1,
//      take-profit at Fib -1.

/**
 * The latest market structure shift on `candles`: a close through the last
 * confirmed swing, in the opposite direction to the break before it.
 */
export function findMss(candles, span = PARAMS.pivotSpan) {
  const highs = pivots(candles.map((c) => c.h), span).filter((p) => p.kind === 'high');
  const lows = pivots(candles.map((c) => c.l), span).filter((p) => p.kind === 'low');
  let lastDir = null;
  let mss = null;
  const used = new Set();
  for (let i = 0; i < candles.length; i += 1) {
    const sh = highs.filter((p) => p.i + span < i).pop();
    const sl = lows.filter((p) => p.i + span < i).pop();
    let dir = null;
    let swing = null;
    if (sh && candles[i].c > sh.v && !used.has(`h${sh.i}`)) { dir = 'buy'; swing = sh; used.add(`h${sh.i}`); }
    else if (sl && candles[i].c < sl.v && !used.has(`l${sl.i}`)) { dir = 'sell'; swing = sl; used.add(`l${sl.i}`); }
    if (!dir) continue;
    if (dir !== lastDir) {
      // The origin of the shift: the extreme against it between the broken swing and the break.
      let o = swing.i;
      for (let k = swing.i; k <= i; k += 1) if (dir === 'buy' ? candles[k].l < candles[o].l : candles[k].h > candles[o].h) o = k;
      mss = { dir, i, t: candles[i].t, level: swing.v, originT: candles[o].t };
    }
    lastDir = dir;
  }
  return mss;
}

/**
 * One structure setup on the lower-timeframe candles `cl` (`clMs` long each),
 * after a higher-timeframe MSS. Returns how far it got:
 * 1 MSS, 2 BOS, 3 IRL taken, 4 continued (waiting for the pullback), 5 entry.
 */
export function structureSetup(mss, cl, clMs, atr15, minRR, params) {
  const long = mss.dir === 'buy';
  const s = long ? 1 : -1;
  const ms = (c) => new Date(c.t).getTime();
  const res = { mss, dir: mss.dir, stage: 1 };
  const start = cl.findIndex((c) => ms(c) >= new Date(mss.t).getTime() + mss.ms);
  if (start === -1) return res;
  const hi = (c) => (long ? c.h : c.l); // the side that moves with the trade
  const lo = (c) => (long ? c.l : c.h); // the side that pulls back
  const past = (a, b) => (a - b) * s > 0; // a is beyond b in the trade direction
  const swingsWith = pivots(cl.map(hi), params.pivotSpan).filter((p) => p.kind === (long ? 'high' : 'low'));
  const swingsBack = pivots(cl.map(lo), params.pivotSpan).filter((p) => p.kind === (long ? 'low' : 'high'));

  // 2. BOS: a 5M close beyond the last confirmed 5M swing, after the MSS.
  let bos = -1;
  let bosSwing = null;
  for (let i = start; i < cl.length; i += 1) {
    const sw = swingsWith.filter((p) => p.i + params.pivotSpan < i).pop();
    if (sw && past(cl[i].c, sw.v)) { bos = i; bosSwing = sw; break; }
  }
  if (bos === -1) return res;
  // The origin of the move: the extreme against the trade from the MSS origin up to the BOS.
  const fromT = new Date(mss.originT || mss.t).getTime();
  let originIdx = -1;
  for (let i = 0; i <= bos; i += 1) {
    if (ms(cl[i]) + clMs <= fromT) continue;
    if (originIdx === -1 || past(lo(cl[originIdx]), lo(cl[i]))) originIdx = i;
  }
  const origin = lo(cl[originIdx]);
  Object.assign(res, { stage: 2, bosAt: cl[bos].t, bosLevel: bosSwing.v, origin });

  // 3. IRL: the latest confirmed 5M swing inside the move, taken by a pullback.
  let legEnd = hi(cl[bos]);
  let taken = -1;
  let irl = null;
  for (let i = bos + 1; i < cl.length; i += 1) {
    if (past(origin, cl[i].c)) return { ...res, spent: true }; // closed back through the origin
    const inner = swingsBack.filter((p) => p.i > originIdx && p.i + params.pivotSpan < i).pop();
    if (inner) irl = inner.v;
    if (irl !== null && past(irl, lo(cl[i]))) { taken = i; break; }
    if (past(hi(cl[i]), legEnd)) legEnd = hi(cl[i]);
  }
  res.irl = irl;
  if (taken === -1) return res;
  Object.assign(res, { stage: 3, irlAt: cl[taken].t, legEnd });

  // 4. Price turns and closes beyond the BOS move. Fib 1 = the pullback extreme.
  let one = lo(cl[taken]);
  let cont = -1;
  for (let i = taken; i < cl.length; i += 1) {
    if (past(origin, cl[i].c)) return { ...res, spent: true };
    if (past(one, lo(cl[i]))) one = lo(cl[i]);
    if (i > taken && past(cl[i].c, legEnd)) { cont = i; break; }
  }
  if (cont === -1) return { ...res, one };
  let zero = hi(cl[cont]);
  res.stage = 4;

  // 5. Entry: the pullback into 0.62-0.79. Stop just beyond Fib 1, target Fib -1.
  const buffer = atr15 * params.stopBufferAtr15;
  const levelsFor = () => ({
    stop: fibAt(one, zero, params.fibStop) - s * buffer,
    target: fibAt(one, zero, params.fibTarget),
    zone: [fibAt(one, zero, params.fibEntry[0]), fibAt(one, zero, params.fibEntry[params.fibEntry.length - 1])],
  });
  for (let k = cont + 1; k < cl.length; k += 1) {
    const c = cl[k];
    const { stop, target, zone } = levelsFor();
    const reaches = (p) => !past(lo(c), p); // the pullback side touched p
    if (reaches(zone[0])) {
      if (reaches(stop)) return { ...res, one, zero, failed: true };
      const rrAt = (x) => ((target - fibAt(one, zero, x)) * s) / ((fibAt(one, zero, x) - stop) * s);
      const level = params.fibEntry.find((x) => rrAt(x) >= minRR - 1e-9 && reaches(fibAt(one, zero, x)));
      if (level === undefined) continue; // deeper levels give more reward; wait for one that meets the minimum
      const entry = fibAt(one, zero, level);
      const risk = (entry - stop) * s;
      Object.assign(res, { stage: 5, one, zero, entry, entryLevel: level, stop, target, risk, rr: ((target - entry) * s) / risk, zone, confirmedAt: c.t, filledAt: new Date(ms(c) + clMs).toISOString() });
      if (cl.slice(k + 1).some((x) => !past(lo(x), stop))) return { ...res, failed: true };
      if (k < cl.length - Math.max(1, Math.round((params.freshBars * 900e3) / clMs))) return { ...res, expired: true };
      return res;
    }
    if (past(hi(c), zero)) zero = hi(c); // the move is still extending: Fib 0 follows it
  }
  return { ...res, one, zero, ...levelsFor() };
}

const P = (n) => Number(n).toFixed(2);

/**
 * The structure route: the most advanced setup from the latest 30M MSS and the
 * latest 15M MSS. BOS, IRL and the Fib entry are read on 5M (`c5`).
 */
export function evaluateStructure({ c15, c5 = null, minRR, atr15, params = PARAMS }) {
  const lower = c5 && c5.length ? c5 : c15;
  const lowerMs = c5 && c5.length ? INTERVAL_MS['5min'] : INTERVAL_MS['15min'];
  const price = lower[lower.length - 1].c;
  const recent = c15.slice(-params.htfMaxAgeBars);
  const shifts = [
    { tf: '30M', ms: 1800e3, m: findMss(aggregate30(recent), params.pivotSpan) },
    { tf: '15M', ms: 900e3, m: findMss(recent, params.pivotSpan) },
  ].filter((x) => x.m).map((x) => ({ ...x.m, tf: x.tf, ms: x.ms }));
  const setups = shifts.map((m) => structureSetup(m, lower, lowerMs, atr15, minRR, params)).filter((x) => !x.spent && !x.failed);
  const rank = (x) => x.stage * 10 + (x.mss.tf === '30M' ? 1 : 0) + (x.expired ? -15 : 0);
  setups.sort((a, b) => rank(b) - rank(a));
  const best = setups[0];
  if (!best) {
    return { found: false, looking: ['A market structure shift (MSS) on the higher timeframe.'], seeing: [`Price ${P(price)}. No fresh structure shift in the last 16 hours.`] };
  }
  const long = best.dir === 'buy';
  const up = long ? 'up' : 'down';
  const out = { found: true, setup: best };
  if (best.stage === 1) {
    out.looking = [`A break of structure (BOS) ${up} on the lower timeframe.`, 'Then a pullback that takes the internal liquidity.'];
    out.seeing = [`Structure shifted ${up} at ${P(best.mss.level)}. Price now ${P(price)}.`];
  } else if (best.stage === 2) {
    out.looking = [`A pullback that takes the internal liquidity at ${P(best.irl)}.`, `Then price ${long ? 'back above' : 'back below'} the move's ${long ? 'high' : 'low'}.`];
    out.seeing = [`Structure shifted ${up}, then a break of structure through ${P(best.bosLevel)}.`, `Price now ${P(price)}.`];
  } else if (best.stage === 3) {
    out.looking = [`Price to close ${long ? 'above' : 'below'} ${P(best.legEnd)} and continue ${up}.`, 'Then a pullback to the Fib 0.62–0.79 zone.'];
    out.seeing = [`Structure shift and break of structure done, and the internal liquidity at ${P(best.irl)} was taken.`, `Price now ${P(price)}.`];
  } else if (best.stage === 4) {
    out.looking = [`A pullback into the Fib 0.62–0.79 zone ${P(best.zone[0])}–${P(best.zone[1])}.`, `Stop ${P(best.stop)} (past Fib 1), target ${P(best.target)} (Fib −1).`];
    out.seeing = [`Structure shift, break of structure and liquidity taken, and price continued ${up}.`, `Price now ${P(price)}.`];
  } else if (best.expired) {
    out.looking = ['A new structure setup.'];
    out.seeing = [`A ${long ? 'buy' : 'sell'} entry filled at ${P(best.entry)} earlier; that entry has passed.`];
  } else {
    out.looking = [];
    out.seeing = [`Price pulled back into the Fib zone ${P(best.zone[0])}–${P(best.zone[1])}.`];
  }
  return out;
}

function evaluateDirection(dir, { level, levels, liquidity, window, atr4, atr15, minRR, params }) {
  const long = dir === 'buy';
  const s = long ? 1 : -1;
  const pool = long ? liquidity.low : liquidity.high;
  const extreme = (c) => (long ? c.l : c.h); // the side of the candle that sweeps
  const beyond = (a, b) => (long ? a < b : a > b);
  const result = { direction: dir, sweep: false, retest: false, confirm: false, rrOk: false, passed: 0 };
  if (!pool) return { ...result, note: `No 1H swing ${long ? 'low' : 'high'} to sweep yet.` };
  result.pool = pool.price;

  const sweepIdx = window.findIndex((c) => beyond(extreme(c), pool.price));
  if (sweepIdx === -1) return { ...result, note: `Price has not swept the 1H ${long ? 'low' : 'high'} at ${pool.price.toFixed(2)}.` };
  result.sweep = true;
  result.passed = 1;

  // The retest is the latest candle, from the sweep onwards, whose range reaches the level.
  const band = atr4 * params.levelToleranceAtr;
  const touches = (c) => c.l <= level.price + band && c.h >= level.price - band;
  let retestIdx = -1;
  for (let j = window.length - 1; j >= sweepIdx; j -= 1) {
    if (touches(window[j])) { retestIdx = j; break; }
  }
  if (retestIdx === -1) return { ...result, note: 'Liquidity is swept; waiting for price to come back to the 4H level.' };
  result.retest = true;
  result.passed = 2;

  // The entry is the first candle, at or after that retest, that closes back in the trade direction.
  const confirms = (c) => (long ? c.c > c.o && c.c > level.price && c.c > pool.price : c.c < c.o && c.c < level.price && c.c < pool.price);
  const confirmIdx = window.findIndex((c, j) => j >= retestIdx && confirms(c));
  if (confirmIdx === -1) return { ...result, note: `Level retested; waiting for a 15M candle to close back ${long ? 'above' : 'below'} it.` };
  if (confirmIdx < window.length - params.freshBars) {
    const at = new Date(new Date(window[confirmIdx].t).getTime() + INTERVAL_MS['15min']).toISOString().slice(11, 16);
    return { ...result, expired: true, note: `A ${long ? 'buy' : 'sell'} setup confirmed at ${at} UTC and that entry has passed. Waiting for a new one.` };
  }

  const entry = window[confirmIdx].c;
  // The stop protects the 15M retest: just beyond the retest-and-confirmation
  // candles, and never inside the 4H level. Price trading back through the
  // level is what proves the setup wrong.
  const retestExtreme = window.slice(retestIdx, confirmIdx + 1)
    .reduce((m, c) => (long ? Math.min(m, c.l) : Math.max(m, c.h)), long ? level.price : level.price);
  const stop = retestExtreme - s * atr15 * params.stopBufferAtr15;
  const risk = (entry - stop) * s;
  const invalidated = window.slice(confirmIdx + 1).some((c) => beyond(extreme(c), stop));
  if (!(risk > 0) || invalidated) return { ...result, note: 'The confirmation was invalidated: price went back through the stop.' };
  result.confirm = true;
  result.passed = 3;
  Object.assign(result, { entry, stop, risk, confirmedAt: window[confirmIdx].t });
  if (risk > params.maxStopUsd + 1e-9) {
    return { ...result, tooWide: true, note: 'A setup confirmed, but its stop-loss would be too wide, so it was skipped.' };
  }

  // Target: the next 4H level in the trade direction, if it is at least 1:minRR away.
  const ahead = levels
    .map((l) => l.price)
    .filter((p) => (p - entry) * s > 0 && Math.abs(p - level.price) > 1e-9)
    .sort((a, b) => (a - b) * s)[0];
  if (ahead !== undefined) {
    const available = ((ahead - entry) * s) / risk;
    if (available < minRR - 1e-9) {
      return { ...result, target: ahead, rr: available, note: `The next 4H level at ${ahead.toFixed(2)} only allows 1:${available.toFixed(1)}, below the 1:${minRR} minimum.` };
    }
    Object.assign(result, { target: ahead, rr: available, targetBasis: 'next 4H level' });
  } else {
    Object.assign(result, { target: entry + s * risk * minRR, rr: minRR, targetBasis: `1:${minRR} from entry` });
  }
  result.rrOk = true;
  result.passed = 4;
  return result;
}

/**
 * Reads the three timeframes of one market and returns the engine's state.
 * state: 'offline' | 'no-setup' | 'waiting' | 'buy' | 'sell'
 * `market` is a symbol from markets.js (default XAUUSD); the result carries it.
 */
export function evaluate({ market, params, ...rest }) {
  const m = marketOf(market);
  return { ...evaluateMarket({ ...rest, m, params: params || paramsFor(m) }), symbol: m.symbol };
}

function evaluateMarket({ h4, h1, m15, m5 = null, now = Date.now(), minRewardToRisk = MIN_REWARD_TO_RISK, params, m }) {
  const minRR = Math.max(MIN_REWARD_TO_RISK, Number(minRewardToRisk) || MIN_REWARD_TO_RISK);
  // Gold's data provider fills its closed hours with flat candles; bitcoin never closes.
  const hours = (list, ms) => (m.alwaysOpen ? list : tradingOnly(list, ms));
  const c4 = hours(closedOnly(h4 || [], INTERVAL_MS['4h'], now), INTERVAL_MS['4h']);
  const c1 = hours(closedOnly(h1 || [], INTERVAL_MS['1h'], now), INTERVAL_MS['1h']);
  // 15M candles are built from the 5M ones when they are given.
  const c15 = hours(closedOnly(m5 ? fifteenFromFive(m5) : m15 || [], INTERVAL_MS['15min'], now), INTERVAL_MS['15min']);
  const c5 = m5 ? hours(closedOnly(m5, INTERVAL_MS['5min'], now), INTERVAL_MS['5min']) : null;
  if (c4.length < 30 || c1.length < 20 || c15.length < params.lookback15 + 14) {
    return { state: 'offline', reason: 'Not enough candle history to analyse yet.', checks: null };
  }
  const lastClose = new Date(c15[c15.length - 1].t).getTime() + INTERVAL_MS['15min'];
  if (now - lastClose > 2 * 3600e3) {
    return { state: 'offline', reason: 'The market is closed or the candle data is out of date.', checks: null, asOf: c15[c15.length - 1].t };
  }

  const price = c5 && c5.length ? c5[c5.length - 1].c : c15[c15.length - 1].c;
  const atr4 = atr(c4);
  const atr15 = atr(c15);
  const levels = findLevels(c4, params);
  const window = c15.slice(-params.lookback15);
  const liquidity = findLiquidity(c1, new Date(window[0].t).getTime(), params);
  const base = { price, levels, liquidity, asOf: c15[c15.length - 1].t, minRR };

  const nearest = [...levels].sort((a, b) => Math.abs(a.price - price) - Math.abs(b.price - price))[0];
  const zone = atr4 * params.zoneAtr;
  const distance = nearest ? Math.abs(nearest.price - price) : Infinity;
  if (!nearest || distance > zone) {
    // No support or resistance in play: use the structure route (MSS, BOS, IRL, Fib).
    const levelNote = nearest ? `Nearest ${nearest.price > price ? 'resistance' : 'support'} ${nearest.price.toFixed(2)} is ${distance.toFixed(2)} away.` : 'No support or resistance level with two turns.';
    const st = evaluateStructure({ c15, c5, minRR, atr15, params });
    const srChecks = {
      h4: { ok: false, text: nearest ? `Nearest level ${nearest.price.toFixed(2)}, ${distance.toFixed(2)} away` : 'No level with two turns' },
      h1: liquidity.high || liquidity.low ? { ok: null, text: `High ${liquidity.high ? liquidity.high.price.toFixed(2) : 'n/a'}, low ${liquidity.low ? liquidity.low.price.toFixed(2) : 'n/a'}` } : null,
      m15: null,
    };
    const watch = { looking: st.looking || [], seeing: [...(st.seeing || []), levelNote] };
    const common = { ...base, level: nearest || null, checks: srChecks, watch, route: 'structure' };
    if (!st.found) return { ...common, state: 'no-setup', reason: `${levelNote} No structure setup either.` };
    const x = st.setup;
    const long = x.dir === 'buy';
    if (x.stage === 5 && !x.expired) {
      if (x.risk > params.maxStopUsd + 1e-9) return { ...common, state: 'no-setup', direction: x.dir, reason: 'A structure entry formed, but its stop-loss would be too wide, so it was skipped.' };
      if (!(x.rr >= minRR - 1e-9)) return { ...common, state: 'no-setup', direction: x.dir, reason: `A structure entry formed, but it only offers 1:${x.rr.toFixed(1)}.` };
      return {
        ...common, state: x.dir, direction: x.dir, setup: 'structure',
        entry: x.entry, stop: x.stop, target: x.target, rr: x.rr, confirmedAt: x.confirmedAt, filledAt: x.filledAt,
        targetBasis: 'Fib −1 of the move after the liquidity was taken',
        entryZone: x.zone, entryLevel: x.entryLevel, fib: { one: x.one, zero: x.zero }, mss: { tf: x.mss.tf, at: x.mss.t, level: x.mss.level },
        reason: `${x.mss.tf} MSS ${long ? 'up' : 'down'}, 5M BOS, internal liquidity taken, and price pulled back into the Fib 0.62–0.79 zone.`,
      };
    }
    return { ...common, state: x.stage >= 2 && !x.expired ? 'waiting' : 'no-setup', direction: x.dir, reason: [...watch.seeing.slice(0, 1), ...watch.looking.slice(0, 1).map((l) => `Looking for ${l.charAt(0).toLowerCase()}${l.slice(1)}`)].join(' ') };
  }

  const ctx = { level: nearest, levels, liquidity, window, atr4, atr15, minRR, params };
  const buy = evaluateDirection('buy', ctx);
  const sell = evaluateDirection('sell', ctx);
  const preferBuy = price >= nearest.price;
  const best = buy.passed === sell.passed ? (preferBuy ? buy : sell) : buy.passed > sell.passed ? buy : sell;

  const role = best.direction === 'buy' ? 'support' : 'resistance';
  const checks = {
    h4: { ok: true, text: `At ${role} ${nearest.price.toFixed(2)} (${nearest.touches} turns)` },
    h1: { ok: best.sweep, text: best.pool === undefined ? 'No swing to sweep yet' : best.sweep ? `Swept the ${best.direction === 'buy' ? 'low' : 'high'} at ${best.pool.toFixed(2)}` : `${best.direction === 'buy' ? 'Low' : 'High'} at ${best.pool.toFixed(2)} not swept` },
    m15: { ok: best.confirm, text: best.confirm ? 'Retest confirmed' : best.retest ? 'Retested, no confirming close yet' : 'No retest yet' },
  };

  const lvl = nearest.price.toFixed(2);
  const watch = { looking: [], seeing: [`Price ${price.toFixed(2)} at ${role} ${lvl} (${nearest.touches} turns).`] };
  if (best.pool !== undefined) watch.seeing.push(best.sweep ? `Liquidity ${best.direction === 'buy' ? 'below' : 'above'} ${best.pool.toFixed(2)} was swept.` : `Liquidity ${best.direction === 'buy' ? 'below' : 'above'} ${best.pool.toFixed(2)} is not swept yet.`);
  if (!best.sweep) watch.looking.push(best.pool === undefined ? 'A clear swing high or low to form near the level.' : `Price to sweep the liquidity ${best.direction === 'buy' ? 'below' : 'above'} ${best.pool.toFixed(2)}.`);
  else if (!best.retest) watch.looking.push(`Price to come back to the ${role} at ${lvl}.`);
  else if (!best.confirm) watch.looking.push(`A candle to close back ${best.direction === 'buy' ? 'above' : 'below'} ${lvl}.`);
  watch.looking.push('Then an entry with at least 1:3.');
  base.watch = watch;
  base.route = 'support-resistance';

  if (best.passed === 4) {
    return { ...base, state: best.direction, setup: 'support-resistance', level: nearest, checks, direction: best.direction, entry: best.entry, stop: best.stop, target: best.target, rr: best.rr, targetBasis: best.targetBasis, confirmedAt: best.confirmedAt, filledAt: new Date(Date.parse(best.confirmedAt) + INTERVAL_MS['15min']).toISOString(), reason: `All checks passed at the 4H ${role} ${nearest.price.toFixed(2)}.` };
  }
  if (best.expired) {
    checks.m15 = { ok: false, text: 'Confirmed earlier; that entry has passed' };
    return { ...base, state: 'no-setup', level: nearest, checks, direction: best.direction, reason: best.note };
  }
  if (best.passed === 3) {
    // Setup confirmed but the reward is too small: by the plan this is not a trade.
    return { ...base, state: 'no-setup', level: nearest, checks, direction: best.direction, reason: best.note };
  }
  return { ...base, state: 'waiting', level: nearest, checks, direction: best.direction, reason: best.note };
}
