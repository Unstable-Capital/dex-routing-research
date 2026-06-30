// Isolate the PROBE's effect on split breadth. Full universe, one block.
// minSplit held FIXED (path-drop threshold); only probeFraction varies.
// Answers: "is probe required? what about 1% vs 5%?" and confirms the probe
// only chooses WHICH candidate BF finds — the allocation comes from line search.

import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;
import { execSync } from 'child_process';
import { createPricingSystem } from './shared/pricingHelperWrapper.js';
import { buildGraph, buildGasContext } from './shared/fyndOracle.js';
import { findBestRoute, evaluateSplitTrueOutput } from './algorithms/path-frank-wolfe/pfw.js';

const T={WETH:'0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',USDC:'0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',USDT:'0xdac17f958d2ee523a2206206994597c13d831ec7',DAI:'0x6b175474e89094c44da98b954eedeac495271d0f',WBTC:'0x2260fac5e5542a773aa44fbcfedf7c193bc2c599'};
const src=T.WETH,dst=T.USDC,connectors=[T.USDT,T.DAI,T.WBTC],amt=2000n*10n**18n,AMT=amt.toString();
const fmt=a=>(Number(a)/1e6).toLocaleString(undefined,{maximumFractionDigits:0});
const sym=a=>(Object.entries(T).find(([k,v])=>v===a.toLowerCase())||['?'])[0];

// ParaSwap reference (live)
let ref=0n;
try{const j=JSON.parse(execSync(`curl -s -m20 --noproxy '*' "https://api.paraswap.io/prices/?srcToken=${src}&destToken=${dst}&amount=${AMT}&srcDecimals=18&destDecimals=6&side=SELL&network=1"`,{encoding:'utf8'}));ref=BigInt((j.priceRoute||j).destAmount);}catch{}

const pricing=await createPricingSystem({mainnet:process.env.RPC_URL_MAINNET,base:process.env.RPC_URL_BASE});
await pricing.initAll({chain:'mainnet'});
const bn=await pricing.systems.mainnet.helper.provider.getBlockNumber();
const g=await buildGraph({pricing,chain:'mainnet',src,dst,connectors,totalAmount:amt,blockNumber:bn});
const gas=await buildGasContext({pricing,chain:'mainnet',nodes:[...g.nodes],blockNumber:bn});
const execOut=r=>(r.paths.length>1?evaluateSplitTrueOutput(r.paths):r.totalOut);

const MIN_SPLIT=0.02; // FIXED across all runs
console.log(`\n=== 2000 WETH->USDC  block ${bn}  (full universe, minSplit=${MIN_SPLIT} fixed, maxPaths=8) ===`);
console.log(`ParaSwap ref: ${fmt(ref)} USDC\n`);
console.log('probe'.padEnd(10)+'output(USDC)'.padStart(14)+'paths'.padStart(7)+'   vs ParaSwap');
console.log('-'.repeat(50));

const runs=[];
for(const pf of [null/*gas*/,0.01,0.02,0.05,0.10]){
  const config = pf===null
    ? {maxHops:3,probeMode:'gas',maxPaths:8,minSplit:MIN_SPLIT}
    : {maxHops:3,probeMode:'fraction',maxPaths:8,minSplit:MIN_SPLIT,probeFraction:pf};
  const r=findBestRoute({edgesFrom:g.edgesFrom,src,dst,orderAmount:amt,config,gas});
  const out=execOut(r);
  const bps=ref>0n?Number(out-ref)/Number(ref)*1e4:NaN;
  const label = pf===null ? 'gas' : `${(pf*100)}%`;
  console.log(label.padEnd(10)+fmt(out).padStart(14)+String(r.paths.length).padStart(7)+`   ${(bps>=0?'+':'')+bps.toFixed(1)} bps`);
  runs.push({label,r});
}

// dump path structure for each
for(const {label,r} of runs){
  console.log(`\n[probe=${label}] ${r.method}, ${r.paths.length} path(s):`);
  for(const p of r.paths) console.log(`   ${(p.flowFraction*100).toFixed(1).padStart(5)}%  ${p.pathEdges.map(e=>`${sym(e.from)}->${sym(e.to)}[${e.exchange}]`).join(' ')}`);
}
process.exit(0);
