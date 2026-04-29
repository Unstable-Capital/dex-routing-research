import { interpolateOutputCurve } from './interpolate.js';
import { estimateRouteGas, computeGasCostInOutput } from './gasModel.js';

export class FixedReverseHeap {
  constructor(maxSize = 3) {
    this.maxSize = maxSize;
    this.items = [];
  }

  push(item) {
    if (this.items.length < this.maxSize) {
      this.items.push(item);
      this.items.sort((a, b) =>
        a.totalGasAdjustedOutput < b.totalGasAdjustedOutput ? -1 :
        a.totalGasAdjustedOutput > b.totalGasAdjustedOutput ? 1 : 0
      );
    } else if (item.totalGasAdjustedOutput > this.items[0].totalGasAdjustedOutput) {
      this.items[0] = item;
      this.items.sort((a, b) =>
        a.totalGasAdjustedOutput < b.totalGasAdjustedOutput ? -1 :
        a.totalGasAdjustedOutput > b.totalGasAdjustedOutput ? 1 : 0
      );
    }
  }

  peek() {
    return this.items.length > 0 ? this.items[this.items.length - 1] : null;
  }

  getAll() {
    return [...this.items].sort((a, b) =>
      a.totalGasAdjustedOutput > b.totalGasAdjustedOutput ? -1 :
      a.totalGasAdjustedOutput < b.totalGasAdjustedOutput ? 1 : 0
    );
  }
}

export function preQuoteAllRoutes(routes, totalAmount, percentages, gasPrice, ethToOutputRate) {
  const percentToQuotes = new Map();
  let quotesGenerated = 0;

  for (const pct of percentages) {
    percentToQuotes.set(pct, []);
  }

  for (const route of routes) {
    const routeGas = estimateRouteGas(route);
    const gasCostInOutput = computeGasCostInOutput(routeGas, gasPrice, ethToOutputRate);

    for (const pct of percentages) {
      const inputAmount = totalAmount * BigInt(pct) / 100n;
      if (inputAmount <= 0n) continue;

      let currentAmount = inputAmount;
      for (const hop of route.hops) {
        currentAmount = interpolateOutputCurve(hop.pool.samples, currentAmount);
        if (currentAmount <= 0n) { currentAmount = 0n; break; }
      }

      if (currentAmount <= 0n) continue;

      const gasAdjustedOutput = currentAmount > gasCostInOutput ? currentAmount - gasCostInOutput : 0n;

      percentToQuotes.get(pct).push({
        route,
        percent: pct,
        grossOutput: currentAmount,
        gasEstimate: routeGas,
        gasCostInOutput,
        gasAdjustedOutput
      });
      quotesGenerated++;
    }
  }

  const topCandidatesPerPercent = 5;
  for (const pct of percentages) {
    const quotes = percentToQuotes.get(pct);
    quotes.sort((a, b) =>
      a.gasAdjustedOutput > b.gasAdjustedOutput ? -1 :
      a.gasAdjustedOutput < b.gasAdjustedOutput ? 1 : 0
    );
    if (quotes.length > topCandidatesPerPercent) {
      percentToQuotes.set(pct, quotes.slice(0, topCandidatesPerPercent));
    }
  }

  return { percentToQuotes, quotesGenerated };
}

export function bfsSplitOptimization({ percentToQuotes, percentages, maxSplits = 7, topK = 3, queueCap = 1000, deduplicationMode = 'strict' }) {
  const bestSwapsPerSplit = new Array(maxSplits + 1);
  for (let i = 0; i <= maxSplits; i++) {
    bestSwapsPerSplit[i] = new FixedReverseHeap(topK);
  }

  let bfsNodesExplored = 0;
  let queue = [];

  for (const pct of percentages) {
    const quotes = percentToQuotes.get(pct);
    if (!quotes) continue;
    const seedCount = Math.min(2, quotes.length);

    for (let qi = 0; qi < seedCount; qi++) {
      const quote = quotes[qi];

      if (pct === 100) {
        bestSwapsPerSplit[1].push({
          routes: [quote],
          totalGasAdjustedOutput: quote.gasAdjustedOutput,
          totalGrossOutput: quote.grossOutput
        });
      }

      queue.push({
        curRoutes: [quote],
        usedPools: new Set(quote.route.physicalPoolAddresses),
        remainingPercent: 100 - pct,
        curTotalGasAdjOutput: quote.gasAdjustedOutput,
        curTotalGrossOutput: quote.grossOutput
      });
      bfsNodesExplored++;
    }
  }

  for (let splits = 2; splits <= maxSplits; splits++) {
    if (queue.length === 0) break;
    const nextQueue = [];

    for (const entry of queue) {
      const { curRoutes, usedPools, remainingPercent, curTotalGasAdjOutput, curTotalGrossOutput } = entry;

      for (const pct of percentages) {
        if (pct > remainingPercent) continue;

        const quotes = percentToQuotes.get(pct);
        if (!quotes) continue;

        for (const quote of quotes) {
          if (deduplicationMode === 'strict') {
            let overlap = false;
            for (const addr of quote.route.physicalPoolAddresses) {
              if (usedPools.has(addr)) { overlap = true; break; }
            }
            if (overlap) continue;
          }

          const newGasAdjOutput = curTotalGasAdjOutput + quote.gasAdjustedOutput;
          const newGrossOutput = curTotalGrossOutput + quote.grossOutput;
          const newRemaining = remainingPercent - pct;

          if (newRemaining === 0) {
            bestSwapsPerSplit[splits].push({
              routes: [...curRoutes, quote],
              totalGasAdjustedOutput: newGasAdjOutput,
              totalGrossOutput: newGrossOutput
            });
          } else if (splits < maxSplits) {
            const newUsedPools = new Set(usedPools);
            for (const addr of quote.route.physicalPoolAddresses) {
              newUsedPools.add(addr);
            }
            nextQueue.push({
              curRoutes: [...curRoutes, quote],
              usedPools: newUsedPools,
              remainingPercent: newRemaining,
              curTotalGasAdjOutput: newGasAdjOutput,
              curTotalGrossOutput: newGrossOutput
            });
          }
          bfsNodesExplored++;
        }
      }
    }

    nextQueue.sort((a, b) =>
      a.curTotalGasAdjOutput > b.curTotalGasAdjOutput ? -1 :
      a.curTotalGasAdjOutput < b.curTotalGasAdjOutput ? 1 : 0
    );
    queue = nextQueue.slice(0, queueCap);
  }

  let bestSwap = null;
  for (let s = 1; s <= maxSplits; s++) {
    const top = bestSwapsPerSplit[s].peek();
    if (top && (bestSwap === null || top.totalGasAdjustedOutput > bestSwap.totalGasAdjustedOutput)) {
      bestSwap = { ...top, splitsUsed: s };
    }
  }

  if (!bestSwap) {
    return { routes: [], totalGasAdjustedOutput: 0n, totalGrossOutput: 0n, splitsUsed: 0, bfsNodesExplored };
  }

  return {
    routes: bestSwap.routes,
    totalGasAdjustedOutput: bestSwap.totalGasAdjustedOutput,
    totalGrossOutput: bestSwap.totalGrossOutput,
    splitsUsed: bestSwap.splitsUsed,
    bfsNodesExplored
  };
}

