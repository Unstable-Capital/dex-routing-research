import { batchSplit } from './batchSplit.js';
import { edgeLevelDP } from './edgeDP.js';

const ROUTE_OVERHEAD_GAS = 30000;
const MAX_ROUTES_FOR_FINE_SWEEP = 5;

export function twoPassOptimize(routes, totalAmount, gasPrice, ethToOutputRate) {
  if (routes.length === 0) {
    return emptySolution();
  }
  if (routes.length === 1) {
    const result = routeLevelExhaustive(routes, totalAmount, gasPrice, ethToOutputRate, 20);
    return { ...result, coarsePassConfigs: 0, finePassConfigs: result.configsEvaluated };
  }

  const singleScores = routes.map((route, idx) => ({
    idx,
    score: evaluateSingleRoute(route, totalAmount, gasPrice, ethToOutputRate)
  }));
  singleScores.sort((a, b) => {
    if (b.score.gasAdjustedOutput > a.score.gasAdjustedOutput) return 1;
    if (b.score.gasAdjustedOutput < a.score.gasAdjustedOutput) return -1;
    return 0;
  });
  const sortedRoutes = singleScores.map(s => routes[s.idx]);

  const coarseResult = routeLevelExhaustive(sortedRoutes, totalAmount, gasPrice, ethToOutputRate, 5);
  const coarseConfigs = coarseResult.configsEvaluated;

  const activeIndices = new Set();
  for (const ra of coarseResult.routeAllocations) {
    if (ra.input > 0n) activeIndices.add(ra.routeIndex);
  }

  const topSingleIndices = singleScores.slice(0, 3).map(s => singleScores.indexOf(s));
  for (let i = 0; i < Math.min(3, sortedRoutes.length); i++) {
    activeIndices.add(i);
  }

  let activeRoutes = [...activeIndices].sort((a, b) => a - b).map(i => sortedRoutes[i]);
  if (activeRoutes.length > MAX_ROUTES_FOR_FINE_SWEEP) {
    activeRoutes = activeRoutes.slice(0, MAX_ROUTES_FOR_FINE_SWEEP);
  }

  const fineResult = routeLevelExhaustive(activeRoutes, totalAmount, gasPrice, ethToOutputRate, 20);

  return {
    ...fineResult,
    coarsePassConfigs: coarseConfigs,
    finePassConfigs: fineResult.configsEvaluated
  };
}

export function routeLevelExhaustive(routes, totalAmount, gasPrice, ethToOutputRate, optimalLv) {
  const K = routes.length;
  if (K === 0) return emptySolution();

  let bestSolution = null;
  let configsEvaluated = 0;
  let totalEdgeDPCalls = 0;

  for (const config of batchSplit(optimalLv, K)) {
    configsEvaluated++;

    const routeInputs = new Array(K);
    let allocated = 0n;
    for (let i = 0; i < K - 1; i++) {
      if (config[i] === 0) {
        routeInputs[i] = 0n;
      } else {
        routeInputs[i] = (totalAmount * BigInt(config[i])) / BigInt(optimalLv);
        allocated += routeInputs[i];
      }
    }
    routeInputs[K - 1] = totalAmount - allocated;

    let totalOutput = 0n;
    let totalRouteGasETH = 0n;
    const routeResults = [];
    let anyActive = false;

    for (let i = 0; i < K; i++) {
      if (config[i] === 0) continue;
      const routeInput = routeInputs[i];
      if (routeInput <= 0n) continue;

      let currentInput = routeInput;
      const edgeResults = [];
      let routeGasETH = 0n;
      let failed = false;

      for (const edge of routes[i].edges) {
        const edgeResult = edgeLevelDP(edge.pools, currentInput, 20);
        totalEdgeDPCalls++;
        if (edgeResult.totalOutput <= 0n) { failed = true; break; }
        currentInput = edgeResult.totalOutput;
        for (const alloc of edgeResult.allocations) {
          routeGasETH += BigInt(alloc.pool.gasEstimate || 200000) * gasPrice;
        }
        edgeResults.push(edgeResult);
      }

      if (failed) continue;
      anyActive = true;
      totalOutput += currentInput;
      totalRouteGasETH += routeGasETH;
      routeResults.push({
        routeIndex: i,
        route: routes[i],
        input: routeInput,
        output: currentInput,
        edges: edgeResults
      });
    }

    if (!anyActive) continue;

    const overheadGasETH = BigInt(ROUTE_OVERHEAD_GAS * Math.max(0, routeResults.length - 1)) * gasPrice;
    const totalGasCostETH = totalRouteGasETH + overheadGasETH;
    const totalGasCostInOutput = ethToOutputRate > 0n
      ? totalGasCostETH * ethToOutputRate / (10n ** 18n)
      : 0n;
    const gasAdjustedOutput = totalOutput - totalGasCostInOutput;

    let totalGasEstimate = 0;
    for (const rr of routeResults) {
      for (const er of rr.edges) {
        for (const a of er.allocations) {
          totalGasEstimate += a.pool.gasEstimate || 200000;
        }
      }
    }
    totalGasEstimate += ROUTE_OVERHEAD_GAS * Math.max(0, routeResults.length - 1);

    if (bestSolution === null || gasAdjustedOutput > bestSolution.gasAdjustedOutput) {
      bestSolution = {
        routeAllocations: routeResults,
        totalOutput,
        gasAdjustedOutput,
        totalGasEstimate,
        configsEvaluated: 0,
        coarsePassConfigs: 0,
        finePassConfigs: 0
      };
    }
  }

  if (!bestSolution) return emptySolution();

  bestSolution.configsEvaluated = configsEvaluated;
  bestSolution.edgeDPCalls = totalEdgeDPCalls;
  return bestSolution;
}

function evaluateSingleRoute(route, totalAmount, gasPrice, ethToOutputRate) {
  let currentInput = totalAmount;
  let routeGasETH = 0n;

  for (const edge of route.edges) {
    const edgeResult = edgeLevelDP(edge.pools, currentInput, 20);
    if (edgeResult.totalOutput <= 0n) return { gasAdjustedOutput: -1n };
    currentInput = edgeResult.totalOutput;
    for (const alloc of edgeResult.allocations) {
      routeGasETH += BigInt(alloc.pool.gasEstimate || 200000) * gasPrice;
    }
  }

  const gasCostInOutput = ethToOutputRate > 0n
    ? routeGasETH * ethToOutputRate / (10n ** 18n)
    : 0n;
  return { gasAdjustedOutput: currentInput - gasCostInOutput, rawOutput: currentInput };
}

function emptySolution() {
  return {
    routeAllocations: [],
    totalOutput: 0n,
    gasAdjustedOutput: 0n,
    totalGasEstimate: 0,
    configsEvaluated: 0,
    edgeDPCalls: 0,
    coarsePassConfigs: 0,
    finePassConfigs: 0
  };
}
