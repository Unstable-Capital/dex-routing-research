import { interpolateOutputCurve } from './interpolate.js';

export function getPhysicalPoolAddresses(route) {
  const addrs = new Set();
  for (const hop of route.hops) {
    if (hop.pool.isVirtual && hop.pool.legs) {
      for (const leg of hop.pool.legs) addrs.add(leg.poolAddress.toLowerCase());
    } else {
      addrs.add(hop.pool.poolAddress.toLowerCase());
    }
  }
  return addrs;
}

export function computeAllRoutes(catalog, srcTokenAddr, destTokenAddr, totalAmount, maxHops = 3, maxRoutes = 50) {
  const srcAddr = srcTokenAddr.toLowerCase();
  const destAddr = destTokenAddr.toLowerCase();

  const nonVirtualPools = [];
  const virtualPools = [];
  for (const pool of catalog) {
    if (pool.isVirtual) {
      virtualPools.push(pool);
    } else {
      nonVirtualPools.push(pool);
    }
  }

  const tokenGraph = new Map();
  for (const pool of nonVirtualPools) {
    const src = pool.srcToken.toLowerCase();
    const dest = pool.destToken.toLowerCase();
    if (!tokenGraph.has(src)) tokenGraph.set(src, []);
    tokenGraph.get(src).push(pool);
  }

  const routes = [];
  const visitedTokens = new Set([srcAddr]);

  function dfs(currentToken, path) {
    if (currentToken === destAddr && path.length > 0) {
      const hops = path.map(h => ({ ...h }));
      const id = hops.map(h => h.pool.poolAddress.toLowerCase()).join(':');
      routes.push({ id, hops });
      return;
    }
    if (path.length >= maxHops) return;

    const neighbors = tokenGraph.get(currentToken);
    if (!neighbors) return;

    const usedPoolAddrs = new Set(path.map(h => h.pool.poolAddress.toLowerCase()));

    for (const pool of neighbors) {
      const poolAddr = pool.poolAddress.toLowerCase();
      if (usedPoolAddrs.has(poolAddr)) continue;

      const nextToken = pool.destToken.toLowerCase();
      if (visitedTokens.has(nextToken)) continue;

      visitedTokens.add(nextToken);
      path.push({
        pool,
        srcToken: pool.srcToken,
        destToken: pool.destToken,
        srcTokenInfo: pool.srcTokenInfo,
        destTokenInfo: pool.destTokenInfo
      });

      dfs(nextToken, path);

      path.pop();
      visitedTokens.delete(nextToken);
    }
  }

  dfs(srcAddr, []);

  for (const vPool of virtualPools) {
    if (vPool.srcToken.toLowerCase() === srcAddr && vPool.destToken.toLowerCase() === destAddr) {
      const id = `virtual:${vPool.poolAddress.toLowerCase()}`;
      routes.push({
        id,
        hops: [{
          pool: vPool,
          srcToken: vPool.srcToken,
          destToken: vPool.destToken,
          srcTokenInfo: vPool.srcTokenInfo,
          destTokenInfo: vPool.destTokenInfo
        }]
      });
    }
  }

  for (const route of routes) {
    route.estimatedOutput = estimateSingleRouteOutput(route, totalAmount);
    route.physicalPoolAddresses = getPhysicalPoolAddresses(route);
  }

  routes.sort((a, b) => {
    if (b.estimatedOutput > a.estimatedOutput) return 1;
    if (b.estimatedOutput < a.estimatedOutput) return -1;
    return 0;
  });

  return routes.slice(0, maxRoutes);
}

function estimateSingleRouteOutput(route, totalAmount) {
  let currentAmount = totalAmount;
  for (const hop of route.hops) {
    if (!hop.pool.samples || hop.pool.samples.length === 0) return 0n;
    currentAmount = interpolateOutputCurve(hop.pool.samples, currentAmount);
    if (currentAmount <= 0n) return 0n;
  }
  return currentAmount;
}
