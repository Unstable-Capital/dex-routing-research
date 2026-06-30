# Lazy-adapter pipeline optimization log

Benchmark: `bench_resident.mjs <stage>` over 10 lazy AMM adapters @ block 25428624,
TVL ≥ $10k. reth follows chain head (~58% CPU) → ~2× run variance, so each stage is
benchmarked 2× and the **min** is used; only clear (>15%) wins are kept.

Stage time is dominated by: discover (UniV2 allPairs + V3 getLogs), tvl (UniV2
getReserves). warm is cheap.

| iter | target stage | idea | result | discover | tvl | warm | commit |
|---|---|---|---|---|---|---|---|
| 0 | — | **baseline** | — | 373.3s | 216.6s | 10.3s | 19fd6c2 |
| 1 | tvl (reserves) | getStorageAt(slot8) vs getReserves | **1.6x** read (30.3k→51.7k/s, min-of-6); surv 4542✓ | — | -~25s | — | (this) |
| 2 | tvl (decimals) | anchor-side ×2 valuation (V2 balanced=exact) → skip non-anchor decimals (505k→6k, 83x) | **UniV2 tvl 110→9.3s (~15x)**; surv 4435 (was 4542, robust anchor-side valuation); comp 99.97% same | — | -~100s | — | (this) |
| 3 | discover (V2) | getStorageAt for allPairs[] (keccak(slot3)+i) + token0/token1 (slots 6/7) vs eth_call | **UniV2 discover 155→12.2s (~12.7x)**; counts exact (514528, forks 4721/1045/30/467 ✓) | -~143s | — | — | (this) |
| 4 | discover (V3) | sweep getLogs chunk/conc | NO IMPROVEMENT — same cfg varies 74-114s (>30% noise) > any gain; reth bloom-scan-bound; kept 500k/32. Fix = reth log index (infra) | (no change) | — | — | revert |
| 5 | warm | conc 16→48 | NO IMPROVEMENT (10.1 vs 10.3s) — warm is dex-lib per-pool bound, not concurrency-bound. Revert | — | — | (no change) | revert |
| 6 | discover (all) | run adapters concurrently (DPAR=4) | NO IMPROVEMENT — severe contention: UniV2 12->177s, RingV2 0.2->37.8s (reth shared bottleneck, oversubscribed). Revert, keep sequential | (worse) | | | revert |
| 7 | discover (V3) | one multi-address getLogs for all 3 V3 factories (shared bloom scan, 13M vs 30M block-scans) | combined 189 vs 216s (~12%); counts exact (66226/1138/837); modest - 66k-log payload dominates | -~27s | | | (this) |

## Cumulative (opts #1,2,3,7) — counts preserved exactly
- discover 373.3s -> 179.7s (2.1x);  tvl 216.6s -> ~30s (7x);  warm 10.3s;  TOTAL ~600s -> ~220s (~2.7x)
- Dominant remaining: V3 getLogs ~146s (reth bloom-scan bound; fix = reth log index, infra-side)
| 8 | tvl (decimals) | persistent file-backed decimals cache (immutable) — skip ~55k decimals() eth_calls on warm start | UniV3 tvl warm 4.0->2.9s (~28%); surv identical 1613. Scales to all adapters; cuts reth CPU | -1.1s/adapter warm | | | (this) |
| 9 | discover (all) | incremental discovery: cache pools+last-block, scan only NEW blocks/pairs on re-run (topology immutable, sets append-only) | V3 discover warm 99.8->0.1s (~1000x); V2 ~12->0.1s; counts identical (66226/4721). Cold unchanged | -~158s warm-start | | | (this) |

