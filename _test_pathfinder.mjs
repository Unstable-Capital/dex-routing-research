// Test the pathExplorer against the 454 USDtb↔sUSDe swaps.
// For each swap, run findBestRoute and compare our predicted output to the
// kyberswap-observed `returnAmount`. Report per-bucket match rate.

import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;

import { readFileSync } from 'fs';
import { createPricingSystem } from './shared/pricingHelperWrapper.js';
import { findBestRoute, DEFAULT_INTERMEDIARIES_MAINNET } from './shared/pathExplorer.js';

const USDTB = { symbol: 'USDtb', address: '0xc139190f447e929f090edeb554d95abb8b18ac1c', decimals: 18 };
const SUSDE = { symbol: 'sUSDe', address: '0x9d39a5de30e57443bff2a8307a4256c8797a3497', decimals: 18 };

// Load a small sample first to validate the pipeline before scaling.
const dataset = readFileSync('./data/usdtb_susde_454.ndjson', 'utf-8').split('\n').filter(Boolean);
const swaps = dataset.map(JSON.parse);
// Take 5 of each direction as a smoke sample
const sample = [];
let dirA = 0, dirB = 0;
for (const s of swaps) {
  const src = s.swap.srcToken.toLowerCase();
  const dst = s.swap.dstToken.toLowerCase();
  if (src === USDTB.address && dst === SUSDE.address && dirA < 5) { sample.push({...s, dir: 'USDtb→sUSDe'}); dirA++; }
  else if (src === SUSDE.address && dst === USDTB.address && dirB < 5) { sample.push({...s, dir: 'sUSDe→USDtb'}); dirB++; }
  if (dirA >= 5 && dirB >= 5) break;
}
console.log(`Sampled ${sample.length} swaps (${dirA} USDtb→sUSDe, ${dirB} sUSDe→USDtb)`);

const pricing = await createPricingSystem({
  mainnet: process.env.RPC_URL_MAINNET,
  base: process.env.RPC_URL_BASE,
});
console.log('PricingHelper system ready');

console.log('\nInit (one-shot for slow adapters)...');
const t0 = Date.now();
await pricing.initAll({ chain: 'mainnet' });
console.log(`Init done in ${Date.now() - t0}ms\n`);

for (const swap of sample) {
  const src = swap.dir === 'USDtb→sUSDe' ? USDTB : SUSDE;
  const dst = swap.dir === 'USDtb→sUSDe' ? SUSDE : USDTB;
  const amount = BigInt(swap.swap.spentAmount);
  const actual = BigInt(swap.swap.returnAmount);

  const t = Date.now();
  const result = await findBestRoute(pricing, src, dst, amount, swap.blockNumber, { maxHops: 3 });
  const dt = Date.now() - t;

  const best = result.best;
  const pathLabel = best ? best.path.map(p => p.symbol).join(' → ') : '(no route)';
  const predicted = best ? best.output : 0n;
  const diffPct = actual > 0n
    ? Number((predicted - actual) * 10000n / actual) / 100
    : 0;

  console.log(`[${swap.dir}] block=${swap.blockNumber} amount=${swap.swap.spentDisplay} `
            + `kyberOut=${swap.swap.returnDisplay} ours=${predicted.toString()} diff=${diffPct.toFixed(2)}% `
            + `path="${pathLabel}" enum=${result.pathsEnumerated} eval=${result.pathsEvaluated} dt=${dt}ms`);
}
process.exit(0);
