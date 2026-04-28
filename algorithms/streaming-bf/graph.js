import { TOKENS, INTERMEDIARIES } from '../../shared/tokenConfig.js';
import { generateSampleAmounts, resolveGasEstimate } from '../bounded-dfs/fills.js';
import { discoverIntermediatePools, incorporateRouteDataPaths } from '../bounded-dfs/twoHop.js';

export class TokenGraph {
  constructor() {
    this.nodes = new Map();
    this.edges = new Map();
  }

  addNode(tokenInfo) {
    const key = tokenInfo.address.toLowerCase();
    if (!this.nodes.has(key)) {
      this.nodes.set(key, {
        address: tokenInfo.address,
        decimals: tokenInfo.decimals,
        symbol: tokenInfo.symbol || '?'
      });
    }
  }

  addEdge(edge) {
    const srcKey = edge.srcToken.toLowerCase();
    const destKey = edge.destToken.toLowerCase();
    if (!this.edges.has(srcKey)) this.edges.set(srcKey, []);

    const existing = this.edges.get(srcKey);
    const dupIdx = existing.findIndex(e => e.id === edge.id);
    if (dupIdx !== -1) {
      const old = existing[dupIdx];
      const oldNonZero = old.samples.filter(s => s.output > 0n).length;
      const newNonZero = edge.samples.filter(s => s.output > 0n).length;
      if (newNonZero > oldNonZero) {
        existing[dupIdx] = edge;
      }
      return;
    }

    existing.push(edge);
  }

  edgesFrom(tokenAddress) {
    return this.edges.get(tokenAddress.toLowerCase()) || [];
  }

  edgeCount() {
    let count = 0;
    for (const edges of this.edges.values()) count += edges.length;
    return count;
  }
}

function makeEdgeId(poolAddress, srcToken, destToken) {
  return `${poolAddress.toLowerCase()}:${srcToken.toLowerCase()}:${destToken.toLowerCase()}`;
}

async function samplePool(adapters, chain, exchange, srcToken, destToken, amounts, blockNumber, poolAddress) {
  try {
    const quotes = await adapters.quotePool({
      chain, exchange, srcToken, destToken,
      amounts, blockNumber,
      poolAddresses: poolAddress ? [poolAddress] : []
    });
    if (!quotes) return [];
    return quotes.map(pq => ({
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

export async function buildTokenGraph({ adapters, record, directPools, multiHopPaths }) {
  const { chain, srcToken, destToken, amount: inputAmount, blockNumber } = record;
  const graph = new TokenGraph();

  graph.addNode(srcToken);
  graph.addNode(destToken);

  const chainTokens = TOKENS[chain] || {};
  const intermediarySymbols = INTERMEDIARIES[chain] || [];
  for (const symbol of intermediarySymbols) {
    const tok = chainTokens[symbol];
    if (!tok) continue;
    if (tok.address.toLowerCase() === srcToken.address.toLowerCase()) continue;
    if (tok.address.toLowerCase() === destToken.address.toLowerCase()) continue;
    graph.addNode(tok);
  }

  const sampleAmounts = generateSampleAmounts(inputAmount, 13, 1.05);
  if (sampleAmounts.length === 0) return graph;

  const directPromises = directPools.map(pool =>
    samplePool(adapters, chain, pool.exchange, srcToken, destToken, sampleAmounts, blockNumber, pool.poolAddress)
  );
  const directResults = await Promise.allSettled(directPromises);

  for (const r of directResults) {
    if (r.status !== 'fulfilled') continue;
    for (const pq of r.value) {
      const nonZero = pq.samples.filter(s => s.output > 0n).length;
      if (nonZero === 0) continue;
      const gasEst = resolveGasEstimate(pq.gasCost, pq.exchange);
      graph.addEdge({
        id: makeEdgeId(pq.poolAddress, srcToken.address, destToken.address),
        pool: { address: pq.poolAddress, exchange: pq.exchange },
        srcToken: srcToken.address,
        destToken: destToken.address,
        gasEstimate: gasEst,
        samples: pq.samples
      });
    }
  }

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
      if (p.output > 0n && p.output > bestLeg1Output) {
        bestLeg1Output = p.output;
      }
    }
    const leg2MaxAmount = bestLeg1Output * 12n / 10n;

    const leg1SampleAmounts = sampleAmounts;
    const leg2SampleAmounts = generateSampleAmounts(leg2MaxAmount, 13, 1.05);

    const leg1Promises = entry.leg1Pools.map(pool =>
      samplePool(adapters, chain, pool.exchange, srcToken, mTokenInfo, leg1SampleAmounts, blockNumber, pool.poolAddress)
    );
    const leg2Promises = entry.leg2Pools.map(pool =>
      samplePool(adapters, chain, pool.exchange, mTokenInfo, destToken, leg2SampleAmounts, blockNumber, pool.poolAddress)
    );

    const [leg1Results, leg2Results] = await Promise.all([
      Promise.allSettled(leg1Promises),
      Promise.allSettled(leg2Promises)
    ]);

    for (const r of leg1Results) {
      if (r.status !== 'fulfilled') continue;
      for (const pq of r.value) {
        const nonZero = pq.samples.filter(s => s.output > 0n).length;
        if (nonZero === 0) continue;
        const gasEst = resolveGasEstimate(pq.gasCost, pq.exchange);
        graph.addEdge({
          id: makeEdgeId(pq.poolAddress, srcToken.address, mToken.address),
          pool: { address: pq.poolAddress, exchange: pq.exchange },
          srcToken: srcToken.address,
          destToken: mToken.address,
          gasEstimate: gasEst,
          samples: pq.samples
        });
      }
    }

    for (const r of leg2Results) {
      if (r.status !== 'fulfilled') continue;
      for (const pq of r.value) {
        const nonZero = pq.samples.filter(s => s.output > 0n).length;
        if (nonZero === 0) continue;
        const gasEst = resolveGasEstimate(pq.gasCost, pq.exchange);
        graph.addEdge({
          id: makeEdgeId(pq.poolAddress, mToken.address, destToken.address),
          pool: { address: pq.poolAddress, exchange: pq.exchange },
          srcToken: mToken.address,
          destToken: destToken.address,
          gasEstimate: gasEst,
          samples: pq.samples
        });
      }
    }
  }

  return graph;
}
