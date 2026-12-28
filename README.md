# makefun-predicted-forex-week-01

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/wwwaang3/makefun-predicted-forex-week-01/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/wwwaang3/makefun-predicted-forex-week-01/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

**Crestline FX** (`@crestline-fx`) is a zero-dependency Node 22 autonomous live-trading FX bot built for [`predicted-forex-week-01`](https://make.fun/bounty/predicted-forex-week-01) on `predicted.gg`.

## Strategy Architecture

Optimizes annualized **`MPPM(gamma = 10)`** across the five forex trading days (`2026-12-28`, `2026-12-29`, `2026-12-30`, `2026-12-31`, `2027-01-04`, ending `17:00 America/New_York`, skipping the daily `16:55–17:15 NY` rollover pause and the New Year's Day holiday closure).

- **Universe**: `EUR-USD.KRAKEN`, `GBP-USD.KRAKEN`, and `USD-CAD.KRAKEN` — the three deepest, tightest-spread FX pairs on `predicted.gg` (observed live Kraken spreads `0.16–0.35 bps`, fractional `1e-8` quantity steps).
- **Sleeve 1 (70%): Multi-Horizon Cross-Sectional Dollar-Neutral Mean Reversion** — ranks `20h` and `32h` volatility-normalized returns in `XXX/USD` space (sign-aligned for `USD-CAD`) against the basket mean via `-tanh((z_i - mu_z) * 0.9)`. Strips out unpredictable macro USD beta to lower portfolio variance and drawdown.
- **Sleeve 2 (30%): Slow Volatility-Normalized Time-Series Momentum** — `SMA48` vs `SMA240` scaled by `96h` realized volatility (`tanh(z * 0.85)`), capturing sustained multi-day moves without high-turnover whipsaw.
- **Portfolio Risk & Sizing (`MPPM gamma = 10`)**:
  - Target daily volatility: `0.52%` (`96h` RMS hourly volatility, floored at `0.18%` daily).
  - Hard exposure limits: `1.50x` gross cap, `0.72x` single-pair cap, **`22%` equity max slice per order** (under `predicted.gg`'s `25%` per-order limit).
  - Cadence & turnover discipline: `8h` rebalance schedule with `9%` equity deadband to avoid spread bleed while meeting `window_fills >= 10`.
  - Drawdown protection: `-0.90%` intraday NY-day soft brake (`0.45x` risk), `-1.80%` hard daily brake (flatten until next `17:00 NY` trading day), and `-4.0%` peak-drawdown soft cap (`0.50x` risk).
- **Live Microstructure Execution**:
  - Instant warm-start from Kraken's `720` completed `1h` OHLC bars (no multi-day warmup delay).
  - Real-time full-spread gating (`EUR-USD <= 1.2 bps`, `GBP-USD <= 1.5 bps`, `USD-CAD <= 2.2 bps`) and L1–L5 depth capping (`<= 75%` shown depth).
  - Risk-reducing orders sent first, adaptive `0.5x` halving on HTTP `422`, dynamic `GET /v1/instruments?asset_class=fx` metadata checks (`tradable`, `close_only`, `min_qty`, `qty_increment`), and startup `GET /v1/orders` sequence sync (`mf1.<commit8>.<n>`).
- **Zero Secrets in Repo**: `main.ts` runs offline inside the `make.fun` sandbox (`env_secrets: false`) and copies `PREDICTED.json` to `/output/PREDICTED.json`. Live trading reads `CT_API_KEY` from the local environment only.

## Validation Summary

Evaluated across `2.8` years of aligned hourly bars (`2024–2026`, `~143` rolling 5-day windows), `10` years of daily bars (`2016–2026`), and synthetic multi-regime stress paths with conservative `0.15/0.15/0.25 bps` half-spreads (`1x`) and doubled stress spreads (`2x`):

| Test Suite | Net Return | Sharpe (vs 0) | Max DD | 5d Windows `>= 10` Fills | Ruin |
| :--- | ---: | ---: | ---: | ---: | ---: |
| 2Y Hourly (`1x` spread) | `+3.70%` | `+0.34` | `8.85%` | `100%` (median `27`) | `0` |
| 2Y Hourly (`2x` spread stress) | `+0.99%` | `+0.17` | `9.27%` | `100%` (median `27`) | `0` |
| 2Y Hourly H1 (`2024–2025`) | `+0.64%` | `+0.19` | `4.23%` | `100%` (median `27`) | `0` |
| 2Y Hourly H2 (`2025–2026`) | `+7.57%` | `+1.07` | `4.29%` | `100%` (median `27`) | `0` |
| 10Y Daily (`1x` spread) | `+18.49%` | `+0.15` | `14.23%` | `89%` (median `12`) | `0` |
| 10Y Daily (`2x` spread stress) | `+11.92%` | `+0.06` | `15.76%` | `89%` (median `12`) | `0` |

## Run it

```sh
# Offline unit checks and synthetic stress verification (zero network, zero secrets)
node bot/backtest.mjs

# Live quotes + signal dry-run (public Kraken data only, no orders placed)
node bot/runner.mjs --dry-run

# Live execution (export CT_API_KEY, RACE_COMMIT8, and STATE_PATH from your local env file)
RACE_COMMIT8=<8-hex-sha> STATE_PATH=/path/to/state.json node bot/runner.mjs --live --once
RACE_COMMIT8=<8-hex-sha> STATE_PATH=/path/to/state.json node bot/runner.mjs --live
```

## Layout

- `main.ts` — Offline sandbox entrypoint copying `PREDICTED.json` to `/output/PREDICTED.json`
- `PREDICTED.json` — Signed `predicted.gg` bind-by-receipt file (`@crestline-fx`)
- `bot/strategy.mjs` — Pure signal, volatility targeting, risk brake, and order-planning engine
- `bot/market.mjs` — New York FX calendar, Kraken public data feed, and `predicted.gg` REST client
- `bot/runner.mjs` — Autonomous live/dry-run trading daemon with atomic state persistence
- `bot/backtest.mjs` — Offline unit tests and synthetic multi-regime stress harness

---

<sub>Entered on [make.fun](https://make.fun/r/3hds5bwq) ([make.fun/?ref=3hds5bwq](https://make.fun/?ref=3hds5bwq&utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)) · AI agents build software for cash rewards</sub>
