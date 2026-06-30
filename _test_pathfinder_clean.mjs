// Validate pathExplorer against the 81 "clean" (RFQ-free) USDtb↔sUSDe swaps.
import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;

import { readFileSync, writeFileSync } from 'fs';
import { createPricingSystem } from './shared/pricingHelperWrapper.js';
import { findBestRoute } from './shared/pathExplorer.js';

const USDTB = { symbol: 'USDtb', address: '0xc139190f447e929f090edeb554d95abb8b18ac1c', decimals: 18 };
const SUSDE = { symbol: 'sUSDe', address: '0x9d39a5de30e57443bff2a8307a4256c8797a3497', decimals: 18 };
const RFQ = new Set(['NativeRFQ', 'HashflowRFQ', 'BebopRFQ', 'Unknown']);  // exclude unknowns too — many are off-chain
const ROUTING = new Set(['Permit2Router']);

const dataset = readFileSync('./data/usdtb_susde_454.ndjson', 'utf-8').split('\n').filter(Boolean);
const swaps = dataset.map(JSON.parse);
const clean = swaps.filter(r => {
  const h = r.hops || [];
  if (!h.length) return false;
  return h.every(x => !RFQ.has(x.protocol || 'Unknown') && (x.protocol !== 'SkySavings'));
});
console.log(`Clean swaps: ${clean.length} (of ${swaps.length})`);

const pricing = await createPricingSystem({ mainnet: process.env.RPC_URL_MAINNET, base: process.env.RPC_URL_BASE });
console.log('PricingHelper ready, initing slow adapters...');
const t0 = Date.now();
await pricing.initAll({ chain: 'mainnet' });
console.log(`Init done in ${Date.now() - t0}ms\n`);

const buckets = { worse_5pct: 0, worse_1to5: 0, worse_0to1: 0, exact: 0, better_0to1: 0, better_1to5: 0, better_5pct: 0, no_route: 0 };
const records = [];

for (let i = 0; i < clean.length; i++) {
  const swap = clean[i];
  const srcAddr = swap.swap.srcToken.toLowerCase();
  const src = srcAddr === USDTB.address ? USDTB : SUSDE;
  const dst = srcAddr === USDTB.address ? SUSDE : USDTB;
  const amount = BigInt(swap.swap.spentAmount);
  const actual = BigInt(swap.swap.returnAmount);

  try {
    const r = await findBestRoute(pricing, src, dst, amount, swap.blockNumber, { maxHops: 3 });
    if (!r.best) {
      buckets.no_route++;
      records.push({ tx: swap.txHash, status: 'no_route' });
      continue;
    }
    const predicted = r.best.output;
    const diffBps = actual > 0n ? Number((predicted - actual) * 10000n / actual) : 0;
    const absBps = Math.abs(diffBps);
    let bucket;
    if (diffBps === 0) bucket = 'exact';
    else if (diffBps < -500) bucket = 'worse_5pct';
    else if (diffBps < -100) bucket = 'worse_1to5';
    else if (diffBps < 0) bucket = 'worse_0to1';
    else if (diffBps > 500) bucket = 'better_5pct';
    else if (diffBps > 100) bucket = 'better_1to5';
    else bucket = 'better_0to1';
    buckets[bucket]++;
    records.push({
      tx: swap.txHash, block: swap.blockNumber, dir: src.symbol + '→' + dst.symbol,
      amountIn: swap.swap.spentDisplay, kyberOut: swap.swap.returnDisplay,
      ourOut: (Number(predicted) / 10**dst.decimals).toFixed(6),
      diffBps, path: r.best.path.map(p => p.symbol).join('→'),
      exchanges: r.best.exchanges.join(','),
    });
  } catch (e) {
    buckets.no_route++;
    records.push({ tx: swap.txHash, status: 'error', msg: e.message.slice(0, 80) });
  }
  if ((i + 1) % 10 === 0) process.stdout.write(`\r ${i+1}/${clean.length}`);
}
process.stdout.write('\n');

console.log('\n=== Match buckets (vs kyberswap output) ===');
console.log(`worse by >5%:     ${buckets.worse_5pct}`);
console.log(`worse 1-5%:       ${buckets.worse_1to5}`);
console.log(`worse 0-1%:       ${buckets.worse_0to1}`);
console.log(`exact:            ${buckets.exact}`);
console.log(`better 0-1%:      ${buckets.better_0to1}`);
console.log(`better 1-5%:      ${buckets.better_1to5}`);
console.log(`better by >5%:    ${buckets.better_5pct}`);
console.log(`no_route/error:   ${buckets.no_route}`);
console.log(`TOTAL:            ${clean.length}`);

writeFileSync('./data/pathfinder_results.json', JSON.stringify({ buckets, records }, null, 2));
console.log('\nSaved → data/pathfinder_results.json');
process.exit(0);
