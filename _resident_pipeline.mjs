// Resident-universe pipeline per lazy adapter, 4 stages with metrics:
//   1 discover   : enumerate pools from factory events (PairCreated/PoolCreated)
//   2 tvl-comp   : balanceOf multicall (both sides) + balance-ratio pricing → TVL
//   3 tvl-filter : TVL >= threshold
//   4 warm       : load+price each survivor via dex-lib (queriable warm state) + RAM
// Records one JSON line per adapter to RESULTS for resident-graph startup analysis.
import 'dotenv/config';
// background RFQ pollers (Hashflow/Swaap/Native) throw unhandled rejections that
// otherwise crash the long-running process — swallow them.
process.on('unhandledRejection', (e) => console.error('[swallowed]', (e?.message || String(e)).slice(0, 80)));
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import { ethers } from 'ethers';
import fs from 'fs';
import { createPricingSystem } from './shared/pricingHelperWrapper.js';
import { buildAnchors, pricesFromBalances, poolValueEth, ANCHORS } from './shared/ethPricing.js';

const BLOCK = 25428624, THRESHOLD_USD = 10000;
const RESULTS = '/tmp/resident_universe_metrics.jsonl';
const PAIR_CREATED = '0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9'; // V2
const rss = () => { if (global.gc) global.gc(); return process.memoryUsage().rss; };

// batch of 5 — most common lazy type (UniV2-family, PairCreated). small→large so the
// pipeline is validated on a cheap fork before UniswapV2's ~300k-pair grind.
const BATCH = [
  { key: 'Verse',     factory: '0xee3e9e46e34a27dc755a63e2849c9913ee1a06e2', start: 14000000 },
  { key: 'DefiSwap',  factory: '0x9deb29c9a4c7a88a3c0257393b7f3335338d9a9d', start: 12000000 },
  { key: 'ShibaSwap', factory: '0x115934131916c8b277dd010ee02de363c09d037c', start: 12700000 },
  { key: 'SushiSwap', factory: '0xc0aee478e3658e2610c5f7a4a2e1777ce9e4f2ac', start: 10750000 },
  { key: 'UniswapV2', factory: '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f', start: 10000000 },
];

const RPC = process.env.RPC_URL_MAINNET;
let rpcId = 1;
async function rpc(method, params) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
  return j.result;
}
const provider = new ethers.JsonRpcProvider(RPC);
const MC3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const mcIface = new ethers.Interface(['function aggregate3((address target,bool allowFailure,bytes callData)[] calls) view returns ((bool success,bytes returnData)[])']);
const erc = new ethers.Interface(['function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)']);
async function multicall(calls) {
  const r = await provider.call({ to: MC3, data: mcIface.encodeFunctionData('aggregate3', [calls]) }, BLOCK);
  return mcIface.decodeFunctionResult('aggregate3', r)[0];
}

const anchorPrices = null; // set in main
const decCache = new Map(); // token -> decimals (shared across adapters)
Object.entries({ [ANCHORS.WETH]: 18, [ANCHORS.USDC]: 6, [ANCHORS.USDT]: 6, [ANCHORS.DAI]: 18, [ANCHORS.WBTC]: 8 })
  .forEach(([a, d]) => decCache.set(a.toLowerCase(), d));

