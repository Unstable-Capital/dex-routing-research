// A real IBlockManager for dex-lib. DummyBlockManager only stubs subscribeToLogs and never
// dispatches; this one actually fetches logs for subscribed pool addresses and feeds each
// subscriber's update() → processLog(), so dex-lib maintains pool state incrementally.
//
// Same dispatch path serves BOTH modes:
//   - advanceTo(block): apply the event set for an arbitrary block RANGE (historical delta,
//     e.g. B0→B1 = warm@B0 + events in (B0,B1]).
//   - startLive(pollMs): poll the head and advanceTo each new block (live streaming).
//
// dex-lib's processLog is identical for both — historical just applies a range-scoped event
// set instead of streaming one block at a time.
const hx = n => '0x' + BigInt(n).toString(16);
const num = v => Number(BigInt(v));
// AMM state-changing event topic0s (V2 Sync/Swap/Mint/Burn + V3 Swap/Mint/Burn/Collect/
// Flash/CollectProtocol). Filtering to these avoids feeding dex-lib subscribers events they
// don't handle (e.g. V2 LP-token Transfer), which otherwise trigger costly state regeneration.
const AMM_TOPICS = ['0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1', '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822', '0x4c209b5fc8ad50758f13e2e1088ba56a560dff690a1c6fef26394f4c03821c4f', '0xdccd412f0b1252819cb1fd330b93224ca42612892bb3f4f789976e6d81936496', '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67', '0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde', '0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c', '0x70935338e69775456a85ddef226c395fb668b63fa0115f5f20610b388e6ca9c0', '0xbdbdb71d7860376ba52b25a5028beea23581364a40522f6bcfb86bb1f2dca633', '0x596b573906218d3411850b26a6b437d6c4522fdb43d2d2386263f86d50b8b151'];

