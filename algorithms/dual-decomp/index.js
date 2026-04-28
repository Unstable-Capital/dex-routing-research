import { config } from 'dotenv';
config({ path: './.env' });

import { loadDataset } from '../../shared/datasetLoader.js';
import { createAdapterSystem } from '../../shared/adapterWrapper.js';
import { discoverPools } from '../../shared/poolDiscovery.js';
import { validateResults } from '../../shared/quoteValidator.js';
import { TOKENS, INTERMEDIARIES } from '../../shared/tokenConfig.js';
import { routeRecord } from './router.js';
import { computeEthToOutputRate, getBaseFeePerGas } from '../bounded-dfs/rateUtils.js';
import { resolveGasEstimate } from '../bounded-dfs/fills.js';
import { discoverIntermediatePools, incorporateRouteDataPaths } from '../bounded-dfs/twoHop.js';
import { buildSampleAmounts } from '../marginal-price-bisection/pools.js';

const FALLBACK_EXCHANGES_MAINNET = [
  'UniswapV3', 'CurveV1StableNg', 'BalancerV3', 'MaverickV2', 'SolidlyV3',
  'FluidDex', 'EkuboV3', 'wstETH', 'LitePsm', 'Spark', 'sUSDe', 'SkyConverter'
];
const FALLBACK_EXCHANGES_BASE = [
  'AerodromeSlipstream', 'AerodromeSlipstreamNewFactory', 'Aerodrome', 'PancakeswapV3', 'UniswapV3'
];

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
        method: 'dual-decomp'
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

  const sampleAmounts = buildSampleAmounts(inputAmount);

  for (const exchange of FALLBACK_EXCHANGES) {
    try {
      const quotes = await adapters.quotePool({
        chain, exchange, srcToken, destToken,
        amounts: sampleAmounts, blockNumber, poolAddresses: []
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

  const sampledPools = [];

  for (const pool of allDirectPools) {
    const sampled = await samplePool(adapters, chain, pool.exchange, srcToken, destToken, sampleAmounts, blockNumber, pool.poolAddress);
    for (const sp of sampled) {
      sampledPools.push({
        id: `${sp.poolAddress}:${srcToken.address.toLowerCase()}:${destToken.address.toLowerCase()}`,
        exchange: sp.exchange,
        poolAddress: sp.poolAddress,
        srcToken: srcToken.address,
        destToken: destToken.address,
        srcTokenInfo: srcToken,
        destTokenInfo: destToken,
        srcDecimals: srcToken.decimals,
        destDecimals: destToken.decimals,
        gasEstimate: resolveGasEstimate(sp.gasCost, sp.exchange),
        samples: sp.samples,
        reverseSamples: null
      });
    }
  }

  const chainTokens = TOKENS[chain] || {};
  const intermediatePools = await discoverIntermediatePools(
    adapters, chain, srcToken, destToken, inputAmount, blockNumber
  );
  if (multiHopPaths && multiHopPaths.length > 0) {
    incorporateRouteDataPaths(intermediatePools, multiHopPaths, chain);
  }

  for (const [symbol, entry] of intermediatePools) {
    const mToken = chainTokens[symbol];
    if (!mToken) continue;
    const mTokenInfo = { address: mToken.address, decimals: mToken.decimals, symbol: mToken.symbol };

    let bestLeg1Output = inputAmount;
    for (const p of entry.leg1Pools) {
      if (p.output > 0n && p.output > bestLeg1Output) bestLeg1Output = p.output;
    }
    const leg2MaxAmount = bestLeg1Output * 12n / 10n;

    const leg1SampleAmounts = sampleAmounts;
    const leg2SampleAmounts = buildSampleAmounts(leg2MaxAmount);
    const reverseSampleAmounts = buildSampleAmounts(inputAmount);

    for (const pool of entry.leg1Pools) {
      const sampled = await samplePool(adapters, chain, pool.exchange, srcToken, mTokenInfo, leg1SampleAmounts, blockNumber, pool.poolAddress);
      for (const sp of sampled) {
        sampledPools.push({
          id: `${sp.poolAddress}:${srcToken.address.toLowerCase()}:${mToken.address.toLowerCase()}`,
          exchange: sp.exchange,
          poolAddress: sp.poolAddress,
          srcToken: srcToken.address,
          destToken: mToken.address,
          srcTokenInfo: srcToken,
          destTokenInfo: mTokenInfo,
          srcDecimals: srcToken.decimals,
          destDecimals: mToken.decimals,
          gasEstimate: resolveGasEstimate(sp.gasCost, sp.exchange),
          samples: sp.samples,
          reverseSamples: null
        });
      }
    }

    for (const pool of entry.leg2Pools) {
      const sampled = await samplePool(adapters, chain, pool.exchange, mTokenInfo, destToken, leg2SampleAmounts, blockNumber, pool.poolAddress);
      let reverseSampled = [];
      try {
        reverseSampled = await samplePool(adapters, chain, pool.exchange, destToken, mTokenInfo, reverseSampleAmounts, blockNumber, pool.poolAddress);
      } catch {}

      for (const sp of sampled) {
        let reverseSamples = null;
        if (reverseSampled.length > 0) {
          const revSp = reverseSampled[0];
          if (revSp.samples.some(s => s.output > 0n)) {
            reverseSamples = revSp.samples;
          }
        }

        sampledPools.push({
          id: `${sp.poolAddress}:${mToken.address.toLowerCase()}:${destToken.address.toLowerCase()}`,
          exchange: sp.exchange,
          poolAddress: sp.poolAddress,
          srcToken: mToken.address,
          destToken: destToken.address,
          srcTokenInfo: mTokenInfo,
          destTokenInfo: destToken,
          srcDecimals: mToken.decimals,
          destDecimals: destToken.decimals,
          gasEstimate: resolveGasEstimate(sp.gasCost, sp.exchange),
          samples: sp.samples,
          reverseSamples
        });
      }
    }
  }

  const dedupedPools = deduplicatePools(sampledPools);
  console.error(`  Sampled ${dedupedPools.length} pools (${sampledPools.length} before dedup)`);

  const routeResult = await routeRecord({
    adapters, record, directPools: allDirectPools, multiHopPaths,
    gasPrice, ethToOutputRate, sampledPools: dedupedPools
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
      method: 'dual-decomp',
      equilibriumPrices: routeResult.equilibriumPrices,
      convergedInIterations: routeResult.convergedInIterations,
      flowResidual: routeResult.flowResidual,
      poolCount: dedupedPools.length,
      activePoolCount: routeResult.activePoolCount,
      allocations: (routeResult.allocations || []).map(formatAllocation)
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
    method: 'dual-decomp',
    equilibriumPrices: routeResult.equilibriumPrices,
    convergedInIterations: routeResult.convergedInIterations,
    flowResidual: routeResult.flowResidual,
    poolCount: dedupedPools.length,
    activePoolCount: routeResult.activePoolCount,
    allocations: (routeResult.allocations || []).map(formatAllocation)
  };
}

async function samplePool(adapters, chain, exchange, srcToken, destToken, amounts, blockNumber, poolAddress) {
  try {
    const quotes = await adapters.quotePool({
      chain, exchange, srcToken, destToken,
      amounts, blockNumber,
      poolAddresses: poolAddress ? [poolAddress] : []
    });
    if (!quotes) return [];
    return quotes
      .filter(pq => pq.prices && pq.prices.some(p => p > 0n))
      .map(pq => ({
        poolAddress: pq.poolAddress || poolAddress || `${exchange}:unknown`,
        exchange,
        gasCost: typeof pq.gasCost === 'number' ? pq.gasCost : 200000,
        samples: amounts.map((inp, i) => ({
          input: inp,
          output: (pq.prices && pq.prices[i]) ? pq.prices[i] : 0n
        }))
      }));
  } catch {
    return [];
  }
}

function deduplicatePools(pools) {
  const seen = new Map();
  for (const pool of pools) {
    const existing = seen.get(pool.id);
    if (!existing) {
      seen.set(pool.id, pool);
      continue;
    }
    const existingNonZero = existing.samples.filter(s => s.output > 0n).length;
    const newNonZero = pool.samples.filter(s => s.output > 0n).length;
    if (newNonZero > existingNonZero) {
      seen.set(pool.id, pool);
    }
  }
  return Array.from(seen.values());
}

function formatAllocation(a) {
  return {
    pool: a.pool?.poolAddress || a.pool?.address || 'unknown',
    exchange: a.pool?.exchange || 'unknown',
    amountIn: (a.amountIn || 0n).toString(),
    amountOut: (a.amountOut || 0n).toString()
  };
}

main().catch(e => { console.error(e); process.exit(1); });
