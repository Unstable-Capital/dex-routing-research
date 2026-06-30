// Step 1: Validate that the DEXes in the 81 "clean" USDtb↔sUSDe swaps reproduce
// the on-chain amountOut at the historical block. Per hop:
//   1. Read (tokenIn, tokenOut, pool, amountIn, amountOut) from the receipt's Exchange/Swap event
//   2. Call adapter.getPricesVolume([amountIn]) at the historical block
//   3. Filter results to the actual pool address
//   4. Compare quote.prices[0] vs actual amountOut
//
// IMPORTANT: must set HTTP_PROVIDER_* env BEFORE importing paraswap-dex-lib
// (config.ts evaluates env at module-eval time).

import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;

import { readFileSync } from 'fs';
import { createAdapterSystem } from './shared/adapterWrapper.js';

const KYBER_PROTOCOL_TO_ADAPTER = {
  'UniswapV3':       'UniswapV3',
  'UniswapV4':       'UniswapV4',
  'MakerPSM':        'LitePsm',
  'SkyPSM':          'LitePsm',
  'SkySavings':      'SkyConverter',
  'LidoWstETH':      'wstETH',
  'LidoStETH':       'wstETH',
  'CurveStableSwap': 'CurveV1StableNg',
  'CurveTricrypto':  'CurveV1StableNg',
  'Curve':           'CurveV1StableNg', // fallback
  'BalancerV2Vault': 'BalancerV2',
  'BalancerV3':      'BalancerV3',
  'Aerodrome':       'Aerodrome',
  'PancakeswapV3':   'PancakeswapV3',
  'FluidDex':        'FluidDex',
  'SolidlyV3':       'SolidlyV3',
  'MaverickV2':      'MaverickV2',
};

const RFQ_PROTOCOLS = new Set(['NativeRFQ', 'HashflowRFQ', 'BebopRFQ']);
const ROUTING_INFRA = new Set(['Permit2Router']);
const QUOTABLE = new Set(['UniswapV3', 'UniswapV4', 'FluidDex', 'Curve']);

const dataset = readFileSync('./data/usdtb_susde_454.ndjson', 'utf-8').split('\n').filter(Boolean);
const swaps = dataset.map(JSON.parse);

// Filter to "clean" swaps: every hop's protocol is in QUOTABLE or ROUTING_INFRA (no RFQ, no Unknown, no Sky)
const cleanSwaps = swaps.filter(r => {
  const hops = r.hops || [];
  if (hops.length === 0) return false;
  return hops.every(h => {
    const p = h.protocol || 'Unknown';
    return QUOTABLE.has(p) || ROUTING_INFRA.has(p);
  });
});

console.log(`Total swaps: ${swaps.length}`);
console.log(`Clean swaps (all hops UniV3/V4/FluidDex/Curve): ${cleanSwaps.length}`);

const adapters = await createAdapterSystem({
  mainnet: process.env.RPC_URL_MAINNET,
  base: process.env.RPC_URL_BASE,
});

console.log('Initializing slow adapters (CurveV1StableNg, FluidDex, UniswapV4)...');
const initT = Date.now();
await adapters.initSlowAdapters(['mainnet']);
console.log(`Init done in ${Date.now() - initT}ms\n`);

// Tally
const stats = {
  byProto: {},
  bucket: { exact: 0, within_0_1pct: 0, within_1pct: 0, within_5pct: 0, larger: 0, null_quote: 0, error: 0 },
  poolMismatches: [],
  samples: { exact: [], within_1pct: [], larger: [], null_quote: [] },
};

function bumpProto(proto, key) {
  if (!stats.byProto[proto]) stats.byProto[proto] = { total: 0, exact: 0, within_0_1pct: 0, within_1pct: 0, within_5pct: 0, larger: 0, null_quote: 0, error: 0 };
  stats.byProto[proto].total++;
  stats.byProto[proto][key]++;
}

let hopsProcessed = 0;
let hopsSkipped = 0;
const totalHops = cleanSwaps.reduce((s, r) => s + r.hops.filter(h => !ROUTING_INFRA.has(h.protocol)).length, 0);

