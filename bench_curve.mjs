// Benchmark the 2 lazy Curve factory adapters (CurveV1Factory, CurveV1StableNg):
// discover → read coins/balances → TVL filter (>$10k). Self-contained (own RPC helpers)
// so it doesn't touch shared/ files other agents may be editing.
//
// Curve differs from V2/V3: multi-coin StableSwap pools (2–8 coins), enumerated via the
// factory's pool_count()/pool_list(i); TVL = sum of coin values; state is POLL-based.
import 'dotenv/config';
import { ethers } from 'ethers';
import { buildAnchors, ANCHORS } from './shared/ethPricing.js';

const RPC = process.env.RPC_URL_MAINNET;
const BLOCK = 25428624, BLK = '0x' + BLOCK.toString(16), THRESHOLD_USD = 10000;
const provider = new ethers.JsonRpcProvider(RPC);
const ZERO = '0x0000000000000000000000000000000000000000';

// mainnet factory registries (from dex-lib curve-v1-factory + curve-v1-stable-ng config)
const REGISTRIES = {
  CurveV1Factory:   ['0xB9fC157394Af804a3578134A6585C0dc9cc990d4', '0x4f8846ae9380b90d2e71d5e3d042dff3e7ebb40d'],
  CurveV1StableNg:  ['0x6A8cbed756804B16E05E741eDaBd5cB544AE21bf'],
};
const MAX_COINS = 8;

const iface = new ethers.Interface([
  'function pool_count() view returns (uint256)',
  'function pool_list(uint256) view returns (address)',
  'function coins(uint256) view returns (address)',
  'function balances(uint256) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)',
]);
let id = 1;
async function batch(calls) {
  const body = calls.map((c, i) => ({ jsonrpc: '2.0', id: i, method: 'eth_call', params: [{ to: c.to, data: c.data }, BLK] }));
  const j = await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
  const out = new Array(calls.length); for (const it of j) out[it.id] = it.error ? null : it.result; return out;
}
async function pMap(items, fn, conc = 32) { const out = new Array(items.length); let i = 0; await Promise.all(Array.from({ length: conc }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } })); return out; }
const chunk = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
const addrOf = r => (r && r.length >= 66) ? '0x' + r.slice(26, 66) : null;
const u = r => (r && r !== '0x') ? BigInt(r) : null;
const t = () => Date.now();

// ---- price map (in ETH) ----
const anchors = await buildAnchors({ provider, block: BLOCK });
const ethUsd = anchors.ethUsd, usdEth = 1 / ethUsd;
const priceEth = new Map();
for (const [a, p] of anchors.prices) priceEth.set(a.toLowerCase(), p);
const WETHp = priceEth.get(ANCHORS.WETH.toLowerCase()) ?? 1;
const WBTCp = priceEth.get(ANCHORS.WBTC.toLowerCase());
const ETH_PEGGED = ['0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee','0xae7ab96520de3a18e5e111b5eaab095312d7fe84','0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0','0x5e8422345238f34275888049021821e8e08caa1f','0xae78736cd615f374d3085123a210448e74fc6393','0xbe9895146f7af43049ca1c1ae358b0541ea49704','0xac3e018457b222d93114458476f3e3416abbe38f'];
const STABLE = ['0x853d955acef822db058eb8505911ed77f175b99e','0xf939e0a03fb07f59a73314e73794be0e57ac1b4e','0x5f98805a4e8be255a32880fdec7f6728c6568ba0','0x056fd409e1d7a124bd7017459dfea2f387b6d5cd','0x8e870d67f660d95d5be530380d0ec0bd388289e1','0x0000000000085d4780b73119b644ae5ecd22b376','0x57ab1ec28d129707052df4df418d58a2d46d5f51','0x99d8a9c45b2eca8864373a26d1459e3dff1e17f3','0x4c9edd5852cd905f086c759e8383e09bff1e68b3','0x6c3ea9036406852006290770bedfcaba0e23a0e8','0x40d16fc0246ad3160ccc09b8d0d3a2cd28ae6c2f','0xbc6da0fe9ad5f3b0d58160288917aa56653660e9',
  // base-pool LP tokens (metapools pair a coin with these) ≈ $1
  '0x6c3f90f043a72fa612cbac8115ee7e52bde6e490', /* 3CRV */ '0x3175df0976dfa876431c2e9ee6bc45b65d3473cc', /* crvFRAX */ '0x1aef73d49dedc4b1778d0706583995958dc862e6', /* mUSD-3CRV */ '0xc25a3a3b969415c80451098fa907ec722572917f', /* sUSD base */ '0x075b1bb99792c9e1041ba13afef80c91a1e70fb3', /* sbtcCRV */ '0x051d7e5609917bd9b73f04bac0ded8dd46a74301' /* sBTC2 */];
for (const a of ETH_PEGGED) priceEth.set(a, WETHp);
for (const a of STABLE) priceEth.set(a, usdEth);
const BTC = ['0x18084fba666a33d37592fa2633fd49a74dd93a88','0xfe18be6b3bd88a2d2a7f928d00292e7a9963cfc6','0xeb4c2781e4eba804ce9a9803c67d0893436bb27d'];
if (WBTCp) for (const a of BTC) priceEth.set(a, WBTCp);

const decCache = new Map(); Object.entries({[ANCHORS.WETH]:18,[ANCHORS.USDC]:6,[ANCHORS.USDT]:6,[ANCHORS.DAI]:18,[ANCHORS.WBTC]:8}).forEach(([a,d])=>decCache.set(a.toLowerCase(),d));

