// Step 1 measurement: RAM of the eager init baseline, and the marginal RAM of
// making lazy (UniV2/V3/V4) pools HOT (state loaded via getPool→generateState).
// Goal: extrapolate the cost of a Tycho-like resident, TVL-filtered universe.

import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;
import { createPricingSystem } from './shared/pricingHelperWrapper.js';

const rss = () => { if (global.gc) global.gc(); return process.memoryUsage().rss; };
const mb = b => (b / 1024 / 1024).toFixed(0);

// ~16 liquid mainnet tokens → query all directed pairs to force lazy pool loads
const T = {
  WETH:'0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', USDC:'0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  USDT:'0xdac17f958d2ee523a2206206994597c13d831ec7', DAI:'0x6b175474e89094c44da98b954eedeac495271d0f',
  WBTC:'0x2260fac5e5542a773aa44fbcfedf7c193bc2c599', stETH:'0xae7ab96520de3a18e5e111b5eaab095312d7fe84',
  wstETH:'0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0', FRAX:'0x853d955acef822db058eb8505911ed77f175b99e',
  LINK:'0x514910771af9ca656af840dff83e8264ecf986ca', UNI:'0x1f9840a85d5af5bf1d1762f925bdaddc4201f984',
  AAVE:'0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9', PEPE:'0x6982508145454ce325ddbe47a25d4ec3d2311933',
  USDe:'0x4c9edd5852cd905f086c759e8383e09bff1e68b3', sUSDe:'0x9d39a5de30e57443bff2a8307a4256c8797a3497',
  USDtb:'0xc139190f447e929f090edeb554d95abb8b18ac1c', crvUSD:'0xf939e0a03fb07f59a73314e73794be0e57ac1b4e',
};
const dec = { [T.USDC]:6,[T.USDT]:6,[T.WBTC]:8 };
const decOf = a => dec[a] ?? 18;
const toks = Object.values(T);

const r0 = rss();
console.log(`baseline RSS: ${mb(r0)} MB`);

const pricing = await createPricingSystem({ mainnet: process.env.RPC_URL_MAINNET, base: process.env.RPC_URL_BASE });
const r1 = rss();
console.log(`after createPricingSystem: ${mb(r1)} MB  (+${mb(r1 - r0)})`);

const tInit = Date.now();
const status = await pricing.initAll({ chain: 'mainnet' });
const r2 = rss();
const okCount = Object.values(status).filter(s => s.state === 'ok').length;
console.log(`after initAll (EAGER): ${mb(r2)} MB  (+${mb(r2 - r1)})  ${okCount} adapters ok  ${((Date.now()-tInit)/1000).toFixed(1)}s`);

// Force-load lazy pools: price every directed pair at latest. Each pair pulls that
// pair's pools across all protocols (UniV3 fee tiers, UniV2 forks, etc.) and warms state.
const bn = await pricing.systems.mainnet.helper.provider.getBlockNumber();
let pairs = 0, priced = 0;
const tLoad = Date.now();
for (const a of toks) for (const b of toks) {
  if (a === b) continue;
  pairs++;
  try {
    const q = await pricing.quoteAllAdapters({
      chain:'mainnet',
      srcToken:{address:a,decimals:decOf(a)}, destToken:{address:b,decimals:decOf(b)},
      amounts:[0n, 10n**BigInt(decOf(a))], blockNumber: bn,
    });
    priced += q.length;
  } catch {}
}
const r3 = rss();
console.log(`after loading ${pairs} pairs (${priced} pool-quotes returned): ${mb(r3)} MB  (+${mb(r3 - r2)})  ${((Date.now()-tLoad)/1000).toFixed(1)}s`);
console.log(`  marginal RAM per priced-pool-quote: ${((r3 - r2)/Math.max(1,priced)/1024).toFixed(1)} KB`);
console.log(`  (priced-pool-quotes counts unique pools touched across all protocols for these ${pairs} pairs)`);

// rough extrapolation to a Tycho-like resident set
const perPoolKB = (r3 - r2)/Math.max(1,priced)/1024;
for (const n of [4219, 10000, 20000]) {
  console.log(`  extrapolated for ${n} hot pools: ~${mb(r2 - r0 + n*perPoolKB*1024)} MB resident (eager base + ${n} lazy)`);
}
process.exit(0);
