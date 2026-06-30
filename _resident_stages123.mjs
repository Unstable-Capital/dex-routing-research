// Stages 1-3 ONLY (discover, TVL-computable, TVL-above-threshold) — pure ethers RPC,
// NO paraswap-dex-lib (so no flaky RFQ pollers / init). Fast + reliable. Records to
// the metrics file; Stage 4 (warm) runs separately (it needs dex-lib).
import 'dotenv/config';
import { ethers } from 'ethers';
import fs from 'fs';
import { buildAnchors, pricesFromBalances, poolValueEth, ANCHORS } from './shared/ethPricing.js';

const BLOCK = 25428624, THRESHOLD_USD = 10000;
const RESULTS = '/tmp/resident_universe_metrics.jsonl';
const BATCH = [
  { key: 'Verse',     factory: '0xee3e9e46e34a27dc755a63e2849c9913ee1a06e2' },
  { key: 'DefiSwap',  factory: '0x9deb29c9a4c7a88a3c0257393b7f3335338d9a9d' },
  { key: 'ShibaSwap', factory: '0x115934131916c8b277dd010ee02de363c09d037c' },
  { key: 'SushiSwap', factory: '0xc0aee478e3658e2610c5f7a4a2e1777ce9e4f2ac' },
  { key: 'UniswapV2', factory: '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f' },
];

const provider = new ethers.JsonRpcProvider(process.env.RPC_URL_MAINNET);
const MC3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const mcI = new ethers.Interface(['function aggregate3((address target,bool allowFailure,bytes callData)[] calls) view returns ((bool success,bytes returnData)[])']);
const erc = new ethers.Interface(['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)']);
const facI = new ethers.Interface(['function allPairsLength() view returns (uint256)', 'function allPairs(uint256) view returns (address)']);
const pairI = new ethers.Interface(['function token0() view returns (address)', 'function token1() view returns (address)']);
async function mc(calls, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try { return mcI.decodeFunctionResult('aggregate3', await provider.call({ to: MC3, data: mcI.encodeFunctionData('aggregate3', [calls]) }, BLOCK))[0]; }
    catch (e) { if (i === tries - 1) throw e; }
  }
}
const decCache = new Map(); Object.entries({ [ANCHORS.WETH]:18,[ANCHORS.USDC]:6,[ANCHORS.USDT]:6,[ANCHORS.DAI]:18,[ANCHORS.WBTC]:8 }).forEach(([a,d])=>decCache.set(a.toLowerCase(),d));

async function discover(a) {
  const cache = `/tmp/pools_${a.key}_${BLOCK}.json`;
  if (fs.existsSync(cache)) { const d = JSON.parse(fs.readFileSync(cache)); return { ...d, cached: true }; }
  const t0 = Date.now(); let q = 0;
  const N = Number(facI.decodeFunctionResult('allPairsLength', await provider.call({ to: a.factory, data: facI.encodeFunctionData('allPairsLength') }, BLOCK))[0]); q++;
  const addrs = new Array(N);
  for (let i = 0; i < N; i += 800) { const idx = []; for (let j = i; j < Math.min(i+800,N); j++) idx.push(j);
    const r = await mc(idx.map(j => ({ target: a.factory, allowFailure: true, callData: facI.encodeFunctionData('allPairs', [j]) }))); q++;
    idx.forEach((j,k) => { if (r[k].success && r[k].returnData !== '0x') addrs[j] = '0x' + r[k].returnData.slice(26); }); }
  const valid = addrs.filter(Boolean); const pools = [];
  for (let i = 0; i < valid.length; i += 400) { const b = valid.slice(i, i+400); const calls = [];
    for (const p of b) { calls.push({ target: p, allowFailure: true, callData: pairI.encodeFunctionData('token0') }); calls.push({ target: p, allowFailure: true, callData: pairI.encodeFunctionData('token1') }); }
    const r = await mc(calls); q++;
    b.forEach((p,k) => { const a0=r[2*k], a1=r[2*k+1]; if (a0.success&&a1.success&&a0.returnData!=='0x'&&a1.returnData!=='0x') pools.push({ token0:'0x'+a0.returnData.slice(26), token1:'0x'+a1.returnData.slice(26), address:p, key:p }); }); }
  const secs = (Date.now()-t0)/1000; const out = { pools, secs, queries: q, totalPairs: N };
  fs.writeFileSync(cache, JSON.stringify(out)); return { ...out, cached: false };
}

