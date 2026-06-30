// fyndOracle.js — graph + per-edge quote oracle for the faithful Fynd BF/PFW port.
//
// Fynd's algorithms call `sim.get_amount_out(amount, tokenIn, tokenOut)` per edge
// during relaxation, and PFW re-runs that against pools "degraded" by prior
// committed flow (build_post_swap_overrides). We reproduce this with a SAMPLED
// CUMULATIVE CURVE per edge:
//
//   f_edge(x) = output for cumulative input x (from zero), sampled via paraswap
//               getPoolPrices and stored as (sampleAmounts[], sampleOutputs[]).
//
//   getAmountOut(edge, amountIn, committed=0) = f(committed + amountIn) - f(committed)
//
// This matches Fynd exactly: a fresh swap sees f(amountIn); a swap on a pool that
// already absorbed `committed` sees the marginal slice f(committed+amountIn)-f(committed).
//
// An "edge" is ONE pool for ONE directed token pair (parallel edges allowed), so
// intra-hop pool-splitting emerges naturally from PFW's path-splitting — exactly
// like Fynd, where edges are per-pool and two paths can differ only by which pool
// they use for a shared hop.

const SAMPLE_FRACTIONS = [
  0, 0.005, 0.01, 0.02, 0.04, 0.07, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5,
  0.6, 0.7, 0.8, 0.9, 1.0, 1.15, 1.3,
]; // geometric-ish grid; >1.0 points give headroom for committed+amountIn overshoot

function lerpBig(x0, y0, x1, y1, x) {
  // linear interpolation in float space (amounts are large; float ok for routing)
  if (x1 === x0) return y0;
  const t = (x - x0) / (x1 - x0);
  return y0 + t * (y1 - y0);
}

export class Edge {
  constructor({ id, pool, exchange, from, to, fromDecimals, toDecimals, sampleAmounts, sampleOutputs, gasCost }) {
    this.id = id;                 // unique: `${pool}:${from}->${to}`
    this.pool = pool;
    this.exchange = exchange;
    this.from = from.toLowerCase();
    this.to = to.toLowerCase();
    this.fromDecimals = fromDecimals;
    this.toDecimals = toDecimals;
    this.gasCost = gasCost || 0;
    // store curves as floats for fast interpolation
    this.xs = sampleAmounts.map(a => Number(a));
    this.ys = sampleOutputs.map(a => Number(a));
    // Sanitize to a monotonic non-decreasing cumulative curve. paraswap returns
    // 0 when an amount exceeds the pool's fillable liquidity — that's a PLATEAU
    // (no more output available), not zero output. Replace any value that drops
    // below the running max (incl. trailing zeros) with the running max so the
    // curve plateaus instead of collapsing. Without this, deep-but-finite pools
    // (Fluid, Curve) get dropped or mis-priced at large sizes.
    let runMax = 0;
    for (let i = 0; i < this.ys.length; i++) {
      if (this.ys[i] >= runMax) runMax = this.ys[i];
      else this.ys[i] = runMax; // plateau
    }
    this.maxX = this.xs[this.xs.length - 1];
    // marginal rate at near-zero (output per input), for price-impact / ideal calc
    this.spotRate = this.xs.length >= 2 && this.xs[1] > 0
      ? (this.ys[1] - this.ys[0]) / (this.xs[1] - this.xs[0])
      : 0;
  }

  // cumulative output for cumulative input x (float). clamp+extrapolate at ends.
  _cum(x) {
    const xs = this.xs, ys = this.ys;
    if (x <= 0) return 0;
    if (x <= xs[0]) return lerpBig(0, 0, xs[0], ys[0], x);
    for (let i = 1; i < xs.length; i++) {
      if (x <= xs[i]) return lerpBig(xs[i - 1], ys[i - 1], xs[i], ys[i], x);
    }
    // beyond max sample: extrapolate flat at the last marginal slope (conservative)
    const n = xs.length;
    const lastSlope = (ys[n - 1] - ys[n - 2]) / (xs[n - 1] - xs[n - 2]);
    return ys[n - 1] + lastSlope * (x - xs[n - 1]);
  }

  // marginal output for `amountIn` given `committed` already pushed through this edge
  getAmountOut(amountIn, committed = 0) {
    const a = Number(amountIn);
    const c = Number(committed);
    if (a <= 0) return 0n;
    const out = this._cum(c + a) - this._cum(c);
    return out > 0 ? BigInt(Math.floor(out)) : 0n;
  }
}

