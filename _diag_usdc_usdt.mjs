// Diagnostic: how many pools does PricingHelper return for USDC→USDT?
// This is THE most-liquid stable pair on mainnet. If we only see 1-2 pools
// here, the issue is adapter coverage. If we see 20+, our pathExplorer
// filtering is dropping pools.

import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;

import { createPricingSystem } from './shared/pricingHelperWrapper.js';

const USDC = { symbol: 'USDC', address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6 };
const USDT = { symbol: 'USDT', address: '0xdac17f958d2ee523a2206206994597c13d831ec7', decimals: 6 };

const pricing = await createPricingSystem({
  mainnet: process.env.RPC_URL_MAINNET,
  base: process.env.RPC_URL_BASE,
});
console.log(`PricingHelper sees ${pricing.getAllDexKeys('mainnet').length} dex keys on mainnet\n`);

console.log('Initing slow adapters (parallel, 60s/adapter max)...');
const t0 = Date.now();
await pricing.initAll({ chain: 'mainnet' });
console.log(`Init done in ${Date.now() - t0}ms\n`);

const blockNumber = await pricing.systems.mainnet.helper.provider.getBlockNumber();
console.log(`Current block: ${blockNumber}\n`);

// Try several sizes — some adapters report based on size
const sizes = [
  { label: '1 USDC', amount: 1n * 10n**6n },
  { label: '1,000 USDC', amount: 1000n * 10n**6n },
  { label: '100,000 USDC', amount: 100000n * 10n**6n },
  { label: '1,000,000 USDC', amount: 1000000n * 10n**6n },
];

for (const sz of sizes) {
  console.log(`\n=== USDC → USDT for ${sz.label} (block ${blockNumber}) ===`);
  const t = Date.now();
  const quotes = await pricing.quoteAllAdapters({
    chain: 'mainnet',
    srcToken: USDC,
    destToken: USDT,
    amounts: [0n, sz.amount],
    blockNumber,
  });
  console.log(`Got ${quotes.length} pool quotes in ${Date.now() - t}ms from ${new Set(quotes.map(q => q.exchange)).size} unique exchanges`);

  if (quotes.length === 0) continue;

  // Sort by output desc
  const ranked = quotes.map(q => ({
    exchange: q.exchange,
    pool: (q.poolAddresses || [])[0] || '(none)',
    output: BigInt(q.prices?.[1] || 0),
    poolId: (q.poolIdentifiers || [])[0] || '',
    gasCost: q.gasCost,
  })).sort((a, b) => (b.output > a.output ? 1 : -1));

  // Show top 15 + count by exchange
  console.log('\nTop 15 pools by output:');
  console.log('  ' + 'exchange'.padEnd(20) + 'pool'.padEnd(46) + 'output'.padStart(20));
  for (const r of ranked.slice(0, 15)) {
    const outDisp = (Number(r.output) / 1e6).toFixed(6);
    console.log(`  ${r.exchange.padEnd(20)}${r.pool.padEnd(46)}${outDisp.padStart(20)}`);
  }

  const byExchange = {};
  for (const r of ranked) byExchange[r.exchange] = (byExchange[r.exchange] || 0) + 1;
  console.log(`\nPools per exchange (across all ${ranked.length} returned):`);
  for (const [ex, n] of Object.entries(byExchange).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${ex.padEnd(20)} ${n}`);
  }
}

process.exit(0);
