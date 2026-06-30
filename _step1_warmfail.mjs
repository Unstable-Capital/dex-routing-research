// Q2: are the UniV3 warm failures transient (node/RPC) or persistent (bad pool/token)?
// Reproduce the $10K set, warm with per-pool error capture, RETRY failures once.
// Transient → succeeds on retry; persistent → fails again with same error.
import 'dotenv/config';
process.env.HTTP_PROVIDER_1 = process.env.RPC_URL_MAINNET;
import { ethers } from 'ethers';
import fs from 'fs';
import { createPricingSystem } from './shared/pricingHelperWrapper.js';

const BLOCK = 25428624;
const data = JSON.parse(fs.readFileSync(`/tmp/univ3_pools_${BLOCK}.json`, 'utf8'));
const provider = new ethers.JsonRpcProvider(process.env.RPC_URL_MAINNET);
const NUM = {
  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48':{dec:6,price:1},'0xdac17f958d2ee523a2206206994597c13d831ec7':{dec:6,price:1},
  '0x6b175474e89094c44da98b954eedeac495271d0f':{dec:18,price:1},'0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2':{dec:18,price:0},
  '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599':{dec:8,price:0},
};
const aggIface = new ethers.Interface(['function latestAnswer() view returns (int256)']);
const feed=async a=>Number(aggIface.decodeFunctionResult('latestAnswer',await provider.call({to:a,data:aggIface.encodeFunctionData('latestAnswer')},BLOCK))[0])/1e8;
NUM['0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'].price=await feed('0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419');
NUM['0x2260fac5e5542a773aa44fbcfedf7c193bc2c599'].price=await feed('0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c');

const valuable=[];
for(const p of data.pools){const n0=NUM[p.token0],n1=NUM[p.token1];if(n0)valuable.push({...p,numToken:p.token0,num:n0});else if(n1)valuable.push({...p,numToken:p.token1,num:n1});}
const MC3='0xcA11bde05977b3631167028862bE2a173976CA11';
const mcIface=new ethers.Interface(['function aggregate3((address target,bool allowFailure,bytes callData)[] calls) view returns ((bool success,bytes returnData)[])']);
const erc=new ethers.Interface(['function balanceOf(address) view returns (uint256)']);
for(let i=0;i<valuable.length;i+=400){
  const batch=valuable.slice(i,i+400);
  const calls=batch.map(p=>({target:p.numToken,allowFailure:true,callData:erc.encodeFunctionData('balanceOf',[p.address])}));
  let res;try{res=mcIface.decodeFunctionResult('aggregate3',await provider.call({to:MC3,data:mcIface.encodeFunctionData('aggregate3',[calls])},BLOCK))[0];}catch{for(const p of batch)p.tvl=0;continue;}
  for(let j=0;j<batch.length;j++){const rr=res[j];let bal=0n;if(rr.success&&rr.returnData!=='0x'){try{bal=BigInt(rr.returnData);}catch{}}batch[j].tvl=2*(Number(bal)/10**batch[j].num.dec)*batch[j].num.price;}
}
const filtered=valuable.filter(p=>p.tvl>=10000);
console.log(`$10K set: ${filtered.length} pools\n`);

const pricing=await createPricingSystem({mainnet:process.env.RPC_URL_MAINNET});
const uni=pricing.systems.mainnet.svc.getDexByKey('UniswapV3');
await uni.initializePricing(BLOCK);

async function warm(p){try{const pool=await uni.getPool(p.token0,p.token1,BigInt(p.fee),BLOCK);if(pool&&pool.getState&&pool.getState(BLOCK))return{ok:true};return{ok:false,err:'no-state(null)'};}catch(e){return{ok:false,err:(e.message||String(e)).slice(0,60)};}}

const fails=[];
for(const p of filtered){const r=await warm(p);if(!r.ok)fails.push({p,err:r.err});}
console.log(`first pass: ${filtered.length-fails.length} ok, ${fails.length} failed`);

// RETRY the failures once
let recovered=0;const persist=[];
for(const f of fails){const r=await warm(f.p);if(r.ok)recovered++;else persist.push({...f,err2:r.err});}
console.log(`retry: ${recovered} recovered (TRANSIENT), ${persist.length} still fail (PERSISTENT)\n`);

// categorize persistent error messages
const cats={};
for(const f of persist){const k=f.err2.replace(/0x[0-9a-f]+/gi,'0x…').replace(/\d+/g,'N').slice(0,40);cats[k]=(cats[k]||0)+1;}
console.log('persistent failure categories:');
for(const [k,n] of Object.entries(cats).sort((a,b)=>b[1]-a[1])) console.log(`  ${String(n).padStart(4)}  ${k}`);
process.exit(0);