// Decimals for the tokens we use (extend as needed).
export const DECIMALS = {
  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 6,   // USDC
  '0xdac17f958d2ee523a2206206994597c13d831ec7': 6,   // USDT
  '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599': 8,   // WBTC
  '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': 18,  // WETH
  '0x6b175474e89094c44da98b954eedeac495271d0f': 18,  // DAI
  '0x4c9edd5852cd905f086c759e8383e09bff1e68b3': 18,  // USDe
  '0x9d39a5de30e57443bff2a8307a4256c8797a3497': 18,  // sUSDe
  '0xc139190f447e929f090edeb554d95abb8b18ac1c': 18,  // USDtb
};
export const decOf = (addr) => DECIMALS[addr.toLowerCase()] ?? 18;

const WETH_ADDR = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';

/**
 * Gas context for gas-aware mode, faithful to fynd's gas_price_wei + TokenGasPrices.
 *   gasPriceWei : current/base gas price (wei per gas unit).
 *   tokenPerWei : Map(token -> raw-token units per 1 wei of ETH), used as
 *                 fynd's Price (numerator/denominator). tokenPerWei[t] =
 *                 (raw t per 1 ETH) / 1e18. WETH -> 1.
 * gas_cost_in_token = cumulGas * gasPriceWei * tokenPerWei[token].
 */
export async function buildGasContext({ pricing, chain = 'mainnet', nodes, blockNumber }) {
  const provider = pricing.systems[chain].helper.provider;
  let gasPriceWei;
  try {
    // historical base fee at the block (faithful for replay); fall back to gasPrice
    const blk = await provider.getBlock(blockNumber);
    gasPriceWei = blk?.baseFeePerGas ? BigInt(blk.baseFeePerGas) : BigInt(await provider.send('eth_gasPrice', []));
  } catch {
    gasPriceWei = 1_000_000_000n; // 1 gwei fallback
  }

  const tokenPerWei = new Map();
  const oneEth = 10n ** 18n;
  for (const t of nodes) {
    const a = t.toLowerCase();
    if (a === WETH_ADDR) { tokenPerWei.set(a, 1.0); continue; }
    try {
      const q = await pricing.quoteAllAdapters({
        chain,
        srcToken: { address: WETH_ADDR, decimals: 18 },
        destToken: { address: a, decimals: decOf(a) },
        amounts: [0n, oneEth],
        blockNumber,
      });
      let best = 0n;
      for (const p of q) { const o = BigInt(p.prices?.[1] || 0); if (o > best) best = o; }
      // raw token per 1 ETH = best; per wei = best / 1e18
      tokenPerWei.set(a, best > 0n ? Number(best) / 1e18 : 0);
    } catch { tokenPerWei.set(a, 0); }
  }
  return { gasAware: true, gasPriceWei, tokenPerWei };
}

function buildSampleAmounts(maxIn) {
  // maxIn is a BigInt cap; produce BigInt sample points along SAMPLE_FRACTIONS
  return SAMPLE_FRACTIONS.map(f => {
    if (f === 0) return 0n;
    const v = BigInt(Math.floor(Number(maxIn) * f));
    return v > 0n ? v : 1n;
  });
}

/**
 * Build the routing graph for a single (src,dst) order over a connector set.
 * Returns { nodes:Set, edgesFrom:Map(token→Edge[]), allEdges:Edge[] }.
 *
 * Sampling range per node: maxIn[node] = how much of `node` could ever flow.
 *   maxIn[src] = totalAmount.
 *   maxIn[other] = best single-pool output of (src→other) at maxIn[src], *1.3 headroom.
 *     (computed in a first pass over src's outgoing edges; defaults to a stable-rate
 *      estimate when src can't directly reach the node.)
 */
// Map paraswap exchange names → Tycho protocol families, for restricting our
// universe to exactly what hosted Fynd indexes (faithfulness comparison).
export const TYCHO_9_EXCHANGES = new Set([
  'UniswapV2', 'UniswapV3', 'UniswapV4',
  'PancakeSwapV2', 'PancakeswapV3',
  'SushiSwap',
  'FluidDex', 'FluidDexLite',
  'Ekubo', 'EkuboV3',
]);

