import { config } from 'dotenv';
config({ path: './.env' });

import { createAdapterSystem } from '../shared/adapterWrapper.js';

const srcToken = { address: '0x80ac24aA929eaF5013f6436cdA2a7ba190f5Cc0b', decimals: 6, symbol: 'syrupUSDC' };
const destToken = { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6, symbol: 'USDC' };
const blockNumber = 24977599;
const inputAmount = 10000000000n;

async function main() {
  const rpcUrls = { mainnet: process.env.RPC_URL_MAINNET, base: process.env.RPC_URL_BASE };
  const adapters = await createAdapterSystem(rpcUrls);

  // Test only fast exchanges (no slow init needed)
  const fastExchanges = ['UniswapV3', 'UniswapV4', 'MaverickV2', 'SolidlyV3', 'PancakeswapV3'];

  for (const exchange of fastExchanges) {
    try {
      const quotes = await Promise.race([
        adapters.quotePool({
          chain: 'mainnet', exchange, srcToken, destToken,
          amounts: [inputAmount], blockNumber, poolAddresses: []
        }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 15000))
      ]);
      if (quotes && quotes.length > 0) {
        for (const q of quotes) {
          console.log(`${exchange}: pool=${q.poolAddress} price=${q.prices?.[0]?.toString() || '0'} gas=${q.gasCost}`);
        }
      } else {
        console.log(`${exchange}: no pools`);
      }
    } catch (err) {
      console.log(`${exchange}: ${err.message}`);
    }
  }

  // Now test FluidDex (needs init at latest)
  try {
    await adapters.initSlowAdapters(['mainnet']);
    const fQuotes = await Promise.race([
      adapters.quotePool({
        chain: 'mainnet', exchange: 'FluidDex', srcToken, destToken,
        amounts: [inputAmount], blockNumber, poolAddresses: []
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 15000))
    ]);
    if (fQuotes && fQuotes.length > 0) {
      for (const q of fQuotes) {
        console.log(`FluidDex: pool=${q.poolAddress} price=${q.prices?.[0]?.toString() || '0'} gas=${q.gasCost}`);
      }
    } else {
      console.log('FluidDex: no pools');
    }
  } catch (err) {
    console.log(`FluidDex: ${err.message}`);
  }

  console.log(`\nExpected: 8607999415 (from aggregators at block ${blockNumber})`);
  adapters.close();
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
