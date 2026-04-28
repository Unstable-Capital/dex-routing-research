export function interpolateOutputCurve(samples, inputAmount) {
  if (!samples || samples.length === 0) return 0n;
  if (inputAmount <= 0n) return 0n;
  if (inputAmount >= samples[samples.length - 1].input) return samples[samples.length - 1].output;

  if (samples[0].input > 0n && inputAmount < samples[0].input) {
    const fraction = Number(inputAmount) / Number(samples[0].input);
    return BigInt(Math.round(fraction * Number(samples[0].output)));
  }

  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].input <= inputAmount) lo = mid;
    else hi = mid;
  }

  const s0 = samples[lo];
  const s1 = samples[hi];

  if (s1.input === s0.input) return s0.output;

  const fraction = Number(inputAmount - s0.input) / Number(s1.input - s0.input);
  return s0.output + BigInt(Math.round(fraction * Number(s1.output - s0.output)));
}

export function computeMarginalOutput(samples, cumInput, additionalInput) {
  if (additionalInput <= 0n) return 0n;
  const totalInput = cumInput + additionalInput;
  const totalOutput = interpolateOutputCurve(samples, totalInput);
  const prevOutput = interpolateOutputCurve(samples, cumInput);
  const marginal = totalOutput - prevOutput;
  return marginal > 0n ? marginal : 0n;
}
