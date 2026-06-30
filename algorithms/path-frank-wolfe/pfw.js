// pfw.js — faithful JS port of Fynd's PathFrankWolfeAlgorithm.
//
// Mirrors fynd-core/src/algorithm/path_frank_wolfe.rs + split_primitives.rs:
//   find_best_route:
//     1. initial single-path route via BF at full amount
//     2. probe gate (price-impact based; see note on gas below)
//     3. FW loop up to max_paths:
//          - probe_amount from current price impact
//          - candidate = BF on post-swap-degraded market (committed flow)
//          - dedup; golden-section line search for step_size; stop if < min_split
//          - apply_step: scale existing fractions by (1-step), add candidate, drop
//            sub-min_split paths, renormalize, re-simulate each path independently
//     4. build split route; keep it only if it beats single-path output
//
// Faithful structural choices:
//   - evaluate_total_output / apply_step simulate each path INDEPENDENTLY (committed=0),
//     exactly like fynd (cross-path contention is handled only via the degraded
//     candidate search, not within a trial evaluation).
//   - find_candidate_path degrades pools by cumulative committed flow == fynd's
//     build_post_swap_overrides.
//
// Increment-1 simplification (documented): GROSS-output scoring (gas-unaware), which
// is one of fynd's supported scoring modes (RouteScoringMode::GrossOutput). The
// gas-derived probe floor is replaced by a min_split-fraction probe. Gas-aware mode
// is a later increment.

import { findSingleRoute } from '../bellman-ford/bf.js';
import { requoteFinalExact } from '../../shared/fyndOracle.js';

export const DEFAULT_PFW_CONFIG = {
  maxPaths: 4,
  maxProbe: 0.25,
  minSplit: 0.05,
  lineSearchEvals: 12,
  maxHops: 3,
  // probeMode decouples gas's two jobs:
  //   'gas'         — probe = gas_cost(INPUT-token units)/price_impact. Principled and
  //                   dimensionally correct (fixes Fynd's output-token units bug, see
  //                   FYND_PROBE_BUG.md). Default.
  //   'gas-faithful'— probe = gas_cost(OUTPUT-token units)/price_impact. Reproduces
  //                   Fynd's bug exactly; use only to model real unpatched Fynd.
  //   'fraction'    — probe = minSplit fraction of total. Pure heuristic; ignores gas.
  // Net ranking (subtracting gas from output) is independent: it happens whenever a
  // gas context is supplied, regardless of probeMode.
  probeMode: 'gas',
};

// ---- split math (faithful to split_primitives.rs) ----

export function splitAmount(total, fraction) {
  const clamped = Math.max(0, Math.min(1, fraction));
  const scale = 1_000_000_000_000_000_000n;
  const numerator = BigInt(Math.floor(clamped * 1e18));
  const part = (BigInt(total) * numerator) / scale;
  const remainder = BigInt(total) - part;
  return [part, remainder];
}

export function normalizeFractions(fractions) {
  if (fractions.length === 0) throw new Error('empty fractions');
  if (fractions.some(f => f < 0)) throw new Error('negative fraction');
  const sum = fractions.reduce((a, b) => a + b, 0);
  if (sum === 0) throw new Error('all-zero fractions');
  return fractions.map(f => f / sum);
}

export function fractionsToAmounts(total, fractions) {
  const n = fractions.length;
  const amounts = [];
  let running = 0n;
  for (let i = 0; i < n - 1; i++) {
    const [part] = splitAmount(total, fractions[i]);
    running += part;
    amounts.push(part);
  }
  amounts.push(BigInt(total) - running); // last absorbs remainder
  return amounts;
}

export function goldenSectionSearch(f, lo, hi, maxEvals) {
  const invPhi = (Math.sqrt(5) - 1) / 2;
  let x1 = hi - invPhi * (hi - lo);
  let x2 = lo + invPhi * (hi - lo);
  let f1 = f(x1), f2 = f(x2);
  const remaining = Math.max(0, maxEvals - 2);
  for (let i = 0; i < remaining; i++) {
    if (f1 < f2) {
      lo = x1; x1 = x2; f1 = f2;
      x2 = lo + invPhi * (hi - lo); f2 = f(x2);
    } else {
      hi = x2; x2 = x1; f2 = f1;
      x1 = hi - invPhi * (hi - lo); f1 = f(x1);
    }
  }
  return f1 >= f2 ? x1 : x2;
}

