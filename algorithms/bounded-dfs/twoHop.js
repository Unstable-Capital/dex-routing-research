import { TOKENS, INTERMEDIARIES } from '../../shared/tokenConfig.js';

const TWO_HOP_ADAPTERS = {
  mainnet: ['UniswapV3', 'CurveV1StableNg', 'BalancerV3', 'FluidDex', 'wstETH', 'LitePsm', 'SkyConverter'],
  base: ['UniswapV3', 'AerodromeSlipstream', 'PancakeswapV3']
};

const intermediatePoolCache = new Map();

export async function discoverIntermediatePools(adapters, chain, srcToken, destToken, totalAmount, blockNumber) {
  const cacheKey = `${chain}:${srcToken.address.toLowerCase()}:${destToken.address.toLowerCase()}`;
  if (intermediatePoolCache.has(cacheKey)) {
    return intermediatePoolCache.get(cacheKey);
  }

  const result = new Map();
  const intermediarySymbols = INTERMEDIARIES[chain] || [];
  const chainTokens = TOKENS[chain] || {};
  const adapterList = TWO_HOP_ADAPTERS[chain] || TWO_HOP_ADAPTERS.mainnet;

  const srcAddr = srcToken.address.toLowerCase();
  const destAddr = destToken.address.toLowerCase();

  const promises = [];

  for (const symbol of intermediarySymbols) {
    const mToken = chainTokens[symbol];
    if (!mToken) continue;
    const mAddr = mToken.address.toLowerCase();
    if (mAddr === srcAddr || mAddr === destAddr) continue;

    const mTokenInfo = { address: mToken.address, decimals: mToken.decimals, symbol: mToken.symbol };

    for (const adapter of adapterList) {
      promises.push(
        adapters.quotePool({
          chain,
          exchange: adapter,
          srcToken,
          destToken: mTokenInfo,
          amounts: [totalAmount],
          blockNumber,
          poolAddresses: []
        }).then(quotes => ({ type: 'leg1', symbol, adapter, quotes }))
          .catch(() => null)
      );

      promises.push(
        adapters.quotePool({
          chain,
          exchange: adapter,
          srcToken: mTokenInfo,
          destToken,
          amounts: [totalAmount],
          blockNumber,
          poolAddresses: []
        }).then(quotes => ({ type: 'leg2', symbol, adapter, quotes }))
          .catch(() => null)
      );
    }
  }

  const settled = await Promise.allSettled(promises);

  for (const s of settled) {
    if (s.status !== 'fulfilled' || !s.value) continue;
    const { type, symbol, adapter, quotes } = s.value;
    if (!quotes) continue;

    if (!result.has(symbol)) {
      result.set(symbol, { leg1Pools: [], leg2Pools: [] });
    }

    for (const pq of quotes) {
      if (!pq.prices || pq.prices.length === 0 || pq.prices[0] === 0n) continue;
      const poolEntry = {
        poolAddress: pq.poolAddress || 'unknown',
        exchange: adapter,
        output: pq.prices[0],
        gasCost: typeof pq.gasCost === 'number' ? pq.gasCost : 100000
      };
      if (type === 'leg1') {
        result.get(symbol).leg1Pools.push(poolEntry);
      } else {
        result.get(symbol).leg2Pools.push(poolEntry);
      }
    }
  }

  for (const [symbol, entry] of result) {
    if (entry.leg1Pools.length === 0 || entry.leg2Pools.length === 0) {
      result.delete(symbol);
    }
  }

  intermediatePoolCache.set(cacheKey, result);
  return result;
}

