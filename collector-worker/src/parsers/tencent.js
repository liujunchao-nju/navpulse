import { toNum, isIsoDate } from '../lib/codec.js';

// 16 fixed neutral broad/industry ETFs (not yield-ranked).
export const ETF_SEEDS = [
  { secid: 'sh510300', name: '沪深300ETF华泰柏瑞' },
  { secid: 'sh510500', name: '中证500ETF南方' },
  { secid: 'sh588000', name: '科创50ETF华夏' },
  { secid: 'sh513100', name: '纳指ETF国泰' },
  { secid: 'sh518880', name: '黄金ETF华安' },
  { secid: 'sh510050', name: '上证50ETF华夏' },
  { secid: 'sz159915', name: '创业板ETF易方达' },
  { secid: 'sh512100', name: '中证1000ETF南方' },
  { secid: 'sz159919', name: '沪深300ETF嘉实' },
  { secid: 'sh588080', name: '科创板50ETF易方达' },
  { secid: 'sz159949', name: '创业板50ETF华安' },
  { secid: 'sh513500', name: '标普500ETF博时' },
  { secid: 'sz159920', name: '恒生ETF华夏' },
  { secid: 'sh510330', name: '沪深300ETF华夏' },
  { secid: 'sz159901', name: '深证100ETF易方达' },
  { secid: 'sh563300', name: '中证2000ETF华泰柏瑞' },
];

export function parseTencentQuoteText(text) {
  const out = [];
  const re = /v_([A-Za-z0-9]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const reqSym = m[1];
    const parts = m[2].split('~');
    if (parts.length < 35) continue;
    const price = toNum(parts[3]);
    if (price === null) continue;
    const ts = String(parts[30] || '');
    let quoteTime = '';
    let nd = '';
    if (/^\d{14}$/.test(ts)) {
      quoteTime = `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)} ${ts.slice(8, 10)}:${ts.slice(10, 12)}:${ts.slice(12, 14)}`;
      nd = ts.slice(0, 10) ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}` : '';
    }
    const market = reqSym.slice(0, 2).toLowerCase();
    const pure = String(parts[2] || '').trim();
    const secid = ['sh', 'sz', 'bj'].includes(market) ? market + pure : reqSym;
    out.push({
      key: `tencent:${secid}`,
      secid,
      code: pure || reqSym,
      name: String(parts[1] || pure).trim() || pure,
      nav: price,
      prevClose: toNum(parts[4]),
      changePct: toNum(parts[32]),
      nd: isIsoDate(nd) ? nd : '',
      quoteTime,
    });
  }
  return out;
}

export function parseTencentKline(payload, secid) {
  const node = payload && payload.data && payload.data[secid] ? payload.data[secid] : {};
  const rows = Array.isArray(node.qfqday) ? node.qfqday : (Array.isArray(node.day) ? node.day : []);
  const out = [];
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 3) continue;
    const d = String(r[0]);
    const c = toNum(r[2]);
    if (isIsoDate(d) && c !== null && c > 0) out.push({ date: d, unit_nav: c, change_pct: null });
  }
  out.sort((a, b) => (a.date < b.date ? -1 : 1));
  return out;
}