async function computeTvl(pools, anchors, ethUsd) {
  const t0 = Date.now();
  const need = new Set(); for (const p of pools) for (const t of [p.token0,p.token1]) if (!decCache.has(t.toLowerCase())) need.add(t.toLowerCase());
  const na = [...need]; for (let i=0;i<na.length;i+=600){ const b=na.slice(i,i+600); let r; try{r=await mc(b.map(t=>({target:t,allowFailure:true,callData:erc.encodeFunctionData('decimals')})));}catch{b.forEach(t=>decCache.set(t,18));continue;} b.forEach((t,j)=>{let d=18;if(r[j].success&&r[j].returnData!=='0x'){try{d=Number(BigInt(r[j].returnData));}catch{}}decCache.set(t,d>0&&d<=36?d:18);}); }
  const bal = new Map(); const flat=[]; for (const p of pools){flat.push([p.address,p.token0,p,0]);flat.push([p.address,p.token1,p,1]);}
  for (let i=0;i<flat.length;i+=500){ const b=flat.slice(i,i+500); let r; try{r=await mc(b.map(([pool,tok])=>({target:tok,allowFailure:true,callData:erc.encodeFunctionData('balanceOf',[pool])})));}catch{continue;}
    for (let j=0;j<b.length;j++){const [pool,tok,p,side]=b[j];const rr=r[j];let raw=0n;if(rr.success&&rr.returnData!=='0x'){try{raw=BigInt(rr.returnData);}catch{}}const f=Number(raw)/10**(decCache.get(tok.toLowerCase())??18);const c=bal.get(p.key)||{b0:0,b1:0};if(side===0)c.b0=f;else c.b1=f;bal.set(p.key,c);} }
  const prices = pricesFromBalances({ pools, bal, anchors });
  let computable=0; const tvls=new Map();
  for (const p of pools){ const b=bal.get(p.key); if(!b)continue; const v=poolValueEth({token0:p.token0,token1:p.token1,bal0:b.b0,bal1:b.b1,prices}); if(v!=null){computable++;tvls.set(p.key,v*ethUsd);} }
  return { computable, tvls, secs:(Date.now()-t0)/1000, pricedTokens:[...prices.values()].filter(x=>x!=null).length };
}

const anchors = await buildAnchors({ provider, block: BLOCK });
console.log(`stages 1-3 @ block ${BLOCK}, threshold $${THRESHOLD_USD}, ethUsd=$${anchors.ethUsd.toFixed(0)}\n`);
for (const a of BATCH) {
  const rec = { adapter: a.key, factory: a.factory, block: BLOCK, threshold_usd: THRESHOLD_USD };
  try {
    const s1 = await discover(a);
    rec.discover = { pools: s1.pools.length, totalPairs: s1.totalPairs, secs:+s1.secs.toFixed(1), secPerPool:+(s1.secs/Math.max(1,s1.pools.length)*1000).toFixed(2)+'ms', multicalls:s1.queries, cached:s1.cached };
    const s2 = await computeTvl(s1.pools, anchors, anchors.ethUsd);
    rec.tvl_computable = { pools:s2.computable, pct:+(s2.computable/Math.max(1,s1.pools.length)*100).toFixed(1), secs:+s2.secs.toFixed(1), secPerPool:+(s2.secs/Math.max(1,s1.pools.length)*1000).toFixed(2)+'ms', pricedTokens:s2.pricedTokens };
    const survivors = s1.pools.filter(p => (s2.tvls.get(p.key)||0) >= THRESHOLD_USD);
    rec.tvl_above_threshold = { pools: survivors.length, pct:+(survivors.length/Math.max(1,s1.pools.length)*100).toFixed(2) };
    fs.writeFileSync(`/tmp/survivors_${a.key}_${BLOCK}.json`, JSON.stringify(survivors));
    rec.ok = true;
  } catch (e) { rec.ok=false; rec.error=(e.message||String(e)).slice(0,160); }
  fs.appendFileSync(RESULTS, JSON.stringify(rec) + '\n');
  console.log(`[${a.key}] ` + JSON.stringify({ d: rec.discover, tvl: rec.tvl_computable, above: rec.tvl_above_threshold, err: rec.error }));
}
console.log('\nSTAGES 1-3 DONE → ' + RESULTS);
process.exit(0);
