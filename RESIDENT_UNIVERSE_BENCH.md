# Resident in-memory pool universe — feasibility benchmark

**Goal:** determine whether the full DEX pool universe (across all protocols) can be
discovered, TVL-filtered, and held warm in memory on this box — and at what time/RAM
cost — by benchmarking lazy adapters in batches of 5.

**Setup:** local reth archive node (`127.0.0.1:8545`, 32 threads, 89 GB RAM),
paraswap-dex-lib for warming, block 25,428,624, TVL threshold $10,000.

## Pipeline (4 stages, all benchmarked)

| stage | what | how | metrics |
|---|---|---|---|
| 1 discover | enumerate pools + their tokens | V2: `allPairs`/`token0`/`token1`; V3: `PoolCreated` logs | #pools, secs, ms/pool |
| 2 tvl-computable | per-pool TVL | `getReserves` (V2) / `balanceOf` (any) + balance-ratio pricing (`shared/ethPricing.js`) | #computable, %, secs |
| 3 tvl-filter | keep ≥ $10k | arithmetic | #survivors, % |
| 4 warm | queriable state | dex-lib `getPricesVolume`/`getPool`→`generateState` | #warm, secs, **RAM, KB/pool** |

**Pricing (`shared/ethPricing.js`):** TVL needs token→ETH prices with **zero
per-token quotes**. `buildAnchors` reads Chainlink ETH/USD + BTC/USD (2 eth_calls);
`pricesFromBalances` propagates prices from anchors via **balance ratios** of the same
`getReserves`/`balanceOf` reads (anti-manipulation: deepest priced side wins). Result:
99–100% of pools get a TVL with no `quoteAllAdapters`, no curves, no subgraph.

## Batch 1 — UniswapV2-family forks (PairCreated / allPairs)

A "fork" = a verbatim UniV2 code-clone (same factory/pair ABI), different factory addr.

| fork | discovered | TVL-comp | ≥$10k | warm | RAM | KB/pool(warm) |
|---|---:|---:|---:|---:|---:|---:|
| Verse | 30 | 100% | 5 | 5 | ~0 | — |
| DefiSwap | 100 | 100% | 6 | 6 | 0.3 MB | — |
| ShibaSwap | 1,045 | 99.3% | 26 | 26 | ~0 | — |
| SushiSwap | 4,721 | 99.1% | 158 | 156 | 0.5 MB | 3.3 |
| UniswapV2 | 514,530 | 99.9% | 4,585 | 4,542 | 2.9 MB | **0.6** |
| **TOTAL** | **520,426** | **99.9%** | **4,780** | **4,735** | **3.7 MB** | |

Records: `data/resident_universe_batch1.jsonl`.

### Batch-1 findings
- **Memory is a non-issue for V2:** ~**0.6 KB/pool** warm (state = 2 reserves). The
  whole 5-fork warm set is **3.7 MB**. (Contrast UniV3: ~**110 KB/pool** — tick data.
  V3-family will dominate RAM; tested in a later batch.)
- **TVL filter is brutal:** 520k discovered → **4,780 ≥ $10k (0.9%)**. The heavy
  warm state only ever loads for the ~1% survivors.
- **Coverage:** balance-ratio pricer → **99.9% TVL-computable**, no per-token quotes.
- **Time is dominated by the one mega-fork** (UniV2 = 99% of pools). The 4 small forks
  finish in <20s combined.

## Optimization journey (UniswapV2 disc+TVL timing)

| version | discover | TVL | total | note |
|---|---:|---:|---:|---:|
| v0 sequential allPairs + balanceOf×2 (ethers) | 415s | 634s | **1049s (17.5m)** | baseline |
| v1 getLogs discovery | — | — | — | stalled: 250 MB log JSON, single-thread parse |
| v1 concurrent allPairs (ethers) | (stalled) | — | — | JS-bound: ethers `aggregate3` encode @144% CPU, reth @48% |
| **v2 hand-rolled calldata + JSON-RPC batch + 32-way** | **43s** | **143s** | **186s (3.1m)** | **5.6× faster** |

### Bottlenecks found & fixes
1. **reth `eth_getLogs` 100k-block cap** → lifted (`--rpc.max-blocks-per-filter 0`,
   `--rpc.max-logs-per-response 0`, `--rpc.gascap 3000000000`). *Not* a network issue
   (RPC is `127.0.0.1`, not Tailscale).
2. **getLogs payload** (mega-fork): 514k logs ≈ 250 MB JSON, single-thread parse —
   slow. For V2 forks, `allPairs` registry avoids logs entirely; getLogs is only forced
   for V3-family (no registry) and is fine there (far fewer pools).
3. **ethers ABI encoding was the real wall** — JS at 144% CPU encoding `aggregate3`
   batches while reth idled at 48%. Fixed by **hand-rolled calldata + JSON-RPC batch**
   (native JSON only): discovery 415s→43s.
4. **dex-lib runtime fragility** — background RFQ pollers (Hashflow/Swaap/Native) throw
   unhandled rejections that crash the long-lived process and starve the shared
   provider. Fixed by (a) `process.on('unhandledRejection', …)` guard, (b) running
   stages 1–3 **outside** dex-lib (pure RPC); only stage 4 (warm) uses dex-lib.
5. **Current bottleneck: `getReserves` throughput** (~3,600 reads/s → 143s for 514k).
   reth-bound now, not JS.

### Suggested further optimizations
- **Worker-thread / multi-process sharding** of stages 1–2 across the 32 cores
  (each worker hand-rolls + JSON-RPC-batches + decodes its pool shard). Should push
  TVL toward reth's true ceiling.
