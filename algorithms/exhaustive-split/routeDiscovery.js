export function discoverRoutes(poolCatalog, srcToken, destToken, maxHops = 3) {
  const srcAddr = srcToken.toLowerCase();
  const destAddr = destToken.toLowerCase();

  const tokenGraph = new Map();
  for (const pool of poolCatalog) {
    const src = pool.srcToken.toLowerCase();
    const dest = pool.destToken.toLowerCase();
    if (!tokenGraph.has(src)) tokenGraph.set(src, new Map());
    const neighbors = tokenGraph.get(src);
    if (!neighbors.has(dest)) neighbors.set(dest, []);
    neighbors.get(dest).push(pool);
  }

  const routes = [];
  const visitedTokens = new Set([srcAddr]);

  function dfs(currentToken, path) {
    if (path.length > maxHops) return;
    if (currentToken === destAddr) {
      routes.push({
        edges: path.map(e => ({
          srcToken: e.srcToken,
          destToken: e.destToken,
          srcTokenInfo: e.srcTokenInfo,
          destTokenInfo: e.destTokenInfo,
          pools: e.pools
        }))
      });
      return;
    }

    const neighbors = tokenGraph.get(currentToken);
    if (!neighbors) return;

    for (const [nextToken, pools] of neighbors) {
      if (visitedTokens.has(nextToken)) continue;
      visitedTokens.add(nextToken);

      const srcTokenInfo = pools[0].srcTokenInfo;
      const destTokenInfo = pools[0].destTokenInfo;

      path.push({ srcToken: currentToken, destToken: nextToken, srcTokenInfo, destTokenInfo, pools });
      dfs(nextToken, path);
      path.pop();
      visitedTokens.delete(nextToken);
    }
  }

  dfs(srcAddr, []);
  return routes;
}
