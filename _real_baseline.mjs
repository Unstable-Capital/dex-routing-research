// No-interpolation ground-truth baseline. Runs the SAME PFW search with real
// paraswap-dex-lib quotes for every evaluation (SLOW), and compares against:
//   - ParaSwap (live ref)
//   - interpolated PFW, executable output (findBestRouteExecutable)
//   - real-quote PFW (findBestRouteReal) — the baseline
// Same block, full universe.

import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;
import { execSync } from 'child_process';
import { createPricingSystem } from './shared/pricingHelperWrapper.js';
import { buildGraph, buildGasContext, makeRealOracle } from './shared/fyndOracle.js';
import { findBestRouteExecutable } from './algorithms/path-frank-wolfe/pfw.js';
import { findBestRouteReal } from './algorithms/path-frank-wolfe/pfw-real.js';

const T={WETH:'0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',USDC:'0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',USDT:'0xdac17f958d2ee523a2206206994597c13d831ec7',DAI:'0x6b175474e89094c44da98b954eedeac495271d0f',WBTC:'0x2260fac5e5542a773aa44fbcfedf7c193bc2c599'};
const src=T.WETH,dst=T.USDC,connectors=[T.USDT,T.DAI,T.WBTC];
const amt=(process.argv[2]?BigInt(process.argv[2]):2000n)*10n**18n, AMT=amt.toString();
const fmt=a=>(Number(a)/1e6).toLocaleString(undefined,{maximumFractionDigits:0});
const sym=a=>(Object.entries(T).find(([k,v])=>v===a.toLowerCase())||['?'])[0];
const cfg={maxHops:3,probeMode:'fraction',maxPaths:8,minSplit:0.05,probeFraction:0.05};

let ref=0n;
try{const j=JSON.parse(execSync(`curl -s -m20 --noproxy '*' "https://api.paraswap.io/prices/?srcToken=${src}&destToken=${dst}&amount=${AMT}&srcDecimals=18&destDecimals=6&side=SELL&network=1"`,{encoding:'utf8'}));ref=BigInt((j.priceRoute||j).destAmount);}catch{}

const pricing=await createPricingSystem({mainnet:process.env.RPC_URL_MAINNET,base:process.env.RPC_URL_BASE});
await pricing.initAll({chain:'mainnet'});
const bn=await pricing.systems.mainnet.helper.provider.getBlockNumber();
const g=await buildGraph({pricing,chain:'mainnet',src,dst,connectors,totalAmount:amt,blockNumber:bn});
const gas=await buildGasContext({pricing,chain:'mainnet',nodes:[...g.nodes],blockNumber:bn});
console.log(`\n=== ${Number(amt)/1e18} WETH->USDC  block ${bn}  (full universe, ${g.allEdges.length} edges) ===`);
console.log(`ParaSwap ref: ${fmt(ref)} USDC\n`);

// 1) interpolated PFW, executable output
let t=Date.now();
const ri=await findBestRouteExecutable({edgesFrom:g.edgesFrom,src,dst,orderAmount:amt,config:cfg,gas,pricing,chain:'mainnet',blockNumber:bn});
const tI=Date.now()-t;

// 2) real-quote PFW (no interpolation anywhere in the search)
const oracle=makeRealOracle({pricing,chain:'mainnet',blockNumber:bn});
t=Date.now();
const rr=await findBestRouteReal({edgesFrom:g.edgesFrom,src,dst,orderAmount:amt,oracle,config:cfg,gas});
const tR=Date.now()-t;

const bps=o=>ref>0n?((Number(o-ref)/Number(ref)*1e4>=0?'+':'')+(Number(o-ref)/Number(ref)*1e4).toFixed(1)+' bps'):'-';
console.log('method'.padEnd(34)+'output(USDC)'.padStart(14)+'paths'.padStart(7)+'  vs ParaSwap   time');
console.log('-'.repeat(80));
console.log('interp PFW (executable re-quote)'.padEnd(34)+fmt(ri.executableOut).padStart(14)+String(ri.paths.length).padStart(7)+`  ${bps(ri.executableOut).padStart(11)}   ${(tI/1000).toFixed(1)}s`);
console.log('  └ interp independent-sum'.padEnd(34)+fmt(ri.interpTotalOut).padStart(14)+''.padStart(7)+`  ${bps(ri.interpTotalOut).padStart(11)}`);
console.log('REAL PFW (no interpolation)'.padEnd(34)+fmt(rr.totalOut).padStart(14)+String(rr.paths.length).padStart(7)+`  ${bps(rr.totalOut).padStart(11)}   ${(tR/1000).toFixed(1)}s`);

console.log(`\nreal oracle: ${JSON.stringify(oracle.stats())}`);
console.log(`\ninterp PFW split:`);
for(const p of ri.paths) console.log(`   ${(p.flowFraction*100).toFixed(1).padStart(5)}%  ${p.pathEdges.map(e=>`${sym(e.from)}->${sym(e.to)}[${e.exchange}]`).join(' ')}`);
console.log(`REAL PFW split:`);
for(const p of rr.paths) console.log(`   ${(p.flowFraction*100).toFixed(1).padStart(5)}%  ${p.pathEdges.map(e=>`${sym(e.from)}->${sym(e.to)}[${e.exchange}]`).join(' ')}`);
process.exit(0);
