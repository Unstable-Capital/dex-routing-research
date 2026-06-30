// pfw-real.js — async, no-interpolation mirror of pfw.js findBestRoute.
//
// Line-for-line port of findBestRoute, except EVERY edge evaluation (BF candidate
// solve, post-swap overrides, line-search trial sims, apply_step re-sim) goes
// through an injected async `oracle(edge, amountIn, committed)` — pair with
// shared/fyndOracle.makeRealOracle to remove ALL interpolation from the search.
// SLOW by design: this is the ground-truth baseline. In-memory simulation to make
// it fast comes later.
//
// Documented simplification: edge.spotRate (used only for probe-gating price impact)
// is still the sampled near-zero rate from Edge construction — it controls
// exploration, not output. In the default 'fraction' probe mode it only matters as
// a >0 gate, so it does not affect the real-quoted outputs or the chosen split.

import { DEFAULT_PFW_CONFIG, splitAmount, normalizeFractions, fractionsToAmounts } from './pfw.js';
import { findSingleRouteReal } from '../bellman-ford/bf-real.js';

// ---- sync helpers (copied verbatim from pfw.js; pure, no oracle) ----
function gasCostOutputTokens(totalGas, gas, dst) {
  if (!gas || !gas.gasAware) return 0;
  const tpw = gas.tokenPerWei.get(dst.toLowerCase()) || 0;
  return Number(totalGas) * Number(gas.gasPriceWei) * tpw;
}
function gasCostInputTokens(totalGas, gas, src) {
  if (!gas || !gas.gasAware) return 0;
  const tpw = gas.tokenPerWei.get(src.toLowerCase()) || 0;
  return Number(totalGas) * Number(gas.gasPriceWei) * tpw;
}
function splitUniqueGas(allocations) {
  const seen = new Set();
  let g = 0n;
  for (const a of allocations) for (const e of a.pathEdges) {
    if (!seen.has(e.id)) { seen.add(e.id); g += BigInt(Math.round(e.gasCost)); }
  }
  return g;
}
function marginalPriceProduct(pathEdges) {
  let prod = 1;
  for (const edge of pathEdges) {
    const decAdj = Math.pow(10, edge.fromDecimals - edge.toDecimals);
    prod *= edge.spotRate * decAdj;
  }
  return prod;
}
function averagePriceImpact(allocations) {
  let weighted = 0;
  for (const a of allocations) {
    const first = a.pathEdges[0], last = a.pathEdges[a.pathEdges.length - 1];
    const amountInDec = Number(a.amountIn) / Math.pow(10, first.fromDecimals);
    const amountOutDec = Number(a.amountOut) / Math.pow(10, last.toDecimals);
    if (amountInDec <= 0 || a.marginalPriceProduct <= 0) continue;
    const idealOut = amountInDec * a.marginalPriceProduct;
    const pi = 1 - amountOutDec / idealOut;
    weighted += a.flowFraction * pi;
  }
  return weighted;
}
function pathKey(pathEdges) { return pathEdges.map(e => e.id).join('|'); }
function isDuplicatePath(candidateEdges, allocations) {
  const k = pathKey(candidateEdges);
  return allocations.some(a => pathKey(a.pathEdges) === k);
}

// ---- async helpers (oracle-driven) ----
async function simulatePath(pathEdges, amountIn, oracle, committed = new Map()) {
  let amt = BigInt(amountIn);
  for (const edge of pathEdges) {
    const c = committed.get(edge.id) || 0n;
    amt = await oracle(edge, amt, c);
  }
  return { amountOut: amt };
}
async function evaluateTotalOutput(paths, fractions, total, oracle) {
  const amounts = fractionsToAmounts(total, fractions);
  let totalOut = 0n;
  for (let i = 0; i < paths.length; i++) {
    if (amounts[i] === 0n) continue;
    const { amountOut } = await simulatePath(paths[i], amounts[i], oracle);
    totalOut += amountOut;
  }
  return totalOut;
}
async function buildPostSwapOverrides(allocations, oracle) {
  const committed = new Map();
  for (const alloc of allocations) {
    let amt = BigInt(alloc.amountIn);
    for (const edge of alloc.pathEdges) {
      const prev = committed.get(edge.id) || 0n;
      const out = await oracle(edge, amt, prev);
      committed.set(edge.id, prev + amt);
      amt = out;
    }
  }
  return committed;
}
// contention-corrected (executable) output of the final split, real curves.
async function evaluateSplitTrueOutput(allocations, oracle) {
  const committed = new Map();
  let total = 0n;
  for (const alloc of allocations) {
    let amt = BigInt(alloc.amountIn);
    for (const edge of alloc.pathEdges) {
      const prev = committed.get(edge.id) || 0n;
      const out = await oracle(edge, amt, prev);
      committed.set(edge.id, prev + amt);
      amt = out;
    }
    total += amt;
  }
  return total;
}
async function goldenSectionSearchAsync(f, lo, hi, maxEvals) {
  const invPhi = (Math.sqrt(5) - 1) / 2;
  let x1 = hi - invPhi * (hi - lo);
  let x2 = lo + invPhi * (hi - lo);
  let f1 = await f(x1), f2 = await f(x2);
  const remaining = Math.max(0, maxEvals - 2);
  for (let i = 0; i < remaining; i++) {
    if (f1 < f2) {
      lo = x1; x1 = x2; f1 = f2;
      x2 = lo + invPhi * (hi - lo); f2 = await f(x2);
    } else {
      hi = x2; x2 = x1; f2 = f1;
      x1 = hi - invPhi * (hi - lo); f1 = await f(x1);
    }
  }
  return f1 >= f2 ? x1 : x2;
}

