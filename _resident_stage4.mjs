// Stage 4: warm the TVL survivors via dex-lib (queriable state) + measure RAM.
// Reads survivors_<key>.json, warms each via quoteSpecificPool(dexKeys=[adapter]).
// Needs dex-lib → guard background RFQ poller rejections so the process survives.
import 'dotenv/config';
process.on('unhandledRejection', () => {});
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import fs from 'fs';
import { createPricingSystem } from './shared/pricingHelperWrapper.js';

const BLOCK = 25428624;
const KEYS = process.argv.slice(2).length ? process.argv.slice(2) : ['Verse', 'DefiSwap', 'ShibaSwap', 'SushiSwap', 'UniswapV2'];
const OUT = '/tmp/resident_stage4.jsonl';
const rss = () => { if (global.gc) global.gc(); return process.memoryUsage().rss; };
const dec = {}; // decimals cache (rough — default 18; warm tolerates it)
const decOf = t => dec[t.toLowerCase()] ?? 18;

const pricing = await createPricingSystem({ mainnet: process.env.RPC_URL_MAINNET });
await pricing.initAll({ chain: 'mainnet' });
console.log('dex-lib ready\n');

for (const key of KEYS) {
  const f = `/tmp/survivors_${key}_${BLOCK}.json`;
  if (!fs.existsSync(f)) { console.log(`[${key}] no survivors file yet — skip`); continue; }
  const survivors = JSON.parse(fs.readFileSync(f));
  const r0 = rss(); const t0 = Date.now(); let ok = 0, fail = 0;
  for (const p of survivors) {
    try {
      const q = await pricing.quoteSpecificPool({ chain: 'mainnet',
        srcToken: { address: p.token0, decimals: decOf(p.token0) }, destToken: { address: p.token1, decimals: decOf(p.token1) },
        amounts: [0n, 10n ** BigInt(decOf(p.token0))], blockNumber: BLOCK, poolAddress: p.address, dexKeys: [key] });
      if (q.some(x => Array.isArray(x.prices) && x.prices.length === 2 && BigInt(x.prices[1] || 0) > 0n)) ok++; else fail++;
    } catch { fail++; }
  }
  const secs = (Date.now() - t0) / 1000, ramMB = (rss() - r0) / 1024 / 1024;
  const rec = { adapter: key, warm: { survivors: survivors.length, queriable: ok, failed: fail,
    secs: +secs.toFixed(1), secPerPool: +(secs / Math.max(1, survivors.length)).toFixed(2),
    ramMB: +ramMB.toFixed(1), kbPerPool: +(ramMB * 1024 / Math.max(1, ok)).toFixed(1) } };
  fs.appendFileSync(OUT, JSON.stringify(rec) + '\n');
  console.log(`[${key}] ` + JSON.stringify(rec.warm));
}
console.log('\nSTAGE 4 DONE → ' + OUT);
process.exit(0);
