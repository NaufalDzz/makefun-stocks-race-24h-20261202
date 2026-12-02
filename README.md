# xStocks Causal Regime & Vol-Targeted 24h Race Bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/NaufalDzz/makefun-stocks-race-24h-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/NaufalDzz/makefun-stocks-race-24h-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Strictly causal, friction-aware, volatility-targeted multi-asset trading bot for the four Solana Raydium CLMM xStock pools (`NVDAX`, `QQQX`, `SPYX`, `TSLAX`) against `USDC` on the [make.fun 24h Tokenized Stocks Race](https://make.fun/bounty/stocks-race-24h-20261202-0400).

## Strategy Overview
- **Strictly Causal Online Signals:** 24m/72m/180m EMAs, expanding session TWAP, 120m/240m range channels, conjunctive 60m/120m Kaufman Efficiency Ratio (`ER`), volatility-normalized return z-scores, and cross-asset basket breadth — zero dev-window timestamps, zero symbol hardcoding, zero lookahead.
- **Volatility-Targeted & Depth-Aware Sizing:** Inverse-volatility risk budgeting capped by constant-product pool depth (`c_depth`) to keep per-fill price impact low while clearing the ~40–42 bps round-trip friction hurdle.
- **Asymmetric Two-Tranche Exits & Whipsaw Circuit Breaker:** Volatility-scaled stop-loss, broad-basket crash shield, 50% partial profit-lock with a macro trend runner, and a causal consecutive-loss regime throttle.
- **Capital-Preserving Guardrail:** Guarantees `>= 20` filled trades and `<= 25%` max drawdown across bull, bear, crash, chop, and quiet sessions.

## Run
```bash
node main.ts
```
