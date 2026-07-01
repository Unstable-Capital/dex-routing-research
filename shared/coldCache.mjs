// Cold-state caching: snapshot every dex-lib EventPool's state after a full warm, then on a
// later run RESTORE it without generateState (no RPC) — turns the ~55s cold warm into a
// ~instant CPU/disk load, and unlocks idea#5 (parallel copies "from cache" at staggered blocks).
//
// Mechanism: dex-lib's StatefulEventSubscriber.initialize(bn, {state}) sets state directly (no
// RPC). We monkey-patch the base initialize() to restore from a snapshot keyed by pool .name
// (deterministic per pool), falling back to the original generateState path on a miss. Uses
// dex-lib's own Utils.Serialize/Parse (BigInt-aware).
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
import fs from 'fs';
const LIB = (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src';
const { StatefulEventSubscriber } = require(`${LIB}/stateful-event-subscriber.ts`);
const { Utils } = require(`${LIB}/utils.ts`);

// snapshot: capture EVERY initialized pool's state (not just subscribed ones) by patching
// initialize to record state after the real init runs.
let _snapInstalled = false, _snap = null;
export function installSnapshot() {
  _snap = {};
  if (_snapInstalled) return;
  _snapInstalled = true;
  const orig = StatefulEventSubscriber.prototype.initialize;
  StatefulEventSubscriber.prototype.initialize = async function (bn, options) {
    const r = await orig.call(this, bn, options);
    try { const st = this.getState && this.getState(); if (st) _snap[this.name] = Utils.Serialize({ bn: this.getStateBlockNumber ? this.getStateBlockNumber() : bn, state: st }); } catch {}
    return r;
  };
}
export function dumpSnapshot(file) { fs.writeFileSync(file, JSON.stringify(_snap || {})); return Object.keys(_snap || {}).length; }
// legacy (subs-only) — kept for callers; prefer installSnapshot/dumpSnapshot
export function snapshotStates(bm, file) {
  const out = {};
  for (const s of bm.subs) { const sub = s.subscriber || s; try { const st = sub.getState && sub.getState(); if (st) out[sub.name] = Utils.Serialize({ bn: sub.getStateBlockNumber ? sub.getStateBlockNumber() : 0, state: st }); } catch {} }
  fs.writeFileSync(file, JSON.stringify(out)); return Object.keys(out).length;
}

let _installed = false, _cache = null;
const _stats = { hits: 0, miss: 0 };
export function installRestore(file) {
  _cache = JSON.parse(fs.readFileSync(file, 'utf8'));
  _stats.hits = 0; _stats.miss = 0;
  if (_installed) return;
  _installed = true;
  const orig = StatefulEventSubscriber.prototype.initialize;
  StatefulEventSubscriber.prototype.initialize = async function (bn, options) {
    const c = _cache && _cache[this.name];
    if (c && !(options && options.forceRegenerate)) {
      try {
        const parsed = Utils.Parse(c);
        this.setState(parsed.state, bn, 'coldrestore');
        this.addressesSubscribed = (this.addressesSubscribed || []).filter(a => !!a);
        this.dexHelper.blockManager.subscribeToLogs(this, this.addressesSubscribed, bn);
        this.isInitialized = true;
        _stats.hits++;
        return;
      } catch { /* fall through to real init */ }
    }
    _stats.miss++;
    return orig.call(this, bn, options);
  };
}
export const restoreStats = () => ({ ..._stats });
