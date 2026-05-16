import { config } from 'dotenv';
config({ path: './.env' });

import { createAdapterSystem } from '../shared/adapterWrapper.js';

const srcToken = { address: '0x80ac24aA929eaF5013f6436cdA2a7ba190f5Cc0b', decimals: 6, symbol: 'syrupUSDC' };
const destToken = { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6, symbol: 'USDC' };
const blockNumber = 24977599;
const inputAmount = 10000000000n; // 10K syrupUSDC

async function main() {
  const rpcUrls = { mainnet: process.env.RPC_URL_MAINNET, base: process.env.RPC_URL_BASE };
  const adapters = await createAdapterSystem(rpcUrls);
  await adapters.initSlowAdapters(['mainnet']);

  const amounts = [0n, 10000000n, 50000000n, 100000000n, 500000000n,
    1000000000n, 2000000000n, 3000000000n, 5000000000n, 7000000000n,
    8500000000n, 9500000000n, inputAmount];

  console.log('=== discoverAllPools for syrupUSDC/USDC ===');
  const { pools, elapsedMs } = await adapters.discoverAllPools({
    chain: 'mainnet', srcToken, destToken, amounts, blockNumber
  });
  console.log(`Discovered ${pools.length} pools in ${elapsedMs}ms:`);
  for (const p of pools) {
    const maxPrice = p.prices[p.prices.length - 1];
    console.log(`  ${p.exchange} ${p.poolAddress} maxPrice=${maxPrice}`);
  }

  // Try UniswapV4 directly
  console.log('\n=== Direct UniswapV4 quote ===');
  const uv4 = await adapters.quotePool({
    chain: 'mainnet', exchange: 'UniswapV4', srcToken, destToken,
    amounts: [inputAmount], blockNumber, poolAddresses: []
  });
  console.log('UniswapV4 result:', JSON.stringify(uv4, (k, v) => typeof v === 'bigint' ? v.toString() : v, 2));

  // Try with specific pool address from aggregator data
  console.log('\n=== Direct UniswapV4 with specific pool ===');
  const uv4pool = await adapters.quotePool({
    chain: 'mainnet', exchange: 'UniswapV4', srcToken, destToken,
    amounts: [inputAmount], blockNumber, poolAddresses: ['0xcdb422a853a4fa2deb']
  });
  console.log('UniswapV4 specific:', JSON.stringify(uv4pool, (k, v) => typeof v === 'bigint' ? v.toString() : v, 2));

  // Also try UniswapV3
  console.log('\n=== Direct UniswapV3 quote ===');
  const uv3 = await adapters.quotePool({
    chain: 'mainnet', exchange: 'UniswapV3', srcToken, destToken,
    amounts: [inputAmount], blockNumber, poolAddresses: []
  });
  console.log('UniswapV3 result:', JSON.stringify(uv3, (k, v) => typeof v === 'bigint' ? v.toString() : v, 2));

  adapters.close();
}

main().catch(e => { console.error(e); process.exit(1); });
