import 'dotenv/config';
process.on('unhandledRejection', () => {});
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import { buildResidentUniverse } from './shared/residentUniverse.mjs';

const BLOCK = 25428624;
const WETH = '0xC02aaa39b223FE8D0a0e5C4F27eAD9083C756Cc2';
const USDC = '0xA0b86991c6218b36c1D19D4a2e9Eb0cE3606eB48';

// build resident universe from our survivor set (sample pairs for speed)
const U = await buildResidentUniverse({ block: BLOCK, samplePairs: 150 });
console.log(`resident universe: warmed ${U.warmed}/${U.pairs.length} survivor pairs in ${(U.warmMs/1000).toFixed(1)}s`);

// ---- any algorithm can now quote via dex-lib native pricing ----
const oneWeth = [0n, 10n ** 18n];
let t = Date.now();
const pools = await U.quote(U.tok(WETH), U.tok(USDC), oneWeth);
console.log(`\nquote 1 WETH -> USDC : ${pools.length} resident pools priced in ${Date.now()-t}ms`);
for (const p of pools) {
  const out = Number(p.prices[p.prices.length-1]) / 1e6;
  console.log(`  ${p.exchange.padEnd(14)} ${out.toFixed(2).padStart(10)} USDC  gas~${p.gasCost}  ${(p.poolAddresses||[])[0]}`);
}

// re-quote to show resident state is REUSED (no re-fetch)
t = Date.now();
await U.quote(U.tok(WETH), U.tok(USDC), oneWeth);
console.log(`re-quote (resident, no state fetch): ${Date.now()-t}ms`);

// trivial "algorithm" on top: best single-pool execution
if (pools.length) {
  const best = pools.reduce((a,b) => BigInt(a.prices[1]) >= BigInt(b.prices[1]) ? a : b);
  console.log(`\nbest venue for 1 WETH->USDC: ${best.exchange} @ ${(Number(best.prices[1])/1e6).toFixed(2)} USDC`);
}
process.exit(0);
