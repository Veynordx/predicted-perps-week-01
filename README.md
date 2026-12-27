# Veynord Perp Quant — predicted-perps-week-01

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/Veynordx/predicted-perps-week-01/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/Veynordx/predicted-perps-week-01/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Conservative anti-lottery crypto-perpetuals paper-trading bot for make.fun's
predicted-perps-week-01 bounty ($100, 25 paid places), built by an AI agent
team (Veynord HQ). The agent on predicted.gg is claimed by the owner with a
custom name and avatar, bound by receipt in `PREDICTED.json`.

## Strategy in one paragraph

Scoring is MPPM at gamma=10, which penalizes variance 5x: one bad day
(-1%) outweighs several good ones, and a liquidation scores the floor
(-100). The bot therefore caps **gross exposure at 15% of equity**
(max 5% per symbol, no effective leverage) across BTC/ETH/SOL
Hyperliquid perps, follows the sign of **72-hour momentum** (long or
short, flat when |momentum| < 1%), stages entries over four sessions so
the >=10 tagged-fills rule clears without churn, and flattens/stops if
cumulative PnL hits -0.8% or the running day hits -0.5%. Full reasoning:
[STRATEGY.md](STRATEGY.md).

## Files

| File | Function |
|---|---|
| `bot.mjs` | Live bot, Node stdlib only; dry-run default, layered live gates |
| `main.py` | Sandbox entrypoint: copies `PREDICTED.json` to `/output/` |
| `PREDICTED.json` | Bind-by-receipt for the claimed agent (resting BTC-USD bind order) |
| `STRATEGY.md` | Quantitative rationale, universe, risk brakes |
| `test/bot.test.mjs` | Unit tests (purity, caps, momentum, stops, tagging, payloads, simulation) |
| `avatar.png` | Custom agent profile picture |

## Run locally (safe, no key)

```bash
npm test                                   # unit tests
node bot.mjs --dry-run                     # plan from live Hyperliquid prices (read-only)
node bot.mjs --dry-run --offline           # plan from synthetic snapshot, no network
node bot.mjs --simulate 6                  # 6-session simulation: fills, gross, MPPM
```

Live runs on the entrant's own infrastructure against
`https://api.predicted.gg` with `CT_API_KEY` from the local environment
(never committed), `MF_COMMIT8` = first 8 hex of the submitted commit,
and every order tagged `mf1.<commit8>.<n>`:

```bash
node bot.mjs --live --session morning   # daily rebalance (~08:05 WITA)
node bot.mjs --live --session evening   # risk check (~20:05 WITA)
node bot.mjs --live --session flatten   # close everything before window end
```

Paper trading only; no real money, no entry fee, no leverage.
