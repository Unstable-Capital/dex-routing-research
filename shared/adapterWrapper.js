import { createRequire } from 'module';
const require = createRequire(import.meta.url);

let DummyDexHelper, Network, SwapSide;
function ensureDexLibLoaded() {
  if (DummyDexHelper) return;
  ({ DummyDexHelper } = require((process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex-helper/dummy-dex-helper.ts'));
  ({ Network, SwapSide } = require((process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/constants.ts'));
}

const ADAPTER_MAP = {
  'uniswapv3':                     { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/uniswap-v3/uniswap-v3.ts', className: 'UniswapV3', dexKey: 'UniswapV3' },
  'UniswapV3':                     { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/uniswap-v3/uniswap-v3.ts', className: 'UniswapV3', dexKey: 'UniswapV3' },
  'uniswapv4':                     { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/uniswap-v4/uniswap-v4.ts', className: 'UniswapV4', dexKey: 'UniswapV4' },
  'UniswapV4':                     { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/uniswap-v4/uniswap-v4.ts', className: 'UniswapV4', dexKey: 'UniswapV4' },
  'CurveV1StableNg':               { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/curve-v1-stable-ng/curve-v1-stable-ng.ts', className: 'CurveV1StableNg', dexKey: 'CurveV1StableNg' },
  'FluidDex':                      { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/fluid-dex/fluid-dex.ts', className: 'FluidDex', dexKey: 'FluidDex' },
  'PancakeswapV3':                 { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/pancakeswap-v3/pancakeswap-v3.ts', className: 'PancakeswapV3', dexKey: 'PancakeswapV3' },
  'QuickSwapV4':                   { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/algebra-integral/algebra-integral.ts', className: 'AlgebraIntegral', dexKey: 'QuickSwapV4' },
  'LitePsm':                       { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/lite-psm/lite-psm.ts', className: 'LitePsm', dexKey: 'LitePsm' },
  'wstETH':                        { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/wsteth/wsteth.ts', className: 'WstETH', dexKey: 'wstETH' },
  'CurveV1':                       { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/curve-v1/curve-v1.ts', className: 'CurveV1', dexKey: 'CurveV1' },
  'MaverickV2':                    { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/maverick-v2/maverick-v2.ts', className: 'MaverickV2', dexKey: 'MaverickV2' },
  'SolidlyV3':                     { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/solidly-v3/solidly-v3.ts', className: 'SolidlyV3', dexKey: 'SolidlyV3' },
  'EkuboV3':                       { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/ekubo-v3/ekubo-v3.ts', className: 'EkuboV3', dexKey: 'EkuboV3' },
  'Spark':                         { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/spark/spark.ts', className: 'Spark', dexKey: 'Spark' },
  'sUSDe':                         { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/erc4626/erc4626.ts', className: 'ERC4626', dexKey: 'sUSDe' },
  'AerodromeSlipstream':           { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/uniswap-v3/forks/velodrome-slipstream/velodrome-slipstream.ts', className: 'VelodromeSlipstream', dexKey: 'AerodromeSlipstream' },
  'AerodromeSlipstreamNewFactory': { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/uniswap-v3/forks/velodrome-slipstream/velodrome-slipstream.ts', className: 'VelodromeSlipstream', dexKey: 'AerodromeSlipstreamNewFactory' },
  'Aerodrome':                     { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/solidly/forks-override/velodromeV2.ts', className: 'VelodromeV2', dexKey: 'Aerodrome' },
  'BalancerV3':                    { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/balancer-v3/balancer-v3.ts', className: 'BalancerV3', dexKey: 'BalancerV3' },
  'SkyConverter':                  { module: (process.env.PARASWAP_DEX_LIB || process.cwd() + '/../paraswap-dex-lib') + '/src/dex/sky-converter/sky-converter.ts', className: 'SkyConverter', dexKey: 'SkyConverter' },
};

const SKIP_EXCHANGES = new Set(['CurveV2', 'Native', 'AugustusRFQ', 'metric', 'SkyConverter', 'QuickSwapV4', 'EkuboV3']);

// Adapters that need initializePricing() — global pool discovery, slow but cached
const SLOW_INIT_EXCHANGES = new Set(['FluidDex', 'CurveV1StableNg', 'CurveV1', 'BalancerV3', 'UniswapV4']);

// Fast adapters: work without initializePricing or init quickly per-pool
const FAST_EXCHANGES = {
  mainnet: ['UniswapV3', 'MaverickV2', 'SolidlyV3', 'wstETH', 'LitePsm', 'Spark', 'sUSDe', 'PancakeswapV3'],
  base: ['AerodromeSlipstream', 'AerodromeSlipstreamNewFactory', 'Aerodrome', 'PancakeswapV3', 'UniswapV3', 'SolidlyV3', 'MaverickV2', 'wstETH'],
};
const SLOW_EXCHANGES = {
  mainnet: ['CurveV1StableNg', 'BalancerV3', 'FluidDex', 'UniswapV4'],
  base: ['CurveV1StableNg', 'BalancerV3', 'FluidDex'],
};
const ALL_EXCHANGES = {
  mainnet: [...FAST_EXCHANGES.mainnet, ...SLOW_EXCHANGES.mainnet],
  base: [...FAST_EXCHANGES.base, ...SLOW_EXCHANGES.base],
};

export async function createAdapterSystem(rpcUrls) {
  process.env.HTTP_PROVIDER_1 = process.env.HTTP_PROVIDER_1 || rpcUrls.mainnet;
  process.env.HTTP_PROVIDER_8453 = process.env.HTTP_PROVIDER_8453 || rpcUrls.base;
  ensureDexLibLoaded();

  const dexHelpers = {
    mainnet: new DummyDexHelper(Network.MAINNET, rpcUrls.mainnet),
    base: new DummyDexHelper(Network.BASE, rpcUrls.base),
  };

  const adapterCache = new Map();
  const moduleCache = new Map();
  const initDone = new Set();  // tracks which adapters have been initialized

  function loadModule(modulePath) {
    if (!moduleCache.has(modulePath)) {
      moduleCache.set(modulePath, require(modulePath));
    }
    return moduleCache.get(modulePath);
  }

  function getOrCreateAdapter(chain, exchangeKey) {
    const cacheKey = `${chain}:${exchangeKey}`;
    if (adapterCache.has(cacheKey)) return adapterCache.get(cacheKey);

    const info = ADAPTER_MAP[exchangeKey];
    if (!info) {
      adapterCache.set(cacheKey, null);
      return null;
    }

    try {
      const mod = loadModule(info.module);
      const AdapterClass = mod[info.className];
      if (!AdapterClass) {
        adapterCache.set(cacheKey, null);
        return null;
      }
      const network = chain === 'mainnet' ? Network.MAINNET : Network.BASE;
      const helper = dexHelpers[chain];
      const adapter = new AdapterClass(network, info.dexKey, helper);
      adapterCache.set(cacheKey, adapter);
      return adapter;
    } catch (err) {
      console.error(`  WARN: Failed to create adapter ${exchangeKey} on ${chain}: ${err.message}`);
      adapterCache.set(cacheKey, null);
      return null;
    }
  }

  // Option B: init slow adapters once at latest block, cache pool registry
  // Then per-record quoting only calls getPricesVolume at the historical block
  async function initSlowAdapters(chains = ['mainnet']) {
    const startTime = Date.now();
    console.error(`Initializing slow adapters...`);

    for (const chain of chains) {
      // Resolve actual block number — some adapters (UniswapV4) reject 'latest' string in subgraph queries
      const helper = dexHelpers[chain];
      let blockNumber;
      try {
        blockNumber = await helper.provider.getBlockNumber();
        console.error(`  ${chain} current block: ${blockNumber}`);
      } catch {
        blockNumber = 'latest';
      }

      const slowList = SLOW_EXCHANGES[chain] || [];
      for (const exchange of slowList) {
        const initKey = `${chain}:${exchange}`;
        if (initDone.has(initKey)) continue;

        const adapter = getOrCreateAdapter(chain, exchange);
        if (!adapter || typeof adapter.initializePricing !== 'function') continue;

        try {
          console.error(`  Initializing ${exchange} on ${chain}...`);
          const t0 = Date.now();
          await Promise.race([
            adapter.initializePricing(blockNumber),
            new Promise((_, rej) => setTimeout(() => rej(new Error('init timeout')), 30000))
          ]);
          initDone.add(initKey);
          console.error(`  ${exchange} on ${chain}: initialized in ${Date.now() - t0}ms`);
        } catch (err) {
          console.error(`  WARN: initializePricing failed for ${exchange} on ${chain}: ${err.message}`);
        }
      }
    }
    console.error(`Slow adapter init complete in ${Date.now() - startTime}ms`);
  }

  async function quotePool({ chain, exchange, srcToken, destToken, amounts, blockNumber, poolAddresses }) {
    if (SKIP_EXCHANGES.has(exchange)) return null;

    const adapter = getOrCreateAdapter(chain, exchange);
    if (!adapter) return null;

    const src = { address: srcToken.address, decimals: srcToken.decimals };
    const dst = { address: destToken.address, decimals: destToken.decimals };

    try {
      let poolIds = await adapter.getPoolIdentifiers(src, dst, SwapSide.SELL, blockNumber);

      // For slow adapters not yet initialized, try init at latest (one-time)
      if ((!poolIds || poolIds.length === 0) && typeof adapter.initializePricing === 'function') {
        const initKey = `${chain}:${exchange}`;
        if (!initDone.has(initKey)) {
          initDone.add(initKey);
          try {
            // Resolve actual block number — UV4 subgraph rejects 'latest' string
            let initBlock = blockNumber;
            if (typeof initBlock === 'string') {
              try { initBlock = await dexHelpers[chain].provider.getBlockNumber(); } catch {}
            }
            await adapter.initializePricing(initBlock);
            poolIds = await adapter.getPoolIdentifiers(src, dst, SwapSide.SELL, blockNumber);
          } catch (initErr) {
            console.error(`  WARN: initializePricing failed for ${exchange} on ${chain}: ${initErr.message}`);
          }
        }
      }

      if (poolAddresses && poolAddresses.length > 0 && poolIds && poolIds.length > 0) {
        const targetAddrs = new Set(poolAddresses.map(a => a.toLowerCase()));
        const filtered = poolIds.filter(id => {
          const idLow = id.toLowerCase();
          return [...targetAddrs].some(addr => idLow.includes(addr.toLowerCase()));
        });
        if (filtered.length > 0) poolIds = filtered;
      }

      // getPricesVolume at the historical block — pool state is fetched per-call
      const result = await adapter.getPricesVolume(src, dst, amounts, SwapSide.SELL, blockNumber, poolIds || undefined);
      if (!result || result.length === 0) return null;

      return result.map(pp => {
        let gasCost;
        if (Array.isArray(pp.gasCost)) {
          gasCost = pp.gasCost[pp.gasCost.length - 1] || 200000;
        } else {
          gasCost = typeof pp.gasCost === 'number' ? pp.gasCost : 200000;
        }
        return {
          poolAddress: pp.poolAddresses?.[0] || poolAddresses?.[0] || 'unknown',
          poolIdentifier: pp.poolIdentifier || '',
          prices: pp.prices.map(p => BigInt(p)),
          gasCost,
          exchange
        };
      });
    } catch (err) {
      console.error(`  WARN: quotePool failed for ${exchange} on ${chain}: ${err.message}`);
      return null;
    }
  }

  const PER_ADAPTER_TIMEOUT = 15000;

  async function discoverAllPools({ chain, srcToken, destToken, amounts, blockNumber, fastOnly = false }) {
    const exchanges = fastOnly
      ? (FAST_EXCHANGES[chain] || FAST_EXCHANGES.mainnet)
      : (ALL_EXCHANGES[chain] || ALL_EXCHANGES.mainnet);
    const startTime = Date.now();
    let rpcCalls = 0;

    const results = await Promise.allSettled(exchanges.map(async (exchange) => {
      rpcCalls++;
      try {
        const quotes = await Promise.race([
          quotePool({ chain, exchange, srcToken, destToken, amounts, blockNumber, poolAddresses: [] }),
          new Promise((_, rej) => setTimeout(() => rej(new Error(`${exchange} timeout`)), PER_ADAPTER_TIMEOUT))
        ]);
        if (quotes) rpcCalls += quotes.length;
        return { exchange, quotes };
      } catch (err) {
        return { exchange, quotes: null };
      }
    }));

    const pools = [];
    const seen = new Set();
    for (const result of results) {
      if (result.status !== 'fulfilled' || !result.value.quotes) continue;
      for (const pq of result.value.quotes) {
        if (!pq.prices || pq.prices.every(p => p === 0n)) continue;
        const addr = (pq.poolAddress || 'unknown').toLowerCase();
        if (seen.has(addr)) continue;
        seen.add(addr);
        pools.push(pq);
      }
    }

    const elapsed = Date.now() - startTime;
    return { pools, rpcCalls, elapsedMs: elapsed };
  }

  function close() {
    try {
      for (const helper of Object.values(dexHelpers)) {
        helper.provider?.destroy?.();
      }
    } catch {}
  }

  return { quotePool, discoverAllPools, initSlowAdapters, close };
}
