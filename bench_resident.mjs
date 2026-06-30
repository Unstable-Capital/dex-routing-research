// Benchmark harness for the resident pipeline. Stage isolation via caching:
//   tsx bench_resident.mjs discover   → run+time discover for all 10, cache pools
//   tsx bench_resident.mjs tvl        → load cached pools, run+time TVL, cache survivors
//   tsx bench_resident.mjs warm       → load cached survivors, run+time warm (dex-lib)
//   tsx bench_resident.mjs all        → discover→tvl→warm end to end
// Prints per-adapter + TOTAL stage time and a correctness signature (pool/comp/surv
// counts). Writes /tmp/bench/<stage>.json for cross-iteration comparison.
import 'dotenv/config';
process.on('unhandledRejection', () => {});
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import fs from 'fs';
import { ADAPTERS as ALL_ADAPTERS, buildContext, discover, discoverV3Group, computeTvl, warmSurvivors, saveDecCache } from './shared/residentPipeline.mjs';

const DIR = '/tmp/bench'; fs.mkdirSync(DIR, { recursive: true });
const stage = process.argv[2] || 'all';
const only = process.argv[3]; // optional adapter key → benchmark just that one (focused/fast)
const ADAPTERS = only ? ALL_ADAPTERS.filter(a => a.key === only) : ALL_ADAPTERS;
const rss = () => { if (global.gc) global.gc(); return process.memoryUsage().rss; };
const t = () => Date.now();

const ctx = await buildContext();
const sig = {}; const times = {};

async function doDiscover() {
  let total = 0;
  const save = (k, pools, s) => { fs.writeFileSync(`${DIR}/pools_${k}.json`, JSON.stringify(pools)); sig[k] = { ...(sig[k]||{}), pools: pools.length }; times[k] = { ...(times[k]||{}), discover: +s.toFixed(1) }; console.log(`  discover ${k.padEnd(14)} ${pools.length.toLocaleString().padStart(9)} pools  ${s.toFixed(1)}s`); };
  const v2 = ADAPTERS.filter(a => a.type === 'v2'), v3 = ADAPTERS.filter(a => a.type === 'v3');
  for (const a of v2) { const t0 = t(); const pools = await discover(a); const s = (t() - t0) / 1000; total += s; save(a.key, pools, s); }
  if (v3.length) { // opt#7: all V3 factories in one multi-address getLogs scan
    const t0 = t(); const res = await discoverV3Group(v3); const s = (t() - t0) / 1000; total += s;
    for (const a of v3) save(a.key, res.get(a.key), s / v3.length); // shared scan; split time for display
  }
  console.log(`TOTAL discover: ${total.toFixed(1)}s`);
  return total;
}
const SAMPLE = process.env.BENCH_SAMPLE ? Number(process.env.BENCH_SAMPLE) : 0; // limit pools/adapter for fast sweeps
async function doTvl() {
  let total = 0;
  for (const a of ADAPTERS) {
    let pools = JSON.parse(fs.readFileSync(`${DIR}/pools_${a.key}.json`));
    if (SAMPLE) pools = pools.slice(0, SAMPLE);
    const t0 = t(); const r = await computeTvl(pools, a.type, ctx, a.key); const s = (t() - t0) / 1000; total += s;
    fs.writeFileSync(`${DIR}/surv_${a.key}.json`, JSON.stringify(r.survivors));
    sig[a.key] = { ...(sig[a.key]||{}), comp: r.computable, surv: r.survivors.length };
    times[a.key] = { ...(times[a.key]||{}), tvl: +s.toFixed(1) };
    console.log(`  tvl ${a.key.padEnd(14)} comp ${r.computable.toLocaleString().padStart(9)} surv ${r.survivors.length.toString().padStart(5)}  ${s.toFixed(1)}s`);
  }
  console.log(`TOTAL tvl: ${total.toFixed(1)}s`);
  saveDecCache(ctx); // persist immutable decimals for warm starts
  return total;
}
async function doWarm() {
  const { createPricingSystem } = await import('./shared/pricingHelperWrapper.js');
  const pricing = await createPricingSystem({ mainnet: process.env.RPC_URL_MAINNET });
  // init ONLY the adapters we warm — skips flaky network RFQ adapters (Bebop/Hashflow/
  // Native/Swaap) whose pollers hang initAll, and is much faster.
  await pricing.initAll({ chain: 'mainnet', dexKeys: ADAPTERS.map(a => a.key) });
  const r0 = rss(); let total = 0, totWarm = 0;
  for (const a of ADAPTERS) {
    const survivors = JSON.parse(fs.readFileSync(`${DIR}/surv_${a.key}.json`));
    const t0 = t(); const r = await warmSurvivors(survivors, a.key, pricing, ctx); const s = (t() - t0) / 1000; total += s; totWarm += r.ok;
    sig[a.key] = { ...(sig[a.key]||{}), warm: r.ok }; times[a.key] = { ...(times[a.key]||{}), warm: +s.toFixed(1) };
    console.log(`  warm ${a.key.padEnd(14)} ok ${r.ok.toString().padStart(5)} fail ${r.fail.toString().padStart(5)}  ${s.toFixed(1)}s`);
  }
  const ramMB = (rss() - r0) / 1024 / 1024;
  console.log(`TOTAL warm: ${total.toFixed(1)}s, ${totWarm} pools warm, ${ramMB.toFixed(1)} MB`);
  return total;
}

let secs = 0;
if (stage === 'discover' || stage === 'all') secs += await doDiscover();
if (stage === 'tvl' || stage === 'all') secs += await doTvl();
if (stage === 'warm' || stage === 'all') secs += await doWarm();

const out = { stage, secs: +secs.toFixed(1), sig, times, ts: 'n/a' };
fs.writeFileSync(`${DIR}/${stage}.json`, JSON.stringify(out, null, 1));
console.log(`\n=== STAGE '${stage}' TOTAL: ${secs.toFixed(1)}s ===  (signature+times → ${DIR}/${stage}.json)`);
process.exit(0);
