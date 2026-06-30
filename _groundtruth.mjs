// Ground-truth comparison for 2000 WETH -> USDC.
// Methodology (per design): aggregators are live-only, so quote ParaSwap + KyberSwap
// + Fynd NOW, capture the block, then run our replica at that (now-historical) block.
//
// External API access on this host:
//   - ParaSwap (api.paraswap.io): DIRECT (no proxy)
//   - KyberSwap (aggregator-api.kyberswap.com): via socks5 proxy 127.0.0.1:1080
//   - reth + our pipeline: DIRECT (proxy stripped in pricingHelperWrapper)

import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;
import { execSync } from 'child_process';
import { createPricingSystem } from './shared/pricingHelperWrapper.js';
import { buildGraph, buildGasContext, TYCHO_9_EXCHANGES } from './shared/fyndOracle.js';
import { findBestRoute } from './algorithms/path-frank-wolfe/pfw.js';

const T={WETH:'0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',USDC:'0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',USDT:'0xdac17f958d2ee523a2206206994597c13d831ec7',DAI:'0x6b175474e89094c44da98b954eedeac495271d0f',WBTC:'0x2260fac5e5542a773aa44fbcfedf7c193bc2c599'};
const src=T.WETH,dst=T.USDC,connectors=[T.USDT,T.DAI,T.WBTC],amt=2000n*10n**18n;
const AMT=amt.toString();
const fmt=a=>(Number(a)/1e6).toLocaleString(undefined,{maximumFractionDigits:0});

const rows=[]; // {name, out, splits, note}

// 1) ParaSwap (direct)
try{
  const j=JSON.parse(execSync(`curl -s -m20 --noproxy '*' "https://api.paraswap.io/prices/?srcToken=${src}&destToken=${dst}&amount=${AMT}&srcDecimals=18&destDecimals=6&side=SELL&network=1"`,{encoding:'utf8'}));
  const pr=j.priceRoute||j;
  const legs=(pr.bestRoute||[]).reduce((s,b)=>s+(b.swaps||[]).reduce((x,sw)=>x+(sw.swapExchanges||[]).length,0),0);
  rows.push({name:'ParaSwap (full)',out:BigInt(pr.destAmount),splits:legs,note:'live'});
}catch(e){rows.push({name:'ParaSwap',out:0n,splits:0,note:'ERR '+e.message.slice(0,40)});}

// 2) KyberSwap (socks proxy)
try{
  const j=JSON.parse(execSync(`curl -s -m25 --proxy socks5h://127.0.0.1:1080 "https://aggregator-api.kyberswap.com/ethereum/api/v1/routes?tokenIn=${src}&tokenOut=${dst}&amountIn=${AMT}" -H "x-client-id: dexrouting"`,{encoding:'utf8'}));
  const rs=j.data.routeSummary;
  rows.push({name:'KyberSwap (full)',out:BigInt(rs.amountOut),splits:(rs.route||[]).length,note:'live, parallel groups'});
}catch(e){rows.push({name:'KyberSwap',out:0n,splits:0,note:'ERR '+e.message.slice(0,40)});}

// 3) Fynd (local PFW)
let fyndBlock;
try{
  const j=JSON.parse(execSync(`curl -s -m8 -X POST http://localhost:3000/v1/quote -H "Content-Type: application/json" -d '{"orders":[{"token_in":"${src}","token_out":"${dst}","amount":"${AMT}","side":"sell","sender":"0x0000000000000000000000000000000000000001"}],"options":{"timeout_ms":5000}}'`,{encoding:'utf8'}));
  const o=j.orders[0]; fyndBlock=o.block.number;
  rows.push({name:'Fynd PFW (9 proto)',out:BigInt(o.amount_out),splits:(o.route?.swaps||[]).length,note:`block ${fyndBlock}`});
}catch(e){rows.push({name:'Fynd',out:0n,splits:0,note:'ERR '+e.message.slice(0,40)});}

// 4) Our replica at the captured block
const pricing=await createPricingSystem({mainnet:process.env.RPC_URL_MAINNET,base:process.env.RPC_URL_BASE});
await pricing.initAll({chain:'mainnet'});
const bn = fyndBlock || await pricing.systems.mainnet.helper.provider.getBlockNumber();

// full-universe graph (compare vs full-universe aggregators) and 9-restricted (compare vs Fynd)
const gFull=await buildGraph({pricing,chain:'mainnet',src,dst,connectors,totalAmount:amt,blockNumber:bn});
const g9=await buildGraph({pricing,chain:'mainnet',src,dst,connectors,totalAmount:amt,blockNumber:bn,allowExchanges:TYCHO_9_EXCHANGES});
const gas=await buildGasContext({pricing,chain:'mainnet',nodes:[...gFull.nodes],blockNumber:bn});

const r9gas  =findBestRoute({edgesFrom:g9.edgesFrom,src,dst,orderAmount:amt,config:{maxHops:3,probeMode:'gas'},gas});
const rFhyb  =findBestRoute({edgesFrom:gFull.edgesFrom,src,dst,orderAmount:amt,config:{maxHops:3,probeMode:'fraction'},gas});
const rFhyb8 =findBestRoute({edgesFrom:gFull.edgesFrom,src,dst,orderAmount:amt,config:{maxHops:3,probeMode:'fraction',maxPaths:8},gas});
rows.push({name:'Ours full faithful',out:r9gas.totalOut,splits:r9gas.paths.length,note:'gas+gas-probe (=Fynd)'});
rows.push({name:'Ours full hybrid',out:rFhyb.totalOut,splits:rFhyb.paths.length,note:'gas-net + fraction probe'});
rows.push({name:'Ours full hybrid x8',out:rFhyb8.totalOut,splits:rFhyb8.paths.length,note:'maxPaths=8'});

// report
const ref = rows.find(r=>r.name.startsWith('ParaSwap'))?.out || rows[0].out;
console.log(`\n=== 2000 WETH -> USDC  (block ~${bn}) ===`);
console.log('source'.padEnd(22)+'output(USDC)'.padStart(14)+'splits'.padStart(8)+'  vs ParaSwap');
for(const r of rows){
  const bps = r.out>0n&&ref>0n ? (Number(r.out-ref)/Number(ref)*1e4) : NaN;
  console.log(r.name.padEnd(22)+fmt(r.out).padStart(14)+String(r.splits).padStart(8)+`   ${isNaN(bps)?'-':(bps>=0?'+':'')+bps.toFixed(1)+' bps'}   ${r.note}`);
}
process.exit(0);
