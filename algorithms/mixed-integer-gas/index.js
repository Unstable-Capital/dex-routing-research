import { config } from 'dotenv';
config({ path: './.env' });

import { loadDataset } from '../../shared/datasetLoader.js';
import { createAdapterSystem } from '../../shared/adapterWrapper.js';
import { discoverPools } from '../../shared/poolDiscovery.js';
import { SampledPool, VirtualPool, buildSampleAmounts } from './pools.js';
import { routeRecord } from './router.js';
import { validateResults } from '../../shared/quoteValidator.js';
import { getBaseFeePerGas, computeEthToOutputRate } from '../bounded-dfs/rateUtils.js';

async function main() {
  const datasetPath = process.argv.find((a, i) => process.argv[i - 1] === '--dataset') || 'data/dc_routes.ndjson';

  const rpcUrls = {
    mainnet: process.env.RPC_URL_MAINNET,
    base: process.env.RPC_URL_BASE
  };
  if (!rpcUrls.mainnet) throw new Error('RPC_URL_MAINNET not found in .env');
  if (!rpcUrls.base) throw new Error('RPC_URL_BASE not found in .env');

  const adapters = await createAdapterSystem(rpcUrls);
  const records = loadDataset(datasetPath);
  console.error(`Loaded ${records.length} records`);

  const results = [];
  const exhaustiveGains = [];

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    console.error(`[${i + 1}/${records.length}] ${record.chain} ${record.pair} ${record.displayAmount} block=${record.blockNumber}`);

    try {
      const result = await processRecord(record, adapters, rpcUrls);
      results.push(result);
      console.log(JSON.stringify(result));

      if (typeof result.exhaustiveGain === 'number') {
        exhaustiveGains.push(result.exhaustiveGain);
      }
    } catch (err) {
      console.error(`  ERROR: ${err.message}`);
      results.push({
        chain: record.chain,
        pair: record.pair,
        amount: record.amount.toString(),
        displayAmount: record.displayAmount,
        error: err.message,
        withinThreshold: false,
        withinThreshold10pct: false,
        ratio: 0
      });
    }
  }

  const summary = validateResults(results);
  console.error('\n=== SUMMARY ===');
  console.error(`Total records: ${summary.total}`);
  console.error(`Errors: ${summary.errors}`);
  console.error(`Within 10% threshold (hard floor): ${summary.withinThreshold} / ${summary.total} (${(summary.passRate * 100).toFixed(1)}%)`);

  const validCount = results.filter(r => !r.error).length;
  const within005 = results.filter(r => !r.error && r.withinThreshold005).length;
  const passRate005 = validCount > 0 ? within005 / validCount : 0;
  console.error(`Within 0.05% (target): ${within005} / ${validCount} (${(passRate005 * 100).toFixed(1)}%)`);

  console.error(`Average ratio: ${summary.avgRatio.toFixed(4)}`);
  console.error(`Median ratio: ${summary.medianRatio.toFixed(4)}`);
  console.error(`Worst ratio: ${summary.worstRatio.toFixed(4)} (${summary.worstRecord?.pair} ${summary.worstRecord?.displayAmount})`);
  console.error(`PASS (hard floor ≥80%): ${summary.passed ? 'YES' : 'NO'}`);

  // Exhaustive vs greedy gap statistics
  if (exhaustiveGains.length > 0) {
    const sorted = [...exhaustiveGains].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const max = sorted[sorted.length - 1];
    const positiveGaps = sorted.filter(g => g > 0).length;
    console.error(`\n=== EXHAUSTIVE vs GREEDY GAP ===`);
    console.error(`Median gap: ${median.toFixed(2)}`);
    console.error(`Max gap: ${max.toFixed(2)}`);
    console.error(`Records with positive gap: ${positiveGaps} / ${exhaustiveGains.length}`);
  }

  console.error('\n=== BY PAIR ===');
  for (const [pair, stats] of summary.byPair) {
    console.error(`  ${pair}: ${stats.withinThreshold}/${stats.count} pass, avg=${stats.avgRatio.toFixed(4)}`);
  }

  adapters.close();
  process.exit(summary.passed ? 0 : 1);
}

