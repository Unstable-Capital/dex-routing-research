// Membership-maintaining historical series at full survivor scale.
//   warm@B0 (full survivor set) -> stream state per INTERVAL -> BF-PFW quote,
//   and re-discover+re-filter every REFILTER blocks (configurable) to add new survivors.
// Measures each cost component for true sizing.
import 'dotenv/config';
process.on('unhandledRejection', () => {});
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import { buildResidentUniverse } from './shared/residentUniverse.mjs';
import { ADAPTERS, setBlock, discover, discoverV3Group, computeTvl } from './shared/residentPipeline.mjs';
import { buildAnchors } from './shared/ethPricing.js';
import fs from 'fs';
// route our results to a file (dex-lib floods stdout with log4js output → send that to /dev/null)
const R = '/tmp/sv2_results.txt'; fs.writeFileSync(R, '');
console.log = (...a) => fs.appendFileSync(R, a.join(' ') + '\n');

const B0 = 25428624;
const SAMPLE = Number(process.argv[2] || 0);      // 0 = FULL survivor set
const INTERVAL = Number(process.argv[3] || 10);
const K = Number(process.argv[4] || 5);
const REFILTER = Number(process.argv[5] || 1000);
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const pk = (a, b) => [a.toLowerCase(), b.toLowerCase()].sort().join('-');
const mb = () => Math.round(process.memoryUsage().rss / 1048576);

console.log(`warming @B0=${B0} (sample=${SAMPLE || 'FULL'})...`);
const U = await buildResidentUniverse({ block: B0, samplePairs: SAMPLE });
const dec = t => U.ctx.decCache.get(t.toLowerCase()) ?? 18;
const graph = new Map(U.pairs.map(p => [pk(p.token0, p.token1), p]));
console.log(`  warmed ${U.warmed} pairs, ${U.bm.subs.length} pool subscribers, ${(U.warmMs/1000).toFixed(1)}s, RSS ${mb()} MB`);
const directRate = async B => { const q = await U.quote(U.tok(WETH), U.tok(USDC), [0n, 10n ** 18n], B); return q.length ? Math.max(...q.map(p => Number(p.prices[1] || 0))) / 1e6 : 0; };

// ---- per-interval: state refresh + quote ----
console.log(`\nstate-refresh + quote, ${INTERVAL}-block steps:`);
let tRef = 0, tQ = 0, logs = 0;
for (let i = 1; i <= K; i++) {
  const B = B0 + i * INTERVAL;
  let t = Date.now(); const adv = await U.advanceTo(B); const rm = Date.now() - t; tRef += rm; logs += adv.logs;
  t = Date.now(); const rate = await directRate(B); const qm = Date.now() - t; tQ += qm;
  console.log(`  ${B} | refresh ${(rm/1000).toFixed(2)}s (${adv.logs} logs) | quote ${(qm/1000).toFixed(3)}s | ${rate.toFixed(2)} USDC/WETH`);
}
console.log(`  avg: refresh ${(tRef/K/1000).toFixed(2)}s/interval, quote ${(tQ/K/1000).toFixed(3)}s/interval`);

// ---- one periodic re-filter over REFILTER blocks ----
console.log(`\nre-filter (re-discover + re-TVL) over ${REFILTER} blocks:`);
const Bf = B0 + REFILTER;
let t = Date.now();
setBlock(Bf);
U.ctx.anchors = await buildAnchors({ provider: U.ctx.provider, block: Bf }); U.ctx.ethUsd = U.ctx.anchors.ethUsd;
const newPairs = [];
const handle = survs => { for (const p of survs) { const k = pk(p.token0, p.token1); if (!graph.has(k)) { graph.set(k, p); newPairs.push(p); } } };
const v2 = ADAPTERS.filter(a => a.type === 'v2'), v3 = ADAPTERS.filter(a => a.type === 'v3');
let surviv = 0;
for (const a of v2) { const pools = await discover(a); const r = await computeTvl(pools, 'v2', U.ctx, a.key); surviv += r.survivors.length; handle(r.survivors); }
const grp = await discoverV3Group(v3); for (const a of v3) { const r = await computeTvl(grp.get(a.key), 'v3', U.ctx, a.key); surviv += r.survivors.length; handle(r.survivors); }
const tFiltMs = Date.now() - t;
console.log(`  re-filter FILTER step ${(tFiltMs/1000).toFixed(1)}s → ${surviv} survivors, ${newPairs.length} NEW pairs vs graph`);
// warm the newly-qualified pairs (cap the count so a small-sample test can't warm the whole set)
const CAP = 300, toWarm = newPairs.slice(0, CAP);
t = Date.now(); let warmed = 0;
for (const p of toWarm) { try { const q = await U.quote(U.tok(p.token0), U.tok(p.token1), [0n, 10n ** BigInt(dec(p.token0))], Bf); if (q.length) warmed++; } catch {} }
const tWarmNew = Date.now() - t;
console.log(`  warm-new: ${warmed}/${toWarm.length} pairs in ${(tWarmNew/1000).toFixed(1)}s (${(tWarmNew/Math.max(1,toWarm.length)).toFixed(0)} ms/pair), RSS ${mb()} MB`);

// ---- sizing ----
const perInt = tRef/K + tQ/K;
console.log(`\n=== sizing (full=${SAMPLE || 'FULL'}, ${U.bm.subs.length} subs) ===`);
console.log(`  cold warm (once): ${(U.warmMs/1000).toFixed(0)}s`);
console.log(`  per ${INTERVAL}-blk interval: ${(perInt).toFixed(2)}s (refresh ${(tRef/K/1000).toFixed(2)} + quote ${(tQ/K/1000).toFixed(3)})`);
console.log(`  per ${REFILTER}-blk re-filter: ${((tFiltMs+tWarmNew)/1000).toFixed(1)}s`);
const dayBlk = 7200, ints = dayBlk/INTERVAL, filts = dayBlk/REFILTER;
console.log(`  => 1 day (${dayBlk} blk): ${((ints*perInt + filts*(tFiltMs+tWarmNew)/1000)/60).toFixed(1)} min  (${ints} intervals + ${filts} re-filters)`);
process.exit(0);
