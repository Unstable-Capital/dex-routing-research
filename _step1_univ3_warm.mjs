// Step 1 — TVL-filter the enumerated UniV3 universe + warm (generateState) it.
// NOTE on "no connector list": the routing graph stays connector-free — we enumerate
// EVERY pool. The numeraire set below is used ONLY to *value* a pool's TVL (oracle-
// priced), exactly like Tycho values reserves in ETH terms. Pools with no numeraire
// side are reported as "unvaluable" (still discovered, just not TVL-rankable cheaply).
import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
process.env.HTTP_PROVIDER_8453 = process.env.RPC_URL_BASE;
import { ethers } from 'ethers';
import fs from 'fs';
import { createPricingSystem } from './shared/pricingHelperWrapper.js';

const BLOCK = Number(process.argv[2]);
const data = JSON.parse(fs.readFileSync(`/tmp/univ3_pools_${BLOCK}.json`, 'utf8'));
const pools = data.pools;
console.log(`loaded ${pools.length} enumerated UniV3 pools @ block ${BLOCK}\n`);

const rss = () => { if (global.gc) global.gc(); return process.memoryUsage().rss; };
const mb = b => (b/1024/1024).toFixed(0);
const provider = new ethers.JsonRpcProvider(process.env.RPC_URL_MAINNET);

const NUM = { // address → {sym, decimals, priceUSD(set below)}
  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': { sym:'USDC', dec:6, price:1 },
  '0xdac17f958d2ee523a2206206994597c13d831ec7': { sym:'USDT', dec:6, price:1 },
  '0x6b175474e89094c44da98b954eedeac495271d0f': { sym:'DAI',  dec:18, price:1 },
  '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': { sym:'WETH', dec:18, price:0 },
  '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599': { sym:'WBTC', dec:8, price:0 },
};
// oracle prices at the block (Chainlink ETH/USD, BTC/USD)
const FEED = '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419', BFEED = '0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c';
const aggIface = new ethers.Interface(['function latestAnswer() view returns (int256)']);
async function feed(addr){ const r = await provider.call({to:addr, data:aggIface.encodeFunctionData('latestAnswer')}, BLOCK); return Number(aggIface.decodeFunctionResult('latestAnswer', r)[0])/1e8; }
NUM['0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'].price = await feed(FEED);
NUM['0x2260fac5e5542a773aa44fbcfedf7c193bc2c599'].price = await feed(BFEED);
console.log(`oracle @${BLOCK}: WETH=$${NUM['0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'].price.toFixed(0)}  WBTC=$${NUM['0x2260fac5e5542a773aa44fbcfedf7c193bc2c599'].price.toFixed(0)}\n`);

// pools with a numeraire side
const valuable = [];
for (const p of pools) {
  const n0 = NUM[p.token0], n1 = NUM[p.token1];
  if (n0) valuable.push({ ...p, numToken: p.token0, num: n0 });
  else if (n1) valuable.push({ ...p, numToken: p.token1, num: n1 });
}
console.log(`pools with a numeraire side (TVL-valuable): ${valuable.length} / ${pools.length} (${(valuable.length/pools.length*100).toFixed(0)}%)`);

// batch balanceOf(numToken, pool) at the block via multicall3
const MC3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const mcIface = new ethers.Interface(['function aggregate3((address target,bool allowFailure,bytes callData)[] calls) view returns ((bool success,bytes returnData)[])']);
const erc = new ethers.Interface(['function balanceOf(address) view returns (uint256)']);
async function balances(batch){
  const calls = batch.map(p => ({ target:p.numToken, allowFailure:true, callData: erc.encodeFunctionData('balanceOf',[p.address]) }));
  const r = await provider.call({ to:MC3, data: mcIface.encodeFunctionData('aggregate3',[calls]) }, BLOCK);
  return mcIface.decodeFunctionResult('aggregate3', r)[0];
}
const tB = Date.now();
let done = 0;
for (let i=0;i<valuable.length;i+=400){
  const batch = valuable.slice(i,i+400);
  let res; try { res = await balances(batch); } catch { for(const p of batch) p.tvl=0; done+=batch.length; continue; }
  for (let j=0;j<batch.length;j++){
    const p = batch[j], rr = res[j];
    let bal = 0n; if (rr.success && rr.returnData!=='0x') { try { bal = BigInt(rr.returnData); } catch {} }
    const amt = Number(bal)/10**p.num.dec;
    p.tvl = 2 * amt * p.num.price; // both sides ≈ numeraire value
  }
  done += batch.length;
  if (done % 4000 === 0) process.stderr.write(`\r  TVL ${done}/${valuable.length}`);
}
console.log(`\nTVL computed for ${valuable.length} pools in ${((Date.now()-tB)/1000).toFixed(1)}s`);

for (const thr of [10000, 50000, 100000, 250000]) {
  const n = valuable.filter(p => p.tvl >= thr).length;
  console.log(`  TVL ≥ $${thr.toLocaleString()}: ${n} pools`);
}

// warm the $10K set via dex-lib getPool (→ generateState), measured
const filtered = valuable.filter(p => p.tvl >= 10000).sort((a,b)=>b.tvl-a.tvl);
console.log(`\nwarming ${filtered.length} pools (TVL ≥ $10K) via getPool→generateState ...`);
const r0 = rss();
const pricing = await createPricingSystem({ mainnet: process.env.RPC_URL_MAINNET });
const sys = pricing.systems.mainnet;
const uni = sys.svc.getDexByKey('UniswapV3');
await uni.initializePricing(BLOCK);
const r1 = rss();
let warm=0, fail=0; const tW = Date.now();
for (const p of filtered) {
  try {
    const pool = await uni.getPool(p.token0, p.token1, BigInt(p.fee), BLOCK);
    if (pool && pool.getState && pool.getState(BLOCK)) warm++; else fail++;
  } catch { fail++; }
  if ((warm+fail) % 200 === 0) process.stderr.write(`\r  warmed ${warm}/${filtered.length}`);
}
const r2 = rss();
const secs=(Date.now()-tW)/1000;
console.log(`\nwarmed ${warm} pools (${fail} failed) in ${secs.toFixed(1)}s = ${(secs/Math.max(1,warm)*1000).toFixed(0)} ms/pool`);
console.log(`RAM: uni init +${mb(r1-r0)}MB, warming +${mb(r2-r1)}MB = ${((r2-r1)/Math.max(1,warm)/1024).toFixed(1)} KB/pool`);
console.log(`total UniV3 warm-set RSS contribution: ${mb(r2-r0)}MB for ${warm} hot pools`);
process.exit(0);