export async function buildGraph({ pricing, chain = 'mainnet', src, dst, connectors, totalAmount, blockNumber, allowExchanges = null }) {
  const srcA = src.toLowerCase(), dstA = dst.toLowerCase();
  const nodes = new Set([srcA, dstA, ...connectors.map(c => c.toLowerCase())]);
  nodes.delete(undefined);

  const nodeList = [...nodes];

  // ---- Pass 1: learn maxIn[node] via a spot probe from src ----
  const maxIn = { [srcA]: BigInt(totalAmount) };
  // small probe = 0.1% of total to estimate src→node rate
  const probe = BigInt(totalAmount) / 1000n || 1n;
  for (const node of nodeList) {
    if (node === srcA) continue;
    try {
      const q = await pricing.quoteAllAdapters({
        chain,
        srcToken: { address: srcA, decimals: decOf(srcA) },
        destToken: { address: node, decimals: decOf(node) },
        amounts: [0n, probe],
        blockNumber,
      });
      let best = 0n;
      for (const p of q) { const o = BigInt(p.prices?.[1] || 0); if (o > best) best = o; }
      if (best > 0n) {
        // rate = out per probe; scale to totalAmount, +30% headroom
        maxIn[node] = (best * BigInt(totalAmount) / probe) * 13n / 10n;
      }
    } catch {}
    if (!maxIn[node] || maxIn[node] === 0n) {
      // fallback: assume ~1:1 in decimal terms (stable-ish) scaled by decimals
      const scale = 10n ** BigInt(decOf(node)) ;
      const srcScale = 10n ** BigInt(decOf(srcA));
      maxIn[node] = BigInt(totalAmount) * scale / srcScale * 13n / 10n || BigInt(totalAmount);
    }
  }

  // ---- Pass 2: sample every directed edge a→b (a≠b) over [0, maxIn[a]] ----
  const edgesFrom = new Map();
  const allEdges = [];
  for (const a of nodeList) edgesFrom.set(a, []);

  for (const a of nodeList) {
    const sampleAmts = buildSampleAmounts(maxIn[a]);
    for (const b of nodeList) {
      if (a === b) continue;
      // dst has no outgoing edges we care about (terminal)
      if (a === dstA) continue;
      let quotes;
      try {
        quotes = await pricing.quoteAllAdapters({
          chain,
          srcToken: { address: a, decimals: decOf(a) },
          destToken: { address: b, decimals: decOf(b) },
          amounts: sampleAmts,
          blockNumber,
        });
      } catch { continue; }
      if (!quotes || quotes.length === 0) continue;
      // one Edge per unique pool
      const seen = new Set();
      for (const q of quotes) {
        const pool = (q.poolAddresses || [])[0];
        if (!pool) continue;
        if (allowExchanges && !allowExchanges.has(q.exchange)) continue; // restrict universe
        const key = pool.toLowerCase();
        if (seen.has(key)) continue;
        if (!q.prices || q.prices.length !== sampleAmts.length) continue;
        const outs = q.prices.map(p => BigInt(p || 0));
        if (outs.every(o => o === 0n)) continue; // truly no liquidity (Edge plateaus trailing 0s)
        seen.add(key);
        const edge = new Edge({
          id: `${key}:${a}->${b}`,
          pool: key,
          exchange: q.exchange,
          from: a, to: b,
          fromDecimals: decOf(a), toDecimals: decOf(b),
          sampleAmounts: sampleAmts,
          sampleOutputs: outs,
          gasCost: typeof q.gasCost === 'number' ? q.gasCost : 150000,
        });
        edgesFrom.get(a).push(edge);
        allEdges.push(edge);
      }
    }
  }

  return { nodes, edgesFrom, allEdges, maxIn };
}

/**
 * Real single-leg quote: marginal output of `amountIn` through `edge.pool` given
 * `committed` already pushed through it, via paraswap-dex-lib (NO interpolation).
 *   realCum(x) = the pool's quoted output for a single swap of size x.
 *   out = realCum(committed+amountIn) − realCum(committed).
 * Always anchors at 0 (some adapters, notably UniswapV3, return 0 for the first
 * element of a [large, larger] amounts array; the 0 anchor forces the from-zero
 * cumulative curve). Returns { out, exact, rawLo, rawHi }; exact=false means the
 * adapter couldn't price the pool at that size (caller should fall back to interp).
 */
export async function realLegOut({ pricing, chain = 'mainnet', blockNumber, edge, amountIn, committed = 0n, dexKeys = null }) {
  const amt = BigInt(amountIn), c = BigInt(committed);
  if (amt <= 0n) return { out: 0n, exact: true, rawLo: 0n, rawHi: 0n };
  try {
    const amounts = c > 0n ? [0n, c, c + amt] : [0n, amt];
    const idxLo = c > 0n ? 1 : 0;
    const q = await pricing.quoteSpecificPool({
      chain,
      srcToken: { address: edge.from, decimals: edge.fromDecimals },
      destToken: { address: edge.to, decimals: edge.toDecimals },
      amounts, blockNumber, poolAddress: edge.pool, dexKeys,
    });
    const hit = q.find(p => Array.isArray(p.prices) && p.prices.length === amounts.length);
    if (hit) {
      const rawLo = BigInt(hit.prices[idxLo] || 0);
      const rawHi = BigInt(hit.prices[amounts.length - 1] || 0);
      if (c > 0n && rawLo === 0n) {
        return { out: edge.getAmountOut(amt, c), exact: false, rawLo, rawHi };
      }
      return { out: rawHi > rawLo ? rawHi - rawLo : 0n, exact: true, rawLo, rawHi };
    }
  } catch { /* fall through */ }
  return { out: edge.getAmountOut(amt, c), exact: false, rawLo: null, rawHi: null };
}

