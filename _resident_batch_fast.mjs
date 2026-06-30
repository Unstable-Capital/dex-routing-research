// Generalized fast stages 1-3 (discover, TVL-computable, TVL-filter) for V2 & V3
// families. Hand-rolled calldata + JSON-RPC batch + 32-way concurrency. Pure RPC
// (no dex-lib). Records metrics + survivors; stage 4 (warm) runs separately.
//
// usage: tsx _resident_batch_fast.mjs <batchLabel>   (batch defined below)
import 'dotenv/config';
import { ethers } from 'ethers';
import fs from 'fs';
import { buildAnchors, pricesFromBalances, poolValueEth, ANCHORS } from './shared/ethPricing.js';

const BLOCK = 25428624, BLOCK_HEX = '0x' + BLOCK.toString(16), THRESHOLD_USD = 10000;
const RESULTS = '/tmp/resident_universe_metrics.jsonl';
const PAIR_CREATED = '0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9';
const POOL_CREATED = '0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118';
const RPC = process.env.RPC_URL_MAINNET;

const BATCHES = {
  batch2: [
    { key: 'RingV2',        factory: '0xeb2a625b704d73e82946d8d026e1f588eed06416', type: 'v2' },
    { key: 'Supernova',     factory: '0x44b7fbd4d87149efa5347c451e74b9fd18e89c55', type: 'v2' },
    { key: 'UniswapV3',     factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984', type: 'v3', start: 12369621 },
    { key: 'PancakeswapV3', factory: '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865', type: 'v3', start: 16950686 },
    { key: 'SushiSwapV3',   factory: '0xbaceb8ec6b9355dfc0269c18bac9d6e2bdc29c4f', type: 'v3', start: 16955547 },
  ],
};
const BATCH = BATCHES[process.argv[2] || 'batch2'];

const SEL = { allPairsLength:'0x574f2ba3', allPairs:'0x1e3dd18b', token0:'0x0dfe1681', token1:'0xd21220a7', getReserves:'0x0902f1ac', decimals:'0x313ce567', balanceOf:'0x70a08231' };
const u256 = n => BigInt(n).toString(16).padStart(64, '0');
const addrArg = a => a.slice(2).toLowerCase().padStart(64, '0');
const addrOf = ret => (ret && ret.length >= 66) ? '0x' + ret.slice(26, 66) : null;
let rpcId = 1;
async function rpc(method, params) { const r = await fetch(RPC, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ jsonrpc:'2.0', id: rpcId++, method, params }) }); const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result; }
async function batchCall(calls) {
  const body = calls.map((c, i) => ({ jsonrpc:'2.0', id:i, method:'eth_call', params:[{ to:c.to, data:c.data }, BLOCK_HEX] }));
  const j = await (await fetch(RPC, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(body) })).json();
  const out = new Array(calls.length); for (const it of j) out[it.id] = it.error ? null : it.result; return out;
}
async function pMap(items, fn, conc) { const out = new Array(items.length); let i = 0; await Promise.all(Array.from({ length: conc }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } })); return out; }
const chunk = (arr, n) => { const o = []; for (let i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; };
const BATCH_N = 800, CONC = 32;

const provider = new ethers.JsonRpcProvider(RPC);
const decCache = new Map(); Object.entries({ [ANCHORS.WETH]:18,[ANCHORS.USDC]:6,[ANCHORS.USDT]:6,[ANCHORS.DAI]:18,[ANCHORS.WBTC]:8 }).forEach(([a,d])=>decCache.set(a.toLowerCase(),d));

// ---- discover ----
async function discoverV2(a) {
  const N = Number(BigInt((await batchCall([{ to:a.factory, data:SEL.allPairsLength }]))[0]));
  const addrParts = await pMap(chunk(Array.from({length:N},(_,i)=>i), BATCH_N), async b => (await batchCall(b.map(j=>({to:a.factory,data:SEL.allPairs+u256(j)})))).map(addrOf), CONC);
  const addrs = addrParts.flat().filter(Boolean);
  const poolParts = await pMap(chunk(addrs, BATCH_N/2), async b => { const calls=[]; for(const p of b){calls.push({to:p,data:SEL.token0});calls.push({to:p,data:SEL.token1});} const r=await batchCall(calls); const out=[]; b.forEach((p,k)=>{const t0=addrOf(r[2*k]),t1=addrOf(r[2*k+1]); if(t0&&t1)out.push({token0:t0,token1:t1,address:p,key:p});}); return out; }, CONC);
  return { pools: poolParts.flat(), totalPairs: N };
}
async function discoverV3(a) {
  const CH = 500_000, conc = 32; // smaller chunks + high conc parallelize reth's bloom scan (2.7× faster)
  const ranges = []; for (let f = a.start; f <= BLOCK; f += CH) ranges.push([f, Math.min(f+CH-1, BLOCK)]);
  const chunks = await pMap(ranges, ([from,to]) => rpc('eth_getLogs',[{ address:a.factory, topics:[POOL_CREATED], fromBlock:'0x'+from.toString(16), toBlock:'0x'+to.toString(16) }]), conc);
  const pools = [];
  for (const logs of chunks) for (const l of logs) pools.push({ token0:'0x'+l.topics[1].slice(26), token1:'0x'+l.topics[2].slice(26), fee:Number(BigInt(l.topics[3])), address:'0x'+l.data.slice(2+64+24, 2+128), key:'0x'+l.data.slice(2+64+24, 2+128) });
  return { pools, totalPairs: pools.length };
}

// ---- TVL ----
async function readBalances(pools, type) {
  const need = [...new Set(pools.flatMap(p=>[p.token0,p.token1]).map(t=>t.toLowerCase()).filter(t=>!decCache.has(t)))];
  await pMap(chunk(need, BATCH_N), async b => { const r=await batchCall(b.map(t=>({to:t,data:SEL.decimals}))); b.forEach((t,k)=>{let d=18;if(r[k]){try{d=Number(BigInt(r[k]));}catch{}}decCache.set(t,d>0&&d<=36?d:18);}); }, CONC);
  const bal = new Map();
  if (type === 'v2') {
    await pMap(chunk(pools, BATCH_N), async b => { const r=await batchCall(b.map(p=>({to:p.address,data:SEL.getReserves}))); b.forEach((p,k)=>{const x=r[k]; if(!x||x.length<130)return; bal.set(p.key,{b0:Number(BigInt('0x'+x.slice(2,66)))/10**(decCache.get(p.token0.toLowerCase())??18), b1:Number(BigInt('0x'+x.slice(66,130)))/10**(decCache.get(p.token1.toLowerCase())??18)});}); }, CONC);
  } else { // v3: balanceOf both sides
    await pMap(chunk(pools, BATCH_N/2), async b => { const calls=[]; for(const p of b){calls.push({to:p.token0,data:SEL.balanceOf+addrArg(p.address)});calls.push({to:p.token1,data:SEL.balanceOf+addrArg(p.address)});} const r=await batchCall(calls); b.forEach((p,k)=>{const a0=r[2*k],a1=r[2*k+1]; let q0=0n,q1=0n; if(a0){try{q0=BigInt(a0);}catch{}} if(a1){try{q1=BigInt(a1);}catch{}} bal.set(p.key,{b0:Number(q0)/10**(decCache.get(p.token0.toLowerCase())??18), b1:Number(q1)/10**(decCache.get(p.token1.toLowerCase())??18)});}); }, CONC);
  }
  return bal;
}

const anchors = await buildAnchors({ provider, block: BLOCK });
console.log(`BATCH ${process.argv[2]||'batch2'} @ block ${BLOCK}, ethUsd=$${anchors.ethUsd.toFixed(0)}, threshold $${THRESHOLD_USD}\n`);
for (const a of BATCH) {
  const rec = { adapter: a.key, factory: a.factory, type: a.type, block: BLOCK, threshold_usd: THRESHOLD_USD };
  try {
    let t = Date.now();
    const d = a.type === 'v2' ? await discoverV2(a) : await discoverV3(a);
    const ds = (Date.now()-t)/1000;
    rec.discover = { pools: d.pools.length, totalPairs: d.totalPairs, secs:+ds.toFixed(1), secPerPool:+(ds/Math.max(1,d.pools.length)*1000).toFixed(2)+'ms' };
    t = Date.now();
    const bal = await readBalances(d.pools, a.type);
    const prices = pricesFromBalances({ pools: d.pools, bal, anchors });
    let computable = 0; const tvls = new Map();
    for (const p of d.pools) { const b = bal.get(p.key); if (!b) continue; const v = poolValueEth({ token0:p.token0, token1:p.token1, bal0:b.b0, bal1:b.b1, prices }); if (v!=null){computable++; tvls.set(p.key, v*anchors.ethUsd);} }
    const ts = (Date.now()-t)/1000;
    rec.tvl_computable = { pools: computable, pct:+(computable/Math.max(1,d.pools.length)*100).toFixed(1), secs:+ts.toFixed(1), secPerPool:+(ts/Math.max(1,d.pools.length)*1000).toFixed(2)+'ms', pricedTokens:[...prices.values()].filter(x=>x!=null).length };
    const survivors = d.pools.filter(p => (tvls.get(p.key)||0) >= THRESHOLD_USD);
    rec.tvl_above_threshold = { pools: survivors.length, pct:+(survivors.length/Math.max(1,d.pools.length)*100).toFixed(2) };
    fs.writeFileSync(`/tmp/survivors_${a.key}_${BLOCK}.json`, JSON.stringify(survivors));
    rec.ok = true;
  } catch (e) { rec.ok = false; rec.error = (e.message||String(e)).slice(0,160); }
  fs.appendFileSync(RESULTS, JSON.stringify(rec) + '\n');
  console.log(`[${a.key}] ` + JSON.stringify({ d: rec.discover, tvl: rec.tvl_computable, above: rec.tvl_above_threshold, err: rec.error }));
}
console.log(`\nBATCH stages 1-3 DONE → ${RESULTS}`);
process.exit(0);
