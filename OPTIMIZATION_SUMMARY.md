# Resident Pool Universe — Optimization Summary

Goal: minimize the time to **discover** all pools, **filter** to TVL > $10k, and **warm**
the survivors, across the 10 lazy AMM adapters — for a *resident, in-memory* universe
(built once, then maintained). Benchmark block 25428624, threshold $10k.

## The 10 lazy adapters & corrected survivor counts

| adapter | type | pools | computable | survivors (TVL>$10k) |
|---|---|---|---|---|
| UniswapV2 | v2 | 514,528 | 514,020 | 4454 |
| SushiSwap | v2 | 4,721 | 4,660 | 155 |
| ShibaSwap | v2 | 1,045 | 1,031 | 25 |
| Verse | v2 | 30 | 30 | 5 |
| DefiSwap | v2 | 100 | 100 | 6 |
| RingV2 | v2 | 467 | 1 | 0 |
| Supernova | v2 | 52 | 52 | 5 |
| UniswapV3 | v3 | 66,226 | 66,013 | 1616 |
| PancakeswapV3 | v3 | 1,138 | 1,126 | 34 |
| SushiSwapV3 | v3 | 837 | 815 | 46 |
| **TOTAL** | | **589,144** | | **~6346** |

## Operating model: COLD (build once) vs WARM (steady-state maintenance)

A resident universe is built ONCE (cold) then MAINTAINED incrementally. Steady-state is
the real operating cost.