### opt#9 note: steady-state vs cold
- Resident universe = built ONCE (cold ~158s discover), then MAINTAINED incrementally.
- Warm/steady-state discover: ~0.2s total (V3 99.8->0.1, V2 12->0.1). Counts identical.
- Production (advancing block): scans only blocks since last run (~seconds for minute-scale refresh).
| fix | discover/tvl (V2 forks) | per-factory storage-layout auto-detection (allPairs slot + pair token/reserve slots) vs eth_call ground truth | BUG: opt#3 hardcoded slot 3 -> SushiSwap (slot 4) & all non-UniV2 forks gave ALL-ZERO pools, comp 0. Fixed: SushiSwap 0->155 survivors. UniV2 unaffected (4435) | correctness | | | (this) |
| 10 | tvl (reserves) | incremental V2 reserves via Sync events (carry new reserves) — warm refresh updates only traded pools, no re-read of 514k | UniV2 tvl cold 30.1->warm 1.7s (~18x); survivors identical (4435/155). Sync==storage verified 0/3797 mismatch | -28s warm | | | (this) |
| fix2 | tvl (decimals) | only cache SUCCESSFUL decimals() reads — a failed read no longer poisons the persistent cache as default-18 | BUG (opt#8): transient read failure cached 18 -> mis-valued tokens -> nondeterministic survivors (UniV2 4435<->4454). Fixed: stable 4454 across runs | correctness | | | (this) |

## CORRECTED survivor counts (all adapters, after fork-layout + decimals fixes)
| adapter | pools | computable | survivors (TVL>$10k) |
|---|---|---|---|
| UniswapV2 | 514,528 | 514,020 | 4454 |
| SushiSwap | 4,721 | 4,660 | 155 (was 0 — bug) |
| ShibaSwap | 1,045 | 1,031 | 25 (was 0) |
| Verse | 30 | 30 | 5 (was 0) |
| DefiSwap | 100 | 100 | 6 (was 0) |
| RingV2 | 467 | 1 | 0 (1 anchor pool, dead) |
| Supernova | 52 | 52 | 5 (was 0) |
| UniswapV3 | 66,226 | 66,013 | 1616 |
| PancakeswapV3 | 1,138 | 1,126 | 34 |
| SushiSwapV3 | 837 | 815 | 46 |
| **TOTAL** | **589,144** | | **~6346** |

## Resident-universe operating model: COLD (build once) vs WARM (maintain)
- COLD: discover ~158-196s (V3 getLogs, reth-bound) + tvl ~30-82s (reth-load) + warm ~10s
- WARM/steady-state: discover ~0.2s (opt#9 incremental) + tvl ~2-4s (opt#10 reserves cache + opt#8 decimals) + warm ~10s
- Steady-state now dominated by the dex-lib WARM stage (~10s). Discover+TVL are near-instant on refresh.
| 11 | warm (V2) | self-warm V2 survivors via local constant-product from RESIDENT reserves (no dex-lib RPC); per-fork fee | warm 10.3->7.9s; V2 instant (UniV2 4650 survivors in 0.3s). Quotes bit-exact vs dex-lib (0 mismatch, 0.3%-fee forks). V3+Supernova keep dex-lib | -2.4s | | | (this) |
| 12 | warm (V3) | sweep dex-lib quote concurrency 16/32/48 for V3 | NO IMPROVEMENT: 7.0/7.2/7.1s — dex-lib is per-pool work-bound, not concurrency-bound (same as opt#5). Reverted to conc 16 | 0 | | | (reverted) |
| 13 | tvl (V3 balanceOf) | Multicall3 aggregate vs JSON-RPC eth_call batch for 132k V3 balanceOf | NO IMPROVEMENT: 6.0s vs 7.7s once, but 5.6 vs 5.3 next run + 0.6 vs 0.2 small-N — within reth noise, MC3 encode/decode overhead. eth_call batch already optimal | 0 | | | (rejected) |
| 14 | tvl (V3 balances) | incremental V3 balances via pool events — re-read only event-active pools; reuse cache otherwise; V3_BAL_MAXAGE periodic full re-scan | COMMITTED: UniV3 tvl warm 3.1->0.4s (~8x; bigger under load). SURVIVOR SET identical (1616) — filter-exact. Rebasing drift (<0.1%, 8/12000) never flips a survivor; MAXAGE caps long-run drift | -2.7s+ warm | | | (this) |
| 15 | warm (V3) | investigate self-pricing V3 from slot0 (spot) instead of dex-lib | NOT PURSUED: feasibility probe shows 81% survivors in-tick (spot ratio 1.000) but 19% tick-cross (ratio up to 6.5x). Bit-exact needs full UniV3 SwapMath + tick-bitmap nav + per-tick liquidityNet reads (~200 lines, high risk) for a 7s stage. dex-lib already correct | not pursued | | | (closed) |
| 16 | warm (V3) | incremental warm — re-warm only NEW/event-active survivors, reuse cached ok; V3_BAL_MAXAGE periodic full re-warm | UniV3 warm 7.3->0.0s same-block (5.1s for 3000-blk window). ok identical: incremental vs full-B 0 diff (noise floor 0). Models resident dex-lib self-maintaining via logs | -7.3s warm | | | (this) |
