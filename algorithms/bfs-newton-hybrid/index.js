import { config } from 'dotenv';
config({ path: './.env' });

import { loadDataset } from '../../shared/datasetLoader.js';
import { createAdapterSystem } from '../../shared/adapterWrapper.js';
import { discoverPools } from '../../shared/poolDiscovery.js';
import { validateResults } from '../../shared/quoteValidator.js';
import { routeRecord } from './router.js';
import { computeEthToOutputRate, getBaseFeePerGas } from '../bounded-dfs/rateUtils.js';

const FALLBACK_EXCHANGES_MAINNET = [
  'UniswapV3', 'UniswapV4', 'CurveV1StableNg', 'BalancerV3', 'MaverickV2', 'SolidlyV3',
  'FluidDex', 'EkuboV3', 'wstETH', 'LitePsm', 'Spark', 'sUSDe', 'SkyConverter'
];
const FALLBACK_EXCHANGES_BASE = [
  'AerodromeSlipstream', 'AerodromeSlipstreamNewFactory', 'Aerodrome', 'PancakeswapV3', 'UniswapV3',
  'MaverickV2', 'SolidlyV3', 'CurveV1StableNg', 'BalancerV3', 'wstETH'
];

const DISCOVERY_FRACTIONS = [[0, 1], [1, 1000], [5, 1000], [1, 100], [5, 100],
  [1, 10], [2, 10], [3, 10], [5, 10], [7, 10], [85, 100], [95, 100], [1, 1]];

async function main() {
  const datasetPath = process.argv.find((a, i) => process.argv[i - 1] === '--dataset') || 'data/dc_routes.ndjson';

  const rpcUrls = {
    mainnet: process.env.RPC_URL_MAINNET,
    base: process.env.RPC_URL_BASE
  };
  if (!rpcUrls.mainnet) throw new Error('RPC_URL_MAINNET not found in .env');

  const adapters = await createAdapterSystem(rpcUrls);
  const records = loadDataset(datasetPath);
  console.error(`Loaded ${records.length} records`);

  const results = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    console.error(`\n[${i + 1}/${records.length}] ${record.chain} ${record.pair} ${record.displayAmount} block=${record.blockNumber}`);

    try {
      const result = await processRecord(record, adapters, rpcUrls);
      results.push(result);
      console.log(JSON.stringify(result));
    } catch (err) {
      console.error(`  ERROR: ${err.message}`);
      const errorResult = {
        chain: record.chain,
        pair: record.pair,
        amount: record.amount.toString(),
        displayAmount: record.displayAmount,
        blockNumber: record.blockNumber,
        error: err.message,
        prototypeOutput: '0',
        bestAggregatorOutput: record.bestGrossOutput.toString(),
        ratio: 0,
        withinThreshold: false,
        withinThreshold10pct: false,
        method: 'bfs-newton-hybrid'
      };
      results.push(errorResult);
      console.log(JSON.stringify(errorResult));
    }
  }

  const summary = validateResults(results);
  const within10pct = results.filter(r => !r.error && r.withinThreshold10pct).length;
  const validCount = results.filter(r => !r.error && !r.zeroBaseline).length;
  const hardFloorRate = validCount > 0 ? within10pct / validCount : 0;

  console.error('\n=== SUMMARY ===');
  console.error(`Total records: ${summary.total}`);
  console.error(`Errors: ${summary.errors}`);
  console.error(`Within 0.05% (target): ${summary.withinThreshold} / ${summary.total} (${(summary.passRate * 100).toFixed(1)}%)`);
  console.error(`Within 10% (hard floor): ${within10pct} / ${validCount} (${(hardFloorRate * 100).toFixed(1)}%)`);
  console.error(`Average ratio: ${summary.avgRatio.toFixed(4)}`);
  console.error(`Median ratio: ${summary.medianRatio.toFixed(4)}`);
  console.error(`Worst ratio: ${summary.worstRatio.toFixed(4)} (${summary.worstRecord?.pair} ${summary.worstRecord?.displayAmount})`);
  console.error(`HARD FLOOR PASS: ${hardFloorRate >= 0.80 ? 'YES' : 'NO'} (need 80%)`);
  console.error(`TARGET PASS: ${summary.passRate >= 0.95 ? 'YES' : 'NO'} (need 95%)`);

  console.error('\n=== BY PAIR ===');
  for (const [pair, stats] of summary.byPair) {
    console.error(`  ${pair}: ${stats.withinThreshold}/${stats.count} pass, avg=${stats.avgRatio.toFixed(4)}`);
  }

  // Hybrid-specific diagnostics
  const splitCount = results.filter(r => r.routeType === 'bfs-newton-split').length;
  const singleCount = results.filter(r => r.routeType === 'bfs-newton-single').length;
  const gasAwareSwitches = results.filter(r => r.gasAwareSwitched).length;

  console.error(`\n=== HYBRID DIAGNOSTICS ===`);
  console.error(`Split routes: ${splitCount} / ${results.length}`);
  console.error(`Single pool routes: ${singleCount}`);
  console.error(`Gas-aware switches to single pool: ${gasAwareSwitches}`);

  const validResults = results.filter(r => !r.error && r.routesConsidered != null);
  if (validResults.length > 0) {
    const avgCandidates = validResults.reduce((s, r) => s + (r.bfsCandidatesCount || 0), 0) / validResults.length;
    console.error(`Avg BFS candidates: ${avgCandidates.toFixed(1)}`);
  }

  const newtonResults = results.filter(r => r.refinementMethod && !r.error);
  if (newtonResults.length > 0) {
    const methods = {};
    for (const r of newtonResults) {
      methods[r.refinementMethod] = (methods[r.refinementMethod] || 0) + 1;
    }
    console.error(`Refinement methods: ${JSON.stringify(methods)}`);
  }

  adapters.close();
  process.exit(hardFloorRate >= 0.80 ? 0 : 1);
}

