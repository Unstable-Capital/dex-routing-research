const FRACTIONS = [
  [0, 1], [1, 1000], [5, 1000], [1, 100], [5, 100],
  [1, 10], [2, 10], [3, 10], [5, 10], [7, 10],
  [85, 100], [95, 100], [1, 1]
];

export function buildSampleAmounts(totalAmount, _numSamples = 13) {
  return FRACTIONS.map(([num, den]) => {
    if (num === 0) return 0n;
    const result = (totalAmount * BigInt(num)) / BigInt(den);
    return result > 0n ? result : 1n;
  });
}

export class SampledPool {
  constructor({ address, exchange, sampleAmounts, sampleOutputs, gasEstimate }) {
    this.address = address;
    this.exchange = exchange;
    this.gasEstimate = typeof gasEstimate === 'number' ? gasEstimate : 200000;

    this.intervals = [];
    for (let i = 1; i < sampleAmounts.length; i++) {
      const da = Number(sampleAmounts[i] - sampleAmounts[i - 1]);
      const dout = Number(sampleOutputs[i] - sampleOutputs[i - 1]);
      if (da <= 0) continue;
      this.intervals.push({
        inputStart: sampleAmounts[i - 1],
        inputEnd: sampleAmounts[i],
        outputStart: sampleOutputs[i - 1],
        outputEnd: sampleOutputs[i],
        marginalPrice: dout / da
      });
    }

    let nonMonotoneCount = 0;
    for (let i = 1; i < this.intervals.length; i++) {
      if (this.intervals[i].marginalPrice > this.intervals[i - 1].marginalPrice) {
        nonMonotoneCount++;
        this.intervals[i].marginalPrice = this.intervals[i - 1].marginalPrice;
      }
    }
    if (nonMonotoneCount > 0) {
      this._nonMonotone = true;
    }
  }

  marginalPrice() {
    return this.intervals.length > 0 ? this.intervals[0].marginalPrice : 0;
  }

  priceResponse(targetPrice) {
    let deltaIn = 0n;
    let lambdaOut = 0n;

    for (const iv of this.intervals) {
      if (iv.marginalPrice <= targetPrice) break;
      deltaIn += (iv.inputEnd - iv.inputStart);
      lambdaOut += (iv.outputEnd - iv.outputStart);
    }

    return { deltaIn, lambdaOut };
  }

  getAmountOut(amountIn) {
    let remaining = amountIn;
    let output = 0n;

    for (const iv of this.intervals) {
      if (remaining <= 0n) break;
      const intervalSize = iv.inputEnd - iv.inputStart;

      if (remaining >= intervalSize) {
        output += (iv.outputEnd - iv.outputStart);
        remaining -= intervalSize;
      } else {
        const fraction = Number(remaining) / Number(intervalSize);
        output += BigInt(Math.round(Number(iv.outputEnd - iv.outputStart) * fraction));
        remaining = 0n;
      }
    }

    return output;
  }
}

export class VirtualPool extends SampledPool {
  constructor({ legs, sampleAmounts, sampleOutputs, gasEstimate }) {
    super({
      address: `virtual:${legs.map(l => l.poolAddress).join('→')}`,
      exchange: `virtual:${legs.map(l => l.exchange).join('→')}`,
      sampleAmounts,
      sampleOutputs,
      gasEstimate
    });
    this.legs = legs;
    this.isVirtual = true;
  }
}