for (let si = 0; si < cleanSwaps.length; si++) {
  const swap = cleanSwaps[si];
  for (const hop of swap.hops) {
    const proto = hop.protocol || 'Unknown';
    if (ROUTING_INFRA.has(proto)) { hopsSkipped++; continue; }
    if (!hop.amountIn || !hop.amountOut || !hop.tokenIn || !hop.tokenOut || !hop.pool) {
      bumpProto(proto, 'error');
      hopsProcessed++;
      continue;
    }
    const adapterKey = KYBER_PROTOCOL_TO_ADAPTER[proto] || proto;
    const amountIn = BigInt(hop.amountIn);
    const actualOut = BigInt(hop.amountOut);

    try {
      const result = await adapters.quotePool({
        chain: 'mainnet',
        exchange: adapterKey,
        srcToken: { address: hop.tokenIn, decimals: 18 },  // decimals filled later via cache; default ok for ratio compare
        destToken: { address: hop.tokenOut, decimals: 18 },
        amounts: [0n, amountIn],
        blockNumber: swap.blockNumber,
        poolAddresses: [hop.pool],
      });

      if (!result || result.length === 0) {
        bumpProto(proto, 'null_quote');
        if (stats.samples.null_quote.length < 3) stats.samples.null_quote.push({txHash: swap.txHash, pool: hop.pool, proto, adapterKey});
      } else {
        // result is an array of pool quotes; find the one matching our pool address (if filtered properly there's one)
        const quoted = result[0];
        const predOut = BigInt(quoted.prices[1]);
        const diff = predOut > actualOut ? predOut - actualOut : actualOut - predOut;
        const ratioBps = actualOut > 0n ? Number(diff * 10000n / actualOut) : 0;

        if (predOut === actualOut) bumpProto(proto, 'exact');
        else if (ratioBps <= 10) bumpProto(proto, 'within_0_1pct');
        else if (ratioBps <= 100) bumpProto(proto, 'within_1pct');
        else if (ratioBps <= 500) bumpProto(proto, 'within_5pct');
        else bumpProto(proto, 'larger');

        // Collect samples
        const cat = predOut === actualOut ? 'exact' : ratioBps <= 100 ? 'within_1pct' : 'larger';
        if (stats.samples[cat] && stats.samples[cat].length < 3) {
          stats.samples[cat].push({txHash: swap.txHash, pool: hop.pool, proto, actualOut: actualOut.toString(), predOut: predOut.toString(), ratioBps});
        }
      }
    } catch (err) {
      bumpProto(proto, 'error');
      if (stats.samples.null_quote.length < 3) stats.samples.null_quote.push({txHash: swap.txHash, pool: hop.pool, proto, error: err.message.slice(0, 100)});
    }
    hopsProcessed++;
    if (hopsProcessed % 50 === 0) {
      process.stdout.write(`\rprocessed ${hopsProcessed}/${totalHops} hops`);
    }
  }
}
console.log(`\n\nProcessed ${hopsProcessed} hops, skipped ${hopsSkipped} routing-infra hops\n`);

console.log('=== By protocol (counts) ===');
console.log('protocol'.padEnd(18), 'total'.padStart(6), 'exact'.padStart(7), '≤0.1%'.padStart(7), '≤1%'.padStart(7), '≤5%'.padStart(7), '>5%'.padStart(7), 'null'.padStart(6), 'error'.padStart(6));
for (const [p, s] of Object.entries(stats.byProto).sort((a,b) => b[1].total - a[1].total)) {
  console.log(p.padEnd(18), String(s.total).padStart(6), String(s.exact).padStart(7), String(s.within_0_1pct).padStart(7), String(s.within_1pct).padStart(7), String(s.within_5pct).padStart(7), String(s.larger).padStart(7), String(s.null_quote).padStart(6), String(s.error).padStart(6));
}

console.log('\n=== Sample hops (showing actual vs predicted) ===');
for (const cat of ['exact', 'within_1pct', 'larger', 'null_quote']) {
  for (const s of stats.samples[cat]) {
    console.log(`[${cat}] tx ${s.txHash?.slice(0,14)}.. pool ${s.pool?.slice(0,14)}.. proto=${s.proto} actual=${s.actualOut || ''} pred=${s.predOut || ''} ratioBps=${s.ratioBps ?? ''} ${s.error || ''}`);
  }
}

process.exit(0);
