// bf.js — faithful JS port of Fynd's BellmanFordAlgorithm (SPFA variant).
//
// Mirrors fynd-core/src/algorithm/bellman_ford.rs:
//   - run_spfa: amount[node]=best gross output reachable; relax edges over `max_hops`
//     rounds using an active-node wavefront (SPFA). Edge "weight" = oracle.getAmountOut
//     at the current accumulated amount, with post-swap `committed` degradation.
//   - path_has_conflict: forbid revisiting a NODE or a POOL via predecessor walk.
//   - reconstruct_path: walk predecessor[] from dst back to src.
//
// Differences from fynd, all faithful-in-spirit:
//   - oracle is sampled-curve (see fyndOracle.js) instead of live tycho-simulation.
//   - gross-output scoring (gas-unaware) for increment 1; gas hooks are stubbed.

/**
 * SPFA relaxation.
 * @param committed Map(edgeId -> BigInt cumulative committed input) for PFW degradation.
 * Returns { amount:Map(node->BigInt), predecessor:Map(node->{from,edge}) }.
 */
// net = gross - cumulGas * gasPriceWei * tokenPerWei[token]  (faithful to
// gas_adjusted_amount). Returns a float for comparison; amounts stay BigInt.
function gasAdjusted(grossBig, cumulGasBig, gas, token) {
  if (!gas || !gas.gasAware) return Number(grossBig);
  const tpw = gas.tokenPerWei.get(token) || 0;
  const cost = Number(cumulGasBig) * Number(gas.gasPriceWei) * tpw;
  return Number(grossBig) - cost;
}

export function runSPFA({ edgesFrom, src, dst, orderAmount, committed = new Map(), maxHops = 3, gas = null }) {
  const amount = new Map();      // node -> best gross output reachable (BigInt)
  const cumulGas = new Map();    // node -> cumulative gas units along best path (BigInt)
  const predecessor = new Map(); // node -> { from, edge }
  amount.set(src, BigInt(orderAmount));
  cumulGas.set(src, 0n);

  // walk predecessor chain from `fromNode`; true if targetNode or targetPool already on path
  function pathHasConflict(fromNode, targetNode, targetPool) {
    let cur = fromNode;
    while (true) {
      if (cur === targetNode) return true;
      const p = predecessor.get(cur);
      if (!p) return false;
      if (p.edge.pool === targetPool) return true;
      cur = p.from;
    }
  }

  let active = [src];
  for (let round = 0; round < maxHops; round++) {
    if (active.length === 0) break;
    const nextActive = new Set();
    // deterministic order (fynd sorts active nodes each round)
    active.sort();
    for (const u of active) {
      const au = amount.get(u);
      if (au === undefined || au === 0n) continue;
      const edges = edgesFrom.get(u) || [];
      for (const edge of edges) {
        const v = edge.to;
        // forbid revisiting node v or reusing pool already on the path to u
        if (pathHasConflict(u, v, edge.pool)) continue;
        const committedHere = committed.get(edge.id) || 0n;
        const out = edge.getAmountOut(au, committedHere);
        if (out <= 0n) continue;
        const candCumulGas = (cumulGas.get(u) || 0n) + BigInt(Math.round(edge.gasCost));
        const existing = amount.get(v);
        let better;
        if (existing === undefined) {
          better = true;
        } else if (gas && gas.gasAware) {
          // compare NET output (gross - gas cost in token-v units), faithful to fynd
          const netCand = gasAdjusted(out, candCumulGas, gas, v);
          const netExist = gasAdjusted(existing, cumulGas.get(v) || 0n, gas, v);
          better = netCand > netExist;
        } else {
          better = out > existing;
        }
        if (better) {
          amount.set(v, out);
          cumulGas.set(v, candCumulGas);
          predecessor.set(v, { from: u, edge });
          nextActive.add(v);
        }
      }
    }
    active = [...nextActive];
  }

  return { amount, cumulGas, predecessor };
}

// reconstruct ordered edge list src→dst from predecessor map
export function reconstructPath(predecessor, src, dst) {
  const edges = [];
  let cur = dst;
  const guard = new Set();
  while (cur !== src) {
    if (guard.has(cur)) throw new Error('cycle in predecessor chain');
    guard.add(cur);
    const p = predecessor.get(cur);
    if (!p) return null; // unreachable
    edges.push(p.edge);
    cur = p.from;
  }
  edges.reverse();
  return edges;
}

/**
 * find_single_route: SPFA then reconstruct. Returns the best single path.
 * @returns { hops:[{edge, amountIn, amountOut}], amountOut:BigInt } or null
 */
export function findSingleRoute({ edgesFrom, src, dst, orderAmount, committed = new Map(), maxHops = 3, gas = null }) {
  const { amount, predecessor } = runSPFA({ edgesFrom, src, dst, orderAmount, committed, maxHops, gas });
  if (!amount.get(dst)) return null;

  const pathEdges = reconstructPath(predecessor, src, dst);
  if (!pathEdges) return null;

  // recompute sequential amounts along the path (matches relaxation by forbid-revisit invariant)
  const hops = [];
  let amt = BigInt(orderAmount);
  let totalGas = 0n;
  for (const edge of pathEdges) {
    const committedHere = committed.get(edge.id) || 0n;
    const out = edge.getAmountOut(amt, committedHere);
    hops.push({ edge, amountIn: amt, amountOut: out });
    totalGas += BigInt(Math.round(edge.gasCost));
    amt = out;
  }
  return { hops, amountOut: amt, totalGas };
}
