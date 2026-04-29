import { computePoolGasCosts } from './gasModel.js';
import { exhaustiveGasOptimalSearch } from './exhaustive.js';
import { greedyPathAddition } from './diagnostic.js';
import { bisectSubset } from './bisection.js';

export async function routeRecord({ record, adapters, pools, rpcUrl, baseFeePerGas, ethToOutputRate }) {
  const { amount: inputAmount, blockNumber, chain } = record;

  if (pools.length === 0) {
    return {
      totalInput: inputAmount,
      totalOutput: 0n,
      gasEstimate: 0,
      routeType: 'no-pools',
      method: 'exhaustive-bisection',
      totalSubsetsEvaluated: 0,
      totalSubsetsPruned: 0,
      poolsAvailable: 0,
      poolsActivated: 0,
      bisectionIterations: 0,
      gasAdjustmentAmount: 0n,
      greedySubset: [],
      greedyGasAdjOutput: 0,
      exhaustiveGain: 0,
      allocations: []
    };
  }

  const gasCosts = computePoolGasCosts(pools, baseFeePerGas, ethToOutputRate);

  // Run full bisection on ALL pools as baseline (matches plain bisection prototype)
  const fullBisection = bisectSubset(pools, inputAmount);
  let baselineOutput = fullBisection.rawOutput;

  // Re-quote the full bisection allocation for improved precision
  let baselineReQuotedOutput = await reQuoteAllocation(
    pools, fullBisection.allocation, adapters, record, chain, blockNumber
  );
  if (baselineReQuotedOutput > baselineOutput) {
    baselineOutput = baselineReQuotedOutput;
  }

  // Prune pools: remove zero-output and no-trade pools
  const prunedIndices = [];
  for (let i = 0; i < pools.length; i++) {
    const output = pools[i].getAmountOut(inputAmount);
    if (output <= 0n) continue;
    if (Number(output) < gasCosts[i]) continue;
    prunedIndices.push(i);
  }

  const prunedPools = prunedIndices.map(i => pools[i]);
  const prunedGasCosts = prunedIndices.map(i => gasCosts[i]);

  if (prunedPools.length === 0) {
    return {
      totalInput: inputAmount,
      totalOutput: baselineOutput,
      gasEstimate: 0,
      routeType: 'bisection-fallback',
      method: 'exhaustive-bisection',
      totalSubsetsEvaluated: 0,
      totalSubsetsPruned: 0,
      poolsAvailable: 0,
      poolsActivated: fullBisection.allocation.filter(a => a > 0n).length,
      bisectionIterations: fullBisection.iterations,
      gasAdjustmentAmount: 0n,
      greedySubset: [],
      greedyGasAdjOutput: 0,
      exhaustiveGain: 0,
      allocations: []
    };
  }

  // Run exhaustive search on pruned pools
  const exhaustiveResult = exhaustiveGasOptimalSearch(
    prunedPools, inputAmount, prunedGasCosts, baseFeePerGas, ethToOutputRate
  );

  // Run greedy diagnostic
  const greedyResult = greedyPathAddition(
    prunedPools, inputAmount, prunedGasCosts, baseFeePerGas, ethToOutputRate
  );

  // Build allocation array in original pool index space
  const exhaustiveAllocFull = new Array(pools.length).fill(0n);
  for (const prunedIdx of exhaustiveResult.bestSubset) {
    const origIdx = prunedIndices[prunedIdx];
    exhaustiveAllocFull[origIdx] = exhaustiveResult.bestAllocation[prunedIdx];
  }

  // Re-quote exhaustive allocation
  let exhaustiveInterpolatedOutput = exhaustiveResult.bestRawOutput;
  let totalReQuotedOutput = await reQuoteAllocation(
    pools, exhaustiveAllocFull, adapters, record, chain, blockNumber
  );
  if (totalReQuotedOutput === 0n) {
    totalReQuotedOutput = exhaustiveInterpolatedOutput;
  }

  // Build allocations array for output
  let totalGasEstimate = 0;
  const allocations = [];
  for (let i = 0; i < pools.length; i++) {
    const allocatedAmount = exhaustiveAllocFull[i];
    if (allocatedAmount <= 0n) continue;
    const pool = pools[i];
    const out = pool.getAmountOut(allocatedAmount);
    totalGasEstimate += pool.gasEstimate || 0;

    allocations.push({
      pool: pool.address,
      exchange: pool.exchange,
      percent: parseFloat((Number(allocatedAmount) * 100 / Number(inputAmount)).toFixed(2)),
      amountIn: allocatedAmount.toString(),
      amountOut: out.toString(),
      gasCost: gasCosts[i],
      isMultiHop: pool.isVirtual || false,
      hops: pool.isVirtual && pool.legs ? pool.legs.length : 1
    });
  }

  // Pick the best output across all strategies
  const finalOutput = bigIntMax(totalReQuotedOutput, exhaustiveInterpolatedOutput, baselineOutput);
  let routeType = 'mixed-integer-optimal';
  if (finalOutput === baselineOutput && finalOutput !== totalReQuotedOutput && finalOutput !== exhaustiveInterpolatedOutput) {
    routeType = 'bisection-fallback';
  } else if (allocations.length <= 1) {
    routeType = 'single-pool';
  }

  const totalGasCostWei = BigInt(totalGasEstimate) * baseFeePerGas;
  const gasAdjustmentAmount = totalGasCostWei * ethToOutputRate / (10n ** 18n);

  const exhaustiveGain = exhaustiveResult.bestGasAdjustedOutput - greedyResult.greedyGasAdjustedOutput;

  return {
    totalInput: inputAmount,
    totalOutput: finalOutput,
    gasEstimate: totalGasEstimate,
    routeType,
    method: 'exhaustive-bisection',
    totalSubsetsEvaluated: exhaustiveResult.totalSubsetsEvaluated,
    totalSubsetsPruned: exhaustiveResult.totalSubsetsPruned,
    poolsAvailable: prunedPools.length,
    poolsActivated: allocations.length,
    bisectionIterations: exhaustiveResult.totalBisectionIterations,
    gasAdjustmentAmount,
    greedySubset: greedyResult.greedySubset,
    greedyGasAdjOutput: greedyResult.greedyGasAdjustedOutput,
    exhaustiveGain: parseFloat(exhaustiveGain.toFixed(2)),
    allocations
  };
}

