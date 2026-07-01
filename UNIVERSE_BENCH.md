# Unified per-block universe benchmark (bench_universe.mjs)

Range [A, A+RANGE], re-filter every REFILTER blocks. Cold-start (warm) measured separately
(cacheable). LOOP = per-block state materialization (buffered getLogs → CPU replay) +
periodic re-filter. Validity stats: survivors/adapter must be stable across runs.

## Loop 1: RANGE=1000, REFILTER=100 (A=25428624)

Validity (survivors/adapter, must be stable): UniV2=4470 Sushi=156 Shiba=25 Verse=5 DefiSwap=6 Ring=0 Supernova=5 UniV3=1620 PancakeV3=34 SushiV3=46.

| iter | change | COLD | LOOP | notes |
|---|---|---|---|---|
| 0 baseline | full re-filter every 100 | 54.9s | 54.6s | LOOP breakdown: re-filter ~45s (17.3 first cold + ~3.1×9), materialize ~8.3s (~8ms/blk), quote 1.6ms. re-filter = 82% of loop, finds +5 pairs then +0. |
| 1 resident state | TVL_RESIDENT: keep reserve/balance Maps in-memory across re-filters (parse 33MB once, apply only delta; skip re-write) | 55.1s | 40.9s | WORKED. re-filter seg 2-10: 3.1s->1.8s. survivors identical. first re-filter still 16.5s (cold cache align). |
| 2 backward-robust discover | discoverV2: slice cached pools when cache.len>N (re-filter at earlier block than cache) instead of full re-discover | 55.4s | 27.9s | WORKED. first re-filter 16.5s->3.1s (was re-reading all 514k pairs going backward). survivors identical. |
| 3 shared delta getLogs | memoize the unfiltered Sync/V3-event getLogs per segment so all 7 V2 (and 3 V3) adapters share one fetch instead of each re-fetching | 55.5s | 24.6s | WORKED. LOOP 27.9->24.6s. re-filter 1.75->1.5s/seg. survivors identical. |
| 4 topology cache | cache per-adapter addrToKey + ttTokens across re-filters, grow incrementally (append-only) instead of rebuilding O(514k) each segment | 54.9s | 23.1s | WORKED. LOOP 24.6->23.1s. v2 phase 950->830ms/seg. survivors identical. |
| - TVL_CONC sweep | re-filter getLogs/eth_call concurrency 32/64/96 | - | - | NO IMPROVEMENT (1667/1670/1626ms, flat). re-filter not concurrency-bound. Kept 32. |
| - WARM_CONC sweep | cold-warm concurrency 12/24/48 | - | - | NO IMPROVEMENT (55.0/55.3/56.5s). Cold warm is reth-bound (generateState multicalls), not concurrency-bound. |
| - TVL_BATCH sweep | eth_call batch 400/800/1600 | - | - | MARGINAL (1487/1551/1567ms) — 400 ~4% faster but within noise; kept 800. |

