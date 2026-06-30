// Stable micro-benchmark for the read-bound TVL inner loop: read reserves for a
// FIXED set of UniV2 pairs via different methods/concurrency, R times, report MIN
// (min cancels reth's per-block chain-following spikes). Isolates the optimization.
import 'dotenv/config';
import fs from 'fs';
const RPC = process.env.RPC_URL_MAINNET, BLK = '0x' + (25428624).toString(16);
const N = Number(process.env.N || 40000), R = Number(process.env.R || 6);
const pools = JSON.parse(fs.readFileSync('/tmp/bench/pools_UniswapV2.json')).slice(0, N);
const addrs = pools.map(p => p.address);

async function batch(method, mk) {
  const body = addrs.map((a, i) => ({ jsonrpc:'2.0', id:i, method, params: mk(a) }));
  const j = await (await fetch(RPC, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(body.slice(0,0)) })).json(); // placeholder
}
async function batchRPC(reqs) {
  const j = await (await fetch(RPC, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(reqs) })).json();
  const out = new Array(reqs.length); for (const it of j) out[it.id] = it.error ? null : it.result; return out;
}
async function pMap(items, fn, conc) { let i = 0; await Promise.all(Array.from({ length: conc }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } })); }
const chunk = (arr, n) => { const o = []; for (let i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; };

// method runners (return count of non-null results, for a sanity check)
async function runReserves(batchSize, conc) {
  let ok = 0; const batches = chunk(addrs, batchSize); let gid = 0;
  await pMap(batches, async b => { const reqs = b.map(a => ({ jsonrpc:'2.0', id: gid++, method:'eth_call', params:[{ to:a, data:'0x0902f1ac' }, BLK] }));
    const r = await batchRPC(reqs.map((x,i)=>({...x,id:i}))); ok += r.filter(Boolean).length; }, conc);
  return ok;
}
async function runStorage(batchSize, conc) {
  let ok = 0; const batches = chunk(addrs, batchSize);
  await pMap(batches, async b => { const reqs = b.map((a,i) => ({ jsonrpc:'2.0', id:i, method:'eth_getStorageAt', params:[a, '0x8', BLK] }));
    const r = await batchRPC(reqs); ok += r.filter(Boolean).length; }, conc);
  return ok;
}

const configs = [
  ['getReserves  b800 c32', () => runReserves(800, 32)],
  ['getStorageAt b800 c32', () => runStorage(800, 32)],
  ['getStorageAt b800 c64', () => runStorage(800, 64)],
  ['getStorageAt b800 c128', () => runStorage(800, 128)],
  ['getReserves  b800 c128', () => runReserves(800, 128)],
  ['getStorageAt b1500 c64', () => runStorage(1500, 64)],
];
console.log(`micro-bench: ${N} UniV2 pairs, ${R} runs each, MIN reported\n`);
for (const [label, fn] of configs) {
  const ts = [];
  for (let r = 0; r < R; r++) { const t = Date.now(); const ok = await fn(); ts.push(Date.now() - t); if (r === 0 && ok !== N) console.log(`  (note ${label}: ${ok}/${N} ok)`); }
  ts.sort((a, b) => a - b);
  console.log(`${label.padEnd(26)} min ${(ts[0]/1000).toFixed(1)}s  median ${(ts[(R/2)|0]/1000).toFixed(1)}s  (${(N/(ts[0]/1000)).toFixed(0)}/s)`);
}
process.exit(0);