async function reQuoteAllocation(pools, allocation, adapters, record, chain, blockNumber) {
  let totalOutput = 0n;

  for (let i = 0; i < pools.length; i++) {
    if (allocation[i] <= 0n) continue;
    const pool = pools[i];
    const allocatedAmount = allocation[i];
    const interpolatedOutput = pool.getAmountOut(allocatedAmount);

    if (pool.isVirtual) {
      totalOutput += interpolatedOutput;
      continue;
    }

    try {
      const quotes = await adapters.quotePool({
        chain,
        exchange: pool.exchange,
        srcToken: record.srcToken,
        destToken: record.destToken,
        amounts: [allocatedAmount],
        blockNumber,
        poolAddresses: [pool.address]
      });

      if (quotes && quotes[0] && quotes[0].prices && quotes[0].prices[0] > 0n) {
        const rqOut = quotes[0].prices[0];
        const ratio = Number(rqOut) / Number(interpolatedOutput);
        if (ratio >= 0.2 && ratio <= 5.0) {
          totalOutput += rqOut;
          continue;
        }
      }
    } catch {
      // fallback to interpolated
    }

    totalOutput += interpolatedOutput;
  }

  return totalOutput;
}

function bigIntMax(...values) {
  let max = values[0];
  for (let i = 1; i < values.length; i++) {
    if (values[i] > max) max = values[i];
  }
  return max;
}
