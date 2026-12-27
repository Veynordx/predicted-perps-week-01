import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONFIG, SYMBOLS, ASSET_CLASS, assertPerpSymbol, assertOrderPurity,
  makeTag, validateCommit8, TAG_RE, mppm, momentum72, priceSanityProblems,
  planSession, simulate, buildOrderPayload, floorQty2,
} from '../bot.mjs';

const BTC = 'BTC-PERP.HYPERLIQUID';
const ETH = 'ETH-PERP.HYPERLIQUID';
const SOL = 'SOL-PERP.HYPERLIQUID';
const PRICES = { [BTC]: 50000, [ETH]: 1600, [SOL]: 60 };
const MOM = { [BTC]: 0.03, [ETH]: -0.025, [SOL]: 0.02 };
const baseSnap = {
  equity: 100000, prices: PRICES, positions: {}, qtyText: {}, momentum: MOM,
  cumPnlPct: 0, dayPnlPct: 0, stageIndex: 3, sessionsRemaining: 6,
  fillsSoFar: 0, mode: 'morning',
};

test('universe is exactly the three whitelisted perps; caps sum to gross cap', () => {
  assert.deepEqual(SYMBOLS, [BTC, ETH, SOL]);
  assert.equal(SYMBOLS.length * CONFIG.perSymbolCapPct, CONFIG.grossCapPct);
  assert.equal(ASSET_CLASS, 'crypto');
});

test('purity: spot and non-perp symbols are rejected everywhere', () => {
  for (const bad of ['BTC-USD', 'BTC', 'ETH-PERP.BINANCE', 'DOGE-PERP.HYPERLIQUID', 'SPY', '', null]) {
    assert.throws(() => assertPerpSymbol(bad), /purity/);
  }
  for (const good of SYMBOLS) assert.equal(assertPerpSymbol(good), good);
  assert.throws(
    () => buildOrderPayload({ symbol: 'BTC-USD', side: 'buy', notional: 100 }, 'mf1.deadbeef.1'),
    /purity/,
  );
  assert.throws(() => assertOrderPurity({
    symbol: BTC, asset_class: 'stock', type: 'market', side: 'buy', notional: '1.00',
  }), /purity/);
});

test('tag format mf1.<commit8>.<n>', () => {
  assert.equal(makeTag('a1b2c3d4', 7), 'mf1.a1b2c3d4.7');
  assert.match(makeTag('0123abcd', 123), TAG_RE);
  assert.ok(validateCommit8('deadbeef'));
  assert.ok(!validateCommit8('DEADBEEF'));
  assert.ok(!validateCommit8('abc'));
  assert.throws(() => makeTag('nope', 1));
  assert.throws(() => makeTag('deadbeef', 0));
});

test('MPPM gamma=10 punishes variance (anti-lottery core)', () => {
  assert.ok(mppm([0.001, 0.001, 0.001, 0.001, 0.001]) > 0);
  assert.ok(mppm([0.02, -0.02, 0.02, -0.02, 0]) < 0);
  assert.ok(mppm([0.004, 0.004, 0.004, 0.004, -0.02]) < 0);
  assert.equal(mppm([0, 0, 0]), 0);
});

test('momentum72 reads the candle ~72h back and rejects stale/implausible data', () => {
  const now = Date.UTC(2026, 11, 28, 1, 5);
  const candles = [];
  for (let h = 76; h >= 0; h--) {
    candles.push({ t: now - h * 3600_000, c: String(100 + (76 - h) * 0.1) });
  }
  const mom = momentum72(candles, now);
  // last close 107.6, 72h-ago close 100.4
  assert.ok(Math.abs(mom - (107.6 / 100.4 - 1)) < 1e-9);
  assert.equal(momentum72(candles, now + 5 * 3600_000), null); // stale
  assert.equal(momentum72(candles.slice(-10), now), null); // no 72h reference
  assert.equal(momentum72([], now), null);
  const wild = candles.map((c, i) => (i === candles.length - 1 ? { ...c, c: '1000' } : c));
  assert.equal(momentum72(wild, now), null); // >50% move = implausible feed
});

