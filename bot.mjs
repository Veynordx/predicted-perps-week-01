#!/usr/bin/env node
/**
 * Veynord HQ — predicted.gg crypto perps bot (make.fun predicted-perps-week-01)
 *
 * Conservative, anti-lottery strategy for an MPPM (gamma=10) score that must
 * be > 0 for a paid place. See STRATEGY.md for the reasoning.
 *
 * Node stdlib only. No dependencies. Paper trading only.
 *
 * SAFETY DEFAULTS
 * - Dry-run is the default: reads Hyperliquid public prices (read-only, no
 *   key), prints the order plan, sends nothing. `--offline` uses a synthetic
 *   snapshot instead of the network.
 * - Live trading requires ALL of:
 *     --live --session morning|evening|flatten
 *     CT_API_KEY (or PREDICTED_API_KEY) in env (never hard-code, never log)
 *     MF_COMMIT8 = first 8 hex chars of the BOUND repo commit
 *     PREDICTED_ENDPOINTS_VERIFIED=1 (set only after paths/auth/payload have
 *       been checked against the official kit starter for this round)
 * - Purity: only BTC/ETH/SOL `<BASE>-PERP.HYPERLIQUID`, asset_class hard-coded
 *   "crypto". Any spot / non-perp symbol is rejected before an order payload
 *   is built. (The one resting BTC-USD bind order lives outside this bot and
 *   never fills; this bot never places it.)
 * - No effective leverage: gross cap 15% of equity, max 5% per symbol, so
 *   total notional is always far below equity. Liquidation is practically
 *   impossible at this size.
 * - Every order is tagged mf1.<commit8>.<n> (100% tagged; spec needs >=80%).
 *   Tag numbers are burned before sending and never reused.
 * - Price sanity is mandatory: stale/missing/implausible Hyperliquid data
 *   means no orders that session.
 */
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------- config

export const CONFIG = {
  grossCapPct: 15, // hard cap on sum |notional| / equity
  perSymbolCapPct: 5, // max |target| per symbol; 3 symbols x 5% = gross cap
  momentumHours: 72,
  flatBandPct: 1, // flat when |72h momentum| < 1%
  // Staged entry: fraction of full target per successive trading session.
  // 4 stages x up to 3 symbols + final flatten clears the >=10 fills rule
  // without churn; stage advances only after a session that placed orders.
  stageFracs: [0.35, 0.6, 0.85, 1],
  minOrderPctOfEquity: 0.4, // rebalance band; avoids churn
  minOrderPctWhenQuotaTight: 0.15,
  fillsTarget: 12, // spec minimum is 10; keep a buffer for a rejected fill
  // Risk brakes (percent of total equity). Flatten and stop; no comeback.
  cumStopPct: -0.8,
  dayStopPct: -0.5,
  maxOrdersPerSession: 6,
};

export const ASSET_CLASS = 'crypto';
export const SYMBOLS = ['BTC-PERP.HYPERLIQUID', 'ETH-PERP.HYPERLIQUID', 'SOL-PERP.HYPERLIQUID'];
const PERP_RE = /^(BTC|ETH|SOL)-PERP\.HYPERLIQUID$/;
// Broad plausibility bands for price sanity (not trading signals).
const PRICE_BANDS = { BTC: [1000, 2_000_000], ETH: [50, 100_000], SOL: [1, 10_000] };

export function baseOf(symbol) {
  const m = PERP_RE.exec(String(symbol ?? ''));
  return m ? m[1] : null;
}

/** Purity assert: only whitelisted Hyperliquid perps may ever be ordered. */
export function assertPerpSymbol(symbol) {
  if (!PERP_RE.test(String(symbol ?? ''))) {
    throw new Error(`purity: refusing non-perp/spot symbol "${symbol}"`);
  }
  return symbol;
}

export function validateCommit8(commit8) {
  return typeof commit8 === 'string' && /^[0-9a-f]{8}$/.test(commit8);
}

