# Eager adapters — benchmark (cold init, steady-state, our-impl decision)

19 eager mainnet adapters. `init` (dex-lib `initAll`) already does **discover + warm** (loads
pool list AND generates on-chain state → quote-ready). So the lazy pipeline collapses:
`COLD: init (=discover+warm)` → `STEADY: processLog`. Measured by `bench_eager.mjs` (one
adapter per process for clean memory) + a getLogs steady-state probe. Block 25428624.

**All 19 eager adapters are EVENT-driven** (`StatefulEventSubscriber` → `processLog`). None poll
— the only poll adapters are the lazy Curve factories (see CURVE_BENCH.md) + woo-fi.

## Cold: init time, pool count, memory

| adapter | pools | init | mem Δ | state at init |
|---|---|---|---|---|
| UniswapV4 | 992 | **30.0s** | heavy | eager (per-pool slot0/liquidity/ticks) |
| BalancerV3 | 25 | **6.4s** | **192MB** | eager (complex pool math) |
| BalancerV2 | 183 | **4.3s** | 45MB | eager |
| PancakeSwapV2 | 4692 | **3.1s** | 153MB | eager |
| MaverickV2 | 62 | 2.0s | 78MB | eager |
| Ekubo | 230 | 1.7s | 17MB | eager |
| MaverickV1 | 147 | 1.3s | 31MB | eager |
| FluidDex | 48 | 0.8s | 3MB | eager |
| CurveV1 | 36 | 0.01s | ~0 | **lazy** (state on first quote/poll) |
| SolidlyV3 | 24 | 0.05s | ~0 | **lazy** |
| Cap | 25 | 0.02s | ~0 | lazy |
| AngleTransmuter | 2 | 0.03s | ~0 | trivial |
| OSwap | 3 | 0.01s | ~0 | trivial |
| AaveGsm | 2 | 0.02s | ~0 | trivial |
| LitePsm | 1 | 0.01s | ~0 | trivial |
| Synapse | 1 | 0.02s | ~0 | trivial |
| FluidDexLite | 2 | 0.02s | ~0 | trivial |
| AngleStakedStableUSD / EUR | 1 / 1 | ~0 | ~0 | trivial (ERC4626-style) |

- **~6.5k pools total** across all eager adapters (vs 589k for lazy V2/V3). Small.
- Cold init dominated by **UniV4 (30s)**, BalancerV3 (6.4s), BalancerV2 (4.3s), PancakeV2 (3.1s);
  sequential total ≈ ~50s (parallelizable). Everything else is <2s.
- Memory: mostly small; **BalancerV3 (192MB, 25 pools!)** and PancakeV2 (153MB) are the heavy ones.
  Total eager state ≈ ~0.5–0.7 GB (trivial vs 96 GB).
