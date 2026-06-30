// 6-way same-block comparison for 2000 WETH -> USDC.
//
// Rows:
//   1. ParaSwap            — live, full-universe production aggregator
//   2. KyberSwap           — live, full-universe production aggregator
//   3. Fynd default        — REAL Rust binary, max_paths=4, buggy probe (authoritative)
//   4. Fynd 8x (replica)   — our faithful replica, probeMode 'gas-faithful', maxPaths=8
//                            (real Fynd's max_paths is hardcoded; replica reproduces it
//                             to -0.01 bps. Models real Fynd at 8x without a rebuild.)
//   5. Our JS Fynd default — fixed input-units probe, maxPaths=4
//   6. Our JS Fynd 8x      — fixed input-units probe, maxPaths=8
//
// Methodology: aggregators + Fynd are live-only, so quote them NOW, capture Fynd's
// block, then run every replica/JS row at that (now-historical) block over the SAME
// 9 Tycho protocols Fynd sees. Aggregators run full-universe (production reality).
//
// Proxy map: ParaSwap direct; KyberSwap via socks5 127.0.0.1:1080; reth direct.

import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;
import { execSync } from 'child_process';
import { createPricingSystem } from './shared/pricingHelperWrapper.js';
import { buildGraph, buildGasContext, TYCHO_9_EXCHANGES } from './shared/fyndOracle.js';
import { findBestRoute, evaluateSplitTrueOutput } from './algorithms/path-frank-wolfe/pfw.js';

const T = {
  WETH:'0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', USDC:'0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  USDT:'0xdac17f958d2ee523a2206206994597c13d831ec7', DAI:'0x6b175474e89094c44da98b954eedeac495271d0f',
  WBTC:'0x2260fac5e5542a773aa44fbcfedf7c193bc2c599',
};
const src=T.WETH, dst=T.USDC, connectors=[T.USDT,T.DAI,T.WBTC];
const amt = 2000n*10n**18n, AMT = amt.toString();
const fmt = a => (Number(a)/1e6).toLocaleString(undefined,{maximumFractionDigits:0});

const rows = []; // {name, out, splits, note}

// ---- 1) ParaSwap (direct, full universe) ----
try {
  const j = JSON.parse(execSync(`curl -s -m20 --noproxy '*' "https://api.paraswap.io/prices/?srcToken=${src}&destToken=${dst}&amount=${AMT}&srcDecimals=18&destDecimals=6&side=SELL&network=1"`,{encoding:'utf8'}));
  const pr = j.priceRoute||j;
  const legs = (pr.bestRoute||[]).reduce((s,b)=>s+(b.swaps||[]).reduce((x,sw)=>x+(sw.swapExchanges||[]).length,0),0);
  rows.push({name:'ParaSwap (full)', out:BigInt(pr.destAmount), splits:legs, note:'live, full universe'});
} catch(e){ rows.push({name:'ParaSwap', out:0n, splits:0, note:'ERR '+e.message.slice(0,40)}); }

// ---- 2) KyberSwap (socks proxy, full universe) ----
try {
  const j = JSON.parse(execSync(`curl -s -m25 --proxy socks5h://127.0.0.1:1080 "https://aggregator-api.kyberswap.com/ethereum/api/v1/routes?tokenIn=${src}&tokenOut=${dst}&amountIn=${AMT}" -H "x-client-id: dexrouting"`,{encoding:'utf8'}));
  const rs = j.data.routeSummary;
  rows.push({name:'KyberSwap (full)', out:BigInt(rs.amountOut), splits:(rs.route||[]).length, note:'live, parallel groups'});
} catch(e){ rows.push({name:'KyberSwap', out:0n, splits:0, note:'ERR '+e.message.slice(0,40)}); }

// ---- 3) Fynd default (REAL binary, 9 protocols, max_paths=4) ----
let fyndBlock;
try {
  const j = JSON.parse(execSync(`curl -s -m8 -X POST http://localhost:3000/v1/quote -H "Content-Type: application/json" -d '{"orders":[{"token_in":"${src}","token_out":"${dst}","amount":"${AMT}","side":"sell","sender":"0x0000000000000000000000000000000000000001"}],"options":{"timeout_ms":5000}}'`,{encoding:'utf8'}));
  const o = j.orders[0]; fyndBlock = o.block.number;
  rows.push({name:'Fynd default (real)', out:BigInt(o.amount_out), splits:(o.route?.swaps||[]).length, note:`real binary, 4x, block ${fyndBlock}`});
} catch(e){ rows.push({name:'Fynd default (real)', out:0n, splits:0, note:'ERR '+e.message.slice(0,40)}); }

// ---- build replica graph (9 protocols) at Fynd's block ----
const pricing = await createPricingSystem({mainnet:process.env.RPC_URL_MAINNET, base:process.env.RPC_URL_BASE});
await pricing.initAll({chain:'mainnet'});
const bn = fyndBlock || await pricing.systems.mainnet.helper.provider.getBlockNumber();

