export function generateCandidatePaths(srcToken, destToken, intermediaries, maxHops = 2) {
  const srcAddr = srcToken.address.toLowerCase();
  const destAddr = destToken.address.toLowerCase();
  const paths = [];

  // Direct path: src → dest
  paths.push({
    hops: [{ src: srcToken, dest: destToken }],
    label: `${srcToken.symbol}→${destToken.symbol}`
  });

  if (maxHops < 1) return paths;

  // 1-intermediary paths: src → M → dest
  for (const m of intermediaries) {
    const mAddr = m.address.toLowerCase();
    if (mAddr === srcAddr || mAddr === destAddr) continue;
    paths.push({
      hops: [
        { src: srcToken, dest: m },
        { src: m, dest: destToken }
      ],
      label: `${srcToken.symbol}→${m.symbol}→${destToken.symbol}`
    });
  }

  if (maxHops < 2) return paths;

  // 2-intermediary paths: src → M1 → M2 → dest
  for (const m1 of intermediaries) {
    const m1Addr = m1.address.toLowerCase();
    if (m1Addr === srcAddr || m1Addr === destAddr) continue;
    for (const m2 of intermediaries) {
      const m2Addr = m2.address.toLowerCase();
      if (m2Addr === m1Addr || m2Addr === srcAddr || m2Addr === destAddr) continue;
      paths.push({
        hops: [
          { src: srcToken, dest: m1 },
          { src: m1, dest: m2 },
          { src: m2, dest: destToken }
        ],
        label: `${srcToken.symbol}→${m1.symbol}→${m2.symbol}→${destToken.symbol}`
      });
    }
  }

  return paths;
}
