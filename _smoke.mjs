// Smoke test with verbose progress tracking
import 'dotenv/config';
console.log('[1] dotenv loaded');

const { createAdapterSystem } = await import('./shared/adapterWrapper.js');
console.log('[2] adapterWrapper imported');

const rpcUrls = {
  mainnet: process.env.RPC_URL_MAINNET,
  base: process.env.RPC_URL_BASE,
};
console.log('[3] rpcUrls:', rpcUrls);

const t0 = Date.now();
const adapters = await createAdapterSystem(rpcUrls);
console.log(`[4] adapter system created in ${Date.now() - t0}ms`);

// sUSDe (ERC-4626 vault) for sUSDe → USDe at a recent block
const USDE = '0x4c9edd5852cd905f086c759e8383e09bff1e68b3';
const SUSDE = '0x9d39a5de30e57443bff2a8307a4256c8797a3497';
const blockNumber = 25000000;

console.log('[5] calling quotePool sUSDe→USDe at block', blockNumber);
const t1 = Date.now();
const result = await adapters.quotePool({
  chain: 'mainnet',
  exchange: 'sUSDe',
  srcToken: { address: SUSDE, decimals: 18 },
  destToken: { address: USDE, decimals: 18 },
  amounts: [0n, 10n**18n, 100n*10n**18n, 1000n*10n**18n],
  blockNumber,
});
console.log(`[6] quote returned in ${Date.now() - t1}ms`);
console.log('result:', JSON.stringify(result, (k,v) => typeof v === 'bigint' ? v.toString() : v, 2));
