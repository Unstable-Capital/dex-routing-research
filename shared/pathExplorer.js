import { route as bisectionRoute } from '../algorithms/marginal-price-bisection/router.js';
import { SampledPool, buildSampleAmounts } from '../algorithms/marginal-price-bisection/pools.js';

// pathExplorer.js — Fynd-style routing over PricingHelper quotes.
//
// Phase 1 (this file): bounded path enumeration over a hardcoded intermediary set,
// then per-path sequential evaluation. This mirrors Fynd's "MostLiquidAlgorithm"
// pattern: enumerate simple paths up to MAX_HOPS, simulate top candidates,
// rank by output amount.
//
// Phase 2 (future): replace the hardcoded intermediary list with a
// `getTopPoolsForToken`-driven BFS that learns the candidate set per token at
// query time. Will require iterating the DexAdapterService and calling each
// adapter's `getTopPoolsForToken`. The current intermediary-set path is faster
// to validate first.
//
// Algorithm:
//   1. enumeratePaths(src, dst, intermediaries, maxHops)
//      → returns list of token sequences [src, I1, ..., dst], simple paths only,
//        bounded by maxHops (each hop = one swap, so a 3-hop path has
//        2 intermediaries).
//
//   2. evaluatePath(path, srcAmount, blockNumber)
//      → for each consecutive (tokenA, tokenB) edge in the path, call
//        pricingHelperWrapper.quoteAllAdapters(tokenA, tokenB, amount, block)
//        → pick best per-pool quote → that becomes the input to the next leg.
//      → returns { path, output, hops: [...] } or null if any leg has zero
//        liquidity.
//
//   3. findBestRoute(src, dst, amount, blockNumber, opts)
//      → enumerate, evaluate in parallel, return top-K paths by output.
//
// Bellman-Ford relaxation is an alternative to enumerate-then-evaluate; for our
// constrained graphs (<=4 hops, <=15 intermediaries), enumerate+evaluate is
// simpler and parallelizable. We can add Bellman-Ford later if the graph grows.

