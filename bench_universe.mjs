// UNIFIED per-block full-state materialization benchmark (INTEGRATION_PLAN.md).
//
// Goal: over a fixed block range [A, B], materialize the FULL quote-state of every survived
// pool at EVERY block, with NO per-block RPC (CPU/memory-bound), re-discovering + TVL-filtering
// every REFILTER blocks. Records per-adapter pool counts at each stage for run-validity.
//
// Structure: process [A,B] in REFILTER-sized segments. Per segment:
//   1. advanceSeries(segEnd): ONE chunked getLogs for the segment, then replay block-by-block
//      (each block's processLog is pure CPU — the per-block state materialization).
//   2. at the boundary: re-discover + re-TVL-filter -> warm newly-qualified survivors into dex-lib
//      (adds subscribers for the next segment).
//
// Cold start (warm the universe at A) is measured separately — it's a one-time, cacheable cost.
//
// Env levers: A, RANGE, REFILTER, SAMPLE (pairs, 0=full), BM_ADDRCHUNK, BM_LOGCHUNK, BM_CONC.
import 'dotenv/config';
process.on('unhandledRejection', () => {});
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
if (process.env.TVL_RESIDENT === undefined) process.env.TVL_RESIDENT = '1'; // opt#1: resident reserve/balance state across re-filters
import fs from 'fs';
import { ADAPTERS as ALL_ADAPTERS, setBlock, discover, discoverV3Group, computeTvl } from './shared/residentPipeline.mjs';
// idea#5: restrict this process to a subset of adapters so N workers can partition the universe
const _KEYS = process.env.ADAPTER_KEYS ? process.env.ADAPTER_KEYS.split(',') : null;
const ADAPTERS = _KEYS ? ALL_ADAPTERS.filter(a => _KEYS.includes(a.key)) : ALL_ADAPTERS;
import { buildResidentUniverse, shardOf } from './shared/residentUniverse.mjs';
import { buildAnchors } from './shared/ethPricing.js';

const envi = (k, d) => process.env[k] ? Number(process.env[k]) : d;
const A = envi('A', 25428624), RANGE = envi('RANGE', 1000), REFILTER = envi('REFILTER', 100);
const SAMPLE = envi('SAMPLE', 0), SHARD = envi('SHARD', 0), NSHARD = envi('NSHARD', 1);
// clamp B to the current chain head — a range extending past head makes reth error ("block range
// extends beyond current head"), which was crashing the last segment of Loop-2 (10000-blk) runs.
const _headHex = await (await fetch(process.env.RPC_URL_MAINNET, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) })).json();
const HEAD = Number(BigInt(_headHex.result));
const B = Math.min(A + RANGE, HEAD);
if (B < A + RANGE) console.error(`[note] clamped B to head ${HEAD} (wanted ${A + RANGE}); range=${B - A} blocks`);
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const pk = (a, b) => [a.toLowerCase(), b.toLowerCase()].sort().join('-');
const mb = () => Math.round(process.memoryUsage().rss / 1048576);
const RESULT = process.env.RF || `/tmp/universe_${A}_${RANGE}_${REFILTER}.txt`;
fs.writeFileSync(RESULT, ''); const W = s => { fs.appendFileSync(RESULT, s + '\n'); };

// ---- COLD START at A ----
const t0 = Date.now();
const U = await buildResidentUniverse({ block: A, samplePairs: SAMPLE, dexKeys: ADAPTERS.map(a => a.key), shard: SHARD, nShard: NSHARD, warmConc: envi('WARM_CONC', 12), bmOpts: { addrChunk: envi('BM_ADDRCHUNK', 800), logChunk: envi('BM_LOGCHUNK', 5000), conc: envi('BM_CONC', 16) } });
const coldMs = Date.now() - t0;
const dec = t => U.ctx.decCache.get(t.toLowerCase()) ?? 18;
const graph = new Map(U.pairs.map(p => [pk(p.token0, p.token1), p]));
// per-adapter discover/survivor counts from the caches the filter wrote
const perAdapter = {};
for (const a of ADAPTERS) { try { perAdapter[a.key] = { survivors: JSON.parse(fs.readFileSync(`/tmp/bench/surv_${a.key}.json`)).length }; } catch { perAdapter[a.key] = { survivors: 0 }; } }
W(`COLD @A=${A}: warm ${U.warmed}/${U.pairs.length} pairs, ${U.bm.subs.length} subscribers, ${(coldMs/1000).toFixed(1)}s, ${mb()}MB`);
W(`  survivors/adapter: ${Object.entries(perAdapter).map(([k, v]) => `${k}=${v.survivors}`).join(' ')}`);