async function discover(registry) {
  const cnt = (await batch([{ to: registry, data: iface.encodeFunctionData('pool_count') }]))[0];
  const N = (cnt && cnt !== '0x') ? Number(BigInt(cnt)) : 0;
  const idx = Array.from({ length: N }, (_, i) => i);
  const parts = await pMap(chunk(idx, 400), async b => (await batch(b.map(i => ({ to: registry, data: iface.encodeFunctionData('pool_list', [i]) })))).map(addrOf));
  return parts.flat().filter(a => a && a !== ZERO);
}

async function readPools(pools) {
  // coins(0..MAX) + balances(0..MAX) per pool; a revert (null) marks end of coins
  const coins = new Map(), bals = new Map();
  await pMap(chunk(pools, 100), async b => {
    const calls = [];
    for (const p of b) for (let i = 0; i < MAX_COINS; i++) { calls.push({ to: p, data: iface.encodeFunctionData('coins', [i]) }); calls.push({ to: p, data: iface.encodeFunctionData('balances', [i]) }); }
    const r = await batch(calls);
    b.forEach((p, k) => {
      const cs = [], bs = [];
      for (let i = 0; i < MAX_COINS; i++) { const c = addrOf(r[(k*MAX_COINS+i)*2]); const bal = u(r[(k*MAX_COINS+i)*2+1]); if (!c || c === ZERO) break; cs.push(c.toLowerCase()); bs.push(bal ?? 0n); }
      coins.set(p, cs); bals.set(p, bs);
    });
  });
  // decimals for coins not cached
  const need = [...new Set([...coins.values()].flat().filter(c => !decCache.has(c)))];
  await pMap(chunk(need, 400), async b => { const r = await batch(b.map(c => ({ to: c, data: iface.encodeFunctionData('decimals') }))); b.forEach((c, k) => { const d = u(r[k]); if (d != null && d > 0n && d <= 36n) decCache.set(c, Number(d)); }); });
  return { coins, bals };
}

function tvlUsd(cs, bs) {
  let v = 0, priced = 0;
  for (let i = 0; i < cs.length; i++) { const pe = priceEth.get(cs[i]); if (pe == null) continue; priced++; v += (Number(bs[i]) / 10 ** (decCache.get(cs[i]) ?? 18)) * pe; }
  return { usd: v * ethUsd, priced, n: cs.length };
}

// getLogs by pool address over a window → set of pools with ANY activity (Curve balance-
// changing events all come from the pool). Used for our-infra steady-state delta.
async function activePools(addrs, fromB, toB) {
  const logs = await provider.send('eth_getLogs', [{ address: addrs, fromBlock: '0x' + fromB.toString(16), toBlock: '0x' + toB.toString(16) }]);
  return new Set(logs.map(l => l.address.toLowerCase()));
}

console.log(`Curve factory benchmark @ block ${BLOCK}, ethUsd=$${ethUsd.toFixed(0)}, threshold $${THRESHOLD_USD}\n`);
for (const [key, regs] of Object.entries(REGISTRIES)) {
  let t0 = t(); const pools = [];
  for (const r of regs) pools.push(...await discover(r));
  const uniq = [...new Set(pools.map(p => p.toLowerCase()))];
  const dsec = (t() - t0) / 1000;
  t0 = t();
  const { coins, bals } = await readPools(uniq);
  const rsec = (t() - t0) / 1000;
  let comp = 0; const survivors = [];
  for (const p of uniq) { const cs = coins.get(p) || []; if (!cs.length) continue; const { usd, priced } = tvlUsd(cs, bals.get(p)); if (priced > 0) comp++; if (usd >= THRESHOLD_USD) survivors.push(p); }
  console.log(`${key.padEnd(16)} discover ${uniq.length.toString().padStart(4)} pools ${dsec.toFixed(1)}s | read+tvl ${rsec.toFixed(1)}s | computable ${comp} | survivors(>$10k) ${survivors.length}`);

  // ---- WARM: quote each survivor via on-chain StableSwap get_dy(0,1, 1 unit of coin0) ----
  t0 = t(); let ok = 0, fail = 0;
  await pMap(chunk(survivors, 100), async b => {
    const r = await batch(b.map(p => { const d0 = decCache.get((coins.get(p)[0])) ?? 18; return { to: p, data: iface.encodeFunctionData('get_dy', [0, 1, 10n ** BigInt(d0)]) }; }));
    b.forEach((p, k) => { const q = u(r[k]); if (q != null && q > 0n) ok++; else fail++; });
  });
  const wsec = (t() - t0) / 1000;
  console.log(`${' '.repeat(16)} WARM (get_dy per survivor): ok ${ok} fail ${fail}  ${wsec.toFixed(1)}s`);

  // ---- STEADY-STATE: our-infra delta vs dex-lib poll-all ----
  // our infra: which survivors had activity in the last 200 blocks → re-read only those balances
  t0 = t();
  const active = await activePools(survivors, BLOCK - 200, BLOCK);
  const activeSurv = survivors.filter(p => active.has(p));
  await pMap(chunk(activeSurv, 100), async b => { const calls = []; for (const p of b) for (let i = 0; i < (coins.get(p).length); i++) calls.push({ to: p, data: iface.encodeFunctionData('balances', [i]) }); await batch(calls); });
  const stOurs = (t() - t0) / 1000;
  // dex-lib poll: re-read balances for ALL survivors every cycle
  t0 = t();
  await pMap(chunk(survivors, 100), async b => { const calls = []; for (const p of b) for (let i = 0; i < (coins.get(p).length); i++) calls.push({ to: p, data: iface.encodeFunctionData('balances', [i]) }); await batch(calls); });
  const stPoll = (t() - t0) / 1000;
  console.log(`${' '.repeat(16)} STEADY 200-blk: ours(event-delta ${activeSurv.length}/${survivors.length} active) ${stOurs.toFixed(2)}s | dex-lib poll-all ${stPoll.toFixed(2)}s\n`);
}
process.exit(0);
