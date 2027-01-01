export const DAY_MS = 86400000;

const ISO_CACHE = [];
const YMD_CACHE = [];

function civilFromDays(z) {
  z += 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return [y + (m <= 2 ? 1 : 0), m, d];
}

export function dparse(s) {
  if (typeof s === 'number') return s | 0;
  if (s instanceof Date) return Math.floor(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate()) / DAY_MS);
  const str = String(s).slice(0, 10);
  const y = +str.slice(0, 4), m = +str.slice(5, 7), d = +str.slice(8, 10);
  if (!y || !m || !d) return NaN;
  return Math.floor(Date.UTC(y, m - 1, d) / DAY_MS);
}

export function fromDayNum(n) {
  let s = ISO_CACHE[n];
  if (s !== undefined) return s;
  const [y, m, d] = civilFromDays(n);
  s = String(y).padStart(4, '0') + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  ISO_CACHE[n] = s;
  return s;
}

export function monthOfDayNum(n) {
  let ym = YMD_CACHE[n];
  if (ym !== undefined) return ym;
  const [y, m] = civilFromDays(n);
  ym = String(y).padStart(4, '0') + '-' + String(m).padStart(2, '0');
  YMD_CACHE[n] = ym;
  return ym;
}

export function addDaysIso(iso, delta) {
  return fromDayNum(dparse(iso) + delta);
}

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function todayIso(now) {
  const d = now instanceof Date ? now : new Date();
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

export function nowLocalIso(now) {
  const d = now instanceof Date ? now : new Date();
  return todayIso(d) + 'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

export function normDateIso(v) {
  if (v === null || v === undefined) return '';
  const s = String(v).trim().replace(/[年月/.]/g, '-').replace(/日/g, '');
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) {
    const mm = Number(m[2]), dd = Number(m[3]);
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return '';
    return m[1] + '-' + pad2(mm) + '-' + pad2(dd);
  }
  const m8 = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m8) return m8[1] + '-' + m8[2] + '-' + m8[3];
  return '';
}

export function isWeekendDayNum(n) {
  const wd = ((n + 4) % 7 + 7) % 7; // 1970-01-01 was Thursday (4)
  return wd === 0 || wd === 6;
}

export function addTradingDays(startIso, n, holidaysObj) {
  const hol = holidaysObj || {};
  if (n === 0) return String(startIso).slice(0, 10);
  let cur = dparse(startIso);
  const step = n > 0 ? 1 : -1;
  let rem = Math.abs(n);
  while (rem > 0) {
    cur += step;
    if (!isWeekendDayNum(cur) && !hol[fromDayNum(cur)]) rem--;
  }
  return fromDayNum(cur);
}

export function r2(x) { return Math.round((x + (x >= 0 ? 1e-9 : -1e-9)) * 100) / 100; }
export function r4(x) { return Math.round((x + (x >= 0 ? 1e-9 : -1e-9)) * 10000) / 10000; }
export function r6(x) { return Math.round(x * 1000000) / 1000000; }
export function r6plain(x) { return Math.round(x * 1000000) / 1000000; }
