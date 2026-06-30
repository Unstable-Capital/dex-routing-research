import 'dotenv/config';
const RPC = process.env.RPC_URL_MAINNET;
const BLOCK = 25428624, BLOCK_HEX = '0x' + BLOCK.toString(16);
const SYNC = '0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1';
const M = (1n << 112n) - 1n;
const K = Number(process.env.K || 8000); // blocks back to scan Sync
let id = 1;
async function rpc(m, p) { const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method: m, params: p }) }); const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result; }
async function batchStorage(addrs) { const body = addrs.map((a, i) => ({ jsonrpc: '2.0', id: i, method: 'eth_getStorageAt', params: [a, '0x8', BLOCK_HEX] })); const j = await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json(); const out = new Array(addrs.length); for (const it of j) out[it.id] = it.error ? null : it.result; return out; }

// fetch Sync events in (BLOCK-K, BLOCK], keep LAST per pool (its reserve at BLOCK)
const fromB = BLOCK - K;
const CH = 1000; const last = new Map(); // addr -> {r0, r1, blk, li}
for (let f = fromB + 1; f <= BLOCK; f += CH) {
  const to = Math.min(f + CH - 1, BLOCK);
  const logs = await rpc('eth_getLogs', [{ topics: [SYNC], fromBlock: '0x' + f.toString(16), toBlock: '0x' + to.toString(16) }]);
  for (const l of logs) {
    const blk = Number(BigInt(l.blockNumber)), li = Number(BigInt(l.logIndex));
    const prev = last.get(l.address); if (prev && (prev.blk > blk || (prev.blk === blk && prev.li > li))) continue;
    last.set(l.address, { r0: BigInt('0x' + l.data.slice(2, 66)) & M, r1: BigInt('0x' + l.data.slice(66, 130)) & M, blk, li });
  }
}
// restrict to MY universe (the pools getV2Reserves would actually update)
import fs from 'fs';
const mine = new Set();
for (const k of ['UniswapV2', 'SushiSwap', 'ShibaSwap', 'Verse', 'DefiSwap', 'RingV2', 'Supernova']) {
  try { for (const p of JSON.parse(fs.readFileSync(`/tmp/bench/pools_${k}.json`))) mine.add(p.address.toLowerCase()); } catch {}
}
console.log(`my V2 universe: ${mine.size} pools`);
const addrs = [...last.keys()].filter(a => mine.has(a.toLowerCase()));
console.log(`Sync events: ${last.size} distinct traded in last ${K} blocks; ${addrs.length} are in my universe`);

// read those pools' reserves at BLOCK via getStorageAt; compare
let checked = 0, mismatch = 0, ex = [];
for (let i = 0; i < addrs.length; i += 800) {
  const b = addrs.slice(i, i + 800);
  const r = await batchStorage(b);
  b.forEach((a, k) => {
    const x = r[k]; if (!x || x.length < 66) return; const s = BigInt(x);
    const sr0 = s & M, sr1 = (s >> 112n) & M;
    const e = last.get(a); checked++;
    if (e.r0 !== sr0 || e.r1 !== sr1) { mismatch++; if (ex.length < 5) ex.push({ a, sync: [e.r0.toString(), e.r1.toString()], storage: [sr0.toString(), sr1.toString()] }); }
  });
}
console.log(`checked ${checked} pools: ${mismatch} mismatches`);
if (mismatch) console.log('examples:', JSON.stringify(ex, null, 1));
console.log(mismatch === 0 ? 'PASS: Sync-derived reserves == on-chain reserves at BLOCK' : 'FAIL');
process.exit(0);
