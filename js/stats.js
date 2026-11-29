/**
 * stats.js — agreement statistics for the validation study
 * (AI app vs APECS vs inclinometer). Pure functions, no DOM.
 */

export function mean(a) {
  return a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN;
}

/** Sample standard deviation (n − 1). */
export function sd(a) {
  if (a.length < 2) return NaN;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1));
}

/** Pearson product-moment correlation r. */
export function pearson(x, y) {
  const n = Math.min(x.length, y.length);
  if (n < 3) return NaN;
  const mx = mean(x), my = mean(y);
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - mx, dy = y[i] - my;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : NaN;
}

/**
 * Bland–Altman analysis of method A vs method B (difference = A − B).
 * Returns bias (mean difference), SD of differences and 95 % limits of agreement
 * (bias ± 1.96·SD), plus per-pair means/differences for plotting.
 */
export function blandAltman(a, b) {
  const n = Math.min(a.length, b.length);
  const diffs = [], means = [];
  for (let i = 0; i < n; i++) { diffs.push(a[i] - b[i]); means.push((a[i] + b[i]) / 2); }
  const bias = mean(diffs), sdd = sd(diffs);
  return { n, bias, sdDiff: sdd, loaLow: bias - 1.96 * sdd, loaHigh: bias + 1.96 * sdd, diffs, means };
}

/**
 * ICC(2,1): two-way random effects, absolute agreement, single measurement
 * (Shrout & Fleiss 1979; McGraw & Wong 1996 "ICC(A,1)").
 *   ICC = (MSR − MSE) / (MSR + (k−1)·MSE + k·(MSC − MSE)/n)
 * @param {number[][]} rows  n subjects × k raters/methods
 */
export function icc21(rows) {
  const n = rows.length;
  if (n < 2) return NaN;
  const k = rows[0].length;
  const grand = mean(rows.flat());
  const rowMeans = rows.map(r => mean(r));
  const colMeans = Array.from({ length: k }, (_, j) => mean(rows.map(r => r[j])));
  let ssr = 0, ssc = 0, sst = 0;
  rowMeans.forEach(m => { ssr += k * (m - grand) ** 2; });
  colMeans.forEach(m => { ssc += n * (m - grand) ** 2; });
  rows.forEach(r => r.forEach(v => { sst += (v - grand) ** 2; }));
  const sse = sst - ssr - ssc;
  const msr = ssr / (n - 1);
  const msc = ssc / (k - 1);
  const mse = sse / ((n - 1) * (k - 1));
  const denom = msr + (k - 1) * mse + (k * (msc - mse)) / n;
  return denom === 0 ? NaN : (msr - mse) / denom;
}

/** Full pairwise comparison used by the Validation screen. */
export function compareMethods(a, b) {
  const ba = blandAltman(a, b);
  return {
    n: ba.n,
    meanA: mean(a), sdA: sd(a),
    meanB: mean(b), sdB: sd(b),
    bias: ba.bias, sdDiff: ba.sdDiff, loaLow: ba.loaLow, loaHigh: ba.loaHigh,
    r: pearson(a, b),
    icc: icc21(a.map((v, i) => [v, b[i]])),
    ba,
  };
}

/* ======================================================================= */
/* Distributions (for confidence intervals and p-values) — no dependencies */
/* ======================================================================= */

/** ln Γ(x), Lanczos approximation (g = 7, n = 9). */
export function lnGamma(x) {
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lnGamma(1 - x);
  x -= 1;
  let a = c[0];
  const t = x + 7.5;
  for (let i = 1; i < 9; i++) a += c[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Continued fraction for the incomplete beta function (Numerical Recipes). */
function betacf(x, a, b) {
  const MAXIT = 300, EPS = 3e-14, FPMIN = 1e-300;
  const qab = a + b, qap = a + 1, qam = a - 1;
  let c = 1, d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAXIT; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d; h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

/** Regularised incomplete beta I_x(a, b). */
export function ibeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(x, a, b)) / a : 1 - (bt * betacf(1 - x, b, a)) / b;
}

/** F-distribution CDF and quantile (df may be non-integer, e.g. Satterthwaite df). */
export function fCdf(x, d1, d2) { return x <= 0 ? 0 : ibeta((d1 * x) / (d1 * x + d2), d1 / 2, d2 / 2); }
export function fInv(p, d1, d2) {
  let lo = 0, hi = 1;
  while (fCdf(hi, d1, d2) < p && hi < 1e12) hi *= 2;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (fCdf(mid, d1, d2) < p) lo = mid; else hi = mid;
    if (hi - lo < 1e-12 * Math.max(1, hi)) break;
  }
  return (lo + hi) / 2;
}

/** Two-sided p-value of Student's t. */
export function tTwoSidedP(t, df) { return ibeta(df / (df + t * t), df / 2, 0.5); }

