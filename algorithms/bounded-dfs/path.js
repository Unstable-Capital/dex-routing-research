export class Path {
  constructor(targetInput, gasPrice, ethToOutputRate) {
    this.fills = [];
    this.totalInput = 0n;
    this.totalOutput = 0n;
    this._fillAdjustedSum = 0n;
    this.adjustedOutput = 0n;
    this.sourceFlags = new Set();
    this.fillSet = new Set();
    this.targetInput = targetInput;
    this._gasPrice = gasPrice;
    this._ethToOutputRate = ethToOutputRate;
  }

  isComplete() {
    return this.totalInput >= this.targetInput;
  }

  adjustedCompleteRate() {
    if (this.targetInput === 0n) return 0;
    return Number(this.adjustedOutput) / Number(this.targetInput);
  }

  isBetterThan(other) {
    if (!other) return true;
    if (!this.isComplete() && !other.isComplete()) {
      return this.adjustedOutput > other.adjustedOutput;
    }
    if (this.isComplete() && !other.isComplete()) return true;
    if (!this.isComplete() && other.isComplete()) return false;
    return this.adjustedCompleteRate() > other.adjustedCompleteRate();
  }

  isValidNextFill(fill) {
    if (fill.parent !== null && !this.fillSet.has(fill.parent)) return false;
    if (this.totalInput >= this.targetInput) return false;
    return true;
  }

  addFill(fill) {
    const remaining = this.targetInput - this.totalInput;
    if (remaining <= 0n) return this;

    const isFirstFromSource = !this.sourceFlags.has(fill.sourcePathId);
    const effectiveOutput = isFirstFromSource ? fill.adjustedOutput : fill.output;

    if (fill.input <= remaining) {
      this.totalInput += fill.input;
      this.totalOutput += fill.output;
      this._fillAdjustedSum += effectiveOutput;
    } else {
      this.totalInput += remaining;
      this.totalOutput += fill.output * remaining / fill.input;
      this._fillAdjustedSum += effectiveOutput * remaining / fill.input;
    }

    this.fills.push(fill);
    this.fillSet.add(fill);
    this.sourceFlags.add(fill.sourcePathId);

    const overheadGas = BigInt(Math.max(0, this.sourceFlags.size - 1) * 30000);
    const overheadPenalty = overheadGas * this._gasPrice * this._ethToOutputRate / (10n ** 18n);
    this.adjustedOutput = this._fillAdjustedSum - overheadPenalty;

    return this;
  }

  clone() {
    const p = new Path(this.targetInput, this._gasPrice, this._ethToOutputRate);
    p.fills = [...this.fills];
    p.totalInput = this.totalInput;
    p.totalOutput = this.totalOutput;
    p._fillAdjustedSum = this._fillAdjustedSum;
    p.adjustedOutput = this.adjustedOutput;
    p.sourceFlags = new Set(this.sourceFlags);
    p.fillSet = new Set(this.fillSet);
    return p;
  }
}
