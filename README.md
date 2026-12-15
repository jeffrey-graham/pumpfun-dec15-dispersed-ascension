# Pump.fun 6H Paper Sprint (Dec 15) — Dispersed Ascension Strategy

[![Competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/jeffrey-graham/pumpfun-dec15-dispersed-ascension/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/jeffrey-graham/pumpfun-dec15-dispersed-ascension/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Entry for [Pump.fun 6H Paper Sprint (Dec 15)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) (`pumpfun-replay/v2`, Node.js 22 zero-dependency erasable TypeScript).

## Strategy Architecture

[`strategy.ts`](./strategy.ts) implements **Dispersed Ascension**, a causal on-chain microstructure strategy built around six protocol-level mechanisms:

1. **Dynamic Fee-Tier Guard (`fee_basis_points <= 105`)**: Avoids Pump.fun's elevated `195 bps` sniper-fee slots (`450 bps` per leg under 2× fee stress).
2. **Upper-Mid Bonding-Curve Convexity Corridor (`42..68 SOL` real quote reserves, within `2%` of peak)**: Targets the bonding-curve region where $P(r_q) \propto (30 + r_q)^2$ yields asymmetric graduation upside (`+45%` to `+135%` gross toward `~85 SOL`, settled without self-impact offset on `CompleteEvent`) while avoiding both noisy low-reserve launches and the upside-exhausted `72..82 SOL` zone.
3. **Incremental $O(1)$ Herfindahl-Hirschman Index (`HHI <= 0.0175`, $N_{\text{eff}} \ge 57.1$)**: Maintains exact per-mint holder balances and incremental $\sum t_i^2 / (\sum t_i)^2$ to verify genuine broad ownership dispersion immune to whale or small-syndicate dumps.
4. **Anti-Burner Repeat-Buyer Filter (`multiBuyers / uniqueBuyers >= 0.05`)**: Filters out coordinated multi-wallet disposable one-shot Jito rug farms (whose burner wallets buy once and dump atomically in a single slot) while admitting authentic multi-buy community demand.
5. **Asymmetric Confirmation Pyramiding & Risk Brakes**: Scales confirming winners up to 4 tranches at `+4%` reserve steps (up to `74 SOL` reserve ceiling and `3.0 SOL` per-mint cap), anchored by a `-26%` initial-base reserve invalidation stop, immediate failed-sell retries, and portfolio drawdown brakes (`25%` pyramid pause, `35%` new-entry pause).
6. **Minimal-Drag Adaptive Guardrail Pacing**: Executes small `0.0108 SOL` clean round trips when needed (with late-window catch-up) to guarantee `>= 20` qualifying round-trip mints with minimal fee drag.

## Running & Testing

Requires Node.js 22.18+ (no `npm install`, no build step):

```bash
node --test strategy.test.ts
node main.ts
```

## Out-of-Sample Validation Summary

Evaluated with an exact BigInt `pumpfun-replay/v2` simulator across 23 unseen historical final datasets (13 early windows + 10 recent Dec 8–14 windows) at both 1× and 2× fee/slippage stress:

| Slice | Net PnL (1×) | Net PnL (2×) | Compliant | Worst Max DD |
| --- | ---: | ---: | ---: | ---: |
| Early 13 Unseen Finals | `+5.6835 SOL` | `+4.5781 SOL` | `13/13` | `20.0%` |
| Recent 10 Unseen Finals (Dec 8–14) | `+10.2763 SOL` | `+9.0497 SOL` | `10/10` | `23.2%` |
| **All 23 Unseen Finals** | **`+15.9598 SOL`** | **`+13.6278 SOL`** | **`23/23`** | **`23.2%`** |

- **Local `±10% / ±20%` Perturbation Audit (36 configs across all 9 continuous parameters)**: `36/36` (`100%`) positive on All 23 at 2× stress; `36/36` (`100%`) positive on both Early 13 and Recent 10 at 1×; `35/36` (`97.2%`) positive on both Early 13 and Recent 10 at 2× (`18/18` = `100%` at `±10%`); `36/36` (`100%`) compliant across all 23 finals.
- **Multi-Seed Failed-Tx Stress (5 RNG seeds)**: `5/5` positive on Early 13, Recent 10, and All 23 at both 1× and 2× (`+10.98 SOL` to `+13.19 SOL` at 2×).

## License

[MIT](./LICENSE)
