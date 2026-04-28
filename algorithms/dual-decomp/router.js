import { buildTokenNetwork } from './network.js';
import { createSwapObjective } from './objective.js';
import { findArb } from './findArb.js';
import { bfgsMinimize } from './optimizer.js';
import { gasAwareComparison } from './gasCompare.js';

export async function routeRecord({ adapters, record, directPools, multiHopPaths, gasPrice, ethToOutputRate, sampledPools }) {
  const { chain, srcToken, destToken, amount: inputAmount, blockNumber } = record;

  if (!sampledPools || sampledPools.length === 0) {
    return emptyResult();
  }

  const network = buildTokenNetwork({ srcToken, destToken, chain, pools: sampledPools });
  const { tokenIndex, n, pools } = network;
  const srcIdx = tokenIndex.get(srcToken.address.toLowerCase());
  const destIdx = tokenIndex.get(destToken.address.toLowerCase());

  if (pools.length === 0) return emptyResult();

  const normalizedDelta = Number(inputAmount) / (10 ** srcToken.decimals);
  const objective = createSwapObjective(srcIdx, destIdx, normalizedDelta);

  const nu = initializeDualVariable(n, srcIdx, destIdx, pools);

  const m = pools.length;
  const Deltas = pools.map(() => new Float64Array(2));
  const Lambdas = pools.map(() => new Float64Array(2));
  const regEps = 1e-8;
  const nuInit = Float64Array.from(nu);

  function dualObjective(nuVec) {
    let val = objective.f(nuVec);
    if (!isFinite(val)) return Infinity;

    val += (regEps / 2) * squaredDist(nuVec, nuInit);

    for (let i = 0; i < m; i++) {
      const pool = pools[i];
      const vLocal = [nuVec[pool.Ai[0]], nuVec[pool.Ai[1]]];
      findArb(pool, vLocal, Deltas[i], Lambdas[i]);
      val += vLocal[0] * (Lambdas[i][0] - Deltas[i][0])
           + vLocal[1] * (Lambdas[i][1] - Deltas[i][1]);
    }

    return val;
  }

  const G = new Float64Array(n);
  function dualGradient(nuVec) {
    objective.grad(nuVec, G);
    if (!isFinite(G[0])) return Float64Array.from(G);

    for (let i = 0; i < n; i++) G[i] += regEps * (nuVec[i] - nuInit[i]);

    for (let i = 0; i < m; i++) {
      const pool = pools[i];
      const vLocal = [nuVec[pool.Ai[0]], nuVec[pool.Ai[1]]];
      findArb(pool, vLocal, Deltas[i], Lambdas[i]);
      G[pool.Ai[0]] += Lambdas[i][0] - Deltas[i][0];
      G[pool.Ai[1]] += Lambdas[i][1] - Deltas[i][1];
    }

    return Float64Array.from(G);
  }

  const lowerBounds = new Float64Array(n);
  const upperBounds = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    lowerBounds[i] = objective.lowerBounds[i] || 1e-8;
    upperBounds[i] = objective.upperBounds[i] || Infinity;
  }

  const result = bfgsMinimize({
    objective: dualObjective,
    gradient: dualGradient,
    x0: nu,
    lowerBounds,
    upperBounds,
    maxIterations: 500,
    maxFnEvals: 1000,
    factr: 1e1,
    pgtol: 1e-5
  });

  const nuOpt = result.x;
  for (let i = 0; i < m; i++) {
    const pool = pools[i];
    const vLocal = [nuOpt[pool.Ai[0]], nuOpt[pool.Ai[1]]];
    findArb(pool, vLocal, Deltas[i], Lambdas[i]);
  }

  const Psi = new Float64Array(n);
  for (let i = 0; i < m; i++) {
    const pool = pools[i];
    Psi[pool.Ai[0]] += Lambdas[i][0] - Deltas[i][0];
    Psi[pool.Ai[1]] += Lambdas[i][1] - Deltas[i][1];
  }

  let flowResidual = 0;
  for (let j = 0; j < n; j++) {
    if (j === srcIdx || j === destIdx) continue;
    const residual = Math.abs(Psi[j]) / Math.max(Math.abs(normalizedDelta), 1e-12);
    if (residual > flowResidual) flowResidual = residual;
  }

  const allocations = extractAllocations(pools, Deltas, Lambdas, m, srcIdx, destIdx, tokenIndex);
  if (allocations.length === 0) return emptyResult();

  rescaleAllocations(allocations, inputAmount, srcToken.decimals, srcIdx, tokenIndex);

  const reQuotedOutput = await reQuoteAllocations(allocations, adapters, chain, blockNumber, tokenIndex, srcIdx, destIdx, srcToken, destToken);

  let totalGas = 0;
  const activePoolCount = allocations.filter(a => a.amountIn > 0n).length;
  for (const a of allocations) {
    if (a.amountIn > 0n) totalGas += a.pool.gasEstimate;
  }
  if (activePoolCount > 1) totalGas += (activePoolCount - 1) * 30000;

  const multiPoolResult = {
    totalOutput: reQuotedOutput,
    gasEstimate: totalGas,
    routeType: 'dual-decomp-multi',
    allocations
  };

  const finalResult = await gasAwareComparison({
    multiPoolResult, adapters, record, directPools, multiHopPaths, gasPrice, ethToOutputRate
  });

  return {
    totalOutput: finalResult.totalOutput,
    gasEstimate: finalResult.gasEstimate,
    routeType: finalResult.routeType,
    allocations: finalResult.allocations,
    equilibriumPrices: Array.from(nuOpt),
    convergedInIterations: result.iterations,
    flowResidual,
    activePoolCount
  };
}

