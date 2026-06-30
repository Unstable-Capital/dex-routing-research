// ethPricing.js — protocol-agnostic token→ETH pricing + pool valuation, built
// ENTIRELY on paraswap-dex-lib's getPricesVolume (via quoteAllAdapters). No raw
// pool-state parsing, no per-protocol code, no TheGraph, no dex-lib changes — so it
// inherits every adapter (90+ protocols) for free and stays block-exact on reth.
//
//   priceInEth(token)  : WETH-anchored spot-price propagation (1–2 hops), cached.
//   buildAnchors()     : WETH=1 + Chainlink ETH/USD & BTC/USD reads (on-chain).
//   poolValueEth(...)  : value a pool in ETH from its priced side(s).
import { ethers } from 'ethers';

const A = {
  WETH:'0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', USDC:'0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  USDT:'0xdac17f958d2ee523a2206206994597c13d831ec7', DAI:'0x6b175474e89094c44da98b954eedeac495271d0f',
  WBTC:'0x2260fac5e5542a773aa44fbcfedf7c193bc2c599',
};
const ETH_USD = '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419';
const BTC_USD = '0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c';
const aggIface = new ethers.Interface(['function latestAnswer() view returns (int256)']);

/** Anchor token→ETH prices: WETH=1, stables=1/ethUsd, WBTC=btcUsd/ethUsd. 2 eth_calls. */
export async function buildAnchors({ provider, block }) {
  const read = async a =>
    Number(aggIface.decodeFunctionResult('latestAnswer',
      await provider.call({ to: a, data: aggIface.encodeFunctionData('latestAnswer') }, block))[0]) / 1e8;
  const ethUsd = await read(ETH_USD);
  const btcUsd = await read(BTC_USD);
  const prices = new Map();
  prices.set(A.WETH, 1);
  for (const s of [A.USDC, A.USDT, A.DAI]) prices.set(s, 1 / ethUsd); // $1 in ETH
  prices.set(A.WBTC, btcUsd / ethUsd);
  return { prices, ethUsd, btcUsd, ethCalls: 2 };
}

/**
 * Returns async priceInEth(token, decimals?) using ONLY quoteAllAdapters.
 * 1-hop (token→WETH) then 2-hop fallback (token→USDC→ETH). Memoized; counts calls.
 */
export function makeEthPricer({ pricing, chain = 'mainnet', block, anchors, decimals = {}, dexKeys = null }) {
  const cache = new Map(anchors.prices); // seed with anchors (WETH=1, stables, WBTC)
  let quoteCalls = 0;
  const decOf = t => decimals[t.toLowerCase()] ?? 18;

  // dst tokens received per 1 whole src token (marginal/spot), best across all pools.
  // dexKeys (optional) bounds the quote to specific adapters — a big speedup over
  // scanning all ~90 (use the major AMMs, or the candidate pool's own exchange).
  async function spot(src, dst, srcDec) {
    quoteCalls++;
    const q = await pricing.quoteAllAdapters({
      chain, srcToken: { address: src, decimals: srcDec }, destToken: { address: dst, decimals: decOf(dst) },
      amounts: [0n, 10n ** BigInt(srcDec)], blockNumber: block, dexKeys,
    });
    let best = 0n;
    for (const p of q) { const o = BigInt(p.prices?.[1] || 0); if (o > best) best = o; }
    return best === 0n ? null : Number(best) / 10 ** decOf(dst);
  }

  async function priceInEth(token, dec) {
    const t = token.toLowerCase();
    if (cache.has(t)) return cache.get(t);
    const d = dec ?? decOf(t);
    let p = await spot(t, A.WETH, d);                         // 1-hop: WETH per token = ETH price
    if (p == null) {
      const viaUsdc = await spot(t, A.USDC, d);               // 2-hop: token→USDC→ETH
      if (viaUsdc != null) p = viaUsdc * cache.get(A.USDC);
    }
    cache.set(t, p ?? null);
    return p ?? null;
  }
  priceInEth.stats = () => ({ quoteCalls, priced: [...cache.values()].filter(v => v != null).length, cacheSize: cache.size });
  priceInEth.cache = cache;
  return priceInEth;
}

