// Fast resident pipeline v2: hand-rolled calldata + JSON-RPC batch (NO ethers on the
// hot path → no aggregate3 ABI encoding) + 32-way concurrency. Re-times UniV2.
import 'dotenv/config';
import { ethers } from 'ethers';
import { buildAnchors, pricesFromBalances, poolValueEth, ANCHORS } from './shared/ethPricing.js';

const BLOCK = 25428624, BLOCK_HEX = '0x' + BLOCK.toString(16), THRESHOLD_USD = 10000;
const A = { key: 'UniswapV2', factory: '0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f' };
const RPC = process.env.RPC_URL_MAINNET;

// hand-rolled selectors (no ethers encode on the hot path)
const SEL = { allPairsLength:'0x574f2ba3', allPairs:'0x1e3dd18b', token0:'0x0dfe1681', token1:'0xd21220a7', getReserves:'0x0902f1ac', decimals:'0x313ce567' };
const u256 = n => BigInt(n).toString(16).padStart(64, '0');
const addrOf = ret => (ret && ret.length >= 66) ? '0x' + ret.slice(26, 66) : null;

// JSON-RPC batch of eth_calls — one HTTP request, N tiny calls, native JSON only
async function batchCall(calls) {
  const body = calls.map((c, i) => ({ jsonrpc: '2.0', id: i, method: 'eth_call', params: [{ to: c.to, data: c.data }, BLOCK_HEX] }));
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  const out = new Array(calls.length);
  for (const it of j) out[it.id] = it.error ? null : it.result;
  return out;
}
async function pMap(items, fn, conc) { const out = new Array(items.length); let i = 0; await Promise.all(Array.from({ length: conc }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } })); return out; }
const chunk = (arr, n) => { const o = []; for (let i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; };

const provider = new ethers.JsonRpcProvider(RPC);
const decCache = new Map(); Object.entries({ [ANCHORS.WETH]:18,[ANCHORS.USDC]:6,[ANCHORS.USDT]:6,[ANCHORS.DAI]:18,[ANCHORS.WBTC]:8 }).forEach(([a,d])=>decCache.set(a.toLowerCase(),d));
const BATCH = 800, CONC = 32;

// ---- Stage 1: discover (allPairsLength → allPairs → token0/token1), batched ----
async function discover() {
  const t0 = Date.now();
  const lenRet = (await batchCall([{ to: A.factory, data: SEL.allPairsLength }]))[0];
  const N = Number(BigInt(lenRet));
  const idx = Array.from({ length: N }, (_, i) => i);
  const addrParts = await pMap(chunk(idx, BATCH), async b => {
    const res = await batchCall(b.map(j => ({ to: A.factory, data: SEL.allPairs + u256(j) })));
    return res.map(addrOf);
  }, CONC);
  const addrs = addrParts.flat().filter(Boolean);
  const poolParts = await pMap(chunk(addrs, BATCH / 2), async b => {
    const calls = []; for (const p of b) { calls.push({ to: p, data: SEL.token0 }); calls.push({ to: p, data: SEL.token1 }); }
    const res = await batchCall(calls); const out = [];
    b.forEach((p, k) => { const t0 = addrOf(res[2 * k]), t1 = addrOf(res[2 * k + 1]); if (t0 && t1) out.push({ token0: t0, token1: t1, address: p, key: p }); });
    return out;
  }, CONC);
  return { pools: poolParts.flat(), secs: (Date.now() - t0) / 1000, calls: N + addrs.length * 2 };
}

// ---- Stage 2: TVL via getReserves (1 read/pair) + decimals, batched ----
async function computeTvl(pools, anchors, ethUsd) {
  const t0 = Date.now();
  const need = [...new Set(pools.flatMap(p => [p.token0, p.token1]).map(t => t.toLowerCase()).filter(t => !decCache.has(t)))];
  await pMap(chunk(need, BATCH), async b => {
    const res = await batchCall(b.map(t => ({ to: t, data: SEL.decimals })));
    b.forEach((t, k) => { let d = 18; if (res[k]) { try { d = Number(BigInt(res[k])); } catch {} } decCache.set(t, d > 0 && d <= 36 ? d : 18); });
  }, CONC);
  const bal = new Map();
  await pMap(chunk(pools, BATCH), async b => {
    const res = await batchCall(b.map(p => ({ to: p.address, data: SEL.getReserves })));
    b.forEach((p, k) => { const r = res[k]; if (!r || r.length < 130) return;
      const r0 = BigInt('0x' + r.slice(2, 66)), r1 = BigInt('0x' + r.slice(66, 130));
      bal.set(p.key, { b0: Number(r0) / 10 ** (decCache.get(p.token0.toLowerCase()) ?? 18), b1: Number(r1) / 10 ** (decCache.get(p.token1.toLowerCase()) ?? 18) }); });
  }, CONC);
  const prices = pricesFromBalances({ pools, bal, anchors });
  let computable = 0; const tvls = new Map();
  for (const p of pools) { const b = bal.get(p.key); if (!b) continue; const v = poolValueEth({ token0: p.token0, token1: p.token1, bal0: b.b0, bal1: b.b1, prices }); if (v != null) { computable++; tvls.set(p.key, v * ethUsd); } }
  return { computable, tvls, secs: (Date.now() - t0) / 1000, reservesRead: bal.size };
}

const anchors = await buildAnchors({ provider, block: BLOCK });
console.log(`FAST v2 (hand-rolled + JSON-RPC batch) @ block ${BLOCK}, ethUsd=$${anchors.ethUsd.toFixed(0)}\n`);
const s1 = await discover();
console.log(`[1 discover] ${s1.pools.length.toLocaleString()} pairs, ${s1.calls.toLocaleString()} eth_calls in ${s1.secs.toFixed(1)}s   (old: 415s)`);
const s2 = await computeTvl(s1.pools, anchors, anchors.ethUsd);
const above = s1.pools.filter(p => (s2.tvls.get(p.key) || 0) >= THRESHOLD_USD).length;
console.log(`[2 TVL]      ${s2.computable.toLocaleString()} computable (${(s2.computable/s1.pools.length*100).toFixed(1)}%), ${s2.reservesRead.toLocaleString()} getReserves in ${s2.secs.toFixed(1)}s   (old: 634s)`);
console.log(`[3 filter]   ${above.toLocaleString()} pools ≥ $${THRESHOLD_USD.toLocaleString()} (${(above/s1.pools.length*100).toFixed(2)}%)`);
console.log(`\nTOTAL disc+TVL: ${(s1.secs + s2.secs).toFixed(1)}s   (old: 1049s ≈ 17.5 min)`);
process.exit(0);
