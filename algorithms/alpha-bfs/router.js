import { interpolateOutputCurve } from './interpolate.js';
import { computeAllRoutes } from './routeEnumeration.js';
import { preQuoteAllRoutes, bfsSplitOptimization } from './bfsOptimizer.js';
import { estimateRouteGas, estimateSolutionGas, computeGasCostInOutput } from './gasModel.js';
import { INTERMEDIARIES, TOKENS } from '../../shared/tokenConfig.js';

const DISCOVERY_FRACTIONS = [[0, 1], [1, 1000], [5, 1000], [1, 100], [5, 100],
  [1, 10], [2, 10], [3, 10], [5, 10], [7, 10], [85, 100], [95, 100], [1, 1]];

const FALLBACK_EXCHANGES_MAINNET = [
  'UniswapV3', 'UniswapV4', 'CurveV1StableNg', 'BalancerV3', 'MaverickV2', 'SolidlyV3',
  'FluidDex', 'EkuboV3', 'wstETH', 'LitePsm', 'Spark', 'sUSDe', 'SkyConverter'
];
const FALLBACK_EXCHANGES_BASE = [
  'AerodromeSlipstream', 'AerodromeSlipstreamNewFactory', 'Aerodrome', 'PancakeswapV3', 'UniswapV3',
  'MaverickV2', 'SolidlyV3', 'CurveV1StableNg', 'BalancerV3', 'wstETH'
];

const PERCENTAGES = [];
for (let p = 5; p <= 100; p += 5) PERCENTAGES.push(p);

