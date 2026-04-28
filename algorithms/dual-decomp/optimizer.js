export function bfgsMinimize({ objective, gradient, x0, lowerBounds, upperBounds, maxIterations = 500, maxFnEvals = 1000, factr = 1e1, pgtol = 1e-5 }) {
  const n = x0.length;
  const x = Float64Array.from(x0);
  const eps = 2.220446049250313e-16;

  project(x, lowerBounds, upperBounds);

  let H = identityMatrix(n);
  let f = objective(x);
  let g = gradient(x);
  let fnEvals = 1;

  if (!isFinite(f)) {
    return { x, f, iterations: 0, fnEvals, converged: false };
  }

  for (let iter = 0; iter < maxIterations; iter++) {
    const pg = projectedGradient(x, g, lowerBounds, upperBounds);
    const pgNorm = vecNorm(pg) / n;
    if (pgNorm < pgtol) {
      return { x, f, iterations: iter, fnEvals, converged: true };
    }

    const d = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let j = 0; j < n; j++) {
        s += H[i * n + j] * pg[j];
      }
      d[i] = s;
    }

    const gd = dot(g, d);
    if (gd >= 0) {
      for (let i = 0; i < n; i++) d[i] = pg[i];
    }

    const ls = armijoLineSearch(objective, x, f, g, d, lowerBounds, upperBounds);
    fnEvals += ls.fnEvals;
    if (fnEvals > maxFnEvals) {
      return { x, f, iterations: iter, fnEvals, converged: false };
    }
    if (ls.alpha <= 0) {
      return { x, f, iterations: iter, fnEvals, converged: false };
    }

    const xNew = new Float64Array(n);
    for (let i = 0; i < n; i++) xNew[i] = x[i] + ls.alpha * d[i];
    project(xNew, lowerBounds, upperBounds);

    const fNew = ls.fNew;
    const gNew = gradient(xNew);
    fnEvals++;

    if (Math.abs(fNew - f) < factr * eps * Math.max(1, Math.abs(f))) {
      for (let i = 0; i < n; i++) x[i] = xNew[i];
      f = fNew;
      return { x, f, iterations: iter + 1, fnEvals, converged: true };
    }

    const s = new Float64Array(n);
    const y = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      s[i] = xNew[i] - x[i];
      y[i] = gNew[i] - g[i];
    }

    const sy = dot(s, y);
    if (sy > 1e-14) {
      bfgsUpdate(H, s, y, sy, n);
    }

    for (let i = 0; i < n; i++) x[i] = xNew[i];
    f = fNew;
    g = gNew;
  }

  return { x, f, iterations: maxIterations, fnEvals, converged: false };
}

function project(x, lb, ub) {
  for (let i = 0; i < x.length; i++) {
    if (lb && x[i] < lb[i]) x[i] = lb[i];
    if (ub && isFinite(ub[i]) && x[i] > ub[i]) x[i] = ub[i];
  }
}

function projectedGradient(x, g, lb, ub) {
  const n = x.length;
  const pg = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let xi = x[i] - g[i];
    if (lb && xi < lb[i]) xi = lb[i];
    if (ub && isFinite(ub[i]) && xi > ub[i]) xi = ub[i];
    pg[i] = xi - x[i];
  }
  return pg;
}

function identityMatrix(n) {
  const H = new Float64Array(n * n);
  for (let i = 0; i < n; i++) H[i * n + i] = 1.0;
  return H;
}

function bfgsUpdate(H, s, y, sy, n) {
  const rho = 1.0 / sy;

  const Hy = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let j = 0; j < n; j++) sum += H[i * n + j] * y[j];
    Hy[i] = sum;
  }

  const yHy = dot(y, Hy);

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      H[i * n + j] += rho * ((1 + rho * yHy) * s[i] * s[j] - (Hy[i] * s[j] + s[i] * Hy[j]));
    }
  }
}

function armijoLineSearch(objective, x, f0, g, d, lb, ub) {
  const c1 = 1e-4;
  const gd = dot(g, d);
  let alpha = 1.0;
  const n = x.length;
  const xTrial = new Float64Array(n);
  let fnEvals = 0;

  for (let i = 0; i < 30; i++) {
    for (let j = 0; j < n; j++) xTrial[j] = x[j] + alpha * d[j];
    project(xTrial, lb, ub);

    const fTrial = objective(xTrial);
    fnEvals++;

    if (isFinite(fTrial) && fTrial <= f0 + c1 * alpha * gd) {
      return { alpha, fNew: fTrial, fnEvals };
    }
    alpha *= 0.5;
  }

  return { alpha: 0, fNew: f0, fnEvals };
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function vecNorm(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  return Math.sqrt(s);
}