// re-filter: re-discover + re-TVL at block Bf, warm newly-qualified pairs; returns stats
async function refilter(Bf) {
  const t = Date.now();
  setBlock(Bf);
  U.ctx.anchors = await buildAnchors({ provider: U.ctx.provider, block: Bf }); U.ctx.ethUsd = U.ctx.anchors.ethUsd;
  const ta = Date.now() - t;  // buildAnchors
  const newPairs = []; let surv = 0;
  const handle = s => { for (const p of s) { const k = pk(p.token0, p.token1); if (NSHARD > 1 && shardOf(k, NSHARD) !== SHARD) continue; if (!graph.has(k)) { graph.set(k, p); newPairs.push(p); } } };
  let tv2 = Date.now();
  for (const a of ADAPTERS.filter(a => a.type === 'v2')) { const r = await computeTvl(await discover(a), 'v2', U.ctx, a.key); surv += r.survivors.length; handle(r.survivors); }
  tv2 = Date.now() - tv2;
  let tv3 = Date.now();
  const grp = await discoverV3Group(ADAPTERS.filter(a => a.type === 'v3')); for (const a of ADAPTERS.filter(a => a.type === 'v3')) { const r = await computeTvl(grp.get(a.key), 'v3', U.ctx, a.key); surv += r.survivors.length; handle(r.survivors); }
  tv3 = Date.now() - tv3;
  if (process.env.RF_PROF) W(`      [rf-prof] anchors ${ta}ms | v2 ${tv2}ms | v3 ${tv3}ms`);
  const filterMs = Date.now() - t;
  // warm newly-qualified pairs (cap so a small-SAMPLE run doesn't warm the whole universe)
  const cap = envi('WARM_NEW_CAP', 1e9);
  const tw = Date.now(); let warmed = 0;
  for (const p of newPairs.slice(0, cap)) { try { const q = await U.quote(U.tok(p.token0), U.tok(p.token1), [0n, 10n ** BigInt(dec(p.token0))], Bf); if (q.length) warmed++; } catch {} }
  return { surv, newPairs: newPairs.length, warmed, filterMs, warmMs: Date.now() - tw };
}

// ---- per-block materialization over [A,B] in REFILTER segments ----
const tLoop = Date.now();
let blocksMat = 0, logsTot = 0, quoteSum = 0, quoteN = 0;
const updated = new Set();
for (let S = A; S < B; S += REFILTER) {
  const segEnd = Math.min(S + REFILTER, B);
  const tSeg = Date.now();
  const r = await U.bm.advanceSeries(segEnd, (b, info) => {
    blocksMat++;
    for (const l of (info.blockLogs || [])) updated.add(l.address.toLowerCase());
  });
  logsTot += r.logs;
  const matMs = Date.now() - tSeg;
  // re-filter at boundary (RPC allowed here, every REFILTER blocks)
  const rf = await refilter(segEnd);
  // validity quote sample: direct WETH->USDC at segEnd (in-memory)
  let tq = Date.now(); const q = await U.quote(U.tok(WETH), U.tok(USDC), [0n, 10n ** 18n], segEnd); quoteSum += Date.now() - tq; quoteN++;
  const best = q.length ? Math.max(...q.map(p => Number(p.prices[1] || 0))) / 1e6 : 0;
  W(`  seg [${S + 1}..${segEnd}]: materialize ${matMs}ms (fetch ${r.fetchMs}ms, ${r.logs} logs, ${r.blocks} blk) | re-filter ${rf.filterMs}ms +${rf.newPairs} pairs | subs ${U.bm.subs.length} | ${best.toFixed(2)} USDC/WETH`);
}
const loopMs = Date.now() - tLoop;
W(`\nLOOP [${A}..${B}] (${RANGE} blk, re-filter/${REFILTER}): ${(loopMs/1000).toFixed(1)}s`);
W(`  blocks materialized: ${blocksMat} | steady-state logs applied: ${logsTot} | distinct pools updated: ${updated.size}`);
W(`  per-block avg: ${(loopMs/Math.max(1,blocksMat)).toFixed(1)} ms/block | quote avg ${(quoteSum/Math.max(1,quoteN)).toFixed(1)}ms | RSS ${mb()}MB`);
W(`  COLD ${(coldMs/1000).toFixed(1)}s + LOOP ${(loopMs/1000).toFixed(1)}s = TOTAL ${((coldMs+loopMs)/1000).toFixed(1)}s`);
console.log(fs.readFileSync(RESULT, 'utf8'));
process.exit(0);