export function makeTag(commit8, n) {
  if (!validateCommit8(commit8)) throw new Error(`invalid commit8: ${commit8}`);
  if (!Number.isInteger(n) || n < 1) throw new Error(`invalid tag counter: ${n}`);
  return `mf1.${commit8}.${n}`;
}

export const TAG_RE = /^mf1\.[0-9a-f]{8}\.\d+$/;

/** MPPM (Goetzmann et al.), gamma=10 punishes downside variance hard. */
export function mppm(periodReturns, gamma = 10) {
  if (!periodReturns.length) return 0;
  const mean = periodReturns.reduce(
    (acc, r) => acc + Math.pow(1 + r, 1 - gamma), 0,
  ) / periodReturns.length;
  const value = Math.log(mean) / (1 - gamma);
  return value === 0 ? 0 : value;
}

function round2(x) { return Math.round(x * 100) / 100; }

/** Sell quantity floored to 2 decimals, as the decimal string orders take. */
export function floorQty2(qty) {
  return (Math.floor(qty * 100 + 1e-9) / 100).toFixed(2);
}

// ---------------------------------------------------------------- signals

/**
 * 72h momentum from Hyperliquid hourly candles
 * ({t, o, c, ...} with t in ms). Returns fraction (e.g. 0.023 = +2.3%) or
 * null when the reference candle ~72h ago is missing/too far off.
 */
export function momentum72(candles, nowMs, hours = CONFIG.momentumHours) {
  if (!Array.isArray(candles) || candles.length < 2) return null;
  const sorted = [...candles]
    .map((c) => ({ t: Number(c.t), c: Number(c.c) }))
    .filter((c) => Number.isFinite(c.t) && Number.isFinite(c.c) && c.c > 0)
    .sort((a, b) => a.t - b.t);
  if (sorted.length < 2) return null;
  const last = sorted[sorted.length - 1];
  if (nowMs - last.t > 2 * 3600_000) return null; // stale feed
  const targetT = last.t - hours * 3600_000;
  let ref = null;
  for (const c of sorted) {
    if (!ref || Math.abs(c.t - targetT) < Math.abs(ref.t - targetT)) ref = c;
  }
  if (!ref || Math.abs(ref.t - targetT) > 2 * 3600_000) return null;
  const mom = last.c / ref.c - 1;
  if (!Number.isFinite(mom) || Math.abs(mom) > 0.5) return null; // implausible
  return mom;
}

/**
 * Price sanity gate. Returns list of problems; empty = safe to trade.
 * Checks presence, plausibility band, and mid vs last-candle-close agreement.
 */