function emptyResult() {
  return {
    totalOutput: 0n,
    gasEstimate: 0,
    routeType: 'none',
    allocations: [],
    equilibriumPrices: [],
    convergedInIterations: 0,
    flowResidual: 0,
    activePoolCount: 0
  };
}

function initializeDualVariable(n, srcIdx, destIdx, pools) {
  const nu = new Float64Array(n).fill(1.0);
  nu[destIdx] = 1.0 + 1e-8;

  let bestRate = 0;
  for (const pool of pools) {
    if (pool.Ai[0] === srcIdx && pool.Ai[1] === destIdx && pool.marginalRates && pool.marginalRates.length > 0) {
      if (pool.marginalRates[0] > bestRate) bestRate = pool.marginalRates[0];
    }
  }
  if (bestRate > 0) nu[srcIdx] = bestRate;

  for (const pool of pools) {
    const a0 = pool.Ai[0];
    const a1 = pool.Ai[1];
    if (a1 === destIdx && a0 !== srcIdx && pool.marginalRates && pool.marginalRates.length > 0 && pool.marginalRates[0] > 0) {
      nu[a0] = Math.max(nu[a0], pool.marginalRates[0]);
    }
    if (a0 === destIdx && a1 !== srcIdx && pool.reverseMarginalRates && pool.reverseMarginalRates.length > 0 && pool.reverseMarginalRates[0] > 0) {
      nu[a1] = Math.max(nu[a1], pool.reverseMarginalRates[0]);
    }
  }

  return nu;
}

function extractAllocations(pools, Deltas, Lambdas, m, srcIdx, destIdx, tokenIndex) {
  const allocations = [];
  for (let i = 0; i < m; i++) {
    const pool = pools[i];
    const D = Deltas[i];
    const L = Lambdas[i];

    if (D[0] > 1e-12 || D[1] > 1e-12) {
      const isForward = D[0] > D[1];
      allocations.push({
        pool,
        isForward,
        floatAmountIn: isForward ? D[0] : D[1],
        floatAmountOut: isForward ? L[1] : L[0],
        amountIn: 0n,
        amountOut: 0n,
        srcGlobalIdx: isForward ? pool.Ai[0] : pool.Ai[1],
        destGlobalIdx: isForward ? pool.Ai[1] : pool.Ai[0]
      });
    }
  }
  return allocations;
}

function rescaleAllocations(allocations, inputAmount, srcDecimals, srcIdx, tokenIndex) {
  const srcScale = 10 ** srcDecimals;

  const leg1Allocs = allocations.filter(a => a.srcGlobalIdx === srcIdx);
  const totalFloat = leg1Allocs.reduce((s, a) => s + a.floatAmountIn, 0);

  if (totalFloat <= 0) return;

  let allocated = 0n;
  for (let i = 0; i < leg1Allocs.length; i++) {
    const a = leg1Allocs[i];
    if (i === leg1Allocs.length - 1) {
      a.amountIn = inputAmount - allocated;
    } else {
      a.amountIn = BigInt(Math.round(a.floatAmountIn / totalFloat * Number(inputAmount)));
      allocated += a.amountIn;
    }
  }

  for (const a of allocations) {
    if (a.srcGlobalIdx !== srcIdx) {
      const inDecimals = a.isForward ? a.pool.srcDecimals : a.pool.destDecimals;
      a.amountIn = BigInt(Math.round(a.floatAmountIn * (10 ** inDecimals)));
    }
    const outDecimals = a.isForward ? a.pool.destDecimals : a.pool.srcDecimals;
    a.amountOut = BigInt(Math.round(a.floatAmountOut * (10 ** outDecimals)));
  }
}

