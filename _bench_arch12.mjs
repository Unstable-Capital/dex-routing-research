// Head-to-head: arch-1 (our infra) vs arch-2 (dex-lib) — cost to bring the resident
// survivor set's state current over a block delta. Same pool set, same deltas.
//   arch-1 apply: V2 reserves from Sync payload (in-mem); V3 re-read balanceOf for active pools.
//   arch-2 apply: dex-lib update()->processLog (all in-mem).
// Both fetch the pools' logs over the delta (address-filtered), so the fetch is comparable.
import 'dotenv/config';
process.on('unhandledRejection', () => {});
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import fs from 'fs';
import { ADAPTERS, buildContext } from './shared/residentPipeline.mjs';
import { buildResidentUniverse } from './shared/residentUniverse.mjs';

const RPC = process.env.RPC_URL_MAINNET;
const B0 = 25428624;
const DELTAS = [1, 10, 100, 300];
const PAIRS = Number(process.argv[2] || 200);
const SYNC = '0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1';
const V3EV = ['0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67', '0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde', '0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c', '0x70935338e69775456a85ddef226c395fb668b63fa0115f5f20610b388e6ca9c0', '0xbdbdb71d7860376ba52b25a5028beea23581364a40522f6bcfb86bb1f2dca633', '0x596b573906218d3411850b26a6b437d6c4522fdb43d2d2386263f86d50b8b151'];
const BAL = '0x70a08231', addrArg = a => a.slice(2).toLowerCase().padStart(64, '0');
const hx = n => '0x' + BigInt(n).toString(16), num = v => Number(BigInt(v));
let id = 1;
const post = async b => (await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json());
const rpc = async (m, p) => { const j = await post({ jsonrpc: '2.0', id: id++, method: m, params: p }); if (j.error) throw new Error(j.error.message); return j.result; };
const chunk = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
async function pMap(items, fn, c) { let i = 0; const out = []; await Promise.all(Array.from({ length: c }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } })); return out; }
async function getLogs(topics, addrs, from, to) {
  const parts = [];
  const aChunks = addrs ? chunk(addrs, 800) : [null];
  const ranges = []; for (let f = from; f <= to; f += 5000) ranges.push([f, Math.min(f + 4999, to)]);
  const tasks = []; for (const a of aChunks) for (const [f, t] of ranges) tasks.push([a, f, t]);
  await pMap(tasks, async ([a, f, t]) => { const p = await rpc('eth_getLogs', [{ ...(a ? { address: a } : {}), topics: [topics], fromBlock: hx(f), toBlock: hx(t) }]); for (const l of p) parts.push(l); }, 16);
  return parts;
}

// ---- survivor set + classification ----
const ctx = await buildContext();
const v2set = new Set(), v3info = new Map();
for (const a of ADAPTERS) { let s; try { s = JSON.parse(fs.readFileSync(`/tmp/bench/surv_${a.key}.json`)); } catch { continue; } for (const p of s) { if (a.type === 'v2') v2set.add(p.address.toLowerCase()); else v3info.set(p.address.toLowerCase(), p); } }

// ---- ARCH 1: our-style delta update over (B0, B0+N] for the survivor set ----
async function arch1(N, addrs) {
  const t = Date.now();
  const v2addrs = addrs.filter(a => v2set.has(a));
  const v3addrs = addrs.filter(a => v3info.has(a));
  // V2: Sync events carry reserves → apply in-memory (no re-read)
  const syncLogs = await getLogs([SYNC], v2addrs.length ? v2addrs : null, B0 + 1, B0 + N);
  let v2ch = 0; for (const l of syncLogs) if (v2set.has(l.address.toLowerCase())) v2ch++;
  // V3: pool events → active pools → re-read balanceOf (both tokens) at B0+N
  const v3Logs = await getLogs([...V3EV], v3addrs.length ? v3addrs : null, B0 + 1, B0 + N);
  const active = new Set(); for (const l of v3Logs) { const a = l.address.toLowerCase(); if (v3info.has(a)) active.add(a); }
  const activeArr = [...active].map(a => v3info.get(a));
  let reads = 0;
  await pMap(chunk(activeArr, 400), async b => { const calls = []; for (const p of b) { calls.push({ jsonrpc: '2.0', id: id++, method: 'eth_call', params: [{ to: p.token0, data: BAL + addrArg(p.address) }, hx(B0 + N)] }); calls.push({ jsonrpc: '2.0', id: id++, method: 'eth_call', params: [{ to: p.token1, data: BAL + addrArg(p.address) }, hx(B0 + N)] }); } await post(calls); reads += calls.length; }, 16);
  return { ms: Date.now() - t, v2ch, v3active: active.size, balReads: reads, logs: syncLogs.length + v3Logs.length };
}

console.log(`head-to-head @B0=${B0}, ${PAIRS} survivor pairs, deltas ${DELTAS.join('/')}\n`);
console.log('delta | arch1 (ours)                              | arch2 (dex-lib)');
console.log('------|-------------------------------------------|---------------------------');
for (const N of DELTAS) {
  // fresh arch-2 universe warmed at B0 (independent B0->B0+N)
  const U = await buildResidentUniverse({ block: B0, samplePairs: PAIRS });
  const addrs = [...U.bm.byAddr.keys()];
  const a1 = await arch1(N, addrs);
  const a2 = await U.advanceTo(B0 + N);
  console.log(`${String(N).padStart(5)} | ${(a1.ms/1000).toFixed(2)}s  (v3 re-read ${a1.balReads} bal, ${a1.v3active} active, ${a1.logs} logs) | ${(a2.ms/1000).toFixed(2)}s  (${a2.logs} logs, ${U.bm.stats.updateCalls} updates)`);
}
process.exit(0);
