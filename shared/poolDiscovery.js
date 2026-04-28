import { extractParaSwapPools, extractKyberSwapPools, extractOdosPools } from './datasetLoader.js';
import { INTERMEDIARIES, getTokenByAddress } from './tokenConfig.js';

const KYBER_EXCHANGE_MAP = {
  'aerodrome-cl':            'AerodromeSlipstream',
  'aerodrome-cl-2':          'AerodromeSlipstreamNewFactory',
  'aerodrome':               'Aerodrome',
  'pancake-v3':              'PancakeswapV3',
  'pancake-infinity-cl':     'PancakeswapV3',
  'fluid-dex-t1':            'FluidDex',
  'balancer-v3-stable':      'BalancerV3',
  'balancer-v3-weighted':    'BalancerV3',
  'balancer-v3-eclp':        'BalancerV3',
  'curve-stable-ng':         'CurveV1StableNg',
  'curve-stable-plain':      'CurveV1',
  'curve':                   'CurveV1',
  'curve-tricrypto-ng':      'CurveV1StableNg',
  'lite-psm':                'LitePsm',
  'dai-usds':                'SkyConverter',
  'lido':                    'wstETH',
  'quickswap-v4':            'QuickSwapV4',
  'uniswapv3':               'UniswapV3',
  'uniswap-v4':              'UniswapV4',
  'uniswap-v4-fairflow':     'UniswapV4',
  'ekubo-v3':                'EkuboV3',
  'solidly-v3':              'SolidlyV3',
  'maverick-v2':             'MaverickV2',
  'erc4626':                 'sUSDe',
  'ethena-susde':            'sUSDe',
  'maple-syrup':             null,
  'generic-arm':             null,
  'scale':                   null,
};

function normalizeKyberExchange(kyberName) {
  if (KYBER_EXCHANGE_MAP.hasOwnProperty(kyberName)) return KYBER_EXCHANGE_MAP[kyberName];
  const baseName = kyberName.replace(/^(axima-v2|native-v2|dexalot)\//, '');
  if (KYBER_EXCHANGE_MAP.hasOwnProperty(baseName)) return KYBER_EXCHANGE_MAP[baseName];
  return null;
}

export function discoverPools(record) {
  const allPools = [];
  const seen = new Set();
  const { chain } = record;

  for (const quote of record.quotes) {
    let extracted;
    if (quote.adapter === 'ParaSwap') {
      extracted = extractParaSwapPools(quote.routeData);
    } else if (quote.adapter === 'KyberSwap') {
      extracted = extractKyberSwapPools(quote.routeData);
      extracted = extracted.map(p => {
        const mapped = normalizeKyberExchange(p.exchange);
        if (!mapped) return null;
        return { ...p, exchange: mapped };
      }).filter(Boolean);
    } else if (quote.adapter === 'Odos') {
      extracted = extractOdosPools(quote.routeData);
    } else {
      continue;
    }

    for (const pool of extracted) {
      const key = `${pool.poolAddress.toLowerCase()}_${pool.hopIndex}`;
      if (seen.has(key)) continue;
      seen.add(key);

      if (pool.srcToken) {
        pool.srcTokenInfo = getTokenByAddress(chain, pool.srcToken) || { address: pool.srcToken, decimals: 18, symbol: '?' };
      }
      if (pool.destToken) {
        pool.destTokenInfo = getTokenByAddress(chain, pool.destToken) || { address: pool.destToken, decimals: 18, symbol: '?' };
      }
      allPools.push(pool);
    }
  }

  const directPools = [];
  const multiHopLegs = [];

  for (const pool of allPools) {
    if (pool.totalHops === 1) {
      directPools.push(pool);
    } else {
      multiHopLegs.push(pool);
    }
  }

  const multiHopPaths = groupMultiHopPaths(multiHopLegs, record);

  return { directPools, multiHopPaths };
}

function groupMultiHopPaths(legs, record) {
  const paths = [];
  const byRouteKey = new Map();

  for (const leg of legs) {
    const routeKey = `${leg.exchange}_${leg.poolAddress}_h${leg.hopIndex}_t${leg.totalHops}`;
    const groupKey = routeKey.replace(/_h\d+/, '').replace(/_pool.*/, '');

    if (!byRouteKey.has(leg.totalHops)) byRouteKey.set(leg.totalHops, []);
    byRouteKey.get(leg.totalHops).push(leg);
  }

  const hop0Legs = legs.filter(l => l.hopIndex === 0);
  const hop1Legs = legs.filter(l => l.hopIndex === 1);

  for (const leg0 of hop0Legs) {
    const destAddr = leg0.destToken?.toLowerCase();
    if (!destAddr) continue;

    const matchingLeg1 = hop1Legs.find(l =>
      l.srcToken?.toLowerCase() === destAddr
    );
    if (matchingLeg1) {
      paths.push({
        legs: [
          {
            exchange: leg0.exchange,
            poolAddress: leg0.poolAddress,
            srcToken: leg0.srcTokenInfo || { address: leg0.srcToken, decimals: 18 },
            destToken: leg0.destTokenInfo || { address: leg0.destToken, decimals: 18 },
          },
          {
            exchange: matchingLeg1.exchange,
            poolAddress: matchingLeg1.poolAddress,
            srcToken: matchingLeg1.srcTokenInfo || { address: matchingLeg1.srcToken, decimals: 18 },
            destToken: matchingLeg1.destTokenInfo || { address: matchingLeg1.destToken, decimals: 18 },
          }
        ],
        intermediateToken: leg0.destTokenInfo?.symbol || destAddr
      });
    }
  }

  return deduplicatePaths(paths);
}

function deduplicatePaths(paths) {
  const seen = new Set();
  return paths.filter(p => {
    const key = p.legs.map(l => l.poolAddress.toLowerCase()).join('→');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
