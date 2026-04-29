import { bisectSubset } from './bisection.js';
import { computeSubsetGasCost } from './gasModel.js';

export function exhaustiveGasOptimalSearch(pools, totalAmount, gasCosts, baseFeePerGas, ethToOutputRate, kMax = 6) {
  const M = pools.length;

  let bestSubset = null;
  let bestAllocation = null;
  let bestRawOutput = 0n;
  let bestGasAdjustedOutput = -Infinity;
  let totalSubsetsEvaluated = 0;
  let totalSubsetsPruned = 0;
  let totalBisectionIterations = 0;

  const poolMaxOutputs = pools.map(p => Number(p.getAmountOut(totalAmount)));

  for (let i = 0; i < M; i++) {
    const output = poolMaxOutputs[i];
    const gasCost = computeSubsetGasCost([i], gasCosts, baseFeePerGas, ethToOutputRate);
    const gasAdj = output - gasCost;
    totalSubsetsEvaluated++;

    if (gasAdj > bestGasAdjustedOutput) {
      bestGasAdjustedOutput = gasAdj;
      bestSubset = [i];
      bestAllocation = pools.map((_, j) => j === i ? totalAmount : 0n);
      bestRawOutput = BigInt(Math.round(output));
    }
  }

  for (let k = 2; k <= Math.min(M, kMax); k++) {
    for (const mask of subsetsOfSizeK(M, k)) {
      const indices = maskToIndices(mask, M);

      const upperBound = indices.reduce((sum, i) => sum + poolMaxOutputs[i], 0);
      const gasCost = computeSubsetGasCost(indices, gasCosts, baseFeePerGas, ethToOutputRate);
      if (upperBound - gasCost <= bestGasAdjustedOutput) {
        totalSubsetsPruned++;
        continue;
      }

      const subsetPools = indices.map(i => pools[i]);
      const result = bisectSubset(subsetPools, totalAmount);
      totalSubsetsEvaluated++;
      totalBisectionIterations += result.iterations;

      const rawOutputNum = Number(result.rawOutput);
      const gasAdj = rawOutputNum - gasCost;

      if (gasAdj > bestGasAdjustedOutput) {
        bestGasAdjustedOutput = gasAdj;
        bestSubset = indices;
        bestRawOutput = result.rawOutput;
        bestAllocation = new Array(M).fill(0n);
        for (let j = 0; j < indices.length; j++) {
          bestAllocation[indices[j]] = result.allocation[j];
        }
      }
    }
  }

  return {
    bestSubset: bestSubset || [],
    bestAllocation: bestAllocation || pools.map(() => 0n),
    bestRawOutput: bestRawOutput,
    bestGasAdjustedOutput,
    totalSubsetsEvaluated,
    totalSubsetsPruned,
    totalBisectionIterations
  };
}

function* subsetsOfSizeK(M, k) {
  if (k > M || k === 0) return;
  let mask = (1 << k) - 1;
  const limit = 1 << M;
  while (mask < limit) {
    yield mask;
    const c = mask & (-mask);
    const r = mask + c;
    mask = (((r ^ mask) >> 2) / c) | r;
  }
}

function maskToIndices(mask, M) {
  const indices = [];
  for (let i = 0; i < M; i++) {
    if (mask & (1 << i)) indices.push(i);
  }
  return indices;
}