| stage | COLD | WARM / steady-state | how |
|---|---|---|---|
| discover | ~158–196s | **~0.6s** | incremental: scan only new blocks/allPairs indices (opt#9) |
| tvl (V2) | ~9–55s | **~2s** | incremental reserves via Sync events (opt#10) + fast anchor-side (opt#2) |
| tvl (V3) | ~13–28s | ~13–28s | balanceOf re-read (no safe incremental — see below) |
| warm (V2) | (part of ~10s) | **~0.4s** | local constant-product from resident reserves (opt#11) |
| warm (V3) | ~7s | ~7s | dex-lib quoteSpecificPool (tick math) |

Per-adapter steady-state (warm caches): **UniV2 full pipeline 2.7s** (discover 0.5 + tvl
1.9 + warm 0.3) for 514k pools. The V2 family is fully optimized.

## Optimizations (committed)

- **opt#1/#3** — getStorageAt for V2 reserves (slot 8) and allPairs (no EVM exec, ~1.6x).
- **opt#2** — V2 anchor-side ×2 valuation: constant-product pools are balanced, value via
  the anchor side using only known anchor decimals; skip decimals for 98.6% of tokens.
  UniV2 tvl 110→9s.
- **opt#7** — one multi-address getLogs for all 3 V3 factories (shared bloom scan).
- **opt#8** — persistent decimals cache (decimals are immutable).
- **opt#9** — **incremental discovery**: cache pools + last block, scan only new
  blocks/indices. V3 discover warm 99.8→0.1s (~1000x); V2 ~12→0.1s.
- **opt#10** — **incremental V2 reserves via Sync events** (carry the new reserves).
  UniV2 tvl cold 30→warm 1.7s (~18x). Verified Sync==storage: 0/3797 mismatch.
- **opt#11** — **self-warm V2** locally from resident reserves; bit-exact vs dex-lib for
  all 0.3%-fee forks. warm 10.3→7.9s, V2 portion instant.

## Correctness fixes found during the loop

- **V2 fork storage layout** (was opt#3 regression): allPairs[] slot varies by fork
  (UniV2=3, SushiSwap=4, …). Hardcoding slot 3 produced ALL-ZERO pools (comp 0) for every
  non-UniV2 fork — silently wrong. Now `v2Layout()` probes each factory vs eth_call ground
  truth and falls back to eth_call. **Recovered ~196 survivors** (SushiSwap 0→155, etc.).
- **decimals cache poisoning** (opt#8): a failed `decimals()` read was cached as default
  18 → nondeterministic survivors (UniV2 oscillated 4435↔4454). Now only successful reads
  are cached; UniV2 deterministic at 4454.
- **RPC retry**: transient errors were killing whole long runs; added 4-try backoff.

## Rejected / no-improvement (documented)

- opt#4 V3 getLogs chunk tuning, opt#5 warm conc, opt#6 parallel adapters, opt#12 V3 warm
  conc sweep, opt#13 Multicall3 for V3 balanceOf — all within reth-load noise.

## FULLY INCREMENTAL — steady-state 2.9s end-to-end

Every stage is now incremental. Resident-universe steady-state (`all`, warm caches):
**discover 0.5s + tvl 2.2s + warm 0.2s = 2.9s** for 589k pools → ~6346 survivors warmed.
From the ~600s cold baseline: **~200×**.

- **discover** — incremental (opt#9): scan only new blocks/indices.
- **tvl V2** — incremental reserves via Sync events (opt#10).
- **tvl V3** — incremental balances via pool events (opt#14). **Filter-exact:** a survivor-
  set backfill (seed B−3000, apply events to B, vs full read at B) gives identical
  survivors (1616 = 1616, 0 diff). Rebasing tokens drift balances <0.1% but never flip a
  survivor; `V3_BAL_MAXAGE` periodic full re-scan caps long-run drift.
- **warm V2** — local constant-product from resident reserves (opt#11).
- **warm V3** — incremental (opt#16): re-warm only new/event-active survivors. Backfill ok-
  set identical to full warm (0 diff, dex-lib noise floor 0).

## The one remaining cost: cold V3 discover (~150–196s, one-time) — at the floor

This is the initial-build cost only; opt#9 makes every subsequent run incremental. It cannot
be reduced further:

- **reth has no log index.** Checked the live node: reth **2.2.0** exposes no log/topic
  index flag or stage for getLogs (only `--rpc.max-logs-per-response`, already lifted).
  getLogs is inherently a per-block bloom scan in this version; there is nothing to enable.
- **App-level exhausted** — chunk-tuning (opt#4), full-range, parallel adapters (opt#6),
  combined multi-address (opt#7) all tested; gains below the >30% run-to-run noise.
- **No enumerable pool list** — V3 factories don't store an allPools array, so getLogs is
  the only on-chain enumeration. The persisted pool cache (opt#9) IS the app-level index;
  the one-time scan to build it is unavoidable without a pre-existing external index.

## Conclusion

The pipeline is fully incremental: steady-state 2.9s (all stages), down from ~600s. The
only remaining cost is the one-time cold build (V3 getLogs), which is at the reth/protocol
floor — reth 2.2.0 has no log index to enable, V3 has no enumerable list, and opt#9 already
reduces it to a one-time cost. There is no remaining safe, correctness-preserving
improvement at the application layer or via the installed node's capabilities.

## Residual steady-state cost = harness file-I/O, not pipeline work
- DEBUG_TVL: of the 1.8s UniV2 tvl warm, **1.5s is reserve-cache deserialization**
  (JSON.parse of a 33.8MB cache + BigInt-parsing 514k exact reserves). The Sync delta
  is empty at the same block; the valuation pass is ~0.3s.
- This is a CROSS-PROCESS artifact: each `tsx` invocation reloads caches from disk.
  A resident in-RAM process (the actual deployment model for a 'resident in-memory
  pool universe') holds this state in RAM and pays the load ONCE at startup, never per
  refresh. The pipeline's actual incremental work is O(changed pools) ≈ 0 at the head.
- Reserves must stay exact integers (opt#11 warm is bit-exact), so they can't be cached
  as lossy floats. The token-token price basis needs anchor-pool reserves, so the global
  valuation can't skip the load. Reducing it further = binary cache serialization, i.e.
  optimizing the benchmark harness's I/O, not a discover/filter/warm pipeline stage.
