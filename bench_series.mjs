// Series steady-state: materialize state at EACH of N blocks (per-block processLog), two ways:
//   PER-BLOCK: N× advanceTo(+1)  → N getLogs
//   BUFFERED : 1× advanceSeries(+N) → 1 (chunked) getLogs, index buffer per block
// Both do the same N per-block update() cycles; only the fetch pattern differs.
import 'dotenv/config';
process.on('unhandledRejection', () => {});
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import { createPricingSystem } from './shared/pricingHelperWrapper.js';
import { ReplayBlockManager } from './shared/replayBlockManager.mjs';
const RPC = process.env.RPC_URL_MAINNET, B0 = 25428624, N = 100, key = process.env.EKEY || 'UniswapV4';
async function fresh() { const p = await createPricingSystem({ mainnet: RPC }); const bm = new ReplayBlockManager(RPC, B0, { topics: null }); p.systems.mainnet.helper.blockManager = bm; await p.initAll({ chain: 'mainnet', dexKeys: [key] }); return bm; }

// PER-BLOCK
let bm = await fresh();
let t = Date.now(), materialized = 0;
for (let b = 1; b <= N; b++) { await bm.advanceTo(B0 + b); materialized++; }
const perMs = Date.now() - t;
console.log(`${key} PER-BLOCK series: ${perMs}ms | ${materialized} blocks materialized | ${bm.stats.logsApplied} logs, state@${bm.getLatestBlockNumber()}`);

// BUFFERED
bm = await fresh();
t = Date.now(); let steps = 0;
const r = await bm.advanceSeries(B0 + N, () => { steps++; });
const bufMs = Date.now() - t;
console.log(`${key} BUFFERED series: ${bufMs}ms | ${steps} blocks emitted | ${r.logs} logs (${r.fetchMs}ms fetch) applied ${r.applied}, state@${bm.getLatestBlockNumber()}`);
console.log(`saving: ${perMs - bufMs}ms (${(perMs / Math.max(1, bufMs)).toFixed(1)}x)`);
process.exit(0);
