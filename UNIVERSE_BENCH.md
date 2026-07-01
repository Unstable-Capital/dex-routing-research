# Unified per-block universe benchmark (bench_universe.mjs)

Range [A, A+RANGE], re-filter every REFILTER blocks. Cold-start (warm) measured separately
(cacheable). LOOP = per-block state materialization (buffered getLogs → CPU replay) +
periodic re-filter. Validity stats: survivors/adapter must be stable across runs.

## Loop 1: RANGE=1000, REFILTER=100 (A=25428624)

Validity (survivors/adapter, must be stable): UniV2=4470 Sushi=156 Shiba=25 Verse=5 DefiSwap=6 Ring=0 Supernova=5 UniV3=1620 PancakeV3=34 SushiV3=46.

| iter | change | COLD | LOOP | notes |
|---|---|---|---|---|
| 0 baseline | full re-filter every 100 | 54.9s | 54.6s | LOOP breakdown: re-filter ~45s (17.3 first cold + ~3.1×9), materialize ~8.3s (~8ms/blk), quote 1.6ms. re-filter = 82% of loop, finds +5 pairs then +0. |
