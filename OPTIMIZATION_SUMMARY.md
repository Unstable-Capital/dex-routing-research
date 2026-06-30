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

## Remaining bottlenecks — all V3, each EMPIRICALLY tested and closed

Every V3 lever was implemented/probed and validated with data, not just hypothesized:

1. **Cold V3 discover (getLogs, ~150–196s)** — reth bloom-scan bound (cost ∝ blocks
   scanned, not result count). Tested chunk-tuning (opt#4), full-range, parallel adapters
   (opt#6), combined multi-address (opt#7, ~12%) — same config varies >30% run-to-run, so
   tuning gains are below noise. **Fix = reth log index (infrastructure)**, not app code.
   V3 has no enumerable pool list, so getLogs is the only on-chain enumeration.

2. **Steady-state V3 tvl (balanceOf, ~13–28s)** — opt#14 implemented event-driven
   incremental balances (Mint/Swap/Burn/Collect/Flash/CollectProtocol) and a two-block
   backfill test. **Result: 8/12000 pools drift** — rebasing/interest-accruing tokens
   (stETH, aTokens) change balanceOf every block via a share-price mechanism with NO pool
   event and NO Transfer to the pool. Fundamentally untrackable; **not bit-exact →
   reverted.** getStorageAt impossible (balance slot not standardized), Multicall3 no
   faster (opt#13), anchor-side ×2 inaccurate for concentrated liquidity. V3 must full-read.

3. **Steady-state V3 warm (dex-lib, ~7s)** — opt#15 probed in-tick spot quotes (slot0
   sqrtPriceX96) vs dex-lib: 81% within 1% (in-tick), 19% diverge up to 6.5× (1-token
   crosses ticks). Bit-exact self-warm needs the full UniV3 quoter (integer computeSwapStep
   + tick-bitmap navigation + per-tick liquidityNet reads, ~200 lines) to replicate what
   dex-lib already does. Poor ROI + high risk for a 7s stage → **not pursued.**

**Conclusion:** the V2 family is fully optimized (steady-state ~3s for 521k pools). All
three V3 levers are now closed with evidence: cold discover is infrastructure-bound (reth
log index), and steady-state tvl/warm cannot be made incrementally bit-exact (rebasing
tokens / full tick math). There is no remaining safe, correctness-preserving app-level
improvement — the next gains require the reth log index (infra) or accepting a non-bit-exact
filter approximation.
