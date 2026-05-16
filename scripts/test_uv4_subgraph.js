import { config } from 'dotenv';
config({ path: './.env' });

// Must set before any dex-lib imports
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;

import { createRequire } from 'module';
const require = createRequire(import.meta.url);

async function main() {
  console.error('API_KEY_THE_GRAPH:', process.env.API_KEY_THE_GRAPH ? process.env.API_KEY_THE_GRAPH.slice(0, 8) + '...' : 'NOT SET');
  console.error('HTTP_PROVIDER_1:', process.env.HTTP_PROVIDER_1 ? 'SET' : 'NOT SET');

  const { DummyDexHelper } = require((process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex-helper/dummy-dex-helper.ts');
  const { Network, SwapSide } = require((process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/constants.ts');
  const { UniswapV4 } = require((process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/uniswap-v4/uniswap-v4.ts');

  const helper = new DummyDexHelper(Network.MAINNET, process.env.RPC_URL_MAINNET);
  const uv4 = new UniswapV4(Network.MAINNET, 'UniswapV4', helper);

  // Get actual block number — UV4 subgraph rejects 'latest' string
  const blockNumber = await helper.provider.getBlockNumber();
  console.error('Current block:', blockNumber);

  console.error('Calling initializePricing with actual block number...');
  const start = Date.now();
  await uv4.initializePricing(blockNumber);
  console.error('initializePricing done in', Date.now() - start, 'ms');

  const syrupUSDC = { address: '0x80ac24aa929eaf5013f6436cda2a7ba190f5cc0b', decimals: 6 };
  const USDC = { address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6 };
  const pools = await uv4.getPoolIdentifiers(syrupUSDC, USDC, SwapSide.SELL, 'latest');
  console.error('syrupUSDC/USDC pools:', pools?.length || 0);
  if (pools) pools.slice(0, 5).forEach(p => console.error('  ', p));

  const wstETH = { address: '0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0', decimals: 18 };
  const WETH = { address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', decimals: 18 };
  const pools2 = await uv4.getPoolIdentifiers(wstETH, WETH, SwapSide.SELL, 'latest');
  console.error('wstETH/WETH pools:', pools2?.length || 0);

  helper.provider?.destroy?.();
  process.exit(0);
}

main().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
