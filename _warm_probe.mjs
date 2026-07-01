import 'dotenv/config';
process.on('unhandledRejection', () => {});
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import fs from 'fs';
import { buildResidentUniverse } from './shared/residentUniverse.mjs';
import { ADAPTERS, setBlock, discover, discoverV3Group, computeTvl } from './shared/residentPipeline.mjs';
import { buildAnchors } from './shared/ethPricing.js';
const R = process.env.RF || '/tmp/warm.txt'; fs.writeFileSync(R, ''); const W = s => fs.appendFileSync(R, s + '\n');
const mb = () => Math.round(process.memoryUsage().rss / 1048576);
const B0 = 25428624, WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const pk = (a, b) => [a.toLowerCase(), b.toLowerCase()].sort().join('-');

const SAMPLE = Number(process.argv[2] || 0);
const U = await buildResidentUniverse({ block: B0, samplePairs: SAMPLE });
const dec = t => U.ctx.decCache.get(t.toLowerCase()) ?? 18;
const graph = new Map(U.pairs.map(p => [pk(p.token0, p.token1), p]));
W(`WARM ${U.warmed} pairs, ${U.bm.subs.length} subs, ${(U.warmMs / 1000).toFixed(1)}s, ${mb()}MB`);
const directRate = async B => { const q = await U.quote(U.tok(WETH), U.tok(USDC), [0n, 10n ** 18n], B); return q.length ? Math.max(...q.map(p => Number(p.prices[1] || 0))) / 1e6 : 0; };

// per-interval state refresh + quote — INTERVAL and count configurable
const INT = Number(process.argv[3] || 10), NINT = Number(process.argv[4] || 3);
try {
let tRefTot = 0, tQTot = 0, logTot = 0;
for (let i = 1; i <= NINT; i++) {
  const B = B0 + i * INT;
  let t = Date.now(); const adv = await U.advanceTo(B); const rm = Date.now() - t; tRefTot += rm; logTot += adv.logs;
  t = Date.now(); const rate = await directRate(B); const qm = Date.now() - t; tQTot += qm;
  if (i <= 3 || i === NINT) W(`  +${INT} @${B}: refresh ${(rm / 1000).toFixed(3)}s (${adv.logs} logs) quote ${(qm / 1000).toFixed(3)}s ${rate.toFixed(2)}`);
}
W(`INT=${INT} x${NINT} (${INT*NINT} blk): refresh TOTAL ${(tRefTot/1000).toFixed(2)}s + quote ${(tQTot/1000).toFixed(2)}s, ${logTot} logs => ${((tRefTot+tQTot)/(INT*NINT)).toFixed(1)} ms/block`);
} catch (e) { W(`INTERVAL ERROR: ${(e.message||e).toString().slice(0,200)}`); }

// one periodic re-filter over 1000 blocks
const Bf = B0 + 1000;
let t = Date.now();
setBlock(Bf); U.ctx.anchors = await buildAnchors({ provider: U.ctx.provider, block: Bf }); U.ctx.ethUsd = U.ctx.anchors.ethUsd;
const newPairs = []; let surviv = 0;
const handle = s => { for (const p of s) { const k = pk(p.token0, p.token1); if (!graph.has(k)) { graph.set(k, p); newPairs.push(p); } } };
for (const a of ADAPTERS.filter(a => a.type === 'v2')) { const r = await computeTvl(await discover(a), 'v2', U.ctx, a.key); surviv += r.survivors.length; handle(r.survivors); }
const grp = await discoverV3Group(ADAPTERS.filter(a => a.type === 'v3')); for (const a of ADAPTERS.filter(a => a.type === 'v3')) { const r = await computeTvl(grp.get(a.key), 'v3', U.ctx, a.key); surviv += r.survivors.length; handle(r.survivors); }
W(`re-filter FILTER over 1000 blk: ${((Date.now() - t) / 1000).toFixed(1)}s → ${surviv} survivors, ${newPairs.length} NEW pairs`);
const toWarm = newPairs.slice(0, 300); t = Date.now(); let w = 0;
for (const p of toWarm) { try { const q = await U.quote(U.tok(p.token0), U.tok(p.token1), [0n, 10n ** BigInt(dec(p.token0))], Bf); if (q.length) w++; } catch {} }
W(`warm-new ${w}/${toWarm.length} in ${((Date.now() - t) / 1000).toFixed(1)}s (${(( Date.now() - t) / Math.max(1, toWarm.length)).toFixed(0)} ms/pair), ${mb()}MB`);
process.exit(0);
