// Steady-state processLog benchmark for ONE eager adapter (env EKEY), over ALL pools.
// REUSES shared/replayBlockManager.mjs (the driver) — wires it directly for the eager flow
// (init loads pools, so no survivor-pair warm needed). Fix vs my earlier attempt:
//   1. install ReplayBlockManager at B0 BEFORE init → dex-lib treats B0 as "now".
//   2. initAll at B0 (bm.getLatestBlockNumber()=B0) → EventPools generateState at B0.
//   3. topics:null → no V2/V3 topic filter (eager adapters have their OWN event topics;
//      a singleton PoolManager/Vault emits only events its subscriber handles).
//   4. advanceTo(B0+d) → getLogs subscribed addrs + update()/processLog. r.ms is REAL.
import 'dotenv/config';
process.on('unhandledRejection', () => {});
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import { createPricingSystem } from './shared/pricingHelperWrapper.js';
import { ReplayBlockManager } from './shared/replayBlockManager.mjs';

const RPC = process.env.RPC_URL_MAINNET, B0 = 25428624, key = process.env.EKEY;

const pricing = await createPricingSystem({ mainnet: RPC });
const bm = new ReplayBlockManager(RPC, B0, { topics: null }); // no-filter: eager singletons emit only handled events
pricing.systems.mainnet.helper.blockManager = bm;
const t0 = Date.now();
try { await pricing.initAll({ chain: 'mainnet', dexKeys: [key] }); } catch (e) { console.log(`${key}: init err ${(e.message||'').slice(0,60)}`); process.exit(0); }
const initSec = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`${key}: init(=warm@B0) ${initSec}s | subscribers ${bm.subs.length} | addrs ${bm.byAddr.size}`);
if (!bm.subs.length) { console.log('  (no subscribers registered — lazy-state adapter; nothing to replay)'); process.exit(0); }

let cumMs = 0, cumLogs = 0;
for (const d of [1, 10, 100]) {
  let r; try { r = await bm.advanceTo(B0 + d); } catch (e) { console.log(`  +${d} blk: advanceTo err ${(e.message||'').slice(0,50)}`); break; }
  cumMs += r.ms; cumLogs += r.logs;
  console.log(`  +${String(d).padStart(3)} blk: step ${String(r.logs).padStart(5)} logs/${String(r.ms).padStart(5)}ms | cum ${String(cumLogs).padStart(5)} logs/${String(cumMs).padStart(5)}ms | state@${bm.getLatestBlockNumber()}`);
}
console.log(`  applied ${bm.stats.logsApplied} logs via ${bm.stats.updateCalls} update() calls`);
process.exit(0);