export async function routeRecord({ adapters, record, directPools, multiHopPaths, gasPrice, ethToOutputRate }) {
  const { chain, srcToken, destToken, amount: inputAmount, blockNumber } = record;

  if (directPools.length === 0 && multiHopPaths.length === 0) {
    return emptyResult();
  }

  const sampleAmounts = DISCOVERY_FRACTIONS.map(([n, d]) => {
    if (n === 0) return 0n;
    const r = (inputAmount * BigInt(n)) / BigInt(d);
    return r > 0n ? r : 1n;
  });

  // ── Phase 1: Build catalog (direct pools + intermediary virtual pools) ──
  const catalog = [];
  const seenKeys = new Set();

  // Phase 1a: Sample all direct pools
  for (const poolInfo of directPools) {
    const key = `${poolInfo.poolAddress.toLowerCase()}:${srcToken.address.toLowerCase()}:${destToken.address.toLowerCase()}`;
    if (seenKeys.has(key)) continue;
    try {
      const quotes = await adapters.quotePool({
        chain, exchange: poolInfo.exchange, srcToken, destToken,
        amounts: sampleAmounts, blockNumber, poolAddresses: [poolInfo.poolAddress]
      });
      if (!quotes) continue;
      for (const pq of quotes) {
        if (!pq.prices || pq.prices.every(p => p === 0n)) continue;
        const addr = (pq.poolAddress || poolInfo.poolAddress || '').toLowerCase();
        const pqKey = `${addr}:${srcToken.address.toLowerCase()}:${destToken.address.toLowerCase()}`;
        if (seenKeys.has(pqKey)) continue;
        seenKeys.add(pqKey);
        const samples = sampleAmounts.map((amt, idx) => ({ input: amt, output: pq.prices[idx] || 0n }));
        catalog.push({
          id: `${poolInfo.exchange}:${addr}`,
          exchange: poolInfo.exchange,
          poolAddress: pq.poolAddress || poolInfo.poolAddress,
          srcToken: srcToken.address.toLowerCase(),
          destToken: destToken.address.toLowerCase(),
          srcTokenInfo: srcToken,
          destTokenInfo: destToken,
          gasEstimate: pq.gasCost || 200000,
          samples
        });
      }
    } catch {}
  }

  // Phase 1b: Discover intermediate pools and compose virtual pools
  const baseIntermediaries = INTERMEDIARIES[chain] || [];
  const chainTokens = TOKENS[chain] || {};
  const extraIntermediaries = chain === 'base'
    ? ['wstETH', 'cbETH', 'weETH', 'cbBTC', 'LBTC'].filter(s => !baseIntermediaries.includes(s))
    : [];
  const intermediaries = [...baseIntermediaries, ...extraIntermediaries];
  const FALLBACK_EXCHANGES = chain === 'base' ? FALLBACK_EXCHANGES_BASE : FALLBACK_EXCHANGES_MAINNET;

  for (const intSymbol of intermediaries) {
    const intToken = chainTokens[intSymbol];
    if (!intToken) continue;
    const intAddr = intToken.address.toLowerCase();
    if (intAddr === srcToken.address.toLowerCase() || intAddr === destToken.address.toLowerCase()) continue;

    const intTokenInfo = { address: intToken.address, decimals: intToken.decimals, symbol: intToken.symbol };
    const leg1Pools = [];
    const leg2Pools = [];

    for (const exchange of FALLBACK_EXCHANGES) {
      const keyPrefix = `${exchange}:${srcToken.address.toLowerCase()}:${intAddr}`;
      if (seenKeys.has(keyPrefix)) continue;
      try {
        const quotes = await adapters.quotePool({
          chain, exchange, srcToken, destToken: intTokenInfo,
          amounts: sampleAmounts, blockNumber, poolAddresses: []
        });
        if (!quotes) continue;
        for (const pq of quotes) {
          if (!pq.prices || pq.prices.every(p => p === 0n)) continue;
          const addr = (pq.poolAddress || '').toLowerCase();
          const pqKey = `${addr}:${srcToken.address.toLowerCase()}:${intAddr}`;
          if (seenKeys.has(pqKey)) continue;
          seenKeys.add(pqKey);
          const samples = sampleAmounts.map((amt, idx) => ({ input: amt, output: pq.prices[idx] || 0n }));
          const poolEntry = {
            id: `${exchange}:${addr}`,
            exchange,
            poolAddress: pq.poolAddress || `fallback:${exchange}:${intSymbol}`,
            srcToken: srcToken.address.toLowerCase(),
            destToken: intAddr,
            srcTokenInfo: srcToken,
            destTokenInfo: intTokenInfo,
            gasEstimate: pq.gasCost || 200000,
            samples
          };
          catalog.push(poolEntry);
          leg1Pools.push({ ...poolEntry, prices: pq.prices });
        }
      } catch {}
    }

    for (const exchange of FALLBACK_EXCHANGES) {
      const keyPrefix = `${exchange}:${intAddr}:${destToken.address.toLowerCase()}`;
      if (seenKeys.has(keyPrefix)) continue;
      try {
        const quotes = await adapters.quotePool({
          chain, exchange, srcToken: intTokenInfo, destToken,
          amounts: sampleAmounts, blockNumber, poolAddresses: []
        });
        if (!quotes) continue;
        for (const pq of quotes) {
          if (!pq.prices || pq.prices.every(p => p === 0n)) continue;
          const addr = (pq.poolAddress || '').toLowerCase();
          const pqKey = `${addr}:${intAddr}:${destToken.address.toLowerCase()}`;
          if (seenKeys.has(pqKey)) continue;
          seenKeys.add(pqKey);
          const samples = sampleAmounts.map((amt, idx) => ({ input: amt, output: pq.prices[idx] || 0n }));
          catalog.push({
            id: `${exchange}:${addr}`,
            exchange,
            poolAddress: pq.poolAddress || `fallback:${exchange}:${intSymbol}`,
            srcToken: intAddr,
            destToken: destToken.address.toLowerCase(),
            srcTokenInfo: intTokenInfo,
            destTokenInfo: destToken,
            gasEstimate: pq.gasCost || 200000,
            samples
          });
          leg2Pools.push({ exchange, poolAddress: pq.poolAddress || `fallback:${exchange}:${intSymbol}`, gasCost: pq.gasCost || 200000 });
        }
      } catch {}
    }

    if (leg1Pools.length > 0 && leg2Pools.length > 0) {
      leg1Pools.sort((a, b) => {
        const aOut = a.prices[a.prices.length - 1] || 0n;
        const bOut = b.prices[b.prices.length - 1] || 0n;
        return bOut > aOut ? 1 : bOut < aOut ? -1 : 0;
      });
      const topLeg1 = leg1Pools.slice(0, 2);

      for (const l1 of topLeg1) {
        for (const l2 of leg2Pools) {
          const vKey = `virtual:${l1.poolAddress.toLowerCase()}:${l2.poolAddress.toLowerCase()}`;
          if (seenKeys.has(vKey)) continue;
          try {
            const leg2Quotes = await adapters.quotePool({
              chain, exchange: l2.exchange,
              srcToken: intTokenInfo, destToken,
              amounts: l1.prices, blockNumber,
              poolAddresses: [l2.poolAddress]
            });
            if (!leg2Quotes || !leg2Quotes[0]?.prices || leg2Quotes[0].prices.every(p => p === 0n)) continue;
            const compositeOutputs = leg2Quotes[0].prices;
            const maxInput = sampleAmounts[sampleAmounts.length - 1];
            const maxOutput = compositeOutputs[compositeOutputs.length - 1];
            if (maxInput > 0n && maxOutput > 0n) {
              const scaledRatio = (Number(maxOutput) / (10 ** destToken.decimals)) / (Number(maxInput) / (10 ** srcToken.decimals));
              if (scaledRatio > 1e6 || scaledRatio < 1e-6) continue;
            }
            seenKeys.add(vKey);
            const totalGas = l1.gasEstimate + l2.gasCost + 30000;
            catalog.push({
              id: vKey,
              exchange: `${l1.exchange}+${l2.exchange}`,
              poolAddress: `virtual:${l1.poolAddress}>${l2.poolAddress}`,
              srcToken: srcToken.address.toLowerCase(),
              destToken: destToken.address.toLowerCase(),
              srcTokenInfo: srcToken,
              destTokenInfo: destToken,
              gasEstimate: totalGas,
              samples: sampleAmounts.map((amt, idx) => ({ input: amt, output: compositeOutputs[idx] || 0n })),
              isVirtual: true,
              legs: [
                { exchange: l1.exchange, poolAddress: l1.poolAddress, srcToken, destToken: intTokenInfo },
                { exchange: l2.exchange, poolAddress: l2.poolAddress, srcToken: intTokenInfo, destToken }
              ]
            });
          } catch {}
        }
      }
    }
  }

  // Phase 1c: Add multi-hop path legs to catalog
  for (const path of multiHopPaths) {
    for (const leg of path.legs) {
      const legSrc = leg.srcToken?.address?.toLowerCase() || '';
      const legDest = leg.destToken?.address?.toLowerCase() || '';
      const addr = (leg.poolAddress || '').toLowerCase();
      const key = `${addr}:${legSrc}:${legDest}`;
      if (seenKeys.has(key) || !legSrc || !legDest) continue;
      try {
        const quotes = await adapters.quotePool({
          chain, exchange: leg.exchange, srcToken: leg.srcToken, destToken: leg.destToken,
          amounts: sampleAmounts, blockNumber, poolAddresses: [leg.poolAddress]
        });
        if (!quotes) continue;
        for (const pq of quotes) {
          if (!pq.prices || pq.prices.every(p => p === 0n)) continue;
          const pqAddr = (pq.poolAddress || leg.poolAddress || '').toLowerCase();
          const pqKey = `${pqAddr}:${legSrc}:${legDest}`;
          if (seenKeys.has(pqKey)) continue;
          seenKeys.add(pqKey);
          const samples = sampleAmounts.map((amt, idx) => ({ input: amt, output: pq.prices[idx] || 0n }));
          catalog.push({
            id: `${leg.exchange}:${pqAddr}`,
            exchange: leg.exchange,
            poolAddress: pq.poolAddress || leg.poolAddress,
            srcToken: legSrc,
            destToken: legDest,
            srcTokenInfo: leg.srcToken,
            destTokenInfo: leg.destToken,
            gasEstimate: pq.gasCost || 200000,
            samples
          });
        }
      } catch {}
    }
  }

  // Phase 1d: Create virtual composite pools from multi-hop paths
  for (const path of multiHopPaths) {
    if (path.legs.length !== 2) continue;
    const leg1 = path.legs[0];
    const leg2 = path.legs[1];
    const vKey = `virtual:${(leg1.poolAddress || '').toLowerCase()}:${(leg2.poolAddress || '').toLowerCase()}`;
    if (seenKeys.has(vKey)) continue;
    try {
      const leg1Quotes = await adapters.quotePool({
        chain, exchange: leg1.exchange,
        srcToken: leg1.srcToken, destToken: leg1.destToken,
        amounts: sampleAmounts, blockNumber,
        poolAddresses: [leg1.poolAddress]
      });
      if (!leg1Quotes || !leg1Quotes[0]?.prices || leg1Quotes[0].prices.every(p => p === 0n)) continue;
      const leg1Prices = leg1Quotes[0].prices;

      const leg2Quotes = await adapters.quotePool({
        chain, exchange: leg2.exchange,
        srcToken: leg2.srcToken, destToken: leg2.destToken,
        amounts: leg1Prices, blockNumber,
        poolAddresses: [leg2.poolAddress]
      });
      if (!leg2Quotes || !leg2Quotes[0]?.prices || leg2Quotes[0].prices.every(p => p === 0n)) continue;
      const compositeOutputs = leg2Quotes[0].prices;

      const maxInput = sampleAmounts[sampleAmounts.length - 1];
      const maxOutput = compositeOutputs[compositeOutputs.length - 1];
      if (maxInput > 0n && maxOutput > 0n) {
        const scaledInput = Number(maxInput) / (10 ** srcToken.decimals);
        const scaledOutput = Number(maxOutput) / (10 ** destToken.decimals);
        const ratio = scaledOutput / scaledInput;
        if (ratio > 1e6 || ratio < 1e-6) continue;
      }

      seenKeys.add(vKey);
      const totalGas = (leg1Quotes[0].gasCost || 150000) + (leg2Quotes[0].gasCost || 150000) + 30000;
      catalog.push({
        id: vKey,
        exchange: `${leg1.exchange}+${leg2.exchange}`,
        poolAddress: `virtual:${leg1.poolAddress}>${leg2.poolAddress}`,
        srcToken: srcToken.address.toLowerCase(),
        destToken: destToken.address.toLowerCase(),
        srcTokenInfo: srcToken,
        destTokenInfo: destToken,
        gasEstimate: totalGas,
        samples: sampleAmounts.map((amt, idx) => ({ input: amt, output: compositeOutputs[idx] || 0n })),
        isVirtual: true,
        legs: path.legs
      });
    } catch {}
  }

  if (catalog.length === 0) return emptyResult();
  console.error(`  Catalog: ${catalog.length} sampled pools`);

  // ── Phase 2: Route enumeration via DFS ──
  const routes = computeAllRoutes(catalog, srcToken.address, destToken.address, inputAmount, 3, 50);
  console.error(`  Routes: ${routes.length} enumerated`);

  if (routes.length === 0) {
    return fallbackBestSinglePool(catalog, inputAmount, srcToken, destToken, gasPrice, ethToOutputRate, adapters, record);
  }

  // ── Phase 3: Percentage-bucketed pre-quoting ──
  const { percentToQuotes, quotesGenerated } = preQuoteAllRoutes(routes, inputAmount, PERCENTAGES, gasPrice, ethToOutputRate);
  console.error(`  Pre-quotes: ${quotesGenerated} generated`);

  // ── Phase 4: BFS split optimization (strict + soft) ──
  const strictResult = bfsSplitOptimization({
    percentToQuotes, percentages: PERCENTAGES, maxSplits: 7, topK: 3,
    queueCap: 1000, deduplicationMode: 'strict'
  });
  const softResult = bfsSplitOptimization({
    percentToQuotes, percentages: PERCENTAGES, maxSplits: 7, topK: 3,
    queueCap: 1000, deduplicationMode: 'soft'
  });

  let bfsResult, deduplicationMode;
  if (strictResult.totalGrossOutput > softResult.totalGrossOutput) {
    bfsResult = strictResult; deduplicationMode = 'strict';
  } else if (softResult.totalGrossOutput > strictResult.totalGrossOutput) {
    bfsResult = softResult; deduplicationMode = 'soft';
  } else {
    const strictBetter = strictResult.totalGasAdjustedOutput >= softResult.totalGasAdjustedOutput;
    bfsResult = strictBetter ? strictResult : softResult;
    deduplicationMode = strictBetter ? 'strict' : 'soft';
  }

  console.error(`  BFS: strict=${strictResult.totalGasAdjustedOutput} soft=${softResult.totalGasAdjustedOutput} winner=${deduplicationMode} splits=${bfsResult.splitsUsed} nodes=${bfsResult.bfsNodesExplored}`);

  if (bfsResult.routes.length === 0) {
    return fallbackBestSinglePool(catalog, inputAmount, srcToken, destToken, gasPrice, ethToOutputRate, adapters, record);
  }

  // ── Phase 5: Re-quote and gas comparison ──
  const percentAllocations = bfsResult.routes.map(r => r.percent);
  const splitAmounts = computeSplitAmounts(inputAmount, percentAllocations);

  let totalReQuotedOutput = 0n;
  const allAllocations = [];
  let totalGas = 0;

  for (let i = 0; i < bfsResult.routes.length; i++) {
    const quoteResult = bfsResult.routes[i];
    const route = quoteResult.route;
    const splitAmount = splitAmounts[i];
    let currentAmount = splitAmount;

    if (route.hops.length === 1 && route.hops[0].pool.isVirtual && route.hops[0].pool.legs) {
      try {
        let amt = splitAmount;
        for (const leg of route.hops[0].pool.legs) {
          const quotes = await adapters.quotePool({
            chain, exchange: leg.exchange,
            srcToken: leg.srcToken, destToken: leg.destToken,
            amounts: [amt], blockNumber,
            poolAddresses: [leg.poolAddress]
          });
          if (quotes && quotes[0]?.prices?.[0] > 0n) {
            amt = quotes[0].prices[0];
          } else { amt = 0n; break; }
        }
        currentAmount = amt;
      } catch {
        currentAmount = 0n;
      }
    } else {
      for (const hop of route.hops) {
        try {
          const quotes = await adapters.quotePool({
            chain, exchange: hop.pool.exchange,
            srcToken: hop.srcTokenInfo, destToken: hop.destTokenInfo,
            amounts: [currentAmount], blockNumber,
            poolAddresses: [hop.pool.poolAddress]
          });
          if (quotes && quotes[0]?.prices?.[0] > 0n) {
            currentAmount = quotes[0].prices[0];
          } else { currentAmount = 0n; break; }
        } catch {
          currentAmount = 0n;
          break;
        }
      }
    }

    const interpolatedOutput = quoteResult.grossOutput;
    if (currentAmount === 0n) {
      currentAmount = interpolatedOutput;
    } else if (interpolatedOutput > 0n) {
      const reQuoteRatio = Number(currentAmount) / Number(interpolatedOutput);
      if (reQuoteRatio > 5.0 || reQuoteRatio < 0.2) {
        currentAmount = interpolatedOutput;
      }
    }

    totalReQuotedOutput += currentAmount;
    totalGas += quoteResult.gasEstimate;

    allAllocations.push({
      pool: { address: route.hops[0].pool.poolAddress, exchange: route.hops[0].pool.exchange },
      amountIn: splitAmount.toString(),
      amountOut: currentAmount.toString(),
      percent: quoteResult.percent,
      hops: route.hops.length
    });
  }

  if (bfsResult.routes.length > 1) {
    totalGas += 30000 * (bfsResult.routes.length - 1);
  }

  // Phase 5b: Gas-aware comparison with best single direct pool
  const directCatalogPools = catalog.filter(
    p => p.srcToken === srcToken.address.toLowerCase() && p.destToken === destToken.address.toLowerCase()
  );
  let bestSingleOutput = 0n;
  let bestSingleGas = 0;
  let bestSinglePool = null;
  let bestSingleGasAdj = -1n;

  for (const pool of directCatalogPools) {
    const output = interpolateOutputCurve(pool.samples, inputAmount);
    if (output <= 0n) continue;
    const gasCostETH = BigInt(pool.gasEstimate) * gasPrice;
    const gasCostInOutput = ethToOutputRate > 0n ? gasCostETH * ethToOutputRate / (10n ** 18n) : 0n;
    const gasAdj = output - gasCostInOutput;
    if (gasAdj > bestSingleGasAdj) {
      bestSingleGasAdj = gasAdj;
      bestSingleOutput = output;
      bestSingleGas = pool.gasEstimate;
      bestSinglePool = pool;
    }
  }

  const multiGasCostETH = BigInt(totalGas) * gasPrice;
  const multiGasCostInOutput = ethToOutputRate > 0n ? multiGasCostETH * ethToOutputRate / (10n ** 18n) : 0n;
  const multiGasAdj = totalReQuotedOutput - multiGasCostInOutput;

  let singleGasAdj = 0n;
  if (bestSinglePool) {
    const singleGasCostETH = BigInt(bestSingleGas) * gasPrice;
    const singleGasCostInOutput = ethToOutputRate > 0n ? singleGasCostETH * ethToOutputRate / (10n ** 18n) : 0n;
    singleGasAdj = bestSingleOutput - singleGasCostInOutput;
  }

  const gasAwareSwitched = bestSinglePool && singleGasAdj > multiGasAdj;

  let finalOutput, finalAllocations, finalGas, finalRouteType;

  if (gasAwareSwitched) {
    let reQuotedSingle = 0n;
    try {
      if (bestSinglePool.isVirtual && bestSinglePool.legs) {
        let currentAmt = inputAmount;
        for (const leg of bestSinglePool.legs) {
          const quotes = await adapters.quotePool({
            chain, exchange: leg.exchange,
            srcToken: leg.srcToken, destToken: leg.destToken,
            amounts: [currentAmt], blockNumber,
            poolAddresses: [leg.poolAddress]
          });
          if (quotes && quotes[0]?.prices?.[0] > 0n) {
            currentAmt = quotes[0].prices[0];
          } else { currentAmt = 0n; break; }
        }
        reQuotedSingle = currentAmt;
      } else {
        const quotes = await adapters.quotePool({
          chain, exchange: bestSinglePool.exchange, srcToken, destToken,
          amounts: [inputAmount], blockNumber,
          poolAddresses: [bestSinglePool.poolAddress]
        });
        if (quotes && quotes[0]?.prices?.[0] > 0n) {
          reQuotedSingle = quotes[0].prices[0];
        }
      }
    } catch {}
    if (reQuotedSingle === 0n) reQuotedSingle = bestSingleOutput;

    finalOutput = reQuotedSingle;
    finalAllocations = [{
      pool: { address: bestSinglePool.poolAddress, exchange: bestSinglePool.exchange },
      amountIn: inputAmount.toString(),
      amountOut: reQuotedSingle.toString(),
      percent: 100,
      hops: bestSinglePool.isVirtual ? 2 : 1
    }];
    finalGas = bestSingleGas;
    finalRouteType = 'alpha-bfs-single';
  } else {
    finalOutput = totalReQuotedOutput;
    finalAllocations = allAllocations;
    finalGas = totalGas;
    finalRouteType = 'alpha-bfs-split';
  }

  return {
    totalOutput: finalOutput,
    gasEstimate: finalGas,
    routeType: finalRouteType,
    method: 'alpha-bfs',
    routesConsidered: routes.length,
    quotesGenerated,
    bfsNodesExplored: bfsResult.bfsNodesExplored,
    splitsUsed: gasAwareSwitched ? 1 : bfsResult.splitsUsed,
    percentageAllocations: gasAwareSwitched ? [100] : percentAllocations,
    deduplicationMode,
    strictVsSoft: {
      strictOutput: strictResult.totalGasAdjustedOutput.toString(),
      softOutput: softResult.totalGasAdjustedOutput.toString(),
      winner: deduplicationMode
    },
    gasAwareSwitched,
    gasAdjustedOutput: (gasAwareSwitched ? singleGasAdj : multiGasAdj).toString(),
    allocations: finalAllocations
  };
}

