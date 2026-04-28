export function findArb(pool, vLocal, Delta, Lambda) {
  Delta[0] = 0; Delta[1] = 0;
  Lambda[0] = 0; Lambda[1] = 0;
  let bestProfit = 0;

  const fwdResult = solveDirection(pool.marginalRates, pool.samples, pool.srcDecimals, pool.destDecimals, vLocal[0], vLocal[1]);
  if (fwdResult.profit > 0) {
    Delta[0] = fwdResult.delta;
    Lambda[1] = fwdResult.lambda;
    bestProfit = fwdResult.profit;
  }

  if (pool.reverseMarginalRates) {
    const revResult = solveDirection(pool.reverseMarginalRates, pool.reverseSamples, pool.destDecimals, pool.srcDecimals, vLocal[1], vLocal[0]);
    if (revResult.profit > bestProfit) {
      Delta[0] = 0; Lambda[1] = 0;
      Delta[1] = revResult.delta;
      Lambda[0] = revResult.lambda;
      bestProfit = revResult.profit;
    }
  }

  return { profit: bestProfit };
}

function solveDirection(marginalRates, samples, srcDecimals, destDecimals, vSrc, vDest) {
  if (!marginalRates || marginalRates.length === 0) return { delta: 0, lambda: 0, profit: 0 };

  const priceRatio = vSrc / vDest;

  if (marginalRates[0] <= priceRatio) {
    return { delta: 0, lambda: 0, profit: 0 };
  }

  const srcScale = 10 ** srcDecimals;
  const destScale = 10 ** destDecimals;

  let crossIdx = -1;
  for (let k = 1; k < marginalRates.length; k++) {
    if (marginalRates[k] <= priceRatio) {
      crossIdx = k;
      break;
    }
  }

  let interpInput, interpOutput;

  if (crossIdx === -1) {
    const lastSample = samples[samples.length - 1];
    interpInput = Number(lastSample.input) / srcScale;
    interpOutput = Number(lastSample.output) / destScale;
  } else {
    const prevRate = marginalRates[crossIdx - 1];
    const curRate = marginalRates[crossIdx];
    let frac;
    if (prevRate === curRate) {
      frac = 0.5;
    } else {
      frac = (prevRate - priceRatio) / (prevRate - curRate);
    }
    frac = Math.max(0, Math.min(1, frac));

    const s0 = samples[crossIdx];
    const s1 = samples[crossIdx + 1];
    interpInput = (Number(s0.input) + frac * Number(s1.input - s0.input)) / srcScale;
    interpOutput = (Number(s0.output) + frac * Number(s1.output - s0.output)) / destScale;
  }

  const profit = vDest * interpOutput - vSrc * interpInput;
  if (profit <= 0) return { delta: 0, lambda: 0, profit: 0 };

  return { delta: interpInput, lambda: interpOutput, profit };
}
