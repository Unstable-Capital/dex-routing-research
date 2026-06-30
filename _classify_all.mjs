// Definitive classification of every mainnet adapter into:
//   EAGER          — loads pools at initializePricing (already resident)
//   LAZY-AMM       — loaded nothing, but HAS a factory/pool-registry → enumerable
//   STATELESS/RFQ  — no pools to enumerate (1:1 wrappers, converters, RFQ off-chain)
import 'dotenv/config';
process.on('unhandledRejection', () => {});
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import { createPricingSystem } from './shared/pricingHelperWrapper.js';

const pricing = await createPricingSystem({ mainnet: process.env.RPC_URL_MAINNET });
const sys = pricing.systems.mainnet;
const status = await pricing.initAll({ chain: 'mainnet' });

function countPools(dex) {
  const len = v => v == null ? null : Array.isArray(v) ? v.length : v instanceof Map || v instanceof Set ? v.size : (typeof v === 'object' ? Object.keys(v).length || null : null);
  for (const path of ['eventPools.allPools','eventPools.pools','eventPools','poolManager.pools','pools','allPools','_pools','pairs']) {
    let v = dex; for (const p of path.split('.')) { v = v?.[p]; if (v == null) break; }
    const n = len(v); if (n && n > 0) return n;
  } return 0;
}
function hasFactory(dex) {
  const seen = new Set(); let found = null;
  const scan = (o, d) => { if (!o || typeof o !== 'object' || d > 3 || seen.has(o)) return; seen.add(o);
    for (const k of Object.keys(o)) { let v; try { v = o[k]; } catch { continue; }
      if (typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v) && /factory|deployer/i.test(k)) found = found || v.toLowerCase();
      if (v && typeof v === 'object' && d < 3) scan(v, d + 1); } };
  scan(dex, 0); return found;
}

const eager = [], lazyAmm = [], stateless = [];
for (const key of sys.allKeys) {
  const dex = sys.svc.getDexByKey(key); if (!dex) continue;
  const pools = countPools(dex), fac = hasFactory(dex);
  if (pools > 0) eager.push(`${key}(${pools})`);
  else if (fac) lazyAmm.push(key);
  else stateless.push(key);
}
console.log(`\n=== ${sys.allKeys.length} mainnet adapters ===`);
console.log(`\nEAGER (loaded pools at init, already resident) — ${eager.length}:\n  ${eager.join(', ')}`);
console.log(`\nLAZY-AMM (no init load, but has factory → ENUMERABLE, what we benchmark) — ${lazyAmm.length}:\n  ${lazyAmm.join(', ')}`);
console.log(`\nSTATELESS / RFQ (NO pools to enumerate) — ${stateless.length}:\n  ${stateless.join(', ')}`);
process.exit(0);
