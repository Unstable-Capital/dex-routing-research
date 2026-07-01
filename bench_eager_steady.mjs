// Steady-state RPC cost for ONE eager adapter (env EKEY), over ALL pools (no filter).
// Measures the getLogs cost + log volume the adapter must process per 1/10/100-block window
// (its subscribers' addressesSubscribed). processLog is in-memory (~0.2ms/log) on top.
//
// NOTE: we do NOT drive dex-lib's update()/processLog historically — dex-lib inits state at
// the LIVE HEAD and setState won't move a singleton's state backward, so historical replay is
// blocked by design. Clean processLog wall-time needs live-head operation (wait for real
// blocks) or a pinned-provider harness (best done via the shared EventPool universe).
import 'dotenv/config';
process.on('unhandledRejection', () => {});
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import { createPricingSystem } from './shared/pricingHelperWrapper.js';

const RPC = process.env.RPC_URL_MAINNET, B = 25428624, key = process.env.EKEY;
const DELTAS = [1, 10, 100];

function collectSubs(root) {
  const out = new Set(), seen = new Set();
  const walk = (o, d) => {
    if (!o || typeof o !== 'object' || d > 5 || seen.has(o)) return; seen.add(o);
    if (typeof o.update === 'function' && Array.isArray(o.addressesSubscribed) && typeof o.getStateBlockNumber === 'function') out.add(o);
    for (const k of Object.keys(o)) { let v; try { v = o[k]; } catch { continue; }
      if (v && typeof v === 'object') { if (v instanceof Map) { for (const vv of v.values()) walk(vv, d + 1); } else if (Array.isArray(v)) { for (const vv of v) walk(vv, d + 1); } else walk(v, d + 1); } }
  };
  walk(root, 0); return [...out];
}
let id = 1;
async function getLogs(addrs, from, to) { const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method: 'eth_getLogs', params: [{ address: addrs, fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16) }] }) }); return (await r.json()).result || []; }

const pricing = await createPricingSystem({ mainnet: RPC });
const sys = pricing.systems.mainnet;
try { await pricing.initAll({ chain: 'mainnet', dexKeys: [key] }); } catch (e) { console.log(`${key}: init err ${(e.message||'').slice(0,50)}`); process.exit(0); }
const dex = sys.svc.getDexByKey(key);
const subs = dex ? collectSubs(dex) : [];
const addrs = [...new Set(subs.flatMap(s => (s.addressesSubscribed || []).map(a => a.toLowerCase())))];
if (!addrs.length) { console.log(`${key}: ${subs.length} subs, 0 subscribed addresses (nothing to watch)`); process.exit(0); }
let line = `${key.padEnd(16)} subs ${String(subs.length).padStart(4)} addrs ${String(addrs.length).padStart(5)} |`;
for (const d of DELTAS) {
  const t = Date.now(); const logs = await getLogs(addrs, B + 1, B + d); const ms = Date.now() - t;
  line += ` +${d}blk: ${String(logs.length).padStart(4)}log/${String(ms).padStart(4)}ms |`;
}
console.log(line);
process.exit(0);
