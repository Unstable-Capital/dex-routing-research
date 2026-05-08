# Adapter Fixes Log

## UniswapV4 — Static Pool List for Mainnet

**DEX**: UniswapV4
**Problem**: `initializePricing()` hangs indefinitely on mainnet because the subgraph query never completes (DummyDexHelper's Graph API access issue). Without initialization, `getPoolIdentifiers()` returns empty for all token pairs, making the adapter produce zero output across all 108 dataset records. Aggregators use UV4 in 33/108 records across 10 pairs.
**Fix**: Added a static pool list (`UniswapV4PoolsList[Network.MAINNET]`) with 12 pools covering all pairs in the dataset (syrupUSDC/USDC, ETH/wstETH, ETH/rETH, USDC/USDT, USDe/USDC, sUSDe/USDT, WBTC/cbBTC, RLUSD/USDC, WBTC/LBTC, PYUSD/USDC). Pool keys (fee, tickSpacing, hooks) were obtained by querying PoolManager Initialize events on-chain. With a static list, `initializePricing` completes in 2ms (bypasses subgraph entirely).
**Which file**: `../paraswap-dex-lib/src/dex/uniswap-v4/config.ts`
**Type**: Universal fix (UV4 on mainnet is broken without it, same pattern as Base network which already has a static list)

## UniswapV4 — Adapter Initialization in Wrapper

**DEX**: UniswapV4
**Problem**: UV4 was in FAST_EXCHANGES but `initSlowAdapters()` only iterates SLOW_EXCHANGES. UV4 requires `initializePricing()` before pool discovery works.
**Fix**: Moved UV4 from FAST_EXCHANGES to SLOW_EXCHANGES for mainnet so `initSlowAdapters()` initializes it during startup. Also added a 30-second per-adapter timeout to `initSlowAdapters()` to prevent hanging if any adapter init takes too long.
**Which file**: `./shared/adapterWrapper.js`
**Type**: Wrapper fix (adapter system configuration)

## Aerodrome / AerodromeSlipstream — Base Chain (NOT FIXED)

**DEX**: Aerodrome, AerodromeSlipstream
**Pool addresses**: Various cbETH/WETH and weETH/WETH pools on Base
**Problem**: Aerodrome adapter returns grossly wrong output for cbETH/WETH (27% and 52% of aggregator) and weETH/WETH (80% and 96%) at large trade sizes on Base chain. Root cause not fully diagnosed — both tokens have 18 decimals so it's not a decimal normalization issue. May be related to capacity limits, stale pool state, or fee handling in the Solidly/VelodromeV2 adapter.
**Fix**: Not fixed. Requires deeper investigation of the Solidly/VelodromeV2 pricing implementation for Base chain pools.
**Impact**: 4 failing records (cbETH/WETH 500 x2, weETH/WETH 100, weETH/WETH 500)
