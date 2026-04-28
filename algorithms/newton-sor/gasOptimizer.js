import { newtonIterate } from './newton.js';
import { evaluatePathOutput } from './paths.js';

const MAX_POOLS = 4;

export function optimizeWithGas({ paths, totalAmount, gasPrice, ethToOutputRate }) {
  if (paths.length === 0) {
    return { bestPaths: [], bestAmounts: [], bestGasAdjustedOutput: 0, bestRawOutput: 0, poolsUsed: 0 };
  }

  // Convert gas parameters to output-token units (Float64 scale)
  // gasPrice is in wei, ethToOutputRate is in output-token-units per ETH (scaled by 1000)
  // gasCostInOutput = gasEstimate * gasPrice * ethToOutputRate / 10^36
  const gasScale = Number(gasPrice) * Number(ethToOutputRate) / 1e36;

  const firstPath = paths[0];
  const firstOutput = evaluatePathOutput(firstPath, totalAmount);
  const firstGasCost = firstPath.gasCostGas * gasScale;
  let bestGasAdjustedOutput = firstOutput - firstGasCost;
  let bestRawOutput = firstOutput;
  let bestPaths = [firstPath];
  let bestAmounts = [totalAmount];

  if (paths.length === 1) {
    return { bestPaths, bestAmounts, bestGasAdjustedOutput, bestRawOutput, poolsUsed: 1 };
  }

  let currentPaths = [firstPath];
  let currentAmounts = [totalAmount];

  const maxPools = Math.min(paths.length, MAX_POOLS);
  for (let b = 2; b <= maxPools; b++) {
    const newPath = paths[b - 1];
    if (!newPath || newPath.limitAmount <= 0) continue;

    // Add new path with initial allocation proportional to its liquidity share
    const totalLiq = currentPaths.reduce((s, p) => s + p.normalizedLiquidity, 0) + newPath.normalizedLiquidity;
    const newShare = newPath.normalizedLiquidity / totalLiq;
    const newAlloc = Math.min(totalAmount * Math.max(newShare, 0.05), newPath.limitAmount * 0.9);
    if (newAlloc <= 0) continue;

    const scaleFactor = 1 - newAlloc / totalAmount;
    const nextAmounts = currentAmounts.map(a => a * scaleFactor);
    nextAmounts.push(newAlloc);
    const nextPaths = [...currentPaths, newPath];

    // Run Newton iteration
    const { amounts: optimized, converged } = newtonIterate({
      paths: nextPaths,
      initialAmounts: nextAmounts,
      totalAmount
    });

    // Filter out zero/negative allocations
    const filteredPaths = [];
    const filteredAmounts = [];
    for (let i = 0; i < nextPaths.length; i++) {
      if (optimized[i] > totalAmount * 1e-6) {
        filteredPaths.push(nextPaths[i]);
        filteredAmounts.push(optimized[i]);
      }
    }

    if (filteredPaths.length === 0) break;

    // If Newton reduced to fewer paths than we started with, no point continuing
    if (filteredPaths.length <= 1 && b > 2) break;

    // Compute gas-adjusted output
    let totalOutput = 0;
    let totalGasCost = 0;
    for (let i = 0; i < filteredPaths.length; i++) {
      totalOutput += evaluatePathOutput(filteredPaths[i], filteredAmounts[i]);
      totalGasCost += filteredPaths[i].gasCostGas * gasScale;
      if (i > 0) totalGasCost += 30000 * gasScale; // routing overhead per additional pool
    }
    const gasAdjustedOutput = totalOutput - totalGasCost;

    if (gasAdjustedOutput <= bestGasAdjustedOutput) break;

    bestGasAdjustedOutput = gasAdjustedOutput;
    bestRawOutput = totalOutput;
    bestPaths = filteredPaths;
    bestAmounts = filteredAmounts;
    currentPaths = filteredPaths;
    currentAmounts = filteredAmounts;
  }

  return {
    bestPaths,
    bestAmounts,
    bestGasAdjustedOutput,
    bestRawOutput,
    poolsUsed: bestPaths.length
  };
}