- **Pool counts by stage:** discovery == inited (dex-lib loads all it discovers; no separate
  discover). **Filtered (TVL>$10k) not measured** — eager adapters load all pools with no TVL
  filter; a filter would be an optional post-init pass (each adapter's reserve/state read differs).
- Caveat: **lazy-state** adapters (CurveV1, SolidlyV3, Cap) init in ~0s but generate state on first
  quote — their true "quote-ready" cost is deferred, not captured by `init`. (UniV4 pool count 992
  is from the classifier; the per-process counter missed its singleton structure.)

## Steady-state: REAL dex-lib processLog per 1/10/100 blocks

Measured by driving dex-lib's actual `EventPool.update()` → `processLog` via
`shared/replayBlockManager.mjs` (reused, not rebuilt). Fix vs the earlier attempt: install the
`ReplayBlockManager` at B0 **before** init (so `getLatestBlockNumber()`=B0 → dex-lib treats B0 as
"now" and `generateState`s at B0), and use `topics:null` (eager adapters have their own event
signatures — not the V2/V3 `AMM_TOPICS`; a singleton PoolManager/Vault emits only handled events).
Times are **getLogs + processLog together**, cumulative from B0:

| adapter | subs | +1 blk | +10 blk | +100 blk | logs@100 |
|---|---|---|---|---|---|
| UniswapV4 | 1 | 17ms | 32ms | **113ms** | 1535 |
| LitePsm | 1 | 17ms | 32ms | **133ms** | 7666 |
| AaveGsm | 2 | 16ms | 21ms | 53ms | 130 |
| FluidDex | 49 | 14ms | 18ms | 45ms | 21 |
| FluidDexLite | 2 | 14ms | 17ms | 39ms | 36 |
| BalancerV2 | 1 | 9ms | 11ms | 38ms | 51 |
| MaverickV2 | 62 | 15ms | 18ms | 38ms | 5 |
| MaverickV1 | 147 | 11ms | 14ms | 34ms | 2 |
| BalancerV3 | 2 | 11ms | 18ms | 33ms | 31 |
| AngleTransmuter | 2 | 14ms | 16ms | 28ms | 4 |
| SolidlyV3 | 8 | 13ms | 16ms | 29ms | 1 |
| Ekubo | 230 | 14ms | 16ms | 26ms | 1 |
| Cap | 1 | 13ms | 15ms | 23ms | 8 |
| Synapse | 1 | 13ms | 16ms | 22ms | 0 |
| AngleStakedStableUSD/EUR | 1 | 13ms | 16ms | 21ms | 0 |
| **PancakeSwapV2, CurveV1, OSwap** | **0** | — lazy-state: register no subscribers at init; nothing to replay until pools are warmed | | | |

- **Validated exact:** UniV4 replay(B0→+100) quote == fresh `init`(+100) quote (1588948885 ==
  1588948885). dex-lib's incremental processLog matches a full re-generate at the target block.
- **YES — steady-state scales with #blocks**, via **log count** (∝ blocks × activity): UniV4 ~15
  logs/block, LitePsm ~77/block; most others <1/block.
- **But it's cheap:** even the busiest are **≤133ms for 100 blocks** (~1ms/block amortized incl
  getLogs). processLog itself is ~0.015–0.05ms/log in memory (UniV4 1535 logs, LitePsm 7666 logs).
  Per-block ≈ **10–20ms**, dominated by getLogs latency for quiet adapters.
- **Lazy-state adapters** (PancakeSwapV2, CurveV1, OSwap) register no EventPool subscribers at init
  — state (and log subscription) is created on first quote. Their steady-state can't be replayed
  until pools are warmed; once warmed they behave like the others.

### Quoting after warm/processLog = pure in-memory CPU, no RPC
Measured quote latency after the pool state is resident (a local RPC round-trip is ≥~5ms; pure AMM
math is <1ms):

| | 1st quote (warm) | re-quote (resident) | huge 5000 WETH |
|---|---|---|---|
| UniswapV4 | 143ms (generateState RPC) | **0.75–0.85ms** | 3.94ms |
| BalancerV2 | 1.6ms | **0.44ms** | 0.34ms (none — pool too small) |

- **YES** — once a pool's state is resident, `getPricesVolume`/quote is **pure CPU** (sub-1ms, same
  output every time → no RPC). A router can evaluate thousands of quotes across the resident graph
  entirely in memory, no per-quote node call.
- `processLog` is also pure CPU (mutates state from a log). The **only** RPC in steady-state is the
  `getLogs` that fetches the logs to feed processLog.
- Even a **huge tick-crossing swap** stays CPU (UniV4 5000 WETH = 3.94ms, no RPC spike) — dex-lib
  walks the resident ticks; if a swap exceeds loaded liquidity it caps/returns none, it does NOT RPC.
- One-time caveat: the **first** quote for a pool not pre-warmed triggers a `generateState` RPC
  (UniV4 143ms). A warm pass (one quote per pool) makes all subsequent quotes pure CPU.

## Membership source, refresh & historical queryability (per adapter)

Eager membership is NOT uniform, and NOT all TheGraph:

| adapter | source / endpoint | refresh | historical (block-pinned) query? |
|---|---|---|---|
| BalancerV2/V3 | **Balancer API** `api-v3.balancer.fi` (min $100 liq, top by totalLiquidity) | dex-lib **self-refreshes** (`setInterval`→`updatePoolState`) | **NO** — custom API, current-only |
| UniswapV4 | **TheGraph** gateway (`querySubgraph`), per-token top-N by volumeUSD | per-token query at discovery/quote | **capable** — add `block:{number}` |
| MaverickV1/V2 | TheGraph gateway, per-token by balanceUSD | per-token `_querySubgraph` | **capable** |
| SolidlyV3 | TheGraph gateway, per-token by TVL (`liquidity_gt:0`) | per-token `getTopPoolsForToken` | **capable** |
| CurveV1, Ekubo, FluidDex, PSMs, Angle, Synapse | config / on-chain | static / event | N/A |

