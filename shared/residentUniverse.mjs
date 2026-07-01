// Resident universe = dex-lib EventPools as the SINGLE state, so any algorithm quotes
// via dex-lib's native pricing.
//
// Our pipeline (residentPipeline.mjs) does discover + TVL-filter → survivor pool set.
// dex-lib already maintains a resident, self-updating EventPool (StatefulEventSubscriber)
// per pool, and prices from it. So we don't keep a second copy of state: we use our
// survivor set only to decide WHICH pairs to make resident in dex-lib, "warm" them (one
// getPoolPrices call per pair triggers generateState + caches the EventPool), and then
// expose dex-lib's native quote(src,dest,amounts) — usable by any router/arb/algo.
//
// Live maintenance: dex-lib's DexHelper.blockManager dispatches new-block logs to each
// EventPool's processLog, so once warmed the pools self-update. (This module warms/quotes
// at a fixed block; wiring the live head is a helper swap, noted in build().)
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
import fs from 'fs';
import { ADAPTERS, buildContext } from './residentPipeline.mjs';
import { createPricingSystem } from './pricingHelperWrapper.js';
import { ReplayBlockManager } from './replayBlockManager.mjs';
import { snapshotStates, installRestore, restoreStats, installSnapshot, dumpSnapshot } from './coldCache.mjs';

const RPC = process.env.RPC_URL_MAINNET;
const pairKey = (a, b) => [a.toLowerCase(), b.toLowerCase()].sort().join('-');
export const pairKeyOf = pairKey;
// stable hash-shard so initial warm and re-filter new-survivors partition consistently
export const shardOf = (key, n) => { let h = 0; for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0; return h % n; };
async function pMap(items, fn, conc) { const out = new Array(items.length); let i = 0; await Promise.all(Array.from({ length: conc }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } })); return out; }

// Build the resident universe from the cached survivor set (surv_<key>.json produced by
// the TVL filter). Warms each unique survivor token-pair into dex-lib resident EventPools.
export async function buildResidentUniverse({ block, dexKeys, samplePairs = 0, warmConc = 12, bmOpts = {}, coldRestore = null, coldSnapshot = null, shard = 0, nShard = 1 } = {}) {
  const ctx = await buildContext();
  const keys = dexKeys || ADAPTERS.map(a => a.key);
  process.env.HTTP_PROVIDER_1 = RPC;
  if (coldRestore) installRestore(coldRestore); // patch initialize() to restore state from snapshot (no generateState) BEFORE any pool is built
  else if (coldSnapshot) installSnapshot(); // patch initialize() to record EVERY pool's state after init
  const pricing = await createPricingSystem({ mainnet: RPC });
  // Install a real block manager BEFORE init/warm so every EventPool subscribes to it (not
  // the dummy). It then drives dex-lib's incremental state via advanceTo()/startLive().
  const bm = new ReplayBlockManager(RPC, block, bmOpts);
  pricing.systems.mainnet.helper.blockManager = bm;
  await pricing.initAll({ chain: 'mainnet', dexKeys: keys });

  // unique token-pairs across survivors (a pair may back many pools: V2 + V3 fee tiers)
  const pairs = new Map();
  for (const a of ADAPTERS) {
    if (!keys.includes(a.key)) continue;
    let survs; try { survs = JSON.parse(fs.readFileSync(`/tmp/bench/surv_${a.key}.json`)); } catch { continue; }
    for (const p of survs) { const k = pairKey(p.token0, p.token1); if (!pairs.has(k)) pairs.set(k, { token0: p.token0, token1: p.token1 }); }
  }
  let pairList = [...pairs.values()];
  if (nShard > 1) pairList = pairList.filter(p => shardOf(pairKey(p.token0, p.token1), nShard) === shard); // idea#5 pool-shard
  if (samplePairs) pairList = pairList.slice(0, samplePairs);

  const dec = t => ctx.decCache.get(t.toLowerCase()) ?? 18;
  const tok = t => ({ address: t, decimals: dec(t) });

  // WARM: one quote per pair makes dex-lib generateState + cache the EventPool(s) resident.
  const t0 = Date.now();
  let warmed = 0;
  await pMap(pairList, async pr => {
    try {
      const r = await pricing.quoteAllAdapters({ srcToken: tok(pr.token0), destToken: tok(pr.token1), amounts: [0n, 10n ** BigInt(dec(pr.token0))], blockNumber: block, dexKeys: keys });
      if (r && r.length) warmed++;
    } catch {}
  }, warmConc);
  const warmMs = Date.now() - t0;

  // NATIVE quote primitive — any algorithm calls this. Returns dex-lib PoolPrices for the
  // pair (per pool: prices, gasCost, exchange, poolAddresses) from the resident state.
  const quote = (srcToken, destToken, amounts, atBlock = bm.getLatestBlockNumber()) =>
    pricing.quoteAllAdapters({ srcToken, destToken, amounts, blockNumber: atBlock, dexKeys: keys });

  // drive dex-lib state forward: historical range (advanceTo) or live (startLive)
  const advanceTo = b => bm.advanceTo(b);
  if (coldSnapshot) dumpSnapshot(coldSnapshot); // dump ALL initialized pool states for later cold-restore

  return { pricing, ctx, quote, tok, advanceTo, bm, pairs: pairList, warmed, warmMs, dexKeys: keys, restoreStats };
}
