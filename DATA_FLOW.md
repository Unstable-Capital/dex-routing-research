# Data Flow — discover → filter → warm

All RPC hits one local reth archive node (`http://127.0.0.1:8545`), JSON-RPC batched
(~800/req) with 32-way concurrency. Two paths per stage: **COLD** (empty cache, first
build) and **STEADY** (incremental refresh — only process what changed since last run).
Caches are JSON files under `/tmp/bench/` (`disc_*`, `decimals.json`). Anchors =
WETH/USDC/USDT/DAI/WBTC.

---

## Stage 1 — DISCOVER (enumerate every pool → {token0, token1, address})

### V2 family (enumerable via factory)
- `eth_call allPairsLength()` on factory → N.
- **COLD:** read `allPairs[i]`, i∈[0,N), via `eth_getStorageAt` on the array slot
  (auto-detected per fork: UniV2=slot3, Sushi=slot4 …; falls back to `eth_call allPairs(i)`
  if layout is non-standard). Then per pair, read token0/token1 via `eth_getStorageAt`
  slots 6/7 (fallback `eth_call token0()/token1()`).
- **STEADY:** re-read `allPairsLength` only; read indices [cachedN, N) → append new pairs.
- *Processing:* decode 32-byte words → addresses; drop zero addresses.

### V3 family (NOT enumerable — no on-chain list)
- `eth_getLogs` for the `PoolCreated` topic across **all 3 factories in one call**
  (multi-address), chunked 500k blocks × 32 concurrent.
- **COLD:** scan full history (factory-deploy block → head). ~150–200s — the one expensive
  step; reth has no log index so this is a per-block bloom scan.
- **STEADY:** scan only (lastScannedBlock+1 → head) → append new pools.
- *Processing:* token0/token1/fee from log `topics`, pool address from log `data`.

**Cache:** discovered pools + last block/index → `disc_<key>.json`. This IS the persisted
pool index; the full scan is paid once.

---

## Stage 2 — FILTER (compute TVL, keep ≥ $10k)

Shared prep: `buildAnchors` reads Chainlink ETH/USD + BTC/USD feeds → ethUsd + anchor token
prices. `eth_call decimals()` for uncached tokens → **`decimals.json`** (immutable, cached
forever; only successful reads cached).

### V2 — reserves
- **COLD:** `eth_getStorageAt` slot 8 per pool (packs reserve0|reserve1|ts in one word;
  fallback `eth_call getReserves()`).
- **STEADY:** `eth_getLogs` `Sync` topic since lastBlock → **the event payload carries the
  new reserves**, so changed pools are updated with no re-read; unchanged pools reuse cache.
- *Valuation:* constant-product pools are balanced → TVL = 2 × (anchorReserve/10^dec ×
  anchorPrice). Only ~1.4% token↔token pools need a derived price (from their deepest anchor
  pool). Decimals needed only for those tokens.

