import { TOKENS, INTERMEDIARIES } from '../../shared/tokenConfig.js';

export function buildTokenNetwork({ srcToken, destToken, chain, pools }) {
  const tokenIndex = new Map();
  const srcAddr = srcToken.address.toLowerCase();
  const destAddr = destToken.address.toLowerCase();

  tokenIndex.set(srcAddr, 0);
  tokenIndex.set(destAddr, 1);

  const chainTokens = TOKENS[chain] || {};
  const intermediarySymbols = INTERMEDIARIES[chain] || [];
  for (const symbol of intermediarySymbols) {
    const tok = chainTokens[symbol];
    if (!tok) continue;
    const addr = tok.address.toLowerCase();
    if (tokenIndex.has(addr)) continue;
    const hasPool = pools.some(p =>
      p.srcToken.toLowerCase() === addr || p.destToken.toLowerCase() === addr
    );
    if (hasPool) {
      tokenIndex.set(addr, tokenIndex.size);
    }
  }

  for (const pool of pools) {
    const s = pool.srcToken.toLowerCase();
    const d = pool.destToken.toLowerCase();
    if (!tokenIndex.has(s)) tokenIndex.set(s, tokenIndex.size);
    if (!tokenIndex.has(d)) tokenIndex.set(d, tokenIndex.size);
  }

  const n = tokenIndex.size;

  const poolEntries = pools.map(pool => {
    const srcAddr = pool.srcToken.toLowerCase();
    const destAddr = pool.destToken.toLowerCase();
    const Ai = [tokenIndex.get(srcAddr), tokenIndex.get(destAddr)];

    const marginalRates = computeMarginalRates(pool.samples, pool.srcDecimals, pool.destDecimals);
    let reverseMarginalRates = null;
    if (pool.reverseSamples && pool.reverseSamples.length > 1) {
      reverseMarginalRates = computeMarginalRates(pool.reverseSamples, pool.destDecimals, pool.srcDecimals);
    }

    return {
      ...pool,
      Ai,
      marginalRates,
      reverseMarginalRates
    };
  });

  return { tokenIndex, n, pools: poolEntries };
}

function computeMarginalRates(samples, srcDecimals, destDecimals) {
  if (!samples || samples.length < 2) return new Float64Array(0);
  const srcScale = 10 ** srcDecimals;
  const destScale = 10 ** destDecimals;
  const numIntervals = samples.length - 1;
  const rates = new Float64Array(numIntervals);

  for (let i = 0; i < numIntervals; i++) {
    const dInput = Number(samples[i + 1].input - samples[i].input) / srcScale;
    const dOutput = Number(samples[i + 1].output - samples[i].output) / destScale;
    if (dInput <= 0) rates[i] = 0;
    else rates[i] = dOutput / dInput;
  }

  for (let i = 1; i < numIntervals; i++) {
    if (rates[i] > rates[i - 1]) {
      rates[i] = rates[i - 1];
    }
  }

  return rates;
}
