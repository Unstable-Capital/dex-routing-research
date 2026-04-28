export class LineGraph {
  constructor() {
    this.nodes = new Map();
    this.adjacency = new Map();
    this.byEntry = new Map();
    this.byExit = new Map();
  }

  addNode(lgNode) {
    this.nodes.set(lgNode.id, lgNode);

    const entry = lgNode.srcToken;
    if (!this.byEntry.has(entry)) this.byEntry.set(entry, []);
    this.byEntry.get(entry).push(lgNode.id);

    const exit = lgNode.destToken;
    if (!this.byExit.has(exit)) this.byExit.set(exit, []);
    this.byExit.get(exit).push(lgNode.id);
  }

  buildEdges() {
    for (const [id, node] of this.nodes) {
      const candidateIds = this.byEntry.get(node.destToken) || [];
      const neighbors = [];
      for (const cid of candidateIds) {
        if (cid === id) continue;
        const candidate = this.nodes.get(cid);
        if (candidate.poolAddress.toLowerCase() === node.poolAddress.toLowerCase()) continue;
        neighbors.push(cid);
      }
      this.adjacency.set(id, neighbors);
    }
  }

  getEntryNodes(tokenAddr) {
    return this.byEntry.get(tokenAddr.toLowerCase()) || [];
  }

  getExitNodes(tokenAddr) {
    return this.byExit.get(tokenAddr.toLowerCase()) || [];
  }

  get nodeCount() {
    return this.nodes.size;
  }

  get edgeCount() {
    let count = 0;
    for (const neighbors of this.adjacency.values()) count += neighbors.length;
    return count;
  }
}

export function buildLineGraph(tokenGraphEdges) {
  const lg = new LineGraph();

  for (const edge of tokenGraphEdges) {
    const srcToken = edge.srcToken.toLowerCase();
    const destToken = edge.destToken.toLowerCase();
    const poolAddr = edge.pool.address.toLowerCase();
    const id = `${poolAddr}:${srcToken}→${destToken}`;

    lg.addNode({
      id,
      poolId: `${poolAddr}:${edge.pool.exchange}`,
      poolAddress: edge.pool.address,
      exchange: edge.pool.exchange,
      srcToken,
      destToken,
      srcTokenInfo: edge.srcTokenInfo || null,
      destTokenInfo: edge.destTokenInfo || null,
      gasEstimate: edge.gasEstimate,
      samples: edge.samples
    });
  }

  lg.buildEdges();
  return lg;
}