/* ======================================================================= */
/* Validity / reliability statistics with confidence intervals              */
/* ======================================================================= */

/**
 * ICC(2,1) — two-way random, absolute agreement, single measures — with its
 * 95 % CI (McGraw & Wong 1996; same as R irr::icc and Python pingouin "ICC(A,1)").
 * @param {number[][]} rows  n subjects × k methods/trials
 */
export function icc21CI(rows, alpha = 0.05) {
  const n = rows.length;
  if (n < 3) return { icc: NaN, lo: NaN, hi: NaN, n };
  const k = rows[0].length;
  const grand = mean(rows.flat());
  const rowMeans = rows.map(r => mean(r));
  const colMeans = Array.from({ length: k }, (_, j) => mean(rows.map(r => r[j])));
  let ssr = 0, ssc = 0, sst = 0;
  rowMeans.forEach(m => { ssr += k * (m - grand) ** 2; });
  colMeans.forEach(m => { ssc += n * (m - grand) ** 2; });
  rows.forEach(r => r.forEach(v => { sst += (v - grand) ** 2; }));
  const sse = sst - ssr - ssc;
  const msr = ssr / (n - 1), msc = ssc / (k - 1), mse = sse / ((n - 1) * (k - 1));
  const icc = (msr - mse) / (msr + (k - 1) * mse + (k * (msc - mse)) / n);
  let lo = NaN, hi = NaN;
  if (Number.isFinite(icc) && icc < 1 && mse > 0) {
    const a = (k * icc) / (n * (1 - icc));
    const b = 1 + (k * icc * (n - 1)) / (n * (1 - icc));
    const v = (a * msc + b * mse) ** 2 / ((a * msc) ** 2 / (k - 1) + (b * mse) ** 2 / ((n - 1) * (k - 1)));
    const FL = fInv(1 - alpha / 2, n - 1, v), FU = fInv(1 - alpha / 2, v, n - 1);
    lo = (n * (msr - FL * mse)) / (FL * (k * msc + (k * n - k - n) * mse) + n * msr);
    hi = (n * (FU * msr - mse)) / (k * msc + (k * n - k - n) * mse + n * FU * msr);
  } else if (icc === 1 || mse === 0) { lo = 1; hi = 1; }
  return { icc, lo, hi, n, k, msr, msc, mse };
}

/** Pearson r with Fisher-z 95 % CI and two-sided p-value. */
export function pearsonCI(x, y) {
  const n = Math.min(x.length, y.length);
  const r = pearson(x, y);
  if (!(n >= 4) || !Number.isFinite(r)) return { r, lo: NaN, hi: NaN, p: NaN, n };
  const rr = Math.max(-0.9999999, Math.min(0.9999999, r));
  const z = Math.atanh(rr), se = 1 / Math.sqrt(n - 3);
  const t = rr * Math.sqrt((n - 2) / (1 - rr * rr));
  return { r, lo: Math.tanh(z - 1.96 * se), hi: Math.tanh(z + 1.96 * se), p: tTwoSidedP(t, n - 2), n };
}

/** SEM = SD_pooled · √(1 − ICC);  MDC95 = 1.96 · √2 · SEM. */
export function semMdc(a, b, icc) {
  const sdPooled = sd([...a, ...b]);
  const sem = sdPooled * Math.sqrt(Math.max(0, 1 - icc));
  return { sdPooled, sem, mdc95: 1.96 * Math.SQRT2 * sem };
}

/** Koo & Li (2016) ICC interpretation. */
export function iccLabel(icc) {
  if (!Number.isFinite(icc)) return '—';
  return icc < 0.5 ? 'poor' : icc < 0.75 ? 'moderate' : icc < 0.9 ? 'good' : 'excellent';
}

/** Full agreement analysis of method A vs method B (paired). */
export function agreement(a, b) {
  const n = Math.min(a.length, b.length);
  const ba = blandAltman(a, b);
  const ic = icc21CI(a.map((v, i) => [v, b[i]]));
  const pc = pearsonCI(a, b);
  const sm = Number.isFinite(ic.icc) ? semMdc(a, b, ic.icc) : { sem: NaN, mdc95: NaN, sdPooled: NaN };
  return {
    n, meanA: mean(a), sdA: sd(a), meanB: mean(b), sdB: sd(b),
    bias: ba.bias, sdDiff: ba.sdDiff, loaLow: ba.loaLow, loaHigh: ba.loaHigh,
    meanAbsDiff: n ? mean(a.map((v, i) => Math.abs(v - b[i]))) : NaN,
    icc: ic.icc, iccLo: ic.lo, iccHi: ic.hi, iccLabel: iccLabel(ic.icc),
    r: pc.r, rLo: pc.lo, rHi: pc.hi, rP: pc.p,
    sem: sm.sem, mdc95: sm.mdc95,
    ba,
  };
}
