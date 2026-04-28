export function createSwapObjective(srcIdx, destIdx, delta) {
  const n = Math.max(srcIdx, destIdx) + 1;

  function f(nu) {
    if (nu[destIdx] < 1.0) return Infinity;
    return delta * nu[srcIdx];
  }

  function grad(nu, G) {
    if (!G) G = new Float64Array(n);
    G.fill(0);
    if (nu[destIdx] < 1.0) {
      G.fill(Infinity);
      return G;
    }
    G[srcIdx] = delta;
    return G;
  }

  const lowerBounds = new Float64Array(n).fill(1e-8);
  lowerBounds[destIdx] = 1.0 + 1e-8;

  const upperBounds = new Float64Array(n).fill(Infinity);

  return { f, grad, lowerBounds, upperBounds, n };
}
