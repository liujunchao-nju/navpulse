import { toNum, tsToBeijingIso } from '../lib/codec.js';

export const FUND_FIELDS = 'FCODE,SHORTNAME,GSZZL,GZTIME,GSZ,NAV,PDATE';
export const LSJZ_URL = 'https://api.fund.eastmoney.com/f10/lsjz';
export const FUND_VAL_LAST_URL = 'https://fundcomapi.tiantianfunds.com/mm/newCore/FundValuationLast';
export const FUND_CODE_JS_URL = 'https://fund.eastmoney.com/js/fundcode_search.js';

// FundValuationLast: NAV is unit nav for non-money funds, wanshou for money funds.
// moneyLookup: Set of known 6-digit money fund codes OR function(code)->boolean|'income'|'nav'.
export function parseFundValuationLast(payload, moneyLookup = null) {
  const list = payload && Array.isArray(payload.data) ? payload.data : [];
  const isMoney = (code) => {
    if (!moneyLookup) return false;
    if (typeof moneyLookup === 'function') {
      const r = moneyLookup(code);
      return r === true || r === 'income';
    }
    if (moneyLookup instanceof Set) return moneyLookup.has(code);
    return Boolean(moneyLookup[code]);
  };
  const out = [];
  for (const it of list) {
    if (!it) continue;
    const code = String(it.FCODE || '').trim().padStart(6, '0');
    if (!/^\d{6}$/.test(code)) continue;
    const navRaw = toNum(it.NAV);
    const nd = it.PDATE ? String(it.PDATE).slice(0, 10) : '';
    const income = isMoney(code);
    out.push({
      key: `fund:${code}`,
      code,
      name: String(it.SHORTNAME || code).trim() || code,
      uk: income ? 'income' : 'nav',
      nd: /^\d{4}-\d{2}-\d{2}$/.test(nd) ? nd : '',
      nav: income ? null : navRaw,
      w: income ? navRaw : null,
      y7: null,
      est_nav: toNum(it.GSZ),
      est_change_pct: toNum(it.GSZZL),
      point: income
        ? { date: nd, wanshou: navRaw }
        : { date: nd, unit_nav: navRaw },
    });
  }
  return out;
}

export function parseLsjz(payload) {
  const data = payload && typeof payload === 'object' ? payload.Data : null;
  if (!data || typeof data !== 'object') throw new Error(`lsjz missing Data ErrCode=${payload && payload.ErrCode}`);
  const syType = String(data.SYType || '');
  const isIncome = syType === '每万份收益';
  const rows = Array.isArray(data.LSJZList) ? data.LSJZList : [];
  const points = [];
  for (const r of rows) {
    if (!r) continue;
    const d = String(r.FSRQ || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    if (isIncome) {
      const w = toNum(r.DWJZ);
      if (w !== null) points.push({ date: d, wanshou: w, yield7d_pct: toNum(r.LJJZ) });
    } else {
      const u = toNum(r.DWJZ);
      if (u !== null && u > 0) points.push({ date: d, unit_nav: u, change_pct: toNum(r.JZZZL) });
    }
  }
  points.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { uk: isIncome ? 'income' : 'nav', syType, points };
}

export function parsePingzhongdata(jsText) {
  const text = String(jsText || '');
  const grabVar = (name) => {
    const m = text.match(new RegExp(`(?:var\\s+)?${name}\\s*=\\s*([\\s\\S]*?);`));
    if (!m) return null;
    try {
      return JSON.parse(m[1].trim());
    } catch {
      return null;
    }
  };
  const nameMatch = text.match(/var\s+fS_name\s*=\s*"([^"]*)"/);
  const name = nameMatch ? nameMatch[1] : '';
  const worth = grabVar('Data_netWorthTrend');
  const million = grabVar('Data_millionCopiesIncome');
  const seven = grabVar('Data_sevenDaysYearIncome');
  const sevenMap = new Map();
  if (Array.isArray(seven)) {
    for (const row of seven) {
      if (Array.isArray(row) && row.length >= 2) {
        const d = tsToBeijingIso(row[0]);
        if (d) sevenMap.set(d, toNum(row[1]));
      }
    }
  }
  const incMap = new Map();
  if (Array.isArray(million)) {
    for (const row of million) {
      if (Array.isArray(row) && row.length >= 2) {
        const d = tsToBeijingIso(row[0]);
        const w = toNum(row[1]);
        if (d && w !== null) incMap.set(d, { date: d, wanshou: w, yield7d_pct: sevenMap.get(d) ?? null });
      }
    }
  }
  const navPoints = [];
  if (Array.isArray(worth)) {
    for (const r of worth) {
      if (!r) continue;
      const d = tsToBeijingIso(r.x);
      const u = toNum(r.y);
      if (!d || u === null || u <= 0) continue;
      navPoints.push({ date: d, unit_nav: u, change_pct: toNum(r.equityReturn) });
    }
  }
  const incomePoints = Array.from(incMap.values()).sort((a, b) => (a.date < b.date ? -1 : 1));
  navPoints.sort((a, b) => (a.date < b.date ? -1 : 1));
  // Money funds: millionCopiesIncome non-empty (and often unit worth is flat 1.0000)
  const useIncome = incomePoints.length > 0;
  return {
    name,
    uk: useIncome ? 'income' : 'nav',
    points: useIncome ? incomePoints : navPoints,
  };
}