function computeSplitAmounts(totalAmount, percentAllocations) {
  const amounts = [];
  let remaining = totalAmount;
  for (let i = 0; i < percentAllocations.length; i++) {
    if (i === percentAllocations.length - 1) {
      amounts.push(remaining);
    } else {
      const amt = totalAmount * BigInt(percentAllocations[i]) / 100n;
      amounts.push(amt);
      remaining -= amt;
    }
  }
  return amounts;
}

async function fallbackBestSinglePool(catalog, inputAmount, srcToken, destToken, gasPrice, ethToOutputRate, adapters, record) {
  const directPools = catalog.filter(
    p => p.srcToken === srcToken.address.toLowerCase() && p.destToken === destToken.address.toLowerCase()
  );
  let best = null;
  let bestOutput = 0n;
  for (const pool of directPools) {
    const output = interpolateOutputCurve(pool.samples, inputAmount);
    if (output > bestOutput) {
      bestOutput = output;
      best = pool;
    }
  }
  if (!best) return emptyResult();

  let reQuoted = 0n;
  try {
    if (best.isVirtual && best.legs) {
      let currentAmt = inputAmount;
      for (const leg of best.legs) {
        const quotes = await adapters.quotePool({
          chain: record.chain, exchange: leg.exchange,
          srcToken: leg.srcToken, destToken: leg.destToken,
          amounts: [currentAmt], blockNumber: record.blockNumber,
          poolAddresses: [leg.poolAddress]
        });
        if (quotes && quotes[0]?.prices?.[0] > 0n) {
          currentAmt = quotes[0].prices[0];
        } else { currentAmt = 0n; break; }
      }
      reQuoted = currentAmt;
    } else {
      const quotes = await adapters.quotePool({
        chain: record.chain, exchange: best.exchange, srcToken, destToken,
        amounts: [inputAmount], blockNumber: record.blockNumber,
        poolAddresses: [best.poolAddress]
      });
      if (quotes && quotes[0]?.prices?.[0] > 0n) {
        reQuoted = quotes[0].prices[0];
      }
    }
  } catch {}
  if (reQuoted === 0n) reQuoted = bestOutput;

  return {
    totalOutput: reQuoted,
    gasEstimate: best.gasEstimate,
    routeType: 'alpha-bfs-single',
    method: 'alpha-bfs',
    routesConsidered: 0,
    quotesGenerated: 0,
    bfsNodesExplored: 0,
    splitsUsed: 1,
    percentageAllocations: [100],
    deduplicationMode: 'strict',
    strictVsSoft: { strictOutput: '0', softOutput: '0', winner: 'strict' },
    gasAwareSwitched: false,
    gasAdjustedOutput: '0',
    allocations: [{
      pool: { address: best.poolAddress, exchange: best.exchange },
      amountIn: inputAmount.toString(),
      amountOut: reQuoted.toString(),
      percent: 100,
      hops: best.isVirtual ? 2 : 1
    }]
  };
}

function emptyResult() {
  return {
    totalOutput: 0n,
    gasEstimate: 0,
    routeType: 'none',
    method: 'alpha-bfs',
    routesConsidered: 0,
    quotesGenerated: 0,
    bfsNodesExplored: 0,
    splitsUsed: 0,
    percentageAllocations: [],
    deduplicationMode: 'strict',
    strictVsSoft: { strictOutput: '0', softOutput: '0', winner: 'strict' },
    gasAwareSwitched: false,
    gasAdjustedOutput: '0',
    allocations: []
  };
}
