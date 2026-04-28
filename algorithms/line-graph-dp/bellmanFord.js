import { computeMarginalOutput } from '../streaming-bf/interpolate.js';

export function bfsEdgeOrder(lineGraph, entryNodeIds) {
  const visited = new Set();
  const queue = [...entryNodeIds];
  const order = [];

  while (queue.length > 0) {
    const nodeId = queue.shift();
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);

    const neighborIds = lineGraph.adjacency.get(nodeId) || [];
    for (const nid of neighborIds) {
      order.push([nodeId, nid]);
      if (!visited.has(nid)) {
        queue.push(nid);
      }
    }
  }

  return order;
}

export function bellmanFordDP(lineGraph, srcToken, destToken, splitAmount, cumulativeUsage) {
  if (splitAmount <= 0n) return { bestOutput: 0n, bestPath: [], hopsUsage: new Map(), dpRounds: 0 };

  const srcKey = srcToken.toLowerCase();
  const destKey = destToken.toLowerCase();

  const D = new Map();
  const P = new Map();

  const entryNodeIds = lineGraph.getEntryNodes(srcKey);
  if (entryNodeIds.length === 0) return { bestOutput: 0n, bestPath: [], hopsUsage: new Map(), dpRounds: 0 };

  for (const nid of entryNodeIds) {
    const node = lineGraph.nodes.get(nid);
    const cumInput = cumulativeUsage.get(node.poolId) || 0n;
    const output = computeMarginalOutput(node.samples, cumInput, splitAmount);
    if (output > 0n) {
      D.set(nid, output);
      P.set(nid, 'SOURCE');
    }
  }

  const edgeOrder = bfsEdgeOrder(lineGraph, entryNodeIds);
  const maxRounds = lineGraph.nodeCount;

  let dpRounds = 0;
  for (let round = 0; round < maxRounds; round++) {
    dpRounds++;
    let updated = false;

    for (const [uid, vid] of edgeOrder) {
      const uVal = D.get(uid) || 0n;
      if (uVal === 0n) continue;

      const vNode = lineGraph.nodes.get(vid);
      const cumInput_v = cumulativeUsage.get(vNode.poolId) || 0n;
      const output_v = computeMarginalOutput(vNode.samples, cumInput_v, uVal);

      if (output_v > (D.get(vid) || 0n)) {
        D.set(vid, output_v);
        P.set(vid, uid);
        updated = true;
      }
    }

    if (!updated) break;
  }

  const exitNodeIds = lineGraph.getExitNodes(destKey);
  let bestNodeId = null;
  let bestOutput = 0n;

  for (const nid of exitNodeIds) {
    const val = D.get(nid) || 0n;
    if (val > bestOutput) {
      bestOutput = val;
      bestNodeId = nid;
    }
  }

  if (!bestNodeId || bestOutput === 0n) {
    return { bestOutput: 0n, bestPath: [], hopsUsage: new Map(), dpRounds };
  }

  const bestPath = [];
  let current = bestNodeId;
  while (current !== 'SOURCE') {
    bestPath.unshift(lineGraph.nodes.get(current));
    current = P.get(current);
    if (current === undefined) break;
  }

  const hopsUsage = new Map();
  let currentInput = splitAmount;
  for (const node of bestPath) {
    const cumInput = cumulativeUsage.get(node.poolId) || 0n;
    hopsUsage.set(node.poolId, currentInput);
    currentInput = computeMarginalOutput(node.samples, cumInput, currentInput);
  }

  return { bestOutput, bestPath, hopsUsage, dpRounds };
}
