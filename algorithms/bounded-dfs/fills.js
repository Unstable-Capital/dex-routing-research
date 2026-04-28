const GAS_ESTIMATES = {
  UniswapV3: 100000, uniswapv3: 100000,
  UniswapV4: 100000, PancakeswapV3: 100000,
  AerodromeSlipstream: 100000, AerodromeSlipstreamNewFactory: 100000,
  SolidlyV3: 100000, MaverickV2: 100000, EkuboV3: 100000,
  CurveV1StableNg: 150000, CurveV1: 150000,
  BalancerV3: 120000, FluidDex: 120000,
  wstETH: 80000, LitePsm: 80000, SkyConverter: 80000,
  sUSDe: 80000, Spark: 80000,
  Aerodrome: 60000, QuickSwapV4: 100000,
  default: 100000
};

export { GAS_ESTIMATES };

const ADAPTER_DEFAULT_GAS = 200000;

export function resolveGasEstimate(adapterGasCost, exchange) {
  if (typeof adapterGasCost === 'number' && adapterGasCost > 0 && adapterGasCost !== ADAPTER_DEFAULT_GAS) {
    return adapterGasCost;
  }
  return GAS_ESTIMATES[exchange] || GAS_ESTIMATES.default;
}

export function generateSampleAmounts(maxAmount, numSamples = 13, expBase = 1.05) {
  if (maxAmount <= 0n) return [];

  const SCALE = 10n ** 18n;
  const weights = [];
  let weightAccum = SCALE;
  weights.push(SCALE);
  for (let i = 1; i < numSamples; i++) {
    weightAccum = weightAccum * BigInt(Math.round(expBase * 1e9)) / 1000000000n;
    weights.push(weightAccum);
  }
  const totalWeight = weights.reduce((s, w) => s + w, 0n);

  const amounts = [];
  let cumulative = 0n;
  for (let i = 0; i < numSamples; i++) {
    cumulative += maxAmount * weights[i] / totalWeight;
    amounts.push(cumulative);
  }
  amounts[numSamples - 1] = maxAmount;
  return amounts;
}

export function dexSamplesToFills({ sampleInputs, sampleOutputs, sourceId, exchange, poolAddress, gasEstimate, gasPrice, ethToOutputRate }) {
  const fills = [];
  for (let i = 0; i < sampleInputs.length; i++) {
    const output = sampleOutputs[i];
    if (output === 0n || output === undefined || output === null) continue;

    let marginalInput, marginalOutput;
    if (i === 0 || fills.length === 0) {
      marginalInput = sampleInputs[i];
      marginalOutput = output;
    } else {
      const prevIdx = fills[fills.length - 1].cumulativeIndex;
      marginalInput = sampleInputs[i] - sampleInputs[prevIdx];
      marginalOutput = output - sampleOutputs[prevIdx];
    }

    if (marginalInput <= 0n || marginalOutput <= 0n) continue;

    let adjustedOutput = marginalOutput;
    if (fills.length === 0) {
      const penalty = BigInt(gasEstimate) * gasPrice * ethToOutputRate / (10n ** 18n);
      adjustedOutput = marginalOutput - penalty;
    }

    fills.push({
      sourcePathId: sourceId,
      exchange,
      input: marginalInput,
      output: marginalOutput,
      adjustedOutput,
      parent: fills.length > 0 ? fills[fills.length - 1] : null,
      index: fills.length,
      cumulativeIndex: i,
      poolAddress,
      gasEstimate
    });
  }
  return fills;
}
