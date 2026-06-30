// Compare no-splits (Phase 1) vs splits-via-bisection on the 82 clean swaps.
import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;

import { readFileSync, writeFileSync } from 'fs';
import { createPricingSystem } from './shared/pricingHelperWrapper.js';
import { findBestRoute } from './shared/pathExplorer.js';

const USDTB = { symbol: 'USDtb', address: '0xc139190f447e929f090edeb554d95abb8b18ac1c', decimals: 18 };
const SUSDE = { symbol: 'sUSDe', address: '0x9d39a5de30e57443bff2a8307a4256c8797a3497', decimals: 18 };
const RFQ = new Set(['NativeRFQ', 'HashflowRFQ', 'BebopRFQ', 'Unknown']);

const dataset = readFileSync('./data/usdtb_susde_454.ndjson', 'utf-8').split('\n').filter(Boolean);
const swaps = dataset.map(JSON.parse);
const clean = swaps.filter(r => {
  const h = r.hops || [];
  if (!h.length) return false;
  return h.every(x => !RFQ.has(x.protocol || 'Unknown') && (x.protocol !== 'SkySavings'));
});
console.log(`Clean swaps: ${clean.length}`);

const pricing = await createPricingSystem({ mainnet: process.env.RPC_URL_MAINNET, base: process.env.RPC_URL_BASE });
console.log('Initing slow adapters...');
const t0 = Date.now();
await pricing.initAll({ chain: 'mainnet' });
console.log(`Init done in ${Date.now() - t0}ms\n`);

function bucket(diffBps) {
  if (diffBps < -500) return 'worse_5pct';
  if (diffBps < -100) return 'worse_1to5';
  if (diffBps < 0)    return 'worse_0to1';
  if (diffBps === 0)  return 'exact';
  if (diffBps <= 100) return 'better_0to1';
  if (diffBps <= 500) return 'better_1to5';
  return 'better_5pct';
}

const buckets = {
  noSplit: { worse_5pct:0, worse_1to5:0, worse_0to1:0, exact:0, better_0to1:0, better_1to5:0, better_5pct:0, no_route:0 },
  split:   { worse_5pct:0, worse_1to5:0, worse_0to1:0, exact:0, better_0to1:0, better_1to5:0, better_5pct:0, no_route:0 },
};
const records = [];

for (let i = 0; i < clean.length; i++) {
  const swap = clean[i];
  const srcAddr = swap.swap.srcToken.toLowerCase();
  const src = srcAddr === USDTB.address ? USDTB : SUSDE;
  const dst = srcAddr === USDTB.address ? SUSDE : USDTB;
  const amount = BigInt(swap.swap.spentAmount);
  const actual = BigInt(swap.swap.returnAmount);

  // No splits (Phase 1)
  let noSplitDiffBps = null, noSplitPath = '';
  try {
    const r = await findBestRoute(pricing, src, dst, amount, swap.blockNumber, { maxHops: 3 });
    if (r.best) {
      noSplitDiffBps = actual > 0n ? Number((r.best.output - actual) * 10000n / actual) : 0;
      noSplitPath = r.best.path.map(p => p.symbol).join('→');
      buckets.noSplit[bucket(noSplitDiffBps)]++;
    } else buckets.noSplit.no_route++;
  } catch { buckets.noSplit.no_route++; }

  // Splits (Phase 1.5)
  let splitDiffBps = null, splitPath = '', splitDetail = null;
  try {
    const r = await findBestRoute(pricing, src, dst, amount, swap.blockNumber, { maxHops: 3, useSplits: true });
    if (r.best) {
      splitDiffBps = actual > 0n ? Number((r.best.output - actual) * 10000n / actual) : 0;
      splitPath = r.best.path.map(p => p.symbol).join('→');
      splitDetail = r.best.legs.map(l => `${l.from}→${l.to}[${l.poolCount}p]`).join(' ');
      buckets.split[bucket(splitDiffBps)]++;
    } else buckets.split.no_route++;
  } catch { buckets.split.no_route++; }

  records.push({
    tx: swap.txHash, block: swap.blockNumber,
    dir: src.symbol + '→' + dst.symbol, amountIn: swap.swap.spentDisplay,
    noSplit: { diffBps: noSplitDiffBps, path: noSplitPath },
    split:   { diffBps: splitDiffBps, path: splitPath, legs: splitDetail },
  });

  if ((i+1) % 10 === 0) process.stdout.write(`\r ${i+1}/${clean.length}`);
}
process.stdout.write('\n');

function fmt(b, total) {
  return `worse>5%:${b.worse_5pct} worse1-5%:${b.worse_1to5} worse0-1%:${b.worse_0to1} exact:${b.exact} better0-1%:${b.better_0to1} better1-5%:${b.better_1to5} better>5%:${b.better_5pct} no_route:${b.no_route}`;
}
console.log('\n=== No-splits (Phase 1) ===');
console.log(fmt(buckets.noSplit, clean.length));
console.log('\n=== Splits (Phase 1.5) ===');
console.log(fmt(buckets.split, clean.length));

// Per-swap improvement from splits
let improved = 0, regressed = 0, samePath = 0;
for (const r of records) {
  if (r.noSplit.diffBps == null || r.split.diffBps == null) continue;
  if (r.split.diffBps > r.noSplit.diffBps + 5) improved++;
  else if (r.split.diffBps < r.noSplit.diffBps - 5) regressed++;
  else samePath++;
}
console.log(`\nSplits IMPROVED bp diff in: ${improved} swaps`);
console.log(`Splits REGRESSED bp diff in: ${regressed} swaps`);
console.log(`Splits matched noSplit (±5bp): ${samePath} swaps`);

writeFileSync('./data/pathfinder_splits_compare.json', JSON.stringify({ buckets, records }, null, 2));
console.log('\nSaved → data/pathfinder_splits_compare.json');
process.exit(0);
