export function bisectSubset(subsetPools, totalAmount, maxIter = 100) {
  const activePools = subsetPools.filter(p => p.marginalPrice() > 0);

  if (activePools.length === 0) {
    return { allocation: subsetPools.map(() => 0n), rawOutput: 0n, iterations: 0 };
  }

  if (activePools.length === 1) {
    const pool = activePools[0];
    const output = pool.getAmountOut(totalAmount);
    const allocation = subsetPools.map(p => p === pool ? totalAmount : 0n);
    return { allocation, rawOutput: output, iterations: 0 };
  }

  const X = Number(totalAmount);
  const prices = activePools.map(p => p.marginalPrice());
  let pLow = Math.min(...prices) * 0.5;
  let pHigh = Math.max(...prices) * 1.001;

  const fHigh = aggregateImbalance(activePools, pHigh, X);
  const fLow = aggregateImbalance(activePools, pLow, X);

  if (fHigh >= 0 || fLow <= 0) {
    return bestSingleInSubset(subsetPools, totalAmount);
  }

  let iterations = 0;
  for (let i = 0; i < maxIter; i++) {
    const pMid = (pLow + pHigh) / 2;
    const f = aggregateImbalance(activePools, pMid, X);
    iterations++;

    if (Math.abs(f) < Math.max(X * 1e-10, 1)) break;
    if ((pHigh - pLow) / Math.max(Math.abs(pHigh), 1e-15) < 1e-12) break;

    if (f > 0) pLow = pMid;
    else pHigh = pMid;
  }

  const pStar = (pLow + pHigh) / 2;

  let allocs = subsetPools.map(pool => {
    if (pool.marginalPrice() <= 0) return { pool, amountIn: 0n };
    const { deltaIn } = pool.priceResponse(pStar);
    return { pool, amountIn: deltaIn };
  });

  const activeAllocs = allocs.filter(a => a.amountIn > 0n);
  if (activeAllocs.length === 0) {
    return bestSingleInSubset(subsetPools, totalAmount);
  }

  const totalIn = activeAllocs.reduce((s, a) => s + a.amountIn, 0n);
  if (totalIn > 0n) {
    const scale = Number(totalAmount) / Number(totalIn);
    for (const a of allocs) {
      a.amountIn = BigInt(Math.round(Number(a.amountIn) * scale));
    }

    const actualTotal = allocs.reduce((s, a) => s + a.amountIn, 0n);
    const diff = totalAmount - actualTotal;
    if (diff !== 0n) {
      const largest = allocs.reduce((max, a) => a.amountIn > max.amountIn ? a : max);
      largest.amountIn += diff;
    }
  }

  const allocation = allocs.map(a => a.amountIn);
  let rawOutput = 0n;
  for (let i = 0; i < subsetPools.length; i++) {
    if (allocation[i] > 0n) {
      rawOutput += subsetPools[i].getAmountOut(allocation[i]);
    }
  }

  const singleBest = bestSingleInSubset(subsetPools, totalAmount);
  if (singleBest.rawOutput > rawOutput) {
    return singleBest;
  }

  return { allocation, rawOutput, iterations };
}

function aggregateImbalance(pools, price, tradeAmount) {
  let totalAbsorbed = 0;
  for (const pool of pools) {
    const { deltaIn } = pool.priceResponse(price);
    totalAbsorbed += Number(deltaIn);
  }
  return totalAbsorbed - tradeAmount;
}

function bestSingleInSubset(subsetPools, totalAmount) {
  let bestIdx = -1;
  let bestOutput = 0n;
  for (let i = 0; i < subsetPools.length; i++) {
    const output = subsetPools[i].getAmountOut(totalAmount);
    if (output > bestOutput) {
      bestOutput = output;
      bestIdx = i;
    }
  }
  const allocation = subsetPools.map((_, i) => i === bestIdx ? totalAmount : 0n);
  return { allocation, rawOutput: bestOutput, iterations: 0 };
}
