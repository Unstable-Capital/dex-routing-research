import { findBestPath } from './pathFinder.js';
import { resolveGasEstimate } from '../bounded-dfs/fills.js';

export function selectK(graph, srcToken, destToken) {
  const srcKey = srcToken.toLowerCase();
  const destKey = destToken.toLowerCase();
  const edges = graph.edgesFrom(srcKey);
  const directCount = edges.filter(e => e.destToken.toLowerCase() === destKey).length;
  let reachable = directCount;
  for (const edge of edges) {
    if (edge.destToken.toLowerCase() === destKey) continue;
    const secondHop = graph.edgesFrom(edge.destToken.toLowerCase());
    if (secondHop.some(e2 => e2.destToken.toLowerCase() === destKey)) {
      reachable++;
    }
  }
  if (reachable <= 1) return 1;
  if (reachable <= 3) return Math.min(4, reachable * 2);
  return 8;
}

export function streamingSplitRoute({ graph, srcToken, destToken, totalAmount, K }) {
  const cumulativeInput = new Map();
  const splitAmount = totalAmount / BigInt(K);
  const remainder = totalAmount - splitAmount * BigInt(K);
  const splits = [];
  let totalOutput = 0n;

  for (let k = 0; k < K; k++) {
    const thisSplit = (k === K - 1) ? splitAmount + remainder : splitAmount;
    const { output, hops } = findBestPath(graph, srcToken, destToken, thisSplit, cumulativeInput);
    totalOutput += output;
    splits.push({ splitIndex: k, splitAmount: thisSplit, output, hops });

    for (const hop of hops) {
      const edgeId = hop.edge.id;
      const prev = cumulativeInput.get(edgeId) || 0n;
      cumulativeInput.set(edgeId, prev + hop.actualInput);
    }
  }

  return { totalOutput, splits, cumulativeInput };
}

export async function reQuoteAllocations({ splits, graph, adapters, record }) {
  const { chain, blockNumber } = record;

  const hasMultiHop = splits.some(s => s.hops.length > 1);
  if (hasMultiHop) return 0n;

  const poolCumInput = new Map();
  for (const split of splits) {
    for (const hop of split.hops) {
      const edgeId = hop.edge.id;
      const prev = poolCumInput.get(edgeId) || 0n;
      poolCumInput.set(edgeId, prev + hop.actualInput);
    }
  }

  let totalOutput = 0n;
  for (const [edgeId, cumAmount] of poolCumInput) {
    let edge = null;
    for (const split of splits) {
      for (const hop of split.hops) {
        if (hop.edge.id === edgeId) { edge = hop.edge; break; }
      }
      if (edge) break;
    }
    if (!edge) continue;

    if (edge.pool.address.startsWith('fallback:')) {
      const { interpolateOutputCurve } = await import('./interpolate.js');
      totalOutput += interpolateOutputCurve(edge.samples, cumAmount);
      continue;
    }

    const srcTok = graph.nodes.get(edge.srcToken.toLowerCase());
    const destTok = graph.nodes.get(edge.destToken.toLowerCase());
    if (!srcTok || !destTok) {
      const { interpolateOutputCurve } = await import('./interpolate.js');
      totalOutput += interpolateOutputCurve(edge.samples, cumAmount);
      continue;
    }

    try {
      const quotes = await adapters.quotePool({
        chain, exchange: edge.pool.exchange,
        srcToken: srcTok, destToken: destTok,
        amounts: [cumAmount], blockNumber,
        poolAddresses: [edge.pool.address]
      });
      if (quotes && quotes.length > 0) {
        const pq = quotes.find(q =>
          q.poolAddress && q.poolAddress.toLowerCase() === edge.pool.address.toLowerCase()
        ) || quotes[0];
        if (pq.prices && pq.prices[0] > 0n) {
          totalOutput += pq.prices[0];
          continue;
        }
      }
    } catch {}

    const { interpolateOutputCurve } = await import('./interpolate.js');
    totalOutput += interpolateOutputCurve(edge.samples, cumAmount);
  }

  return totalOutput;
}

