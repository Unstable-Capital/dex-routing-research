import { resolveGasEstimate } from '../bounded-dfs/fills.js';

export async function gasAwareComparison({ multiPoolResult, adapters, record, directPools, multiHopPaths, gasPrice, ethToOutputRate }) {
  const { chain, srcToken, destToken, amount: totalAmount, blockNumber } = record;

  let bestSingleOutput = 0n;
  let bestSingleGas = 0;
  let bestSingleType = 'single';

  for (const pool of directPools) {
    try {
      const quotes = await adapters.quotePool({
        chain,
        exchange: pool.exchange,
        srcToken,
        destToken,
        amounts: [totalAmount],
        blockNumber,
        poolAddresses: [pool.poolAddress]
      });
      if (quotes) {
        for (const pq of quotes) {
          if (pq.prices && pq.prices[0] > bestSingleOutput) {
            bestSingleOutput = pq.prices[0];
            bestSingleGas = resolveGasEstimate(
              typeof pq.gasCost === 'number' ? pq.gasCost : 200000,
              pool.exchange
            );
          }
        }
      }
    } catch {}
  }

  const { TOKENS } = await import('../../shared/tokenConfig.js');
  const chainTokens = TOKENS[chain] || {};
  if (multiHopPaths && multiHopPaths.length > 0) {
    for (const path of multiHopPaths) {
      if (!path.legs || path.legs.length !== 2) continue;
      const intermediary = path.intermediateToken;
      if (!intermediary || !chainTokens[intermediary]) continue;
      const mToken = chainTokens[intermediary];
      const mTokenInfo = { address: mToken.address, decimals: mToken.decimals, symbol: mToken.symbol };

      try {
        const leg1Quotes = await adapters.quotePool({
          chain, exchange: path.legs[0].exchange,
          srcToken, destToken: mTokenInfo,
          amounts: [totalAmount], blockNumber,
          poolAddresses: [path.legs[0].poolAddress]
        });
        if (!leg1Quotes) continue;
        let leg1Output = 0n;
        for (const pq of leg1Quotes) {
          if (pq.prices && pq.prices[0] > leg1Output) leg1Output = pq.prices[0];
        }
        if (leg1Output === 0n) continue;

        const leg2Quotes = await adapters.quotePool({
          chain, exchange: path.legs[1].exchange,
          srcToken: mTokenInfo, destToken,
          amounts: [leg1Output], blockNumber,
          poolAddresses: [path.legs[1].poolAddress]
        });
        if (!leg2Quotes) continue;
        let leg2Output = 0n;
        let leg2Gas = 100000;
        for (const pq of leg2Quotes) {
          if (pq.prices && pq.prices[0] > leg2Output) {
            leg2Output = pq.prices[0];
            leg2Gas = typeof pq.gasCost === 'number' ? pq.gasCost : 100000;
          }
        }
        if (leg2Output === 0n) continue;

        const hopGas = 100000 + leg2Gas + 30000;
        const hopPenalty = BigInt(hopGas) * gasPrice * ethToOutputRate / (10n ** 18n);
        const singlePenalty = BigInt(bestSingleGas) * gasPrice * ethToOutputRate / (10n ** 18n);
        const hopNet = leg2Output - hopPenalty;
        const singleNet = bestSingleOutput - singlePenalty;

        if (hopNet > singleNet && leg2Output > bestSingleOutput) {
          bestSingleOutput = leg2Output;
          bestSingleGas = hopGas;
          bestSingleType = 'single-multihop';
        }
      } catch {}
    }
  }

  if (multiPoolResult.totalOutput === 0n) {
    return {
      totalOutput: bestSingleOutput,
      gasEstimate: bestSingleGas,
      routeType: bestSingleType,
      allocations: multiPoolResult.allocations || []
    };
  }

  const multiGas = multiPoolResult.gasEstimate || 0;
  const singlePenalty = BigInt(bestSingleGas) * gasPrice * ethToOutputRate / (10n ** 18n);
  const multiPenalty = BigInt(multiGas) * gasPrice * ethToOutputRate / (10n ** 18n);

  const singleNet = bestSingleOutput - singlePenalty;
  const multiNet = multiPoolResult.totalOutput - multiPenalty;

  if (bestSingleOutput > 0n && singleNet > multiNet) {
    return {
      totalOutput: bestSingleOutput,
      gasEstimate: bestSingleGas,
      routeType: bestSingleType,
      allocations: multiPoolResult.allocations || []
    };
  }

  return {
    totalOutput: multiPoolResult.totalOutput,
    gasEstimate: multiGas,
    routeType: multiPoolResult.routeType || 'dual-decomp-multi',
    allocations: multiPoolResult.allocations || []
  };
}
