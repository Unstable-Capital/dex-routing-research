import { ethers } from 'ethers';
import { TOKENS } from '../../shared/tokenConfig.js';

const ethToOutputRateCache = new Map();
const baseFeeCache = new Map();

const STABLECOIN_SYMBOLS = new Set(['USDC', 'USDT', 'DAI', 'USDS', 'PYUSD', 'RLUSD', 'USDe', 'sUSDe', 'USDtb', 'savUSD', 'syrupUSDC']);
const ETH_LIKE_SYMBOLS = new Set(['WETH', 'wstETH', 'stETH', 'rETH', 'cbETH', 'weETH']);
const BTC_LIKE_SYMBOLS = new Set(['WBTC', 'LBTC', 'cbBTC', 'SolvBTC']);

export async function computeEthToOutputRate(adapters, chain, destToken, blockNumber) {
  const cacheKey = `${chain}:${destToken.address.toLowerCase()}`;
  if (ethToOutputRateCache.has(cacheKey)) {
    return ethToOutputRateCache.get(cacheKey);
  }

  const chainTokens = TOKENS[chain] || {};
  const wethToken = chainTokens.WETH;
  if (!wethToken) {
    const fallback = 10n ** 18n;
    ethToOutputRateCache.set(cacheKey, fallback);
    return fallback;
  }

  if (destToken.address.toLowerCase() === wethToken.address.toLowerCase()) {
    const rate = 10n ** 18n;
    ethToOutputRateCache.set(cacheKey, rate);
    return rate;
  }

  const sampleAmount = 10n ** 15n;
  const wethInfo = { address: wethToken.address, decimals: wethToken.decimals, symbol: 'WETH' };
  const adaptersToTry = ['UniswapV3', 'CurveV1StableNg', 'BalancerV3', 'FluidDex', 'MaverickV2'];

  for (const exchange of adaptersToTry) {
    try {
      const quotes = await adapters.quotePool({
        chain,
        exchange,
        srcToken: wethInfo,
        destToken,
        amounts: [sampleAmount],
        blockNumber,
        poolAddresses: []
      });
      if (quotes) {
        for (const pq of quotes) {
          if (pq.prices && pq.prices[0] > 0n) {
            const rate = pq.prices[0] * 1000n;
            ethToOutputRateCache.set(cacheKey, rate);
            return rate;
          }
        }
      }
    } catch {}
  }

  let fallbackRate;
  const symbol = destToken.symbol || '';
  if (STABLECOIN_SYMBOLS.has(symbol)) {
    const decimals = destToken.decimals || 18;
    fallbackRate = 2500n * (10n ** BigInt(decimals));
  } else if (ETH_LIKE_SYMBOLS.has(symbol)) {
    fallbackRate = 10n ** 18n;
  } else if (BTC_LIKE_SYMBOLS.has(symbol)) {
    const decimals = destToken.decimals || 8;
    fallbackRate = 4n * (10n ** BigInt(decimals)) / 100n;
  } else {
    fallbackRate = 10n ** 18n;
  }

  console.error(`  WARN: Using fallback ethToOutputRate for ${symbol}: ${fallbackRate}`);
  ethToOutputRateCache.set(cacheKey, fallbackRate);
  return fallbackRate;
}

let _provider = null;

export async function getBaseFeePerGas(rpcUrl, blockNumber) {
  if (baseFeeCache.has(blockNumber)) {
    return baseFeeCache.get(blockNumber);
  }

  try {
    if (!_provider) {
      _provider = new ethers.JsonRpcProvider(rpcUrl);
    }
    const block = await _provider.getBlock(blockNumber);
    if (block && block.baseFeePerGas != null) {
      const fee = BigInt(block.baseFeePerGas);
      baseFeeCache.set(blockNumber, fee);
      return fee;
    }
  } catch (err) {
    console.error(`  WARN: getBaseFeePerGas failed for block ${blockNumber}: ${err.message}`);
  }

  const fallback = 30000000000n;
  baseFeeCache.set(blockNumber, fallback);
  return fallback;
}
