// Measure interpolation error: pick the final split on interpolated curves, then
// re-quote that exact selection against REAL paraswap-dex-lib quotes (contention-
// corrected). Reports interpolated-executable vs real-executable output.

import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;
import { execSync } from 'child_process';
import { createPricingSystem } from './shared/pricingHelperWrapper.js';
import { buildGraph, buildGasContext, requoteFinalExact } from './shared/fyndOracle.js';
import { findBestRoute } from './algorithms/path-frank-wolfe/pfw.js';

const T={WETH:'0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',USDC:'0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',USDT:'0xdac17f958d2ee523a2206206994597c13d831ec7',DAI:'0x6b175474e89094c44da98b954eedeac495271d0f',WBTC:'0x2260fac5e5542a773aa44fbcfedf7c193bc2c599'};
const src=T.WETH,dst=T.USDC,connectors=[T.USDT,T.DAI,T.WBTC],amt=2000n*10n**18n,AMT=amt.toString();
const fmt=a=>(Number(a)/1e6).toLocaleString(undefined,{maximumFractionDigits:2});
const sym=a=>(Object.entries(T).find(([k,v])=>v===a.toLowerCase())||['?'])[0];

// ParaSwap reference (live)
let ref=0n;
try{const j=JSON.parse(execSync(`curl -s -m20 --noproxy '*' "https://api.paraswap.io/prices/?srcToken=${src}&destToken=${dst}&amount=${AMT}&srcDecimals=18&destDecimals=6&side=SELL&network=1"`,{encoding:'utf8'}));ref=BigInt((j.priceRoute||j).destAmount);}catch{}

const pricing=await createPricingSystem({mainnet:process.env.RPC_URL_MAINNET,base:process.env.RPC_URL_BASE});
await pricing.initAll({chain:'mainnet'});
const bn=await pricing.systems.mainnet.helper.provider.getBlockNumber();
const g=await buildGraph({pricing,chain:'mainnet',src,dst,connectors,totalAmount:amt,blockNumber:bn});
const gas=await buildGasContext({pricing,chain:'mainnet',nodes:[...g.nodes],blockNumber:bn});

// final selection on interpolated curves (the ParaSwap-beating config)
const r=findBestRoute({edgesFrom:g.edgesFrom,src,dst,orderAmount:amt,config:{maxHops:3,probeMode:'fraction',maxPaths:8,minSplit:0.05,probeFraction:0.05},gas});
console.log(`\n=== 2000 WETH->USDC  block ${bn}  (full universe, fraction probe 5%, maxPaths=8) ===`);
console.log(`ParaSwap ref: ${fmt(ref)} USDC`);
console.log(`Selected split: ${r.method}, ${r.paths.length} paths\n`);
for(const p of r.paths) console.log(`   ${(p.flowFraction*100).toFixed(1).padStart(5)}%  ${p.pathEdges.map(e=>`${sym(e.from)}->${sym(e.to)}[${e.exchange}]`).join(' ')}`);

// exact re-quote of THAT selection
const rq=await requoteFinalExact({pricing,chain:'mainnet',allocations:r.paths,blockNumber:bn});

const bps=o=>ref>0n?((Number(o-ref)/Number(ref)*1e4>=0?'+':'')+(Number(o-ref)/Number(ref)*1e4).toFixed(1)+' bps'):'-';
console.log(`\n--- output of the SAME selected split ---`);
console.log(`interpolated (reported, independent-sum): ${fmt(r.totalOut)} USDC   ${bps(r.totalOut)}`);
console.log(`interpolated, contention-corrected      : ${fmt(rq.interpOut)} USDC   ${bps(rq.interpOut)}`);
console.log(`REAL re-quote, contention-corrected      : ${fmt(rq.realOut)} USDC   ${bps(rq.realOut)}`);
console.log(`\ninterpolation error (real vs interp contention-corrected): ${rq.deltaBps>=0?'+':''}${rq.deltaBps.toFixed(1)} bps`);
console.log(`double-count inflation (reported vs contention-corrected): +${(Number(r.totalOut-rq.interpOut)/Number(rq.interpOut)*1e4).toFixed(1)} bps`);
if(rq.warnings) console.log(`(${rq.warnings} leg(s) fell back to interpolation — pool not returned at that size)`);

// per-leg breakdown with raw two-point quotes + correct decimals
const DEC={};DEC[T.WETH]=18;DEC[T.USDC]=6;DEC[T.USDT]=6;DEC[T.DAI]=18;DEC[T.WBTC]=8;
const d2=(a,addr)=>a==null?'-':(Number(a)/10**(DEC[addr.toLowerCase()]??18)).toLocaleString(undefined,{maximumFractionDigits:3});
console.log(`\n--- per-leg: realCum(committed)=lo, realCum(committed+in)=hi, real=hi-lo ---`);
for(const l of rq.legs){
  const dbps=Number(l.interpOut)>0?(Number(l.amountOut-l.interpOut)/Number(l.interpOut)*1e4):0;
  console.log(`  p${l.path} ${sym(l.from)}->${sym(l.to)}[${l.exchange}] cmt=${d2(l.committed,l.from)} in=${d2(l.amountIn,l.from)}  lo=${d2(l.rawLo,l.to)} hi=${d2(l.rawHi,l.to)} real=${d2(l.amountOut,l.to)} interp=${d2(l.interpOut,l.to)} ${dbps>=0?'+':''}${dbps.toFixed(1)}bps${l.exact?'':' FB'}`);
}
process.exit(0);
