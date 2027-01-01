import { dparse, monthOfDayNum } from './dates.js';

const XIRR_GRID_BASES = (() => {
  const bases = [];
  const logLo = Math.log(1e-4), logHi = Math.log(11.0);
  for (let i = 0; i < 200; i++) bases.push(Math.exp(logLo + (logHi - logLo) * i / 199));
  for (let i = 0; i < 80; i++) bases.push(Math.exp(logLo + (0 - logLo) * i / 79));
  bases.push(1.0);
  bases.sort((a, b) => a - b);
  return bases;
})();

export function xirr(cashflows) {
  if (!cashflows || !cashflows.length) return null;
  let hasPos = false, hasNeg = false;
  const n = cashflows.length;
  for (let i = 0; i < n; i++) {
    const v = cashflows[i][1];
    if (v > 0) hasPos = true; else if (v < 0) hasNeg = true;
  }
  if (!hasPos || !hasNeg) return null;
  let t0 = Infinity, allSame = true;
  const rawDays = new Array(n);
  for (let i = 0; i < n; i++) {
    const d = dparse(cashflows[i][0]);
    rawDays[i] = d;
    if (d < t0) t0 = d;
  }
  for (let i = 1; i < n; i++) if (rawDays[i] !== t0) { allSame = false; break; }
  if (allSame) {
    let total = 0, scale = 0;
    for (const c of cashflows) { total += c[1]; scale += Math.abs(c[1]); }
    return Math.abs(total) <= 1e-12 * Math.max(scale, 1) ? 0.0 : null;
  }
  const ts = new Float64Array(n), vs = new Float64Array(n);
  for (let i = 0; i < n; i++) { ts[i] = (rawDays[i] - t0) / 365.0; vs[i] = cashflows[i][1]; }

  function npv(rate) {
    const base = 1.0 + rate;
    if (base <= 0) return null;
    const lb = Math.log(base);
    let total = 0;
    for (let i = 0; i < n; i++) total += vs[i] * Math.exp(-ts[i] * lb);
    return isFinite(total) ? total : null;
  }

  // 快速 Newton 法（常规现金流 5~10 次迭代收敛），失败再走下方多网格根区间兜底
  let rN = 0.1;
  for (let it = 0; it < 60; it++) {
    const base = 1.0 + rN;
    if (base <= 1e-9) break;
    const lb = Math.log(base);
    let f = 0, df = 0;
    for (let i = 0; i < n; i++) {
      const e = Math.exp(-ts[i] * lb);
      f += vs[i] * e;
      df -= (ts[i] * vs[i] * e) / base;
    }
    if (Math.abs(f) <= 1e-7) return rN;
    if (!isFinite(f) || !isFinite(df) || Math.abs(df) < 1e-12) break;
    const nr = rN - f / df;
    if (nr <= -0.9999 || nr > 100) break;
    if (Math.abs(nr - rN) < 1e-11) return nr;
    rN = nr;
  }

  const bases = XIRR_GRID_BASES;
  let prevR = null, prevVal = null;
  const brackets = [];
  for (const b of bases) {
    const r = b - 1.0, val = npv(r);
    if (val === null) continue;
    if (val === 0.0) return r;
    if (prevVal !== null && prevR !== null && ((prevVal < 0 && val > 0) || (val < 0 && prevVal > 0))) {
      brackets.push([prevR, r, prevVal, val]);
    }
    prevR = r; prevVal = val;
  }
  for (const [lo0, hi0, flo0] of brackets) {
    let lo = lo0, hi = hi0, flo = flo0;
    for (let it = 0; it < 100; it++) {
      const mid = 0.5 * (lo + hi), fmid = npv(mid);
      if (fmid === null) break;
      if (fmid === 0.0 || (hi - lo) <= 1e-12 * Math.max(1.0, Math.abs(mid))) return mid;
      if ((fmid < 0) === (flo < 0)) { lo = mid; flo = fmid; } else { hi = mid; }
    }
  }
  return null;
}

export function modifiedDietz(startValue, endValue, flows, periodDays, annualize) {
  if (periodDays <= 0) return null;
  let wSum = 0, fSum = 0;
  for (let i = 0; i < flows.length; i++) {
    const dc = Math.min(Math.max(flows[i][0], 0), periodDays);
    wSum += ((periodDays - dc) / periodDays) * flows[i][1];
    fSum += flows[i][1];
  }
  const denom = startValue + wSum;
  if (denom <= 0) return null;
  const r = (endValue - startValue - fSum) / denom;
  if (annualize) return r > -1 ? Math.pow(1 + r, 365.0 / periodDays) - 1 : -1.0;
  return r;
}

export function wanshouTo7dPct(arr) {
  if (!arr || arr.length !== 7) throw new Error('七日年化需要恰好 7 天万份收益');
  let prod = 1;
  for (let i = 0; i < 7; i++) {
    const b = 1 + arr[i] / 10000.0;
    if (b <= 0) throw new Error('万份收益导致非正基数');
    prod *= b;
  }
  return (Math.pow(prod, 365.0 / 7) - 1) * 100;
}

export function simpleAnnualizedPct(s, e, days, basis) {
  basis = basis || 365;
  if (s <= 0 || days <= 0 || basis <= 0) return null;
  return (e - s) / s / days * basis * 100;
}

export function compoundAnnualizedPct(s, e, days, basis) {
  basis = basis || 365;
  if (s <= 0 || e <= 0 || days <= 0 || basis <= 0 || e / s <= 0) return null;
  return (Math.pow(e / s, basis / days) - 1) * 100;
}

export function accruedInterest(principal, annualRatePct, days, basis, compound) {
  basis = basis || 360;
  if (days < 0 || principal < 0 || basis <= 0) throw new Error('利息参数不合法');
  const r = annualRatePct / 100;
  return compound ? principal * (Math.pow(1 + r / basis, days) - 1) : principal * r * days / basis;
}

export function maxDrawdownPct(points) {
  const valid = points.filter((p) => p[1] !== null && p[1] !== undefined && isFinite(p[1]) && p[1] > 0);
  const dayOf = (x) => (typeof x === 'number' ? x : dparse(x));
  valid.sort((a, b) => dayOf(a[0]) - dayOf(b[0]));
  if (!valid.length) return 0.0;
  let peak = valid[0][1], mdd = 0;
  for (let i = 0; i < valid.length; i++) {
    const v = valid[i][1];
    if (v > peak) peak = v;
    else mdd = Math.min(mdd, (v - peak) / peak);
  }
  return mdd === 0 ? 0.0 : mdd * 100;
}

export function monthZeroNeg(series, month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('month 格式须为 YYYY-MM');
  let z = 0, neg = 0;
  for (const p of series) {
    const dn = typeof p[0] === 'number' ? p[0] : dparse(p[0]);
    if (monthOfDayNum(dn) === month) {
      if (Math.abs(p[1]) < 1e-12) z++;
      else if (p[1] < -1e-12) neg++;
    }
  }
  return [z, neg];
}