### Loop 1 summary
4 committed opts: LOOP 54.6->23.1s (2.36x), survivors identical every run (valid). COLD 54.9s (reth-bound, cacheable in principle via PoolState serialization — deep dex-lib coupling, deferred). Remaining big ideas (parallelize-over-range #5, cold-state-cache, non-JS #7) are major undertakings — deferred; tractable levers exhausted.

## Loop 2: RANGE=10000, REFILTER=1000 (A=25428624)

| iter | change | COLD | LOOP | notes |
|---|---|---|---|---|
| 0 baseline (clamped to head; carries Loop-1 opts #1-4) | RANGE=10000/REFILTER=1000 (clamps to ~9447 blk, head limit) | 54.7s | 102.0s | CLEAN total 156.7s. |
| bugfix | clamp B to chain head (range past head made reth error, crashed last segment of ALL prior Loop-2 runs) | - | - | Loop-2 now completes 10/10. |
| idea#5 (2-way V3\|V2) | partition adapters across worker processes | - | WALL 100s | WORKED 1.57x (156.7->100s). Bounded by V3 worker (99.7s, UniV3 tick-math materialize). 10/10 segs, retry+clamp fixed crashes. | Per 1000-blk segment: materialize ~8.3s (fetch only 0.7s → **processLog CPU over ~33k logs, 0.24ms/log**), re-filter ~2.2s. **Bottleneck SHIFTED to materialize processLog CPU (~83s of loop)**; re-filter now minority (~22s). Survivors identical (valid). Runs slow/flaky under reth contention (reth 47% CPU, chain-following). |

Loop-2 finding: the materialize (dex-lib per-event processLog, single-threaded JS) is the wall.
Levers: idea#5 parallelize-over-range (N worker processes over sub-ranges — CPU parallelizes across
cores; BUT each worker pays cold-warm ~57s which is reth-bound and contends → needs cold-state-caching
to fully pay off) and idea#7 (non-JS processLog). Both major. Loop-1 opts (resident/backward/shared-
getLogs/topology) carry over and keep the re-filter cheap at this scale too.

### Cold-state-caching — FEASIBLE (key finding, prerequisite for idea #5)
dex-lib has the machinery to restore PoolState WITHOUT generateState:
- `StatefulEventSubscriber.initialize(bn, { state })` → `setState(state, bn)` directly (no RPC).
- `Utils.Serialize` / `Utils.Parse` → BigInt-aware state (de)serialization (dex-lib's own).
- `dexHelper.cache` hget/hset + master/slave path → reads cached state on init instead of generating.
Plan: after warm, serialize every subscriber's getState() to disk; on restore, seed via
initialize({state}) (or a persistent dexHelper.cache) so the 55s cold warm becomes a ~instant
CPU/disk load. Unlocks idea#5 (N copies "from cache" at different blocks → parallel per-block
materialize across cores, the Loop-2 processLog-CPU bottleneck). Test is RPC-free (robust to reth load).
Implementation is dex-lib-integration territory — coordinate with the eager/curve session.

### Loop-2 lever: cold-state-caching — EXPLORED, DID NOT HELP (key finding)
Implemented snapshot/restore of dex-lib PoolState (coldCache.mjs: patch initialize() to record
all pool states on a master run, restore them on a later run — no generateState). Correctness:
restored quote == fresh (1587.61). BUT full-scale restore 52.0s vs warm 54.6s (negligible),
hits=10362 / **miss=67252**. Finding: **the 55s cold warm is `getPoolPrices` ROUTING/probing
overhead (5650 pairs × probing all fee-tiers/adapters + pricing), NOT generateState** — the 67k
misses are cheap non-existent-pool probes. So caching generateState state doesn't move cold, and
idea#5 ("restore copies from cache") is undermined (restore still pays routing overhead).
Left coldCache.mjs opt-in (off by default; harmless). Real cold lever = warm via DIRECT
generateState per survivor pool (skip getPoolPrices routing) — dex-lib-internal, deferred/coordinate.
### Loop-2 remaining levers assessment
- materialize (~83s): dex-lib per-event processLog, single-threaded JS = the floor. Levers: idea#5
  (parallel copies — needs cheap warm, i.e. direct-generateState warming) or idea#7 (non-JS processLog). Both major.
