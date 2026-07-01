// Historical quote-series prototype:
//   warm@B0 (dex-lib resident) → per interval (+INTERVAL blocks): advanceTo (refresh via
//   log processing) + BF-PFW route WETH→USDC at size on the resident graph → emit (block,rate).
// Measures end-to-end throughput (intervals/sec) and the refresh vs quote breakdown.
import 'dotenv/config';
process.on('unhandledRejection', () => {});
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import { buildResidentUniverse } from './shared/residentUniverse.mjs';

const B0 = 25428624;
const INTERVAL = Number(process.argv[2] || 10);
const K = Number(process.argv[3] || 20);        // number of intervals
const PAIRS = Number(process.argv[4] || 100);
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';

const U = await buildResidentUniverse({ block: B0, samplePairs: PAIRS });
const dec = t => U.ctx.decCache.get(t.toLowerCase()) ?? 18;
async function pMap(items, fn, c) { let i = 0; const out = []; await Promise.all(Array.from({ length: c }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } })); return out; }

// graph nodes/edges from resident pairs (both directions)
const nodes = [...new Set(U.pairs.flatMap(p => [p.token0.toLowerCase(), p.token1.toLowerCase()]))];
const directed = U.pairs.flatMap(p => [[p.token0, p.token1], [p.token1, p.token0]]);
console.log(`graph: ${nodes.length} tokens, ${directed.length} directed edges (${U.pairs.length} pairs); WETH in graph=${nodes.includes(WETH)} USDC=${nodes.includes(USDC)}`);

// BF-PFW: quote every edge at 1 unit input (resident), weight = -log(rate); Bellman-Ford.
async function routeRate(atBlock) {
  const edges = (await pMap(directed, async ([a, b]) => {
    try { const ps = await U.quote(U.tok(a), U.tok(b), [0n, 10n ** BigInt(dec(a))], atBlock); const best = ps.length ? Math.max(...ps.map(p => Number(p.prices[1] || 0))) : 0; return best > 0 ? { from: a.toLowerCase(), to: b.toLowerCase(), w: -Math.log(best / 10 ** dec(b)) } : null; } catch { return null; }
  }, 16)).filter(Boolean);
  const dist = new Map(nodes.map(n => [n, Infinity])); dist.set(WETH, 0);
  for (let i = 0; i < nodes.length - 1; i++) { let ch = false; for (const e of edges) { const du = dist.get(e.from); if (du < Infinity && du + e.w < dist.get(e.to)) { dist.set(e.to, du + e.w); ch = true; } } if (!ch) break; }
  // sane anchor: correct direct best-pool rate at the real size (1 WETH)
  const dps = await U.quote(U.tok(WETH), U.tok(USDC), [0n, 10n ** BigInt(dec(WETH))], atBlock);
  const direct = dps.length ? Math.max(...dps.map(p => Number(p.prices[1] || 0))) / 1e6 : 0;
  return { rate: direct, bfRaw: Math.exp(-dist.get(USDC)), edges: edges.length };
}

console.log(`\nseries: warm@B0=${B0}, step ${INTERVAL} blocks × ${K} intervals\n`);
console.log('block      | refresh | quote+BF | logs  | rate WETH->USDC');
let tRef = 0, tQ = 0, totLogs = 0;
const t0 = Date.now();
for (let i = 1; i <= K; i++) {
  const B = B0 + i * INTERVAL;
  let t = Date.now(); const adv = await U.advanceTo(B); const rMs = Date.now() - t; tRef += rMs; totLogs += adv.logs;
  t = Date.now(); const { rate, edges } = await routeRate(B); const qMs = Date.now() - t; tQ += qMs;
  if (i <= 5 || i === K) console.log(`${B} | ${(rMs/1000).toFixed(2)}s   | ${(qMs/1000).toFixed(2)}s   | ${String(adv.logs).padStart(5)} | ${rate.toFixed(3)}`);
}
const total = (Date.now() - t0) / 1000;
console.log(`\n${K} intervals (${K*INTERVAL} blocks) in ${total.toFixed(1)}s = ${(K/total).toFixed(2)} intervals/s`);
console.log(`  avg refresh ${(tRef/K/1000).toFixed(2)}s/interval, avg quote+BF ${(tQ/K/1000).toFixed(2)}s/interval, ${totLogs} logs total`);
process.exit(0);