// ---- Stage 1: discover (UniV2-family via on-chain allPairs — multicalls, NOT getLogs,
// because this node's getLogs is pathologically slow but multicalls are fast) ----
const facIface = new ethers.Interface(['function allPairsLength() view returns (uint256)', 'function allPairs(uint256) view returns (address)']);
const pairIface = new ethers.Interface(['function token0() view returns (address)', 'function token1() view returns (address)']);
async function discover(a, head) {
  const cacheFile = `/tmp/pools_${a.key}_${head}.json`;
  if (fs.existsSync(cacheFile)) {
    const d = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    return { pools: d.pools, secs: d.secs ?? 0, queries: d.queries ?? 0, cached: true };
  }
  const t0 = Date.now(); let queries = 0;
  const lenRaw = await provider.call({ to: a.factory, data: facIface.encodeFunctionData('allPairsLength') }, head); queries++;
  const N = Number(facIface.decodeFunctionResult('allPairsLength', lenRaw)[0]);
  const addrs = new Array(N);
  for (let i = 0; i < N; i += 800) {
    const idx = []; for (let j = i; j < Math.min(i + 800, N); j++) idx.push(j);
    const res = await multicall(idx.map(j => ({ target: a.factory, allowFailure: true, callData: facIface.encodeFunctionData('allPairs', [j]) }))); queries++;
    idx.forEach((j, k) => { if (res[k].success && res[k].returnData !== '0x') addrs[j] = '0x' + res[k].returnData.slice(26); });
  }
  const valid = addrs.filter(Boolean);
  const pools = [];
  for (let i = 0; i < valid.length; i += 400) {
    const batch = valid.slice(i, i + 400);
    const calls = []; for (const p of batch) { calls.push({ target: p, allowFailure: true, callData: pairIface.encodeFunctionData('token0') }); calls.push({ target: p, allowFailure: true, callData: pairIface.encodeFunctionData('token1') }); }
    const res = await multicall(calls); queries++;
    batch.forEach((p, k) => {
      const r0 = res[2 * k], r1 = res[2 * k + 1];
      if (r0.success && r1.success && r0.returnData !== '0x' && r1.returnData !== '0x')
        pools.push({ token0: '0x' + r0.returnData.slice(26), token1: '0x' + r1.returnData.slice(26), address: p, key: p });
    });
  }
  const secs = (Date.now() - t0) / 1000;
  fs.writeFileSync(cacheFile, JSON.stringify({ pools, secs, queries, totalPairs: N }));
  return { pools, secs, queries, totalPairs: N, cached: false };
}

// ---- Stage 2: TVL computable (balances + balance-ratio pricing) ----
async function computeTvl(pools, anchors, ethUsd) {
  const t0 = Date.now();
  // 2a. decimals for unique tokens not cached
  const need = new Set();
  for (const p of pools) { for (const t of [p.token0, p.token1]) if (!decCache.has(t.toLowerCase())) need.add(t.toLowerCase()); }
  const needArr = [...need];
  for (let i = 0; i < needArr.length; i += 600) {
    const batch = needArr.slice(i, i + 600);
    let res; try { res = await multicall(batch.map(t => ({ target: t, allowFailure: true, callData: erc.encodeFunctionData('decimals') }))); } catch { batch.forEach(t => decCache.set(t, 18)); continue; }
    batch.forEach((t, j) => { let d = 18; if (res[j].success && res[j].returnData !== '0x') { try { d = Number(BigInt(res[j].returnData)); } catch {} } decCache.set(t, d > 0 && d <= 36 ? d : 18); });
  }
  // 2b. balanceOf both sides
  const bal = new Map();
  const flat = []; for (const p of pools) { flat.push([p.address, p.token0, p, 0]); flat.push([p.address, p.token1, p, 1]); }
  for (let i = 0; i < flat.length; i += 500) {
    const batch = flat.slice(i, i + 500);
    let res; try { res = await multicall(batch.map(([pool, tok]) => ({ target: tok, allowFailure: true, callData: erc.encodeFunctionData('balanceOf', [pool]) }))); }
    catch { continue; }
    for (let j = 0; j < batch.length; j++) {
      const [pool, tok, p, side] = batch[j]; const rr = res[j];
      let raw = 0n; if (rr.success && rr.returnData !== '0x') { try { raw = BigInt(rr.returnData); } catch {} }
      const f = Number(raw) / 10 ** (decCache.get(tok.toLowerCase()) ?? 18);
      const cur = bal.get(p.key) || { b0: 0, b1: 0 }; if (side === 0) cur.b0 = f; else cur.b1 = f; bal.set(p.key, cur);
    }
  }
  // 2c. balance-ratio pricing + TVL
  const prices = pricesFromBalances({ pools, bal, anchors });
  let computable = 0; const tvls = new Map();
  for (const p of pools) {
    const b = bal.get(p.key); if (!b) continue;
    const v = poolValueEth({ token0: p.token0, token1: p.token1, bal0: b.b0, bal1: b.b1, prices });
    if (v != null) { computable++; tvls.set(p.key, v * ethUsd); } // ETH→USD
  }
  return { computable, tvls, secs: (Date.now() - t0) / 1000, pricedTokens: [...prices.values()].filter(x => x != null).length };
}

