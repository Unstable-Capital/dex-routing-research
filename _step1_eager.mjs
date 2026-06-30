// Step 1 — eager side. For one block: time each adapter's initializePricing
// SEQUENTIALLY, classify eager(loads pools)/bootstrap-only(lazy), and best-effort
// count loaded pools. No connector/pair list is used anywhere.
import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;
import { createPricingSystem } from './shared/pricingHelperWrapper.js';

const pricing = await createPricingSystem({ mainnet: process.env.RPC_URL_MAINNET, base: process.env.RPC_URL_BASE });
const sys = pricing.systems.mainnet;
const bn = await sys.helper.provider.getBlockNumber();
console.log(`BLOCK ${bn}\n`);

// best-effort: find pool-holding containers on a dex instance and count them
function countPools(dex) {
  const tryLen = v => {
    if (!v) return null;
    if (Array.isArray(v)) return v.length;
    if (v instanceof Map) return v.size;
    if (v instanceof Set) return v.size;
    if (typeof v === 'object') { const k = Object.keys(v); return k.length ? k.length : null; }
    return null;
  };
  const cands = [];
  for (const path of [
    'eventPools.allPools', 'eventPools.pools', 'eventPools', 'poolManager.pools',
    'pools', 'allPools', '_pools', 'poolsMap', 'eventPoolsMap', 'poolStateMap',
    'pairs', 'factory.pools', 'poolManager',
  ]) {
    let v = dex;
    for (const p of path.split('.')) { v = v?.[p]; if (v == null) break; }
    const n = tryLen(v);
    if (n != null && n > 0) cands.push(`${path}=${n}`);
  }
  return cands.length ? cands.join(' ') : '?';
}

const keys = sys.allKeys;
const rows = [];
for (const key of keys) {
  const dex = sys.svc.getDexByKey(key);
  if (!dex || typeof dex.initializePricing !== 'function') { rows.push({ key, ms: 0, kind: 'no-init', pools: '-' }); continue; }
  const t0 = Date.now();
  let err = null;
  try {
    await Promise.race([
      dex.initializePricing(bn),
      new Promise((_, r) => setTimeout(() => r(new Error('timeout')), 90000)),
    ]);
  } catch (e) { err = (e.message || String(e)).slice(0, 50); }
  const ms = Date.now() - t0;
  const pools = countPools(dex);
  rows.push({ key, ms, kind: err ? `ERR:${err}` : (pools !== '?' ? 'eager?' : 'bootstrap?'), pools });
}

rows.sort((a, b) => b.ms - a.ms);
console.log('protocol'.padEnd(26) + 'init(ms)'.padStart(9) + '  pools-loaded (best-effort introspection)');
console.log('-'.repeat(80));
for (const r of rows) {
  console.log(r.key.padEnd(26) + String(r.ms).padStart(9) + `  ${r.kind === 'no-init' ? '(no initializePricing)' : r.pools}`);
}
const tot = rows.reduce((s, r) => s + r.ms, 0);
console.log(`\ntotal sequential init: ${(tot/1000).toFixed(1)}s across ${rows.length} adapters`);
console.log(`adapters with >0 loaded pools (eager): ${rows.filter(r=>r.pools!=='?'&&r.pools!=='-').length}`);
console.log(`adapters that loaded NOTHING at init (lazy/bootstrap): ${rows.filter(r=>r.pools==='?').length}`);
process.exit(0);
