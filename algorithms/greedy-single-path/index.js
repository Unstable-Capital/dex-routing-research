import { config } from 'dotenv';
config({ path: './.env' });

import { loadDataset } from '../../shared/datasetLoader.js';
import { createAdapterSystem } from '../../shared/adapterWrapper.js';
import { discoverPools } from '../../shared/poolDiscovery.js';
import { validateResults } from '../../shared/quoteValidator.js';
import { INTERMEDIARIES, TOKENS } from '../../shared/tokenConfig.js';
import { routeRecord } from './router.js';
import { computeEthToOutputRate, getBaseFeePerGas } from '../bounded-dfs/rateUtils.js';

const FALLBACK_EXCHANGES_MAINNET = [
  'UniswapV3', 'UniswapV4', 'CurveV1StableNg', 'BalancerV3', 'MaverickV2', 'SolidlyV3',
  'FluidDex', 'EkuboV3', 'wstETH', 'LitePsm', 'Spark', 'sUSDe', 'SkyConverter'
];
const FALLBACK_EXCHANGES_BASE = [
  'AerodromeSlipstream', 'AerodromeSlipstreamNewFactory', 'Aerodrome', 'PancakeswapV3',
  'UniswapV3', 'QuickSwapV4', 'SolidlyV3'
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
        method: 'cowswap-baseline'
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

  const singlePathCount = results.filter(r =>
    r.routeType === 'greedy-single-path' && r.selectedHops > 1
  ).length;
  console.error(`\nMulti-hop routes: ${singlePathCount} / ${results.length}`);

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

  // Fallback discovery for src→dest direct pools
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
    console.error(`  Fallback discovery added ${allDirectPools.length - directPools.length} direct pools`);
  }

  // Intermediary pair discovery for multi-hop paths
  const intermediarySymbols = INTERMEDIARIES[chain] || [];
  const intermediaryPools = new Map();

  const discoveryPromises = [];
  for (const mSym of intermediarySymbols) {
    const mToken = TOKENS[chain]?.[mSym];
    if (!mToken) continue;
    if (mToken.address.toLowerCase() === srcToken.address.toLowerCase()) continue;
    if (mToken.address.toLowerCase() === destToken.address.toLowerCase()) continue;

    for (const exchange of FALLBACK_EXCHANGES) {
      // src → M direction
      discoveryPromises.push(
        adapters.quotePool({
          chain, exchange, srcToken, destToken: mToken,
          amounts: [inputAmount], blockNumber, poolAddresses: []
        }).then(quotes => ({ quotes, exchange, pairSrc: srcToken, pairDest: mToken, direction: 'src→M' }))
         .catch(() => null)
      );

      // M → dest direction
      const mDiscoveryAmount = 10n ** BigInt(mToken.decimals);
      discoveryPromises.push(
        adapters.quotePool({
          chain, exchange, srcToken: mToken, destToken,
          amounts: [mDiscoveryAmount], blockNumber, poolAddresses: []
        }).then(quotes => ({ quotes, exchange, pairSrc: mToken, pairDest: destToken, direction: 'M→dest' }))
         .catch(() => null)
      );
    }
  }

  const discoveryResults = await Promise.allSettled(discoveryPromises);
  let intermediaryPoolCount = 0;

  for (const settled of discoveryResults) {
    if (settled.status !== 'fulfilled' || !settled.value) continue;
    const { quotes, exchange, pairSrc, pairDest } = settled.value;
    if (!quotes) continue;

    const pairKey = pairSrc.address.toLowerCase() + '→' + pairDest.address.toLowerCase();
    if (!intermediaryPools.has(pairKey)) intermediaryPools.set(pairKey, []);
    const existing = intermediaryPools.get(pairKey);
    const existingAddrs = new Set(existing.map(p => p.poolAddress.toLowerCase()));

    for (const pq of quotes) {
      if (!pq.prices || pq.prices.every(p => p === 0n)) continue;
      const addr = (pq.poolAddress || 'unknown').toLowerCase();
      if (existingAddrs.has(addr)) continue;
      existingAddrs.add(addr);
      existing.push({
        exchange,
        poolAddress: pq.poolAddress || `fallback:${exchange}`,
        srcToken: pairSrc.address,
        destToken: pairDest.address,
        srcTokenInfo: pairSrc,
        destTokenInfo: pairDest,
        hopIndex: 0,
        totalHops: 1
      });
      intermediaryPoolCount++;
    }
  }
  if (intermediaryPoolCount > 0) {
    console.error(`  Intermediary discovery found ${intermediaryPoolCount} pools across ${intermediaryPools.size} pairs`);
  }

  const gasPrice = await getBaseFeePerGas(rpcUrls[chain] || rpcUrls.mainnet, blockNumber);
  const ethToOutputRate = await computeEthToOutputRate(adapters, chain, destToken, blockNumber);

  const routeResult = await routeRecord({
    adapters, record,
    allPools: { directPools: allDirectPools, intermediaryPools, multiHopPaths },
    gasPrice, ethToOutputRate
  });

  if (record.bestGrossOutput === 0n) {
    return {
      chain, pair: record.pair,
      amount: record.amount.toString(), displayAmount: record.displayAmount, blockNumber,
      prototypeOutput: routeResult.totalOutput.toString(),
      bestAggregatorOutput: '0',
      ratio: 0, withinThreshold: false, withinThreshold10pct: false,
      zeroBaseline: true,
      gasEstimate: routeResult.gasEstimate,
      routeType: routeResult.routeType,
      method: 'cowswap-baseline',
      pathsEnumerated: routeResult.pathsEnumerated,
      pathsFeasible: routeResult.pathsFeasible,
      selectedHops: routeResult.selectedHops,
      gasAdjustedOutput: routeResult.gasAdjustedOutput?.toString(),
      bestRawOutput: routeResult.bestRawOutput?.toString(),
      rawVsGasAdjustedDelta: routeResult.rawVsGasAdjustedDelta,
      poolCount: allDirectPools.length,
      allocations: (routeResult.allocations || []).map(formatAllocation)
    };
  }

  const ratio = Number(routeResult.totalOutput) / Number(record.bestGrossOutput);

  return {
    chain, pair: record.pair,
    amount: record.amount.toString(), displayAmount: record.displayAmount, blockNumber,
    prototypeOutput: routeResult.totalOutput.toString(),
    bestAggregatorOutput: record.bestGrossOutput.toString(),
    ratio: parseFloat(ratio.toFixed(6)),
    withinThreshold: ratio >= 0.9995,
    withinThreshold10pct: ratio >= 0.90,
    gasEstimate: routeResult.gasEstimate,
    routeType: routeResult.routeType,
    method: 'cowswap-baseline',
    pathsEnumerated: routeResult.pathsEnumerated,
    pathsFeasible: routeResult.pathsFeasible,
    selectedHops: routeResult.selectedHops,
    gasAdjustedOutput: routeResult.gasAdjustedOutput?.toString(),
    bestRawOutput: routeResult.bestRawOutput?.toString(),
    rawVsGasAdjustedDelta: routeResult.rawVsGasAdjustedDelta,
    gasPrice: gasPrice.toString(),
    ethToOutputRate: ethToOutputRate.toString(),
    poolCount: allDirectPools.length,
    activePoolCount: 1,
    allocations: (routeResult.allocations || []).map(formatAllocation)
  };
}

function formatAllocation(a) {
  return {
    pool: a.pool.address,
    exchange: a.pool.exchange,
    percent: parseFloat(a.percent.toFixed(2)),
    amountIn: a.amountIn.toString(),
    amountOut: a.amountOut.toString(),
    hops: a.hops
  };
}

main().catch(e => { console.error(e); process.exit(1); });