async function processRecord(record, adapters, rpcUrls) {
  const { chain, srcToken, destToken, amount: inputAmount, blockNumber } = record;
  const { directPools, multiHopPaths } = discoverPools(record);
  console.error(`  Found ${directPools.length} direct pools, ${multiHopPaths.length} multi-hop paths`);

  const FALLBACK_EXCHANGES = chain === 'base' ? FALLBACK_EXCHANGES_BASE : FALLBACK_EXCHANGES_MAINNET;
  const quotedAddresses = new Set(directPools.map(p => p.poolAddress.toLowerCase()));
  const allDirectPools = [...directPools];

  const discoveryAmounts = DISCOVERY_FRACTIONS.map(([n, d]) => {
    if (n === 0) return 0n;
    const r = (inputAmount * BigInt(n)) / BigInt(d);
    return r > 0n ? r : 1n;
  });

  for (const exchange of FALLBACK_EXCHANGES) {
    try {
      const quotes = await adapters.quotePool({
        chain, exchange, srcToken, destToken,
        amounts: discoveryAmounts, blockNumber, poolAddresses: []
      });
      if (quotes) {
        for (const pq of quotes) {
          if (!pq.prices || pq.prices.every(p => p === 0n)) continue;
          const addr = (pq.poolAddress || 'unknown').toLowerCase();
          if (quotedAddresses.has(addr)) continue;
          quotedAddresses.add(addr);
          allDirectPools.push({
            exchange,
            poolAddress: pq.poolAddress || `fallback:${exchange}`,
            srcToken: srcToken.address,
            destToken: destToken.address,
            srcTokenInfo: srcToken,
            destTokenInfo: destToken,
            hopIndex: 0,
            totalHops: 1
          });
        }
      }
    } catch {}
  }
  if (allDirectPools.length > directPools.length) {
    console.error(`  Fallback discovery added ${allDirectPools.length - directPools.length} pools`);
  }

  const gasPrice = await getBaseFeePerGas(rpcUrls[chain] || rpcUrls.mainnet, blockNumber);
  const ethToOutputRate = await computeEthToOutputRate(adapters, chain, destToken, blockNumber);

  const routeResult = await routeRecord({
    adapters, record, directPools: allDirectPools, multiHopPaths, gasPrice, ethToOutputRate
  });

  if (record.bestGrossOutput === 0n) {
    return {
      chain: record.chain, pair: record.pair,
      amount: record.amount.toString(), displayAmount: record.displayAmount, blockNumber,
      prototypeOutput: routeResult.totalOutput.toString(),
      bestAggregatorOutput: '0',
      ratio: 0, withinThreshold: false, withinThreshold10pct: false,
      zeroBaseline: true,
      gasEstimate: routeResult.gasEstimate,
      routeType: routeResult.routeType,
      method: 'bfs-newton-hybrid',
      bfsCandidatesCount: routeResult.bfsCandidatesCount,
      refinementMethod: routeResult.refinementMethod,
      newtonConvergedCount: routeResult.newtonConvergedCount,
      priceDivergence: routeResult.priceDivergence,
      poolCount: allDirectPools.length,
      allocations: routeResult.allocations || []
    };
  }

  const ratio = Number(routeResult.totalOutput) / Number(record.bestGrossOutput);

  return {
    chain: record.chain,
    pair: record.pair,
    amount: record.amount.toString(),
    displayAmount: record.displayAmount,
    blockNumber,
    prototypeOutput: routeResult.totalOutput.toString(),
    bestAggregatorOutput: record.bestGrossOutput.toString(),
    ratio: parseFloat(ratio.toFixed(6)),
    withinThreshold: ratio >= 0.9995,
    withinThreshold10pct: ratio >= 0.90,
    gasEstimate: routeResult.gasEstimate,
    routeType: routeResult.routeType,
    method: 'bfs-newton-hybrid',
    routesConsidered: routeResult.routesConsidered,
    quotesGenerated: routeResult.quotesGenerated,
    bfsNodesExplored: routeResult.bfsNodesExplored,
    bfsCandidatesCount: routeResult.bfsCandidatesCount,
    splitsUsed: routeResult.splitsUsed,
    percentageAllocations: routeResult.percentageAllocations,
    deduplicationMode: routeResult.deduplicationMode,
    gasAwareSwitched: routeResult.gasAwareSwitched,
    gasAdjustedOutput: routeResult.gasAdjustedOutput,
    refinementMethod: routeResult.refinementMethod,
    newtonConvergedCount: routeResult.newtonConvergedCount,
    newtonBestSeenCount: routeResult.newtonBestSeenCount,
    bisectionFallbackCount: routeResult.bisectionFallbackCount,
    bfsFallbackCount: routeResult.bfsFallbackCount,
    priceDivergence: routeResult.priceDivergence,
    newtonIterations: routeResult.newtonIterations,
    gasPrice: gasPrice.toString(),
    ethToOutputRate: ethToOutputRate.toString(),
    poolCount: allDirectPools.length,
    allocations: routeResult.allocations || []
  };
}

main().catch(e => { console.error(e); process.exit(1); });
