// Step 2: Smoke-test SkyConverter and validate against the 44 SkySavings swaps.
import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;

import { readFileSync } from 'fs';
import { createAdapterSystem } from './shared/adapterWrapper.js';

const dataset = readFileSync('./data/usdtb_susde_454.ndjson', 'utf-8').split('\n').filter(Boolean);
const swaps = dataset.map(JSON.parse);
const skySwaps = swaps.filter(r => (r.hops || []).some(h => h.protocol === 'SkySavings'));
console.log(`Sky-touching swaps: ${skySwaps.length}`);
const skyHops = skySwaps.flatMap(r => (r.hops || []).filter(h => h.protocol === 'SkySavings').map(h => ({ ...h, txHash: r.txHash, blockNumber: r.blockNumber })));
console.log(`SkySavings hops: ${skyHops.length}`);

const adapters = await createAdapterSystem({
  mainnet: process.env.RPC_URL_MAINNET,
  base: process.env.RPC_URL_BASE,
});

const stats = { exact: 0, within_0_1pct: 0, within_1pct: 0, within_5pct: 0, larger: 0, null_quote: 0, error: 0 };
const samples = [];

for (const hop of skyHops) {
  const amountIn = BigInt(hop.amountIn);
  const actualOut = BigInt(hop.amountOut);
  try {
    const result = await adapters.quotePool({
      chain: 'mainnet',
      exchange: 'SkyConverter',
      srcToken: { address: hop.tokenIn, decimals: 18 },
      destToken: { address: hop.tokenOut, decimals: 18 },
      amounts: [0n, amountIn],
      blockNumber: hop.blockNumber,
      poolAddresses: [hop.pool],
    });
    if (!result || result.length === 0) {
      stats.null_quote++;
      if (samples.length < 3) samples.push({ status: 'null', tx: hop.txHash, pool: hop.pool, tokenIn: hop.tokenIn, tokenOut: hop.tokenOut });
    } else {
      const predOut = BigInt(result[0].prices[1]);
      const diff = predOut > actualOut ? predOut - actualOut : actualOut - predOut;
      const ratioBps = actualOut > 0n ? Number(diff * 10000n / actualOut) : 0;
      let bucket;
      if (predOut === actualOut) bucket = 'exact';
      else if (ratioBps <= 10) bucket = 'within_0_1pct';
      else if (ratioBps <= 100) bucket = 'within_1pct';
      else if (ratioBps <= 500) bucket = 'within_5pct';
      else bucket = 'larger';
      stats[bucket]++;
      if (samples.length < 3 || bucket === 'larger') samples.push({ status: bucket, tx: hop.txHash, pool: hop.pool, actual: actualOut.toString(), pred: predOut.toString(), ratioBps });
    }
  } catch (err) {
    stats.error++;
    if (samples.length < 3) samples.push({ status: 'error', tx: hop.txHash, pool: hop.pool, msg: err.message.slice(0, 200) });
  }
}

console.log('\nSkyConverter validation:', stats);
console.log('\nSamples:');
for (const s of samples.slice(0, 10)) console.log(' ', s);
process.exit(0);
