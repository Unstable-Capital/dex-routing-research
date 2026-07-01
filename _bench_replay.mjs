import 'dotenv/config';
process.on('unhandledRejection', () => {});
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import { buildResidentUniverse } from './shared/residentUniverse.mjs';

const B0 = 25428624;
const N = Number(process.argv[2] || 300);        // blocks to replay
const PAIRS = Number(process.argv[3] || 150);
const WETH = '0xC02aaa39b223FE8D0a0e5C4F27eAD9083C756Cc2';
const USDC = '0xA0b86991c6218b36c1D19D4a2e9Eb0cE3606eB48';
const oneWeth = [0n, 10n ** 18n];
const bestUSDC = ps => ps.length ? Math.max(...ps.map(p => Number(p.prices[1]) / 1e6)) : null;

// ---- ARCH 2: cold in our infra (survivors), steady in dex-lib (block manager) ----
console.log(`warming resident universe @B0=${B0} (${PAIRS} survivor pairs)...`);
const A = await buildResidentUniverse({ block: B0, samplePairs: PAIRS });
console.log(`  warmed ${A.warmed} pairs in ${(A.warmMs/1000).toFixed(1)}s; subscribers=${A.bm.subs.length}`);

const q0 = await A.quote(A.tok(WETH), A.tok(USDC), oneWeth);
console.log(`  quote@B0: best 1 WETH->USDC = ${bestUSDC(q0)?.toFixed(2)} USDC`);

console.log(`\nreplay dex-lib state B0 -> B0+${N} (historical event delta)...`);
const r = await A.advanceTo(B0 + N);
console.log(`  advanceTo: ${r.logs} logs, ${A.bm.stats.updateCalls} update() calls, ${A.bm.stats.headersFetched} headers, ${(r.ms/1000).toFixed(2)}s`);
console.log(`  => ${(r.ms/N).toFixed(1)} ms per block for ${A.bm.subs.length} resident subscribers`);

const q1 = await A.quote(A.tok(WETH), A.tok(USDC), oneWeth, B0 + N);
console.log(`  quote@B0+${N} (incrementally-updated state): best = ${bestUSDC(q1)?.toFixed(2)} USDC`);

// ---- correctness: fresh warm directly at B0+N, compare the same pair's quote ----
console.log(`\nground truth: fresh warm @B0+${N}...`);
const Bt = await buildResidentUniverse({ block: B0 + N, samplePairs: PAIRS });
const qt = await Bt.quote(Bt.tok(WETH), Bt.tok(USDC), oneWeth, B0 + N);
console.log(`  quote@B0+${N} (fresh full state): best = ${bestUSDC(qt)?.toFixed(2)} USDC`);
const inc = bestUSDC(q1), fresh = bestUSDC(qt);
console.log(`\n${inc != null && fresh != null && Math.abs(inc-fresh) < 0.01*fresh ? 'PASS' : 'CHECK'}: incremental vs fresh within 1% (inc=${inc?.toFixed(2)} fresh=${fresh?.toFixed(2)})`);
process.exit(0);
