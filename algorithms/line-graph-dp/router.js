import { TOKENS, INTERMEDIARIES } from '../../shared/tokenConfig.js';
import { generateSampleAmounts, resolveGasEstimate } from '../bounded-dfs/fills.js';
import { discoverIntermediatePools, incorporateRouteDataPaths } from '../bounded-dfs/twoHop.js';
import { interpolateOutputCurve } from '../streaming-bf/interpolate.js';
import { buildLineGraph } from './lineGraph.js';
import { selectK, kSplitRoute } from './splitRouter.js';
import { bellmanFordDP } from './bellmanFord.js';

async function samplePool(adapters, chain, exchange, srcToken, destToken, amounts, blockNumber, poolAddress) {
  try {
    const quotes = await adapters.quotePool({
      chain, exchange, srcToken, destToken,
      amounts, blockNumber,
      poolAddresses: poolAddress ? [poolAddress] : []
    });
    if (!quotes) return [];
    return quotes.map(pq => ({
      poolAddress: pq.poolAddress || poolAddress || `${exchange}:unknown`,
      exchange,
      gasCost: typeof pq.gasCost === 'number' ? pq.gasCost : 200000,
      samples: amounts.map((inp, i) => ({
        input: inp,
        output: (pq.prices && pq.prices[i]) ? pq.prices[i] : 0n
      }))
    }));
  } catch {
    return [];
  }
}

