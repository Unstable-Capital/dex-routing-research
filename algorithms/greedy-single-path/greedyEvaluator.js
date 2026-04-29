function buildSampleAmounts(targetAmount) {
  const fracs = [
    [0, 1], [1, 1000], [5, 1000], [1, 100], [5, 100],
    [1, 10], [2, 10], [3, 10], [5, 10], [7, 10], [85, 100], [95, 100], [1, 1]
  ];
  return fracs.map(([n, d]) => {
    if (n === 0) return 0n;
    const r = (targetAmount * BigInt(n)) / BigInt(d);
    return r > 0n ? r : 1n;
  });
}

export async function evaluatePathGreedy(path, poolsByPair, totalAmount, adapters, record) {
  let currentAmount = totalAmount;
  const selectedPools = [];
  let totalGas = 0;

  for (const hop of path.hops) {
    const pairKey = hop.src.address.toLowerCase() + '→' + hop.dest.address.toLowerCase();
    const pools = poolsByPair.get(pairKey) || [];

    let bestOutput = 0n;
    let bestPool = null;

    const sampleAmounts = buildSampleAmounts(currentAmount);
    const targetIdx = sampleAmounts.length - 1; // last element is 100%

    const exchangesWithNonZero = new Set();

    for (const pool of pools) {
      try {
        const poolAddresses = (pool.poolAddress === 'odos-discovered' || pool.poolAddress === 'unknown')
          ? [] : [pool.poolAddress];

        const result = await adapters.quotePool({
          chain: record.chain,
          exchange: pool.exchange,
          srcToken: hop.src,
          destToken: hop.dest,
          amounts: sampleAmounts,
          blockNumber: record.blockNumber,
          poolAddresses
        });

        if (result) {
          for (const pq of result) {
            const output = pq.prices?.[targetIdx];
            if (output !== undefined && output > 0n) {
              exchangesWithNonZero.add(pool.exchange);
              if (output > bestOutput) {
                bestOutput = output;
                bestPool = {
                  exchange: pool.exchange,
                  poolAddress: pq.poolAddress || pool.poolAddress,
                  srcToken: hop.src,
                  destToken: hop.dest,
                  amountIn: currentAmount,
                  amountOut: output,
                  gasCost: pq.gasCost || 200000
                };
              }
            }
          }
        }
      } catch {}
    }

    // For exchanges in pool index that returned 0 or null, retry exchange-wide
    const exchangeSet = new Set(pools.map(p => p.exchange));
    for (const exchange of exchangeSet) {
      if (exchangesWithNonZero.has(exchange)) continue;
      try {
        const result = await adapters.quotePool({
          chain: record.chain,
          exchange,
          srcToken: hop.src,
          destToken: hop.dest,
          amounts: sampleAmounts,
          blockNumber: record.blockNumber,
          poolAddresses: []
        });

        if (result) {
          for (const pq of result) {
            const output = pq.prices?.[targetIdx];
            if (output !== undefined && output > bestOutput) {
              bestOutput = output;
              bestPool = {
                exchange,
                poolAddress: pq.poolAddress || `discovered:${exchange}`,
                srcToken: hop.src,
                destToken: hop.dest,
                amountIn: currentAmount,
                amountOut: output,
                gasCost: pq.gasCost || 200000
              };
            }
          }
        }
      } catch {}
    }

    if (!bestPool || bestOutput <= 0n) return null;

    selectedPools.push(bestPool);
    totalGas += bestPool.gasCost;
    currentAmount = bestOutput;
  }

  return {
    output: currentAmount,
    totalGas,
    pools: selectedPools,
    hopCount: path.hops.length,
    label: path.label
  };
}
