// Optimizable resident-universe pipeline for lazy adapters (discover → TVL → warm).
// Tunables at TOP. This file is the optimization target; bench_resident.mjs times it.
import { ethers } from 'ethers';
import fs from 'fs';
import { buildAnchors, pricesFromBalances, poolValueEth, ANCHORS } from './ethPricing.js';

// Persistent ERC20 decimals cache. decimals() is immutable, so once read it never
// needs reading again — on a warm start this eliminates the ~55k+ decimals eth_calls
// (each one EVM execution = reth CPU), which is pure waste on a resident universe.
const DEC_CACHE_FILE = process.env.DEC_CACHE_FILE || '/tmp/bench/decimals.json';
function loadDecCache(decCache) {
  try { const o = JSON.parse(fs.readFileSync(DEC_CACHE_FILE, 'utf8')); for (const [k, v] of Object.entries(o)) decCache.set(k, v); } catch {}
}
export function saveDecCache(ctx) {
  try { fs.mkdirSync(DEC_CACHE_FILE.replace(/\/[^/]+$/, ''), { recursive: true }); fs.writeFileSync(DEC_CACHE_FILE, JSON.stringify(Object.fromEntries(ctx.decCache))); } catch {}
}

// Incremental-discovery state. A pool's topology (tokens/address) is immutable and
// pool sets are append-only, so a resident universe is built ONCE then MAINTAINED by
// scanning only blocks/indices added since the last run. This makes steady-state
// discovery ~instant — the real operating cost of a long-lived resident universe. (opt#9)
const DISC_DIR = process.env.DISC_CACHE_DIR || '/tmp/bench';
function loadDisc(name) { try { return JSON.parse(fs.readFileSync(`${DISC_DIR}/disc_${name}.json`, 'utf8')); } catch { return null; } }
function saveDisc(name, obj) { try { fs.mkdirSync(DISC_DIR, { recursive: true }); fs.writeFileSync(`${DISC_DIR}/disc_${name}.json`, JSON.stringify(obj)); } catch {} }

export let BLOCK = process.env.BENCH_BLOCK ? Number(process.env.BENCH_BLOCK) : 25428624;
export let BLOCK_HEX = '0x' + BLOCK.toString(16);
export const THRESHOLD_USD = 10000;
// Move the target block within one process (for a historical series that re-discovers /
// re-filters at successive blocks). Live `let` bindings mean all pipeline fns see the update.
export function setBlock(b) { BLOCK = b; BLOCK_HEX = '0x' + b.toString(16); }
const RPC = process.env.RPC_URL_MAINNET;

// ---- TUNABLES (optimizations adjust these / the functions below) ----
// Defaults are the committed values; env vars allow fast sweeping during the loop
// (e.g. TVL_CONC=96 tsx bench_resident.mjs tvl UniswapV2). Winning sweep values get
// baked back into these defaults as the committed optimization.
const envi = (k, d) => process.env[k] ? Number(process.env[k]) : d;
export const TUNE = {
  discoverBatch: envi('DISC_BATCH', 800),   // eth_calls per JSON-RPC batch (discover)
  discoverConc:  envi('DISC_CONC', 32),     // concurrent batches (discover)
  tvlBatch:      envi('TVL_BATCH', 800),     // eth_calls per batch (tvl)
  tvlConc:       envi('TVL_CONC', 32),       // concurrent batches (tvl)
  v3LogChunk:    envi('V3_CHUNK', 500_000),  // getLogs block window (v3 discover)
  v3LogConc:     envi('V3_CONC', 32),        // concurrent getLogs (v3 discover)
};