- re-filter (~22s): kept cheap by Loop-1 opts (#1-4), which carry over.
- cold (~55s): routing-bound (direct-warm lever, dex-internal).
Tractable in-scope safe levers exhausted; remaining are dex-lib-internal (direct-warm) or major (parallel/rust).

### idea#5 parallelize-over-adapters — WORKED (2.5x), validity-exact
Partition adapters across N worker processes (ADAPTER_KEYS env), run concurrently (_idea5_driver.sh).
2-way (V3 | V2): worker A(V3) 30.4s, worker B(V2) 20.4s → **WALL 31s vs 78s single (2.5x)**.
Validity EXACT: per-worker survivors match single (UniV3=1620/Panc=34/SushiV3=46; UniV2=4470/Sushi=156/...);
combined steady-state logs 32016≈32740, pools-updated 1231≈1322. Double win: (a) parallel across cores
(96GB RAM easily holds N copies), (b) partitioning REDUCES total warm — single getPoolPrices probes ALL
adapters' fee-tiers per pair (~55s); per-adapter warm skips cross-adapter probing (V3 16.7s + V2 7.6s = 24s).
CAVEAT: partitions live in separate processes → a UNIFIED cross-adapter quote (multi-hop spanning V2+V3)
needs cross-process state (IPC/shared-mem) or running the quote in the owning process. Fine for the
materialization+validity benchmark (full state IS resident across processes, no RPC). Scales to more workers.

### idea#5 at Loop-2 scale (RANGE=10000) + reliability
2-worker (V3|V2) WALL 93s vs ~160s single (~1.7x directionally) BUT workers crashed at seg 10/10
under 2-worker reth contention (transient RPC error) — ReplayBlockManager had NO retry. Added retry
to _post (network) + _call (rpc-error). Loop-1 idea#5 (1000-blk) is the clean validated result (2.5x).
Reth is contended (~47% CPU, chain-following + heavy runs) making 10000-blk runs flaky regardless.

### idea#5 pool-shard (NSHARD) — DID NOT HELP (finding)
Hash-shard ALL pools across N workers (SHARD/NSHARD). NSHARD=4 Loop-2: WALL 131s (~1.2x) — WORSE
than 2-way adapter-partition (100s, 1.57x). Reason: pool-sharding leaves the FILTER redundant (each
shard runs the full per-adapter discover+TVL, since the filter is per-adapter-global), and N concurrent
full filters contend reth — eating the materialize split. Adapter-partition shards the filter cleanly,
so it wins. To break the V3-worker bound would need a COORDINATOR (1 shared filter + K materialize-only
workers for UniV3 pools) — deferred (complex IPC). Shard code left opt-in (NSHARD=1 default = no effect).

### Loop 2 summary
Levers tested: head-clamp bugfix (enabled clean 10/10 runs), Loop-1 opts #1-4 (carry over, keep
re-filter cheap), idea#5 adapter-partition (WORKED 1.57x, WALL 156.7->100s, bounded by V3 worker's
tick-math materialize), idea#5 pool-shard (didn't help — redundant filter), retry reliability,
cold-caching (routing-bound, didn't help). Tractable/safe in-scope levers exhausted.
Remaining (all major/deferred): idea#7 non-JS processLog for V3 tick math (rewrite); coordinator +
K UniV3 materialize-only workers to break the V3 bound (complex IPC); direct-generateState warming
(dex-lib-internal). These overlap the eager/curve session's dex-lib work — coordinate.

## Overall (both loops)
- Harness: bench_universe.mjs — per-block full-state materialization, re-filter/N, per-adapter validity stats.
- Loop 1 (1000/100): LOOP 54.6->23.1s (2.36x) via opts #1-4; +idea#5 -> TOTAL 78->31s (2.5x).
- Loop 2 (10000/1000): TOTAL 156.7s single; idea#5 -> 100s (1.57x, V3-materialize-bound).
- Committed opts: #1 resident state, #2 backward-discover, #3 shared delta-getLogs, #4 topology cache, idea#5 adapter-partition. Reliability: RPC retry (pipeline + ReplayBlockManager), head-clamp bugfix.
- Documented no-improvements: TVL_CONC, WARM_CONC, TVL_BATCH, cold-caching, pool-shard.
- Validity: per-adapter survivor counts identical across all runs (UniV2=4470 Sushi=156 Shiba=25 Verse=5 DefiSwap=6 Ring=0 Supernova=5 UniV3=1620 PancakeV3=34 SushiV3=46).
