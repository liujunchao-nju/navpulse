// Return / yield annualization helpers (pure functions).
// Contract: y7 is ONLY for official 7d annualized of income (uk==='income') or compound self-calc
// from wanshou; NAV-based annualized returns live in ex[3..6] (ret1m, ret3m, ret1y, ret7d).

import { toNum, isIsoDate, dayNum } from './codec.js';

function normIso(raw) {
  if (raw === null || raw === undefined) return '';
  const s = String(raw).trim();
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  const d = s.slice(0, 10);
  return isIsoDate(d) ? d : '';
}

function roundTo(v, digits = 2) {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  const r = Math.round(v * f) / f;
  return r === 0 ? 0 : r; // normalize -0
}

function saneAnnualized(v) {
  if (v === null || v === undefined || !Number.isFinite(v) || Math.abs(v) > 300) return null;
  return roundTo(v, 2);
}

function pickNav(p) {
  if (!p || typeof p !== 'object') return null;
  const v = toNum(p.unit_nav !== undefined ? p.unit_nav : (p.nav !== undefined ? p.nav : p.close));
  return v !== null && v > 0 ? v : null;
}

function pickWanshou(p) {
  if (!p || typeof p !== 'object') return null;
  const raw = p.wanshou !== undefined && p.wanshou !== null ? p.wanshou : (p.w !== undefined ? p.w : p.value);
  const v = toNum(raw);
  return v !== null && v > -10000 ? v : null; // keep 1 + w/10000 > 0
}

function pickY7(p) {
  if (!p || typeof p !== 'object') return null;
  if (p.yield7d_pct !== undefined && p.yield7d_pct !== null) return toNum(p.yield7d_pct);
  if (p.y7 !== undefined && p.y7 !== null) return toNum(p.y7);
  return toNum(p.yield7d);
}

function compoundAnnualizedFromW(inWin) {
  const n = inWin.length;
  if (n <= 0) return null;
  let prod = 1;
  for (const p of inWin) prod *= (1 + p.w / 10000);
  return (Math.pow(prod, 365 / n) - 1) * 100;
}

/**
 * Compute annualized returns and drawdown from a disclosure series.
 * @param {Array} points disclosure points ({date, unit_nav|nav} or {date, wanshou|w, yield7d_pct|y7})
 * @param {string} unitKind 'nav' | 'income' (defaults to 'nav')
 * @param {string} [asOfDate] 'YYYY-MM-DD'; future pre-disclosed points > asOfDate are ignored.
 *                            When omitted, the last date of points is used (no cutoff).
 */
