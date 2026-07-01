# Full adapter inventory (69 mainnet) + benchmark plan for eager adapters

## Classification (from `_classify_all.mjs`)

- **LAZY-AMM (14)** — no pools at init, enumerable via factory.
- **EAGER (19)** — load pools + state at `initializePricing`.
- **STATELESS/RFQ (36)** — nothing to enumerate (1:1 wrappers, or off-chain RFQ).

---

## 1. Lazy adapters NOT yet benchmarked (4 of 14)

I optimized 10 (UniV2/DefiSwap/Sushi/Shiba/Verse + UniV3/SushiV3/PancakeV3 + RingV2/Supernova).
The remaining 4 the classifier flagged as "lazy" are **not** V2/V3 and split two ways:

| adapter | real pools? | mechanics | action |
|---|---|---|---|
| **CurveV1Factory** | **yes** — `pool_count()` + `pool_list(i)` on-chain | StableSwap, **poll-based** state | **benchmark (new)** |
| **CurveV1StableNg** | **yes** — same factory enumeration | StableSwap-NG, poll-based | **benchmark (new)** |
| AaveV3Stata | **no** — 1:1 wrapper (underlying↔aToken↔stata) | ERC4626-style conversion | reclassify → stateless |
| AaveV3StataV2 | no — same | conversion | reclassify → stateless |

