// Cost-only: per-token pricing time, unrestricted (all adapters) vs bounded to the
// major AMMs. Answers "one batched eth_call or more?" and "how long?".
import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import { ethers } from 'ethers';
import fs from 'fs';
import { createPricingSystem } from './shared/pricingHelperWrapper.js';
import { buildAnchors, makeEthPricer, ANCHORS } from './shared/ethPricing.js';

const BLOCK = 25428624;
const pools = JSON.parse(fs.readFileSync(`/tmp/univ3_pools_${BLOCK}.json`, 'utf8')).pools;
const provider = new ethers.JsonRpcProvider(process.env.RPC_URL_MAINNET);
const anchorSet = new Set(Object.values(ANCHORS).map(a => a.toLowerCase()));

// pick distinct non-anchor tokens that share a pool with WETH (1-hop priceable)
const weth = ANCHORS.WETH.toLowerCase();
const oneHop = [...new Set(pools.filter(p => p.token0===weth || p.token1===weth)
  .map(p => p.token0===weth ? p.token1 : p.token0).filter(t => !anchorSet.has(t)))];

const pricing = await createPricingSystem({ mainnet: process.env.RPC_URL_MAINNET });
await pricing.initAll({ chain: 'mainnet' });
const anchors = await buildAnchors({ provider, block: BLOCK });
console.log(`anchors: ${anchors.ethCalls} eth_calls (WETH=$${anchors.ethUsd.toFixed(0)})\n`);

async function bench(label, dexKeys, n) {
  const sample = oneHop.slice(0, n);
  const pricer = makeEthPricer({ pricing, chain: 'mainnet', block: BLOCK, anchors, dexKeys });
  const t = Date.now();
  let ok = 0; for (const tok of sample) { if (await pricer.priceInEth(tok) != null) ok++; }
  const ms = Date.now() - t, st = pricer.stats();
  console.log(`${label}`);
  console.log(`  ${sample.length} tokens, ${ok} priced, ${st.quoteCalls} quote calls  →  ${(ms/sample.length).toFixed(0)} ms/token, ${(ms/1000).toFixed(1)}s total`);
  return ms / sample.length;
}

const msAll  = await bench('UNRESTRICTED (all ~69 adapters):', null, 12);
const msMaj  = await bench('BOUNDED to major AMMs (UniV3/V2/V4,Curve,Balancer,Pancake):',
  ['UniswapV3','UniswapV2','UniswapV4','CurveV1Factory','BalancerV2','PancakeswapV3'], 60);
const msUni  = await bench('BOUNDED to UniswapV3 only (the pool\'s own exchange):', ['UniswapV3'], 80);

const nTok = 56140; // priceable tokens ≤3 hops (from coverage run)
console.log(`\nfull priceable token set (~${nTok.toLocaleString()}), one-time per block, cached:`);
console.log(`  unrestricted: ~${(nTok*msAll/1000/60).toFixed(0)} min   majors: ~${(nTok*msMaj/1000/60).toFixed(1)} min   uniV3-only: ~${(nTok*msUni/1000/60).toFixed(1)} min`);
console.log(`note: each priceInEth = 1 quoteAllAdapters = getPoolIdentifiers + getPoolPrices (batched multicalls per adapter), NOT a single eth_call.`);
process.exit(0);
