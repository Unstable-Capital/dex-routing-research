// Demonstrate Fynd's probe units bug: probe uses gas-in-OUTPUT-token units as an
// INPUT-token amount. Sane for like-kind pairs (USDC->USDT), collapses for
// cross-decimal/price pairs (WETH->USDC). Our faithful replica reproduces both.

import 'dotenv/config';
process.env.HTTP_PROVIDER_1=process.env.RPC_URL_MAINNET; process.env.HTTP_PROVIDER_8453=process.env.RPC_URL_BASE;
import { createPricingSystem } from './shared/pricingHelperWrapper.js';
import { buildGraph, buildGasContext } from './shared/fyndOracle.js';
import { findSingleRoute } from './algorithms/bellman-ford/bf.js';
import { findBestRoute } from './algorithms/path-frank-wolfe/pfw.js';

const T={WETH:'0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',USDC:'0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',USDT:'0xdac17f958d2ee523a2206206994597c13d831ec7',DAI:'0x6b175474e89094c44da98b954eedeac495271d0f',WBTC:'0x2260fac5e5542a773aa44fbcfedf7c193bc2c599',USDe:'0x4c9edd5852cd905f086c759e8383e09bff1e68b3'};

const pricing=await createPricingSystem({mainnet:process.env.RPC_URL_MAINNET,base:process.env.RPC_URL_BASE});
await pricing.initAll({chain:'mainnet'});
const bn=await pricing.systems.mainnet.helper.provider.getBlockNumber();
console.log(`block ${bn}\n`);

const cases=[
  {label:'WETH->USDC (cross)', src:T.WETH, dst:T.USDC, conns:[T.USDT,T.DAI,T.WBTC], amt:2000n*10n**18n, inDec:18},
  {label:'USDC->USDT (like-kind)', src:T.USDC, dst:T.USDT, conns:[T.DAI,T.USDe], amt:50000000n*10n**6n, inDec:6},
];

// replicate fynd's average price impact roughly via the BF single path's first/last edge spot
function pi(single){
  const first=single.hops[0].edge, last=single.hops[single.hops.length-1].edge;
  let mpp=1; for(const h of single.hops){const e=h.edge; mpp*=e.spotRate*Math.pow(10,e.fromDecimals-e.toDecimals);}
  const ain=Number(single.hops[0].amountIn)/Math.pow(10,first.fromDecimals);
  const aout=Number(single.amountOut)/Math.pow(10,last.toDecimals);
  return 1 - (aout/(ain*mpp));
}

for(const c of cases){
  const g=await buildGraph({pricing,chain:'mainnet',src:c.src,dst:c.dst,connectors:c.conns,totalAmount:c.amt,blockNumber:bn});
  const gas=await buildGasContext({pricing,chain:'mainnet',nodes:[...g.nodes],blockNumber:bn});
  const single=findSingleRoute({edgesFrom:g.edgesFrom,src:c.src,dst:c.dst,orderAmount:c.amt,maxHops:3,gas});
  if(!single){console.log(`${c.label}: no route\n`);continue;}
  const PI=pi(single);
  const tpwIn=gas.tokenPerWei.get(c.src.toLowerCase());
  const tpwOut=gas.tokenPerWei.get(c.dst.toLowerCase());
  const gasWei=Number(single.totalGas)*Number(gas.gasPriceWei);
  const gasOut=gasWei*tpwOut;       // fynd: output-token units
  const gasIn=gasWei*tpwIn;         // correct: input-token units
  const fyndProbe=Math.ceil(gasOut/PI);
  const correctProbe=Math.ceil(gasIn/PI);
  const r=findBestRoute({edgesFrom:g.edgesFrom,src:c.src,dst:c.dst,orderAmount:c.amt,config:{maxHops:3,probeMode:'gas'},gas});

  console.log(`=== ${c.label} ===`);
  console.log(`  price_impact = ${PI.toFixed(6)}`);
  console.log(`  tokenPerWei[in]=${tpwIn.toExponential(3)}  tokenPerWei[out]=${tpwOut.toExponential(3)}  ratio in/out=${(tpwIn/tpwOut).toExponential(2)}`);
  console.log(`  FYND probe   = ${fyndProbe.toExponential(3)} (used as input units = ${(fyndProbe/Math.pow(10,c.inDec)).toExponential(2)} ${c.label.split('->')[0]})`);
  console.log(`  CORRECT probe= ${correctProbe.toExponential(3)} (= ${(correctProbe/Math.pow(10,c.inDec)).toExponential(2)} ${c.label.split('->')[0]})`);
  console.log(`  under/over-sized by ${(correctProbe/fyndProbe).toExponential(2)}x`);
  const maxProbe=Number(c.amt)*0.25;
  console.log(`  fynd probe vs 25% cap (${maxProbe.toExponential(2)}): ${fyndProbe>maxProbe?'EXCEEDS->None(no split)':'ok'}`);
  console.log(`  PFW result (fixed input-units gas probe): ${r.method}, ${r.paths.length} path(s)\n`);
}
process.exit(0);
