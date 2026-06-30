import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;
import { readFileSync } from 'fs';
import { createPricingSystem } from './shared/pricingHelperWrapper.js';

const swaps = readFileSync('./data/usdtb_susde_454.ndjson', 'utf-8').split('\n').filter(Boolean).map(JSON.parse);
const cleanSwaps = swaps.filter(r => (r.hops || []).every(h => ['UniswapV3','UniswapV4','FluidDex','Curve','Permit2Router'].includes(h.protocol || 'Unknown')) && (r.hops || []).length > 0);
const swap = cleanSwaps.find(s => s.hops.some(h => h.protocol === 'UniswapV3'));
const hop = swap.hops.find(h => h.protocol === 'UniswapV3');
console.log(`HOP: pool=${hop.pool}`);
console.log(`     tokenIn=${hop.tokenIn} tokenOut=${hop.tokenOut}`);
console.log(`     amountIn=${hop.amountIn} actualOut=${hop.amountOut} block=${swap.blockNumber}`);

const pricing = await createPricingSystem({ mainnet: process.env.RPC_URL_MAINNET, base: process.env.RPC_URL_BASE });
console.log('System created');
await pricing.initAll({ chain: 'mainnet' });
console.log('Init done');

const all = await pricing.quoteAllAdapters({
  chain: 'mainnet',
  srcToken: { address: hop.tokenIn, decimals: 18 },
  destToken: { address: hop.tokenOut, decimals: 18 },
  amounts: [0n, BigInt(hop.amountIn)],
  blockNumber: swap.blockNumber,
});
console.log(`\nGot ${all.length} quotes from ${new Set(all.map(p=>p.exchange)).size} unique exchanges`);
for (const p of all) {
  const pa = (p.poolAddresses||[]).join(',');
  console.log(`  ${(p.exchange||'?').padEnd(20)} prices[1]=${p.prices?.[1]?.toString() || 'N/A'} poolAddresses=[${pa}]`);
}
process.exit(0);
