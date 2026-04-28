import { fitMonotoneCubicSpline, evaluateSpline } from './spline.js';
import { buildPaths, getSpotPriceForPath, evaluatePathOutput } from './paths.js';
import { optimizeWithGas } from './gasOptimizer.js';
import { newtonIterate } from './newton.js';

const DISCOVERY_FRACTIONS = [[0, 1], [1, 1000], [5, 1000], [1, 100], [5, 100],
  [1, 10], [2, 10], [3, 10], [5, 10], [7, 10], [85, 100], [95, 100], [1, 1]];

export async function routeRecord({ adapters, record, directPools, multiHopPaths, gasPrice, ethToOutputRate }) {
  const { chain, srcToken, destToken, amount: inputAmount, blockNumber } = record;

  if (directPools.length === 0 && multiHopPaths.length === 0) {
    return { totalOutput: 0n, gasEstimate: 0, routeType: 'none', method: 'newton-sor', allocations: [] };
  }

  const sampleAmounts = DISCOVERY_FRACTIONS.map(([n, d]) => {
    if (n === 0) return 0n;
    const r = (inputAmount * BigInt(n)) / BigInt(d);
    return r > 0n ? r : 1n;
  });

  // Phase 1: Sample all direct pools (deduplicate by address)
  const splinePools = [];
  const seenAddresses = new Set();
  for (const poolInfo of directPools) {
    try {
      const quotes = await adapters.quotePool({
        chain, exchange: poolInfo.exchange, srcToken, destToken,
        amounts: sampleAmounts, blockNumber, poolAddresses: [poolInfo.poolAddress]
      });
      if (!quotes) continue;
      for (const pq of quotes) {
        if (!pq.prices || pq.prices.every(p => p === 0n)) continue;
        const addr = (pq.poolAddress || poolInfo.poolAddress || '').toLowerCase();
        if (seenAddresses.has(addr)) continue;
        seenAddresses.add(addr);
        const samples = sampleAmounts.map((amt, idx) => ({ input: amt, output: pq.prices[idx] || 0n }));
        const spline = fitMonotoneCubicSpline(samples, srcToken.decimals, destToken.decimals);
        if (!spline) continue;
        splinePools.push({
          address: pq.poolAddress || poolInfo.poolAddress,
          exchange: poolInfo.exchange,
          srcTokenInfo: srcToken,
          destTokenInfo: destToken,
          gasEstimate: pq.gasCost || 200000,
          samples,
          spline,
          limitAmount: spline.segments[spline.segments.length - 1].xEnd
        });
      }
    } catch {}
  }

  // Phase 1b: Sample multi-hop paths (compose as virtual single pools)
  const multiHopSplinePools = [];
  for (const path of multiHopPaths) {
    try {
      const mhPool = await buildMultiHopSplinePool(path, sampleAmounts, adapters, blockNumber, chain, srcToken, destToken);
      if (mhPool) multiHopSplinePools.push(mhPool);
    } catch {}
  }

  if (splinePools.length === 0 && multiHopSplinePools.length === 0) {
    return { totalOutput: 0n, gasEstimate: 0, routeType: 'no-pools', method: 'newton-sor', allocations: [] };
  }

  // Phase 2: Build paths and optimize
  const totalAmountScaled = Number(inputAmount) / (10 ** srcToken.decimals);
  const allPaths = buildPaths({ splinePools, multiHopSplinePools, totalAmount: totalAmountScaled });

  if (allPaths.length === 0) {
    return { totalOutput: 0n, gasEstimate: 0, routeType: 'no-valid-paths', method: 'newton-sor', allocations: [] };
  }

  let { bestPaths, bestAmounts, bestGasAdjustedOutput, bestRawOutput, poolsUsed } = optimizeWithGas({
    paths: allPaths, totalAmount: totalAmountScaled, gasPrice, ethToOutputRate
  });

  if (bestPaths.length === 0) {
    return { totalOutput: 0n, gasEstimate: 0, routeType: 'optimizer-failed', method: 'newton-sor', allocations: [] };
  }

  // Compare against best direct (non-multi-hop) single pool by raw output
  let bestSingleOutput = 0;
  let bestSinglePath = null;
  for (const path of allPaths) {
    if (path.isMultiHop) continue;
    if (path.limitAmount < totalAmountScaled * 0.99) continue;
    const out = evaluateSpline(path.poolChain[0].spline, totalAmountScaled);
    if (out > bestSingleOutput) {
      bestSingleOutput = out;
      bestSinglePath = path;
    }
  }
  if (bestSinglePath && bestSingleOutput > bestRawOutput * 1.005) {
    bestPaths = [bestSinglePath];
    bestAmounts = [totalAmountScaled];
    bestRawOutput = bestSingleOutput;
    poolsUsed = 1;
  }

  // Get equilibrium price info from newton
  let equilibriumPrice = 0;
  let newtonIterations = 0;
  if (bestPaths.length > 1) {
    const { equilibriumPrice: ep, iterations } = newtonIterate({
      paths: bestPaths, initialAmounts: bestAmounts, totalAmount: totalAmountScaled
    });
    equilibriumPrice = ep;
    newtonIterations = iterations;
  } else {
    equilibriumPrice = getSpotPriceForPath(bestPaths[0], bestAmounts[0]);
  }

  // Phase 3: Re-quote via adapters for BigInt-exact output
  let totalOutput = 0n;
  const allocations = [];
  let totalGas = 0;

  for (let i = 0; i < bestPaths.length; i++) {
    const path = bestPaths[i];
    const pool = path.poolChain[0];
    const amountScaled = bestAmounts[i];
    const amountBigInt = BigInt(Math.round(amountScaled * (10 ** srcToken.decimals)));

    if (amountBigInt <= 0n) continue;

    let outputBigInt = 0n;
    try {
      if (path.isMultiHop && path.legs) {
        // Multi-hop: chain through legs
        let currentAmount = amountBigInt;
        for (const leg of path.legs) {
          const quotes = await adapters.quotePool({
            chain, exchange: leg.exchange,
            srcToken: leg.srcToken, destToken: leg.destToken,
            amounts: [currentAmount], blockNumber,
            poolAddresses: [leg.poolAddress]
          });
          if (quotes && quotes[0] && quotes[0].prices && quotes[0].prices[0] > 0n) {
            currentAmount = quotes[0].prices[0];
          } else {
            currentAmount = 0n;
            break;
          }
        }
        outputBigInt = currentAmount;
      } else {
        // Direct pool: single quote
        const quotes = await adapters.quotePool({
          chain, exchange: pool.exchange, srcToken, destToken,
          amounts: [amountBigInt], blockNumber,
          poolAddresses: [pool.address]
        });
        if (quotes && quotes[0] && quotes[0].prices && quotes[0].prices[0] > 0n) {
          outputBigInt = quotes[0].prices[0];
        }
      }
    } catch {}

    // Validate re-quote against spline estimate - catch wildly wrong adapter returns
    const splineOutput = evaluateSpline(pool.spline, amountScaled);
    const splineBigInt = splineOutput > 0 ? BigInt(Math.round(splineOutput * (10 ** destToken.decimals))) : 0n;
    if (outputBigInt === 0n) {
      outputBigInt = splineBigInt;
    } else if (splineBigInt > 0n) {
      const reQuoteRatio = Number(outputBigInt) / Number(splineBigInt);
      // Only cap extremely divergent re-quotes (> 5x or < 20%)
      if (reQuoteRatio > 5.0 || reQuoteRatio < 0.2) {
        outputBigInt = splineBigInt;
      }
    }

    totalOutput += outputBigInt;
    totalGas += pool.gasEstimate;
    allocations.push({
      pool: pool.address,
      exchange: pool.exchange,
      percent: (amountScaled / totalAmountScaled) * 100,
      amountIn: amountBigInt.toString(),
      amountOut: outputBigInt.toString(),
      hops: path.isMultiHop ? (path.legs?.length || 2) : 1
    });
  }

  return {
    totalOutput,
    gasEstimate: totalGas,
    routeType: bestPaths.length > 1 ? 'newton-sor-split' : 'newton-sor-single',
    method: 'newton-sor',
    equilibriumPrice,
    newtonIterations,
    poolsUsed,
    gasAdjustedOutput: bestGasAdjustedOutput,
    allocations
  };
}

