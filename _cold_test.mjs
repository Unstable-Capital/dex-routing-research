import 'dotenv/config';
process.on('unhandledRejection', () => {});
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import fs from 'fs';
import { buildResidentUniverse } from './shared/residentUniverse.mjs';
const A = 25428624, SAMPLE = Number(process.env.SAMPLE || 300), FILE = '/tmp/cold_snap.json';
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const mode = process.argv[2];
const RF = '/tmp/cold_test_out.txt'; const W = s => fs.appendFileSync(RF, s + '\n');
const bestUSDC = async U => { const q = await U.quote(U.tok(WETH), U.tok(USDC), [0n, 10n ** 18n], A); return q.length ? Math.max(...q.map(p => Number(p.prices[1] || 0))) / 1e6 : 0; };

if (mode === 'snapshot') {
  const U = await buildResidentUniverse({ block: A, samplePairs: SAMPLE, coldSnapshot: FILE });
  W(`SNAPSHOT: warm ${U.warmed} pairs, ${U.bm.subs.length} subs, ${(U.warmMs / 1000).toFixed(1)}s -> ${fs.existsSync(FILE) ? (fs.statSync(FILE).size / 1048576).toFixed(1) + 'MB' : 'no file'} | quote ${(await bestUSDC(U)).toFixed(2)}`);
} else if (mode === 'restore') {
  const U = await buildResidentUniverse({ block: A, samplePairs: SAMPLE, coldRestore: FILE });
  const st = U.restoreStats();
  W(`RESTORE: warm ${U.warmed} pairs, ${U.bm.subs.length} subs, ${(U.warmMs / 1000).toFixed(1)}s | restore hits=${st.hits} miss=${st.miss} | quote ${(await bestUSDC(U)).toFixed(2)}`);
}
process.exit(0);
