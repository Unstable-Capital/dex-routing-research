export function estimateRouteGas(route) {
  let gas = 0;
  for (const hop of route.hops) {
    gas += hop.pool.gasEstimate || 200000;
  }
  return gas;
}

export function estimateSolutionGas(routes, overheadPerExtraRoute = 30000) {
  let totalGas = 0;
  for (const route of routes) {
    totalGas += estimateRouteGas(route);
  }
  if (routes.length > 1) {
    totalGas += overheadPerExtraRoute * (routes.length - 1);
  }
  return totalGas;
}

export function computeGasCostInOutput(gasEstimate, gasPrice, ethToOutputRate) {
  const gasCostETH = BigInt(gasEstimate) * gasPrice;
  if (ethToOutputRate <= 0n) return 0n;
  return gasCostETH * ethToOutputRate / (10n ** 18n);
}
