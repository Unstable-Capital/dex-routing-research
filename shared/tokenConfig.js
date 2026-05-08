export const TOKENS = {
  mainnet: {
    WETH:     { address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', decimals: 18, symbol: 'WETH' },
    wstETH:   { address: '0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0', decimals: 18, symbol: 'wstETH' },
    stETH:    { address: '0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84', decimals: 18, symbol: 'stETH' },
    rETH:     { address: '0xae78736Cd615f374D3085123A210448E74Fc6393', decimals: 18, symbol: 'rETH' },
    USDC:     { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6,  symbol: 'USDC' },
    USDT:     { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6,  symbol: 'USDT' },
    USDS:     { address: '0xdC035D45d973E3EC169d2276DDab16f1e407384F', decimals: 18, symbol: 'USDS' },
    DAI:      { address: '0x6B175474E89094C44Da98b954EedeAC495271d0F', decimals: 18, symbol: 'DAI' },
    PYUSD:    { address: '0x6c3ea9036406852006290770BEdFcAbA0e23A0e8', decimals: 6,  symbol: 'PYUSD' },
    RLUSD:    { address: '0x8292Bb45bf1Ee4d140127049757C2E0fF06317eD', decimals: 18, symbol: 'RLUSD' },
    USDe:     { address: '0x4c9EDD5852cd905f086C759E8383e09bff1E68B3', decimals: 18, symbol: 'USDe' },
    sUSDe:    { address: '0x9D39A5DE30e57443BfF2A8307A4256c8797A3497', decimals: 18, symbol: 'sUSDe' },
    USDtb:    { address: '0xC139190F447e929f090Edeb554D95AbB8b18aC1C', decimals: 18, symbol: 'USDtb' },
    WBTC:     { address: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', decimals: 8,  symbol: 'WBTC' },
    LBTC:     { address: '0x8236a87084f8B84306f72007F36F2618A5634494', decimals: 8,  symbol: 'LBTC' },
    SolvBTC:  { address: '0x7A56E1C57C7475CCf742a1832B028F0456652F97', decimals: 18, symbol: 'SolvBTC' },
    cbBTC:    { address: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', decimals: 8,  symbol: 'cbBTC' },
    syrupUSDC:{ address: '0x80ac24aA929eaF5013f6436cdA2a7ba190f5Cc0b', decimals: 6,  symbol: 'syrupUSDC' },
    savUSD:   { address: '0xb8D89678E75a973E74698c976716308abB8a46A4', decimals: 18, symbol: 'savUSD' },
  },
  base: {
    WETH:     { address: '0x4200000000000000000000000000000000000006', decimals: 18, symbol: 'WETH' },
    wstETH:   { address: '0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452', decimals: 18, symbol: 'wstETH' },
    cbBTC:    { address: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', decimals: 8,  symbol: 'cbBTC' },
    LBTC:     { address: '0xecAc9C5F704e954931349Da37F60E39f515c11c1', decimals: 8,  symbol: 'LBTC' },
    cbETH:    { address: '0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22', decimals: 18, symbol: 'cbETH' },
    weETH:    { address: '0x04C0599Ae5A44757c0af6F9eC3b93da8976c150A', decimals: 18, symbol: 'weETH' },
    syrupUSDC:{ address: '0x660975730059246a68521a3e2fbd4740173100f5', decimals: 6,  symbol: 'syrupUSDC' },
    USDC:     { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6,  symbol: 'USDC' },
  }
};

export const INTERMEDIARIES = {
  mainnet: ['WETH', 'stETH', 'USDC', 'USDT', 'USDS', 'DAI'],
  base: ['WETH', 'USDC']
};

export const CHAIN_TO_NETWORK = { mainnet: 1, base: 8453 };

const _addressIndex = {};
for (const [chain, tokens] of Object.entries(TOKENS)) {
  _addressIndex[chain] = {};
  for (const tok of Object.values(tokens)) {
    _addressIndex[chain][tok.address.toLowerCase()] = tok;
  }
}

export function getTokenByAddress(chain, address) {
  return _addressIndex[chain]?.[address.toLowerCase()] || null;
}

const _symbolIndex = {};
for (const [chain, tokens] of Object.entries(TOKENS)) {
  _symbolIndex[chain] = {};
  for (const [key, tok] of Object.entries(tokens)) {
    _symbolIndex[chain][tok.symbol] = tok;
    _symbolIndex[chain][key] = tok;
  }
}

export function getTokenBySymbol(chain, symbol) {
  return _symbolIndex[chain]?.[symbol] || null;
}
