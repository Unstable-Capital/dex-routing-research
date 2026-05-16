import { evaluateSplineDerivative } from './spline.js';

const OUTER_ITERATIONS = 60;
const INNER_ITERATIONS = 60;
const TOLERANCE = 1e-14;

export function bisectionFallback(paths, totalAmount) {
  if (paths.length === 0) return [];
  if (paths.length === 1) return [totalAmount];

  // Find rate bounds across all paths
  let highRate = -Infinity;
  let lowRate = Infinity;
  const epsilon = Math.max(totalAmount * 1e-8, 1e-15);

  for (const path of paths) {
    const pool = path.poolChain[0];
    const rateAtZero = evaluateSplineDerivative(pool.spline, epsilon);
    const limitAmt = path.limitAmount || totalAmount;
    const rateAtLimit = evaluateSplineDerivative(pool.spline, limitAmt);
    if (rateAtZero > highRate) highRate = rateAtZero;
    if (rateAtLimit < lowRate) lowRate = rateAtLimit;
  }

  // Widen bounds for safety — wider range catches edge-case spline geometries
  lowRate *= 0.01;
  highRate *= 10.0;

  if (lowRate >= highRate) {
    return paths.map(() => totalAmount / paths.length);
  }

  let amounts = new Array(paths.length).fill(0);

  for (let iter = 0; iter < OUTER_ITERATIONS; iter++) {
    const midRate = (lowRate + highRate) / 2;

    let totalAllocated = 0;
    for (let i = 0; i < paths.length; i++) {
      amounts[i] = findAmountForRate(paths[i], midRate, totalAmount);
      totalAllocated += amounts[i];
    }

    if (Math.abs(totalAllocated - totalAmount) / totalAmount < TOLERANCE) break;

    if (totalAllocated > totalAmount) {
      lowRate = midRate;
    } else {
      highRate = midRate;
    }
  }

  // Scale to ensure exact conservation
  const sum = amounts.reduce((s, a) => s + a, 0);
  if (sum > 0) {
    const scale = totalAmount / sum;
    amounts = amounts.map(a => a * scale);
  }

  for (let i = 0; i < amounts.length; i++) {
    if (amounts[i] < 0) amounts[i] = 0;
  }

  return amounts;
}

function findAmountForRate(path, targetRate, maxAmount) {
  const pool = path.poolChain[0];

  const rateAtZero = evaluateSplineDerivative(pool.spline, 1e-15);
  if (rateAtZero <= targetRate) return 0;

  const limitAmount = path.limitAmount || maxAmount;
  let lo = 0;
  let hi = Math.min(limitAmount, maxAmount * 2);

  for (let iter = 0; iter < INNER_ITERATIONS; iter++) {
    const mid = (lo + hi) / 2;
    const currentRate = evaluateSplineDerivative(pool.spline, mid);
    if (currentRate > targetRate) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  return (lo + hi) / 2;
}
