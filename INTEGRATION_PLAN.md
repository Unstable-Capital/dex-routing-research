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

### 4a. Steady-state — three mechanics + the scaling rule (measured, resident-universe session)
Three ways to bring state current over a delta; pick per class/delta:
- **`processLog` replay** (event classes): apply every event. Cost ∝ **event/trade count**.
- **`generateState` re-fetch** (any class): one multicall per changed pool. Cost ∝ **active-pool count**.
- **our filter re-read** (lazy only, maintains TVL membership, NOT quote state): V2 `Sync`-payload /
  V3 `getLogs`→`balanceOf`. Cost ∝ **active-pool count** (needs only end-state balances).

**Rule (from arch-1 vs arch-2 head-to-head):** replay wins for small deltas (live / per-block); re-fetch
wins for large catch-up or high-volume pools (a hot pool with 5000 swaps → 1 `generateState` beats 5000
`processLog`s). **Lever per `advanceTo` jump:** replay if few events, re-`generateState` if many. *(This
re-fetch-on-big-delta path is a documented lever, not yet wired as a mode in `ReplayBlockManager` —
small addition: dispatch `generateState(B)` instead of `update()` when a subscriber's log count > threshold.)*

**Two states, two maintainers — don't double-maintain:** the QUOTE state (tick-exact, dex-lib
`processLog`) is authoritative for the router. The FILTER state (our re-read) is only for membership/TVL
→ run it on the coarse re-filter cadence (1000 blk), the quote-state per interval.

### 4b. Two hard requirements for the replay driver (or `update()` silently no-ops)
- **Anchor state at B0, not head.** dex-lib pins a subscriber's state to the block it was
  `generateState`/`initializePricing`'d at AND what `blockManager.getActiveChainHead()/getLatestBlockNumber()`
  report as "now." `ReplayBlockManager` reports the *replay* block; you must init at **B0** (not live head),
  else historical logs at B0+1 look stale and `update()` applies nothing (the "state-advanced 0" bug).
  This is why `DummyBlockManager` can't do historical replay.
- **`topics` filter is mandatory, not just an optimization.** Feeding a subscriber an event it doesn't
  handle (V2 pairs emit LP-token `Transfer`; eager adapters have their own sigs) triggers a full
  **state regeneration** (multicall) *per event* — at scale this is a multi-minute stall. Restrict
  `getLogs topics` to the exact set each adapter's EventPool handles (`AMM_TOPICS` for V2/V3; supply
  per-adapter sets for eager; `null` only for singletons that emit solely handled events).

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

## Measured full-scale cost — LAZY V2/V3 only (resident-universe session, block 25428624)
Universe: 6360 survivors / 5989 pairs.
- **Cold warm (all pairs → dex-lib `generateState`): 55.5s, 7564 subscribers, ~950 MB** (→ ~1.5 GB after a re-filter). Memory trivial vs 96 GB.
- **Per-10-block interval @7564 subs: refresh 0.09s** (`processLog`, ~360 logs) **+ quote 0.003s** (direct pair).
- **Re-filter (discover + TVL, incremental over 1000 blk): 4.2s**, finds ~5 new pairs (membership drifts slowly) → warm-new negligible.
- **Granularity:** refresh is ~flat per-block (`processLog` total is fixed; 1-block `getLogs` is cheap). Per-1-block ≈ **1.5×** per-10-block. The granularity cost is entirely in the per-block QUOTE: direct 0.002s (negligible) vs full **BF-PFW ~0.04s** (→ ~10× at per-block).
- **Sizing** (per-10-block, direct quote): 1 day ~1.6 min · 1 month ~48 min · 1 year ~10 h. With full BF per block: 1 year ~30 h.
- These are lazy V2/V3 ONLY. Total-universe warm/interval scale with the summed subscriber & event volume across Curve + eager (other sessions) — both cold-warm and per-interval refresh are ∝ subscriber/event count.

## Unified harness — per-adapter config schema (fill one per adapter; harness runs the common pipeline)
```
{
  key,                    // dex-lib DexKey
  class,                  // 'lazyV2' | 'lazyV3' | 'lazyCurve' | 'eager'
  discover: 'ours'|'dexlib',        // ours = residentPipeline/bench_curve; dexlib = subgraph/API/config
  filter:   'tvl'|'none',           // 'none' for eager (source already curated)
  warmMode: 'dexlib'|'localV2'|'curveGetDy',   // dexlib = generateState (unified router path)
  steady:   'replay'|'refetch'|'poll'|'ourReRead',
  topics:   AMM_TOPICS | [..adapter sigs..] | null,   // REQUIRED correct set for 'replay'
}
```
Global levers (harness-wide): `mode` = live | historical; `seriesFetch` = advanceTo | advanceSeries;
`interval` (blocks/quote); `refilterEvery` (default 1000); `bm` tunables = addrChunk/logChunk/conc.

### `ReplayBlockManager` config interface (the shared driver)
```
new ReplayBlockManager(rpcUrl, startBlock, {
  topics = AMM_TOPICS,   // topic0 filter — set per adapter class; null disables (singletons only)
  addrChunk = 800,       // addresses per getLogs (lower if reth is slow on wide multi-address filters)
  logChunk  = 5000,      // block window per getLogs
  conc      = 16,
})
// drive: await bm.advanceTo(B)                      // per-interval (live or step)
//        await bm.advanceSeries(Bend, onBlock)      // buffered: 1 prefetch, replay block-by-block
// install BEFORE init: helper.blockManager = bm ; then generateState/initializePricing @ startBlock
```

### Open questions to A/B when integrating all adapters
1. **replay vs refetch crossover** per adapter (event count vs active-pool count) — wire the `refetch` steady mode and measure the threshold.
2. **advanceSeries vs advanceTo** at full multi-class subscriber count (does buffered prefetch still win once the graph is ~20k+ subs?).
3. **topics correctness** per eager adapter (wrong set → regeneration stall) — needs a per-adapter event-signature registry.
4. **quote granularity** vs BF cost — is per-block BF affordable, or scope the subgraph / emit BF coarser?
5. **membership time-travel for eager historical** (subgraph block-pinning gap — see EAGER_BENCH.md).