test('price sanity gate catches missing, out-of-band and disagreeing prices', () => {
  assert.deepEqual(priceSanityProblems(PRICES, PRICES), []);
  assert.ok(priceSanityProblems({ ...PRICES, [BTC]: 0 }).length > 0);
  assert.ok(priceSanityProblems({ ...PRICES, [SOL]: 0.001 }).length > 0);
  assert.ok(priceSanityProblems(PRICES, { ...PRICES, [ETH]: 1200 }).length > 0);
});

test('full-stage plan: long BTC/SOL by notional, short ETH by qty, caps respected', () => {
  const plan = planSession(baseSnap);
  assert.ok(!plan.aborted);
  assert.equal(plan.orders.length, 3);
  const bySymbol = Object.fromEntries(plan.orders.map((o) => [o.symbol, o]));
  assert.equal(bySymbol[BTC].side, 'buy');
  assert.equal(bySymbol[BTC].notional, 5000); // 5% of equity
  assert.equal(bySymbol[SOL].side, 'buy');
  assert.equal(bySymbol[ETH].side, 'sell'); // negative momentum -> short
  assert.equal(bySymbol[ETH].qty, floorQty2(5000 / 1600));
  assert.ok(plan.grossPct <= CONFIG.grossCapPct + 0.5, `gross ${plan.grossPct}%`);
  for (const o of plan.orders) assert.ok(o.estDollars <= 0.05 * baseSnap.equity + 1);
});

test('flat band: |momentum| < 1% means no position; missing momentum holds', () => {
  const plan = planSession({
    ...baseSnap,
    momentum: { [BTC]: 0.005, [ETH]: -0.009, [SOL]: null },
  });
  assert.equal(plan.orders.length, 0);
  // Existing position with flat signal is closed, not held.
  const closing = planSession({
    ...baseSnap,
    positions: { [BTC]: 0.1 }, qtyText: { [BTC]: '0.10' },
    momentum: { [BTC]: 0.002, [ETH]: 0, [SOL]: 0 },
  });
  assert.equal(closing.orders.length, 1);
  assert.equal(closing.orders[0].side, 'sell');
  assert.equal(closing.orders[0].qty, '0.10'); // exact full close
});

test('staged entry: stage 1 deploys 35% of target, later stages top up', () => {
  const s1 = planSession({ ...baseSnap, stageIndex: 0 });
  const btc1 = s1.orders.find((o) => o.symbol === BTC);
  assert.equal(btc1.notional, 1750);
  // After stage 1 fills, stage 2 adds the next slice only.
  const positions = { [BTC]: 1750 / 50000, [ETH]: -1.09, [SOL]: 1750 / 60 };
  const s2 = planSession({ ...baseSnap, stageIndex: 1, positions });
  const btc2 = s2.orders.find((o) => o.symbol === BTC);
  assert.ok(Math.abs(btc2.notional - 1250) < 1); // 60% of 5000 - 1750
});

test('risk stops flatten everything and never open new risk', () => {
  const positions = { [BTC]: 0.1, [ETH]: -3.12, [SOL]: 83.33 };
  const qtyText = { [BTC]: '0.10', [ETH]: '-3.12', [SOL]: '83.33' };
  for (const snap of [
    { ...baseSnap, positions, qtyText, cumPnlPct: -0.8 },
    { ...baseSnap, positions, qtyText, cumPnlPct: -2 },
    { ...baseSnap, positions, qtyText, dayPnlPct: -0.5 },
    { ...baseSnap, positions, qtyText, mode: 'flatten' },
  ]) {
    const plan = planSession(snap);
    assert.ok(plan.flatten);
    assert.equal(plan.orders.length, 3);
    const bySymbol = Object.fromEntries(plan.orders.map((o) => [o.symbol, o]));
    assert.equal(bySymbol[BTC].side, 'sell');
    assert.equal(bySymbol[BTC].qty, '0.10'); // exact close of long
    assert.equal(bySymbol[ETH].side, 'buy'); // cover short by notional
    assert.ok(Math.abs(bySymbol[ETH].notional - 3.12 * 1600) < 1);
    assert.ok(plan.grossPct < 0.5, `post-flatten gross ${plan.grossPct}%`);
  }
  // Just above the stops: no flatten.
  const ok = planSession({ ...baseSnap, cumPnlPct: -0.79, dayPnlPct: -0.49 });
  assert.ok(!ok.flatten);
});

