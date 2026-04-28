import { generateSampleAmounts, dexSamplesToFills, resolveGasEstimate } from './fills.js';
import { Path } from './path.js';
import { findOptimalPath } from './pathOptimizer.js';
import { discoverIntermediatePools, evaluateTwoHop } from './twoHop.js';

const FALLBACK_FRACTIONS = [
  [0, 1], [1, 1000], [5, 1000], [1, 100], [5, 100],
  [1, 10], [2, 10], [3, 10], [5, 10], [7, 10],
  [85, 100], [95, 100], [1, 1]
];

function buildFallbackAmounts(maxAmount) {
  return FALLBACK_FRACTIONS.map(([n, d]) => {
    if (n === 0) return 0n;
    const r = (maxAmount * BigInt(n)) / BigInt(d);
    return r > 0n ? r : 1n;
  });
}

export async function route({ adapters, record, directPools, multiHopPaths, gasPrice, ethToOutputRate }) {
  const { chain, srcToken, destToken, amount, blockNumber } = record;

  // Stage 1: Sample direct pools
  const sampleAmounts = generateSampleAmounts(amount, 13, 1.05);
  if (sampleAmounts.length === 0) {
    return emptyResult(amount);
  }

  const quotedPools = [];
  const failedPools = [];
  for (const pool of directPools) {
    try {
      const quotes = await adapters.quotePool({
        chain,
        exchange: pool.exchange,
        srcToken,
        destToken,
        amounts: sampleAmounts,
        blockNumber,
        poolAddresses: [pool.poolAddress]
      });
      if (!quotes) { failedPools.push(pool); continue; }
      let found = false;
      for (const pq of quotes) {
        if (!pq.prices || pq.prices.every(p => p === 0n)) continue;
        quotedPools.push({
          poolAddress: pq.poolAddress || pool.poolAddress,
          exchange: pool.exchange,
          prices: pq.prices,
          gasCost: pq.gasCost
        });
        found = true;
      }
      if (!found) failedPools.push(pool);
    } catch (err) {
      console.error(`  WARN: Failed to quote ${pool.exchange} ${pool.poolAddress}: ${err.message}`);
      failedPools.push(pool);
    }
  }

  // Stage 1b: Retry failed pools with bisection-compatible smaller sample amounts
  if (failedPools.length > 0) {
    const fallbackAmounts = buildFallbackAmounts(amount);
    for (const pool of failedPools) {
      try {
        const quotes = await adapters.quotePool({
          chain,
          exchange: pool.exchange,
          srcToken,
          destToken,
          amounts: fallbackAmounts,
          blockNumber,
          poolAddresses: [pool.poolAddress]
        });
        if (!quotes) continue;
        for (const pq of quotes) {
          if (!pq.prices || pq.prices.every(p => p === 0n)) continue;
          quotedPools.push({
            poolAddress: pq.poolAddress || pool.poolAddress,
            exchange: pool.exchange,
            prices: pq.prices,
            gasCost: pq.gasCost,
            usedFallbackAmounts: true,
            fallbackAmounts
          });
        }
      } catch {}
    }
  }

  // Stage 2: Convert to fills
  const allFillsBySource = [];
  for (const pool of quotedPools) {
    const gasEstimate = resolveGasEstimate(pool.gasCost, pool.exchange);
    const inputAmounts = pool.usedFallbackAmounts ? pool.fallbackAmounts : sampleAmounts;
    const fills = dexSamplesToFills({
      sampleInputs: inputAmounts,
      sampleOutputs: pool.prices,
      sourceId: `${pool.exchange}:${pool.poolAddress}`,
      exchange: pool.exchange,
      poolAddress: pool.poolAddress,
      gasEstimate,
      gasPrice,
      ethToOutputRate
    });
    if (fills.length > 0) allFillsBySource.push(fills);
  }

  // Stage 3: Optimize via bounded DFS
  let splitPath;
  if (allFillsBySource.length === 0) {
    splitPath = new Path(amount, gasPrice, ethToOutputRate);
  } else {
    splitPath = findOptimalPath(allFillsBySource, amount, gasPrice, ethToOutputRate, 256);
  }

  // Stage 4: Two-hop comparison
  let twoHopResult = null;
  try {
    const intermediatePools = await discoverIntermediatePools(
      adapters, chain, srcToken, destToken, amount, blockNumber
    );
    twoHopResult = await evaluateTwoHop({
      adapters, chain, srcToken, destToken, totalAmount: amount, blockNumber,
      intermediatePools, routeDataPaths: multiHopPaths, gasPrice, ethToOutputRate
    });
  } catch (err) {
    console.error(`  WARN: Two-hop evaluation failed: ${err.message}`);
  }

  // Choose winner: two-hop must have positive output AND beat split on both raw and adjusted basis
  const splitRate = splitPath.adjustedCompleteRate();
  const useTwoHop = twoHopResult
    && twoHopResult.totalOutput > 0n
    && twoHopResult.totalOutput >= splitPath.totalOutput
    && twoHopResult.adjustedRate > splitRate;

  if (useTwoHop) {
    return formatTwoHopResult(twoHopResult, amount, splitPath.dfsSteps || 0);
  }

  // Stage 5: Re-quote at exact amounts for split path
  const allocations = extractAllocations(splitPath, amount);

  let reQuotedOutput = 0n;
  let reQuoteSuccess = true;

  for (const alloc of allocations) {
    if (alloc.amountIn <= 0n) continue;
    try {
      const quotes = await adapters.quotePool({
        chain,
        exchange: alloc.exchange,
        srcToken,
        destToken,
        amounts: [alloc.amountIn],
        blockNumber,
        poolAddresses: [alloc.poolAddress]
      });
      if (quotes) {
        for (const pq of quotes) {
          if (pq.prices && pq.prices[0] > 0n) {
            alloc.amountOut = pq.prices[0];
            break;
          }
        }
      }
    } catch {
      reQuoteSuccess = false;
    }
    reQuotedOutput += alloc.amountOut;
  }

  const totalOutput = reQuoteSuccess && reQuotedOutput > 0n ? reQuotedOutput : splitPath.totalOutput;
  const gasEstimate = allocations.reduce((s, a) => s + (a.gasEstimate || 0), 0)
    + Math.max(0, allocations.length - 1) * 30000;

  return {
    totalInput: amount,
    totalOutput,
    gasEstimate,
    adjustedOutput: splitPath.adjustedOutput,
    routeType: 'split',
    method: 'bounded-dfs',
    dfsSteps: splitPath.dfsSteps || 0,
    sourceCount: allocations.length,
    allocations: allocations.map(a => ({
      pool: { address: a.poolAddress, exchange: a.exchange },
      amountIn: a.amountIn,
      amountOut: a.amountOut,
      percent: amount > 0n ? Number(a.amountIn * 10000n / amount) / 100 : 0
    }))
  };
}