export function parseRankHandlerHb(text) {
  const str = String(text || '');
  const datasMatch = str.match(/datas\s*:\s*\[([\s\S]*?)\]\s*[,}]/);
  if (!datasMatch) {
    if (/allRecords\s*:\s*0/.test(str)) return { total: 0, items: [] };
    throw new Error('rankhandler response missing datas array');
  }
  const quoted = datasMatch[1].match(/"(?:[^"\\]|\\.)*"/g) || [];
  const items = [];
  for (const q of quoted) {
    const inner = q.slice(1, -1);
    const cols = inner.split(',');
    const code = (cols[0] || '').trim();
    if (!/^\d{6}$/.test(code)) continue;
    const nd = (cols[3] || '').trim().slice(0, 10);
    const w = toNum(cols[4]);
    const y7 = toNum(cols[5]);
    items.push({
      key: `fund:${code}`,
      code,
      name: (cols[1] || code).trim() || code,
      uk: 'income',
      nd: /^\d{4}-\d{2}-\d{2}$/.test(nd) ? nd : '',
      nav: null,
      w,
      y7,
    });
  }
  const totalMatch = str.match(/allRecords\s*:\s*(\d+)/);
  return { total: totalMatch ? Number(totalMatch[1]) : items.length, items };
}

// Incremental slice parser for fundcode_search.js (~3.6MB).
// Given pos and text, parses at most maxBytes (default 32KB) ending at last complete '],' boundary.
export function parseFundCatalogChunk(text, pos = 0, maxBytes = 32768) {
  const str = String(text || '');
  let start = Math.max(0, Math.min(pos, str.length));
  const prefixMatch = str.slice(start, start + 32).match(/^\s*var\s+\w+\s*=\s*\[/);
  if (prefixMatch) start += prefixMatch[0].length;
  const endLimit = Math.min(str.length, start + maxBytes);
  const slice = str.slice(start, endLimit);
  const arrEnd = str.indexOf('];', start);
  let consumeEnd = endLimit;
  if (arrEnd !== -1 && endLimit >= arrEnd) {
    consumeEnd = arrEnd; // reached end of array
  } else {
    const lastClose = slice.lastIndexOf('],');
    if (lastClose < 0) {
      // slice smaller than a single record or trailing tail
      const done = arrEnd === -1 || endLimit >= arrEnd;
      return { items: [], nextPos: done ? str.length : endLimit, done, processedEnd: endLimit };
    }
    consumeEnd = start + lastClose + 1; // include closing ']' of last record, stop before ','
  }
  const body = str.slice(start, consumeEnd);
  const items = [];
  const re = /\["(\d{6})","([^"]*)","([^"]*)","([^"]*)"/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const code = m[1];
    const ftype = m[4] || '';
    items.push({
      code,
      py: m[2],
      name: m[3] || code,
      ftype,
      uk: ftype.includes('货币') ? 'income' : 'nav',
    });
  }
  let nextPos = consumeEnd;
  // skip comma right after ']' if present so next slice starts cleanly
  if (nextPos < str.length && str[nextPos] === ',') nextPos += 1;
  const done = arrEnd !== -1 && nextPos >= arrEnd;
  return { items, nextPos, done, processedEnd: consumeEnd };
}