/**
 * Zero-extra-quote pricing: propagate ETH prices over edges we ALREADY sampled in
 * buildGraph, using edge.spotRate (the curve's marginal rate). No new quoteAllAdapters
 * calls — pricing is free once the graph is built. This is the in-pipeline path;
 * makeEthPricer (live quotes) is only for ad-hoc pricing outside a built graph.
 *
 * edge.spotRate is raw (to-token per from-token); decimal-normalized rate =
 * spotRate × 10^(fromDecimals - toDecimals) = whole-to per whole-from.
 * price_eth(from) = normRate × price_eth(to). Each token priced via its DEEPEST edge
 * to an already-priced token (anti-manipulation), BFS to a hop cap.
 */
export function pricesFromEdges({ allEdges, anchors, maxHops = 3 }) {
  const prices = new Map(anchors.prices);
  const depthOf = e => (e.ys && e.ys.length ? e.ys[e.ys.length - 1] : 0); // curve max output ≈ depth
  for (let h = 0; h < maxHops; h++) {
    let changed = 0;
    for (const e of allEdges) {
      const toP = prices.get(e.to);
      if (toP == null || prices.has(e.from)) continue;
      const normRate = e.spotRate * Math.pow(10, e.fromDecimals - e.toDecimals);
      if (!(normRate > 0)) continue;
      // pick deepest edge: stash candidate, resolve after the pass
      const cand = { price: normRate * toP, depth: depthOf(e) };
      const prev = prices.get('__cand__' + e.from);
      if (!prev || cand.depth > prev.depth) { prices.set('__cand__' + e.from, cand); }
    }
    for (const [k, v] of [...prices.entries()]) {
      if (k.startsWith('__cand__')) { prices.set(k.slice(8), v.price); prices.delete(k); changed++; }
    }
    if (!changed) break;
  }
  return prices; // Map(token -> ETH price), anchors + propagated
}

/**
 * Filter-stage pricing with ZERO quotes: derive token→ETH prices from the SAME
 * balanceOf reads used for TVL, via balance-ratio valuation propagated from anchors.
 * For a pool with one side priced, the other side's value ≈ the priced side's value
 * (exact for constant-product, approximate for concentrated liquidity — fine for a
 * coarse TVL filter): price(unpriced) = (pricedBalance × pricedPrice) / unpricedBalance.
 * Deepest priced side wins (anti-manipulation). No quoteAllAdapters, no curves.
 *
 * @param pools    [{token0, token1, key}]   key indexes into `bal`
 * @param bal      Map(key -> {b0, b1})       decimal-normalized float balances
 * @param anchors  {prices: Map(token->ethPrice)}
 */
export function pricesFromBalances({ pools, bal, anchors, maxHops = 3 }) {
  const prices = new Map(anchors.prices);
  for (let h = 0; h < maxHops; h++) {
    const cand = new Map(); // token -> {price, depth}
    for (const p of pools) {
      const b = bal.get(p.key); if (!b) continue;
      const t0 = p.token0, t1 = p.token1;
      const p0 = prices.get(t0), p1 = prices.get(t1);
      if (p0 != null && p1 == null && b.b1 > 0) {
        const depth = b.b0 * p0, price = depth / b.b1;
        const c = cand.get(t1); if (!c || depth > c.depth) cand.set(t1, { price, depth });
      }
      if (p1 != null && p0 == null && b.b0 > 0) {
        const depth = b.b1 * p1, price = depth / b.b0;
        const c = cand.get(t0); if (!c || depth > c.depth) cand.set(t0, { price, depth });
      }
    }
    if (cand.size === 0) break;
    for (const [t, c] of cand) prices.set(t, c.price);
  }
  return prices;
}

/** Value a pool in ETH from on-chain side balances + token prices. One side priced → mirror (×2). */
export function poolValueEth({ token0, token1, bal0, bal1, prices }) {
  const p0 = prices.get(token0.toLowerCase()), p1 = prices.get(token1.toLowerCase());
  let v = 0, sides = 0;
  if (p0 != null) { v += bal0 * p0; sides++; }
  if (p1 != null) { v += bal1 * p1; sides++; }
  if (sides === 0) return null;
  return sides === 2 ? v : 2 * v;
}

export const ANCHORS = A;