async function reQuoteAllocations(allocations, adapters, chain, blockNumber, tokenIndex, srcIdx, destIdx, srcToken, destToken) {
  const directAllocs = allocations.filter(a => a.srcGlobalIdx === srcIdx && a.destGlobalIdx === destIdx);
  const leg1Allocs = allocations.filter(a => a.srcGlobalIdx === srcIdx && a.destGlobalIdx !== destIdx);
  const leg2Allocs = allocations.filter(a => a.destGlobalIdx === destIdx && a.srcGlobalIdx !== srcIdx);

  let totalOutput = 0n;

  for (const alloc of directAllocs) {
    const exactOutput = await reQuoteSinglePool(alloc, adapters, chain, blockNumber);
    alloc.amountOut = exactOutput;
    totalOutput += exactOutput;
  }

  const intermediaryGroups = new Map();
  for (const alloc of leg1Allocs) {
    const mIdx = alloc.destGlobalIdx;
    if (!intermediaryGroups.has(mIdx)) intermediaryGroups.set(mIdx, { leg1: [], leg2: [] });
    intermediaryGroups.get(mIdx).leg1.push(alloc);
  }
  for (const alloc of leg2Allocs) {
    const mIdx = alloc.srcGlobalIdx;
    if (!intermediaryGroups.has(mIdx)) intermediaryGroups.set(mIdx, { leg1: [], leg2: [] });
    intermediaryGroups.get(mIdx).leg2.push(alloc);
  }

  for (const [mIdx, group] of intermediaryGroups) {
    let totalMProduced = 0n;
    for (const alloc of group.leg1) {
      const exactOutput = await reQuoteSinglePool(alloc, adapters, chain, blockNumber);
      alloc.amountOut = exactOutput;
      totalMProduced += exactOutput;
    }

    if (totalMProduced === 0n) continue;

    const totalMAllocated = group.leg2.reduce((s, a) => s + a.amountIn, 0n);
    if (totalMAllocated === 0n) continue;

    for (const alloc of group.leg2) {
      const exactMInput = totalMProduced * alloc.amountIn / totalMAllocated;
      alloc.amountIn = exactMInput;
      const exactOutput = await reQuoteSinglePool(alloc, adapters, chain, blockNumber);
      alloc.amountOut = exactOutput;
      totalOutput += exactOutput;
    }
  }

  return totalOutput;
}

async function reQuoteSinglePool(alloc, adapters, chain, blockNumber) {
  const src = alloc.isForward ? alloc.pool.srcTokenInfo : alloc.pool.destTokenInfo;
  const dst = alloc.isForward ? alloc.pool.destTokenInfo : alloc.pool.srcTokenInfo;

  if (alloc.amountIn <= 0n) return alloc.amountOut;

  // Try 1: re-quote with pool address filter
  try {
    const results = await adapters.quotePool({
      chain, exchange: alloc.pool.exchange,
      srcToken: src, destToken: dst,
      amounts: [alloc.amountIn],
      blockNumber,
      poolAddresses: [alloc.pool.poolAddress]
    });
    const output = findBestOutput(results, alloc.pool.poolAddress);
    if (output > 0n) return output;
  } catch {}

  // Try 2: re-quote WITHOUT pool address filter (lets adapter find the pool itself)
  try {
    const results = await adapters.quotePool({
      chain, exchange: alloc.pool.exchange,
      srcToken: src, destToken: dst,
      amounts: [alloc.amountIn],
      blockNumber,
      poolAddresses: []
    });
    const output = findBestOutput(results, alloc.pool.poolAddress);
    if (output > 0n) return output;
  } catch {}

  // Fallback: interpolate from pre-sampled curve
  return interpolateFromSamples(alloc);
}

function findBestOutput(results, targetPoolAddress) {
  if (!results || results.length === 0) return 0n;
  const targetAddr = targetPoolAddress.toLowerCase();
  const matching = results.find(r =>
    r.poolAddress && r.poolAddress.toLowerCase() === targetAddr && r.prices && r.prices[0] > 0n
  );
  if (matching) return matching.prices[0];
  for (const r of results) {
    if (r.prices && r.prices[0] > 0n) return r.prices[0];
  }
  return 0n;
}

function interpolateFromSamples(alloc) {
  const samples = alloc.isForward ? alloc.pool.samples : alloc.pool.reverseSamples;
  if (!samples || samples.length < 2) return alloc.amountOut;

  const target = alloc.amountIn;
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].input >= target) {
      if (samples[i].input === samples[i - 1].input) return samples[i].output;
      const frac = Number(target - samples[i - 1].input) / Number(samples[i].input - samples[i - 1].input);
      const interpOutput = samples[i - 1].output +
        BigInt(Math.round(frac * Number(samples[i].output - samples[i - 1].output)));
      return interpOutput;
    }
  }
  return samples[samples.length - 1].output;
}

function squaredDist(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2;
  return s;
}