const g9   = await buildGraph({pricing, chain:'mainnet', src, dst, connectors, totalAmount:amt, blockNumber:bn, allowExchanges:TYCHO_9_EXCHANGES});
const gFull = await buildGraph({pricing, chain:'mainnet', src, dst, connectors, totalAmount:amt, blockNumber:bn});
// gas context over the full-universe node set (superset of the 9-proto nodes)
const gas = await buildGasContext({pricing, chain:'mainnet', nodes:[...gFull.nodes], blockNumber:bn});

// executable (contention-corrected) output for a multi-path result
const execOut = r => (r.paths.length > 1 ? evaluateSplitTrueOutput(r.paths) : r.totalOut);

// ---- 4) Fynd 8x via faithful replica (buggy probe, maxPaths=8) ----
const rFynd8 = findBestRoute({edgesFrom:g9.edgesFrom, src, dst, orderAmount:amt, config:{maxHops:3, probeMode:'gas-faithful', maxPaths:8}, gas});
rows.push({name:'Fynd 8x (replica)', out:execOut(rFynd8), splits:rFynd8.paths.length, note:'faithful buggy probe, 8x'});

// ---- 5) Our JS Fynd default (fixed probe, maxPaths=4) ----
const rJs4 = findBestRoute({edgesFrom:g9.edgesFrom, src, dst, orderAmount:amt, config:{maxHops:3, probeMode:'gas', maxPaths:4}, gas});
rows.push({name:'Our JS Fynd default', out:execOut(rJs4), splits:rJs4.paths.length, note:'fixed input-units probe, 4x'});

// ---- 6) Our JS Fynd 8x (fixed probe, maxPaths=8) ----
const rJs8 = findBestRoute({edgesFrom:g9.edgesFrom, src, dst, orderAmount:amt, config:{maxHops:3, probeMode:'gas', maxPaths:8}, gas});
rows.push({name:'Our JS Fynd 8x', out:execOut(rJs8), splits:rJs8.paths.length, note:'fixed input-units probe, 8x'});

// ---- FULL-UNIVERSE rows (our JS only; Fynd cannot see beyond its 9 protocols) ----
const rFull4 = findBestRoute({edgesFrom:gFull.edgesFrom, src, dst, orderAmount:amt, config:{maxHops:3, probeMode:'gas', maxPaths:4}, gas});
rows.push({name:'Our JS full-univ 4x', out:execOut(rFull4), splits:rFull4.paths.length, note:'full universe, fixed probe, 4x'});
const rFull8 = findBestRoute({edgesFrom:gFull.edgesFrom, src, dst, orderAmount:amt, config:{maxHops:3, probeMode:'gas', maxPaths:8}, gas});
rows.push({name:'Our JS full-univ 8x', out:execOut(rFull8), splits:rFull8.paths.length, note:'full universe, fixed probe, 8x'});
const rFullHyb8 = findBestRoute({edgesFrom:gFull.edgesFrom, src, dst, orderAmount:amt, config:{maxHops:3, probeMode:'fraction', maxPaths:8}, gas});
rows.push({name:'Our JS full hybrid 8x', out:execOut(rFullHyb8), splits:rFullHyb8.paths.length, note:'full universe, fraction probe, 8x'});

// ---- report ----
const ref = rows.find(r=>r.name.startsWith('ParaSwap'))?.out || rows[0].out;
console.log(`\n=== 2000 WETH -> USDC   (block ~${bn}) ===`);
console.log('Fynd-family rows restricted to the 9 Tycho protocols; aggregators full-universe.\n');
console.log('source'.padEnd(22)+'output(USDC)'.padStart(14)+'splits'.padStart(8)+'   vs ParaSwap     note');
console.log('-'.repeat(86));
for (const r of rows) {
  const bps = r.out>0n && ref>0n ? (Number(r.out-ref)/Number(ref)*1e4) : NaN;
  console.log(
    r.name.padEnd(22) + fmt(r.out).padStart(14) + String(r.splits).padStart(8) +
    `   ${(isNaN(bps)?'-':(bps>=0?'+':'')+bps.toFixed(1)+' bps').padStart(11)}   ${r.note}`
  );
}

// path detail for the JS-fixed and Fynd-replica rows
const sym = a => (Object.entries(T).find(([k,v])=>v===a.toLowerCase())||['?'])[0];
const dump = (label, r) => {
  console.log(`\n${label} (${r.method}, ${r.paths.length} path(s)):`);
  for (const p of r.paths) console.log(`   ${(p.flowFraction*100).toFixed(1)}%  ${p.pathEdges.map(e=>`${sym(e.from)}->${sym(e.to)}[${e.exchange}]`).join(' ')}`);
};
dump('Fynd 8x (replica)', rFynd8);
dump('Our JS Fynd default', rJs4);
dump('Our JS Fynd 8x', rJs8);
dump('Our JS full-univ 8x', rFull8);
dump('Our JS full hybrid 8x', rFullHyb8);
process.exit(0);