// ---- path simulation (independent; committed=0), faithful to simulate_path ----
// A "path" is an ordered list of edges. amountIn flows through them sequentially.

function simulatePath(pathEdges, amountIn, committed = new Map()) {
  let amt = BigInt(amountIn);
  const hopResults = [];
  for (const edge of pathEdges) {
    const c = committed.get(edge.id) || 0n;
    const out = edge.getAmountOut(amt, c);
    hopResults.push({ amountIn: amt, amountOut: out });
    amt = out;
  }
  return { amountOut: amt, hopResults };
}

// total output across paths at given fractions (each path independent), faithful to
// evaluate_total_output (shared-hop gas dedup omitted in gross mode).
function evaluateTotalOutput(paths, fractions, total) {
  const amounts = fractionsToAmounts(total, fractions);
  let totalOut = 0n;
  for (let i = 0; i < paths.length; i++) {
    if (amounts[i] === 0n) continue;
    const { amountOut } = simulatePath(paths[i], amounts[i]);
    totalOut += amountOut;
  }
  return totalOut;
}

// cumulative committed-flow overrides == build_post_swap_overrides.
// Returns Map(edgeId -> cumulative committed input BigInt) across all allocations,
// processed in order so shared pools accumulate.
function buildPostSwapOverrides(allocations) {
  const committed = new Map();
  for (const alloc of allocations) {
    let amt = BigInt(alloc.amountIn);
    for (const edge of alloc.pathEdges) {
      const prev = committed.get(edge.id) || 0n;
      const out = edge.getAmountOut(amt, prev);
      committed.set(edge.id, prev + amt);
      amt = out;
    }
  }
  return committed;
}

// marginal_price_product: product of per-edge near-zero spot rates along a path,
// in decimal-normalized units. Used for price-impact (probe gating).
function marginalPriceProduct(pathEdges) {
  let prod = 1;
  for (const edge of pathEdges) {
    // spotRate is raw out/in; convert to decimal-normalized (out_dec per in_dec)
    const decAdj = Math.pow(10, edge.fromDecimals - edge.toDecimals);
    prod *= edge.spotRate * decAdj;
  }
  return prod;
}

// flow-weighted average price impact across allocations, faithful to
// compute_average_price_impact.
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

// Contention-corrected TRUE output: simulate all final paths SEQUENTIALLY with
// cumulative per-pool degradation (shared pools accumulate prior flow). This is
// the executable output, unlike evaluateTotalOutput which sims each path from
// committed=0 (and thus double-counts shared pools). Use to validate that a split
// genuinely beats the single path on-chain.
export function evaluateSplitTrueOutput(allocations) {
  const committed = new Map();
  let total = 0n;
  for (const alloc of allocations) {
    let amt = BigInt(alloc.amountIn);
    for (const edge of alloc.pathEdges) {
      const prev = committed.get(edge.id) || 0n;
      const out = edge.getAmountOut(amt, prev);
      committed.set(edge.id, prev + amt);
      amt = out;
    }
    total += amt;
  }
  return total;
}

function pathKey(pathEdges) { return pathEdges.map(e => e.id).join('|'); }
function isDuplicatePath(candidateEdges, allocations) {
  const k = pathKey(candidateEdges);
  return allocations.some(a => pathKey(a.pathEdges) === k);
}

/**
 * find_best_route — top-level PFW.
 * @returns { method, totalOut, paths:[{pathEdges, flowFraction, amountIn, amountOut}], single }
 */
// gas cost of a route in OUTPUT-token raw units. Correct for the net-output
// comparison (net amount is denominated in the output token).
function gasCostOutputTokens(totalGas, gas, dst) {
  if (!gas || !gas.gasAware) return 0;
  const tpw = gas.tokenPerWei.get(dst.toLowerCase()) || 0;
  return Number(totalGas) * Number(gas.gasPriceWei) * tpw;
}
// gas cost of a route in INPUT-token raw units. This is the dimensionally-correct
// quantity for the probe, since the probe is used as a BF order amount (input
// token) and compared against total_amount (input token). Fynd's bug: it reuses
// the OUTPUT-token gas cost here, collapsing the probe for cross-decimal/price
// pairs (see FYND_PROBE_BUG.md).
function gasCostInputTokens(totalGas, gas, src) {
  if (!gas || !gas.gasAware) return 0;
  const tpw = gas.tokenPerWei.get(src.toLowerCase()) || 0;
  return Number(totalGas) * Number(gas.gasPriceWei) * tpw;
}
// unique-pool gas across a split (shared pools executed once), faithful to seen_hops dedup.
function splitUniqueGas(allocations) {
  const seen = new Set();
  let g = 0n;
  for (const a of allocations) for (const e of a.pathEdges) {
    if (!seen.has(e.id)) { seen.add(e.id); g += BigInt(Math.round(e.gasCost)); }
  }
  return g;
}

