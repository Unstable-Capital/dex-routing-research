export function computePoolGasCosts(pools, baseFeePerGas, ethToOutputRate) {
  return pools.map(pool => {
    let gasUnits = pool.gasEstimate || 200000;
    if (pool.isVirtual && pool.legs) {
      gasUnits += 30000 * (pool.legs.length - 1);
    }
    const costWei = BigInt(gasUnits) * baseFeePerGas;
    return Number(costWei * ethToOutputRate / (10n ** 18n));
  });
}

export function computeSubsetGasCost(poolIndices, gasCosts, baseFeePerGas, ethToOutputRate) {
  const poolGas = poolIndices.reduce((sum, i) => sum + gasCosts[i], 0);
  const overheadPerPool = Number(30000n * baseFeePerGas * ethToOutputRate / (10n ** 18n));
  const overhead = overheadPerPool * Math.max(0, poolIndices.length - 1);
  return poolGas + overhead;
}
