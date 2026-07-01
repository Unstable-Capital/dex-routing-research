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

export class ReplayBlockManager {
  constructor(rpcUrl, startBlock, { addrChunk = 800, logChunk = 5000, conc = 16 } = {}) {
    this.rpc = rpcUrl; this._blockNumber = startBlock;
    this.subs = []; this.byAddr = new Map(); // address -> [subscriber,...]
    this.addrChunk = addrChunk; this.logChunk = logChunk; this.conc = conc; this._id = 1;
    this.stats = { advances: 0, logsApplied: 0, headersFetched: 0, updateCalls: 0 };
  }
  async _post(body) { const r = await fetch(this.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return r.json(); }
  async _call(method, params) { const j = await this._post({ jsonrpc: '2.0', id: this._id++, method, params }); if (j.error) throw new Error(j.error.message); return j.result; }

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
      while (i < tasks.length) { const [aC, f, t] = tasks[i++]; const part = await this._call('eth_getLogs', [{ address: aC, fromBlock: hx(f), toBlock: hx(t) }]); for (const l of part) raw.push(l); }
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
    // dispatch per subscriber, in (block, logIndex) order
    for (const s of this.subs) {
      const mine = logs.filter(l => s.addrs.has(l.address.toLowerCase())).sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
      if (!mine.length) continue;
      await s.subscriber.update(mine, blockHeaders);
      this.stats.updateCalls++; this.stats.logsApplied += mine.length;
    }
    this._blockNumber = toBlock; this.stats.advances++;
    return { logs: logs.length, subs: this.subs.length, ms: Date.now() - t0 };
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