export function bfsSplitOptimizationMultiCandidate({ percentToQuotes, percentages, maxSplits = 7, topK = 3, queueCap = 1000, deduplicationMode = 'strict' }) {
  const bestSwapsPerSplit = new Array(maxSplits + 1);
  for (let i = 0; i <= maxSplits; i++) {
    bestSwapsPerSplit[i] = new FixedReverseHeap(topK);
  }

  let bfsNodesExplored = 0;
  let queue = [];

  for (const pct of percentages) {
    const quotes = percentToQuotes.get(pct);
    if (!quotes) continue;
    const seedCount = Math.min(2, quotes.length);

    for (let qi = 0; qi < seedCount; qi++) {
      const quote = quotes[qi];

      if (pct === 100) {
        bestSwapsPerSplit[1].push({
          routes: [quote],
          totalGasAdjustedOutput: quote.gasAdjustedOutput,
          totalGrossOutput: quote.grossOutput
        });
      }

      queue.push({
        curRoutes: [quote],
        usedPools: new Set(quote.route.physicalPoolAddresses),
        remainingPercent: 100 - pct,
        curTotalGasAdjOutput: quote.gasAdjustedOutput,
        curTotalGrossOutput: quote.grossOutput
      });
      bfsNodesExplored++;
    }
  }

  for (let splits = 2; splits <= maxSplits; splits++) {
    if (queue.length === 0) break;
    const nextQueue = [];

    for (const entry of queue) {
      const { curRoutes, usedPools, remainingPercent, curTotalGasAdjOutput, curTotalGrossOutput } = entry;

      for (const pct of percentages) {
        if (pct > remainingPercent) continue;

        const quotes = percentToQuotes.get(pct);
        if (!quotes) continue;

        for (const quote of quotes) {
          if (deduplicationMode === 'strict') {
            let overlap = false;
            for (const addr of quote.route.physicalPoolAddresses) {
              if (usedPools.has(addr)) { overlap = true; break; }
            }
            if (overlap) continue;
          }

          const newGasAdjOutput = curTotalGasAdjOutput + quote.gasAdjustedOutput;
          const newGrossOutput = curTotalGrossOutput + quote.grossOutput;
          const newRemaining = remainingPercent - pct;

          if (newRemaining === 0) {
            bestSwapsPerSplit[splits].push({
              routes: [...curRoutes, quote],
              totalGasAdjustedOutput: newGasAdjOutput,
              totalGrossOutput: newGrossOutput
            });
          } else if (splits < maxSplits) {
            const newUsedPools = new Set(usedPools);
            for (const addr of quote.route.physicalPoolAddresses) {
              newUsedPools.add(addr);
            }
            nextQueue.push({
              curRoutes: [...curRoutes, quote],
              usedPools: newUsedPools,
              remainingPercent: newRemaining,
              curTotalGasAdjOutput: newGasAdjOutput,
              curTotalGrossOutput: newGrossOutput
            });
          }
          bfsNodesExplored++;
        }
      }
    }

    nextQueue.sort((a, b) =>
      a.curTotalGasAdjOutput > b.curTotalGasAdjOutput ? -1 :
      a.curTotalGasAdjOutput < b.curTotalGasAdjOutput ? 1 : 0
    );
    queue = nextQueue.slice(0, queueCap);
  }

  const allCandidates = [];
  for (let s = 1; s <= maxSplits; s++) {
    for (const item of bestSwapsPerSplit[s].getAll()) {
      allCandidates.push({ ...item, splitsUsed: s, deduplicationMode });
    }
  }
  allCandidates.sort((a, b) =>
    a.totalGasAdjustedOutput > b.totalGasAdjustedOutput ? -1 :
    a.totalGasAdjustedOutput < b.totalGasAdjustedOutput ? 1 : 0
  );
  return { candidates: allCandidates, bfsNodesExplored };
}