// ---- Stage 4: warm (queriable state) via dex-lib, protocol-agnostic ----
async function warm(survivors, key, pricing) {
  const t0 = Date.now(); const r0 = rss(); let ok = 0, fail = 0;
  for (const p of survivors) {
    try {
      const q = await pricing.quoteSpecificPool({ chain: 'mainnet',
        srcToken: { address: p.token0, decimals: decCache.get(p.token0.toLowerCase()) ?? 18 },
        destToken: { address: p.token1, decimals: decCache.get(p.token1.toLowerCase()) ?? 18 },
        amounts: [0n, 10n ** BigInt(decCache.get(p.token0.toLowerCase()) ?? 18)], blockNumber: BLOCK,
        poolAddress: p.address, dexKeys: [key] });
      if (q.some(x => Array.isArray(x.prices) && x.prices.length === 2 && BigInt(x.prices[1] || 0) > 0n)) ok++; else fail++;
    } catch { fail++; }
  }
  return { ok, fail, secs: (Date.now() - t0) / 1000, ramMB: (rss() - r0) / 1024 / 1024 };
}

// ---- main ----
const pricing = await createPricingSystem({ mainnet: process.env.RPC_URL_MAINNET });
await pricing.initAll({ chain: 'mainnet' });
const anchors = await buildAnchors({ provider, block: BLOCK });
const ethUsd = anchors.ethUsd;
const head = BLOCK;
console.log(`pipeline @ block ${head}, threshold $${THRESHOLD_USD}, ethUsd=$${ethUsd.toFixed(0)}\n`);

for (const a of BATCH) {
  const rec = { adapter: a.key, factory: a.factory, block: head, threshold_usd: THRESHOLD_USD, ts_stamp: 'pending' };
  try {
    const s1 = await discover(a, head);
    rec.discover = { pools: s1.pools.length, secs: +s1.secs.toFixed(1), secPerPool: +(s1.secs / Math.max(1, s1.pools.length) * 1000).toFixed(3) + 'ms', queries: s1.queries, cached: s1.cached };
    const s2 = await computeTvl(s1.pools, anchors, ethUsd);
    rec.tvl_computable = { pools: s2.computable, pctOfDiscovered: +(s2.computable / Math.max(1, s1.pools.length) * 100).toFixed(1), secs: +s2.secs.toFixed(1), secPerPool: +(s2.secs / Math.max(1, s1.pools.length) * 1000).toFixed(3) + 'ms', pricedTokens: s2.pricedTokens };
    const survivors = s1.pools.filter(p => (s2.tvls.get(p.key) || 0) >= THRESHOLD_USD);
    rec.tvl_above_threshold = { pools: survivors.length, pctOfDiscovered: +(survivors.length / Math.max(1, s1.pools.length) * 100).toFixed(2) };
    const s4 = await warm(survivors, a.key, pricing);
    rec.warm = { queriable: s4.ok, failed: s4.fail, secs: +s4.secs.toFixed(1), secPerPool: +(s4.secs / Math.max(1, survivors.length) * 1000).toFixed(1) + 'ms', ramMB: +s4.ramMB.toFixed(1), kbPerPool: +(s4.ramMB * 1024 / Math.max(1, s4.ok)).toFixed(1) };
    rec.ok = true;
  } catch (e) { rec.ok = false; rec.error = (e.message || String(e)).slice(0, 200); }
  fs.appendFileSync(RESULTS, JSON.stringify(rec) + '\n');
  console.log(`[${a.key}] ` + JSON.stringify({ discover: rec.discover, tvl_computable: rec.tvl_computable, above: rec.tvl_above_threshold, warm: rec.warm, error: rec.error }));
}
console.log(`\nBATCH OF 5 DONE → records appended to ${RESULTS}`);
process.exit(0);