export function findBestRoute({ edgesFrom, src, dst, orderAmount, config = DEFAULT_PFW_CONFIG, gas = null }) {
  const cfg = { ...DEFAULT_PFW_CONFIG, ...config };
  const total = BigInt(orderAmount);

  // Step 1: initial single-path BF
  const single = findSingleRoute({ edgesFrom, src, dst, orderAmount: total, maxHops: cfg.maxHops, gas });
  if (!single) return { method: 'no-route', totalOut: 0n, paths: [], single: null };

  let allocations = [{
    pathEdges: single.hops.map(h => h.edge),
    flowFraction: 1.0,
    amountIn: total,
    amountOut: single.amountOut,
    marginalPriceProduct: marginalPriceProduct(single.hops.map(h => h.edge)),
  }];

  // probe-amount helper.
  //  - gas-aware (faithful to compute_probe_amount): probe = ceil(gas_cost / price_impact),
  //    gated by max_probe. Returns null (no split) when price_impact too low vs gas.
  //  - gross mode: floor probe at min_split fraction (increment-1 behavior).
  // The probe is used as a BF *input* order amount, so it must be denominated in
  // the INPUT token. gasCostInput fixes Fynd's units bug: Fynd sizes the probe with
  // gas_cost_output_tokens (output token) which collapses it ~tokenPerWei[in]/[out]×
  // on cross-decimal/price pairs (see FYND_PROBE_BUG.md). gasCostOutput is kept only
  // for the net-output comparison below, where output-token units are correct.
  const gasCostInput = gasCostInputTokens(single.totalGas, gas, src);
  // 'gas-faithful' reproduces Fynd's bug exactly (output-token units as probe input);
  // used only to model real (unpatched) Fynd. 'gas' is our corrected default.
  const gasCostFaithful = gasCostOutputTokens(single.totalGas, gas, dst);
  // probe sizing is governed by probeMode, NOT by whether gas is used for ranking.
  const useGasProbe = (cfg.probeMode === 'gas' || cfg.probeMode === 'gas-faithful')
    && gas && gas.gasAware;
  const computeProbe = (pi) => {
    if (pi <= 0) return null;
    const [maxProbe] = splitAmount(total, cfg.maxProbe);
    let probe;
    if (useGasProbe) {
      // 'gas': INPUT-token units (dimensionally correct).
      // 'gas-faithful': OUTPUT-token units (Fynd's bug — collapses on cross pairs).
      const gasCost = cfg.probeMode === 'gas-faithful' ? gasCostFaithful : gasCostInput;
      probe = BigInt(Math.ceil(gasCost / pi));
      if (probe > maxProbe) return null;
    } else {
      // fraction probe — always explores. Sized by probeFraction (decoupled from
      // minSplit, which governs the path-drop / line-search-stop threshold).
      [probe] = splitAmount(total, cfg.probeFraction ?? cfg.minSplit);
      if (probe > maxProbe) return null;
    }
    if (probe <= 0n) probe = 1n;
    return probe;
  };

  const dbg = cfg.debug ? (...a) => console.error('[pfw]', ...a) : () => {};
  dbg(`initial pi=${averagePriceImpact(allocations).toFixed(6)} gasCost(inTok)=${gasCostInput.toFixed(1)} single=${single.amountOut}`);

  // probe gate
  if (computeProbe(averagePriceImpact(allocations)) === null) {
    dbg('GATE: probe null at init -> single path (price impact too low vs gas)');
    return { method: 'single-path', totalOut: single.amountOut, single,
             paths: allocations };
  }

  // Step 2: FW loop
  for (let iter = 1; iter < cfg.maxPaths; iter++) {
    const pi = averagePriceImpact(allocations);
    const probe = computeProbe(pi);
    if (probe === null) { dbg(`iter${iter}: probe null (pi=${pi.toFixed(6)}) -> stop`); break; }
    dbg(`iter${iter}: pi=${pi.toFixed(6)} probe=${probe} (${(Number(probe)/Number(total)*100).toExponential(2)}% of total)`);

    const committed = buildPostSwapOverrides(allocations);
    const candidate = findSingleRoute({
      edgesFrom, src, dst, orderAmount: probe, committed, maxHops: cfg.maxHops, gas,
    });
    if (!candidate) { dbg(`iter${iter}: no candidate -> stop`); break; }
    const candEdges = candidate.hops.map(h => h.edge);
    dbg(`iter${iter}: candidate = ${candEdges.map(e=>e.id.slice(0,18)).join(' ')}`);
    if (isDuplicatePath(candEdges, allocations)) { dbg(`iter${iter}: DUPLICATE candidate -> stop`); break; }

    // golden-section line search for step_size
    const existingPaths = allocations.map(a => a.pathEdges);
    const evaluateSplit = (step) => {
      const trialFractions = allocations.map(a => a.flowFraction * (1 - step));
      trialFractions.push(step);
      const trialPaths = [...existingPaths, candEdges];
      const out = evaluateTotalOutput(trialPaths, trialFractions, total);
      return Number(out);
    };
    const step = goldenSectionSearch(evaluateSplit, 0, 1, cfg.lineSearchEvals);
    if (step < cfg.minSplit) break;

    // apply_step
    for (const a of allocations) a.flowFraction *= (1 - step);
    allocations.push({ pathEdges: candEdges, flowFraction: step, amountIn: 0n, amountOut: 0n, marginalPriceProduct: 0 });
    allocations = allocations.filter(a => a.flowFraction >= cfg.minSplit);
    let fracs = normalizeFractions(allocations.map(a => a.flowFraction));
    const amounts = fractionsToAmounts(total, fracs);
    for (let i = 0; i < allocations.length; i++) {
      allocations[i].flowFraction = fracs[i];
      allocations[i].amountIn = amounts[i];
      const sim = simulatePath(allocations[i].pathEdges, amounts[i]);
      allocations[i].amountOut = sim.amountOut;
      allocations[i].marginalPriceProduct = marginalPriceProduct(allocations[i].pathEdges);
    }
  }

  // Step 3: compare split vs single by NET output (faithful to fynd's net comparison).
  if (allocations.length <= 1) {
    return { method: 'single-path', totalOut: single.amountOut, single, paths: allocations };
  }
  const splitOut = allocations.reduce((s, a) => s + a.amountOut, 0n);
  const singleNet = Number(single.amountOut) - gasCostOutputTokens(single.totalGas, gas, dst);
  const splitNet = Number(splitOut) - gasCostOutputTokens(splitUniqueGas(allocations), gas, dst);
  if (splitNet > singleNet) {
    return { method: 'split', totalOut: splitOut, splitNet, singleNet, single, paths: allocations };
  }
  return { method: 'single-path-wins', totalOut: single.amountOut, splitNet, singleNet, single, paths: allocations };
}

