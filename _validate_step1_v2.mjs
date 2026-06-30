// Step 1 (v2): re-validate the 81 clean USDtb↔sUSDe swaps using the PricingHelper-based
// wrapper, which queries ALL registered DEXes (not just the 23 in adapterWrapper.js).
// For each hop, we match the actual pool address against the flat list of pool quotes
// PricingHelper returned across every adapter.

import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;

import { readFileSync } from 'fs';
import { createPricingSystem } from './shared/pricingHelperWrapper.js';

// Token decimals lookup — needed so adapters don't see wildly wrong amounts.
const DECIMALS = {
  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 6,   // USDC
  '0xdac17f958d2ee523a2206206994597c13d831ec7': 6,   // USDT
  '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599': 8,   // WBTC
  '0xc139190f447e929f090edeb554d95abb8b18ac1c': 18,  // USDtb
  '0x9d39a5de30e57443bff2a8307a4256c8797a3497': 18,  // sUSDe
  '0x4c9edd5852cd905f086c759e8383e09bff1e68b3': 18,  // USDe
  '0x6b175474e89094c44da98b954eedeac495271d0f': 18,  // DAI
  '0x40d16fc0246ad3160ccc09b8d0d3a2cd28ae6c2f': 18,  // USDS
  '0x83f20f44975d03b1b09e64809b757c47f942beea': 18,  // sDAI
  '0xa3931d71877c0e7a3148cb7eb4463524fec27fbd': 18,  // sUSDS
  '0x40a2accbd92bca938b02010e17a5b8929b49130d': 18,  // GHO
  '0xf939e0a03fb07f59a73314e73794be0e57ac1b4e': 18,  // crvUSD
  '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': 18,  // WETH
};
const decOf = (addr) => DECIMALS[addr.toLowerCase()] ?? 18;

const ROUTING_INFRA = new Set(['Permit2Router']);
const QUOTABLE_LABEL = new Set(['UniswapV3', 'UniswapV4', 'FluidDex', 'Curve']);

const dataset = readFileSync('./data/usdtb_susde_454.ndjson', 'utf-8').split('\n').filter(Boolean);
const swaps = dataset.map(JSON.parse);
const cleanSwaps = swaps.filter(r => {
  const hops = r.hops || [];
  if (hops.length === 0) return false;
  return hops.every(h => {
    const p = h.protocol || 'Unknown';
    return QUOTABLE_LABEL.has(p) || ROUTING_INFRA.has(p);
  });
});
console.log(`Clean swaps: ${cleanSwaps.length}`);

const pricing = await createPricingSystem({
  mainnet: process.env.RPC_URL_MAINNET,
  base: process.env.RPC_URL_BASE,
});
const allKeys = pricing.getAllDexKeys('mainnet');
console.log(`PricingHelper sees ${allKeys.length} DEX keys on mainnet`);
console.log(`  first 20: ${allKeys.slice(0, 20).join(', ')}`);

console.log('\nIniting all adapters (parallel, with timeout per adapter)...');
const initT = Date.now();
await pricing.initAll({ chain: 'mainnet' });
console.log(`Init done in ${Date.now() - initT}ms\n`);

// Tally
const byProto = {};
function bump(proto, key) {
  if (!byProto[proto]) byProto[proto] = { total: 0, exact: 0, within_0_1pct: 0, within_1pct: 0, within_5pct: 0, larger: 0, null_quote: 0, matched_via: {} };
  byProto[proto].total++;
  byProto[proto][key]++;
}
function bumpMatch(proto, adapterKey) {
  if (!byProto[proto].matched_via[adapterKey]) byProto[proto].matched_via[adapterKey] = 0;
  byProto[proto].matched_via[adapterKey]++;
}

let hopsProcessed = 0;
const totalHops = cleanSwaps.reduce((s, r) => s + r.hops.filter(h => !ROUTING_INFRA.has(h.protocol)).length, 0);
console.log(`Processing ${totalHops} hops across ${cleanSwaps.length} swaps...`);

for (const swap of cleanSwaps) {
  for (const hop of swap.hops) {
    const proto = hop.protocol || 'Unknown';
    if (ROUTING_INFRA.has(proto)) continue;
    if (!hop.amountIn || !hop.amountOut || !hop.tokenIn || !hop.tokenOut || !hop.pool) {
      bump(proto, 'null_quote');
      hopsProcessed++;
      continue;
    }
    const amountIn = BigInt(hop.amountIn);
    const actualOut = BigInt(hop.amountOut);

    try {
      const all = await pricing.quoteAllAdapters({
        chain: 'mainnet',
        srcToken: { address: hop.tokenIn, decimals: decOf(hop.tokenIn) },
        destToken: { address: hop.tokenOut, decimals: decOf(hop.tokenOut) },
        amounts: [0n, amountIn],
        blockNumber: swap.blockNumber,
      });
      const target = hop.pool.toLowerCase();
      const matched = all.filter(p => (p.poolAddresses || []).some(a => a.toLowerCase() === target));

      if (matched.length === 0) {
        bump(proto, 'null_quote');
      } else {
        const predOut = BigInt(matched[0].prices[1] || 0n);
        const diff = predOut > actualOut ? predOut - actualOut : actualOut - predOut;
        const ratioBps = actualOut > 0n ? Number(diff * 10000n / actualOut) : 0;

        let bucket;
        if (predOut === actualOut) bucket = 'exact';
        else if (ratioBps <= 10) bucket = 'within_0_1pct';
        else if (ratioBps <= 100) bucket = 'within_1pct';
        else if (ratioBps <= 500) bucket = 'within_5pct';
        else bucket = 'larger';
        bump(proto, bucket);
        bumpMatch(proto, matched[0].exchange);
      }
    } catch (err) {
      bump(proto, 'null_quote');
    }
    hopsProcessed++;
    if (hopsProcessed % 25 === 0) process.stdout.write(`\r ${hopsProcessed}/${totalHops}`);
  }
}
process.stdout.write('\n');

console.log('\n=== By protocol ===');
console.log('protocol'.padEnd(15), 'total'.padStart(6), 'exact'.padStart(6), '≤0.1%'.padStart(7), '≤1%'.padStart(6), '≤5%'.padStart(6), '>5%'.padStart(6), 'null'.padStart(6), 'matched_via'.padStart(20));
for (const [p, s] of Object.entries(byProto).sort((a,b) => b[1].total - a[1].total)) {
  const via = Object.entries(s.matched_via).map(([k,n]) => `${k}=${n}`).join(',');
  console.log(p.padEnd(15), String(s.total).padStart(6), String(s.exact).padStart(6), String(s.within_0_1pct).padStart(7), String(s.within_1pct).padStart(6), String(s.within_5pct).padStart(6), String(s.larger).padStart(6), String(s.null_quote).padStart(6), via.padStart(20));
}
process.exit(0);
