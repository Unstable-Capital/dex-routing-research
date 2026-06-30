// Full coverage diagnostic:
//   1. initAll with verbose logging — reveals every adapter that failed init
//   2. For each Ethena-relevant pair, call probePoolIdentifiers to see WHICH
//      adapters returned non-empty ID lists vs which returned empty.
//
// This pinpoints adapter coverage gaps without conflating them with quote
// pricing errors.

import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;

import { createPricingSystem } from './shared/pricingHelperWrapper.js';

const T = {
  USDC:  { symbol:'USDC',  address:'0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals:6  },
  USDT:  { symbol:'USDT',  address:'0xdac17f958d2ee523a2206206994597c13d831ec7', decimals:6  },
  USDtb: { symbol:'USDtb', address:'0xc139190f447e929f090edeb554d95abb8b18ac1c', decimals:18 },
  USDe:  { symbol:'USDe',  address:'0x4c9edd5852cd905f086c759e8383e09bff1e68b3', decimals:18 },
  sUSDe: { symbol:'sUSDe', address:'0x9d39a5de30e57443bff2a8307a4256c8797a3497', decimals:18 },
};

const pairs = [
  [T.USDC,  T.USDT,  'USDC→USDT  (baseline)'],
  [T.USDe,  T.USDT,  'USDe→USDT  (key intermediate)'],
  [T.USDC,  T.USDe,  'USDC→USDe  (key intermediate)'],
  [T.USDtb, T.USDe,  'USDtb→USDe'],
  [T.USDtb, T.USDC,  'USDtb→USDC'],
  [T.USDe,  T.sUSDe, 'USDe→sUSDe (vault deposit)'],
  [T.sUSDe, T.USDe,  'sUSDe→USDe (vault redeem)'],
  [T.sUSDe, T.USDC,  'sUSDe→USDC'],
  [T.sUSDe, T.USDT,  'sUSDe→USDT'],
];

const pricing = await createPricingSystem({mainnet: process.env.RPC_URL_MAINNET, base: process.env.RPC_URL_BASE});
console.log(`PricingHelper sees ${pricing.getAllDexKeys('mainnet').length} dex keys on mainnet\n`);

console.log('=== INIT PHASE (with verbose logging) ===');
const t0 = Date.now();
const initStatus = await pricing.initAll({ chain: 'mainnet', verbose: true });
console.log(`\nTotal init time: ${Date.now()-t0}ms\n`);

// Show ALL init statuses by state
const okList = [], noInitList = [], failedList = [];
for (const [key, s] of Object.entries(initStatus)) {
  if (s.state === 'ok') okList.push([key, s.ms]);
  else if (s.state === 'no_init') noInitList.push([key, s.ms]);
  else if (s.state === 'failed') failedList.push([key, s.error]);
}
console.log(`Init OK (${okList.length}):     ${okList.map(([k]) => k).sort().join(', ')}`);
console.log(`\nNo init needed (${noInitList.length}): ${noInitList.map(([k]) => k).sort().join(', ')}`);
console.log(`\nFailed init (${failedList.length}):`);
for (const [k, e] of failedList) console.log(`    ${k.padEnd(28)} ${e}`);

console.log('\n=== POOL IDENTIFIER COVERAGE PER PAIR ===');
const blockNumber = await pricing.systems.mainnet.helper.provider.getBlockNumber();
console.log(`Block: ${blockNumber}\n`);

for (const [src, dst, label] of pairs) {
  console.log(`\n${label}  (${src.symbol}→${dst.symbol})`);
  const idMap = await pricing.probePoolIdentifiers({
    chain: 'mainnet', srcToken: src, destToken: dst, blockNumber,
  });
  const withIds = [];
  const empty = [];
  for (const [key, ids] of Object.entries(idMap)) {
    const count = Array.isArray(ids) ? ids.length : 0;
    if (count > 0) withIds.push({ key, count, sample: ids.slice(0, 2) });
    else empty.push(key);
  }
  withIds.sort((a,b) => b.count - a.count);
  console.log(`  ${withIds.length} adapters returned pool IDs (total ${withIds.reduce((s,a)=>s+a.count,0)} pool IDs):`);
  for (const a of withIds.slice(0, 12)) {
    const sampleShort = a.sample.map(s => s.length > 50 ? s.slice(0, 50) + '…' : s).join(' | ');
    console.log(`    ${a.key.padEnd(24)} ${String(a.count).padStart(3)} pools — sample: ${sampleShort}`);
  }
  if (withIds.length > 12) console.log(`    ... (${withIds.length - 12} more)`);
  // Don't print full empty list (always ~70 entries) but flag adapters that
  // SHOULD have liquidity for this pair if they're in the empty bucket.
  const surprisingEmpty = ['CurveV1', 'CurveV1Factory', 'CurveV1StableNg', 'BalancerV2', 'BalancerV3', 'UniswapV4', 'FluidDex'].filter(k => empty.includes(k));
  if (surprisingEmpty.length > 0) {
    console.log(`  SURPRISING empties (initialized OK but no IDs): ${surprisingEmpty.join(', ')}`);
  }
}
process.exit(0);