/**
 * findBestRouteExecutable — the DEFAULT entry point.
 *
 * Runs PFW on the fast interpolated curves to SELECT the split, then re-quotes
 * that exact selection against real paraswap-dex-lib (contention-corrected) so the
 * headline output is the EXECUTABLE number, not the interpolated independent-sum
 * estimate. `totalOut` is set to the executable output; the interpolated figures
 * are preserved under `interpTotalOut` / `requote` for transparency.
 *
 * Requires `pricing` + `blockNumber`. Without them it degrades to the interpolated
 * result (so callers in pure-offline tests still work).
 */
export async function findBestRouteExecutable({
  edgesFrom, src, dst, orderAmount, config = DEFAULT_PFW_CONFIG, gas = null,
  pricing = null, chain = 'mainnet', blockNumber = null,
}) {
  const route = findBestRoute({ edgesFrom, src, dst, orderAmount, config, gas });
  if (!pricing || !blockNumber || !route.paths || route.paths.length === 0) {
    return { ...route, interpTotalOut: route.totalOut, executableOut: route.totalOut, requote: null };
  }
  const rq = await requoteFinalExact({ pricing, chain, allocations: route.paths, blockNumber });
  return {
    ...route,
    interpTotalOut: route.totalOut,   // interpolated independent-sum (old headline)
    interpTrueOut: rq.interpOut,      // interpolated, contention-corrected
    executableOut: rq.realOut,        // REAL, contention-corrected (executable)
    totalOut: rq.realOut,             // default headline := executable
    requote: rq,
  };
}
