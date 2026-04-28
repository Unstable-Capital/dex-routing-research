import { evaluateSpline, evaluateSplineDerivative, evaluateSplineSecondDerivative } from './spline.js';

export function buildPaths({ splinePools, multiHopSplinePools, totalAmount }) {
  const paths = [];

  for (const pool of splinePools) {
    paths.push(buildDirectPath(pool));
  }

  for (const mhPool of multiHopSplinePools) {
    paths.push(buildMultiHopPath(mhPool));
  }

  const epsilon = totalAmount * 0.001;
  for (const path of paths) {
    path.normalizedLiquidity = computeNormalizedLiquidity(path, epsilon > 0 ? epsilon : 1e-12);
    path.limitAmount = computePathLimitAmount(path);
  }

  paths.sort((a, b) => b.normalizedLiquidity - a.normalizedLiquidity);
  return paths;
}

function buildDirectPath(pool) {
  return {
    id: `direct:${pool.address}:${pool.exchange}`,
    poolChain: [pool],
    gasCostGas: pool.gasEstimate,
    normalizedLiquidity: 0,
    limitAmount: 0
  };
}

function buildMultiHopPath(compositePool) {
  return {
    id: `multihop:${compositePool.address}`,
    poolChain: [compositePool],
    gasCostGas: compositePool.gasEstimate,
    normalizedLiquidity: 0,
    limitAmount: 0,
    isMultiHop: true,
    legs: compositePool.legs
  };
}

function computeNormalizedLiquidity(path, epsilon) {
  const dSP = getDerivativeSpotPriceForPath(path, epsilon);
  if (dSP < 1e-18) return 1e18;
  return 1.0 / dSP;
}

function computePathLimitAmount(path) {
  const pool = path.poolChain[0];
  if (!pool.spline || !pool.spline.segments || pool.spline.segments.length === 0) return 0;
  return pool.spline.segments[pool.spline.segments.length - 1].xEnd;
}

export function getSpotPriceForPath(path, inputAmount) {
  const pool = path.poolChain[0];
  const marginalRate = evaluateSplineDerivative(pool.spline, inputAmount);
  return 1.0 / marginalRate;
}

export function getDerivativeSpotPriceForPath(path, inputAmount) {
  const pool = path.poolChain[0];
  const sPrime = evaluateSplineDerivative(pool.spline, inputAmount);
  const sDoublePrime = evaluateSplineSecondDerivative(pool.spline, inputAmount);
  const dSP = -sDoublePrime / (sPrime * sPrime);
  return Math.max(dSP, 1e-18);
}

export function evaluatePathOutput(path, inputAmount) {
  if (inputAmount <= 0) return 0;
  const pool = path.poolChain[0];
  return evaluateSpline(pool.spline, inputAmount);
}