/**
 * Real-quote oracle factory for the no-interpolation BF/PFW baseline. Returns an
 * async `oracle(edge, amountIn, committed) -> BigInt` with the same signature as
 * the interpolated `edge.getAmountOut`, but every call hits paraswap-dex-lib. An
 * in-memory cache dedupes identical (edge, committed, amountIn) queries within a
 * single solve (BF/PFW re-query the same points many times). SLOW by design —
 * this is the ground-truth baseline; in-memory simulation optimization comes later.
 */
export function makeRealOracle({ pricing, chain = 'mainnet', blockNumber }) {
  const cache = new Map();
  let calls = 0, hits = 0, fallbacks = 0, retries = 0;
  const oracle = async (edge, amountIn, committed = 0n) => {
    const a = BigInt(amountIn), c = BigInt(committed || 0n);
    if (a <= 0n) return 0n;
    const key = `${edge.id}|${c}|${a}`;
    if (cache.has(key)) { hits++; return cache.get(key); }
    calls++;
    // Fast path: restrict the quote to the pool's own exchange (1 adapter, not ~90).
    let r = await realLegOut({ pricing, chain, blockNumber, edge, amountIn: a, committed: c, dexKeys: [edge.exchange] });
    if (!r.exact) {
      // exchange name may not match the adapter key (forks) — retry full-scan once.
      retries++;
      r = await realLegOut({ pricing, chain, blockNumber, edge, amountIn: a, committed: c });
      if (!r.exact) fallbacks++;
    }
    cache.set(key, r.out);
    return r.out;
  };
  oracle.stats = () => ({ calls, hits, retries, fallbacks, cached: cache.size });
  return oracle;
}

/**
 * Final exact re-quote of a selected split.
 *
 * The BF/PFW inner loop runs on the interpolated sampled curves (fast, but
 * approximate, and the golden-section line search ignores inter-path contention).
 * After PFW locks the final paths + fractions, we re-simulate ONLY that selection
 * against REAL paraswap-dex-lib quotes — exactly what Fynd does with its in-memory
 * simulation — to get the executable, contention-corrected output.
 *
 * Method (matches our `evaluateSplitTrueOutput` contention model, but with real
 * curves instead of interpolated ones):
 *   - process paths in order, accumulating committed input per (pool,direction) edge,
 *   - each leg's REAL output = realCum(committed+amt) − realCum(committed), where
 *     realCum(x) = the pool's quoted output for a single swap of size x (one
 *     2-point getPoolPrices call per leg, restricted to that exact pool),
 *   - each leg's input is the previous leg's REAL output (not the interpolated one).
 *
 * Returns { realOut, interpOut, deltaBps, legs:[...], warnings }.
 * Falls back to the interpolated edge value for any leg whose pool the adapter no
 * longer returns at that size (counted in `warnings`).
 */
export async function requoteFinalExact({ pricing, chain = 'mainnet', allocations, blockNumber }) {
  const committed = new Map(); // edge.id -> cumulative real input (BigInt)
  let realOut = 0n;
  const legs = [];
  let warnings = 0;

  for (let pi = 0; pi < allocations.length; pi++) {
    const alloc = allocations[pi];
    let amt = BigInt(alloc.amountIn);
    for (const edge of alloc.pathEdges) {
      const c = committed.get(edge.id) || 0n;
      const { out: legReal, exact, rawLo, rawHi } = await realLegOut({
        pricing, chain, blockNumber, edge, amountIn: amt, committed: c,
      });
      if (!exact) warnings++;
      committed.set(edge.id, c + amt);
      legs.push({
        path: pi, pool: edge.pool, exchange: edge.exchange,
        from: edge.from, to: edge.to,
        committed: c, amountIn: amt, amountOut: legReal,
        rawLo, rawHi,
        interpOut: edge.getAmountOut(amt, c), exact,
      });
      amt = legReal;
    }
    realOut += amt;
  }

  // interpolated contention-corrected baseline (same model, sampled curves) —
  // inlined to avoid importing from pfw.js (circular).
  let interpOut = 0n;
  const ic = new Map();
  for (const alloc of allocations) {
    let amt = BigInt(alloc.amountIn);
    for (const edge of alloc.pathEdges) {
      const prev = ic.get(edge.id) || 0n;
      const out = edge.getAmountOut(amt, prev);
      ic.set(edge.id, prev + amt);
      amt = out;
    }
    interpOut += amt;
  }
  const deltaBps = interpOut > 0n
    ? Number(realOut - interpOut) / Number(interpOut) * 1e4
    : NaN;
  return { realOut, interpOut, deltaBps, legs, warnings };
}