async function processRecord(record, adapters, rpcUrls) {
  const { chain, srcToken, destToken, amount: inputAmount, blockNumber } = record;
  const { directPools, multiHopPaths } = discoverPools(record);
  console.error(`  Found ${directPools.length} direct pools, ${multiHopPaths.length} multi-hop paths`);

  const sampleAmounts = buildSampleAmounts(inputAmount, 13);
  const poolObjects = [];

  for (const poolInfo of directPools) {
    try {
      const quotes = await adapters.quotePool({
        chain,
        exchange: poolInfo.exchange,
        srcToken,
        destToken,
        amounts: sampleAmounts,
        blockNumber,
        poolAddresses: [poolInfo.poolAddress]
      });

      if (quotes) {
        for (const pq of quotes) {
          if (!pq.prices || pq.prices.length === 0) continue;
          if (pq.prices.every(p => p === 0n)) continue;

          poolObjects.push(new SampledPool({
            address: pq.poolAddress || poolInfo.poolAddress,
            exchange: poolInfo.exchange,
            sampleAmounts,
            sampleOutputs: pq.prices,
            gasEstimate: pq.gasCost
          }));
        }
      }
    } catch (err) {
      console.error(`  WARN: Failed to quote ${poolInfo.exchange} ${poolInfo.poolAddress}: ${err.message}`);
    }
  }

  const FALLBACK_EXCHANGES = chain === 'base'
    ? ['AerodromeSlipstream', 'AerodromeSlipstreamNewFactory', 'Aerodrome', 'PancakeswapV3', 'UniswapV3']
    : ['UniswapV3', 'CurveV1StableNg', 'BalancerV3', 'MaverickV2', 'SolidlyV3', 'FluidDex', 'EkuboV3', 'wstETH', 'LitePsm', 'Spark', 'sUSDe', 'SkyConverter'];

  const quotedAddresses = new Set(poolObjects.map(p => p.address.toLowerCase()));
  if (poolObjects.length < 3) {
    for (const exchange of FALLBACK_EXCHANGES) {
      try {
        const quotes = await adapters.quotePool({
          chain,
          exchange,
          srcToken,
          destToken,
          amounts: sampleAmounts,
          blockNumber,
          poolAddresses: []
        });
        if (quotes) {
          for (const pq of quotes) {
            if (!pq.prices || pq.prices.length === 0) continue;
            if (pq.prices.every(p => p === 0n)) continue;
            const addr = (pq.poolAddress || 'unknown').toLowerCase();
            if (quotedAddresses.has(addr)) continue;
            quotedAddresses.add(addr);
            poolObjects.push(new SampledPool({
              address: pq.poolAddress || `fallback:${exchange}`,
              exchange,
              sampleAmounts,
              sampleOutputs: pq.prices,
              gasEstimate: pq.gasCost
            }));
          }
        }
      } catch {}
    }
    if (poolObjects.length > directPools.length) {
      console.error(`  Fallback discovery added ${poolObjects.length - directPools.length} pools`);
    }
  }

  for (const path of multiHopPaths) {
    try {
      const virtualPool = await buildVirtualPool(path, sampleAmounts, adapters, blockNumber, chain);
      if (virtualPool) poolObjects.push(virtualPool);
    } catch (err) {
      console.error(`  WARN: Failed to build virtual pool: ${err.message}`);
    }
  }

  console.error(`  Quoting complete: ${poolObjects.length} pools ready`);

  const rpcUrl = rpcUrls[chain] || rpcUrls.mainnet;
  const baseFeePerGas = await getBaseFeePerGas(rpcUrl, blockNumber);
  const ethToOutputRate = await computeEthToOutputRate(adapters, chain, destToken, blockNumber);

  const routeResult = await routeRecord({
    record,
    adapters,
    pools: poolObjects,
    rpcUrl,
    baseFeePerGas,
    ethToOutputRate
  });

  const ratio = record.bestGrossOutput > 0n
    ? Number(routeResult.totalOutput) / Number(record.bestGrossOutput)
    : 0;

  return {
    chain: record.chain,
    pair: record.pair,
    amount: record.amount.toString(),
    displayAmount: record.displayAmount,
    blockNumber,
    prototypeOutput: routeResult.totalOutput.toString(),
    bestAggregatorOutput: record.bestGrossOutput.toString(),
    ratio: parseFloat(ratio.toFixed(6)),
    withinThreshold: ratio >= 0.90,
    withinThreshold005: ratio >= 0.9995,
    gasEstimate: routeResult.gasEstimate,
    routeType: routeResult.routeType,
    method: routeResult.method,
    poolCount: poolObjects.length,
    activePoolCount: routeResult.poolsActivated,
    poolsAvailable: routeResult.poolsAvailable,
    totalSubsetsEvaluated: routeResult.totalSubsetsEvaluated,
    totalSubsetsPruned: routeResult.totalSubsetsPruned,
    bisectionIterations: routeResult.bisectionIterations,
    gasAdjustedOutput: routeResult.gasAdjustmentAmount?.toString() || '0',
    greedyGasAdjOutput: routeResult.greedyGasAdjOutput,
    exhaustiveGain: routeResult.exhaustiveGain,
    allocations: routeResult.allocations
  };
}

async function buildVirtualPool(path, sampleAmountsForA, adapters, blockNumber, chain) {
  const leg1 = path.legs[0];
  const leg2 = path.legs[1];

  const leg1Quotes = await adapters.quotePool({
    chain,
    exchange: leg1.exchange,
    srcToken: leg1.srcToken,
    destToken: leg1.destToken,
    amounts: sampleAmountsForA,
    blockNumber,
    poolAddresses: [leg1.poolAddress]
  });

  if (!leg1Quotes || leg1Quotes.length === 0) return null;
  const leg1Prices = leg1Quotes[0].prices;
  if (!leg1Prices || leg1Prices.every(p => p === 0n)) return null;

  const leg2Amounts = leg1Prices;
  const leg2Quotes = await adapters.quotePool({
    chain,
    exchange: leg2.exchange,
    srcToken: leg2.srcToken,
    destToken: leg2.destToken,
    amounts: leg2Amounts,
    blockNumber,
    poolAddresses: [leg2.poolAddress]
  });

  if (!leg2Quotes || leg2Quotes.length === 0) return null;
  const compositeOutputs = leg2Quotes[0].prices;
  if (!compositeOutputs || compositeOutputs.every(p => p === 0n)) return null;

  const totalGas = (leg1Quotes[0].gasCost || 0) + (leg2Quotes[0].gasCost || 0);

  const maxInput = sampleAmountsForA[sampleAmountsForA.length - 1];
  const maxOutput = compositeOutputs[compositeOutputs.length - 1];
  if (maxInput > 0n && maxOutput > 0n) {
    const ratio = Number(maxOutput) / Number(maxInput);
    if (ratio > 1e6 || ratio < 1e-6) {
      console.error(`  WARN: Virtual pool ${path.legs.map(l => l.exchange).join('→')} has suspicious ratio ${ratio.toExponential(2)}, skipping`);
      return null;
    }
  }

  return new VirtualPool({
    legs: path.legs,
    sampleAmounts: sampleAmountsForA,
    sampleOutputs: compositeOutputs,
    gasEstimate: totalGas
  });
}

main().catch(e => { console.error(e); process.exit(1); });
