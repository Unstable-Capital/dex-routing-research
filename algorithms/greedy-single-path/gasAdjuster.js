export function selectBestPath(evaluatedPaths, gasPrice, ethToOutputRate) {
  for (const path of evaluatedPaths) {
    const hopOverhead = 30000 * Math.max(0, path.hopCount - 1);
    const baseGas = 50000;
    const totalGasUnits = path.totalGas + hopOverhead + baseGas;
    const gasInWei = BigInt(totalGasUnits) * gasPrice;
    const gasCostInOutputToken = gasInWei * ethToOutputRate / (10n ** 18n);
    path.gasAdjustedOutput = path.output - gasCostInOutputToken;
  }

  let bestRaw = evaluatedPaths[0];
  let bestGasAdjusted = evaluatedPaths[0];

  for (let i = 1; i < evaluatedPaths.length; i++) {
    const p = evaluatedPaths[i];
    if (p.output > bestRaw.output) bestRaw = p;
    if (p.gasAdjustedOutput > bestGasAdjusted.gasAdjustedOutput) bestGasAdjusted = p;
  }

  return { bestRaw, bestGasAdjusted };
}
