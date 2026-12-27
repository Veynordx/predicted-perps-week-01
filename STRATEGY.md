# Strategy — predicted-perps-week-01 (Veynord Perp Quant)

## The score decides the strategy

The bounty scores annualized **MPPM(gamma=10)** over 8 daily UTC splits
(365 periods/year). Only MPPM > 0 is paid; a liquidation scores -100.
Local arithmetic on the 8-split window (about 6 effective splits after
flat days before the first trade):

| Path | MPPM |
|---|---|
| +0.2%/day x6 + 2 flat | +0.55 |
| +0.5%/day x6 + 2 flat | +1.36 |
| one -1% day, rest flat | -0.48 |
| one -2% day + five +0.3% days | -0.34 |
| alternating +/-1% | -0.18 |

Gamma=10 applies a `(gamma/2) * sigma^2` variance penalty: the worst day
matters more than the average day. Keeping the worst day above roughly
-0.5% of equity is the whole game; headline leverage is how entries die.

## Sizing: small gross is optimal, not timid

- **Gross cap 15% of equity, max 5% per symbol** (BTC/ETH/SOL perps).
  A 3% adverse day across the whole book costs about -0.45% of equity —
  inside the survivable band. Total notional is always far below equity,
  so there is **no effective leverage** and liquidation is practically
  impossible (the API allows up to 5x; we use ~0.15x gross).
- Hourly funding on open positions is a second-order cost at this size,
  checked each session via positions/equity rather than modelled.

## Signal: 72-hour momentum sign, symmetric long/short

- Direction per symbol = sign of 72h momentum from Hyperliquid hourly
  candles (`candleSnapshot` on the public info endpoint; predicted.gg
  serves no quotes). Long and short are symmetric — perps pay for being
  right in either direction, and a one-sided book wastes half the window.
- **Flat when |72h momentum| < 1%**: no signal, no variance donation.
- 72h (not minutes) because the scoring splits are daily; the starter's
  12x60-second moving average is noise at this horizon and churns fills.
- Price sanity is a hard gate: missing/stale candles, out-of-band prices,
  or mid vs last-close disagreement >2% means **no orders that session**.

## Fills without churn

The rules need >=10 window fills, >=80% tagged `mf1.<commit8>.<n>`.
Entries are **staged over four sessions** (35% / 60% / 85% / 100% of
target), so up to 3 symbols x 4 stages + final flatten clears the quota
with economically meaningful orders; if only two symbols are active it
still clears 10. If fills are genuinely at risk late in the window
(<10 with <=2 sessions left), entries split into two tranches and the
evening session is allowed to rebalance. Every order is tagged (100%).

## Risk brakes (flatten and stop, no comeback gamble)

- Cumulative PnL <= **-0.8%** of starting equity -> flatten everything,
  stay flat for the rest of the window.
- Running-day PnL <= **-0.5%** -> flatten everything, stay flat.
- Sessions: morning rebalance (~08:05 WITA), evening risk check
  (~20:05 WITA, trades only on a stop or fills-quota pressure), and a
  final flatten before the window closes (3 Jan 2027 07:48 WITA) so no
  open position can gap into the last split.

## Purity

Only `BTC/ETH/SOL-PERP.HYPERLIQUID` with `asset_class: "crypto"` can ever
be ordered; the symbol whitelist and payload shape are asserted in code
before anything is sent. A spot fill would be out-of-class and fail the
entry, so spot symbols are rejected, never traded. The single resting
BTC-USD bind order (never fills) is placed by the bind flow, not this bot.

## Honest odds

~1,250 submissions for 25 paid places is top-2%; the upper board will
likely include lucky high-variance paths this strategy deliberately does
not chase. The bet here is that most of the field is starter clones,
invalid, or negative-MPPM, and a steady small-positive path with a
protected worst day lands in the paid tail. Expected value is small;
cost is zero (free entry, paper only).
