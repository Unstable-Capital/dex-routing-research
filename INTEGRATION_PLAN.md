# Integration plan — unify all adapters into one resident universe

Scope: how **my session's parts** (lazy V2/V3 discover+filter+warm in `residentPipeline.mjs` &
`bench_resident.mjs`; Curve factories in `bench_curve.mjs`; eager sweep in `bench_eager*.mjs`; the
`ReplayBlockManager` `topics` option + `advanceSeries`) plug into the other agent's dex-lib resident
universe (`residentUniverse.mjs`, `replayBlockManager.mjs` core, 1000-block re-filter). Includes the
LEVERS each stage has and WHEN to pick which.

## Adapter taxonomy (drives which solution applies)

| class | adapters | discover | state update |
|---|---|---|---|
| Lazy V2 | UniV2 + Sushi/Shiba/Verse/DefiSwap/Ring/Supernova | factory `allPairs[]` (storage read) | EVENT |
| Lazy V3 | UniV3/PancakeV3/SushiV3 | `getLogs PoolCreated` | EVENT |
| Lazy Curve | CurveV1Factory, CurveV1StableNg | `pool_count`/`pool_list` | **POLL** |
| Eager event | UniV4, BalancerV2/V3, Maverick V1/V2, SolidlyV3, Ekubo, FluidDex, + trivial | dex-lib (subgraph/API/config) | EVENT |

**Poll = only the lazy Curve factories** (+ eager CurveV1). All eager AMMs are EVENT-driven.

## Stage-by-stage: solution + levers

### 1. DISCOVER
- **Lazy V2:** `allPairsLength()` + read `allPairs[i]` via `getStorageAt` (layout auto-detected per
  fork) with `eth_call` fallback. Incremental: append indices [cachedN, N).
- **Lazy V3:** combined multi-address `getLogs PoolCreated`. Incremental: scan new blocks only.
- **Lazy Curve:** `pool_count()` + `pool_list(i)`. Incremental.
- **Eager:** dex-lib's own source — TheGraph subgraph (UniV4/Maverick/Solidly), custom API
  (Balancer), or config/on-chain (Curve-eager/Ekubo/Fluid). Live membership **self-refreshes**.
- **Levers:** refresh interval (1000-blk default, configurable); V2 read `getStorageAt` vs `eth_call`
  (storage faster where layout standard, fallback where not).

### 2. FILTER (TVL > $10k) — LAZY ONLY
- **V2:** anchor-side ×2 valuation (constant-product balanced). **V3:** `balanceOf` both sides.
  **Curve:** sum all coin values (priced via anchors + stable/ETH/BTC/base-LP map).
- **Incremental:** V2 `Sync` carries reserves (no re-read); V3 pool events flag → `balanceOf` re-read;
  Curve poll balances. Immutable `decimals` cache shared.
- **Levers:** **event-delta vs poll-all** — crossover at pool-set size: small sets (Curve ~1k) →
  poll is cheaper (getLogs overhead > re-read savings); large sets (V2 514k) → event-delta wins.
  Filter interval (1000 blk).
- **Eager:** no filter — source list already TVL-curated & small.

### 3. WARM (cold → quotable) — MULTIPLE SOLUTIONS
- **Universal (default for the unified universe): dex-lib `generateState`** — works for every class
  (V2/V3/Curve/eager, event+poll). One quote/pair triggers it + caches the EventPool.
- **Lever — V2 local:** constant-product from *resident reserves* (no RPC), verified **bit-exact** vs
  dex-lib. Use only for standalone V2 quoting; NOT needed if routing through dex-lib state.
- **Lever — Curve local:** on-chain `get_dy` (one call/survivor, ~0.3s for ~142). Same caveat.
- **New pool joining (crosses threshold):** `generateState(currentBlock)` fresh — **no historical
  replay** needed regardless of how long it was excluded.

### 4. STEADY-STATE — MULTIPLE SOLUTIONS
- **Event (lazy V2/V3 + eager):** `ReplayBlockManager` getLogs(range) → `EventPool.update()` →
  `processLog`. Quote after = pure CPU, no RPC.
  - **Lever:** per-block `advanceTo(+1)` (LIVE head-follow) vs **buffered `advanceSeries(+N)`**
    (historical series — 1 chunked getLogs vs N; ~2.5× fewer fetch-ms local, larger vs remote).
  - **Lever:** `topics` filter — `AMM_TOPICS` (V2/V3) vs `null`/custom (eager have their own topics).
- **Poll (lazy Curve):** dex-lib `StatePollingManager` (all pools, full state, 2–5s) **vs** our
  survivor-scoped **balances-only poll** (~142 vs 1381 pools; ours ~1.6s vs dex-lib ~4.4s).
  - **Lever:** scope poll to survivors + read only balances (A/fees near-static, refresh rarely).

## Integration decisions (which lever, when)

1. **Single state backend = dex-lib EventPool** (other agent's `residentUniverse`). For a unified
   router every adapter must quote the same way → **warm via dex-lib `generateState`** universally.
   My V2-local / Curve-`get_dy` warm are *filtering/standalone* fast-paths, NOT for the unified
   router path. Keep them for the filter stage (cheap TVL), use dex-lib for quote-state.
2. **Membership pipeline:** lazy `discover + TVL-filter` (mine) → survivor pairs → warm into dex-lib.
   Eager: dex-lib self-manages. Refresh: 1000-blk re-filter (lazy, other agent) + dex-lib internal
   (eager). Newcomers → `generateState` on join.
3. **Live vs historical mode:**
   - LIVE: `advanceTo(+1)` per new block + dex-lib self-refresh membership.
   - HISTORICAL series: `advanceSeries(+N)` buffered + **block-pinned membership** (KNOWN GAP for
     eager subgraph — see EAGER_BENCH.md; only TheGraph adapters can time-travel, Balancer needs
     on-chain `PoolRegistered` scan).
4. **Per-class steady-state routing:** event classes → replay driver (`advanceSeries`/`advanceTo`);
   Curve → survivor-scoped poll (cheaper than dex-lib's poll-all at that scale).

## What I hand off to integrate
- `residentPipeline.mjs`: lazy V2/V3 discover+filter (incremental, 1000-blk-refreshable) → writes
  `surv_<key>.json` survivor sets (already consumed by `residentUniverse.buildResidentUniverse`).
- `bench_curve.mjs`: Curve discover/filter/warm + survivor sets + survivor-scoped poll timing.
- `ReplayBlockManager` additions (`topics`, `advanceSeries`) — used by both event steady-state and
  historical series.
- Benchmark harnesses + `EAGER_BENCH.md` / `CURVE_BENCH.md` numbers for cost budgeting.