// Hardcoded mainnet stable-routing intermediary set, seeded from the actual
// kyberswap routes observed in our 454-swap USDtb↔sUSDe dataset (6 tokens that
// appeared) plus the most common stablecoin chains for generality.
// Add to this list as the dataset grows.
export const DEFAULT_INTERMEDIARIES_MAINNET = [
  { symbol: 'USDC',  address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6 },
  { symbol: 'USDT',  address: '0xdac17f958d2ee523a2206206994597c13d831ec7', decimals: 6 },
  { symbol: 'USDe',  address: '0x4c9edd5852cd905f086c759e8383e09bff1e68b3', decimals: 18 },
  { symbol: 'DAI',   address: '0x6b175474e89094c44da98b954eedeac495271d0f', decimals: 18 },
  { symbol: 'USDS',  address: '0x40d16fc0246ad3160ccc09b8d0d3a2cd28ae6c2f', decimals: 18 },
  { symbol: 'GHO',   address: '0x40a2accbd92bca938b02010e17a5b8929b49130d', decimals: 18 },
  { symbol: 'crvUSD',address: '0xf939e0a03fb07f59a73314e73794be0e57ac1b4e', decimals: 18 },
  { symbol: 'sUSDS', address: '0xa3931d71877c0e7a3148cb7eb4463524fec27fbd', decimals: 18 },
  { symbol: 'sDAI',  address: '0x83f20f44975d03b1b09e64809b757c47f942beea', decimals: 18 },
  { symbol: 'WETH',  address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', decimals: 18 },
];

/**
 * Enumerate simple paths from `src` to `dst` of length 1..maxHops hops.
 * Each "hop" is one swap. So:
 *   - 1-hop paths: [src, dst]                  (direct)
 *   - 2-hop paths: [src, I1, dst]              (one intermediary)
 *   - 3-hop paths: [src, I1, I2, dst]          (two intermediaries)
 *   - 4-hop paths: [src, I1, I2, I3, dst]      (three intermediaries)
 *
 * Excludes src/dst from the intermediary set, and forbids revisiting a token.
 */
export function enumeratePaths(src, dst, intermediaries, maxHops) {
  const srcAddr = src.address.toLowerCase();
  const dstAddr = dst.address.toLowerCase();
  const pool = intermediaries.filter(i => {
    const a = i.address.toLowerCase();
    return a !== srcAddr && a !== dstAddr;
  });

  const paths = [[src, dst]]; // direct
  if (maxHops < 2) return paths;

  // 2-hop: src → I1 → dst
  for (const I1 of pool) {
    paths.push([src, I1, dst]);
  }
  if (maxHops < 3) return paths;

  // 3-hop: src → I1 → I2 → dst
  for (const I1 of pool) {
    for (const I2 of pool) {
      if (I2.address.toLowerCase() === I1.address.toLowerCase()) continue;
      paths.push([src, I1, I2, dst]);
    }
  }
  if (maxHops < 4) return paths;

  // 4-hop: src → I1 → I2 → I3 → dst
  for (const I1 of pool) {
    for (const I2 of pool) {
      if (I2.address.toLowerCase() === I1.address.toLowerCase()) continue;
      for (const I3 of pool) {
        const a3 = I3.address.toLowerCase();
        if (a3 === I1.address.toLowerCase() || a3 === I2.address.toLowerCase()) continue;
        paths.push([src, I1, I2, I3, dst]);
      }
    }
  }
  return paths;
}

/**
 * Evaluate one path by walking each leg through pricing.quoteAllAdapters and
 * picking the best per-pool quote per leg. The output of leg N becomes the
 * input amount for leg N+1. If any leg returns 0/no quotes, the path is null.
 *
 * Returns { path, output, hops, exchanges } or null.
 */
export async function evaluatePath(pricing, path, srcAmount, blockNumber, chain = 'mainnet') {
  let amountIn = srcAmount;
  const hops = [];
  const exchanges = [];

  for (let i = 0; i < path.length - 1; i++) {
    const from = path[i];
    const to = path[i + 1];

    let all;
    try {
      all = await pricing.quoteAllAdapters({
        chain,
        srcToken: { address: from.address, decimals: from.decimals },
        destToken: { address: to.address, decimals: to.decimals },
        amounts: [0n, amountIn],
        blockNumber,
      });
    } catch (e) {
      return null;
    }
    if (!all || all.length === 0) return null;

    // Pick the per-pool quote with the highest output for amountIn
    let best = null;
    for (const q of all) {
      const out = BigInt(q.prices?.[1] || 0);
      if (out > 0n && (!best || out > best.out)) {
        best = { out, exchange: q.exchange, pool: (q.poolAddresses || [])[0] };
      }
    }
    if (!best || best.out === 0n) return null;

    hops.push({
      from: from.symbol || from.address,
      to: to.symbol || to.address,
      amountIn: amountIn.toString(),
      amountOut: best.out.toString(),
      exchange: best.exchange,
      pool: best.pool,
    });
    exchanges.push(best.exchange);
    amountIn = best.out;
  }

  return { path, output: amountIn, hops, exchanges };
}

/**
 * Split-aware variant of evaluatePath:
 *   For each leg, sample EVERY candidate pool at 13 input sizes,
 *   build SampledPool objects, then call marginal-price-bisection to
 *   allocate the leg input across the pools. The total leg output becomes
 *   the input for the next leg.
 *
 * This is the Angeris-style allocation applied per-leg, using the existing
 * dex-routing-research router. Returns { path, output, legs }.
 */
export async function evaluatePathWithSplits(pricing, path, srcAmount, blockNumber, chain = 'mainnet') {
  let amountIn = srcAmount;
  const legs = [];

  for (let i = 0; i < path.length - 1; i++) {
    const from = path[i];
    const to = path[i + 1];

    // Build 13-point sample amounts for THIS leg's input.
    const samples = buildSampleAmounts(amountIn, 13);

    let quotes;
    try {
      quotes = await pricing.quoteAllAdapters({
        chain,
        srcToken: { address: from.address, decimals: from.decimals },
        destToken: { address: to.address, decimals: to.decimals },
        amounts: samples,
        blockNumber,
      });
    } catch (e) {
      return null;
    }
    if (!quotes || quotes.length === 0) return null;

    // Build a SampledPool per unique pool address. If multiple adapters return
    // the same pool address, keep the one with the highest output at full size.
    const byPool = new Map();
    for (const q of quotes) {
      if (!q.prices || q.prices.length !== samples.length) continue;
      const poolAddr = (q.poolAddresses || [])[0];
      if (!poolAddr) continue;
      const key = poolAddr.toLowerCase();
      const fullOut = BigInt(q.prices[q.prices.length - 1] || 0);
      if (fullOut === 0n) continue;
      const existing = byPool.get(key);
      if (!existing || fullOut > existing.fullOut) {
        byPool.set(key, { quote: q, fullOut });
      }
    }
    if (byPool.size === 0) return null;

    const pools = [];
    for (const { quote } of byPool.values()) {
      const sampleOutputs = quote.prices.map(p => BigInt(p || 0));
      try {
        const sp = new SampledPool({
          address: (quote.poolAddresses || [])[0],
          exchange: quote.exchange,
          sampleAmounts: samples,
          sampleOutputs,
          gasCost: typeof quote.gasCost === 'number' ? quote.gasCost : 200000,
        });
        if (sp.marginalPrice() > 0) pools.push(sp);
      } catch (e) { /* skip pool with degenerate sampling */ }
    }
    if (pools.length === 0) return null;

    let allocation;
    try {
      allocation = bisectionRoute({ pools, inputAmount: amountIn });
    } catch (e) {
      return null;
    }
    if (!allocation || allocation.totalOutput === 0n) return null;

    legs.push({
      from: from.symbol || from.address,
      to: to.symbol || to.address,
      amountIn: amountIn.toString(),
      amountOut: allocation.totalOutput.toString(),
      method: allocation.method,
      poolCount: allocation.allocations.length,
      splits: allocation.allocations.map(a => ({
        exchange: a.pool.exchange,
        pool: a.pool.address,
        percent: a.percent,
        amountIn: a.amountIn.toString(),
        amountOut: a.amountOut.toString(),
      })),
    });
    amountIn = allocation.totalOutput;
  }

  return { path, output: amountIn, legs };
}

/**
 * Top-level entry point. Enumerate, evaluate in parallel (with concurrency
 * cap), rank by output.
 */
export async function findBestRoute(pricing, src, dst, amount, blockNumber, opts = {}) {
  const {
    intermediaries = DEFAULT_INTERMEDIARIES_MAINNET,
    maxHops = 3,
    chain = 'mainnet',
    concurrency = 8,
    topK = 5,
  } = opts;

  const useSplits = opts.useSplits === true;
  const paths = enumeratePaths(src, dst, intermediaries, maxHops);

  // Bounded parallelism — evaluate `concurrency` paths at a time.
  const evalFn = useSplits ? evaluatePathWithSplits : evaluatePath;
  const results = [];
  for (let i = 0; i < paths.length; i += concurrency) {
    const batch = paths.slice(i, i + concurrency);
    const batchResults = await Promise.all(
      batch.map(p => evalFn(pricing, p, amount, blockNumber, chain).catch(() => null)),
    );
    for (const r of batchResults) if (r) results.push(r);
  }

  results.sort((a, b) => (b.output > a.output ? 1 : b.output < a.output ? -1 : 0));
  return {
    best: results[0] || null,
    topK: results.slice(0, topK),
    pathsEnumerated: paths.length,
    pathsEvaluated: results.length,
  };
}