async function buildMultiHopSplinePool(path, sampleAmounts, adapters, blockNumber, chain, srcToken, destToken) {
  const leg1 = path.legs[0];
  const leg2 = path.legs[1];

  const leg1Quotes = await adapters.quotePool({
    chain, exchange: leg1.exchange,
    srcToken: leg1.srcToken, destToken: leg1.destToken,
    amounts: sampleAmounts, blockNumber,
    poolAddresses: [leg1.poolAddress]
  });
  if (!leg1Quotes || leg1Quotes.length === 0) return null;
  const leg1Prices = leg1Quotes[0].prices;
  if (!leg1Prices || leg1Prices.every(p => p === 0n)) return null;

  const leg2Quotes = await adapters.quotePool({
    chain, exchange: leg2.exchange,
    srcToken: leg2.srcToken, destToken: leg2.destToken,
    amounts: leg1Prices, blockNumber,
    poolAddresses: [leg2.poolAddress]
  });
  if (!leg2Quotes || leg2Quotes.length === 0) return null;
  const compositeOutputs = leg2Quotes[0].prices;
  if (!compositeOutputs || compositeOutputs.every(p => p === 0n)) return null;

  // Sanity check: composite output should not wildly exceed input in value terms (using scaled values)
  const maxInput = sampleAmounts[sampleAmounts.length - 1];
  const maxOutput = compositeOutputs[compositeOutputs.length - 1];
  if (maxInput > 0n && maxOutput > 0n) {
    const scaledInput = Number(maxInput) / (10 ** srcToken.decimals);
    const scaledOutput = Number(maxOutput) / (10 ** destToken.decimals);
    const ratio = scaledOutput / scaledInput;
    if (ratio > 1e6 || ratio < 1e-6) {
      console.error(`  WARN: Virtual pool ${leg1.exchange}→${leg2.exchange} has suspicious ratio ${ratio.toExponential(2)}, skipping`);
      return null;
    }
  }

  const totalGas = (leg1Quotes[0].gasCost || 150000) + (leg2Quotes[0].gasCost || 150000) + 30000;
  const samples = sampleAmounts.map((amt, idx) => ({ input: amt, output: compositeOutputs[idx] || 0n }));
  const spline = fitMonotoneCubicSpline(samples, srcToken.decimals, destToken.decimals);
  if (!spline) return null;

  return {
    address: `virtual:${leg1.poolAddress}→${leg2.poolAddress}`,
    exchange: `${leg1.exchange}→${leg2.exchange}`,
    srcTokenInfo: srcToken,
    destTokenInfo: destToken,
    gasEstimate: totalGas,
    samples,
    spline,
    limitAmount: spline.segments[spline.segments.length - 1].xEnd,
    legs: path.legs,
    isVirtual: true
  };
}
