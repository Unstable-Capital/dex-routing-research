import { computeMarginalOutput } from './interpolate.js';

const MAX_HOPS = 3;

export function findBestPath(graph, source, target, splitAmount, cumulativeInput) {
  const srcKey = source.toLowerCase();
  const tgtKey = target.toLowerCase();

  if (splitAmount <= 0n) return { output: 0n, hops: [] };

  const allPaths = [];
  const visited = new Set([srcKey]);
  const pathSoFar = [];

  function enumerate(currentToken, hopCount) {
    if (currentToken === tgtKey) {
      allPaths.push([...pathSoFar]);
      return;
    }
    if (hopCount >= MAX_HOPS) return;

    for (const edge of graph.edgesFrom(currentToken)) {
      const destKey = edge.destToken.toLowerCase();
      if (visited.has(destKey)) continue;
      visited.add(destKey);
      pathSoFar.push(edge);
      enumerate(destKey, hopCount + 1);
      pathSoFar.pop();
      visited.delete(destKey);
    }
  }

  enumerate(srcKey, 0);

  let bestOutput = 0n;
  let bestPath = null;
  let bestHops = null;

  for (const path of allPaths) {
    const result = evaluatePathOutput(path, splitAmount, cumulativeInput);
    if (result.output > bestOutput || (result.output === bestOutput && bestPath && path.length < bestPath.length)) {
      bestOutput = result.output;
      bestPath = path;
      bestHops = result.hops;
    }
  }

  if (!bestPath) return { output: 0n, hops: [] };

  return { output: bestOutput, hops: bestHops };
}

function evaluatePathOutput(path, splitAmount, cumulativeInput) {
  let currentAmount = splitAmount;
  const hops = [];

  for (const edge of path) {
    const cumIn = cumulativeInput.get(edge.id) || 0n;
    const marginalOutput = computeMarginalOutput(edge.samples, cumIn, currentAmount);
    if (marginalOutput <= 0n) return { output: 0n, hops: [] };

    hops.push({ edge, actualInput: currentAmount, actualOutput: marginalOutput });
    currentAmount = marginalOutput;
  }

  return { output: currentAmount, hops };
}