export class ReplayBlockManager {
  // `topics`: topic0 filter for getLogs. Default = AMM_TOPICS (V2/V3 handled events).
  // Pass a custom array to cover other adapters' event signatures (eager adapters like
  // UniswapV4/Balancer/Maverick have their OWN topics), or `null` to disable filtering
  // (safe when the subscribed address emits ONLY events the subscriber handles, e.g. a
  // singleton PoolManager/Vault). Backward-compatible: existing callers keep AMM_TOPICS.
  constructor(rpcUrl, startBlock, { addrChunk = 800, logChunk = 5000, conc = 16, topics = AMM_TOPICS } = {}) {
    this.rpc = rpcUrl; this._blockNumber = startBlock;
    this.subs = []; this.byAddr = new Map(); // address -> [subscriber,...]
    this.addrChunk = addrChunk; this.logChunk = logChunk; this.conc = conc; this._id = 1;
    this.topics = topics;
    this.stats = { advances: 0, logsApplied: 0, headersFetched: 0, updateCalls: 0 };
  }
  async _post(body, tries = 4) { // retry transient errors (prevents crashes under multi-worker reth contention)
    for (let i = 0; i < tries; i++) {
      try { const r = await fetch(this.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return await r.json(); }
      catch (e) { if (i === tries - 1) throw e; await new Promise(res => setTimeout(res, 200 * (i + 1))); }
    }
  }
  async _call(method, params, tries = 3) {
    for (let i = 0; i < tries; i++) {
      const j = await this._post({ jsonrpc: '2.0', id: this._id++, method, params });
      if (!j.error) return j.result;
      if (i === tries - 1) throw new Error(j.error.message);
      await new Promise(res => setTimeout(res, 200 * (i + 1)));
    }
  }

  // ---- IBlockManager surface (dex-lib calls these) ----
  subscribeToLogs(subscriber, contractAddress, _afterBlockNumber) {
    const addrs = (Array.isArray(contractAddress) ? contractAddress : [contractAddress]).map(a => a.toLowerCase());
    this.subs.push({ subscriber, addrs: new Set(addrs) });
    for (const a of addrs) { if (!this.byAddr.has(a)) this.byAddr.set(a, []); this.byAddr.get(a).push(subscriber); }
    subscriber.isTracking = () => true;
  }
  getLatestBlockNumber() { return this._blockNumber; }
  getActiveChainHead() { return { number: this._blockNumber, hash: '0x0', parentHash: '0x0', timestamp: 0 }; }

  // ---- driver ----
  async advanceTo(toBlock) {
    const from = this._blockNumber + 1;
    if (toBlock < from) return { logs: 0, ms: 0 };
    const t0 = Date.now();
    const addrUnion = [...this.byAddr.keys()];
    // eth_getLogs for the subscribed address set over (from..toBlock], chunked by address & range
    const raw = [];
    const chunk = (arr, n) => { const o = []; for (let i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; };
    const tasks = [];
    for (const aChunk of chunk(addrUnion, this.addrChunk))
      for (let f = from; f <= toBlock; f += this.logChunk)
        tasks.push([aChunk, f, Math.min(f + this.logChunk - 1, toBlock)]);
    let i = 0;
    await Promise.all(Array.from({ length: this.conc }, async () => {
      while (i < tasks.length) { const [aC, f, t] = tasks[i++]; const part = await this._call('eth_getLogs', [{ address: aC, ...(this.topics ? { topics: [this.topics] } : {}), fromBlock: hx(f), toBlock: hx(t) }]); for (const l of part) raw.push(l); }
    }));
    // normalize (web3 Log wants numeric block/log indices)
    const logs = raw.map(l => ({ address: l.address, topics: l.topics, data: l.data, blockNumber: num(l.blockNumber), logIndex: num(l.logIndex), transactionIndex: num(l.transactionIndex ?? '0x0'), transactionHash: l.transactionHash, blockHash: l.blockHash, removed: false }));
    // block headers for blocks that carry logs (timestamp/hash used by V3 handlers)
    const blockHeaders = {};
    const bns = [...new Set(logs.map(l => l.blockNumber))].sort((a, b) => a - b);
    let hi = 0;
    await Promise.all(Array.from({ length: this.conc }, async () => {
      while (hi < bns.length) { const bn = bns[hi++]; const b = await this._call('eth_getBlockByNumber', [hx(bn), false]); blockHeaders[bn] = { number: bn, hash: b.hash, parentHash: b.parentHash, timestamp: num(b.timestamp) }; }
    }));
    this.stats.headersFetched += bns.length;
    // group logs by subscriber via byAddr (O(logs), not O(subs×logs))
    const bucket = new Map(); // subscriber -> logs[]
    for (const l of logs) { const subs = this.byAddr.get(l.address.toLowerCase()); if (!subs) continue; for (const sub of subs) { let arr = bucket.get(sub); if (!arr) bucket.set(sub, arr = []); arr.push(l); } }
    for (const [sub, mine] of bucket) {
      mine.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
      await sub.update(mine, blockHeaders);
      this.stats.updateCalls++; this.stats.logsApplied += mine.length;
    }
    this._blockNumber = toBlock; this.stats.advances++;
    return { logs: logs.length, subs: this.subs.length, ms: Date.now() - t0 };
  }

  // Buffered historical SERIES: prefetch the whole range's logs ONCE (chunked), then materialize
  // state block-by-block, calling onBlock(b, {logs}) after each so the caller can quote at every
  // block. Same per-block processLog work as N× advanceTo(+1), but ONE getLogs pass instead of N
  // — collapses N round-trips into a few chunked calls (big win vs remote RPC; modest vs local).
  // Only for a KNOWN historical range; live head-following must fetch per new block.
  async advanceSeries(toBlock, onBlock) {
    const from = this._blockNumber + 1;
    if (toBlock < from) return { blocks: 0, logs: 0, fetchMs: 0, totalMs: 0 };
    const t0 = Date.now();
    const chunk = (arr, n) => { const o = []; for (let i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; };
    // 1. prefetch ALL logs over (from..toBlock] once
    const addrUnion = [...this.byAddr.keys()];
    const tasks = [];
    for (const aC of chunk(addrUnion, this.addrChunk))
      for (let f = from; f <= toBlock; f += this.logChunk)
        tasks.push([aC, f, Math.min(f + this.logChunk - 1, toBlock)]);
    const raw = []; let i = 0;
    await Promise.all(Array.from({ length: this.conc }, async () => {
      while (i < tasks.length) { const [aC, f, t] = tasks[i++]; const part = await this._call('eth_getLogs', [{ address: aC, ...(this.topics ? { topics: [this.topics] } : {}), fromBlock: hx(f), toBlock: hx(t) }]); for (const l of part) raw.push(l); }
    }));
    const logs = raw.map(l => ({ address: l.address, topics: l.topics, data: l.data, blockNumber: num(l.blockNumber), logIndex: num(l.logIndex), transactionIndex: num(l.transactionIndex ?? '0x0'), transactionHash: l.transactionHash, blockHash: l.blockHash, removed: false }));
    // 2. headers for blocks that carry logs
    const blockHeaders = {};
    const bns = [...new Set(logs.map(l => l.blockNumber))].sort((a, b) => a - b);
    let hi = 0;
    await Promise.all(Array.from({ length: this.conc }, async () => {
      while (hi < bns.length) { const bn = bns[hi++]; const b = await this._call('eth_getBlockByNumber', [hx(bn), false]); blockHeaders[bn] = { number: bn, hash: b.hash, parentHash: b.parentHash, timestamp: num(b.timestamp) }; }
    }));
    this.stats.headersFetched += bns.length;
    const fetchMs = Date.now() - t0;
    // 3. index buffer by block (sorted)
    logs.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
    const byBlock = new Map();
    for (const l of logs) { let a = byBlock.get(l.blockNumber); if (!a) byBlock.set(l.blockNumber, a = []); a.push(l); }
    // 4. materialize block-by-block from the buffer + emit each block
    let applied = 0;
    for (let b = from; b <= toBlock; b++) {
      const blockLogs = byBlock.get(b);
      if (blockLogs && blockLogs.length) {
        const bucket = new Map();
        for (const l of blockLogs) { const subs = this.byAddr.get(l.address.toLowerCase()); if (!subs) continue; for (const sub of subs) { let arr = bucket.get(sub); if (!arr) bucket.set(sub, arr = []); arr.push(l); } }
        for (const [sub, mine] of bucket) { await sub.update(mine, blockHeaders); this.stats.updateCalls++; applied += mine.length; }
      }
      this._blockNumber = b;
      if (onBlock) await onBlock(b, { logs: blockLogs ? blockLogs.length : 0, blockLogs: blockLogs || [] });
    }
    this.stats.advances++; this.stats.logsApplied += applied;
    return { blocks: toBlock - from + 1, logs: logs.length, applied, fetchMs, totalMs: Date.now() - t0 };
  }

  async startLive({ pollMs = 3000, onBlock } = {}) {
    this._live = true;
    while (this._live) {
      const head = num(await this._call('eth_blockNumber', []));
      if (head > this._blockNumber) { const r = await this.advanceTo(head); if (onBlock) onBlock(head, r); }
      await new Promise(res => setTimeout(res, pollMs));
    }
  }
  stopLive() { this._live = false; }
}
