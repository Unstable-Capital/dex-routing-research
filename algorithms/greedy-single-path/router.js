import { INTERMEDIARIES, TOKENS } from '../../shared/tokenConfig.js';
import { generateCandidatePaths } from './pathEnumerator.js';
import { evaluatePathGreedy } from './greedyEvaluator.js';
import { selectBestPath } from './gasAdjuster.js';

function resolveAddress(tokenOrAddr) {
  if (!tokenOrAddr) return null;
  if (typeof tokenOrAddr === 'string') return tokenOrAddr;
  return tokenOrAddr.address || null;
}

function buildPoolsByPairIndex(allPools) {
  const poolsByPair = new Map();

  function addPool(pool, srcTokenAddr, destTokenAddr) {
    if (!srcTokenAddr || !destTokenAddr) return;
    const key = srcTokenAddr.toLowerCase() + '→' + destTokenAddr.toLowerCase();
    if (!poolsByPair.has(key)) poolsByPair.set(key, []);
    const existing = poolsByPair.get(key);
    const addr = (pool.poolAddress || '').toLowerCase();
    if (addr && addr !== 'unknown' && addr !== 'odos-discovered' &&
        existing.some(p => p.poolAddress.toLowerCase() === addr && p.exchange === pool.exchange)) {
      return;
    }
    existing.push(pool);
  }

  for (const pool of allPools.directPools) {
    const src = resolveAddress(pool.srcTokenInfo) || resolveAddress(pool.srcToken);
    const dest = resolveAddress(pool.destTokenInfo) || resolveAddress(pool.destToken);
    addPool(pool, src, dest);
  }

  if (allPools.intermediaryPools) {
    for (const [pairKey, pools] of allPools.intermediaryPools) {
      for (const pool of pools) {
        const [srcAddr, destAddr] = pairKey.split('→');
        addPool(pool, srcAddr, destAddr);
      }
    }
  }

  for (const mhp of (allPools.multiHopPaths || [])) {
    for (const leg of mhp.legs) {
      const src = resolveAddress(leg.srcToken);
      const dest = resolveAddress(leg.destToken);
      addPool(leg, src, dest);
    }
  }

  return poolsByPair;
}

function buildSampleAmounts(targetAmount) {
  const fracs = [
    [0, 1], [1, 1000], [5, 1000], [1, 100], [5, 100],
    [1, 10], [2, 10], [3, 10], [5, 10], [7, 10], [85, 100], [95, 100], [1, 1]
  ];
  return fracs.map(([n, d]) => {
    if (n === 0) return 0n;
    const r = (targetAmount * BigInt(n)) / BigInt(d);
    return r > 0n ? r : 1n;
  });
}

async function verifyReQuote(selectedPath, adapters, record, totalAmount) {
  let currentAmount = totalAmount;
  for (const pool of selectedPath.pools) {
    try {
      const poolAddresses = (pool.poolAddress === 'odos-discovered' || pool.poolAddress === 'unknown')
        ? [] : [pool.poolAddress];
      const sampleAmounts = buildSampleAmounts(currentAmount);
      const targetIdx = sampleAmounts.length - 1;
      const result = await adapters.quotePool({
        chain: record.chain,
        exchange: pool.exchange,
        srcToken: pool.srcToken,
        destToken: pool.destToken,
        amounts: sampleAmounts,
        blockNumber: record.blockNumber,
        poolAddresses
      });
      const price = result?.[0]?.prices?.[targetIdx];
      if (!price || price <= 0n) {
        return selectedPath.output;
      }
      currentAmount = price;
    } catch {
      return selectedPath.output;
    }
  }

  const diff = Number(currentAmount - selectedPath.output) / Number(selectedPath.output);
  if (Math.abs(diff) > 0.01) {
    console.error(`  WARNING: re-quote differs by ${(diff * 100).toFixed(2)}% from evaluation`);
  }
  return currentAmount;
}

const HOP_DISCOVERY_EXCHANGES_MAINNET = [
  'UniswapV3', 'UniswapV4', 'CurveV1StableNg', 'CurveV1', 'BalancerV3',
  'FluidDex', 'wstETH', 'LitePsm', 'SkyConverter', 'sUSDe', 'Spark'
];
const HOP_DISCOVERY_EXCHANGES_BASE = [
  'AerodromeSlipstream', 'AerodromeSlipstreamNewFactory', 'Aerodrome',
  'PancakeswapV3', 'UniswapV3', 'QuickSwapV4'
];

