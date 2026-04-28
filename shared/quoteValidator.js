export function validateResults(results) {
  const valid = results.filter(r => !r.error);
  const errors = results.filter(r => r.error);
  const ratios = valid.map(r => r.ratio).filter(r => r > 0);

  ratios.sort((a, b) => a - b);

  const withinThreshold = valid.filter(r => r.withinThreshold).length;
  const passRate = valid.length > 0 ? withinThreshold / valid.length : 0;
  const avgRatio = ratios.length > 0 ? ratios.reduce((s, r) => s + r, 0) / ratios.length : 0;
  const medianRatio = ratios.length > 0 ? ratios[Math.floor(ratios.length / 2)] : 0;
  const worstRatio = ratios.length > 0 ? ratios[0] : 0;
  const worstRecord = valid.reduce((worst, r) => (!worst || r.ratio < worst.ratio) ? r : worst, null);

  const byPair = new Map();
  for (const r of valid) {
    if (!byPair.has(r.pair)) byPair.set(r.pair, { count: 0, withinThreshold: 0, ratios: [] });
    const entry = byPair.get(r.pair);
    entry.count++;
    if (r.withinThreshold) entry.withinThreshold++;
    entry.ratios.push(r.ratio);
  }
  for (const [, entry] of byPair) {
    entry.avgRatio = entry.ratios.reduce((s, r) => s + r, 0) / entry.ratios.length;
  }

  return {
    total: results.length,
    errors: errors.length,
    withinThreshold,
    passRate,
    passed: passRate >= 0.80,
    avgRatio,
    medianRatio,
    worstRatio,
    worstRecord: worstRecord ? { pair: worstRecord.pair, displayAmount: worstRecord.displayAmount, ratio: worstRecord.ratio } : null,
    byPair
  };
}
