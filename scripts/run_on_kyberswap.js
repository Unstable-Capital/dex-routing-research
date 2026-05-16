import { config } from 'dotenv';
config({ path: './.env' });

import { loadKyberswapDataset } from '../shared/kyberswapLoader.js';
import { createAdapterSystem } from '../shared/adapterWrapper.js';
import { buildSampleAmounts } from '../algorithms/marginal-price-bisection/pools.js';

const datasetPath = process.argv.find((a, i) => process.argv[i - 1] === '--dataset') || 'data/kyberswap_100.ndjson';
const maxRecords = parseInt(process.argv.find((a, i) => process.argv[i - 1] === '--max') || '100');

async function main() {
  const rpcUrls = { mainnet: process.env.RPC_URL_MAINNET, base: process.env.RPC_URL_BASE };
  const adapters = await createAdapterSystem(rpcUrls);
  const allRecords = loadKyberswapDataset(datasetPath);
  const records = allRecords.slice(0, maxRecords);
  const fastOnly = process.argv.includes('--fast');

  // Option B: init slow adapters once at latest block, then quote at historical blocks
  if (!fastOnly) {
    const chains = [...new Set(records.map(r => r.chain))];
    await adapters.initSlowAdapters(chains);
  }

  console.error(`\nTesting discoverAllPools on ${records.length} kyberswap records (${fastOnly ? 'fast only' : 'all adapters'})\n`);

  let totalRpc = 0;
  let totalTime = 0;
  let quotable = 0;

  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const amounts = buildSampleAmounts(r.amount);
    const { pools, rpcCalls, elapsedMs } = await adapters.discoverAllPools({
      chain: r.chain,
      srcToken: r.srcToken,
      destToken: r.destToken,
      amounts,
      blockNumber: r.blockNumber,
      fastOnly,
    });

    totalRpc += rpcCalls;
    totalTime += elapsedMs;
    if (pools.length > 0) quotable++;

    console.error(`[${i+1}/${records.length}] ${r.pair} ${r.displayAmount} block=${r.blockNumber}: ${pools.length} pools, ${rpcCalls} rpc, ${elapsedMs}ms`);
  }

  console.error(`\n=== SUMMARY ===`);
  console.error(`Records: ${records.length}`);
  console.error(`Quotable (>0 pools): ${quotable}/${records.length} (${(quotable/records.length*100).toFixed(1)}%)`);
  console.error(`Total RPC calls: ${totalRpc}`);
  console.error(`Avg RPC/record: ${(totalRpc/records.length).toFixed(1)}`);
  console.error(`Total time: ${(totalTime/1000).toFixed(1)}s`);
  console.error(`Avg time/record: ${(totalTime/records.length).toFixed(0)}ms`);

  adapters.close();
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
