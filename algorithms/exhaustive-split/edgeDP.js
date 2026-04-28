import { interpolateOutputCurve } from './interpolate.js';

export function edgeLevelDP(pools, inputAmount, granularity = 20) {
  if (!pools || pools.length === 0) {
    return { totalOutput: 0n, allocations: [], gasUnits: 0 };
  }

  if (inputAmount <= 0n) {
    return { totalOutput: 0n, allocations: [], gasUnits: 0 };
  }

  const N = pools.length;

  if (N === 1) {
    const output = interpolateOutputCurve(pools[0].samples, inputAmount);
    return {
      totalOutput: output,
      allocations: [{ pool: pools[0], units: granularity, inputAmount, outputAmount: output }],
      gasUnits: output > 0n ? 1 : 0
    };
  }

  const T = granularity;
  if (inputAmount / BigInt(T) === 0n) {
    return bestSinglePool(pools, inputAmount);
  }

  const unitAmounts = new Array(T + 1);
  unitAmounts[0] = 0n;
  for (let k = 1; k <= T; k++) {
    unitAmounts[k] = (inputAmount * BigInt(k)) / BigInt(T);
  }

  const poolOutput = new Array(N);
  for (let i = 0; i < N; i++) {
    poolOutput[i] = new Array(T + 1);
    for (let k = 0; k <= T; k++) {
      poolOutput[i][k] = interpolateOutputCurve(pools[i].samples, unitAmounts[k]);
    }
  }

  const dp = new Array(N + 1);
  const backtrack = new Array(N + 1);
  for (let i = 0; i <= N; i++) {
    dp[i] = new Array(T + 1);
    backtrack[i] = new Array(T + 1);
  }

  for (let t = 0; t <= T; t++) {
    dp[0][t] = 0n;
    backtrack[0][t] = 0;
  }

  for (let i = 1; i <= N; i++) {
    for (let t = 0; t <= T; t++) {
      dp[i][t] = -1n;
      backtrack[i][t] = 0;
      for (let k = 0; k <= t; k++) {
        const candidate = dp[i - 1][t - k] + poolOutput[i - 1][k];
        if (dp[i][t] === -1n || candidate > dp[i][t]) {
          dp[i][t] = candidate;
          backtrack[i][t] = k;
        }
      }
    }
  }

  const totalOutput = dp[N][T];

  let remaining = T;
  const rawAllocations = [];
  for (let i = N; i >= 1; i--) {
    const k = backtrack[i][remaining];
    if (k > 0) {
      rawAllocations.push({ poolIdx: i - 1, units: k });
    }
    remaining -= k;
  }

  const allocations = [];
  let gasUnits = 0;
  let allocated = 0n;
  for (let j = 0; j < rawAllocations.length; j++) {
    const { poolIdx, units } = rawAllocations[j];
    let amt;
    if (j === rawAllocations.length - 1) {
      amt = inputAmount - allocated;
    } else {
      amt = (inputAmount * BigInt(units)) / BigInt(T);
      allocated += amt;
    }
    allocations.push({
      pool: pools[poolIdx],
      units,
      inputAmount: amt,
      outputAmount: poolOutput[poolIdx][units]
    });
    gasUnits++;
  }

  return { totalOutput, allocations, gasUnits };
}

function bestSinglePool(pools, inputAmount) {
  let bestOutput = 0n;
  let bestPool = null;
  for (const pool of pools) {
    const output = interpolateOutputCurve(pool.samples, inputAmount);
    if (output > bestOutput) {
      bestOutput = output;
      bestPool = pool;
    }
  }
  if (!bestPool) {
    return { totalOutput: 0n, allocations: [], gasUnits: 0 };
  }
  return {
    totalOutput: bestOutput,
    allocations: [{ pool: bestPool, units: 1, inputAmount, outputAmount: bestOutput }],
    gasUnits: bestOutput > 0n ? 1 : 0
  };
}