/**
 * findBestRouteReal — no-interpolation PFW. Same control flow as findBestRoute;
 * `oracle` is async and hits real quotes. `totalOut` is the executable
 * (contention-corrected) real output. Also returns `indepOut` (independent-sum,
 * for parity with the interp pipeline's headline).
 */
export async function findBestRouteReal({ edgesFrom, src, dst, orderAmount, oracle, config = DEFAULT_PFW_CONFIG, gas = null }) {
  const cfg = { ...DEFAULT_PFW_CONFIG, ...config };
  const total = BigInt(orderAmount);

  const single = await findSingleRouteReal({ edgesFrom, src, dst, orderAmount: total, oracle, maxHops: cfg.maxHops, gas });
  if (!single) return { method: 'no-route', totalOut: 0n, paths: [], single: null };

  let allocations = [{
    pathEdges: single.hops.map(h => h.edge),
    flowFraction: 1.0,
    amountIn: total,
    amountOut: single.amountOut,
    marginalPriceProduct: marginalPriceProduct(single.hops.map(h => h.edge)),
  }];

  const gasCostInput = gasCostInputTokens(single.totalGas, gas, src);
  const gasCostFaithful = gasCostOutputTokens(single.totalGas, gas, dst);
  const useGasProbe = (cfg.probeMode === 'gas' || cfg.probeMode === 'gas-faithful') && gas && gas.gasAware;
  const computeProbe = (pi) => {
    if (pi <= 0) return null;
    const [maxProbe] = splitAmount(total, cfg.maxProbe);
    let probe;
    if (useGasProbe) {
      const gasCost = cfg.probeMode === 'gas-faithful' ? gasCostFaithful : gasCostInput;
      probe = BigInt(Math.ceil(gasCost / pi));
      if (probe > maxProbe) return null;
    } else {
      [probe] = splitAmount(total, cfg.probeFraction ?? cfg.minSplit);
      if (probe > maxProbe) return null;
    }
    if (probe <= 0n) probe = 1n;
    return probe;
  };

  if (computeProbe(averagePriceImpact(allocations)) === null) {
    return { method: 'single-path', totalOut: single.amountOut, indepOut: single.amountOut, single, paths: allocations };
  }

  for (let iter = 1; iter < cfg.maxPaths; iter++) {
    const pi = averagePriceImpact(allocations);
    const probe = computeProbe(pi);
    if (probe === null) break;

    const committed = await buildPostSwapOverrides(allocations, oracle);
    const candidate = await findSingleRouteReal({ edgesFrom, src, dst, orderAmount: probe, oracle, committed, maxHops: cfg.maxHops, gas });
    if (!candidate) break;
    const candEdges = candidate.hops.map(h => h.edge);
    if (isDuplicatePath(candEdges, allocations)) break;

    const existingPaths = allocations.map(a => a.pathEdges);
    const evaluateSplit = async (step) => {
      const trialFractions = allocations.map(a => a.flowFraction * (1 - step));
      trialFractions.push(step);
      const trialPaths = [...existingPaths, candEdges];
      const out = await evaluateTotalOutput(trialPaths, trialFractions, total, oracle);
      return Number(out);
    };
    const step = await goldenSectionSearchAsync(evaluateSplit, 0, 1, cfg.lineSearchEvals);
    if (step < cfg.minSplit) break;

    for (const a of allocations) a.flowFraction *= (1 - step);
    allocations.push({ pathEdges: candEdges, flowFraction: step, amountIn: 0n, amountOut: 0n, marginalPriceProduct: 0 });
    allocations = allocations.filter(a => a.flowFraction >= cfg.minSplit);
    const fracs = normalizeFractions(allocations.map(a => a.flowFraction));
    const amounts = fractionsToAmounts(total, fracs);
    for (let i = 0; i < allocations.length; i++) {
      allocations[i].flowFraction = fracs[i];
      allocations[i].amountIn = amounts[i];
      const sim = await simulatePath(allocations[i].pathEdges, amounts[i], oracle);
      allocations[i].amountOut = sim.amountOut;
      allocations[i].marginalPriceProduct = marginalPriceProduct(allocations[i].pathEdges);
    }
  }

  if (allocations.length <= 1) {
    return { method: 'single-path', totalOut: single.amountOut, indepOut: single.amountOut, single, paths: allocations };
  }
  const indepOut = allocations.reduce((s, a) => s + a.amountOut, 0n);
  const execOut = await evaluateSplitTrueOutput(allocations, oracle); // executable
  const singleNet = Number(execOut) - gasCostOutputTokens(splitUniqueGas(allocations), gas, dst);
  const singlePathNet = Number(single.amountOut) - gasCostOutputTokens(single.totalGas, gas, dst);
  if (singleNet > singlePathNet) {
    return { method: 'split', totalOut: execOut, indepOut, single, paths: allocations };
  }
  return { method: 'single-path-wins', totalOut: single.amountOut, indepOut, single, paths: allocations };
}