Key facts:
- Subgraph-membership adapters' pool list is a **time series** (grows as pools deploy). Init captures
  a snapshot; new pools appear on the next query.
- **BalancerV2/V3 use Balancer's custom API (`api-v3.balancer.fi`), NOT raw TheGraph** → membership
  is TVL-curated (min $100) and **current-only; no historical/block query**. Historical membership
  would need an on-chain scan (Vault `PoolRegistered`).
- **UniV4/Maverick/SolidlyV3 hit the raw TheGraph gateway**, which supports time-travel via
  `block:{number:N}`. Queries don't use it today (current-only) but CAN. Caveats: needs
  `apiKeyTheGraph`; decentralized subgraphs may prune old blocks / cap time-travel depth.
- **dex-lib already self-refreshes membership** for these (Balancer: internal `setInterval`;
  UniV4/Maverick/Solidly: per-token subgraph query at discovery) — so a separate periodic re-query
  on our side would be redundant for LIVE operation.
- **Historical-series implication:** an eager backtest at B0 that just re-uses today's membership is
  wrong (includes pools that didn't exist at B0, misses removed ones). Faithful historical
  membership = block-pinned subgraph query (UniV4/Maverick/Solidly only) OR on-chain event scan
  (Balancer, and anything not on TheGraph). State can be pinned to B0 (`generateState(B0)`);
  membership pinning is the harder half and is only free for the TheGraph adapters.

## KNOWN GAP (lesser priority — solve eventually): block-pinned historical eager membership

**Not a live problem.** Live membership is self-maintained by dex-lib (Balancer internal
`setInterval`; UniV4/Maverick/Solidly per-token subgraph queries), so live operation is fine and
needs no periodic re-query from us.

**The gap is historical backtests only.** A historical series at block B0 can pin pool *state*
(`generateState(B0)`), but the *membership list* from the subgraph/API is fetched as "now," not
as-of-B0 — so a backtest would include pools that didn't exist at B0 and miss ones since removed.
Faithful historical membership needs a block-scoped source, which differs by adapter:

| adapter group | historical membership source | effort |
|---|---|---|
| UniV4, MaverickV1/V2, SolidlyV3 (raw TheGraph) | add `block:{ number: B0 }` to the subgraph query (TheGraph time-travel) | low — one query arg; needs `apiKeyTheGraph`; watch subgraph pruning/time-travel depth for very old B0 |
| BalancerV2/V3 (custom `api-v3.balancer.fi`) | API has no block param → scan Vault `PoolRegistered` events on-chain up to B0 (from the node) | medium — on-chain event scan + decode |
| Curve/Ekubo/Fluid/PSMs (config/on-chain) | already block-agnostic (fixed list) or on-chain at B0 | none |

**When to fix:** only when we run historical eager backtests/series (the lazy pipeline already does
block-pinned discovery from the node; this is the eager analog). Until then, live is unaffected and
a same-block resident universe (build+quote at one block) is exact. Tracked here so it isn't lost.

## Should we reimplement eager steady-state ourselves? — NO

- Event steady-state = `getLogs(1 block)` + in-memory `processLog`. dex-lib already does exactly
  this. **You can't beat "apply the log in memory"** — there's no faster path, and no RPC per pool.
- Contrast the lazy V2/V3 finding: my `bench_resident` steady-state re-warmed V3 via
  `quoteSpecificPool` (RPC per changed pool) = ~0.4s/block — that was slow because it re-fetched
  state instead of applying logs. The **correct** steady-state for ALL event adapters (lazy V2/V3
  *and* eager) is `processLog`, not re-quote-via-RPC. Keeping dex-lib EventPools live gives ~ms/block.
- **Decision:** for eager (and event-driven lazy) adapters, **use dex-lib's `processLog`** — it's
  already optimal and keeps state quote-ready. Our infra adds value only where dex-lib doesn't:
  (a) discover/filter for lazy factory adapters, (b) TVL-filtering to shrink the resident set,
  (c) scoping the poll for poll-based adapters (Curve). Not for eager event steady-state.
- The one eager cost worth attacking is **cold init** (UniV4 30s, BalancerV3 6.4s) — one-time; could
  be parallelized or state-cached, but it's paid once, not per block.

## Next
- Optional TVL filter pass for eager pools (to rank/shrink the quotable set).
- Drive dex-lib `update()` end-to-end per adapter to confirm processLog wall-time (getLogs measured;
  processLog is in-memory) — best done via the shared dex-lib EventPool resident universe.
