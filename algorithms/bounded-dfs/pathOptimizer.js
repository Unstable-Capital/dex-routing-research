import { Path } from './path.js';

export function findOptimalPath(fillsBySource, targetInput, gasPrice, ethToOutputRate, runLimit = 256) {
  if (fillsBySource.length === 0) {
    return new Path(targetInput, gasPrice, ethToOutputRate);
  }

  const singleSourcePaths = fillsBySource.map(fills => {
    const p = new Path(targetInput, gasPrice, ethToOutputRate);
    for (const fill of fills) {
      p.addFill(fill);
    }
    return { path: p, fills };
  });

  singleSourcePaths.sort((a, b) => {
    if (a.path.isComplete() && !b.path.isComplete()) return -1;
    if (!a.path.isComplete() && b.path.isComplete()) return 1;
    if (a.path.isComplete() && b.path.isComplete()) {
      return b.path.adjustedCompleteRate() - a.path.adjustedCompleteRate();
    }
    return Number(b.path.adjustedOutput - a.path.adjustedOutput);
  });

  let bestPath = singleSourcePaths[0].path;
  let remainingSteps = runLimit;
  let totalDfsSteps = 0;

  for (let i = 1; i < singleSourcePaths.length; i++) {
    if (remainingSteps <= 0) break;

    const maxStepsForThisMix = Math.max(Math.floor(remainingSteps * 0.5), 32);
    const { path: result, steps } = mixPaths(
      bestPath,
      singleSourcePaths[i],
      targetInput,
      gasPrice,
      ethToOutputRate,
      maxStepsForThisMix
    );
    bestPath = result;
    totalDfsSteps += steps;
    remainingSteps -= maxStepsForThisMix;
  }

  bestPath.dfsSteps = totalDfsSteps;
  return bestPath;
}

function mixPaths(pathA, sourceB, targetInput, gasPrice, ethToOutputRate, maxSteps) {
  const allFills = [];

  const sourceAIds = new Set();
  for (const f of pathA.fills) sourceAIds.add(f.sourcePathId);

  for (const f of pathA.fills) allFills.push(f);
  for (const f of sourceB.fills) {
    if (!sourceAIds.has(f.sourcePathId)) allFills.push(f);
  }

  allFills.sort((a, b) => {
    const rateA = Number(a.index === 0 ? a.adjustedOutput : a.output) / Number(a.input);
    const rateB = Number(b.index === 0 ? b.adjustedOutput : b.output) / Number(b.input);
    if (rateA !== rateB) return rateB - rateA;
    if (a.sourcePathId === b.sourcePathId) return a.index - b.index;
    return 0;
  });

  let bestPath = pathA;
  let stepCount = 0;

  function walk(currentPath, fillIndex) {
    stepCount++;
    if (stepCount > maxSteps) return;

    if (currentPath.isBetterThan(bestPath)) {
      bestPath = currentPath;
    }

    if (currentPath.isComplete()) return;

    let pruneIndex = allFills.length;
    if (bestPath.isComplete()) {
      const bestRate = bestPath.adjustedCompleteRate();
      for (let j = fillIndex; j < allFills.length; j++) {
        const fillRate = Number(allFills[j].output) / Number(allFills[j].input);
        if (fillRate < bestRate * 0.95) {
          pruneIndex = j;
          break;
        }
      }
    }

    for (let i = fillIndex; i < pruneIndex; i++) {
      if (stepCount > maxSteps) return;
      const fill = allFills[i];
      if (currentPath.isValidNextFill(fill)) {
        walk(currentPath.clone().addFill(fill), i + 1);
      }
    }
  }

  const emptyPath = new Path(targetInput, gasPrice, ethToOutputRate);
  walk(emptyPath, 0);

  return { path: bestPath, steps: stepCount };
}
