import { bellmanFordDP } from './bellmanFord.js';

export function selectK(lineGraph, srcToken, destToken) {
  const srcKey = srcToken.toLowerCase();
  const destKey = destToken.toLowerCase();

  const entryNodeIds = lineGraph.getEntryNodes(srcKey);
  const exitNodeIdSet = new Set(lineGraph.getExitNodes(destKey));

  const directPaths = entryNodeIds.filter(nid => exitNodeIdSet.has(nid)).length;

  let twoHopPaths = 0;
  for (const entryId of entryNodeIds) {
    if (exitNodeIdSet.has(entryId)) continue;
    const neighborIds = lineGraph.adjacency.get(entryId) || [];
    for (const nid of neighborIds) {
      if (exitNodeIdSet.has(nid)) { twoHopPaths++; break; }
    }
  }

  const reachable = directPaths + twoHopPaths;
  if (reachable <= 1) return 1;
  if (reachable <= 3) return Math.min(4, reachable * 2);
  return 8;
}

export function kSplitRoute(lineGraph, srcToken, destToken, totalAmount, K) {
  const cumulativeUsage = new Map();
  const splitAmount = totalAmount / BigInt(K);
  const remainder = totalAmount - splitAmount * BigInt(K);
  const splits = [];
  let totalOutput = 0n;
  let maxDpRounds = 0;

  for (let k = 0; k < K; k++) {
    const thisSplit = (k === K - 1) ? splitAmount + remainder : splitAmount;

    const { bestOutput, bestPath, hopsUsage, dpRounds } = bellmanFordDP(
      lineGraph, srcToken, destToken, thisSplit, cumulativeUsage
    );

    totalOutput += bestOutput;
    if (dpRounds > maxDpRounds) maxDpRounds = dpRounds;
    splits.push({ splitIndex: k, splitAmount: thisSplit, output: bestOutput, path: bestPath, hopsUsage });

    for (const [poolId, inputUsed] of hopsUsage) {
      const prev = cumulativeUsage.get(poolId) || 0n;
      cumulativeUsage.set(poolId, prev + inputUsed);
    }
  }

  return { totalOutput, splits, cumulativeUsage, maxDpRounds };
}