export async function routeRecord({ adapters, record, directPools, multiHopPaths, gasPrice, ethToOutputRate }) {
  const { chain, srcToken, destToken, amount: inputAmount, blockNumber } = record;
  const srcAddr = srcToken.address.toLowerCase();
  const destAddr = destToken.address.toLowerCase();

  const sampleAmounts = generateSampleAmounts(inputAmount, 13, 1.05);
  if (sampleAmounts.length === 0) {
    return { totalOutput: 0n, gasEstimate: 0, routeType: 'none', numSplits: 0, uniquePools: 0, allocations: [], lineGraphNodes: 0, lineGraphEdges: 0, dpRounds: 0, splitsUsed: 0, uniquePathCount: 0 };
  }

  const allEdges = [];
  const chainTokens = TOKENS[chain] || {};
  const tokenInfoMap = new Map();
  tokenInfoMap.set(srcAddr, srcToken);
  tokenInfoMap.set(destAddr, destToken);

  const directPromises = directPools.map(pool =>
    samplePool(adapters, chain, pool.exchange, srcToken, destToken, sampleAmounts, blockNumber, pool.poolAddress)
  );
  const directResults = await Promise.allSettled(directPromises);

  for (const r of directResults) {
    if (r.status !== 'fulfilled') continue;
    for (const pq of r.value) {
      const nonZero = pq.samples.filter(s => s.output > 0n).length;
      if (nonZero === 0) continue;
      const gasEst = resolveGasEstimate(pq.gasCost, pq.exchange);
      allEdges.push({
        id: `${pq.poolAddress.toLowerCase()}:${srcAddr}:${destAddr}`,
        pool: { address: pq.poolAddress, exchange: pq.exchange },
        srcToken: srcToken.address,
        destToken: destToken.address,
        srcTokenInfo: srcToken,
        destTokenInfo: destToken,
        gasEstimate: gasEst,
        samples: pq.samples
      });
    }
  }

  const intermediatePools = await discoverIntermediatePools(
    adapters, chain, srcToken, destToken, inputAmount, blockNumber
  );
  if (multiHopPaths && multiHopPaths.length > 0) {
    incorporateRouteDataPaths(intermediatePools, multiHopPaths, chain);
  }

  for (const [symbol, entry] of intermediatePools) {
    const mToken = chainTokens[symbol];
    if (!mToken) continue;
    const mTokenInfo = { address: mToken.address, decimals: mToken.decimals, symbol: mToken.symbol };
    tokenInfoMap.set(mToken.address.toLowerCase(), mTokenInfo);

    let bestLeg1Output = inputAmount;
    for (const p of entry.leg1Pools) {
      if (p.output > 0n && p.output > bestLeg1Output) bestLeg1Output = p.output;
    }
    const leg2MaxAmount = bestLeg1Output * 12n / 10n;

    const leg1SampleAmounts = sampleAmounts;
    const leg2SampleAmounts = generateSampleAmounts(leg2MaxAmount, 13, 1.05);

    const leg1Promises = entry.leg1Pools.map(pool =>
      samplePool(adapters, chain, pool.exchange, srcToken, mTokenInfo, leg1SampleAmounts, blockNumber, pool.poolAddress)
    );
    const leg2Promises = entry.leg2Pools.map(pool =>
      samplePool(adapters, chain, pool.exchange, mTokenInfo, destToken, leg2SampleAmounts, blockNumber, pool.poolAddress)
    );

    const [leg1Results, leg2Results] = await Promise.all([
      Promise.allSettled(leg1Promises),
      Promise.allSettled(leg2Promises)
    ]);

    for (const r of leg1Results) {
      if (r.status !== 'fulfilled') continue;
      for (const pq of r.value) {
        const nonZero = pq.samples.filter(s => s.output > 0n).length;
        if (nonZero === 0) continue;
        const gasEst = resolveGasEstimate(pq.gasCost, pq.exchange);
        allEdges.push({
          id: `${pq.poolAddress.toLowerCase()}:${srcAddr}:${mToken.address.toLowerCase()}`,
          pool: { address: pq.poolAddress, exchange: pq.exchange },
          srcToken: srcToken.address,
          destToken: mToken.address,
          srcTokenInfo: srcToken,
          destTokenInfo: mTokenInfo,
          gasEstimate: gasEst,
          samples: pq.samples
        });
      }
    }

    for (const r of leg2Results) {
      if (r.status !== 'fulfilled') continue;
      for (const pq of r.value) {
        const nonZero = pq.samples.filter(s => s.output > 0n).length;
        if (nonZero === 0) continue;
        const gasEst = resolveGasEstimate(pq.gasCost, pq.exchange);
        allEdges.push({
          id: `${pq.poolAddress.toLowerCase()}:${mToken.address.toLowerCase()}:${destAddr}`,
          pool: { address: pq.poolAddress, exchange: pq.exchange },
          srcToken: mToken.address,
          destToken: destToken.address,
          srcTokenInfo: mTokenInfo,
          destTokenInfo: destToken,
          gasEstimate: gasEst,
          samples: pq.samples
        });
      }
    }
  }

  const dedupMap = new Map();
  for (const edge of allEdges) {
    const key = `${edge.pool.address.toLowerCase()}:${edge.srcToken.toLowerCase()}:${edge.destToken.toLowerCase()}`;
    const existing = dedupMap.get(key);
    if (existing) {
      const oldNonZero = existing.samples.filter(s => s.output > 0n).length;
      const newNonZero = edge.samples.filter(s => s.output > 0n).length;
      if (newNonZero > oldNonZero) dedupMap.set(key, edge);
    } else {
      dedupMap.set(key, edge);
    }
  }
  const dedupedEdges = Array.from(dedupMap.values());

  if (dedupedEdges.length === 0) {
    return { totalOutput: 0n, gasEstimate: 0, routeType: 'none', numSplits: 0, uniquePools: 0, allocations: [], lineGraphNodes: 0, lineGraphEdges: 0, dpRounds: 0, splitsUsed: 0, uniquePathCount: 0 };
  }

  const lineGraph = buildLineGraph(dedupedEdges);
  console.error(`  L(G): ${lineGraph.nodeCount} nodes, ${lineGraph.edgeCount} edges`);

  const baseK = selectK(lineGraph, srcAddr, destAddr);
  const kCandidates = [...new Set([1, Math.min(baseK, 4), baseK])].filter(k => k >= 1);

  let bestSplitResult = null;
  let bestSplitOutput = 0n;
  let bestSplitK = 1;

  for (const kVal of kCandidates) {
    const result = kSplitRoute(lineGraph, srcAddr, destAddr, inputAmount, kVal);
    if (result.totalOutput > bestSplitOutput) {
      bestSplitOutput = result.totalOutput;
      bestSplitResult = result;
      bestSplitK = kVal;
    }
  }

  const splitResult = bestSplitResult;
  const K = bestSplitK;

  if (!splitResult || splitResult.totalOutput === 0n) {
    return { totalOutput: 0n, gasEstimate: 0, routeType: 'none', numSplits: 0, uniquePools: 0, allocations: [], lineGraphNodes: lineGraph.nodeCount, lineGraphEdges: lineGraph.edgeCount, dpRounds: 0, splitsUsed: 0, uniquePathCount: 0 };
  }

  const { reQuotedOutput } = await reQuoteRoute(splitResult.splits, adapters, record, lineGraph);

  const useReQuoted = reQuotedOutput > 0n &&
    reQuotedOutput <= splitResult.totalOutput * 105n / 100n &&
    reQuotedOutput >= splitResult.totalOutput * 85n / 100n;
  let finalOutput = useReQuoted ? reQuotedOutput : splitResult.totalOutput;

  const allocations = buildAllocations(splitResult.splits, inputAmount);

  const multiGas = computeRouteGas(splitResult.splits);

  let bestSingleOutput = 0n;
  let bestSingleGas = 0;
  let bestSingleType = 'single';

  const entryIds = lineGraph.getEntryNodes(srcAddr);
  const exitIdSet = new Set(lineGraph.getExitNodes(destAddr));
  for (const nid of entryIds) {
    if (!exitIdSet.has(nid)) continue;
    const node = lineGraph.nodes.get(nid);
    if (node.poolAddress.startsWith('fallback:')) {
      const out = interpolateOutputCurve(node.samples, inputAmount);
      if (out > bestSingleOutput) {
        bestSingleOutput = out;
        bestSingleGas = node.gasEstimate;
      }
      continue;
    }
    try {
      const quotes = await adapters.quotePool({
        chain, exchange: node.exchange,
        srcToken, destToken,
        amounts: [inputAmount], blockNumber,
        poolAddresses: [node.poolAddress]
      });
      if (quotes) {
        for (const pq of quotes) {
          if (pq.prices && pq.prices[0] > bestSingleOutput) {
            bestSingleOutput = pq.prices[0];
            bestSingleGas = resolveGasEstimate(
              typeof pq.gasCost === 'number' ? pq.gasCost : 200000,
              node.exchange
            );
          }
        }
      }
    } catch {}
  }

  const singleSplitResult = bellmanFordDP(lineGraph, srcAddr, destAddr, inputAmount, new Map());
  if (singleSplitResult.bestOutput > 0n && singleSplitResult.bestPath.length > 1) {
    const singlePath = singleSplitResult.bestPath;
    let singlePathGas = 0;
    for (const node of singlePath) singlePathGas += node.gasEstimate;
    singlePathGas += 30000 * (singlePath.length - 1);

    const { reQuotedOutput: singleReQuoted } = await reQuoteRoute(
      [{ splitIndex: 0, splitAmount: inputAmount, output: singleSplitResult.bestOutput, path: singlePath, hopsUsage: singleSplitResult.hopsUsage }],
      adapters, record, lineGraph
    );
    const pathOutput = (singleReQuoted > 0n &&
      singleReQuoted <= singleSplitResult.bestOutput * 102n / 100n &&
      singleReQuoted >= singleSplitResult.bestOutput * 90n / 100n)
      ? singleReQuoted : singleSplitResult.bestOutput;

    const singlePathPenalty = BigInt(singlePathGas) * gasPrice * ethToOutputRate / (10n ** 18n);
    const directPenalty = BigInt(bestSingleGas) * gasPrice * ethToOutputRate / (10n ** 18n);

    if ((pathOutput - singlePathPenalty) > (bestSingleOutput - directPenalty) && pathOutput > bestSingleOutput) {
      bestSingleOutput = pathOutput;
      bestSingleGas = singlePathGas;
      bestSingleType = 'single-multihop';
    }
  }

  const singlePenalty = BigInt(bestSingleGas) * gasPrice * ethToOutputRate / (10n ** 18n);
  const multiPenalty = BigInt(multiGas) * gasPrice * ethToOutputRate / (10n ** 18n);
  const singleNet = bestSingleOutput - singlePenalty;
  const multiNet = finalOutput - multiPenalty;

  const uniquePaths = new Set();
  for (const split of splitResult.splits) {
    const pathKey = split.path.map(n => n.id).join('|');
    uniquePaths.add(pathKey);
  }

  if (bestSingleOutput > 0n && singleNet > multiNet) {
    return {
      totalOutput: bestSingleOutput,
      gasEstimate: bestSingleGas,
      routeType: bestSingleType === 'single-multihop' ? 'line-graph-dp-single-multihop' : 'line-graph-dp-single',
      numSplits: 1,
      uniquePools: 1,
      allocations: [],
      lineGraphNodes: lineGraph.nodeCount,
      lineGraphEdges: lineGraph.edgeCount,
      dpRounds: splitResult.maxDpRounds,
      splitsUsed: 1,
      uniquePathCount: 1,
      method: 'line-graph-dp'
    };
  }

  return {
    totalOutput: finalOutput,
    gasEstimate: multiGas,
    routeType: 'line-graph-dp-split',
    numSplits: splitResult.splits.length,
    uniquePools: countUniquePools(splitResult.splits),
    allocations,
    lineGraphNodes: lineGraph.nodeCount,
    lineGraphEdges: lineGraph.edgeCount,
    dpRounds: splitResult.maxDpRounds,
    splitsUsed: K,
    uniquePathCount: uniquePaths.size,
    method: 'line-graph-dp'
  };
}

