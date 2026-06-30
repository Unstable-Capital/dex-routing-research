// Step 3: For every "Unknown" hop (and the SkySavings-mislabeled hops),
// try each candidate adapter's getPoolIdentifiers and match against the actual pool address.
// Build {chain:poolAddress → adapter} map and save to disk for reuse.

import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;

import { readFileSync, writeFileSync } from 'fs';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);

const { DummyDexHelper } = require((process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex-helper/dummy-dex-helper.ts');
const { Network, SwapSide } = require((process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/constants.ts');

// Candidate adapters: all the ones in ADAPTER_MAP that we want to try
const CANDIDATES = [
  { exchange: 'UniswapV3', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/uniswap-v3/uniswap-v3.ts', className: 'UniswapV3' },
  { exchange: 'UniswapV4', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/uniswap-v4/uniswap-v4.ts', className: 'UniswapV4', slow: true },
  { exchange: 'UniswapV2', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/uniswap-v2/uniswap-v2.ts', className: 'UniswapV2' },
  { exchange: 'BalancerV2', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/balancer-v2/balancer-v2.ts', className: 'BalancerV2', slow: true },
  { exchange: 'BalancerV3', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/balancer-v3/balancer-v3.ts', className: 'BalancerV3', slow: true },
  { exchange: 'CurveV1', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/curve-v1/curve-v1.ts', className: 'CurveV1', slow: true },
  { exchange: 'CurveV1Factory', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/curve-v1-factory/curve-v1-factory.ts', className: 'CurveV1Factory', slow: true },
  { exchange: 'CurveV1StableNg', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/curve-v1-stable-ng/curve-v1-stable-ng.ts', className: 'CurveV1StableNg', slow: true },
  { exchange: 'FluidDex', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/fluid-dex/fluid-dex.ts', className: 'FluidDex', slow: true },
  { exchange: 'FluidDexLite', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/fluid-dex-lite/fluid-dex-lite.ts', className: 'FluidDexLite', slow: true },
  { exchange: 'PancakeswapV3', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/pancakeswap-v3/pancakeswap-v3.ts', className: 'PancakeswapV3' },
  { exchange: 'SolidlyV3', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/solidly-v3/solidly-v3.ts', className: 'SolidlyV3' },
  { exchange: 'MaverickV2', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/maverick-v2/maverick-v2.ts', className: 'MaverickV2' },
  { exchange: 'LitePsm', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/lite-psm/lite-psm.ts', className: 'LitePsm', slow: true },
  { exchange: 'wstETH', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/wsteth/wsteth.ts', className: 'WstETH' },
  { exchange: 'Spark', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/spark/spark.ts', className: 'Spark' },
  { exchange: 'sUSDe', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/erc4626/erc4626.ts', className: 'ERC4626', dexKey: 'sUSDe' },
  { exchange: 'sUSDS', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/erc4626/erc4626.ts', className: 'ERC4626', dexKey: 'sUSDS' },
  { exchange: 'sDAI', module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/erc4626/erc4626.ts', className: 'ERC4626', dexKey: 'sDAI' },
];

const helper = new DummyDexHelper(Network.MAINNET, process.env.RPC_URL_MAINNET);

const adapters = [];
console.log('Constructing candidate adapters...');
for (const c of CANDIDATES) {
  try {
    const mod = require(c.module);
    const A = mod[c.className];
    if (!A) { console.log(`  SKIP ${c.exchange}: class not found`); continue; }
    const adapter = new A(Network.MAINNET, c.dexKey || c.exchange, helper);
    adapters.push({ ...c, adapter });
  } catch (e) {
    console.log(`  SKIP ${c.exchange}: ${e.message.slice(0,80)}`);
  }
}
console.log(`Have ${adapters.length} candidate adapters`);

// Init slow ones
console.log('Initializing slow adapters...');
const blockNumber = await helper.provider.getBlockNumber();
for (const a of adapters.filter(x => x.slow)) {
  try {
    const t = Date.now();
    await Promise.race([
      a.adapter.initializePricing(blockNumber),
      new Promise((_, rej) => setTimeout(() => rej(new Error('init timeout')), 60000)),
    ]);
    console.log(`  ${a.exchange}: init in ${Date.now()-t}ms`);
  } catch (e) {
    console.log(`  ${a.exchange}: init failed: ${e.message.slice(0,80)}`);
  }
}

// Collect unique (pool, tokenIn, tokenOut, block) tuples from Unknown + ambiguous hops
const dataset = readFileSync('./data/usdtb_susde_454.ndjson', 'utf-8').split('\n').filter(Boolean);
const swaps = dataset.map(JSON.parse);

const TARGET_PROTOS = new Set(['Unknown', 'SkySavings', 'UniswapV2']);

const probes = new Map();
for (const r of swaps) {
  for (const h of (r.hops || [])) {
    if (!TARGET_PROTOS.has(h.protocol || 'Unknown')) continue;
    if (!h.pool || !h.tokenIn || !h.tokenOut) continue;
    const key = h.pool.toLowerCase();
    if (probes.has(key)) continue;
    probes.set(key, {
      pool: h.pool,
      tokenIn: h.tokenIn,
      tokenOut: h.tokenOut,
      blockNumber: r.blockNumber,
      kyberLabel: h.protocol || 'Unknown',
    });
  }
}
console.log(`\nUnique pools to identify: ${probes.size}`);

// For each pool, try each adapter
const results = {};
let processed = 0;
for (const [poolKey, probe] of probes) {
  let matched = null;
  for (const a of adapters) {
    try {
      const ids = await a.adapter.getPoolIdentifiers(
        { address: probe.tokenIn, decimals: 18 },
        { address: probe.tokenOut, decimals: 18 },
        SwapSide.SELL,
        probe.blockNumber,
      );
      if (ids && ids.some(id => id.toLowerCase().includes(poolKey))) {
        matched = a.exchange;
        break;
      }
    } catch {}
  }
  results[probe.pool] = { kyberLabel: probe.kyberLabel, adapter: matched };
  processed++;
  if (processed % 25 === 0) process.stdout.write(`\r ${processed}/${probes.size}`);
}
process.stdout.write('\n');

// Tally
const byKyberLabel = {};
const byAdapter = {};
for (const [pool, r] of Object.entries(results)) {
  const lbl = r.kyberLabel;
  if (!byKyberLabel[lbl]) byKyberLabel[lbl] = { total: 0, matched: 0, byAdapter: {} };
  byKyberLabel[lbl].total++;
  if (r.adapter) {
    byKyberLabel[lbl].matched++;
    byKyberLabel[lbl].byAdapter[r.adapter] = (byKyberLabel[lbl].byAdapter[r.adapter] || 0) + 1;
    byAdapter[r.adapter] = (byAdapter[r.adapter] || 0) + 1;
  }
}

console.log('\n=== By kyberswap label ===');
for (const [lbl, s] of Object.entries(byKyberLabel)) {
  console.log(`${lbl}: ${s.matched}/${s.total} identified`);
  for (const [adp, n] of Object.entries(s.byAdapter)) console.log(`  → ${adp}: ${n}`);
}

console.log('\n=== By adapter (total matches) ===');
for (const [adp, n] of Object.entries(byAdapter).sort((a,b) => b[1] - a[1])) console.log(`  ${adp}: ${n}`);

console.log(`\nTotal pools identified: ${Object.values(results).filter(r => r.adapter).length}/${probes.size}`);

writeFileSync('./data/pool_identifications.json', JSON.stringify(results, null, 2));
console.log('Saved → data/pool_identifications.json');
process.exit(0);