### V3 — balances
- **COLD:** `eth_call balanceOf(pool)` on **both** tokens per pool (concentrated liquidity →
  sides aren't equal, must read both).
- **STEADY:** `eth_getLogs` pool events (`Swap/Mint/Burn/Collect/Flash/CollectProtocol`)
  since lastBlock → re-read `balanceOf` for **only** those active pools; reuse cache for the
  rest. (Caveat: rebasing tokens drift <0.1% with no event — never flips a survivor;
  `V3_BAL_MAXAGE` forces a periodic full re-read.)
- *Valuation:* value both sides via anchor-price propagation.

**Output:** pools with TVL ≥ $10k → survivors, cached per adapter.

---

## Stage 3 — WARM (make survivors quotable)

### V2 (0.3%-fee forks)
- Local constant-product quote from the resident reserves — **no RPC**:
  `out = amountIn·997·r1 / (r0·1000 + amountIn·997)`. Verified bit-exact vs dex-lib.

### V3 (+ Supernova, non-standard fee)
- `paraswap-dex-lib quoteSpecificPool` per survivor (dex-lib fetches pool state internally).
- **STEADY:** re-warm only new / event-active survivors (same V3 events as Stage 2); reuse
  cached ok/fail. Same block → re-warm nothing.

---

## Per-protocol difference, in one line each

| | V2 | V3 |
|---|---|---|
| enumerate | `allPairs[]` (storage read) | `getLogs PoolCreated` (no list) |
| reserves | slot-8 storage read | `balanceOf` both sides |
| incremental signal | `Sync` event (carries reserves) | pool events (must re-read balances) |
| valuation | anchor-side ×2 (balanced) | both sides (concentrated) |
| warm | local math, no RPC | dex-lib quote |

## Cold vs steady, end to end
- **COLD (build once):** ~200s — dominated by the V3 `getLogs` history scan.
- **STEADY (refresh):** ~3s at the chain head, scaling with #blocks since last update and
  how many pools traded in them. Each stage touches only the delta.

See `OPTIMIZATION_SUMMARY.md` (what/why) and `BENCH_LOG.md` (per-iteration timings).

## Resident universe = dex-lib EventPools (shared/residentUniverse.mjs)
Single source of state: dex-lib's per-pool EventPool (StatefulEventSubscriber) — no
second copy. Our discover+filter picks WHICH pairs to make resident; `buildResidentUniverse`
warms each survivor pair (one getPoolPrices → generateState + caches the EventPool), then
exposes native `quote(src,dest,amounts)` for ANY algorithm (router/arb).
- Demo: warmed 150 pairs in 2.7s; `quote(1 WETH→USDC)` → 14 resident pools across all 10
  adapters with prices+gas+address in **3ms**; re-quote (resident, no fetch) **1ms**.
- Live maintenance: dex-lib's blockManager dispatches new-block logs to each pool's
  processLog, so warmed pools self-update — swap DummyDexHelper for a live-head helper.

## Arch 2 benchmark: cold ours, steady dex-lib (shared/replayBlockManager.mjs)
dex-lib gives the consumer side (EventPool.update→processLog) but DummyBlockManager only
stubs subscribeToLogs. ReplayBlockManager is the ~90-line driver that actually fetches
logs for the subscribed pool addresses and dispatches update() — ONE component, two modes:
- `advanceTo(block)` — apply an arbitrary historical block-range event set (B0→B1 delta).
- `startLive(pollMs)` — poll head, advanceTo each new block (live streaming).
processLog is identical for both; historical just applies a range-scoped set.

Result (warm@B0 120 pairs → 385 pool subscribers, replay 300 blocks):
- correctness: incrementally-updated quote == fresh full-warm quote (1588.64 == 1588.64) — dex-lib processLog is exact.
- cost: 72,861 logs / 300 blocks / 385 pools = 5.55s (~18.5 ms/block amortized). Live 1-block updates are far cheaper (one block's logs + header).
- our infra's remaining job: discover + TVL-filter (membership); dex-lib owns per-pool quote-state upkeep.

## Head-to-head: arch-1 vs arch-2 across deltas (shared/_bench_arch12.mjs)
Same 200 survivor pairs warmed @B0, cost to update state over N blocks:

| delta | arch-1 (ours, filter) | arch-2 (dex-lib, quote-state) |
|---|---|---|
| 1   | 0.03s (3 active, 6 balanceOf)  | 0.02s (191 logs) |
| 10  | 0.01s (10 active, 20 reads)    | 0.16s (2,171 logs) |
| 100 | 0.07s (34 active, 68 reads)    | 1.97s (26,809 logs) |
| 300 | 0.14s (42 active, 84 reads)    | 5.61s (72,935 logs) |

Why they differ: arch-1 cost ∝ ACTIVE-POOL count — it needs only each changed pool's
END-STATE balance, so one re-read per active pool regardless of trade count. arch-2 cost
∝ EVENT count — tick-exact quote state must processLog EVERY trade.
Implications:
- Live (1-block) tick: both ~instant; replay is fine.
- Large catch-up: replaying every event (dex-lib default) gets expensive; re-fetching
  state (generateState / arch-1-style re-read) scales with active pools instead and wins.
- Filtering (TVL) is inherently cheaper than quote-state upkeep — you can skip intermediate
  trades and read the end state. Exact quoting cannot skip trades (or must re-fetch).

## Historical series prototype (shared/_series_prototype.mjs)
Loop: warm@B0 (dex-lib resident) -> per interval advanceTo(+N) [log processing] +
BF-PFW route WETH->USDC on the resident graph -> emit (block, rate).

Result (100-pair graph = 94 tokens / 200 edges, step 10 blocks x 20 = 200 blocks):
- throughput 4.52 intervals/s; rate series correct (1587.2 -> 1591.5 USDC/WETH per block).
- per interval: refresh 0.18s (log processing) + quote+BF **0.04s** (fully in-memory).
- REFRESH-BOUND: ~80% is streaming state forward; BF-PFW itself is nearly free on resident state.

Sizing (this graph; scales UP with graph/event volume):
- ~45 blocks of history/s. Refresh total = process ALL events in the range ONCE (streaming),
  independent of interval size — per-block vs per-10-block only changes how many (cheap) BF
  runs you do, not the refresh cost.
- 1 day (~7200 blk) ~160s; 1 month ~1.3h; 1 year ~16h — at 100 pairs. Full survivor set
  (~6.3k pairs) is proportionally slower (more subscribed addresses -> more logs to stream).
- Lever if too slow: shrink the graph to the pair's relevant subgraph (our TVL filter already
  bounds it), or accept approximate/spot pricing on quiet intervals.

## Full-scale series (shared/_series_v2.mjs, _warm_probe.mjs) — periodic discover+filter
- setBlock() makes the pipeline re-discover/re-filter at successive blocks in one process.
- Series adds: re-filter every REFILTER blocks (configurable) -> new survivors warmed into dex-lib.

MEASURED at full survivor scale (6360 survivors / 5989 pairs):
- cold warm ALL pairs into dex-lib: **55.5s, 7564 pool subscribers, 946 MB RSS** (memory trivial vs 96GB).
- 100-pair reference: per-10-blk refresh 0.16s, quote+BF 0.04s, 4.52 intervals/s.
- re-filter (incremental full computeTvl over 1000 blk): ~2-4s + warm only genuinely-new pairs.

CONFIRMED full-scale (clean run, topic-filter fix):
- per-10-block interval: **refresh 0.09s** (~360 logs, ~200 updates over 7564 subs) + quote 0.003s.
- re-filter over 1000 blocks: **4.2s** -> 6370 survivors, only **5 NEW pairs** (membership changes slowly),
  warmed in 0.1s. RSS ~1.5GB.
- The earlier "hang" was NOT reth getLogs (10-block range is cheap) — it was dex-lib REGENERATING state
  from unhandled V2 LP-Transfer events. The AMM topic filter (only feed handled events) fixed it.

### Sizing (per-10-block quotes, full 7564-sub resident set, re-filter every 1000 blk)
per block ~= 0.09s/10 (refresh+quote) + 4.2s/1000 (re-filter) = ~0.0133 s/block. Plus one-time 56s warm.
| range | time |
|---|---|
| 1 day (7,200 blk) | ~1.6 min |
| 1 week (50,400) | ~11 min |
| 1 month (216,000) | ~48 min |
| 1 year (2.63M) | ~9.7 h |
Note: quote here is the DIRECT pair (0.003s); a full BF-PFW over a scoped subgraph adds ~0.04s/interval
(from the 100-pair run) — for a per-10-block year with real BF that's ~+3h. Refresh (getLogs round-trip +
processLog) is the recurring cost; batching wider windows amortizes the getLogs latency.

## Per-1-block vs per-10-block granularity (measured, full 7564-sub set)
- per-1-block: 10x advanceTo(+1)/10blk = refresh 0.14s + quote 0.02s = 15.6 ms/block
- per-10-block: 1x advanceTo(+10)      = refresh 0.09s + quote 0.003s = 9.3 ms/block
Refresh is ~granularity-INDEPENDENT (processLog applies same total events; 1-block getLogs is
cheap ~0.01s, not round-trip-bound). Quote cost scales 10x with granularity but is tiny for a
direct quote (0.002s). So per-block only adds ~50% with a direct quote.
Sizing 1 year: per-10-block ~9.9h vs per-1-block ~14.6h (direct quote).
BUT full BF-PFW per quote (~0.04s) makes the quote dominate -> per-block ~10x the quote work:
1 year with BF: per-10-block ~13h vs per-1-block ~30h. Rule: refresh is ~free per-block; the
granularity cost is entirely in how expensive each per-block quote is.
