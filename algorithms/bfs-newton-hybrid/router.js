import { interpolateOutputCurve } from './interpolate.js';
import { computeAllRoutes } from './routeEnumeration.js';
import { preQuoteAllRoutes, bfsSplitOptimization, bfsSplitOptimizationMultiCandidate } from './bfs.js';
import { estimateRouteGas, computeGasCostInOutput } from './gasModel.js';
import { fitMonotoneCubicSpline, evaluateSpline, evaluateSplineDerivative, evaluateSplineSecondDerivative } from './spline.js';
import { getSpotPriceForPath, getDerivativeSpotPriceForPath, evaluatePathOutput } from './paths.js';
import { dampedNewtonIterate } from './newton.js';
import { bisectionFallback } from './bisection.js';
import { INTERMEDIARIES, TOKENS } from '../../shared/tokenConfig.js';

const DISCOVERY_FRACTIONS = [[0, 1], [1, 1000], [5, 1000], [1, 100], [5, 100],
  [1, 10], [2, 10], [3, 10], [5, 10], [7, 10], [85, 100], [95, 100], [1, 1]];

const FALLBACK_EXCHANGES_MAINNET = [
  'UniswapV3', 'UniswapV4', 'CurveV1StableNg', 'BalancerV3', 'MaverickV2', 'SolidlyV3',
  'FluidDex', 'wstETH', 'LitePsm', 'Spark', 'sUSDe', 'PancakeswapV3'
];
const FALLBACK_EXCHANGES_BASE = [
  'AerodromeSlipstream', 'AerodromeSlipstreamNewFactory', 'Aerodrome', 'PancakeswapV3', 'UniswapV3',
  'MaverickV2', 'SolidlyV3', 'CurveV1StableNg', 'BalancerV3', 'FluidDex', 'wstETH'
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

  // ── Phase 1: Build catalog with spline attachment ──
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
        const spline = fitMonotoneCubicSpline(samples, srcToken.decimals, destToken.decimals);
        catalog.push({
          id: `${poolInfo.exchange}:${addr}`,
          exchange: poolInfo.exchange,
          poolAddress: pq.poolAddress || poolInfo.poolAddress,
          srcToken: srcToken.address.toLowerCase(),
          destToken: destToken.address.toLowerCase(),
          srcTokenInfo: srcToken,
          destTokenInfo: destToken,
          gasEstimate: pq.gasCost || 200000,
          samples,
          spline,
          limitAmount: spline ? spline.segments[spline.segments.length - 1].xEnd : 0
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
            const samples = sampleAmounts.map((amt, idx) => ({ input: amt, output: compositeOutputs[idx] || 0n }));
            const spline = fitMonotoneCubicSpline(samples, srcToken.decimals, destToken.decimals);
            catalog.push({
              id: vKey,
              exchange: `${l1.exchange}+${l2.exchange}`,
              poolAddress: `virtual:${l1.poolAddress}>${l2.poolAddress}`,
              srcToken: srcToken.address.toLowerCase(),
              destToken: destToken.address.toLowerCase(),
              srcTokenInfo: srcToken,
              destTokenInfo: destToken,
              gasEstimate: totalGas,
              samples,
              isVirtual: true,
              legs: [
                { exchange: l1.exchange, poolAddress: l1.poolAddress, srcToken, destToken: intTokenInfo },
                { exchange: l2.exchange, poolAddress: l2.poolAddress, srcToken: intTokenInfo, destToken }
              ],
              spline,
              limitAmount: spline ? spline.segments[spline.segments.length - 1].xEnd : 0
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
      const samples = sampleAmounts.map((amt, idx) => ({ input: amt, output: compositeOutputs[idx] || 0n }));
      const spline = fitMonotoneCubicSpline(samples, srcToken.decimals, destToken.decimals);
      catalog.push({
        id: vKey,
        exchange: `${leg1.exchange}+${leg2.exchange}`,
        poolAddress: `virtual:${leg1.poolAddress}>${leg2.poolAddress}`,
        srcToken: srcToken.address.toLowerCase(),
        destToken: destToken.address.toLowerCase(),
        srcTokenInfo: srcToken,
        destTokenInfo: destToken,
        gasEstimate: totalGas,
        samples,
        isVirtual: true,
        legs: path.legs,
        spline,
        limitAmount: spline ? spline.segments[spline.segments.length - 1].xEnd : 0
      });
    } catch {}
  }

  if (catalog.length === 0) return emptyResult();
  console.error(`  Catalog: ${catalog.length} sampled pools`);

  const totalAmountScaled = Number(inputAmount) / (10 ** srcToken.decimals);
  const gasScaleFloat = Number(gasPrice) * Number(ethToOutputRate) / 1e36;

  // ── Phase 2: Route enumeration via DFS ──
  const routes = computeAllRoutes(catalog, srcToken.address, destToken.address, inputAmount, 3, 50);
  console.error(`  Routes: ${routes.length} enumerated`);

  if (routes.length === 0) {
    return fallbackBestSinglePool(catalog, inputAmount, srcToken, destToken, gasPrice, ethToOutputRate, adapters, record);
  }

  // ── Phase 3: Percentage-bucketed pre-quoting + BFS ──
  const { percentToQuotes, quotesGenerated } = preQuoteAllRoutes(routes, inputAmount, PERCENTAGES, gasPrice, ethToOutputRate);
  console.error(`  Pre-quotes: ${quotesGenerated} generated`);

  // Run multi-candidate BFS in both modes
  const strictMulti = bfsSplitOptimizationMultiCandidate({
    percentToQuotes, percentages: PERCENTAGES, maxSplits: 7, topK: 5,
    queueCap: 2000, deduplicationMode: 'strict'
  });
  const softMulti = bfsSplitOptimizationMultiCandidate({
    percentToQuotes, percentages: PERCENTAGES, maxSplits: 7, topK: 5,
    queueCap: 2000, deduplicationMode: 'soft'
  });

  // Deduplicate candidates across modes by sorted route IDs
  const seenRouteKeys = new Set();
  const allBfsCandidates = [];
  const totalBfsNodes = strictMulti.bfsNodesExplored + softMulti.bfsNodesExplored;

  for (const candidate of [...strictMulti.candidates, ...softMulti.candidates]) {
    const routeKey = candidate.routes.map(r => r.route.id).sort().join('|');
    if (seenRouteKeys.has(routeKey)) continue;
    seenRouteKeys.add(routeKey);
    allBfsCandidates.push(candidate);
  }

  allBfsCandidates.sort((a, b) =>
    a.totalGasAdjustedOutput > b.totalGasAdjustedOutput ? -1 :
    a.totalGasAdjustedOutput < b.totalGasAdjustedOutput ? 1 : 0
  );

  console.error(`  BFS candidates: ${allBfsCandidates.length} unique (strict=${strictMulti.candidates.length}, soft=${softMulti.candidates.length})`);

  if (allBfsCandidates.length === 0) {
    return fallbackBestSinglePool(catalog, inputAmount, srcToken, destToken, gasPrice, ethToOutputRate, adapters, record);
  }

  const overallBestBfs = allBfsCandidates[0];
  const bfsGasAdjFloat = Number(overallBestBfs.totalGasAdjustedOutput) / (10 ** destToken.decimals);

  // ── Phase 4: Damped Newton refinement ──
  let bestRefinedSolution = null;
  let bestRefinedGasAdj = -Infinity;
  let newtonConvergedCount = 0;
  let newtonBestSeenCount = 0;
  let bisectionFallbackCount = 0;
  let bfsFallbackCount = 0;
  let totalMultiPoolCandidates = 0;

  for (const candidate of allBfsCandidates) {
    if (candidate.routes.length === 1) {
      // Single-pool: no Newton needed
      const gasAdj = Number(candidate.totalGasAdjustedOutput) / (10 ** destToken.decimals);
      if (gasAdj > bestRefinedGasAdj) {
        bestRefinedGasAdj = gasAdj;
        bestRefinedSolution = {
          candidate,
          amounts: null,
          method: 'bfs-single',
          divergence: 0,
          iterations: 0,
          useBfsAllocation: true
        };
      }
      continue;
    }

    totalMultiPoolCandidates++;

    // Check if all routes have spline-fitted pools
    const allHaveSplines = candidate.routes.every(r => {
      const pool = r.route.hops[0].pool;
      return pool.spline != null;
    });

    if (!allHaveSplines) {
      const gasAdj = Number(candidate.totalGasAdjustedOutput) / (10 ** destToken.decimals);
      if (gasAdj > bestRefinedGasAdj) {
        bestRefinedGasAdj = gasAdj;
        bestRefinedSolution = {
          candidate,
          amounts: null,
          method: 'bfs-no-spline',
          divergence: Infinity,
          iterations: 0,
          useBfsAllocation: true
        };
      }
      bfsFallbackCount++;
      continue;
    }

    // Build Newton path objects from catalog entries
    const newtonPaths = candidate.routes.map(r => {
      const catalogEntry = r.route.hops[0].pool;
      const epsilon = totalAmountScaled * 0.001 || 1e-12;
      const deriv = evaluateSplineDerivative(catalogEntry.spline, epsilon);
      const secondDeriv = evaluateSplineSecondDerivative(catalogEntry.spline, epsilon);
      const dSP = deriv > 1e-18 ? -secondDeriv / (deriv * deriv) : 1e-18;
      return {
        id: catalogEntry.id,
        poolChain: [catalogEntry],
        gasCostGas: catalogEntry.gasEstimate,
        normalizedLiquidity: dSP > 1e-18 ? 1.0 / dSP : 1e18,
        limitAmount: catalogEntry.limitAmount || totalAmountScaled,
        isMultiHop: catalogEntry.isVirtual || false,
        legs: catalogEntry.legs || null
      };
    });

    const initialAmounts = candidate.routes.map(r => totalAmountScaled * r.percent / 100);

    // Run damped Newton
    const { amounts, converged, iterations, finalDivergence } = dampedNewtonIterate({
      paths: newtonPaths, initialAmounts, totalAmount: totalAmountScaled
    });

    let refinedAmounts = amounts;
    let method;
    let divergence = finalDivergence;

    if (converged) {
      method = 'newton-converged';
      newtonConvergedCount++;
    } else if (finalDivergence <= 0.001) {
      method = 'newton-best-seen';
      newtonBestSeenCount++;
    } else {
      const bisectionAmounts = bisectionFallback(newtonPaths, totalAmountScaled);
      const newtonOutput = evalTotalOutput(newtonPaths, amounts);
      const bisectionOutput = evalTotalOutput(newtonPaths, bisectionAmounts);
      if (bisectionOutput >= newtonOutput) {
        refinedAmounts = bisectionAmounts;
        method = 'bisection-fallback';
        divergence = computePriceDivergence(newtonPaths, bisectionAmounts);
      } else {
        method = 'newton-best-seen';
        divergence = finalDivergence;
      }
      bisectionFallbackCount++;
    }

    // Evaluate refined solution
    let totalSplineOutput = 0;
    let totalGasCostFloat = 0;
    let activeCount = 0;
    for (let i = 0; i < newtonPaths.length; i++) {
      if (refinedAmounts[i] > 0) {
        totalSplineOutput += evaluatePathOutput(newtonPaths[i], refinedAmounts[i]);
        totalGasCostFloat += newtonPaths[i].gasCostGas * gasScaleFloat;
        activeCount++;
      }
    }
    if (activeCount > 1) {
      totalGasCostFloat += 30000 * gasScaleFloat * (activeCount - 1);
    }
    const refinedGasAdj = totalSplineOutput - totalGasCostFloat;

    // Safety net: if refinement degraded BFS output, use BFS allocation
    let useBfsAllocation = false;
    if (refinedGasAdj < bfsGasAdjFloat * 0.999) {
      useBfsAllocation = true;
      bfsFallbackCount++;
    }

    const effectiveGasAdj = useBfsAllocation
      ? Number(candidate.totalGasAdjustedOutput) / (10 ** destToken.decimals)
      : refinedGasAdj;

    if (effectiveGasAdj > bestRefinedGasAdj) {
      bestRefinedGasAdj = effectiveGasAdj;
      bestRefinedSolution = {
        candidate,
        amounts: useBfsAllocation ? null : refinedAmounts,
        method: useBfsAllocation ? 'bfs-fallback' : method,
        divergence,
        iterations,
        useBfsAllocation,
        newtonPaths
      };
    }
  }

  if (!bestRefinedSolution) {
    return fallbackBestSinglePool(catalog, inputAmount, srcToken, destToken, gasPrice, ethToOutputRate, adapters, record);
  }

  console.error(`  Refinement: method=${bestRefinedSolution.method} converged=${newtonConvergedCount}/${totalMultiPoolCandidates} bisection=${bisectionFallbackCount} bfsFallback=${bfsFallbackCount}`);

  // ── Phase 5: Re-quote + gas-aware selection ──
  const selectedCandidate = bestRefinedSolution.candidate;
  const selectedRoutes = selectedCandidate.routes;

  let splitAmounts;
  if (bestRefinedSolution.useBfsAllocation || !bestRefinedSolution.amounts) {
    const percentAllocations = selectedRoutes.map(r => r.percent);
    splitAmounts = computeSplitAmounts(inputAmount, percentAllocations);
  } else {
    splitAmounts = convertToSplitAmounts(bestRefinedSolution.amounts, srcToken.decimals, inputAmount);
  }

  let totalReQuotedOutput = 0n;
  const allAllocations = [];
  let totalGas = 0;

  for (let i = 0; i < selectedRoutes.length; i++) {
    const quoteResult = selectedRoutes[i];
    const route = quoteResult.route;
    const splitAmount = splitAmounts[i];
    let currentAmount = splitAmount;

    if (splitAmount <= 0n) continue;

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

    // Validate re-quote against interpolated/spline estimate
    const interpolatedOutput = quoteResult.grossOutput;
    const pool = route.hops[0].pool;
    let splineFallback = 0n;
    if (pool.spline) {
      const scaledAmount = Number(splitAmount) / (10 ** srcToken.decimals);
      const splineOut = evaluateSpline(pool.spline, scaledAmount);
      splineFallback = splineOut > 0 ? BigInt(Math.round(splineOut * (10 ** destToken.decimals))) : 0n;
    }
    const bestEstimate = splineFallback > 0n ? splineFallback : interpolatedOutput;

    if (currentAmount === 0n) {
      currentAmount = bestEstimate;
    } else if (bestEstimate > 0n) {
      const reQuoteRatio = Number(currentAmount) / Number(bestEstimate);
      if (reQuoteRatio > 5.0 || reQuoteRatio < 0.2) {
        currentAmount = bestEstimate;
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

  if (selectedRoutes.length > 1) {
    totalGas += 30000 * (selectedRoutes.length - 1);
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
    finalRouteType = 'bfs-newton-single';
  } else {
    finalOutput = totalReQuotedOutput;
    finalAllocations = allAllocations;
    finalGas = totalGas;
    finalRouteType = selectedRoutes.length > 1 ? 'bfs-newton-split' : 'bfs-newton-single';
  }

  return {
    totalOutput: finalOutput,
    gasEstimate: finalGas,
    routeType: finalRouteType,
    method: 'bfs-newton-hybrid',
    routesConsidered: routes.length,
    quotesGenerated,
    bfsNodesExplored: totalBfsNodes,
    bfsCandidatesCount: allBfsCandidates.length,
    splitsUsed: gasAwareSwitched ? 1 : selectedCandidate.splitsUsed,
    percentageAllocations: gasAwareSwitched ? [100] : selectedRoutes.map(r => r.percent),
    deduplicationMode: selectedCandidate.deduplicationMode,
    gasAwareSwitched,
    gasAdjustedOutput: (gasAwareSwitched ? singleGasAdj : multiGasAdj).toString(),
    refinementMethod: bestRefinedSolution.method,
    newtonConvergedCount,
    newtonBestSeenCount,
    bisectionFallbackCount,
    bfsFallbackCount,
    priceDivergence: bestRefinedSolution.divergence,
    newtonIterations: bestRefinedSolution.iterations,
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

function convertToSplitAmounts(floatAmounts, srcDecimals, totalAmountBigInt) {
  const scale = 10 ** srcDecimals;
  const amounts = [];
  let remaining = totalAmountBigInt;

  for (let i = 0; i < floatAmounts.length; i++) {
    if (i === floatAmounts.length - 1) {
      amounts.push(remaining);
    } else {
      const amt = BigInt(Math.round(floatAmounts[i] * scale));
      const clamped = amt > remaining ? remaining : (amt < 0n ? 0n : amt);
      amounts.push(clamped);
      remaining -= clamped;
    }
  }
  return amounts;
}

function evalTotalOutput(paths, amounts) {
  let total = 0;
  for (let i = 0; i < paths.length; i++) {
    if (amounts[i] > 0) total += evaluatePathOutput(paths[i], amounts[i]);
  }
  return total;
}

function computePriceDivergence(paths, amounts) {
  const sps = [];
  for (let i = 0; i < paths.length; i++) {
    if (amounts[i] > 0) {
      sps.push(getSpotPriceForPath(paths[i], amounts[i]));
    }
  }
  if (sps.length < 2) return 0;
  const maxSP = Math.max(...sps);
  const minSP = Math.min(...sps);
  return minSP > 0 ? (maxSP - minSP) / minSP : Infinity;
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
    routeType: 'bfs-newton-single',
    method: 'bfs-newton-hybrid',
    routesConsidered: 0,
    quotesGenerated: 0,
    bfsNodesExplored: 0,
    bfsCandidatesCount: 0,
    splitsUsed: 1,
    percentageAllocations: [100],
    deduplicationMode: 'strict',
    gasAwareSwitched: false,
    gasAdjustedOutput: '0',
    refinementMethod: 'none',
    newtonConvergedCount: 0,
    newtonBestSeenCount: 0,
    bisectionFallbackCount: 0,
    bfsFallbackCount: 0,
    priceDivergence: 0,
    newtonIterations: 0,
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
    method: 'bfs-newton-hybrid',
    routesConsidered: 0,
    quotesGenerated: 0,
    bfsNodesExplored: 0,
    bfsCandidatesCount: 0,
    splitsUsed: 0,
    percentageAllocations: [],
    deduplicationMode: 'strict',
    gasAwareSwitched: false,
    gasAdjustedOutput: '0',
    refinementMethod: 'none',
    newtonConvergedCount: 0,
    newtonBestSeenCount: 0,
    bisectionFallbackCount: 0,
    bfsFallbackCount: 0,
    priceDivergence: 0,
    newtonIterations: 0,
    allocations: []
  };
}