export async function routeRecord({ adapters, record, allPools, gasPrice, ethToOutputRate }) {
  const poolsByPair = buildPoolsByPairIndex(allPools);

  const chain = record.chain;
  const intermediarySymbols = INTERMEDIARIES[chain] || [];
  const intermediaries = intermediarySymbols
    .map(sym => TOKENS[chain]?.[sym])
    .filter(Boolean);

  const candidatePaths = generateCandidatePaths(
    record.srcToken, record.destToken, intermediaries, 2
  );

  // Collect all unique hop pairs from candidate paths
  const uniqueHopPairs = new Map();
  for (const path of candidatePaths) {
    for (const hop of path.hops) {
      const key = hop.src.address.toLowerCase() + '→' + hop.dest.address.toLowerCase();
      if (!uniqueHopPairs.has(key)) {
        uniqueHopPairs.set(key, { src: hop.src, dest: hop.dest });
      }
    }
  }

  // Pre-discover pools for hop pairs that have no pools in the index
  const hopExchanges = chain === 'base' ? HOP_DISCOVERY_EXCHANGES_BASE : HOP_DISCOVERY_EXCHANGES_MAINNET;
  const discoveryPromises = [];

  for (const [pairKey, { src, dest }] of uniqueHopPairs) {
    const existing = poolsByPair.get(pairKey);
    if (existing && existing.length > 0) continue;

    for (const exchange of hopExchanges) {
      discoveryPromises.push(
        adapters.quotePool({
          chain, exchange, srcToken: src, destToken: dest,
          amounts: [record.amount > 0n ? record.amount : 1n],
          blockNumber: record.blockNumber, poolAddresses: []
        }).then(quotes => ({ quotes, exchange, pairKey, src, dest }))
         .catch(() => null)
      );
    }
  }

  if (discoveryPromises.length > 0) {
    const results = await Promise.allSettled(discoveryPromises);
    let hopDiscoveryCount = 0;
    for (const settled of results) {
      if (settled.status !== 'fulfilled' || !settled.value) continue;
      const { quotes, exchange, pairKey, src, dest } = settled.value;
      if (!quotes) continue;

      if (!poolsByPair.has(pairKey)) poolsByPair.set(pairKey, []);
      const existing = poolsByPair.get(pairKey);
      const existingAddrs = new Set(existing.map(p => (p.poolAddress || '').toLowerCase()));

      for (const pq of quotes) {
        if (!pq.prices || pq.prices.every(p => p === 0n)) continue;
        const addr = (pq.poolAddress || 'unknown').toLowerCase();
        if (existingAddrs.has(addr)) continue;
        existingAddrs.add(addr);
        existing.push({
          exchange,
          poolAddress: pq.poolAddress || `hop-discovered:${exchange}`,
          srcToken: src.address, destToken: dest.address,
          srcTokenInfo: src, destTokenInfo: dest
        });
        hopDiscoveryCount++;
      }
    }
    if (hopDiscoveryCount > 0) {
      console.error(`  Hop discovery found ${hopDiscoveryCount} additional pools`);
    }
  }

  // Filter to paths where every hop has at least one pool
  const feasiblePaths = candidatePaths.filter(path =>
    path.hops.every(hop => {
      const key = hop.src.address.toLowerCase() + '→' + hop.dest.address.toLowerCase();
      const pools = poolsByPair.get(key);
      return pools && pools.length > 0;
    })
  );

  console.error(`  Paths: ${candidatePaths.length} enumerated, ${feasiblePaths.length} feasible`);

  if (feasiblePaths.length === 0) {
    return {
      totalOutput: 0n,
      gasEstimate: 0,
      routeType: 'no-feasible-paths',
      method: 'cowswap-baseline',
      pathsEnumerated: candidatePaths.length,
      pathsFeasible: 0,
      selectedHops: 0,
      gasAdjustedOutput: 0n,
      bestRawOutput: 0n,
      rawVsGasAdjustedDelta: 0,
      allocations: []
    };
  }

  // Evaluate each feasible path greedily
  const evaluatedPaths = [];
  for (const path of feasiblePaths) {
    const result = await evaluatePathGreedy(path, poolsByPair, record.amount, adapters, record);
    if (result && result.output > 0n) {
      evaluatedPaths.push(result);
    }
  }

  if (evaluatedPaths.length === 0) {
    return {
      totalOutput: 0n,
      gasEstimate: 0,
      routeType: 'no-feasible-paths',
      method: 'cowswap-baseline',
      pathsEnumerated: candidatePaths.length,
      pathsFeasible: feasiblePaths.length,
      selectedHops: 0,
      gasAdjustedOutput: 0n,
      bestRawOutput: 0n,
      rawVsGasAdjustedDelta: 0,
      allocations: []
    };
  }

  const { bestRaw, bestGasAdjusted } = selectBestPath(evaluatedPaths, gasPrice, ethToOutputRate);

  // Re-quote the best raw path for verification
  const reQuotedOutput = await verifyReQuote(bestRaw, adapters, record, record.amount);

  const rawVsGasAdjustedDelta = bestRaw === bestGasAdjusted
    ? 0
    : Number(bestRaw.output - bestGasAdjusted.output) / Number(bestRaw.output) * 100;

  // Build allocation from the best raw path (single path, 100%)
  const firstPool = bestRaw.pools[0];
  const lastPool = bestRaw.pools[bestRaw.pools.length - 1];

  return {
    totalOutput: reQuotedOutput,
    gasEstimate: bestGasAdjusted.totalGas,
    routeType: 'greedy-single-path',
    method: 'cowswap-baseline',
    pathsEnumerated: candidatePaths.length,
    pathsFeasible: feasiblePaths.length,
    selectedHops: bestRaw.hopCount,
    gasAdjustedOutput: bestGasAdjusted.gasAdjustedOutput,
    bestRawOutput: bestRaw.output,
    rawVsGasAdjustedDelta: parseFloat(rawVsGasAdjustedDelta.toFixed(4)),
    allocations: [{
      pool: { address: firstPool.poolAddress, exchange: firstPool.exchange },
      amountIn: record.amount,
      amountOut: reQuotedOutput,
      percent: 100,
      hops: bestRaw.hopCount
    }]
  };
}