export async function gasAwareComparison({ multiSplitResult, graph, adapters, record, gasPrice, ethToOutputRate }) {
  const { srcToken, destToken, amount: totalAmount, chain, blockNumber } = record;

  let bestSingleOutput = 0n;
  let bestSingleGas = 0;
  let bestSingleType = 'single';

  const srcKey = srcToken.address.toLowerCase();
  const destKey = destToken.address.toLowerCase();

  for (const edge of graph.edgesFrom(srcKey)) {
    if (edge.destToken.toLowerCase() !== destKey) continue;
    try {
      const quotes = await adapters.quotePool({
        chain,
        exchange: edge.pool.exchange,
        srcToken, destToken,
        amounts: [totalAmount],
        blockNumber,
        poolAddresses: [edge.pool.address]
      });
      if (quotes) {
        for (const pq of quotes) {
          if (pq.prices && pq.prices[0] > bestSingleOutput) {
            bestSingleOutput = pq.prices[0];
            bestSingleGas = resolveGasEstimate(
              typeof pq.gasCost === 'number' ? pq.gasCost : 200000,
              edge.pool.exchange
            );
          }
        }
      }
    } catch {}
  }

  const singlePathResult = findBestPath(graph, srcToken.address, destToken.address, totalAmount, new Map());
  if (singlePathResult.output > 0n) {
    let singlePathGas = 0;
    for (const hop of singlePathResult.hops) {
      singlePathGas += hop.edge.gasEstimate;
    }
    if (singlePathResult.hops.length > 1) {
      singlePathGas += 30000 * (singlePathResult.hops.length - 1);
    }

    const singlePathPenalty = BigInt(singlePathGas) * gasPrice * ethToOutputRate / (10n ** 18n);
    const directPenalty = BigInt(bestSingleGas) * gasPrice * ethToOutputRate / (10n ** 18n);

    const singlePathNet = singlePathResult.output - singlePathPenalty;
    const directNet = bestSingleOutput - directPenalty;

    if (singlePathNet > directNet && singlePathResult.output > bestSingleOutput) {
      bestSingleOutput = singlePathResult.output;
      bestSingleGas = singlePathGas;
      bestSingleType = 'single-multihop';
    }
  }

  const uniquePools = new Set();
  for (const split of multiSplitResult.splits) {
    for (const hop of split.hops) {
      uniquePools.add(hop.edge.pool.address.toLowerCase());
    }
  }
  const multiGas = Array.from(uniquePools).reduce((sum, addr) => {
    for (const split of multiSplitResult.splits) {
      for (const hop of split.hops) {
        if (hop.edge.pool.address.toLowerCase() === addr) {
          return sum + hop.edge.gasEstimate;
        }
      }
    }
    return sum;
  }, 0) + Math.max(0, (uniquePools.size - 1)) * 30000;

  const singlePenalty = BigInt(bestSingleGas) * gasPrice * ethToOutputRate / (10n ** 18n);
  const multiPenalty = BigInt(multiGas) * gasPrice * ethToOutputRate / (10n ** 18n);

  const singleNet = bestSingleOutput - singlePenalty;
  const multiNet = multiSplitResult.reQuotedOutput - multiPenalty;

  if (bestSingleOutput > 0n && singleNet > multiNet) {
    return {
      totalOutput: bestSingleOutput,
      gasEstimate: bestSingleGas,
      routeType: bestSingleType,
      numSplits: 1,
      uniquePools: 1,
      allocations: []
    };
  }

  return {
    totalOutput: multiSplitResult.reQuotedOutput,
    gasEstimate: multiGas,
    routeType: 'streaming-bf-split',
    numSplits: multiSplitResult.splits.length,
    uniquePools: uniquePools.size,
    allocations: multiSplitResult.allocations
  };
}
