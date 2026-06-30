// Increment 1: one large quote through our faithful BF+PFW port over paraswap-dex-lib.
// Pair within the 9 Tycho protocols so live Fynd can be compared next.

import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;

import { createPricingSystem } from './shared/pricingHelperWrapper.js';
import { buildGraph, decOf } from './shared/fyndOracle.js';
import { findSingleRoute } from './algorithms/bellman-ford/bf.js';
import { findBestRoute } from './algorithms/path-frank-wolfe/pfw.js';

const T = {
  WETH: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  USDC: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  USDT: '0xdac17f958d2ee523a2206206994597c13d831ec7',
  DAI:  '0x6b175474e89094c44da98b954eedeac495271d0f',
  WBTC: '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599',
};

const src = T.WETH, dst = T.USDC;
const connectors = [T.USDT, T.DAI, T.WBTC];
const orderAmount = 2000n * 10n ** 18n; // 2000 WETH

const fmt = (amt, dec) => (Number(amt) / 10 ** dec).toLocaleString(undefined, { maximumFractionDigits: 2 });

const pricing = await createPricingSystem({ mainnet: process.env.RPC_URL_MAINNET, base: process.env.RPC_URL_BASE });
console.log('PricingHelper ready; initing adapters...');
const t0 = Date.now();
await pricing.initAll({ chain: 'mainnet' });
console.log(`init done in ${Date.now() - t0}ms`);

const blockNumber = await pricing.systems.mainnet.helper.provider.getBlockNumber();
console.log(`block ${blockNumber}\n`);

console.log(`Building graph for ${fmt(orderAmount,18)} WETH -> USDC (connectors: USDT,DAI,WBTC)...`);
const tg = Date.now();
const graph = await buildGraph({ pricing, chain: 'mainnet', src, dst, connectors, totalAmount: orderAmount, blockNumber });
console.log(`graph built in ${Date.now() - tg}ms: ${graph.allEdges.length} edges`);
// edge summary by from->to
const byPair = {};
for (const e of graph.allEdges) { const k = `${shortSym(e.from)}->${shortSym(e.to)}`; byPair[k] = (byPair[k]||0)+1; }
console.log('edges per pair:', byPair);

function shortSym(a) {
  const m = { [T.WETH]:'WETH',[T.USDC]:'USDC',[T.USDT]:'USDT',[T.DAI]:'DAI',[T.WBTC]:'WBTC' };
  return m[a.toLowerCase()] || a.slice(0,6);
}

// --- BF single-path ---
console.log('\n=== BF single best path ===');
const bf = findSingleRoute({ edgesFrom: graph.edgesFrom, src, dst, orderAmount, maxHops: 3 });
if (bf) {
  console.log(`BF out: ${fmt(bf.amountOut, decOf(dst))} USDC`);
  console.log('path: ' + bf.hops.map(h => `${shortSym(h.edge.from)}->${shortSym(h.edge.to)}[${h.edge.exchange}]`).join(' ') );
  bf.hops.forEach(h => console.log(`   ${fmt(h.amountIn, h.edge.fromDecimals)} ${shortSym(h.edge.from)} -> ${fmt(h.amountOut, h.edge.toDecimals)} ${shortSym(h.edge.to)}  via ${h.edge.exchange} ${h.edge.pool.slice(0,12)}`));
} else console.log('BF: no route');

// --- PFW split ---
console.log('\n=== PFW (split) ===');
const tp = Date.now();
const pfw = findBestRoute({ edgesFrom: graph.edgesFrom, src, dst, orderAmount, config: { maxHops: 3 } });
console.log(`method: ${pfw.method}, solve ${Date.now()-tp}ms`);
console.log(`PFW out: ${fmt(pfw.totalOut, decOf(dst))} USDC across ${pfw.paths.length} path(s)`);
for (const p of pfw.paths) {
  const route = p.pathEdges.map(e => `${shortSym(e.from)}->${shortSym(e.to)}[${e.exchange}]`).join(' ');
  console.log(`  ${(p.flowFraction*100).toFixed(1)}%  ${fmt(p.amountIn,18)} WETH -> ${fmt(p.amountOut,decOf(dst))} USDC  | ${route}`);
}

console.log('\n=== summary ===');
console.log(`BF single : ${fmt(bf?bf.amountOut:0n, 6)} USDC`);
console.log(`PFW       : ${fmt(pfw.totalOut, 6)} USDC`);
if (bf) {
  const gain = Number(pfw.totalOut - bf.amountOut) / Number(bf.amountOut) * 1e4;
  console.log(`PFW vs BF : ${gain.toFixed(1)} bps`);
}
process.exit(0);
