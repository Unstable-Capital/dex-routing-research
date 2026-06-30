import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;

import { createPricingSystem } from './shared/pricingHelperWrapper.js';

const T = {
  USDC: { symbol:'USDC', address:'0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals:6 },
  USDT: { symbol:'USDT', address:'0xdac17f958d2ee523a2206206994597c13d831ec7', decimals:6 },
  USDtb:{ symbol:'USDtb',address:'0xc139190f447e929f090edeb554d95abb8b18ac1c', decimals:18 },
  USDe: { symbol:'USDe', address:'0x4c9edd5852cd905f086c759e8383e09bff1e68b3', decimals:18 },
  sUSDe:{ symbol:'sUSDe',address:'0x9d39a5de30e57443bff2a8307a4256c8797a3497', decimals:18 },
};

const pairs = [
  [T.USDC, T.USDT, 1000000n * 10n**6n,  '1M USDC'],
  [T.USDT, T.USDC, 1000000n * 10n**6n,  '1M USDT'],
  [T.USDe, T.USDT, 1000000n * 10n**18n, '1M USDe'],
  [T.USDC, T.USDe, 1000000n * 10n**6n,  '1M USDC'],
  [T.USDtb,T.USDe, 100000n  * 10n**18n, '100K USDtb'],
  [T.USDtb,T.USDC, 100000n  * 10n**18n, '100K USDtb'],
  [T.USDtb,T.USDT, 100000n  * 10n**18n, '100K USDtb'],
  [T.sUSDe,T.USDe, 100000n  * 10n**18n, '100K sUSDe'],
  [T.sUSDe,T.USDC, 100000n  * 10n**18n, '100K sUSDe'],
  [T.sUSDe,T.USDT, 100000n  * 10n**18n, '100K sUSDe'],
  [T.sUSDe,T.USDtb,100000n  * 10n**18n, '100K sUSDe'],
];

const pricing = await createPricingSystem({mainnet: process.env.RPC_URL_MAINNET, base: process.env.RPC_URL_BASE});
console.log(`PricingHelper sees ${pricing.getAllDexKeys('mainnet').length} dex keys`);

console.log('Initing slow adapters...');
const t0 = Date.now();
await pricing.initAll({ chain: 'mainnet' });
console.log(`Init done in ${Date.now()-t0}ms\n`);
const blockNumber = await pricing.systems.mainnet.helper.provider.getBlockNumber();
console.log(`Block: ${blockNumber}\n`);

console.log('pair'.padEnd(20) + 'amt'.padEnd(14) + 'pools'.padStart(6) + ' exchanges');
console.log('-'.repeat(80));
for (const [src, dst, amt, label] of pairs) {
  const t = Date.now();
  const quotes = await pricing.quoteAllAdapters({
    chain:'mainnet', srcToken: src, destToken: dst,
    amounts: [0n, amt], blockNumber,
  });
  const exs = new Set(quotes.map(q => q.exchange));
  const exsList = [...exs].sort().join(',');
  const pair = `${src.symbol}→${dst.symbol}`;
  console.log(`${pair.padEnd(20)}${label.padEnd(14)}${String(quotes.length).padStart(6)} ${exsList}`);
}
process.exit(0);
