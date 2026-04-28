import { readFileSync } from 'fs';
import { getTokenByAddress } from './tokenConfig.js';

export function loadDataset(filePath) {
  const lines = readFileSync(filePath, 'utf-8').trim().split('\n');
  return lines.map(line => {
    const raw = JSON.parse(line);
    if (raw.type !== 'quote') return null;

    const chain = raw.chain || 'mainnet';
    const token0 = getTokenByAddress(chain, raw.token0) || { address: raw.token0, decimals: 18, symbol: raw.pair.split('/')[0] };
    const token1 = getTokenByAddress(chain, raw.token1) || { address: raw.token1, decimals: 18, symbol: raw.pair.split('/')[1] };

    const isToken0ToToken1 = raw.swapDirection === 'TOKEN0_TO_TOKEN1';
    const srcToken = isToken0ToToken1 ? token0 : token1;
    const destToken = isToken0ToToken1 ? token1 : token0;

    let blockNumber = null;
    const quotes = raw.quotes.map(q => {
      const grossOutput = q.grossOutput ? BigInt(q.grossOutput) : 0n;
      if (!blockNumber && q.routeData?.blockNumber) {
        blockNumber = q.routeData.blockNumber;
      }
      return {
        adapter: q.adapter,
        grossOutput,
        estimatedGas: q.estimatedGas,
        routeData: q.routeData
      };
    });

    if (!blockNumber) return null;

    const bestGrossOutput = quotes.reduce((max, q) => q.grossOutput > max ? q.grossOutput : max, 0n);

    return {
      chain,
      pair: raw.pair,
      token0,
      token1,
      swapDirection: raw.swapDirection,
      srcToken,
      destToken,
      amount: BigInt(raw.amount),
      displayAmount: raw.displayAmount,
      blockNumber,
      quotes,
      bestGrossOutput
    };
  }).filter(Boolean);
}

export function extractParaSwapPools(routeData) {
  if (!routeData?.bestRoute) return [];
  const pools = [];
  for (const route of routeData.bestRoute) {
    const swaps = route.swaps || [];
    const totalHops = swaps.length;
    for (let hopIndex = 0; hopIndex < swaps.length; hopIndex++) {
      const swap = swaps[hopIndex];
      for (const se of (swap.swapExchanges || [])) {
        pools.push({
          exchange: se.exchange,
          poolAddress: se.poolAddresses?.[0] || 'unknown',
          srcToken: swap.srcToken || se.data?.srcToken,
          destToken: swap.destToken || se.data?.destToken,
          srcAmount: se.srcAmount ? BigInt(se.srcAmount) : 0n,
          destAmount: se.destAmount ? BigInt(se.destAmount) : 0n,
          percent: se.percent || 0,
          hopIndex,
          totalHops
        });
      }
    }
  }
  return pools;
}

const ODOS_EXCHANGE_MAP = {
  'Uniswap V3': 'uniswapv3',
  'Uniswap V4': 'uniswapv4',
  'Curve': 'CurveV1StableNg',
  'Curve V1 StableNG': 'CurveV1StableNg',
  'Balancer V3': 'BalancerV3',
  'Fluid DEX': 'FluidDex',
  'Maverick V2': 'MaverickV2',
  'PancakeSwap V3': 'PancakeswapV3',
  'Aerodrome Slipstream': 'AerodromeSlipstream',
  'Aerodrome': 'Aerodrome',
};

export function extractOdosPools(routeData) {
  if (!routeData?.pathViz?.links) return [];
  const pools = [];
  const links = routeData.pathViz.links;
  for (let i = 0; i < links.length; i++) {
    const link = links[i];
    const label = link.label || '';
    const exchange = ODOS_EXCHANGE_MAP[label];
    if (!exchange) continue;
    const srcNode = routeData.pathViz.nodes?.[link.source];
    const tgtNode = routeData.pathViz.nodes?.[link.target];
    pools.push({
      exchange,
      poolAddress: 'odos-discovered',
      srcToken: link.sourceToken?.address || null,
      destToken: link.targetToken?.address || null,
      srcAmount: 0n,
      destAmount: 0n,
      percent: link.value || 0,
      hopIndex: i < links.length - 1 && links.length > 1 ? i : 0,
      totalHops: links.length > 1 ? links.length : 1
    });
  }
  return pools;
}

export function extractKyberSwapPools(routeData) {
  if (!routeData?.route) return [];
  const pools = [];
  for (const path of routeData.route) {
    if (!Array.isArray(path)) continue;
    const totalHops = path.length;
    for (let hopIndex = 0; hopIndex < path.length; hopIndex++) {
      const hop = path[hopIndex];
      pools.push({
        exchange: hop.exchange,
        poolAddress: hop.pool || 'unknown',
        srcToken: hop.tokenIn,
        destToken: hop.tokenOut,
        srcAmount: hop.swapAmount ? BigInt(hop.swapAmount) : 0n,
        destAmount: hop.amountOut ? BigInt(hop.amountOut) : 0n,
        percent: 0,
        hopIndex,
        totalHops
      });
    }
  }
  return pools;
}