**So the genuinely-missing benchmark targets are the two Curve factories.** They differ from V2/V3:
- **discover:** `pool_count()` then batch `pool_list(i)` (like V2's allPairs, but Curve API); pools have 2–4+ coins, not just token0/token1.
- **filter (TVL):** read each pool's coin balances (`balances(i)`) + coin decimals → sum coin values (all coins, multi-asset). No anchor-side ×2 shortcut (not constant-product).
- **warm:** dex-lib CurveV1Factory pricing (StableSwap invariant); state is **polled**, not event-driven.
- Aave Stata: skip TVL/warm — quote is a deterministic conversion; treat like the wrappers.

---

## 2. Eager adapters — plan (stages differ from lazy)

**Key fact: for eager adapters, `init` already does discover + warm.** `initAll`/`initializePricing`
loads the pool list AND generates on-chain state, so every pool is resident and **quotable
immediately after init**. There is no separate "warm" stage. So the lazy pipeline
(discover→filter→warm) collapses to:

```
COLD:  init  ( = discover + warm, combined )   →   [optional TVL filter]
STEADY: state update  ( EVENT-driven  OR  POLL-driven )
```

### Two steady-state mechanisms (this is the important axis)

| mechanism | adapters (examples) | steady-state cost | freshness |
|---|---|---|---|
| **EVENT** (StatefulEventSubscriber → `processLog`) | UniswapV4(992), BalancerV2(183)/V3(25), MaverickV1(147)/V2(61), SolidlyV3(24), Ekubo(230), FluidDex(48), PancakeSwapV2(4692), **CurveV1(36 — eager, curated config list)** | process new-block logs for touched pools (cheap, ~ms/block) | real-time (per block) |
| **POLL** (StatePollingManager → periodic `eth_call`) | **CurveV1Factory, CurveV1StableNg** (both LAZY) | batched `eth_call` of every pool's state each interval | stale up to poll interval |

> Curve spans 3 adapters: **CurveV1** = eager + static (hardcoded ~36 pools) + **event**-driven;
> **CurveV1Factory / CurveV1StableNg** = lazy (on-chain `pool_list`) + **poll**-driven. So
> "poll vs event" is per-adapter, not per-protocol.

(BalancerV2 also *discovers* its pool list from an off-chain API/subgraph, not on-chain —
another discovery variant to note.)

### Benchmark metrics per eager adapter

**Cold (init):**
- `init` wall-time (time to become quotable), pool count, memory.
- sub-split if measurable: pool-list fetch vs on-chain `generateState`.

**Filter (optional, for a resident quote universe):**
- compute TVL of the loaded pools, keep ≥ $10k. Cheap — state already resident. Purpose: shrink
  the quotable set / rank, not to save loading (they're small: ~6.5k pools total across all 19).

**Steady-state (the differentiator):**
- **EVENT adapters:** latency to apply one block's logs (ms/block); staleness ≈ 0 (real-time).
  Same shape as our lazy incremental — cheap, delta-proportional.
- **POLL adapters (Curve):** cost per poll cycle (batched `eth_call` over all pool states) and
  the interval → **staleness = up to one interval**. The knob is interval vs freshness vs RPC
  load. This is the one place steady-state is *not* free — measure poll-cycle time and pick an
  interval (e.g. quote-critical Curve pools polled tighter).

### What to look for
- **Cold:** which eager adapters have slow init (API round-trips, big `generateState` multicalls)
  — UniswapV4(992), PancakeSwapV2(4692), Ekubo(230), BalancerV2(183) are the largest.
- **Steady-state:** event adapters ≈ solved (self-updating, ~free). **Curve (poll) is the real
  study** — poll-cycle `eth_call` cost × #pools × 1/interval, and whether we can event-ify any of
  its state (virtual_price/balances change on add_liquidity/exchange/remove_liquidity events,
  but A-ramping and admin actions may still need polling).

---

## 3. Stateless / RFQ (36) — no discover/filter/warm

1:1 wrappers (Weth, wstETH, sUSDe, DaiUsds, MkrSky, …) quote by a fixed formula — nothing to
benchmark. RFQ (Bebop, Hashflow, Native, SwaapV2) quote via off-chain API/websocket — "steady
state" = keeping the connection/auth alive (note: Native/Hashflow currently error on
auth/market-makers in this env). Out of scope for the pool pipeline.

---

## Curve factory benchmark — DONE (`bench_curve.mjs`, block 25428624)

All numbers below (except the dex-lib row) are from **our own** infra (`bench_curve.mjs`):
own `eth_call` batching, on-chain `get_dy` for warm, own `balances(i)` re-read for poll —
**not** dex-lib's `StatePollingManager`/pricing APIs.

| adapter | pools | discover | read+TVL | survivors >$10k | warm (ours, on-chain get_dy) | steady ours: event-delta | steady ours: poll(balances) |
|---|---|---|---|---|---|---|---|
| CurveV1Factory | 410 | 0.0s | 0.6s | 45 | 0.1s (39 ok/6 fail) | 0.10s (10/45 active) | **0.01s** |
| CurveV1StableNg | 971 | 0.0s | 0.6s | 97 | 0.2s (97 ok) | 0.06s (27/97 active) | **0.04s** |

Warm (ours): on-chain StableSwap `get_dy(0,1,1·coin0)` — one call/survivor. ~142 survivors in
**~0.3s** (vs V3's ~7s via dex-lib). (6 Factory fails = paused/legacy pools that revert `get_dy`.)

### dex-lib's real cost (measured `initAll`, its own poll API)
| adapter | dex-lib initAll = discover + poll full state, **ALL pools, no filter** |
|---|---|
| CurveV1Factory | **2.6s** (410 pools) |
| CurveV1StableNg | **1.8s** (971 pools) |

dex-lib polls `get_balances`+`get_A`+`get_fees`(+extras) per pool over **all** pools every
2–5s (`StatePollingManager`, no TVL filter). So our "poll(balances)" number **understates
dex-lib's real poll** — dex-lib reads ~3–4 fields × all 1381 pools, not 1 field × survivors.
Fair comparison: **dex-lib ~4.4s for all pools** vs **ours ~1.6s (discover+filter+warm) for the
~142 survivors**. Our win is the TVL filter (poll survivors only) + reading only balances (A/fees
are near-static, refresh rarely).

### Steady-state finding — poll beats event-delta for small sets (both ours)
For ~142 survivors, re-reading balances (poll, 0.01–0.04s) is cheaper than `getLogs`+re-read-active
(0.06–0.10s): the getLogs round-trip overhead exceeds the savings from touching fewer pools.
Event-delta won big for V2 (514k pools, full re-read = seconds) but is overkill here.
**Crossover:** event-delta wins only when full-re-read cost > getLogs overhead — i.e. large sets.
So polling Curve (small) is right; V2/V3 (huge) rightly go event-driven. (Curve *factory* adapters
use `StatePollingManager`, not `processLog`; only eager CurveV1 uses event/`processLog`.)

Mechanics vs V2/V3:
- **discover:** `pool_count()` + `pool_list(i)` on each registry (like V2's allPairs). Near-instant.
- **read/TVL:** each pool is multi-coin — read `coins(i)`/`balances(i)` for i=0..7 (revert marks
  end), `decimals()` per coin. TVL = Σ coin value; coins priced via anchors + a stable/ETH/BTC/
  base-pool-LP map. **Caveat:** survivor counts are a *lower bound* — pools whose coins aren't in
  the price map (101 Factory / 375 StableNg uncomputable) are skipped, so real survivors are ≥ the
  numbers above. A production version would price remaining coins via the pools themselves/an oracle.
- **warm:** dex-lib CurveV1Factory StableSwap pricing (poll-based state).

Steady-state (same incremental shape as the lazy AMMs):
- **discover:** `pool_count` delta → new pools only.
- **TVL:** Curve balances change via `TokenExchange`/`AddLiquidity`/`RemoveLiquidity*` events →
  event-flag changed pools → re-read `balances(i)` (filter-exact, exactly the V3 opt#14 pattern).
  dex-lib itself instead **polls** every 2–5s (`StatePollingManager`); event-driving would make it
  delta-cost like V3 rather than poll-all.

## Suggested next benchmarks
1. ~~CurveV1Factory + CurveV1StableNg~~ — DONE (above).
2. **Eager cold-init sweep** — time `init` per adapter (esp. UniV4, PancakeSwapV2, Ekubo, Balancer).
3. **Curve steady-state** — event-drive (balances re-read on Curve events) vs dex-lib's poll; cost vs staleness.
