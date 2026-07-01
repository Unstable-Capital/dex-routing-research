# Curve factory adapters — benchmark & data flow

The 2 **lazy** Curve adapters (`CurveV1Factory`, `CurveV1StableNg`). Curve's third adapter,
`CurveV1`, is **eager + static** (curated ~36 pools in config, event-driven) — not covered here.
Benchmarked by `bench_curve.mjs` (self-contained: own JSON-RPC, not dex-lib's APIs, except the
one dex-lib `initAll` row). Block 25428624, threshold $10k.

## Mainnet factory registries
- **CurveV1Factory:** `0xB9fC157394Af804a3578134A6585C0dc9cc990d4`, `0x4f8846ae9380b90d2e71d5e3d042dff3e7ebb40d`
- **CurveV1StableNg:** `0x6A8cbed756804B16E05E741eDaBd5cB544AE21bf`
  (config lives in `curve-v1-stable-ng/config.ts`, separate from the main Curve config)

## Results (ours, `bench_curve.mjs`)

| adapter | pools (discover) | discover | read+TVL | computable | survivors >$10k | warm (get_dy) |
|---|---|---|---|---|---|---|
| CurveV1Factory | 410 | 0.1s | 0.6s | 309 | 45 | 0.1s (39 ok / 6 fail) |
| CurveV1StableNg | 971 | 0.0s | 0.6s | 596 | 97 | 0.2s (97 ok) |

- **Warm** = on-chain StableSwap `get_dy(0,1,1·coin0)`, one call/survivor → ~142 survivors in
  **~0.3s** (vs V3's ~7s via dex-lib). Curve is the cheapest family to warm. 6 Factory fails =
  paused/legacy pools that revert `get_dy`.
- **Survivor counts are a lower bound** — coins not in our price map (101 Factory / 375 StableNg
  uncomputable) are skipped. A production version would price remaining coins via the pools/oracle.

## Node methods (per stage)

| stage | cold | steady-state |
|---|---|---|
| discover | `eth_call` `pool_count()` + `pool_list(i)` per registry | re-read `pool_count`, `pool_list` for new indices only. **no getLogs** |
| filter (TVL) | `eth_call` `coins(i)`/`balances(i)`/`decimals()` (probe i=0..7, revert=end) | re-read `balances(i)` |
| warm/quote | `eth_call` `get_dy(i,j,dx)` | re-quote changed pools' `get_dy` |

Curve is **multi-coin** (2–8 coins/pool); TVL = Σ coin value, coins priced via anchors + a
stable/ETH/BTC/base-pool-LP map. No anchor-side ×2 shortcut (not constant-product).

## Steady-state — ours vs dex-lib

**dex-lib's real cost** (measured `initAll`, its own `StatePollingManager`):

| adapter | dex-lib initAll = discover + poll full state, **ALL pools, no TVL filter** |
|---|---|
| CurveV1Factory | **2.6s** (410 pools) |
| CurveV1StableNg | **1.8s** (971 pools) |

dex-lib polls `get_balances`+`get_A`+`get_fees`(+extras) over **all** pools every 2–5s. It uses
`StatePollingManager` — **not** `processLog** — for the factory pools (only the eager `CurveV1`
uses event/`processLog`).

**Ours** (survivor-scoped, balances-only):

| approach | CurveV1Factory | CurveV1StableNg | note |
|---|---|---|---|
| event-delta (`getLogs` by pool → re-read active) | 0.10s (10/45 active in 200 blk) | 0.06s (27/97 active) | getLogs round-trip overhead |
| **poll (re-read all survivor balances)** | **0.01s** | **0.04s** | constant, independent of #blocks |

### Per-block steady-state
Curve poll is **constant ~0.01–0.04s regardless of #blocks** (re-reads all survivor balances
either way) + cheap `get_dy` re-quotes → **per-block ≈ <0.1s**. Warm does **not** scale with
#blocks (poll is fixed-cost). Much cheaper than V2/V3 per-block (no dex-lib per-pool re-warm).

### Key findings
1. **Poll beats event-delta for small sets.** getLogs overhead (~0.06s) > savings from touching
   fewer pools when the set is ~142. Event-delta wins only for large sets (V2's 514k). **Crossover:**
   event-delta wins when full-re-read cost > getLogs overhead. So polling Curve is correct;
   V2/V3 rightly go event-driven.
2. **Ours (~1.6s, filtered survivors) beats dex-lib (~4.4s, all pools).** The win is the TVL
   filter (poll ~142 survivors, not 1381 pools) + reading only balances (A/fees near-static,
   refresh rarely). Same method, smaller scope.

## Caveats / honesty
- Our poll/warm numbers are **our own infra** (own `eth_call`, on-chain `get_dy`), NOT dex-lib's
  `StatePollingManager`/pricing. dex-lib reads more per pool and over all pools — hence its ~4.4s.
- To be quote-ready, a poll needs balances (+ A/fees, but those are near-static). Our per-block
  number re-reads balances only; refresh A/fees on a slower cadence.