- **Bigger JSON-RPC batches / higher concurrency** (tune BATCH/CONC vs reth's RPC pool).
- **`getReserves` is V2-only** — V3/Curve/Balancer need `balanceOf`/protocol reads;
  `balanceOf` is the universal fallback (2 reads/pool).
- **Token-list × `getPoolIdentifiers`** discovery (universal, dex-lib-native, skips
  the 99% dust entirely) — deferred, but the principled long-term path.
- Steady-state after cold start is cheap: stream `Sync`/`Swap` deltas via `processLog`;
  no re-reads.

## Feasibility so far
- **V2 forks: feasible.** Whole family ≈ 3 min cold (UniV2 dominates) + 3.7 MB RAM.
- **RAM not the constraint for V2;** V3-family (~110 KB/pool) is the RAM question →
  next batches.
- Build cost is a **one-time cold start**; per-block advance is incremental.

## Batch 2 — V2 tail + V3 family (introduces the getLogs / balanceOf path)

| adapter | type | discovered | TVL-comp | ≥$10k | warm | disc | tvl | warm RAM |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| RingV2 | v2 | 467 | **0.2%** | 0 | 0 | 0.8s | 1.2s | — |
| Supernova | v2 | 52 | 100% | 8 | 1 | 0.1s | 0.3s | 1.3 MB |
| UniswapV3 | v3 | 66,226 | 99.7% | 1,612 | 1,027 | **190.9s** | 17.4s | 6.2 MB |
| PancakeswapV3 | v3 | 1,138 | 98.9% | 34 | 15 | **181.1s** | 2.4s | ~0 |
| SushiSwapV3 | v3 | 837 | 97.4% | 46 | 23 | **142.6s** | 2.0s | 0.6 MB |

Records: `data/resident_universe_batch2.jsonl`.

### Batch-2 NEW bottlenecks
1. **Per-adapter price propagation under-covers obscure adapters.** RingV2 = **0.2%
   TVL-computable** (1/467) because `pricesFromBalances` only propagates within *that
   adapter's own pools*, and RingV2's tokens aren't anchor-connected inside RingV2.
   Big adapters self-price fine (UniV3 99.7%, 55k tokens priced). **Fix:** build the
   token-price graph over the **global** multi-adapter pool set, not per-adapter.
2. **V3 discovery is block-range-scan-bound, not result-bound.** UniV3 (66k pools) and
   PancakeV3 (**1,138** pools) both took ~**180–190s** — because V3 has no `allPairs`
   registry, so discovery uses `getLogs`, and reth walks **per-block bloom filters over
   the full history** regardless of how many match. This is now the dominant V3 cost
   (V2's `allPairs` did 514k pools in 43s; V3's getLogs does ~1k pools in ~180s).
   **Fix (validated):** smaller getLogs chunks + high concurrency parallelizes the
   bloom scan. PancakeV3 discovery **191s → 70s (2.7×)** by going 3M-block/12-way →
   **0.5M-block/32-way**. Further levers: even smaller chunks (diminishing), or a reth
   **log index** to skip non-matching blocks (the real fix); start at factory-deploy
   block (done) to bound the range.
3. **V3 TVL via `balanceOf` is fast** (2–17s) — same hand-rolled JSON-RPC batch path.
4. **V3 warm RAM ≈ 6 KB/pool, not 110.** Warming via `quoteSpecificPool` (price at a
   small amount) loads only `slot0` + the ticks needed for that quote, ~**6 KB/pool**
   (UniV3: 6.2 MB / 1,027 pools). Full `getPool→generateState` is heavier (~110 KB) —
   so **RAM depends on warm method**: lazy-priced (cheap) vs full-state (expensive).
   For routing you may need more ticks for large trades — a tunable.
5. **V3 warm failure rate is high (36–56%).** quoteSpecificPool fails for many
   survivors (UniV3 585/1612, Sushi 23/46). Likely the balance-ratio TVL admits pools
   dex-lib can't quote (non-standard tokens), or pool/fee-tier matching gaps. Needs a
   look; for now those pools are dropped.

## Feasibility verdict (after 2 batches)

**Indexing the filtered universe in memory is clearly feasible.** The $10k filter keeps
~1–3% of pools, so the resident *warm* set across the major lazy AMMs is only ~**6.5k
pools** at **single-digit KB/pool** → **tens of MB**, on top of the ~440 MB eager-init
baseline (Curve/Balancer/etc. already resident after `initAll`). **RAM is not the
constraint.**

The real cost is **one-time cold-start discovery time**, and it splits by family:
- **V2 forks:** fast — `allPairs` + `getReserves`, hand-rolled JSON-RPC batch, 32-way.
  UniV2 (514k) = ~3 min; small forks = seconds.
- **V3 forks:** **slow — `getLogs` block-scan ~180s/adapter** regardless of size. This
  is the bottleneck to attack next (smaller chunks + concurrency, or a reth log index).

Steady state after cold start is incremental (`processLog` on `Sync`/`Swap`), so the
discovery cost is paid once.

## Batches (running log)
- **Batch 1 (V2 forks):** Verse, DefiSwap, ShibaSwap, SushiSwap, UniswapV2 — done.
- **Batch 2 (V2 tail + V3):** RingV2, Supernova, UniswapV3, PancakeswapV3, SushiSwapV3 — done.
- **Remaining lazy AMM forks with factories are now covered.** Other adapters are
  **eager** (Curve/Balancer/Maverick/Ekubo/Fluid/Solidly — loaded at `initAll`, already
  resident) or **stateless** wrappers (no pools). Next batch should measure the eager
  set's resident pool counts + RAM (different method: introspect post-`initAll`).
