// Eager-adapter cold sweep: for ONE dexKey (env EKEY), time dex-lib initAll (= discover +
// warm/generate-state), count loaded pools, report process RSS. Run one per process for
// clean per-adapter memory. Orchestrated by a shell loop.
import 'dotenv/config';
process.on('unhandledRejection', () => {});
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import { createPricingSystem } from './shared/pricingHelperWrapper.js';

const key = process.env.EKEY;
const rss = () => { if (global.gc) global.gc(); return Math.round(process.memoryUsage().rss / 1048576); };
function countPools(dex) {
  const len = v => v == null ? null : Array.isArray(v) ? v.length : (v instanceof Map || v instanceof Set) ? v.size : (typeof v === 'object' ? Object.keys(v).length || null : null);
  for (const path of ['eventPools.allPools', 'eventPools.pools', 'eventPools', 'poolManager.pools', 'pools', 'allPools', '_pools', 'pairs', 'eventPool']) {
    let v = dex; for (const p of path.split('.')) { v = v?.[p]; if (v == null) break; }
    const n = len(v); if (n && n > 0) return n;
  }
  return 0;
}

const pricing = await createPricingSystem({ mainnet: process.env.RPC_URL_MAINNET });
const sys = pricing.systems.mainnet;
const rBase = rss();
const t0 = Date.now();
let err = null;
try { await pricing.initAll({ chain: 'mainnet', dexKeys: [key] }); } catch (e) { err = (e.message || String(e)).slice(0, 60); }
const initSec = (Date.now() - t0) / 1000;
const dex = sys.svc.getDexByKey(key);
const pools = dex ? countPools(dex) : 0;
console.log('RESULT ' + JSON.stringify({ key, pools, initSec: +initSec.toFixed(2), rssMB: rss(), baseMB: rBase, err }));
process.exit(0);
