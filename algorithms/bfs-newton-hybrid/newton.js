import { getSpotPriceForPath, getDerivativeSpotPriceForPath } from './paths.js';

const PRICE_ERROR_TOLERANCE = 0.00001;
const MAX_ITERATIONS = 50;
const MIN_DERIV = 1e-18;
const MAX_SP = 1e12;
const INITIAL_ETA = 1.0;
const MIN_ETA = 0.0625;

export function dampedNewtonIterate({ paths, initialAmounts, totalAmount }) {
  if (paths.length <= 1) {
    return {
      amounts: [...initialAmounts],
      converged: true,
      iterations: 0,
      equilibriumPrice: paths.length === 1 ? getSpotPriceForPath(paths[0], initialAmounts[0]) : 0,
      finalDivergence: 0
    };
  }

  const amounts = [...initialAmounts];
  const limits = paths.map(p => p.limitAmount);
  const active = amounts.map(() => true);

  // Pre-filter: deactivate paths with spot price > 100x the median
  const initialSPs = paths.map((p, i) => amounts[i] > 0 ? getSpotPriceForPath(p, amounts[i]) : Infinity);
  const finiteSPs = initialSPs.filter(sp => sp < MAX_SP && sp > 0);
  if (finiteSPs.length > 1) {
    finiteSPs.sort((a, b) => a - b);
    const medianSP = finiteSPs[Math.floor(finiteSPs.length / 2)];
    for (let i = 0; i < paths.length; i++) {
      if (initialSPs[i] > medianSP * 100 || initialSPs[i] >= MAX_SP) {
        active[i] = false;
        const returned = amounts[i];
        amounts[i] = 0;
        const activeIndices = [];
        for (let j = 0; j < paths.length; j++) if (active[j] && amounts[j] > 0) activeIndices.push(j);
        if (activeIndices.length > 0) {
          const share = returned / activeIndices.length;
          for (const j of activeIndices) amounts[j] += share;
        }
      }
    }
  }

  let bestDivergence = Infinity;
  let bestAmounts = [...amounts];
  let bestLambda = 0;
  let eta = INITIAL_ETA;

  for (let iter = 0; iter < MAX_ITERATIONS; iter++) {
    let sumInvDeriv = 0;
    let sumSPaDivDeriv = 0;
    const SPaSs = new Array(paths.length);
    const dSPaSs = new Array(paths.length);
    let activeCount = 0;

    for (let i = 0; i < paths.length; i++) {
      if (!active[i] || amounts[i] <= 0) {
        active[i] = false;
        SPaSs[i] = NaN;
        dSPaSs[i] = NaN;
        continue;
      }

      const sp = Math.min(getSpotPriceForPath(paths[i], amounts[i]), MAX_SP);
      const dsp = Math.max(getDerivativeSpotPriceForPath(paths[i], amounts[i]), MIN_DERIV);
      SPaSs[i] = sp;
      dSPaSs[i] = dsp;
      sumInvDeriv += 1 / dsp;
      sumSPaDivDeriv += sp / dsp;
      activeCount++;
    }

    if (activeCount < 2) break;
    if (sumInvDeriv === 0) break;

    const lambda = sumSPaDivDeriv / sumInvDeriv;

    // Check convergence
    let maxSP = -Infinity, minSP = Infinity;
    for (let i = 0; i < paths.length; i++) {
      if (!active[i]) continue;
      if (SPaSs[i] > maxSP) maxSP = SPaSs[i];
      if (SPaSs[i] < minSP) minSP = SPaSs[i];
    }
    const divergence = minSP > 0 ? (maxSP - minSP) / minSP : Infinity;

    if (divergence < bestDivergence) {
      bestDivergence = divergence;
      bestAmounts = [...amounts];
      bestLambda = lambda;
      eta = Math.min(INITIAL_ETA, eta * 2.0);
    }

    if (divergence < PRICE_ERROR_TOLERANCE) {
      return { amounts: [...amounts], converged: true, iterations: iter + 1, equilibriumPrice: lambda, finalDivergence: divergence };
    }

    // Compute Newton direction
    const deltas = new Array(paths.length).fill(0);
    for (let i = 0; i < paths.length; i++) {
      if (!active[i]) continue;
      deltas[i] = (lambda - SPaSs[i]) / dSPaSs[i];
    }

    // Safe step size (prevent negative amounts)
    let maxSafeEta = Infinity;
    for (let i = 0; i < paths.length; i++) {
      if (deltas[i] < 0 && amounts[i] > 0) {
        const safe = -amounts[i] / deltas[i] * 0.95;
        maxSafeEta = Math.min(maxSafeEta, safe);
      }
    }
    let stepEta = Math.min(eta, maxSafeEta);

    // Trial step and backtracking
    let accepted = false;
    while (stepEta >= MIN_ETA) {
      const trialAmounts = amounts.map((a, i) => active[i] ? a + stepEta * deltas[i] : a);

      // Evaluate trial divergence
      let trialMaxSP = -Infinity, trialMinSP = Infinity;
      let trialValid = true;
      for (let i = 0; i < paths.length; i++) {
        if (!active[i]) continue;
        if (trialAmounts[i] <= 0) { trialValid = false; break; }
        const sp = Math.min(getSpotPriceForPath(paths[i], trialAmounts[i]), MAX_SP);
        if (sp > trialMaxSP) trialMaxSP = sp;
        if (sp < trialMinSP) trialMinSP = sp;
      }
      const trialDivergence = trialValid && trialMinSP > 0 ? (trialMaxSP - trialMinSP) / trialMinSP : Infinity;

      if (trialDivergence < divergence) {
        for (let i = 0; i < amounts.length; i++) amounts[i] = trialAmounts[i];
        eta = Math.min(INITIAL_ETA, stepEta * 1.5);
        accepted = true;
        break;
      }
      stepEta /= 2;
    }

    if (!accepted) break;

    // Redistribute negative amounts
    let redistRounds = 0;
    while (redistRounds < paths.length) {
      let needsRedist = false;
      for (let i = 0; i < paths.length; i++) {
        if (!active[i]) continue;
        if (amounts[i] < 0) {
          needsRedist = true;
          const deficit = -amounts[i];
          amounts[i] = 0;
          active[i] = false;
          distributeAmong(amounts, active, dSPaSs, deficit);
        } else if (amounts[i] > limits[i] && limits[i] > 0) {
          needsRedist = true;
          const excess = amounts[i] - limits[i];
          amounts[i] = limits[i];
          active[i] = false;
          distributeAmong(amounts, active, dSPaSs, excess);
        }
      }
      if (!needsRedist) break;
      redistRounds++;
    }

    // Fix rounding: ensure sum = totalAmount
    let sum = 0;
    let largestIdx = -1;
    let largestVal = -1;
    for (let i = 0; i < amounts.length; i++) {
      sum += amounts[i];
      if (amounts[i] > largestVal) {
        largestVal = amounts[i];
        largestIdx = i;
      }
    }
    if (largestIdx >= 0 && sum > 0) {
      amounts[largestIdx] += totalAmount - sum;
    }
  }

  return { amounts: bestAmounts, converged: false, iterations: MAX_ITERATIONS, equilibriumPrice: bestLambda, finalDivergence: bestDivergence };
}

function distributeAmong(amounts, active, derivatives, amount) {
  let totalWeight = 0;
  for (let i = 0; i < amounts.length; i++) {
    if (active[i] && amounts[i] > 0) {
      totalWeight += 1 / Math.max(derivatives[i], MIN_DERIV);
    }
  }
  if (totalWeight === 0) return;
  for (let i = 0; i < amounts.length; i++) {
    if (active[i] && amounts[i] > 0) {
      const share = amount * (1 / Math.max(derivatives[i], MIN_DERIV)) / totalWeight;
      amounts[i] += share;
    }
  }
}
