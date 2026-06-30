// Measure the ethPricing layer on the enumerated UniV3 universe (66k pools).
//  1) Coverage: % pools with a derivable TVL — anchor-only (old proxy) vs WETH-
//     propagation 1/2/3 hops (topology BFS, no quotes).
//  2) Layer cost: buildAnchors eth_calls + per-token quote cost (sample) → answers
//     "one batched eth_call or more?" and how long.
import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import { ethers } from 'ethers';
import fs from 'fs';
import { createPricingSystem } from './shared/pricingHelperWrapper.js';
import { buildAnchors, makeEthPricer, ANCHORS } from './shared/ethPricing.js';

const BLOCK = 25428624;
const pools = JSON.parse(fs.readFileSync(`/tmp/univ3_pools_${BLOCK}.json`, 'utf8')).pools;
const provider = new ethers.JsonRpcProvider(process.env.RPC_URL_MAINNET);
const anchorSet = new Set(Object.values(ANCHORS).map(a => a.toLowerCase()));
console.log(`UniV3 universe: ${pools.length} pools @ block ${BLOCK}\n`);

// ---- adjacency over the raw pool graph (connector-free) ----
const adj = new Map();
const add = (a, b) => { if (!adj.has(a)) adj.set(a, new Set()); adj.get(a).add(b); };
for (const p of pools) { add(p.token0, p.token1); add(p.token1, p.token0); }

// ---- topology BFS: which tokens become priceable at each hop from anchors ----
const hop = new Map();                       // token -> hops from nearest anchor
for (const a of anchorSet) if (adj.has(a)) hop.set(a, 0);
let frontier = [...hop.keys()];
for (let h = 1; h <= 3; h++) {
  const next = [];
  for (const t of frontier) for (const n of adj.get(t) || []) if (!hop.has(n)) { hop.set(n, h); next.push(n); }
  frontier = next;
}
const priceableWithin = h => {
  let n = 0; for (const p of pools) {
    const h0 = hop.get(p.token0), h1 = hop.get(p.token1);
    if ((h0 != null && h0 <= h) || (h1 != null && h1 <= h)) n++;
  } return n;
};
// anchor-only (old numeraire proxy): a side IS an anchor
let anchorOnly = 0;
for (const p of pools) if (anchorSet.has(p.token0) || anchorSet.has(p.token1)) anchorOnly++;

console.log('=== COVERAGE: % of pools with a derivable TVL ===');
const pct = n => (n / pools.length * 100).toFixed(1) + '%';
console.log(`anchor-only (old proxy)   : ${anchorOnly.toString().padStart(6)} pools  ${pct(anchorOnly)}`);
for (const h of [1, 2, 3]) {
  const n = priceableWithin(h);
  console.log(`WETH-propagation ≤${h} hop${h>1?'s':' '}   : ${n.toString().padStart(6)} pools  ${pct(n)}   (+${(n-anchorOnly).toLocaleString()} vs proxy)`);
}
const unpriceable = pools.length - priceableWithin(3);
console.log(`still unpriceable (≥4 hops / disconnected): ${unpriceable} pools  ${pct(unpriceable)}  → filtered out as dust`);
console.log(`unique tokens priceable ≤3 hops: ${[...hop.values()].filter(h=>h<=3).length} / ${adj.size}\n`);

// ---- LAYER COST: anchors + per-token quote on a sample ----
console.log('=== LAYER COST ===');
const pricing = await createPricingSystem({ mainnet: process.env.RPC_URL_MAINNET });
await pricing.initAll({ chain: 'mainnet' });

let t = Date.now();
const anchors = await buildAnchors({ provider, block: BLOCK });
console.log(`buildAnchors: ${anchors.ethCalls} eth_calls, ${Date.now()-t}ms  (WETH=$${anchors.ethUsd.toFixed(0)}, WBTC=$${anchors.btcUsd.toFixed(0)})`);

// sample 80 distinct non-anchor tokens that are 1-hop priceable (neighbor of an anchor)
const oneHop = [...hop.entries()].filter(([t,h]) => h === 1 && !anchorSet.has(t)).map(([t]) => t);
const sample = oneHop.slice(0, 80);
const pricer = makeEthPricer({ pricing, chain: 'mainnet', block: BLOCK, anchors });
t = Date.now();
let ok = 0;
for (const tok of sample) { const p = await pricer.priceInEth(tok); if (p != null) ok++; }
const ms = Date.now() - t;
const st = pricer.stats();
console.log(`priced ${sample.length} sample tokens: ${ok} got a price (${st.quoteCalls} quoteAllAdapters calls)`);
console.log(`  time: ${ms}ms total = ${(ms/sample.length).toFixed(0)} ms/token, ${(st.quoteCalls/sample.length).toFixed(2)} quotes/token`);
console.log(`  → each quoteAllAdapters = getPoolIdentifiers + getPoolPrices across adapters (batched multicalls), NOT a single eth_call`);
const nToPrice = [...hop.values()].filter(h=>h>=1&&h<=3).length;
console.log(`  extrapolated to all ${nToPrice.toLocaleString()} non-anchor priceable tokens @ ${(ms/sample.length).toFixed(0)}ms: ~${(nToPrice*ms/sample.length/1000).toFixed(0)}s (cacheable, one-time per block; restrict adapters to cut further)`);
process.exit(0);