async function reQuoteRoute(splits, adapters, record, lineGraph) {
  const { chain, blockNumber } = record;

  const pathGroups = new Map();
  for (const split of splits) {
    if (split.path.length === 0) continue;
    const pathKey = split.path.map(n => n.id).join('|');
    if (!pathGroups.has(pathKey)) {
      pathGroups.set(pathKey, { path: split.path, totalInput: 0n });
    }
    pathGroups.get(pathKey).totalInput += split.splitAmount;
  }

  let totalOutput = 0n;
  const reQuotedSplits = [];

  for (const [pathKey, { path, totalInput }] of pathGroups) {
    let currentAmount = totalInput;

    for (const node of path) {
      if (node.poolAddress.startsWith('fallback:')) {
        currentAmount = interpolateOutputCurve(node.samples, currentAmount);
        if (currentAmount <= 0n) { currentAmount = 0n; break; }
        continue;
      }

      const srcTok = node.srcTokenInfo;
      const destTok = node.destTokenInfo;
      if (!srcTok || !destTok) {
        currentAmount = interpolateOutputCurve(node.samples, currentAmount);
        if (currentAmount <= 0n) { currentAmount = 0n; break; }
        continue;
      }

      try {
        const quotes = await adapters.quotePool({
          chain, exchange: node.exchange,
          srcToken: srcTok, destToken: destTok,
          amounts: [currentAmount], blockNumber,
          poolAddresses: [node.poolAddress]
        });
        if (quotes && quotes.length > 0) {
          const pq = quotes.find(q =>
            q.poolAddress && q.poolAddress.toLowerCase() === node.poolAddress.toLowerCase()
          ) || quotes[0];
          if (pq.prices && pq.prices[0] > 0n) {
            currentAmount = pq.prices[0];
            continue;
          }
        }
      } catch {}

      currentAmount = interpolateOutputCurve(node.samples, currentAmount);
      if (currentAmount <= 0n) { currentAmount = 0n; break; }
    }

    totalOutput += currentAmount;
    reQuotedSplits.push({ pathKey, input: totalInput, output: currentAmount });
  }

  return { reQuotedOutput: totalOutput, reQuotedSplits };
}

