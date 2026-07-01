# Pool contracts by category — V2, V3, Curve

Source (cloned under `../vendor/`):
`uniswap-v2-core`, `uniswap-v3-core`, `curve-contract` (classic), `curve-stableswap-ng` (NG).
For each: algorithm → architecture → the *few* contract members we actually touch
(discover / filter / warm / dex-lib quote).

---

## 1. Uniswap V2 (+ all forks: Sushi, Shiba, …)

**Algorithm — constant product `x·y = k`.** Reserves of the two tokens multiply to a constant.
Price = `reserveOut/reserveIn`; a trade moves along the curve, paying a 0.3% fee.
*Example:* pool holds 100 WETH + 200,000 USDC (k=2e7, price 2000). Swap 1 WETH in →
out = `1·997·200000 / (100·1000 + 1·997)` ≈ **1,974 USDC**. Pool is always **balanced** (both
sides worth the same at the current price) — that's why our TVL = 2× one side.

**Architecture:** `Factory` deploys one `Pair` per token pair; the Pair holds the two ERC20s and
the reserves. Flat — one pool = one contract.

**Key members** (`UniswapV2Factory.sol`, `UniswapV2Pair.sol`):

| we use | member | for |
|---|---|---|
| discover | `allPairsLength()` + `allPairs(i)` (array) | enumerate every pair |
| discover | `token0()` / `token1()` (storage slots 6/7) | pair's two tokens |
| filter | `getReserves()` → `(reserve0, reserve1, ts)` — **all in storage slot 8** (uint112\|uint112\|uint32) | TVL |
| filter (steady) | `event Sync(uint112 reserve0, uint112 reserve1)` | fires on every reserve change; **payload = new reserves** |
| warm/quote | reserves + `x·y=k` (we compute locally) | quote |
| dex-lib | `UniswapV2EventPool` state = reserves; `processLog(Sync)` | quote-state upkeep |

---

## 2. Uniswap V3 (+ Pancake/Sushi V3)

**Algorithm — concentrated liquidity.** LPs place liquidity in a **price range** `[tickLower,
tickUpper]`; only liquidity whose range covers the current price is active. Within a range it
behaves like `x·y=k`; crossing a tick boundary adds/removes active liquidity. State = current
price `sqrtPriceX96`, current `tick`, active `liquidity`, and per-tick `liquidityNet`. Fee tiers
(0.05/0.3/1%).
*Example:* an LP supplies only between $1,900–$2,100. A small WETH→USDC trade near $2,000 uses
just that range's liquidity at ~spot price; a large trade walks across ticks, consuming each
range's liquidity in turn (worse price). 1-token trades in deep pools stay in one tick.

**Architecture:** `Factory` deploys one `Pool` per (token0, token1, fee). Pool holds tokens +
`slot0` + tick data. No on-chain pool list.

**Key members** (`UniswapV3Factory.sol`, `UniswapV3Pool.sol`):

| we use | member | for |
|---|---|---|
| discover | `event PoolCreated(token0, token1, fee, tickSpacing, pool)` (getPool is a mapping, **no list**) | enumerate pools |
| filter | `balanceOf(pool)` on **both** tokens (sides unequal → need both) | TVL |
| filter (steady) | pool events `Swap/Mint/Burn/Collect/Flash` | flag which pools changed → re-read balances |
| warm/quote | `slot0` (sqrtPriceX96, tick) + `liquidity` + `ticks(tick)` (liquidityNet) | tick-walking swap math |
| dex-lib | `UniswapV3EventPool` state = {sqrtPriceX96, liquidity, tickBitmap, ticks}; `processLog(Swap/Mint/Burn)` | quote-state upkeep |

---

## 3. Curve StableSwap (CurveV1Factory + CurveV1StableNg)

**Algorithm — StableSwap invariant (hybrid const-sum + const-product), amplification `A`.** For
similarly-priced assets it's nearly a straight line near balance (very low slippage), curving to
`x·y=k` as the pool skews. Multi-coin (2–8). `A` controls flatness; `stored_rates` normalize
decimals/oracle-priced coins.
*Example:* 3pool (DAI/USDC/USDT). Swapping 1M USDC→USDT returns ~1M USDT (tiny slippage) because
high `A` keeps the curve flat while balances stay near-equal; drain one coin and slippage rises
sharply.

**Architecture:** a `Factory/Registry` enumerates pools; each `StableSwap Pool` holds N coins +
balances and computes the invariant. Classic uses fixed `coins[N_COINS]`; NG uses dynamic arrays.
State is **poll-based** in dex-lib (no event subscription for factory pools).

**Key members** (`curve-contract/.../StableSwap*.vy`, `curve-stableswap-ng/.../CurveStableSwapNG.vy`,
factory `CurveStableSwapFactoryNG.vy`):

| we use | member | for |
|---|---|---|
| discover | factory `pool_count()` + `pool_list(i)` | enumerate pools |
| filter | pool `coins(i)` + `balances(i)` (probe i=0..7), coin `decimals()` | multi-coin TVL = Σ coin value |
| filter (steady) | poll `balances(i)` (or events `TokenExchange`/`AddLiquidity`/`RemoveLiquidity*`) | changed pools |
| warm/quote | `get_dy(i, j, dx)` — pool computes the StableSwap quote **on-chain** (one call) | quote |
| dex-lib | poll `get_balances`+`get_A`+`get_fees` via `StatePollingManager`; local `get_dy` math | quote-state upkeep |

---

## One-line contrast

| | enumerate | pricing state | steady signal | quote |
|---|---|---|---|---|
| **V2** | `allPairs[]` array | 2 reserves (1 slot) | `Sync` (carries reserves) | `x·y=k` local |
| **V3** | `PoolCreated` logs | price+tick+per-tick liquidity | pool events → re-read | tick-walk (dex-lib) |
| **Curve** | `pool_list()` | N balances + A + fees | poll balances | `get_dy` on-chain |
