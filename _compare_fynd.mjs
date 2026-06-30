// Faithfulness check: run OUR BF+PFW restricted to the same 9 Tycho protocols
// Fynd uses, at the SAME block, and compare single-vs-split decision + output.

import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;

import { createPricingSystem } from './shared/pricingHelperWrapper.js';
import { buildGraph, buildGasContext, decOf, TYCHO_9_EXCHANGES } from './shared/fyndOracle.js';
import { findSingleRoute } from './algorithms/bellman-ford/bf.js';
import { findBestRoute, evaluateSplitTrueOutput } from './algorithms/path-frank-wolfe/pfw.js';

const T = {
  WETH:'0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', USDC:'0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  USDT:'0xdac17f958d2ee523a2206206994597c13d831ec7', DAI:'0x6b175474e89094c44da98b954eedeac495271d0f',
  WBTC:'0x2260fac5e5542a773aa44fbcfedf7c193bc2c599',
};
const sym = a => (Object.entries(T).find(([k,v])=>v===a.toLowerCase())||['?'])[0];

const src=T.WETH, dst=T.USDC, connectors=[T.USDT,T.DAI,T.WBTC];
const orderAmount = 2000n*10n**18n;
const fmt=(a,d)=>(Number(a)/10**d).toLocaleString(undefined,{maximumFractionDigits:2});

// 1) Fynd PFW quote
async function fyndQuote(){
  const body={orders:[{token_in:src,token_out:dst,amount:orderAmount.toString(),side:'sell',sender:'0x0000000000000000000000000000000000000001'}],options:{timeout_ms:5000}};
  const r=await fetch('http://localhost:3000/v1/quote',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const d=(await r.json()).orders[0];
  return d;
}
const fynd=await fyndQuote();
const fyndOut=BigInt(fynd.amount_out);
const fyndBlock=fynd.block.number;
console.log(`Fynd PFW: ${fmt(fyndOut,6)} USDC, ${fynd.route.swaps.length} swaps, block ${fyndBlock}`);
for(const s of fynd.route.swaps) console.log(`   ${sym(s.token_in)}->${sym(s.token_out)} via ${s.protocol} split=${s.split}`);

// 2) Our pipeline restricted to 9 protocols at the SAME block
const pricing=await createPricingSystem({mainnet:process.env.RPC_URL_MAINNET,base:process.env.RPC_URL_BASE});
await pricing.initAll({chain:'mainnet'});
console.log(`\nBuilding OUR graph (restricted to 9 Tycho protocols) at block ${fyndBlock}...`);
const graph=await buildGraph({pricing,chain:'mainnet',src,dst,connectors,totalAmount:orderAmount,blockNumber:fyndBlock,allowExchanges:TYCHO_9_EXCHANGES});
console.log(`edges: ${graph.allEdges.length}`);
const exch={}; for(const e of graph.allEdges) exch[e.exchange]=(exch[e.exchange]||0)+1;
console.log('by exchange:',exch);

// gas context (gas-aware mode, faithful to fynd)
const gas = await buildGasContext({ pricing, chain:'mainnet', nodes:[...graph.nodes], blockNumber:fyndBlock });
console.log(`gas: ${Number(gas.gasPriceWei)/1e9} gwei; USDC perWei=${gas.tokenPerWei.get(dst)}`);

const bf=findSingleRoute({edgesFrom:graph.edgesFrom,src,dst,orderAmount,maxHops:3,gas});
console.log(`\nOUR BF single: ${bf?fmt(bf.amountOut,6):'no route'} USDC`);
if(bf) console.log('   '+bf.hops.map(h=>`${sym(h.edge.from)}->${sym(h.edge.to)}[${h.edge.exchange}]`).join(' '));

const pfw=findBestRoute({edgesFrom:graph.edgesFrom,src,dst,orderAmount,config:{maxHops:3},gas});
console.log(`\nOUR PFW: ${fmt(pfw.totalOut,6)} USDC (${pfw.method}, ${pfw.paths.length} paths)`);
for(const p of pfw.paths) console.log(`   ${(p.flowFraction*100).toFixed(1)}%  ${p.pathEdges.map(e=>`${sym(e.from)}->${sym(e.to)}[${e.exchange}]`).join(' ')}`);

// contention-corrected (executable) split output
const trueOut = pfw.paths.length > 1 ? evaluateSplitTrueOutput(pfw.paths) : pfw.totalOut;

console.log('\n=== COMPARISON (same 9 protocols, same block) ===');
console.log(`Fynd PFW          : ${fmt(fyndOut,6)} USDC`);
console.log(`Our BF single     : ${bf?fmt(bf.amountOut,6):'-'} USDC   (BF faithfulness vs Fynd: ${bf?((Number(bf.amountOut-fyndOut)/Number(fyndOut)*1e4).toFixed(2)):'?'} bps)`);
console.log(`Our PFW (reported): ${fmt(pfw.totalOut,6)} USDC   (independent-path sum)`);
console.log(`Our PFW (TRUE/exec): ${fmt(trueOut,6)} USDC   (contention-corrected)`);
const diffTrue=Number(trueOut-fyndOut)/Number(fyndOut)*1e4;
console.log(`TRUE vs Fynd      : ${diffTrue>=0?'+':''}${diffTrue.toFixed(1)} bps  ${trueOut>=fyndOut?'(MATCH-OR-EXCEED ✓)':'(BELOW ✗)'}`);
const inflate=Number(pfw.totalOut-trueOut)/Number(trueOut)*1e4;
console.log(`reported vs true  : +${inflate.toFixed(1)} bps double-count inflation`);
process.exit(0);
