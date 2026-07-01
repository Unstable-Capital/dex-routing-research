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