export function computeSeriesReturns(points, unitKind = 'nav', asOfDate) {
  const out = { ret7d: null, ret1m: null, ret3m: null, ret1y: null, drawdown60d: null, calcY7Compound: null };
  const arr = Array.isArray(points) ? points : [];
  const byDate = new Map();
  let maxDate = '';
  for (const p of arr) {
    if (!p || typeof p !== 'object') continue;
    const d = normIso(p.date);
    if (!d) continue;
    if (d > maxDate) maxDate = d;
  }
  const cutoff = normIso(asOfDate) || maxDate;
  for (const p of arr) {
    if (!p || typeof p !== 'object') continue;
    const d = normIso(p.date);
    if (!d || (cutoff && d > cutoff)) continue;
    byDate.set(d, Object.assign({}, p, { date: d }));
  }
  const sorted = Array.from(byDate.values()).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (!sorted.length) return out;

  if (unitKind === 'income') {
    const lastInc = sorted[sorted.length - 1];
    const endDay = dayNum(lastInc.date);
    const wPts = [];
    for (const p of sorted) {
      const w = pickWanshou(p);
      if (w !== null) wPts.push({ date: p.date, day: dayNum(p.date), w });
    }
    const lastY7 = pickY7(lastInc);
    if (lastY7 === null && wPts.length >= 5) {
      const recent = wPts.slice(-7);
      out.calcY7Compound = roundTo(compoundAnnualizedFromW(recent), 4);
      if (out.calcY7Compound !== null && Math.abs(out.calcY7Compound) > 300) out.calcY7Compound = null;
    }
    const winRet = (windowDays) => {
      const inWin = wPts.filter((p) => p.day <= endDay && endDay - p.day < windowDays);
      if (inWin.length < 5) return null;
      return saneAnnualized(compoundAnnualizedFromW(inWin));
    };
    out.ret7d = winRet(7);
    out.ret1m = winRet(30);
    out.ret3m = winRet(90);
    // 1 年折算年化：endDay - d <= 366 窗口内有效万份收益点数 >= 180，复利年化且 |ann| <= 300
    const inYear = wPts.filter((p) => endDay - p.day >= 0 && endDay - p.day <= 366);
    out.ret1y = inYear.length >= 180 ? saneAnnualized(compoundAnnualizedFromW(inYear)) : null;
    return out;
  }

  // nav (and market) unit-price series
  const navPts = [];
  for (const p of sorted) {
    const nav = pickNav(p);
    if (nav !== null) navPts.push({ date: p.date, day: dayNum(p.date), nav });
  }
  if (!navPts.length) return out;
  const last = navPts[navPts.length - 1];
  const navRet = (minDays, maxDays, targetDays) => {
    let best = null;
    for (let i = 0; i < navPts.length - 1; i++) {
      const span = last.day - navPts[i].day;
      if (span < minDays || span > maxDays) continue;
      const diff = Math.abs(span - targetDays);
      if (!best || diff < best.diff || (diff === best.diff && span > best.span)) {
        best = { nav: navPts[i].nav, span, diff };
      }
    }
    if (!best || best.span <= 0) return null;
    const val = (Math.pow(last.nav / best.nav, 365 / best.span) - 1) * 100;
    return saneAnnualized(val);
  };
  out.ret7d = navRet(5, 14, 7);
  out.ret1m = navRet(20, 45, 30);
  out.ret3m = navRet(65, 120, 90);
  out.ret1y = navRet(240, 400, 365);

  const last60 = navPts.slice(-60);
  let peak = last60[0].nav;
  let minDd = 0;
  for (const p of last60) {
    if (p.nav > peak) peak = p.nav;
    const dd = (p.nav / peak - 1) * 100;
    if (dd < minDd) minDd = dd;
  }
  out.drawdown60d = roundTo(Math.min(0, minDd), 2);
  return out;
}

function isFilled(v) {
  if (v === null || v === undefined || v === '') return false;
  if (typeof v === 'number' && !Number.isFinite(v)) return false;
  return true;
}

/**
 * Safely merge a 7-slot ex array [regCode, term, minBuy, ret1m, ret3m, ret1y, ret7d].
 * Non-empty new values override; non-empty old values are preserved otherwise.
 * `patch` may be a 7-slot array or an object { regCode, termText|term, minBuy, ret1m, ret3m, ret1y, ret7d }.
 */
export function mergeExArray(existingEx, patch) {
  const out = new Array(8).fill(null);
  if (Array.isArray(existingEx)) {
    for (let i = 0; i < 8; i++) {
      if (isFilled(existingEx[i])) out[i] = existingEx[i];
    }
  }
  const put = (i, v) => {
    if (isFilled(v)) out[i] = v;
  };
  if (Array.isArray(patch)) {
    for (let i = 0; i < 8; i++) put(i, patch[i]);
  } else if (patch && typeof patch === 'object') {
    for (let i = 0; i < 8; i++) {
      const k = String(i);
      if (k in patch) put(i, patch[k]);
    }
    if ('regCode' in patch) put(0, patch.regCode);
    if ('termText' in patch) put(1, patch.termText);
    if ('term' in patch) put(1, patch.term);
    if ('minBuy' in patch) put(2, patch.minBuy);
    if ('ret1m' in patch) put(3, patch.ret1m);
    if ('ret3m' in patch) put(4, patch.ret3m);
    if ('ret1y' in patch) put(5, patch.ret1y);
    if ('ret7d' in patch) put(6, patch.ret7d);
    if ('drawdown60d' in patch) put(7, patch.drawdown60d);
  }
  const trimmed = out[7] === null ? out.slice(0, 7) : out;
  return trimmed.some((v) => v !== null) ? trimmed : null;
}
