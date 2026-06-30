// Alternative adapter wrapper using paraswap-dex-lib's built-in PricingHelper.
//
// Why this exists alongside adapterWrapper.js:
//   adapterWrapper.js maintains a hand-curated ADAPTER_MAP of 23 DEXes and
//   instantiates them one at a time. paraswap-dex-lib's PricingHelper already
//   does that for ALL ~90 supported DEXes via DexAdapterService — with per-DEX
//   timeouts, error isolation, and parallel init. This wrapper exposes the same
//   shape as adapterWrapper.js (createPricingSystem, quoteAllAdapters, etc.) so
//   callers can A/B test the two coverage strategies.
//
// IMPORTANT: HTTP_PROVIDER_* env vars MUST be set BEFORE the first paraswap-dex-lib
// require() — config.ts reads env at module-eval time. The caller is responsible
// for setting them before importing this module.

import { createRequire } from 'module';
const require = createRequire(import.meta.url);

let DexAdapterService, PricingHelper, DummyDexHelper, Network, SwapSide;

function ensureLibLoaded() {
  if (DexAdapterService) return;
  ({ DexAdapterService } = require((process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/index.ts'));
  ({ PricingHelper }     = require((process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/pricing-helper.ts'));
  ({ DummyDexHelper }    = require((process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex-helper/dummy-dex-helper.ts'));
  ({ Network, SwapSide } = require((process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/constants.ts'));
}

// Minimal logger constructor that PricingHelper expects.
function makeLoggerConstructor() {
  return (name) => ({
    log:   (...a) => {},                                           // suppress; uncomment if debugging
    info:  (...a) => {},
    warn:  (...a) => console.error(`[WARN][${name}]`, ...a),
    error: (...a) => console.error(`[ERROR][${name}]`, ...a),
    debug: (...a) => {},
    trace: (...a) => {},
    fatal: (...a) => console.error(`[FATAL][${name}]`, ...a),
  });
}

function networkOf(chain) {
  return chain === 'mainnet' ? Network.MAINNET : Network.BASE;
}

export async function createPricingSystem(rpcUrls) {
  // Make sure callers set the env before importing this module; do a sanity check.
  if (!process.env.HTTP_PROVIDER_1) process.env.HTTP_PROVIDER_1 = rpcUrls.mainnet;
  if (!process.env.HTTP_PROVIDER_8453) process.env.HTTP_PROVIDER_8453 = rpcUrls.base;

  // DexAdapterService constructs ALL registered adapters eagerly. Some RFQ
  // adapters assert on missing API keys at constructor-time (Native is the
  // current blocker; others may join later). Provide dummies so construction
  // succeeds — they will simply fail to quote, which is the desired behavior
  // since off-chain RFQ history can't be replayed anyway.
  process.env.API_KEY_NATIVE = process.env.API_KEY_NATIVE || 'dummy';

  // System-wide HTTPS_PROXY (xray-proxy at 127.0.0.1:1087 in our setup)
  // breaks HTTPS to The Graph's gateway (proxy sends plain HTTP to HTTPS port
  // → Cloudflare 400). Strip proxy env for the current node process so axios
  // (used by paraswap-dex-lib for subgraph calls) goes direct. Local RPC and
  // anything else also goes direct, which is what we want anyway.
  delete process.env.HTTPS_PROXY;
  delete process.env.HTTP_PROXY;
  delete process.env.https_proxy;
  delete process.env.http_proxy;
  delete process.env.ALL_PROXY;
  delete process.env.all_proxy;

  ensureLibLoaded();

  const loggerCtor = makeLoggerConstructor();

  // Build one PricingHelper per chain. Construction is what instantiates every
  // registered DEX adapter for that network (via DexAdapterService).
  const systems = {};
  for (const chain of ['mainnet', 'base']) {
    const url = rpcUrls[chain];
    if (!url) continue;
    const helper = new DummyDexHelper(networkOf(chain), url);
    const svc = new DexAdapterService(helper, networkOf(chain));
    const pricing = new PricingHelper(svc, loggerCtor);
    systems[chain] = { helper, svc, pricing, allKeys: pricing.getAllDexKeys() };
  }

  const initDone = new Set();
  const initStatus = new Map();  // `${chain}:${key}` → { state: 'ok'|'no_init'|'failed', ms, error? }

  /**
   * One-shot init across the requested DEX keys. Defaults to ALL keys, which
   * fans out initializePricing() in parallel via Promise.all internally.
   * Re-initing for a different block number is OK — adapters are no-ops if
   * already pinned.
   */
  async function initAll({ chain = 'mainnet', blockNumber, dexKeys, verbose = false } = {}) {
    const sys = systems[chain];
    if (!sys) throw new Error(`No system for chain ${chain}`);
    const keys = dexKeys || sys.allKeys;
    const bn = blockNumber || (await sys.helper.provider.getBlockNumber());
    const fresh = keys.filter(k => !initDone.has(`${chain}:${k}`));
    if (fresh.length === 0) return getInitStatus(chain);
    // PricingHelper.initialize spawns one Promise per key; we wrap with a timeout
    // so a single bad DEX doesn't hang the whole batch.
    await Promise.all(
      fresh.map(async (key) => {
        const tag = `${chain}:${key}`;
        const t0 = Date.now();
        try {
          const dex = sys.svc.getDexByKey(key);
          if (!dex || typeof dex.initializePricing !== 'function') {
            initStatus.set(tag, { state: 'no_init', ms: 0 });
            initDone.add(tag);
            return;
          }
          await Promise.race([
            dex.initializePricing(bn),
            new Promise((_, rej) => setTimeout(() => rej(new Error('init timeout')), 60000)),
          ]);
          initStatus.set(tag, { state: 'ok', ms: Date.now() - t0 });
          initDone.add(tag);
        } catch (e) {
          initStatus.set(tag, { state: 'failed', ms: Date.now() - t0, error: (e?.message || String(e)).slice(0, 200) });
          initDone.add(tag);
        }
      }),
    );

    if (verbose) {
      const status = getInitStatus(chain);
      const counts = { ok: 0, no_init: 0, failed: 0 };
      for (const s of Object.values(status)) counts[s.state] = (counts[s.state] || 0) + 1;
      console.error(`[initAll ${chain}] ok=${counts.ok} no_init=${counts.no_init} failed=${counts.failed}`);
      console.error('  failed:');
      for (const [key, s] of Object.entries(status)) {
        if (s.state === 'failed') console.error(`    ${key.padEnd(28)} ${s.ms}ms: ${s.error}`);
      }
    }
    return getInitStatus(chain);
  }

  function getInitStatus(chain = 'mainnet') {
    const out = {};
    for (const [tag, status] of initStatus) {
      if (tag.startsWith(`${chain}:`)) out[tag.slice(chain.length + 1)] = status;
    }
    return out;
  }

  /**
   * Quote across ALL registered DEXes for a given pair and amounts at a block.
   * Returns a flat list of PoolPrices objects — each entry has:
   *   { unit, prices, gasCost, data, poolAddresses, poolIdentifiers, exchange, ... }
   */
  async function quoteAllAdapters({ chain = 'mainnet', srcToken, destToken, amounts, blockNumber, dexKeys }) {
    const sys = systems[chain];
    if (!sys) throw new Error(`No system for chain ${chain}`);
    const keys = dexKeys || sys.allKeys;
    const idMap = await sys.pricing.getPoolIdentifiers(srcToken, destToken, SwapSide.SELL, blockNumber, keys);
    const prices = await sys.pricing.getPoolPrices(
      srcToken, destToken, amounts, SwapSide.SELL, blockNumber, keys, idMap,
    );
    // PricingHelper returns an array of arrays-or-null per dex key; flatten + drop nulls.
    return prices.flat().filter(Boolean);
  }

  /**
   * Convenience: quote a SPECIFIC pool address by passing the pool addresses we want
   * via limitPoolsMap. PricingHelper restricts each adapter to that subset.
   */
  async function quoteSpecificPool({ chain = 'mainnet', srcToken, destToken, amounts, blockNumber, poolAddress, dexKeys }) {
    // We can't directly limit by pool address — PricingHelper takes pool IDENTIFIERS per dex.
    // So: resolve pool ids (optionally only for `dexKeys`, e.g. the pool's own exchange,
    // to avoid querying all ~90 adapters), then filter to ones whose poolAddress matches.
    const all = await quoteAllAdapters({ chain, srcToken, destToken, amounts, blockNumber, dexKeys });
    const target = poolAddress.toLowerCase();
    return all.filter(p => (p.poolAddresses || []).some(a => a.toLowerCase() === target));
  }

  function getAllDexKeys(chain = 'mainnet') {
    return systems[chain]?.allKeys || [];
  }

  /**
   * Returns the per-adapter pool-identifier map for a given pair WITHOUT
   * running the (slow) getPoolPrices step. Useful for coverage diagnostics
   * — answers "which adapters claim to have pools for this pair?".
   */
  async function probePoolIdentifiers({ chain = 'mainnet', srcToken, destToken, blockNumber, dexKeys } = {}) {
    const sys = systems[chain];
    const keys = dexKeys || sys.allKeys;
    return await sys.pricing.getPoolIdentifiers(srcToken, destToken, SwapSide.SELL, blockNumber, keys);
  }

  return {
    systems,
    initAll,
    getInitStatus,
    quoteAllAdapters,
    quoteSpecificPool,
    probePoolIdentifiers,
    getAllDexKeys,
    // Expose underlying objects for advanced callers
    _internal: { DexAdapterService, PricingHelper, DummyDexHelper, Network, SwapSide },
  };
}