export const ADAPTERS = [
  { key: 'UniswapV2',     factory: '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f', type: 'v2' },
  { key: 'SushiSwap',     factory: '0xc0aee478e3658e2610c5f7a4a2e1777ce9e4f2ac', type: 'v2' },
  { key: 'ShibaSwap',     factory: '0x115934131916c8b277dd010ee02de363c09d037c', type: 'v2' },
  { key: 'Verse',         factory: '0xee3e9e46e34a27dc755a63e2849c9913ee1a06e2', type: 'v2' },
  { key: 'DefiSwap',      factory: '0x9deb29c9a4c7a88a3c0257393b7f3335338d9a9d', type: 'v2' },
  { key: 'RingV2',        factory: '0xeb2a625b704d73e82946d8d026e1f588eed06416', type: 'v2' },
  { key: 'Supernova',     factory: '0x44b7fbd4d87149efa5347c451e74b9fd18e89c55', type: 'v2' },
  { key: 'UniswapV3',     factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984', type: 'v3', start: 12369621 },
  { key: 'PancakeswapV3', factory: '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865', type: 'v3', start: 16950686 },
  { key: 'SushiSwapV3',   factory: '0xbaceb8ec6b9355dfc0269c18bac9d6e2bdc29c4f', type: 'v3', start: 16955547 },
];

const POOL_CREATED = '0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118';
const SYNC_TOPIC = '0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1'; // Sync(uint112,uint112)
const SEL = { allPairsLength:'0x574f2ba3', allPairs:'0x1e3dd18b', token0:'0x0dfe1681', token1:'0xd21220a7', getReserves:'0x0902f1ac', decimals:'0x313ce567', balanceOf:'0x70a08231' };
const u256 = n => BigInt(n).toString(16).padStart(64, '0');
const addrArg = a => a.slice(2).toLowerCase().padStart(64, '0');
const addrOf = ret => (ret && ret.length >= 66) ? '0x' + ret.slice(26, 66) : null;

let rpcId = 1;
// resilient POST: retry transient network/node errors (prevents silent crashes on
// long runs). Returns parsed JSON or throws after `tries`.
async function post(body, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(RPC, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(body) });
      return await r.json();
    } catch (e) { if (i === tries - 1) throw e; await new Promise(res => setTimeout(res, 150 * (i + 1))); }
  }
}
async function rpc(method, params) { const j = await post({ jsonrpc:'2.0', id: rpcId++, method, params }); if (j.error) throw new Error(j.error.message); return j.result; }
async function batchCall(calls) {
  const j = await post(calls.map((c, i) => ({ jsonrpc:'2.0', id:i, method:'eth_call', params:[{ to:c.to, data:c.data }, BLOCK_HEX] })));
  const out = new Array(calls.length); for (const it of j) out[it.id] = it.error ? null : it.result; return out;
}
// JSON-RPC batch of eth_getStorageAt — direct state-trie read, no EVM execution.
async function batchStorage(items) {
  const j = await post(items.map((c, i) => ({ jsonrpc:'2.0', id:i, method:'eth_getStorageAt', params:[c.to, c.slot, BLOCK_HEX] })));
  const out = new Array(items.length); for (const it of j) out[it.id] = it.error ? null : it.result; return out;
}
async function pMap(items, fn, conc) { const out = new Array(items.length); let i = 0; await Promise.all(Array.from({ length: conc }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } })); return out; }
const chunk = (arr, n) => { const o = []; for (let i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; };

export async function buildContext() {
  const provider = new ethers.JsonRpcProvider(RPC);
  const anchors = await buildAnchors({ provider, block: BLOCK });
  const decCache = new Map(); Object.entries({ [ANCHORS.WETH]:18,[ANCHORS.USDC]:6,[ANCHORS.USDT]:6,[ANCHORS.DAI]:18,[ANCHORS.WBTC]:8 }).forEach(([a,d])=>decCache.set(a.toLowerCase(),d));
  loadDecCache(decCache); // warm start: reuse immutable decimals from prior runs
  return { provider, anchors, ethUsd: anchors.ethUsd, decCache };
}

// ---- DISCOVER ----
// allPairs[] is a dynamic array at factory slot 3 → element i at keccak256(pad32(3))+i.
// token0/token1 are pair storage slots 6/7. All read via getStorageAt (1.6x vs eth_call,
// no EVM exec). Layout is identical across V2 forks (verbatim code clones). (opt#3)
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
// V2 storage layout VARIES by fork: UniV2 has allPairs[] at slot 3 + Pair token0/1/
// reserves at slots 6/7/8, but SushiSwap adds a factory `migrator` field (allPairs→slot
// 4) and other forks may differ. Probe each factory ONCE against ground-truth eth_call
// and fall back to eth_call where getStorageAt doesn't match — correct on every fork,
// fast (getStorageAt) wherever the standard layout holds. (fixes opt#3 fork bug)
const _v2layout = new Map();
async function v2Layout(factory) {
  if (_v2layout.has(factory)) return _v2layout.get(factory);
  const L = { base: null, pairSlots: false, resSlot: false };
  const first = addrOf((await batchCall([{ to: factory, data: SEL.allPairs + u256(0) }]))[0]);
  if (first && first !== ZERO_ADDR) {
    for (const s of [3, 4, 5, 2, 6, 7]) { const base = BigInt(ethers.keccak256('0x' + s.toString(16).padStart(64, '0'))); const got = addrOf((await batchStorage([{ to: factory, slot: '0x' + base.toString(16) }]))[0]); if (got && got.toLowerCase() === first.toLowerCase()) { L.base = base; break; } }
    const cr = await batchCall([{ to: first, data: SEL.token0 }, { to: first, data: SEL.token1 }, { to: first, data: SEL.getReserves }]);
    const sr = await batchStorage([{ to: first, slot: '0x6' }, { to: first, slot: '0x7' }, { to: first, slot: '0x8' }]);
    L.pairSlots = !!(addrOf(sr[0]) && addrOf(cr[0]) && addrOf(sr[0]).toLowerCase() === addrOf(cr[0]).toLowerCase() && addrOf(sr[1]) && addrOf(cr[1]) && addrOf(sr[1]).toLowerCase() === addrOf(cr[1]).toLowerCase());
    if (cr[2] && sr[2] && cr[2].length >= 130) { const M = (1n << 112n) - 1n, sv = BigInt(sr[2]); L.resSlot = (sv & M) === BigInt('0x' + cr[2].slice(2, 66)) && ((sv >> 112n) & M) === BigInt('0x' + cr[2].slice(66, 130)); }
  }
  _v2layout.set(factory, L); return L;
}
async function discoverV2(a) {
  const N = Number(BigInt((await batchCall([{ to:a.factory, data:SEL.allPairsLength }]))[0]));
  // opt#9: allPairs[] is append-only → reuse cached pools, scan only indices [len, N).
  // opt#2 (universe): robust to going BACKWARD (re-filter at an earlier block than the cache) —
  // the first N pairs are unchanged, so slice; never re-discover the whole array.
  const cache = loadDisc(a.key);
  let pools = [];
  if (cache && cache.len != null && Array.isArray(cache.pools)) pools = cache.len <= N ? cache.pools : cache.pools.slice(0, N);
  const from = pools.length;
  if (from < N) {
    const L = await v2Layout(a.factory);
    const idx = Array.from({ length: N - from }, (_, i) => from + i);
    // pair addresses: getStorageAt at the detected base, else eth_call allPairs(i)
    const addrParts = await pMap(chunk(idx, TUNE.discoverBatch), async b =>
      L.base != null
        ? (await batchStorage(b.map(j=>({to:a.factory, slot:'0x'+(L.base+BigInt(j)).toString(16)})))).map(addrOf)
        : (await batchCall(b.map(j=>({to:a.factory, data:SEL.allPairs+u256(j)})))).map(addrOf), TUNE.discoverConc);
    const addrs = addrParts.flat().filter(x => x && x !== ZERO_ADDR);
    // token0/token1: getStorageAt slots 6/7 if verified, else eth_call token0()/token1()
    const poolParts = await pMap(chunk(addrs, TUNE.discoverBatch/2 | 0), async b => {
      let r;
      if (L.pairSlots) { const items=[]; for(const p of b){items.push({to:p,slot:'0x6'});items.push({to:p,slot:'0x7'});} r = await batchStorage(items); }
      else { const calls=[]; for(const p of b){calls.push({to:p,data:SEL.token0});calls.push({to:p,data:SEL.token1});} r = await batchCall(calls); }
      const out=[]; b.forEach((p,k)=>{const t0=addrOf(r[2*k]),t1=addrOf(r[2*k+1]); if(t0&&t1&&t0!==ZERO_ADDR&&t1!==ZERO_ADDR)out.push({token0:t0,token1:t1,address:p,key:p});}); return out;
    }, TUNE.discoverConc);
    pools = pools.concat(poolParts.flat());
  }
  saveDisc(a.key, { block: BLOCK, len: N, pools });
  return pools;
}
async function discoverV3(a) {
  const cache = loadDisc(a.key); // opt#9: incremental — scan only blocks since last run
  let pools = (cache && cache.block != null && Array.isArray(cache.pools)) ? cache.pools.slice() : [];
  const from = pools.length ? cache.block + 1 : a.start;
  if (from <= BLOCK) {
    const ranges = []; for (let f = from; f <= BLOCK; f += TUNE.v3LogChunk) ranges.push([f, Math.min(f+TUNE.v3LogChunk-1, BLOCK)]);
    const chunks = await pMap(ranges, ([fr,to]) => rpc('eth_getLogs',[{ address:a.factory, topics:[POOL_CREATED], fromBlock:'0x'+fr.toString(16), toBlock:'0x'+to.toString(16) }]), TUNE.v3LogConc);
    for (const logs of chunks) for (const l of logs) pools.push({ token0:'0x'+l.topics[1].slice(26), token1:'0x'+l.topics[2].slice(26), fee:Number(BigInt(l.topics[3])), address:'0x'+l.data.slice(2+64+24, 2+128), key:'0x'+l.data.slice(2+64+24, 2+128) });
  }
  saveDisc(a.key, { block: BLOCK, pools });
  return pools;
}
export async function discover(a) { return a.type === 'v2' ? discoverV2(a) : discoverV3(a); }

// opt#7: discover ALL V3 factories in ONE multi-address getLogs (they share the
// PoolCreated topic). reth scans each block's bloom ONCE for all factories instead of
// once per adapter → V3 discover ≈ max(single scan) not sum. Separates pools by
// log.address. Returns Map(adapterKey -> pools).
export async function discoverV3Group(adapters) {
  const facMap = new Map(adapters.map(a => [a.factory.toLowerCase(), a.key]));
  const facs = adapters.map(a => a.factory);
  const out = new Map(adapters.map(a => [a.key, []]));
  // opt#9: PoolCreated logs are append-only → reuse cached pools, scan only new blocks.
  // Cache is keyed by the exact adapter set so a subset call can't corrupt the full group.
  const cacheName = 'v3group_' + adapters.map(a => a.key).sort().join('-');
  const cache = loadDisc(cacheName);
  let from = Math.min(...adapters.map(a => a.start));
  if (cache && cache.block != null && cache.poolsByKey) {
    for (const a of adapters) if (cache.poolsByKey[a.key]) out.set(a.key, cache.poolsByKey[a.key].slice());
    from = cache.block + 1;
  }
  if (from <= BLOCK) {
    const ranges = []; for (let f = from; f <= BLOCK; f += TUNE.v3LogChunk) ranges.push([f, Math.min(f + TUNE.v3LogChunk - 1, BLOCK)]);
    const chunks = await pMap(ranges, ([fr, to]) => rpc('eth_getLogs', [{ address: facs, topics: [POOL_CREATED], fromBlock: '0x' + fr.toString(16), toBlock: '0x' + to.toString(16) }]), TUNE.v3LogConc);
    for (const logs of chunks) for (const l of logs) {
      const key = facMap.get(l.address.toLowerCase()); if (!key) continue;
      out.get(key).push({ token0: '0x' + l.topics[1].slice(26), token1: '0x' + l.topics[2].slice(26), fee: Number(BigInt(l.topics[3])), address: '0x' + l.data.slice(2 + 64 + 24, 2 + 128), key: '0x' + l.data.slice(2 + 64 + 24, 2 + 128) });
    }
  }
  saveDisc(cacheName, { block: BLOCK, poolsByKey: Object.fromEntries(out) });
  return out;
}

// ---- TVL (filter) ----
// opt#14: incremental V3 balances. Re-read balanceOf (ground truth) ONLY for pools that
// emitted a balance-moving event since the last run; unchanged pools reuse the cache.
// Caveat: rebasing/interest tokens (stETH, aTokens) change balanceOf with NO event — they
// drift by <0.1% between refreshes. This is NOT bit-exact on balances, but the FILTER
// (survivor set at the $10k threshold) is what matters, and that is validated unchanged
// (see _test_v3surv.mjs). A periodic full re-scan (DISC bound below) caps long-run drift.
const V3_BAL_EVENTS = ['0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67', '0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde', '0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c', '0x70935338e69775456a85ddef226c395fb668b63fa0115f5f20610b388e6ca9c0', '0xbdbdb71d7860376ba52b25a5028beea23581364a40522f6bcfb86bb1f2dca633', '0x596b573906218d3411850b26a6b437d6c4522fdb43d2d2386263f86d50b8b151'];
const V3_BAL_MAXAGE = process.env.V3_BAL_MAXAGE ? Number(process.env.V3_BAL_MAXAGE) : 50000; // force full re-read if cache older than this (caps rebasing drift)
const _residentBal = new Map(); const _residentBalBlock = new Map(); // opt#1 resident V3 balances
export async function getV3Balances(pools, cacheKey) {
  const name = 'v3bal_' + cacheKey;
  const RESIDENT = !!process.env.TVL_RESIDENT && !process.env.TVL_NO_CACHE;
  const addrToKey = getAddrToKey(cacheKey, pools);
  let raw, fromBlock = null;
  if (RESIDENT && _residentBal.has(name)) { raw = _residentBal.get(name); fromBlock = _residentBalBlock.get(name); }
  else {
    raw = new Map();
    let cache = process.env.TVL_NO_CACHE ? null : loadDisc(name);
    if (cache && cache.block != null && (BLOCK - cache.block) > V3_BAL_MAXAGE) cache = null; // periodic full re-scan
    if (cache && cache.block != null && cache.bal) { for (const [addr, v] of Object.entries(cache.bal)) { const k = addrToKey.get(addr); if (k) { const c = v.indexOf(','); raw.set(k, { q0: BigInt(v.slice(0, c)), q1: BigInt(v.slice(c + 1)) }); } } fromBlock = cache.block; }
  }
  const stale = new Set(pools.filter(p => !raw.has(p.key)).map(p => p.key)); // new pools → read
  if (fromBlock != null && fromBlock < BLOCK) { // pools with a balance event in (fromBlock,BLOCK] → re-read (shared getLogs, memoized)
    const logs = await deltaLogs(V3_BAL_EVENTS, fromBlock, BLOCK);
    for (const l of logs) { const k = addrToKey.get(l.address.toLowerCase()); if (k) stale.add(k); }
  }
  const toRead = fromBlock == null ? pools : pools.filter(p => stale.has(p.key));
  await pMap(chunk(toRead, TUNE.tvlBatch / 2 | 0), async b => { const calls = []; for (const p of b) { calls.push({ to: p.token0, data: SEL.balanceOf + addrArg(p.address) }); calls.push({ to: p.token1, data: SEL.balanceOf + addrArg(p.address) }); } const r = await batchCall(calls); b.forEach((p, k) => { const a0 = r[2 * k], a1 = r[2 * k + 1]; let q0 = 0n, q1 = 0n; if (a0) { try { q0 = BigInt(a0); } catch {} } if (a1) { try { q1 = BigInt(a1); } catch {} } raw.set(p.key, { q0, q1 }); }); }, TUNE.tvlConc);
  if (RESIDENT) { _residentBal.set(name, raw); _residentBalBlock.set(name, BLOCK); }
  else if (!process.env.TVL_NO_SAVE) { const obj = {}; for (const p of pools) { const rr = raw.get(p.key); if (rr) obj[p.address.toLowerCase()] = rr.q0.toString() + ',' + rr.q1.toString(); } saveDisc(name, { block: BLOCK, bal: obj }); }
  return raw;
}
async function readBalances(pools, type, ctx, cacheKey = 'default') {
  const { decCache } = ctx;
  const DBG = process.env.DEBUG_TVL; let t0 = Date.now();
  const need = [...new Set(pools.flatMap(p=>[p.token0,p.token1]).map(t=>t.toLowerCase()).filter(t=>!decCache.has(t)))];
  await pMap(chunk(need, TUNE.tvlBatch), async b => { const r=await batchCall(b.map(t=>({to:t,data:SEL.decimals}))); b.forEach((t,k)=>{if(!r[k])return; let d;try{d=Number(BigInt(r[k]));}catch{return;} if(d>0&&d<=36)decCache.set(t,d);}); }, TUNE.tvlConc); // only cache SUCCESSFUL reads (a failed read must not poison the persistent cache)
  if (DBG) { console.error(`    [tvl] decimals: ${need.length} tokens ${((Date.now()-t0)/1000).toFixed(1)}s`); t0 = Date.now(); }
  const bal = new Map();
  if (type === 'v2') {
    // reserves from storage slot 8 (reserve0[0:112] | reserve1[112:224] | ts[224:256])
    // via eth_getStorageAt — verified identical to getReserves(), but no EVM execution.
    const M = (1n << 112n) - 1n;
    await pMap(chunk(pools, TUNE.tvlBatch), async b => { const r=await batchStorage(b.map(p=>({to:p.address,slot:'0x8'}))); b.forEach((p,k)=>{const x=r[k]; if(!x||x.length<66)return; const s=BigInt(x); bal.set(p.key,{b0:Number(s & M)/10**(decCache.get(p.token0.toLowerCase())??18), b1:Number((s>>112n) & M)/10**(decCache.get(p.token1.toLowerCase())??18)});}); }, TUNE.tvlConc);
  } else { // V3: incremental balances (opt#14)
    const raw = await getV3Balances(pools, cacheKey);
    for (const p of pools) { const rr = raw.get(p.key); if (!rr) continue; bal.set(p.key, { b0: Number(rr.q0) / 10 ** (decCache.get(p.token0.toLowerCase()) ?? 18), b1: Number(rr.q1) / 10 ** (decCache.get(p.token1.toLowerCase()) ?? 18) }); }
  }
  if (DBG) console.error(`    [tvl] ${type} balances: ${bal.size} pools ${((Date.now()-t0)/1000).toFixed(1)}s`);
  return bal;
}
export async function computeTvl(pools, type, ctx, key = 'default') {
  if (type === 'v2') return computeTvlV2Fast(pools, ctx, key);
  const DBG = process.env.DEBUG_TVL;
  const bal = await readBalances(pools, type, ctx, key);
  let t0 = Date.now();
  const prices = pricesFromBalances({ pools, bal, anchors: ctx.anchors });
  if (DBG) console.error(`    [tvl] pricesFromBalances ${((Date.now()-t0)/1000).toFixed(1)}s`);
  let computable = 0; const survivors = [];
  for (const p of pools) { const b = bal.get(p.key); if (!b) continue; const v = poolValueEth({ token0:p.token0, token1:p.token1, bal0:b.b0, bal1:b.b1, prices }); if (v != null) { computable++; if (v * ctx.ethUsd >= THRESHOLD_USD) survivors.push(p); } }
  return { computable, survivors, pricedTokens: [...prices.values()].filter(x=>x!=null).length };
}

// opt#10: V2 reserves incrementally. Sync(reserve0,reserve1) fires on every reserve
// change and carries the NEW reserves, so a warm refresh updates only pools that traded
// since the last run — straight from the event payload, no reads — instead of re-reading
// all 514k via getStorageAt. Cold (no cache) reads everything. Correctness: the last
// Sync ≤ BLOCK for a pool is exactly its reserve at BLOCK (no Sync after = no change).
// opt#4 (universe): cache per-adapter topology across re-filters, grown incrementally as pools
// append — avoids rebuilding O(514k) Maps/Sets each segment. Two independent caches (only enabled
// with TVL_RESIDENT to stay backward-compatible with the standalone benches).
const _a2kCache = new Map(); // cacheKey -> { len, map }
function getAddrToKey(cacheKey, pools) {
  if (!process.env.TVL_RESIDENT) return new Map(pools.map(p => [p.address.toLowerCase(), p.key]));
  let e = _a2kCache.get(cacheKey);
  if (!e || pools.length < e.len) { e = { len: 0, map: new Map() }; _a2kCache.set(cacheKey, e); }
  for (let i = e.len; i < pools.length; i++) e.map.set(pools[i].address.toLowerCase(), pools[i].key);
  e.len = pools.length; return e.map;
}
const _ttCache = new Map(); // cacheKey -> { len, set }
function getTtTokens(cacheKey, pools, ANCH) {
  if (!process.env.TVL_RESIDENT) { const s = new Set(); for (const p of pools) { const a = p.token0.toLowerCase(), b = p.token1.toLowerCase(); if (!ANCH.has(a) && !ANCH.has(b)) { s.add(a); s.add(b); } } return s; }
  let e = _ttCache.get(cacheKey);
  if (!e || pools.length < e.len) { e = { len: 0, set: new Set() }; _ttCache.set(cacheKey, e); }
  for (let i = e.len; i < pools.length; i++) { const p = pools[i], a = p.token0.toLowerCase(), b = p.token1.toLowerCase(); if (!ANCH.has(a) && !ANCH.has(b)) { e.set.add(a); e.set.add(b); } }
  e.len = pools.length; return e.set;
}
const M112 = (1n << 112n) - 1n;
// opt#3 (universe): the Sync/V3-event delta getLogs is UNFILTERED (topic-only), so it's
// identical across all adapters of a family. Memoize per (topic,from,to) so the 7 V2 (and 3
// V3) adapters share ONE fetch per segment instead of each re-fetching the same logs.
const _deltaMemo = new Map(); // `${topic0set}-${from}-${to}` -> logs[]
async function deltaLogs(topicList, fromBlock, toBlock) {
  const key = topicList.join(',') + '-' + fromBlock + '-' + toBlock;
  const hit = _deltaMemo.get(key); if (hit) return hit;
  const ranges = []; for (let f = fromBlock + 1; f <= toBlock; f += TUNE.v3LogChunk) ranges.push([f, Math.min(f + TUNE.v3LogChunk - 1, toBlock)]);
  const chunks = await pMap(ranges, ([fr, to]) => rpc('eth_getLogs', [{ topics: [topicList], fromBlock: '0x' + fr.toString(16), toBlock: '0x' + to.toString(16) }]), TUNE.v3LogConc);
  const logs = chunks.flat();
  _deltaMemo.clear(); _deltaMemo.set(key, logs); // keep only the latest segment's delta
  return logs;
}
// opt#1 (universe loop): keep the parsed reserve Map RESIDENT in-process across re-filters.
// Re-parsing the 33MB v2res cache to BigInt (+re-writing it) every 100-block re-filter was the
// dominant loop cost; with TVL_RESIDENT set we parse once, reuse the Map, apply only the delta.
const _residentReserves = new Map(); // name -> Map(key -> {r0,r1})  (block tracked separately)
const _residentResBlock = new Map(); // name -> last-applied block
async function getV2Reserves(pools, ctx, cacheKey) {
  const name = 'v2res_' + cacheKey;
  const RESIDENT = !!process.env.TVL_RESIDENT && !process.env.TVL_NO_CACHE;
  const addrToKey = getAddrToKey(cacheKey, pools);
  let res, fromBlock = null;
  if (RESIDENT && _residentReserves.has(name)) {           // reuse in-memory Map, no parse
    res = _residentReserves.get(name); fromBlock = _residentResBlock.get(name);
  } else {                                                  // build from file cache (first call) or empty
    res = new Map();
    const cache = process.env.TVL_NO_CACHE ? null : loadDisc(name);
    if (cache && cache.block != null && cache.res) {
      for (const [addr, v] of Object.entries(cache.res)) { const k = addrToKey.get(addr); if (k) { const c = v.indexOf(','); res.set(k, { r0: BigInt(v.slice(0, c)), r1: BigInt(v.slice(c + 1)) }); } }
      fromBlock = cache.block;
    }
  }
  if (fromBlock != null && fromBlock < BLOCK) {             // apply Sync delta (shared getLogs, memoized)
    const logs = await deltaLogs([SYNC_TOPIC], fromBlock, BLOCK);
    for (const l of logs) { const k = addrToKey.get(l.address.toLowerCase()); if (!k) continue; const d = l.data; res.set(k, { r0: BigInt('0x' + d.slice(2, 66)) & M112, r1: BigInt('0x' + d.slice(66, 130)) & M112 }); }
  }
  const needFull = pools.filter(p => !res.has(p.key));      // pools new since the cache → full read
  if (needFull.length) {
    const factory = (ADAPTERS.find(x => x.key === cacheKey) || {}).factory;
    const L = factory ? await v2Layout(factory) : { resSlot: true };
    if (L.resSlot) // reserves at storage slot 8 (verified) → getStorageAt, no EVM
      await pMap(chunk(needFull, TUNE.tvlBatch), async b => { const r = await batchStorage(b.map(p => ({ to: p.address, slot: '0x8' }))); b.forEach((p, k) => { const x = r[k]; if (!x || x.length < 66) return; const s = BigInt(x); res.set(p.key, { r0: s & M112, r1: (s >> 112n) & M112 }); }); }, TUNE.tvlConc);
    else // non-standard layout → universal getReserves() eth_call
      await pMap(chunk(needFull, TUNE.tvlBatch), async b => { const r = await batchCall(b.map(p => ({ to: p.address, data: SEL.getReserves }))); b.forEach((p, k) => { const x = r[k]; if (!x || x.length < 130) return; res.set(p.key, { r0: BigInt('0x' + x.slice(2, 66)) & M112, r1: BigInt('0x' + x.slice(66, 130)) & M112 }); }); }, TUNE.tvlConc);
  }
  if (RESIDENT) { _residentReserves.set(name, res); _residentResBlock.set(name, BLOCK); } // update resident; skip 33MB re-write
  else if (!process.env.TVL_NO_SAVE) { const obj = {}; for (const p of pools) { const rr = res.get(p.key); if (rr) obj[p.address.toLowerCase()] = rr.r0.toString() + ',' + rr.r1.toString(); } saveDisc(name, { block: BLOCK, res: obj }); }
  return res;
}

// V2 fast TVL: constant-product pools are balanced (value0 == value1), so value via
// the ANCHOR side ×2 (exact) — needs only anchor decimals (known). Token decimals are
// read ONLY for the ~1.4% token-token pools, not all 505k tokens. (opt#2)
async function computeTvlV2Fast(pools, ctx, cacheKey = 'default') {
  const DBG = process.env.DEBUG_TVL; const { decCache, ethUsd } = ctx;
  const ANCH = new Map(); for (const [addr, price] of ctx.anchors.prices) ANCH.set(addr.toLowerCase(), { price, dec: decCache.get(addr.toLowerCase()) ?? 18 });
  const TH = THRESHOLD_USD;
  // token-token tokens (topology — no reads)
  const ttTokens = getTtTokens(cacheKey, pools, ANCH);
  // reserves RAW — incremental via Sync events on warm start (opt#10)
  let t0 = Date.now();
  const res = await getV2Reserves(pools, ctx, cacheKey);
  if (DBG) console.error(`    [tvl] reserves ${res.size} ${((Date.now()-t0)/1000).toFixed(1)}s`); t0 = Date.now();
  // decimals ONLY for token-token tokens
  const ttArr = [...ttTokens].filter(t => !decCache.has(t));
  await pMap(chunk(ttArr, TUNE.tvlBatch), async b => { const r = await batchCall(b.map(t=>({to:t,data:SEL.decimals}))); b.forEach((t,k)=>{if(!r[k])return; let d;try{d=Number(BigInt(r[k]));}catch{return;} if(d>0&&d<=36)decCache.set(t,d);}); }, TUNE.tvlConc); // only cache SUCCESSFUL reads
  if (DBG) console.error(`    [tvl] decimals ${ttArr.length} (tt only) ${((Date.now()-t0)/1000).toFixed(1)}s`);
  // pass: anchor-paired value (×2) + collect token-token price basis
  let tval = Date.now();
  const survivors = []; let computable = 0; const basis = new Map(); const ttPools = [];
  for (const p of pools) {
    const rr = res.get(p.key); if (!rr) continue;
    const a = p.token0.toLowerCase(), b = p.token1.toLowerCase(); const A0 = ANCH.get(a), A1 = ANCH.get(b);
    if (A0 || A1) {
      const an = A0 || A1, anchorRaw = A0 ? rr.r0 : rr.r1, otherTok = A0 ? b : a, otherRaw = A0 ? rr.r1 : rr.r0;
      const anchorValEth = Number(anchorRaw) / 10 ** an.dec * an.price;
      computable++; if (anchorValEth * 2 * ethUsd >= TH) survivors.push(p);
      if (ttTokens.has(otherTok)) { const e = basis.get(otherTok); if (!e || anchorValEth > e.av) basis.set(otherTok, { av: anchorValEth, traw: otherRaw }); }
    } else ttPools.push(p);
  }
  // derive token-token token prices from their deepest anchor pool, value tt pools
  const ttPrice = new Map();
  for (const [tok, e] of basis) { const f = Number(e.traw) / 10 ** (decCache.get(tok) ?? 18); if (f > 0) ttPrice.set(tok, e.av / f); }
  for (const p of ttPools) {
    const rr = res.get(p.key); if (!rr) continue; const a = p.token0.toLowerCase(), b = p.token1.toLowerCase();
    const p0 = ttPrice.get(a), p1 = ttPrice.get(b); let v = 0, sides = 0;
    if (p0 != null) { v += p0 * Number(rr.r0) / 10 ** (decCache.get(a) ?? 18); sides++; }
    if (p1 != null) { v += p1 * Number(rr.r1) / 10 ** (decCache.get(b) ?? 18); sides++; }
    if (sides > 0) { computable++; const pv = sides === 2 ? v : 2 * v; if (pv * ethUsd >= TH) survivors.push(p); }
  }
  if (DBG) console.error(`    [tvl] valuation ${pools.length} pools ${((Date.now()-tval)/1000).toFixed(2)}s`);
  return { computable, survivors, pricedTokens: ANCH.size + ttPrice.size };
}

// ---- WARM ----
// opt#11: a V2 pool is "warm" the instant we hold its reserves (resident from TVL) — the
// quote is a local constant-product computation, no RPC. Verified bit-exact against
// dex-lib quoteSpecificPool for every 0.3%-fee fork (UniV2/Sushi/Shiba/Verse/DefiSwap:
// 0 mismatches). Forks with a different/unknown fee (Supernova) and all V3 fall back to
// dex-lib. This makes the resident universe self-contained for the bulk of survivors.
const V2_FEE = new Map([['UniswapV2', [997n, 1000n]], ['SushiSwap', [997n, 1000n]], ['ShibaSwap', [997n, 1000n]], ['Verse', [997n, 1000n]], ['DefiSwap', [997n, 1000n]]]);
export async function warmSurvivors(survivors, key, pricing, ctx) {
  const { decCache } = ctx; const decOf = t => decCache.get(t.toLowerCase()) ?? 18;
  let ok = 0, fail = 0;
  if (V2_FEE.has(key)) { // local constant-product warm from resident reserves
    const [num, den] = V2_FEE.get(key);
    const res = (loadDisc('v2res_' + key) || {}).res || {};
    for (const p of survivors) {
      const rc = res[p.address.toLowerCase()]; if (!rc) { fail++; continue; }
      const ci = rc.indexOf(','); const r0 = BigInt(rc.slice(0, ci)), r1 = BigInt(rc.slice(ci + 1));
      const amountIn = 10n ** BigInt(decOf(p.token0));
      const out = (r0 > 0n && r1 > 0n) ? (amountIn * num * r1) / (r0 * den + amountIn * num) : 0n;
      if (out > 0n) ok++; else fail++;
    }
    return { ok, fail };
  }
  // opt#16: incremental warm. A survivor stays warm (its dex-lib state resident) unless its
  // pool state changes; quote a survivor only if it's NEW or emitted a state event since the
  // last warm — reuse the cached ok/fail otherwise. Same block → re-warm nothing. Models a
  // long-lived resident dex-lib that self-maintains via log subscriptions.
  const name = 'warm_' + key;
  let cache = process.env.WARM_NO_CACHE ? null : loadDisc(name);
  if (cache && cache.block != null && (BLOCK - cache.block) > V3_BAL_MAXAGE) cache = null; // periodic full re-warm
  const okMap = new Map();
  let toWarm = survivors;
  if (cache && cache.block != null && cache.ok) {
    for (const [a, o] of Object.entries(cache.ok)) okMap.set(a, o);
    const redo = new Set(survivors.filter(p => !okMap.has(p.address.toLowerCase())).map(p => p.address.toLowerCase())); // new survivors
    if (cache.block < BLOCK) {
      const ranges = []; for (let f = cache.block + 1; f <= BLOCK; f += TUNE.v3LogChunk) ranges.push([f, Math.min(f + TUNE.v3LogChunk - 1, BLOCK)]);
      const chunks = await pMap(ranges, ([fr, to]) => rpc('eth_getLogs', [{ topics: [V3_BAL_EVENTS], fromBlock: '0x' + fr.toString(16), toBlock: '0x' + to.toString(16) }]), TUNE.v3LogConc);
      const here = new Set(survivors.map(p => p.address.toLowerCase()));
      for (const logs of chunks) for (const l of logs) { const a = l.address.toLowerCase(); if (here.has(a)) redo.add(a); }
    }
    toWarm = survivors.filter(p => redo.has(p.address.toLowerCase()));
  }
  await pMap(toWarm, async p => { // V3 + unknown-fee forks → dex-lib
    try {
      const q = await pricing.quoteSpecificPool({ chain:'mainnet', srcToken:{address:p.token0,decimals:decOf(p.token0)}, destToken:{address:p.token1,decimals:decOf(p.token1)}, amounts:[0n, 10n**BigInt(decOf(p.token0))], blockNumber: BLOCK, poolAddress: p.address, dexKeys:[key] });
      okMap.set(p.address.toLowerCase(), q.some(x => Array.isArray(x.prices) && x.prices.length === 2 && BigInt(x.prices[1]||0) > 0n));
    } catch { okMap.set(p.address.toLowerCase(), false); }
  }, 16);
  for (const p of survivors) { if (okMap.get(p.address.toLowerCase())) ok++; else fail++; }
  if (!process.env.WARM_NO_SAVE) { const obj = {}; for (const p of survivors) obj[p.address.toLowerCase()] = okMap.get(p.address.toLowerCase()) || false; saveDisc(name, { block: BLOCK, ok: obj }); }
  return { ok, fail };
}
