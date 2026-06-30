// bf-real.js — async, no-interpolation mirror of bf.js.
//
// Identical SPFA logic to bf.js, except every edge evaluation goes through an
// injected async `oracle(edge, amountIn, committed) -> Promise<BigInt>` instead of
// the interpolated `edge.getAmountOut`. Pair with shared/fyndOracle.makeRealOracle
// for the ground-truth (real paraswap-dex-lib) baseline. SLOW by design.
//
// The SEARCH logic is a line-for-line port of bf.js so that interp-vs-real is an
// apples-to-apples comparison on identical control flow — only the oracle differs.

function gasAdjusted(grossBig, cumulGasBig, gas, token) {
  if (!gas || !gas.gasAware) return Number(grossBig);
  const tpw = gas.tokenPerWei.get(token) || 0;
  const cost = Number(cumulGasBig) * Number(gas.gasPriceWei) * tpw;
  return Number(grossBig) - cost;
}

export async function runSPFAReal({ edgesFrom, src, dst, orderAmount, oracle, committed = new Map(), maxHops = 3, gas = null }) {
  const amount = new Map();
  const cumulGas = new Map();
  const predecessor = new Map();
  amount.set(src, BigInt(orderAmount));
  cumulGas.set(src, 0n);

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
    active.sort();
    for (const u of active) {
      const au = amount.get(u);
      if (au === undefined || au === 0n) continue;
      const edges = edgesFrom.get(u) || [];
      for (const edge of edges) {
        const v = edge.to;
        if (pathHasConflict(u, v, edge.pool)) continue;
        const committedHere = committed.get(edge.id) || 0n;
        const out = await oracle(edge, au, committedHere);
        if (out <= 0n) continue;
        const candCumulGas = (cumulGas.get(u) || 0n) + BigInt(Math.round(edge.gasCost));
        const existing = amount.get(v);
        let better;
        if (existing === undefined) {
          better = true;
        } else if (gas && gas.gasAware) {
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

export function reconstructPath(predecessor, src, dst) {
  const edges = [];
  let cur = dst;
  const guard = new Set();
  while (cur !== src) {
    if (guard.has(cur)) throw new Error('cycle in predecessor chain');
    guard.add(cur);
    const p = predecessor.get(cur);
    if (!p) return null;
    edges.push(p.edge);
    cur = p.from;
  }
  edges.reverse();
  return edges;
}

export async function findSingleRouteReal({ edgesFrom, src, dst, orderAmount, oracle, committed = new Map(), maxHops = 3, gas = null }) {
  const { amount, predecessor } = await runSPFAReal({ edgesFrom, src, dst, orderAmount, oracle, committed, maxHops, gas });
  if (!amount.get(dst)) return null;
  const pathEdges = reconstructPath(predecessor, src, dst);
  if (!pathEdges) return null;

  const hops = [];
  let amt = BigInt(orderAmount);
  let totalGas = 0n;
  for (const edge of pathEdges) {
    const committedHere = committed.get(edge.id) || 0n;
    const out = await oracle(edge, amt, committedHere);
    hops.push({ edge, amountIn: amt, amountOut: out });
    totalGas += BigInt(Math.round(edge.gasCost));
    amt = out;
  }
  return { hops, amountOut: amt, totalGas };
}
