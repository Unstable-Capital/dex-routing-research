// Classify the lazy adapters (loaded nothing at init): which are enumerable AMMs
// (have a factory + PairCreated/PoolCreated) vs stateless wrappers. Extract factory
// addresses + type so the resident-universe enumeration can be generic.
import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import { createPricingSystem } from './shared/pricingHelperWrapper.js';

const pricing = await createPricingSystem({ mainnet: process.env.RPC_URL_MAINNET });
const sys = pricing.systems.mainnet;
await pricing.initAll({ chain: 'mainnet' });

// dig for a factory-ish address + fee tiers anywhere on the instance/config
function dig(o, depth = 0, seen = new Set()) {
  const out = { factory: null, fees: null, hints: [] };
  const scan = (obj, d) => {
    if (!obj || typeof obj !== 'object' || d > 3 || seen.has(obj)) return;
    seen.add(obj);
    for (const k of Object.keys(obj)) {
      let v; try { v = obj[k]; } catch { continue; }
      const kl = k.toLowerCase();
      if (typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v) && /factory|pooldeployer|deployer/.test(kl)) {
        out.factory = out.factory || v.toLowerCase(); out.hints.push(`${k}=${v.slice(0,10)}`);
      }
      if (/supportedfees|feecodes|fees$/.test(kl) && (Array.isArray(v) || v instanceof Set)) out.fees = [...v];
      if (v && typeof v === 'object' && d < 3) scan(v, d + 1);
    }
  };
  scan(o, 0);
  return out;
}

const keys = sys.allKeys;
const rows = [];
for (const key of keys) {
  const dex = sys.svc.getDexByKey(key);
  if (!dex) { rows.push({ key, kind: 'no-instance' }); continue; }
  const hasInit = typeof dex.initializePricing === 'function';
  const d = dig(dex);
  const isV3ish = d.fees && d.fees.length > 0;
  let kind;
  if (d.factory) kind = isV3ish ? 'AMM-v3(fee-tiers)' : 'AMM-v2';
  else if (typeof dex.getTopPoolsForToken === 'function' && !d.factory) kind = 'no-factory-found';
  else kind = 'stateless?';
  rows.push({ key, kind, factory: d.factory, fees: d.fees, hints: d.hints.slice(0,2) });
}

// focus on the ones that loaded 0 pools earlier (lazy) — but print all with a factory
console.log('=== adapters WITH a discoverable factory (enumerable AMMs) ===');
for (const r of rows.filter(r => r.factory)) {
  console.log(`${r.key.padEnd(20)} ${r.kind.padEnd(18)} factory=${r.factory} ${r.fees?`fees=[${r.fees}]`:''}`);
}
console.log('\n=== adapters with NO factory found (stateless wrappers or config-hidden) ===');
console.log(rows.filter(r => !r.factory).map(r => r.key).join(', '));
console.log(`\ntotal: ${rows.length} adapters, ${rows.filter(r=>r.factory).length} with factory`);
process.exit(0);
