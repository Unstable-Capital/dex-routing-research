export function route({ pools, inputAmount, ethToOutputRate = 0 }) {
  const activePools = pools.filter(p => p.marginalPrice() > 0);

  if (activePools.length === 0) {
    return { totalInput: inputAmount, totalOutput: 0n, gasEstimate: 0, netOutput: 0n, equilibriumPrice: 0, allocations: [], convergedInIterations: 0, method: 'no-pools' };
  }

  if (activePools.length === 1) {
    return singlePoolRoute(activePools[0], inputAmount);
  }

  const X = Number(inputAmount);
  const prices = activePools.map(p => p.marginalPrice());
  let pLow = Math.min(...prices) * 0.5;
  let pHigh = Math.max(...prices) * 1.001;

  const fHigh = aggregateImbalance(activePools, pHigh, X);
  const fLow = aggregateImbalance(activePools, pLow, X);

  if (fHigh >= 0) {
    return bestSinglePoolRoute(activePools, inputAmount);
  }

  if (fLow <= 0) {
    return bestSinglePoolRoute(activePools, inputAmount);
  }

  let iterations = 0;
  for (let i = 0; i < 100; i++) {
    const pMid = (pLow + pHigh) / 2;
    const f = aggregateImbalance(activePools, pMid, X);
    iterations++;

    if (Math.abs(f) < Math.max(X * 1e-10, 1)) break;
    if ((pHigh - pLow) / Math.max(Math.abs(pHigh), 1e-15) < 1e-12) break;

    if (f > 0) pLow = pMid;
    else pHigh = pMid;
  }

  const pStar = (pLow + pHigh) / 2;

  let allocations = activePools
    .map(pool => {
      const { deltaIn, lambdaOut } = pool.priceResponse(pStar);
      return { pool, amountIn: deltaIn, amountOut: lambdaOut };
    })
    .filter(a => a.amountIn > 0n);

  if (allocations.length === 0) {
    return bestSinglePoolRoute(activePools, inputAmount);
  }

  const totalIn = allocations.reduce((s, a) => s + a.amountIn, 0n);
  if (totalIn > 0n) {
    const scale = Number(inputAmount) / Number(totalIn);
    allocations = allocations.map(a => {
      const scaledIn = BigInt(Math.round(Number(a.amountIn) * scale));
      return { pool: a.pool, amountIn: scaledIn, amountOut: a.pool.getAmountOut(scaledIn) };
    });

    const actualTotal = allocations.reduce((s, a) => s + a.amountIn, 0n);
    const diff = inputAmount - actualTotal;
    if (diff !== 0n) {
      const largest = allocations.reduce((max, a) => a.amountIn > max.amountIn ? a : max);
      largest.amountIn += diff;
      largest.amountOut = largest.pool.getAmountOut(largest.amountIn);
    }
  }

  const totalOutput = allocations.reduce((s, a) => s + a.amountOut, 0n);
  const gasEstimate = allocations.reduce((s, a) => s + (a.pool.gasEstimate || 0), 0);
  const gasCost = BigInt(Math.round(gasEstimate * ethToOutputRate));

  const bestSingle = bestSinglePoolRoute(activePools, inputAmount);
  if (bestSingle.totalOutput > totalOutput) {
    return bestSingle;
  }

  return {
    totalInput: inputAmount,
    totalOutput,
    gasEstimate,
    netOutput: totalOutput - gasCost,
    equilibriumPrice: pStar,
    allocations: allocations.map(a => ({
      pool: a.pool,
      amountIn: a.amountIn,
      amountOut: a.amountOut,
      percent: Number(a.amountIn) * 100 / Number(inputAmount)
    })),
    convergedInIterations: iterations,
    method: 'bisection'
  };
}

function aggregateImbalance(pools, price, tradeAmount) {
  let totalAbsorbed = 0;
  for (const pool of pools) {
    const { deltaIn } = pool.priceResponse(price);
    totalAbsorbed += Number(deltaIn);
  }
  return totalAbsorbed - tradeAmount;
}

function singlePoolRoute(pool, inputAmount) {
  const output = pool.getAmountOut(inputAmount);
  return {
    totalInput: inputAmount,
    totalOutput: output,
    gasEstimate: pool.gasEstimate || 0,
    netOutput: output,
    equilibriumPrice: pool.marginalPrice(),
    allocations: [{ pool, amountIn: inputAmount, amountOut: output, percent: 100 }],
    convergedInIterations: 0,
    method: 'single-pool'
  };
}

function bestSinglePoolRoute(pools, inputAmount) {
  let best = null;
  let bestOutput = 0n;
  for (const pool of pools) {
    const output = pool.getAmountOut(inputAmount);
    if (output > bestOutput) {
      bestOutput = output;
      best = pool;
    }
  }
  if (!best) return { totalInput: inputAmount, totalOutput: 0n, gasEstimate: 0, netOutput: 0n, equilibriumPrice: 0, allocations: [], convergedInIterations: 0, method: 'no-pools' };
  return singlePoolRoute(best, inputAmount);
}
