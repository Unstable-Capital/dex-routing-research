import { bisectSubset } from './bisection.js';
import { computeSubsetGasCost } from './gasModel.js';

export function greedyPathAddition(pools, totalAmount, gasCosts, baseFeePerGas, ethToOutputRate, kMax = 6) {
  const M = pools.length;
  const activePools = [];
  let bestGasAdj = -Infinity;
  let bestAllocation = pools.map(() => 0n);
  let bestRawOutput = 0n;

  // Initialize: find best single pool
  for (let i = 0; i < M; i++) {
    const output = Number(pools[i].getAmountOut(totalAmount));
    const gasCost = computeSubsetGasCost([i], gasCosts, baseFeePerGas, ethToOutputRate);
    const gasAdj = output - gasCost;
    if (gasAdj > bestGasAdj) {
      bestGasAdj = gasAdj;
      activePools.length = 0;
      activePools.push(i);
      bestAllocation = pools.map((_, j) => j === i ? totalAmount : 0n);
      bestRawOutput = BigInt(Math.round(output));
    }
  }

  // Greedily add pools
  while (activePools.length < Math.min(M, kMax)) {
    let bestCandidate = -1;
    let bestCandidateGasAdj = bestGasAdj;
    let bestCandidateAllocation = null;
    let bestCandidateRawOutput = 0n;

    for (let i = 0; i < M; i++) {
      if (activePools.includes(i)) continue;

      const candidate = [...activePools, i];
      const subsetPools = candidate.map(idx => pools[idx]);
      const result = bisectSubset(subsetPools, totalAmount);
      const gasCost = computeSubsetGasCost(candidate, gasCosts, baseFeePerGas, ethToOutputRate);
      const gasAdj = Number(result.rawOutput) - gasCost;

      if (gasAdj > bestCandidateGasAdj) {
        bestCandidate = i;
        bestCandidateGasAdj = gasAdj;
        bestCandidateRawOutput = result.rawOutput;
        bestCandidateAllocation = new Array(M).fill(0n);
        for (let j = 0; j < candidate.length; j++) {
          bestCandidateAllocation[candidate[j]] = result.allocation[j];
        }
      }
    }

    if (bestCandidate === -1) break;

    activePools.push(bestCandidate);
    bestGasAdj = bestCandidateGasAdj;
    bestAllocation = bestCandidateAllocation;
    bestRawOutput = bestCandidateRawOutput;
  }

  return {
    greedySubset: [...activePools],
    greedyAllocation: bestAllocation,
    greedyRawOutput: bestRawOutput,
    greedyGasAdjustedOutput: bestGasAdj
  };
}