export function priceSanityProblems(prices, lastCloses = {}) {
  const problems = [];
  for (const symbol of SYMBOLS) {
    const base = baseOf(symbol);
    const price = prices[symbol];
    if (!Number.isFinite(price) || price <= 0) {
      problems.push(`${symbol}: missing/non-positive price`);
      continue;
    }
    const [lo, hi] = PRICE_BANDS[base];
    if (price < lo || price > hi) problems.push(`${symbol}: price ${price} outside sanity band [${lo}, ${hi}]`);
    const close = lastCloses[symbol];
    if (Number.isFinite(close) && close > 0 && Math.abs(price / close - 1) > 0.02) {
      problems.push(`${symbol}: mid ${price} disagrees with last candle close ${close} by >2%`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------- planner

/**
 * Pure planning function: snapshot in, orders out. No I/O, fully testable.
 *
 * snapshot = {
 *   equity, prices: {SYM: price}, positions: {SYM: signedQty},
 *   qtyText: {SYM: exactQtyStringFromApi}, momentum: {SYM: frac|null},
 *   cumPnlPct, dayPnlPct, stageIndex, sessionsRemaining, fillsSoFar,
 *   mode: 'morning' | 'evening' | 'flatten'
 * }
 * Orders carry no tag yet; the runner assigns tags from persisted state.
 * Order shape: {symbol, side, notional?|qty?, estDollars, reason}
 *   buy  -> notional (USD string built in payload), opens/adds long or
 *           covers short
 *   sell -> qty (2dp string; exact qtyText on full long close), reduces
 *           long or opens/adds short
 */
export function planSession(snap, cfg = CONFIG) {
  const reasons = [];
  const mode = snap.mode ?? 'morning';
  const stopHit = snap.cumPnlPct <= cfg.cumStopPct || snap.dayPnlPct <= cfg.dayStopPct;
  if (snap.cumPnlPct <= cfg.cumStopPct) reasons.push(`cum stop: ${snap.cumPnlPct}% <= ${cfg.cumStopPct}% -> flatten, no comeback`);
  if (snap.dayPnlPct <= cfg.dayStopPct) reasons.push(`day stop: ${snap.dayPnlPct}% <= ${cfg.dayStopPct}% -> flatten, no comeback`);
  const flatten = mode === 'flatten' || stopHit;
  if (mode === 'flatten') reasons.push('final flatten mode');

  const quotaTight = snap.fillsSoFar < cfg.fillsTarget && snap.sessionsRemaining <= 3;
  // Evening is a risk check only, unless the fills quota needs the session.
  if (mode === 'evening' && !flatten && !quotaTight) {
    reasons.push('evening risk check: no stop hit, holding positions');
    return { orders: [], flatten: false, stopHit, grossPct: currentGrossPct(snap), reasons, aborted: false };
  }
  if (mode === 'evening' && quotaTight && !flatten) {
    reasons.push(`evening rebalance allowed: fills quota tight (${snap.fillsSoFar}/${cfg.fillsTarget})`);
  }

  const stageFrac = flatten ? 0
    : cfg.stageFracs[Math.min(snap.stageIndex ?? cfg.stageFracs.length - 1, cfg.stageFracs.length - 1)];
  if (!flatten) reasons.push(`stage ${(snap.stageIndex ?? 0) + 1}: ${(stageFrac * 100).toFixed(0)}% of full target`);
  const bandPct = quotaTight ? cfg.minOrderPctWhenQuotaTight : cfg.minOrderPctOfEquity;
  // Split entries into two tranches only when fills are genuinely at risk.
  const split = !flatten && snap.fillsSoFar < 10 && snap.sessionsRemaining <= 2;
  if (split) reasons.push('fills at risk: splitting entries into two tranches');

  const orders = [];
  for (const symbol of SYMBOLS) {
    assertPerpSymbol(symbol);
    const price = snap.prices[symbol];
    const qty = snap.positions[symbol] ?? 0;
    if (!Number.isFinite(price) || price <= 0) {
      if (qty !== 0 && flatten) reasons.push(`WARNING ${symbol}: cannot flatten, no sane price`);
      else reasons.push(`skip ${symbol}: no sane price`);
      continue;
    }
    let target = 0;
    if (!flatten) {
      const mom = snap.momentum?.[symbol];
      if (mom === null || mom === undefined || !Number.isFinite(mom)) {
        reasons.push(`skip ${symbol}: momentum unavailable, holding`);
        continue;
      }
      if (Math.abs(mom) * 100 >= cfg.flatBandPct) {
        target = Math.sign(mom) * (cfg.perSymbolCapPct / 100) * snap.equity * stageFrac;
      } else {
        reasons.push(`${symbol}: |72h momentum| ${(Math.abs(mom) * 100).toFixed(2)}% < ${cfg.flatBandPct}% -> flat`);
      }
    }
    // Hard per-symbol cap, whatever the inputs say.
    const cap = (cfg.perSymbolCapPct / 100) * snap.equity;
    target = Math.max(-cap, Math.min(cap, target));

    const current = qty * price;
    const delta = target - current;
    const closing = target === 0 && qty !== 0;
    if (!closing && Math.abs(delta) < (bandPct / 100) * snap.equity) continue;
    if (closing && Math.abs(current) < 1) continue; // dust; not worth an order

    const tranches = split && !closing ? [delta / 2, delta / 2] : [delta];
    for (const d of tranches) {
      if (d > 0) {
        // Buy by notional: opens/adds long, or covers (part of) a short.
        if (d < 1) continue;
        orders.push({
          symbol, side: 'buy', notional: round2(d),
          estDollars: round2(d),
          reason: `target $${round2(target)} vs current $${round2(current)}`,
        });
      } else if (d < 0) {
        let qtyStr;
        if (closing && qty > 0 && tranches.length === 1) {
          qtyStr = snap.qtyText?.[symbol] ?? String(qty); // exact full close
        } else {
          qtyStr = floorQty2(Math.abs(d) / price);
        }
        if (!(Number(qtyStr) > 0)) {
          reasons.push(`skip ${symbol}: sell qty floors to 0.00 at price ${price}`);
          continue;
        }
        orders.push({
          symbol, side: 'sell', qty: qtyStr,
          estDollars: round2(Number(qtyStr) * price),
          reason: `target $${round2(target)} vs current $${round2(current)}`,
        });
      }
    }
  }

  const capped = orders.slice(0, cfg.maxOrdersPerSession);
  if (capped.length < orders.length) reasons.push(`order count capped at ${cfg.maxOrdersPerSession}`);

  // Post-trade gross cap. Reducing/flattening orders are always allowed,
  // even if price moves already pushed the book over the cap.
  const grossPct = postTradeGrossPct(snap, capped);
  const increasesGross = capped.some((o) => {
    const qty = snap.positions[o.symbol] ?? 0;
    return (o.side === 'buy' && qty >= 0) || (o.side === 'sell' && qty <= 0);
  });
  if (grossPct > cfg.grossCapPct + 0.5 && increasesGross && !flatten) {
    reasons.push(`ABORT: post-trade gross ${grossPct.toFixed(1)}% > cap ${cfg.grossCapPct}%`);
    return { orders: [], flatten, stopHit, grossPct, reasons, aborted: true };
  }
  return { orders: capped, flatten, stopHit, grossPct, reasons, aborted: false };
}

function currentGrossPct(snap) {
  if (!(snap.equity > 0)) return 0;
  let gross = 0;
  for (const symbol of SYMBOLS) {
    gross += Math.abs((snap.positions[symbol] ?? 0) * (snap.prices[symbol] ?? 0));
  }
  return (gross / snap.equity) * 100;
}

function postTradeGrossPct(snap, orders) {
  if (!(snap.equity > 0)) return 0;
  let gross = 0;
  for (const symbol of SYMBOLS) {
    const price = snap.prices[symbol] ?? 0;
    let notional = (snap.positions[symbol] ?? 0) * price;
    for (const o of orders) {
      if (o.symbol !== symbol) continue;
      notional += o.side === 'buy' ? o.estDollars : -o.estDollars;
    }
    gross += Math.abs(notional);
  }
  return (gross / snap.equity) * 100;
}

// ---------------------------------------------------------------- payload

/**
 * Build the predicted.gg order payload (shape per official kit starter:
 * POST /v1/orders, market, buy=notional string, sell=qty string,
 * asset_class "crypto", time_in_force "gtc"). Purity is asserted here so no
 * code path can emit a spot or non-perp order.
 */
export function buildOrderPayload(order, tag) {
  assertPerpSymbol(order.symbol);
  if (!TAG_RE.test(tag)) throw new Error(`purity: bad tag "${tag}"`);
  const base = {
    client_order_id: tag,
    symbol: order.symbol,
    asset_class: ASSET_CLASS,
    side: order.side,
    type: 'market',
    time_in_force: 'gtc',
  };
  if (order.side === 'buy') {
    if (!(order.notional > 0)) throw new Error('buy order needs positive notional');
    return { ...base, notional: Number(order.notional).toFixed(2) };
  }
  if (order.side === 'sell') {
    if (!(Number(order.qty) > 0)) throw new Error('sell order needs positive qty');
    return { ...base, qty: String(order.qty) };
  }
  throw new Error(`unknown side "${order.side}"`);
}

/** Assert a payload is pure crypto-perp before it leaves the process. */
export function assertOrderPurity(payload) {
  assertPerpSymbol(payload.symbol);
  if (payload.asset_class !== ASSET_CLASS) throw new Error(`purity: asset_class "${payload.asset_class}" != crypto`);
  if (payload.type !== 'market') throw new Error(`purity: type "${payload.type}" != market`);
  if (payload.side === 'buy' && !('notional' in payload)) throw new Error('purity: buy without notional');
  if (payload.side === 'sell' && !('qty' in payload)) throw new Error('purity: sell without qty');
  return payload;
}

// ---------------------------------------------------------------- state

export function defaultState() {
  return {
    nextTagN: 1, orders: [], halted: false, stopped: false,
    stageIndex: 0, startEquity: null, dayStart: null, // {ymdUtc, equity}
  };
}

export function loadState(path) {
  if (existsSync(path)) return { ...defaultState(), ...JSON.parse(readFileSync(path, 'utf8')) };
  return defaultState();
}

export function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, path); // atomic-ish: a crash never leaves a torn state file
}

// ---------------------------------------------------------------- prices

async function hlInfo(body) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch('https://api.hyperliquid.xyz/info', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`Hyperliquid info HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastErr = err; // one retry: a transient timeout must not skip a session
    }
  }
  throw lastErr;
}

/**
 * Live read-only Hyperliquid snapshot: allMids + 1h candleSnapshot per coin
 * (official public info endpoint, no key). Throws on any sanity problem so
 * callers place no orders on a bad feed.
 */
export async function fetchHyperliquidSnapshot(nowMs = Date.now()) {
  const [mids, ...candleSets] = await Promise.all([
    hlInfo({ type: 'allMids' }),
    ...SYMBOLS.map((symbol) => hlInfo({
      type: 'candleSnapshot',
      req: { coin: baseOf(symbol), interval: '1h', startTime: nowMs - 76 * 3600_000, endTime: nowMs },
    })),
  ]);
  const prices = {};
  const lastCloses = {};
  const momentum = {};
  SYMBOLS.forEach((symbol, i) => {
    prices[symbol] = Number(mids?.[baseOf(symbol)]);
    const candles = candleSets[i];
    const sorted = [...(Array.isArray(candles) ? candles : [])].sort((a, b) => Number(a.t) - Number(b.t));
    lastCloses[symbol] = Number(sorted[sorted.length - 1]?.c);
    momentum[symbol] = momentum72(sorted, nowMs);
  });
  const problems = priceSanityProblems(prices, lastCloses);
  for (const symbol of SYMBOLS) {
    if (momentum[symbol] === null) problems.push(`${symbol}: 72h momentum unavailable/stale`);
  }
  if (problems.length) throw new Error(`price sanity failed: ${problems.join('; ')}`);
  return { prices, lastCloses, momentum };
}

// ---------------------------------------------------------------- simulation

const BASE_PRICES = {
  'BTC-PERP.HYPERLIQUID': 50000,
  'ETH-PERP.HYPERLIQUID': 1600,
  'SOL-PERP.HYPERLIQUID': 60,
};
const SIM_MOMENTUM = {
  'BTC-PERP.HYPERLIQUID': 0.03,
  'ETH-PERP.HYPERLIQUID': -0.025,
  'SOL-PERP.HYPERLIQUID': 0.02,
};

/** Deterministic offline simulation: staged entries, daily marks, final flatten. */
export function simulate({ sessions = 6, equity = 100000, seed = 7, momentum = SIM_MOMENTUM } = {}) {
  let rngState = seed;
  const rand = () => {
    rngState = (rngState + 0x6d2b79f5) | 0;
    let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const prices = { ...BASE_PRICES };
  const positions = {}; // signed qty
  let cash = equity; // margin account: PnL settles into cash on close/mark
  let fills = 0;
  let stageIndex = 0;
  const dailyReturns = [];
  const log = [];
  const equityNow = () => cash + SYMBOLS.reduce(
    (a, s) => a + (positions[s] ?? 0) * prices[s] - (positions[s] ?? 0) * (entryPrice[s] ?? prices[s]), 0);
  const entryPrice = {};

  for (let s = 0; s < sessions; s++) {
    const isLast = s === sessions - 1;
    const dayStart = equityNow();
    const plan = planSession({
      equity: dayStart, prices, positions,
      qtyText: Object.fromEntries(SYMBOLS.map((x) => [x, String(positions[x] ?? 0)])),
      momentum,
      cumPnlPct: ((dayStart / equity) - 1) * 100,
      dayPnlPct: 0,
      stageIndex, sessionsRemaining: sessions - s, fillsSoFar: fills,
      mode: isLast ? 'flatten' : 'morning',
    });
    let traded = false;
    for (const o of plan.orders) {
      const price = prices[o.symbol];
      const dQty = o.side === 'buy' ? o.estDollars / price : -Number(o.qty);
      const before = positions[o.symbol] ?? 0;
      const after = before + dQty;
      // Realise PnL on the closed portion; track weighted entry on adds.
      if (before !== 0 && Math.sign(after) !== Math.sign(before) || (before !== 0 && Math.abs(after) < Math.abs(before))) {
        const closed = Math.min(Math.abs(before), Math.abs(dQty)) * Math.sign(before);
        cash += closed * (price - (entryPrice[o.symbol] ?? price));
      }
      if (after !== 0 && (before === 0 || Math.sign(after) !== Math.sign(before) || Math.abs(after) > Math.abs(before))) {
        const added = Math.abs(after) - (Math.sign(after) === Math.sign(before) ? Math.abs(before) : 0);
        const prevEntry = entryPrice[o.symbol] ?? price;
        entryPrice[o.symbol] = (prevEntry * (Math.abs(after) - added) + price * added) / Math.abs(after);
      }
      positions[o.symbol] = after;
      fills++;
      traded = true;
      log.push({ session: s + 1, ...o, tag: makeTag('deadbeef', fills) });
    }
    if (traded && stageIndex < CONFIG.stageFracs.length - 1) stageIndex++;
    // End-of-day marks: drift in momentum direction + noise (perp-like vol).
    for (const symbol of SYMBOLS) {
      const drift = Math.sign(momentum[symbol] ?? 0) * 0.004;
      prices[symbol] *= 1 + drift + (rand() - 0.5) * 0.02;
    }
    dailyReturns.push(equityNow() / dayStart - 1);
  }
  const endEquity = equityNow();
  return {
    sessions, fills, taggedPct: 100,
    startEquity: equity, endEquity: round2(endEquity),
    cumReturnPct: round2(((endEquity / equity) - 1) * 10000) / 100,
    grossPct: round2(currentGrossPct({ equity: endEquity, prices, positions }) * 100) / 100,
    dailyReturns, mppmGamma10: mppm(dailyReturns, 10), log,
  };
}

// ---------------------------------------------------------------- runner

async function apiFetch(path, { method = 'GET', body } = {}) {
  const base = process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg';
  const key = process.env.CT_API_KEY || process.env.PREDICTED_API_KEY;
  if (!key) throw new Error('CT_API_KEY / PREDICTED_API_KEY not set');
  const res = await fetch(`${base.replace(/\/$/, '')}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep raw */ }
  if (!res.ok) throw new Error(`API ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return json;
}

function sessionsRemainingGuess() {
  // Window closes 2027-01-03T00:48Z (3 Jan 07:48 WITA); ~2 sessions/day.
  const closeMs = Date.UTC(2027, 0, 3, 0, 48);
  const days = Math.max(0, (closeMs - Date.now()) / 86400_000);
  return Math.max(1, Math.ceil(days * 2));
}

async function runOnce({ live, session, offline }) {
  const commit8 = (process.env.MF_COMMIT8 || process.env.RACE_COMMIT8 || '').toLowerCase();
  const statePath = process.env.STATE_FILE || new URL('./state-perps.json', import.meta.url).pathname;
  const state = loadState(statePath);
  if (state.halted) throw new Error('state.halted=true: manual reconcile required before trading');

  // Prices first, for every mode: a bad feed means no orders, live or dry.
  let snapshot;
  if (offline) {
    snapshot = { prices: { ...BASE_PRICES }, momentum: { ...SIM_MOMENTUM } };
  } else {
    snapshot = await fetchHyperliquidSnapshot();
  }

  if (!live) {
    const equity = Number(process.env.PAPER_EQUITY_USD || 100000);
    const plan = planSession({
      equity, prices: snapshot.prices, positions: {}, qtyText: {},
      momentum: snapshot.momentum, cumPnlPct: 0, dayPnlPct: 0,
      stageIndex: state.stageIndex,
      sessionsRemaining: Number(process.env.SESSIONS_REMAINING || sessionsRemainingGuess()),
      fillsSoFar: state.orders.filter((o) => o.status === 'filled' || o.status === 'submitted').length,
      mode: session,
    });
    const tagPreview = validateCommit8(commit8)
      ? plan.orders.map((_, i) => makeTag(commit8, state.nextTagN + i))
      : plan.orders.map(() => 'mf1.<commit8>.<n>  (set MF_COMMIT8)');
    console.log(JSON.stringify({
      mode: `dry-run (${session})`, equity,
      prices: snapshot.prices,
      momentum72hPct: Object.fromEntries(
        Object.entries(snapshot.momentum).map(([k, v]) => [k, v === null ? null : round2(v * 10000) / 100])),
      ...plan, tagPreview,
      payloadPreview: plan.orders.map((o, i) => buildOrderPayload(o, validateCommit8(commit8) ? tagPreview[i] : 'mf1.00000000.1')),
    }, null, 2));
    return;
  }

  // ---- live gates: every one must pass, in order ----
  if (!process.env.CT_API_KEY && !process.env.PREDICTED_API_KEY) throw new Error('live: CT_API_KEY not set');
  if (!validateCommit8(commit8)) throw new Error('live: MF_COMMIT8 must be 8 hex chars of the bound commit');
  if (process.env.PREDICTED_ENDPOINTS_VERIFIED !== '1') {
    throw new Error('live: set PREDICTED_ENDPOINTS_VERIFIED=1 only after checking paths/auth/payload vs the official kit starter');
  }
  if (existsSync(new URL('./KILL', import.meta.url).pathname)) throw new Error('live: KILL file present');
  if (state.stopped && session !== 'flatten') {
    console.log('live: risk stop previously hit; staying flat (flatten session still allowed)');
    return;
  }

  const account = await apiFetch('/v1/account');
  const equity = Number(account?.equity ?? account?.portfolio_value ?? account?.balance);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('live: could not read equity from account response');

  const positionsRaw = await apiFetch('/v1/positions');
  const positions = {};
  const qtyText = {};
  for (const p of Array.isArray(positionsRaw) ? positionsRaw : positionsRaw.items ?? positionsRaw.positions ?? []) {
    const qty = Number(p.qty ?? p.quantity ?? 0);
    if (qty === 0) continue;
    // Purity: refuse to trade around any unexpected (spot/non-perp) position.
    assertPerpSymbol(p.symbol);
    const ac = String(p.asset_class ?? p.assetClass ?? ASSET_CLASS).toLowerCase();
    if (ac !== ASSET_CLASS) throw new Error(`live: unexpected asset_class "${ac}" for ${p.symbol}; halting`);
    positions[p.symbol] = qty;
    qtyText[p.symbol] = String(p.qty ?? qty);
  }

  if (state.startEquity === null) state.startEquity = equity;
  const ymdUtc = new Date().toISOString().slice(0, 10);
  if (!state.dayStart || state.dayStart.ymdUtc !== ymdUtc) {
    state.dayStart = { ymdUtc, equity };
  }
  const cumPnlPct = process.env.CUM_PNL_PCT !== undefined
    ? Number(process.env.CUM_PNL_PCT)
    : ((equity / state.startEquity) - 1) * 100;
  const dayPnlPct = process.env.DAY_PNL_PCT !== undefined
    ? Number(process.env.DAY_PNL_PCT)
    : ((equity / state.dayStart.equity) - 1) * 100;

  const plan = planSession({
    equity, prices: snapshot.prices, positions, qtyText,
    momentum: snapshot.momentum, cumPnlPct, dayPnlPct,
    stageIndex: state.stageIndex,
    sessionsRemaining: Number(process.env.SESSIONS_REMAINING || sessionsRemainingGuess()),
    fillsSoFar: state.orders.filter((o) => o.status === 'filled' || o.status === 'submitted').length,
    mode: session,
  });
  console.log(JSON.stringify({ mode: `live-plan (${session})`, equity, cumPnlPct, dayPnlPct, ...plan }, null, 2));
  if (plan.aborted) throw new Error('live: plan aborted by risk cap');
  if (plan.stopHit) state.stopped = true;

  let traded = false;
  for (const order of plan.orders) {
    const tag = makeTag(commit8, state.nextTagN);
    state.nextTagN += 1; // burn the number before sending; never reuse
    const payload = assertOrderPurity(buildOrderPayload(order, tag));
    const record = { tag, ...order, status: 'pending', at: new Date().toISOString() };
    state.orders.push(record);
    saveState(statePath, state);
    try {
      const resp = await apiFetch('/v1/orders', { method: 'POST', body: payload });
      record.status = resp?.order?.status ?? 'submitted';
      record.responseId = resp?.receipt?.order_id ?? resp?.order?.id ?? resp?.id ?? null;
      traded = true;
    } catch (err) {
      // Unknown outcome: the order may exist server-side. Halt, don't retry
      // blindly and double up. A human reconciles against the agent page.
      record.status = 'unknown';
      state.halted = true;
      saveState(statePath, state);
      throw new Error(`order ${tag} outcome unknown (${err.message}); halted for reconcile`);
    }
    saveState(statePath, state);
    console.log(`submitted ${tag} ${order.side} ${order.notional ? `$${order.notional}` : order.qty} ${order.symbol}`);
  }
  if (traded && !plan.flatten && state.stageIndex < CONFIG.stageFracs.length - 1) {
    state.stageIndex += 1;
  }
  saveState(statePath, state);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = process.argv.slice(2);
  const sessionIdx = args.indexOf('--session');
  const session = sessionIdx >= 0 ? args[sessionIdx + 1] : 'morning';
  if (args.includes('--help') || !['morning', 'evening', 'flatten'].includes(session)) {
    console.log([
      'Usage:',
      '  node bot.mjs --dry-run [--session morning|evening|flatten] [--offline]',
      '  node bot.mjs --simulate [sessions]',
      '  node bot.mjs --live --session morning|evening|flatten   (env gates apply)',
    ].join('\n'));
    if (!args.includes('--help')) process.exit(1);
  } else if (args.includes('--simulate')) {
    const n = Number(args[args.indexOf('--simulate') + 1] || 6);
    console.log(JSON.stringify(simulate({ sessions: n }), null, 2));
  } else {
    runOnce({
      live: args.includes('--live'),
      session,
      offline: args.includes('--offline'),
    }).catch((err) => {
      console.error(`ERROR: ${err.message}`);
      process.exit(1);
    });
  }
}