function computeRouteGas(splits) {
  const uniquePools = new Set();
  let totalGas = 0;
  let maxHops = 0;

  for (const split of splits) {
    for (const node of split.path) {
      const key = node.poolAddress.toLowerCase();
      if (!uniquePools.has(key)) {
        uniquePools.add(key);
        totalGas += node.gasEstimate;
      }
    }
    if (split.path.length > maxHops) maxHops = split.path.length;
  }

  if (uniquePools.size > 1) {
    totalGas += Math.max(0, uniquePools.size - 1) * 30000;
  }

  return totalGas;
}

function countUniquePools(splits) {
  const pools = new Set();
  for (const split of splits) {
    for (const node of split.path) {
      pools.add(node.poolAddress.toLowerCase());
    }
  }
  return pools.size;
}

function buildAllocations(splits, totalInput) {
  const poolMap = new Map();

  for (const split of splits) {
    if (split.path.length === 0) continue;
    const firstNode = split.path[0];
    const lastNode = split.path[split.path.length - 1];

    const key = firstNode.poolAddress.toLowerCase();
    if (!poolMap.has(key)) {
      poolMap.set(key, {
        pool: { address: firstNode.poolAddress, exchange: firstNode.exchange },
        amountIn: 0n,
        amountOut: 0n,
        hops: split.path.length
      });
    }
    const entry = poolMap.get(key);
    entry.amountIn += split.splitAmount;
    entry.amountOut += split.output;
  }

  return Array.from(poolMap.values()).map(a => ({
    pool: a.pool,
    amountIn: a.amountIn,
    amountOut: a.amountOut,
    percent: totalInput > 0n ? Number(a.amountIn * 10000n / totalInput) / 100 : 0,
    hops: a.hops
  }));
}