export function incorporateRouteDataPaths(intermediatePools, multiHopPaths, chain) {
  const chainTokens = TOKENS[chain] || {};

  for (const path of multiHopPaths) {
    if (!path.legs || path.legs.length !== 2) continue;
    const intermediary = path.intermediateToken;
    if (!intermediary) continue;

    const symbol = typeof intermediary === 'string' && chainTokens[intermediary] ? intermediary : null;
    if (!symbol) continue;

    if (!intermediatePools.has(symbol)) {
      intermediatePools.set(symbol, { leg1Pools: [], leg2Pools: [] });
    }

    const entry = intermediatePools.get(symbol);
    const leg0 = path.legs[0];
    const leg1 = path.legs[1];

    if (leg0.poolAddress && !entry.leg1Pools.some(p => p.poolAddress.toLowerCase() === leg0.poolAddress.toLowerCase())) {
      entry.leg1Pools.push({
        poolAddress: leg0.poolAddress,
        exchange: leg0.exchange,
        output: 0n,
        gasCost: 100000
      });
    }
    if (leg1.poolAddress && !entry.leg2Pools.some(p => p.poolAddress.toLowerCase() === leg1.poolAddress.toLowerCase())) {
      entry.leg2Pools.push({
        poolAddress: leg1.poolAddress,
        exchange: leg1.exchange,
        output: 0n,
        gasCost: 100000
      });
    }
  }
}

export async function evaluateTwoHop({ adapters, chain, srcToken, destToken, totalAmount, blockNumber, intermediatePools, routeDataPaths, gasPrice, ethToOutputRate }) {
  if (routeDataPaths && routeDataPaths.length > 0) {
    incorporateRouteDataPaths(intermediatePools, routeDataPaths, chain);
  }

  let bestCandidate = null;
  const chainTokens = TOKENS[chain] || {};

  for (const [symbol, entry] of intermediatePools) {
    if (entry.leg1Pools.length === 0 || entry.leg2Pools.length === 0) continue;

    let bestLeg1 = null;
    let bestLeg1Output = 0n;
    for (const pool of entry.leg1Pools) {
      if (pool.output > bestLeg1Output) {
        bestLeg1 = pool;
        bestLeg1Output = pool.output;
      }
    }
    if (!bestLeg1 || bestLeg1Output === 0n) continue;

    const mToken = chainTokens[symbol];
    if (!mToken) continue;
    const mTokenInfo = { address: mToken.address, decimals: mToken.decimals, symbol: mToken.symbol };

    let bestLeg2 = null;
    let bestLeg2Output = 0n;

    const leg2Promises = entry.leg2Pools.map(pool =>
      adapters.quotePool({
        chain,
        exchange: pool.exchange,
        srcToken: mTokenInfo,
        destToken,
        amounts: [bestLeg1Output],
        blockNumber,
        poolAddresses: [pool.poolAddress]
      }).then(quotes => ({ pool, quotes }))
        .catch(() => ({ pool, quotes: null }))
    );

    const leg2Results = await Promise.allSettled(leg2Promises);
    for (const r of leg2Results) {
      if (r.status !== 'fulfilled') continue;
      const { pool, quotes } = r.value;
      if (!quotes) continue;
      for (const pq of quotes) {
        if (!pq.prices || pq.prices.length === 0) continue;
        const out = pq.prices[0];
        if (out > bestLeg2Output) {
          bestLeg2Output = out;
          bestLeg2 = {
            poolAddress: pq.poolAddress || pool.poolAddress,
            exchange: pool.exchange,
            gasCost: typeof pq.gasCost === 'number' ? pq.gasCost : 100000
          };
        }
      }
    }

    if (!bestLeg2 || bestLeg2Output === 0n) continue;

    const twoHopGas = (bestLeg1.gasCost || 100000) + (bestLeg2.gasCost || 100000) + 30000;
    const gasPenalty = BigInt(twoHopGas) * gasPrice * ethToOutputRate / (10n ** 18n);
    const adjustedOutput = bestLeg2Output - gasPenalty;
    const adjustedRate = Number(adjustedOutput) / Number(totalAmount);

    if (!bestCandidate || adjustedRate > bestCandidate.adjustedRate) {
      bestCandidate = {
        intermediary: symbol,
        leg1: {
          poolAddress: bestLeg1.poolAddress,
          exchange: bestLeg1.exchange,
          amountIn: totalAmount,
          amountOut: bestLeg1Output,
          gasCost: bestLeg1.gasCost
        },
        leg2: {
          poolAddress: bestLeg2.poolAddress,
          exchange: bestLeg2.exchange,
          amountIn: bestLeg1Output,
          amountOut: bestLeg2Output,
          gasCost: bestLeg2.gasCost
        },
        totalOutput: bestLeg2Output,
        adjustedOutput,
        adjustedRate,
        gasEstimate: twoHopGas
      };
    }
  }

  return bestCandidate;
}
