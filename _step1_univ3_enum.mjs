// Step 1 — lazy enumeration (UniswapV3), fully connector-free.
// Enumerate EVERY UniV3 pool from the factory's PoolCreated logs on reth up to a
// fixed block. No pair list, no connectors — the pool universe straight from chain.
// Saves the full set to /tmp for the TVL-filter + warm step.
import 'dotenv/config';

const RPC = process.env.RPC_URL_MAINNET;
const FACTORY = '0x1f98431c8ad98523631ae4a59f267346ea31f984';
const DEPLOY_BLOCK = 12369621;
const POOL_CREATED = '0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118';
const TARGET_BLOCK = Number(process.argv[2] || 0); // 0 → head

let id = 1;
async function rpc(method, params) {
  const r = await fetch(RPC, { method:'POST', headers:{'content-type':'application/json'},
    body: JSON.stringify({ jsonrpc:'2.0', id:id++, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message || JSON.stringify(j.error)}`);
  return j.result;
}
const hexAddr = topic => '0x' + topic.slice(26); // 32-byte topic → 20-byte address

const head = TARGET_BLOCK || parseInt(await rpc('eth_blockNumber', []), 16);
console.log(`enumerating UniV3 pools  factory=${FACTORY}  blocks ${DEPLOY_BLOCK}..${head}`);

const pools = [];
const t0 = Date.now();
let from = DEPLOY_BLOCK, span = 1_000_000, queries = 0, capHits = 0;
while (from <= head) {
  const to = Math.min(from + span - 1, head);
  let logs;
  try {
    logs = await rpc('eth_getLogs', [{
      address: FACTORY, topics: [POOL_CREATED],
      fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16),
    }]);
    queries++;
  } catch (e) {
    // reth log/response cap → halve the span and retry
    if (/limit|exceed|too many|20000|10000|response|range/i.test(e.message) && span > 1) {
      capHits++; span = Math.max(1, Math.floor(span / 2)); continue;
    }
    throw e;
  }
  for (const l of logs) {
    pools.push({
      pool: hexAddr(l.topics[3] ? l.data.slice(0, 66) /*unused*/ : ''), // overwritten below
      token0: hexAddr(l.topics[1]),
      token1: hexAddr(l.topics[2]),
      fee: parseInt(l.topics[3], 16),
      // data = tickSpacing (int24, 32B) + pool (address, 32B)
      address: '0x' + l.data.slice(2 + 64 + 24, 2 + 64 + 64),
      block: parseInt(l.blockNumber, 16),
    });
  }
  if (logs.length > 5000 && span < 1_000_000) span = Math.min(1_000_000, span * 2); // grow back when sparse
  from = to + 1;
  if (queries % 10 === 0) process.stderr.write(`\r  ${pools.length} pools, block ${to}, span ${span}, ${queries}q`);
}
const secs = (Date.now() - t0) / 1000;
console.log(`\nDISCOVERED ${pools.length} UniV3 pools in ${secs.toFixed(1)}s (${queries} getLogs queries, ${capHits} cap-halvings)`);

// quick shape stats — no connectors used, just describing the raw universe
const byFee = {};
const tokenDegree = new Map();
for (const p of pools) {
  byFee[p.fee] = (byFee[p.fee] || 0) + 1;
  tokenDegree.set(p.token0, (tokenDegree.get(p.token0) || 0) + 1);
  tokenDegree.set(p.token1, (tokenDegree.get(p.token1) || 0) + 1);
}
console.log('pools by fee tier:', byFee);
console.log(`unique tokens across all pools: ${tokenDegree.size}`);
const topHubs = [...tokenDegree.entries()].sort((a,b)=>b[1]-a[1]).slice(0,8);
console.log('top hub tokens by pool-degree:', topHubs.map(([a,n])=>`${a.slice(0,8)}:${n}`).join(' '));

const fs = await import('fs');
const out = `/tmp/univ3_pools_${head}.json`;
fs.writeFileSync(out, JSON.stringify({ block: head, factory: FACTORY, count: pools.length, pools }));
console.log(`saved → ${out}`);
process.exit(0);