function extractAllocations(path, targetInput) {
  const bySource = new Map();
  for (const fill of path.fills) {
    if (!bySource.has(fill.sourcePathId)) {
      bySource.set(fill.sourcePathId, {
        poolAddress: fill.poolAddress,
        exchange: fill.exchange,
        gasEstimate: fill.gasEstimate,
        amountIn: 0n,
        amountOut: 0n,
        fillCount: 0
      });
    }
    const entry = bySource.get(fill.sourcePathId);
    entry.fillCount++;
  }

  let totalInput = 0n;
  for (const fill of path.fills) {
    const entry = bySource.get(fill.sourcePathId);
    const remaining = targetInput - totalInput;
    if (remaining <= 0n) break;

    if (fill.input <= remaining) {
      entry.amountIn += fill.input;
      entry.amountOut += fill.output;
      totalInput += fill.input;
    } else {
      entry.amountIn += remaining;
      entry.amountOut += fill.output * remaining / fill.input;
      totalInput += remaining;
    }
  }

  return [...bySource.values()].filter(a => a.amountIn > 0n);
}

function formatTwoHopResult(twoHop, amount, dfsSteps) {
  return {
    totalInput: amount,
    totalOutput: twoHop.totalOutput,
    gasEstimate: twoHop.gasEstimate,
    adjustedOutput: twoHop.adjustedOutput,
    routeType: 'two-hop',
    method: 'bounded-dfs',
    dfsSteps,
    sourceCount: 2,
    intermediary: twoHop.intermediary,
    allocations: [
      {
        pool: { address: twoHop.leg1.poolAddress, exchange: twoHop.leg1.exchange },
        amountIn: twoHop.leg1.amountIn,
        amountOut: twoHop.leg1.amountOut,
        percent: 100
      },
      {
        pool: { address: twoHop.leg2.poolAddress, exchange: twoHop.leg2.exchange },
        amountIn: twoHop.leg2.amountIn,
        amountOut: twoHop.leg2.amountOut,
        percent: 100
      }
    ]
  };
}

function emptyResult(amount) {
  return {
    totalInput: amount,
    totalOutput: 0n,
    gasEstimate: 0,
    adjustedOutput: 0n,
    routeType: 'split',
    method: 'bounded-dfs',
    dfsSteps: 0,
    sourceCount: 0,
    allocations: []
  };
}
