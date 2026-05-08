import { readFileSync } from 'fs';
import { getTokenBySymbol, getTokenByAddress } from './tokenConfig.js';

const KYBER_PROTOCOL_TO_ADAPTER = {
  'UniswapV3':       'UniswapV3',
  'UniswapV4':       'UniswapV4',
  'MakerPSM':        'LitePsm',
  'SkyPSM':          'LitePsm',
  'SkySavings':      'SkyConverter',
  'LidoWstETH':      'wstETH',
  'LidoStETH':       'wstETH',
  'EtherFiWeETH':    'EtherFi',
  'CurveStableSwap': 'CurveV1StableNg',
  'CurveTricrypto':  'CurveV1StableNg',
  'BalancerV2':      'BalancerV2',
  'BalancerV3':      'BalancerV3',
  'Aerodrome':       'Aerodrome',
  'AerodromeCL':     'AerodromeSlipstream',
  'PancakeswapV3':   'PancakeswapV3',
  'FluidDex':        'FluidDex',
  'SolidlyV3':       'SolidlyV3',
  'MaverickV2':      'MaverickV2',
};

export function loadKyberswapDataset(filePath) {
  const lines = readFileSync(filePath, 'utf-8').split('\n').filter(Boolean);
  return lines.map(line => {
    const raw = JSON.parse(line);
    const swap = raw.swap;
    const chain = raw.chain || 'mainnet';

    const srcToken = getTokenBySymbol(chain, swap.srcSymbol) ||
                     getTokenByAddress(chain, swap.srcToken) ||
                     { address: swap.srcToken, decimals: 18, symbol: swap.srcSymbol };
    const dstToken = getTokenBySymbol(chain, swap.dstSymbol) ||
                     getTokenByAddress(chain, swap.dstToken) ||
                     { address: swap.dstToken, decimals: 18, symbol: swap.dstSymbol };

    const hops = raw.hops || [];

    // Detect splits vs multi-hop
    // Splits: multiple hops with same (tokenIn → tokenOut) as the top-level swap
    // Multi-hop: chained hops where tokenOut[i] = tokenIn[i+1]
    const directPools = [];
    const multiHopLegs = [];
    const isSplit = hops.length > 1 && hops.filter(h =>
      h.tokenIn?.toLowerCase() === swap.srcToken?.toLowerCase() &&
      h.tokenOut?.toLowerCase() === swap.dstToken?.toLowerCase()
    ).length > 1;

    for (const hop of hops) {
      const exchange = KYBER_PROTOCOL_TO_ADAPTER[hop.protocol] || null;
      const poolInfo = {
        exchange: exchange || hop.protocol || 'Unknown',
        poolAddress: hop.pool,
        srcToken: hop.tokenIn,
        destToken: hop.tokenOut,
        amountIn: hop.amountIn,
        amountOut: hop.amountOut,
        fee: hop.fee,
      };

      if (isSplit || hops.length === 1) {
        directPools.push(poolInfo);
      } else {
        multiHopLegs.push(poolInfo);
      }
    }

    return {
      chain,
      pair: `${swap.srcSymbol}/${swap.dstSymbol}`,
      token0: srcToken,
      token1: dstToken,
      srcToken,
      destToken: dstToken,
      swapDirection: 'TOKEN0_TO_TOKEN1',
      amount: BigInt(swap.spentAmount),
      displayAmount: swap.spentDisplay,
      blockNumber: raw.blockNumber,
      txHash: raw.txHash,
      bestGrossOutput: BigInt(swap.returnAmount),
      quotes: [{
        adapter: 'KyberSwap',
        grossOutput: BigInt(swap.returnAmount),
        routeData: { blockNumber: raw.blockNumber, hops: raw.hops },
      }],
      // Pre-extracted pools for pool discovery
      _kyberPools: { directPools, multiHopLegs },
    };
  }).filter(Boolean);
}
