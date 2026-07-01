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

## Steady-state: processLog, and does warm scale with #blocks?

All event-driven → steady-state = `getLogs(new blocks)` + in-memory `processLog`. Measured
(`bench_eager_steady.mjs`) the getLogs volume + cost each adapter must process per 1/10/100-block
window from B (over ALL its subscribed addresses, no filter):

| adapter | subs | addrs | +1 blk | +10 blk | +100 blk |
|---|---|---|---|---|---|
| UniswapV4 | 1 | 1 | 11 log / 13ms | 112 log / 5ms | 1535 log / 37ms |
| OSwap | 3 | 8 | 44 log / 21ms | 491 log / 7ms | 6027 log / 58ms |
| LitePsm | 1 | 3 | 57 log / 19ms | 693 log / 10ms | 7666 log / 68ms |
| BalancerV2 | 1 | 1 | 0 / 13ms | 0 / 2ms | 51 log / 11ms |
| BalancerV3 | 2 | 4 | 0 / 13ms | 7 log / 3ms | 31 log / 13ms |
| FluidDex | 49 | 49 | 0 / 17ms | 1 / 4ms | 21 log / 19ms |
| MaverickV1 | 147 | 147 | 0 / 12ms | 0 / 3ms | 2 log / 20ms |
| MaverickV2 | 62 | 62 | 0 / 18ms | 0 / 4ms | 5 log / 22ms |
| AaveGsm | 2 | 3 | 2 log / 17ms | 6 log / 3ms | 130 log / 20ms |
| Ekubo | 230 | 2 | 0 / 18ms | 0 / 1ms | 1 log / 10ms |
| SolidlyV3 | 8 | 8 | 0 / 17ms | 0 / 3ms | 1 log / 14ms |
| others (Synapse, AngleTransmuter, Cap, FluidDexLite, PancakeSwapV2*) | — | — | ~0 log / ~18ms | | |

- **YES — steady-state scales with #blocks**, via **log count** (∝ blocks × activity): UniV4 ~15
  logs/block, OSwap ~60/block, LitePsm ~77/block; most others <1/block.
- The **getLogs** RPC is one call/cycle and stays small (**2–70ms even for 100 blocks**; latency-
  bound, not volume-bound at this scale — note +10 is often faster than +1 due to reth caching).
- **processLog** applies each log in memory (~0.2ms/log rough). So per-block steady-state ≈ getLogs
  (~10–20ms) + processLog (busiest ~15 logs/block → ~3ms; OSwap/LitePsm ~60–77/block → ~12–15ms).
  **≈ 10–35ms/block**, all under 100ms.
- Notes: `CurveV1` collected 0 subscribers (lazy event pools, none active at init → nothing to
  watch). `PancakeSwapV2`* exposes 1 subscriber/1 addr with 0 logs — its subscriber model differs
  (not per-pair here). Per-pool adapters (Maverick 62–147, FluidDex 49) getLogs their whole address
  list in one call, still fast.

### Measurement caveat (honest)
I did **not** drive dex-lib's real `update()`/`processLog` historically. dex-lib inits state at the
**live head** and `setState` won't move a singleton's state *backward* to B (and `generateState(B)`
returned empty for UniV4) — historical replay is blocked by dex-lib's head-oriented design. So the
`getLogs`+log-volume above is solid; the `processLog` wall-time (~0.2ms/log) is an estimate. A clean
processLog number needs **live-head** operation (wait for real blocks) or a **pinned-provider**
harness — best done in the shared dex-lib EventPool universe. After each update the state is current
→ **quote-ready** (the resident-universe demo already quotes `1 WETH→USDC` in ~3ms).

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
