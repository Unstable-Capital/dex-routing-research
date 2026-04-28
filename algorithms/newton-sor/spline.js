export function fitMonotoneCubicSpline(samples, srcDecimals = 18, destDecimals = 18) {
  const inputScale = 10 ** srcDecimals;
  const outputScale = 10 ** destDecimals;

  let points = [];
  for (const s of samples) {
    const x = Number(s.input) / inputScale;
    const y = Number(s.output) / outputScale;
    points.push({ x, y });
  }

  // Filter non-monotone tail and duplicate x values
  const filtered = [points[0]];
  for (let i = 1; i < points.length; i++) {
    if (points[i].x <= filtered[filtered.length - 1].x) continue;
    if (points[i].y < filtered[filtered.length - 1].y) break;
    filtered.push(points[i]);
  }
  points = filtered;

  if (points.length < 3) return null;

  const n = points.length;
  const xs = points.map(p => p.x);
  const ys = points.map(p => p.y);

  // Step 1: Compute secant slopes
  const delta = new Array(n - 1);
  for (let k = 0; k < n - 1; k++) {
    const dx = xs[k + 1] - xs[k];
    delta[k] = dx > 0 ? (ys[k + 1] - ys[k]) / dx : 0;
  }

  // Step 2: Initialize tangents
  const m = new Array(n);
  m[0] = delta[0];
  m[n - 1] = delta[n - 2];
  for (let k = 1; k < n - 1; k++) {
    if (delta[k - 1] * delta[k] <= 0) {
      m[k] = 0;
    } else {
      m[k] = (delta[k - 1] + delta[k]) / 2;
    }
  }

  // Step 3: Enforce monotonicity (Fritsch-Carlson)
  for (let k = 0; k < n - 1; k++) {
    if (delta[k] === 0) {
      m[k] = 0;
      m[k + 1] = 0;
      continue;
    }
    const alpha = m[k] / delta[k];
    const beta = m[k + 1] / delta[k];
    const r2 = alpha * alpha + beta * beta;
    if (r2 > 9) {
      const tau = 3.0 / Math.sqrt(r2);
      m[k] = tau * alpha * delta[k];
      m[k + 1] = tau * beta * delta[k];
    }
  }

  // Step 4: Compute polynomial coefficients
  const segments = [];
  for (let k = 0; k < n - 1; k++) {
    const h = xs[k + 1] - xs[k];
    if (h <= 0) continue;
    const dk = delta[k];
    const a = ys[k];
    const b = m[k];
    const c = (3 * dk - 2 * m[k] - m[k + 1]) / h;
    const d = (m[k] + m[k + 1] - 2 * dk) / (h * h);
    segments.push({ a, b, c, d, xStart: xs[k], xEnd: xs[k + 1] });
  }

  return { segments, inputScale, outputScale };
}

function findSegment(segments, x) {
  if (x <= segments[0].xStart) return 0;
  if (x >= segments[segments.length - 1].xEnd) return segments.length - 1;

  let lo = 0, hi = segments.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (x < segments[mid].xEnd) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export function evaluateSpline(spline, x) {
  const { segments } = spline;
  if (!segments || segments.length === 0) return 0;
  if (x <= segments[0].xStart) return 0;
  const idx = findSegment(segments, x);
  const seg = segments[idx];
  const t = Math.max(0, x - seg.xStart);
  return seg.a + seg.b * t + seg.c * t * t + seg.d * t * t * t;
}

export function evaluateSplineDerivative(spline, x) {
  const { segments } = spline;
  if (!segments || segments.length === 0) return 1e-18;
  const idx = findSegment(segments, x);
  const seg = segments[idx];
  const t = Math.max(0, x - seg.xStart);
  const deriv = seg.b + 2 * seg.c * t + 3 * seg.d * t * t;
  return Math.max(deriv, 1e-18);
}

export function evaluateSplineSecondDerivative(spline, x) {
  const { segments } = spline;
  if (!segments || segments.length === 0) return 0;
  const idx = findSegment(segments, x);
  const seg = segments[idx];
  const t = Math.max(0, x - seg.xStart);
  return 2 * seg.c + 6 * seg.d * t;
}