test('evening session is risk-check only unless quota tight or stop hit', () => {
  const evening = planSession({ ...baseSnap, mode: 'evening' });
  assert.equal(evening.orders.length, 0);
  const eveningStop = planSession({
    ...baseSnap, mode: 'evening', dayPnlPct: -0.6,
    positions: { [BTC]: 0.1 }, qtyText: { [BTC]: '0.10' },
  });
  assert.ok(eveningStop.flatten);
  assert.equal(eveningStop.orders.length, 1);
  const eveningQuota = planSession({
    ...baseSnap, mode: 'evening', fillsSoFar: 4, sessionsRemaining: 2,
  });
  assert.ok(eveningQuota.orders.length > 0);
});

test('fills quota: split tranches when fills at risk late in the window', () => {
  const plan = planSession({ ...baseSnap, fillsSoFar: 3, sessionsRemaining: 2 });
  assert.ok(plan.orders.length > 3);
  assert.ok(plan.orders.length <= CONFIG.maxOrdersPerSession);
  const btcOrders = plan.orders.filter((o) => o.symbol === BTC);
  assert.equal(btcOrders.length, 2);
  assert.equal(btcOrders[0].notional + btcOrders[1].notional, 5000);
});

test('order payload shape matches kit starter (market, notional/qty strings)', () => {
  const buy = buildOrderPayload({ symbol: BTC, side: 'buy', notional: 1750 }, 'mf1.deadbeef.1');
  assert.deepEqual(buy, {
    client_order_id: 'mf1.deadbeef.1', symbol: BTC, asset_class: 'crypto',
    side: 'buy', type: 'market', time_in_force: 'gtc', notional: '1750.00',
  });
  const sell = buildOrderPayload({ symbol: ETH, side: 'sell', qty: '3.12' }, 'mf1.deadbeef.2');
  assert.equal(sell.qty, '3.12');
  assert.ok(!('notional' in sell));
  assert.equal(assertOrderPurity(buy), buy);
  assert.equal(assertOrderPurity(sell), sell);
  assert.throws(() => buildOrderPayload({ symbol: BTC, side: 'buy', notional: 0 }, 'mf1.deadbeef.3'));
  assert.throws(() => buildOrderPayload({ symbol: BTC, side: 'sell', qty: '0.00' }, 'mf1.deadbeef.3'));
});

test('rebalance band avoids churn; sign flip crosses through zero in one order', () => {
  const atTarget = planSession({
    ...baseSnap,
    positions: { [BTC]: 0.1, [ETH]: -3.12, [SOL]: 83.33 },
  });
  assert.equal(atTarget.orders.length, 0);
  const flip = planSession({
    ...baseSnap,
    positions: { [BTC]: 0.1 }, qtyText: { [BTC]: '0.10' },
    momentum: { [BTC]: -0.04, [ETH]: 0, [SOL]: 0 },
  });
  assert.equal(flip.orders.length, 1);
  assert.equal(flip.orders[0].side, 'sell');
  assert.equal(flip.orders[0].qty, floorQty2(10000 / 50000)); // +5k -> -5k
});

test('simulation: >=10 tagged fills, ends flat, gross never above cap', () => {
  const sim = simulate({ sessions: 6 });
  assert.ok(sim.fills >= 10, `fills ${sim.fills}`);
  assert.equal(sim.taggedPct, 100);
  assert.ok(sim.grossPct < 0.5, `final gross ${sim.grossPct}%`);
  for (const entry of sim.log) {
    assert.match(entry.tag, TAG_RE);
    assert.ok(SYMBOLS.includes(entry.symbol));
  }
  // Deterministic.
  assert.equal(simulate({ sessions: 6 }).endEquity, sim.endEquity);
});

test('simulation with only two active symbols still clears 10 fills', () => {
  const sim = simulate({
    sessions: 6,
    momentum: { [BTC]: 0.03, [ETH]: -0.025, [SOL]: 0.003 },
  });
  assert.ok(sim.fills >= 10, `fills ${sim.fills}`);
});
