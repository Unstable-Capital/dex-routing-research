import { buildTokenGraph } from './graph.js';
import { selectK, streamingSplitRoute, reQuoteAllocations, gasAwareComparison } from './splitRouter.js';

export async function routeRecord({ adapters, record, directPools, multiHopPaths, gasPrice, ethToOutputRate }) {
  const { srcToken, destToken, amount: inputAmount } = record;
  const srcAddr = srcToken.address.toLowerCase();
  const destAddr = destToken.address.toLowerCase();

  const graph = await buildTokenGraph({ adapters, record, directPools, multiHopPaths });

  const directEdges = graph.edgesFrom(srcAddr);
  const totalEdges = graph.edgeCount();
  console.error(`  Graph: ${graph.nodes.size} tokens, ${totalEdges} edges (${directEdges.length} direct)`);

  if (totalEdges === 0) {
    return {
      totalOutput: 0n,
      gasEstimate: 0,
      routeType: 'none',
      numSplits: 0,
      uniquePools: 0,
      allocations: []
    };
  }

  const K = selectK(graph, srcAddr, destAddr);
  const splitResult = streamingSplitRoute({
    graph, srcToken: srcToken.address, destToken: destToken.address,
    totalAmount: inputAmount, K
  });

  if (splitResult.totalOutput === 0n) {
    return {
      totalOutput: 0n,
      gasEstimate: 0,
      routeType: 'none',
      numSplits: 0,
      uniquePools: 0,
      allocations: []
    };
  }

  const reQuotedOutput = await reQuoteAllocations({
    splits: splitResult.splits, graph, adapters, record
  });

  const useReQuoted = reQuotedOutput > 0n &&
    reQuotedOutput <= splitResult.totalOutput * 102n / 100n &&
    reQuotedOutput >= splitResult.totalOutput * 90n / 100n;
  const finalOutput = useReQuoted ? reQuotedOutput : splitResult.totalOutput;

  const allocations = buildAllocations(splitResult.splits, inputAmount);

  const multiSplitResult = {
    ...splitResult,
    reQuotedOutput: finalOutput,
    allocations
  };

  const finalResult = await gasAwareComparison({
    multiSplitResult, graph, adapters, record, gasPrice, ethToOutputRate
  });

  if (finalResult.allocations.length === 0 && finalResult.routeType !== 'streaming-bf-split') {
    return finalResult;
  }

  if (finalResult.routeType === 'streaming-bf-split') {
    finalResult.allocations = allocations;
  }

  return finalResult;
}

function buildAllocations(splits, totalInput) {
  const poolMap = new Map();

  for (const split of splits) {
    for (const hop of split.hops) {
      if (hop.edge.destToken.toLowerCase() === split.hops[split.hops.length - 1].edge.destToken.toLowerCase() ||
          split.hops.length === 1) {
        const key = hop.edge.pool.address.toLowerCase();
        if (!poolMap.has(key)) {
          poolMap.set(key, {
            pool: { address: hop.edge.pool.address, exchange: hop.edge.pool.exchange },
            amountIn: 0n,
            amountOut: 0n
          });
        }
        const entry = poolMap.get(key);
        entry.amountIn += hop.actualInput;
        entry.amountOut += hop.actualOutput;
      }
    }
  }

  return Array.from(poolMap.values()).map(a => ({
    ...a,
    percent: totalInput > 0n ? Number(a.amountIn * 10000n / totalInput) / 100 : 0
  }));
}
