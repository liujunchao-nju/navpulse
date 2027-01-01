import { toNum } from '../lib/codec.js';

export const CCB_TRAN_URL = 'https://sinfo.ccb.com/tran/WCCMainPlatV5';
export const CCB_LIST_PAGE_URL = 'https://sinfo.ccb.com/cn/finance/products/net_value/list.html';
export const CCB_AJAX_HEADERS = {
  Accept: 'application/json, text/javascript, */*; q=0.01',
  'X-Requested-With': 'XMLHttpRequest',
  Referer: CCB_LIST_PAGE_URL,
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

export function ccbToIsoDate(value) {
  const s = String(value || '').trim();
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return '';
}

export function normalizeCcbRow(raw) {
  raw = raw || {};
  const code = String(raw.IvsmPd_ECD || '').trim();
  if (!code) return null;
  const subType = String(raw.SubTp_ID || '').trim();
  const isIncome = subType === '07';
  const unitNav = toNum(raw.Unit_Ast_NetVal);
  const w = isIncome ? toNum(raw.Each_TenThsnd_Pft_Amt) : null;
  const y7 = isIncome ? toNum(raw.CrFd_7_Day_AnulRtRet) : null;
  const nd = ccbToIsoDate(raw.Valt_Dt);
  return {
    key: `ccb:${code}`,
    code,
    name: String(raw.Fnd_Nm || code).trim() || code,
    mgr: String(raw.Inst_Nm || '').trim(),
    uk: isIncome ? 'income' : 'nav',
    nd,
    nav: isIncome ? null : unitNav,
    w,
    y7,
    rk: '',
    st: subType === '04' ? 'unopen' : 'unknown',
    subType,
    marketId: String(raw.Txn_Mkt_ID || '').trim(),
    agencyId: String(raw.FndCo_Agnc_Sale_InsID || '').trim(),
    point: nd
      ? (isIncome ? { date: nd, wanshou: w, yield7d_pct: y7 } : (unitNav !== null && unitNav > 0 ? { date: nd, unit_nav: unitNav } : null))
      : null,
  };
}

export function parseCcbListPayload(payload) {
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch (e) { throw new Error(`ccb non-JSON body: ${String(payload).slice(0, 80)}`); }
  }
  if (!payload || String(payload.SUCCESS).toLowerCase() !== 'true') {
    throw new Error(`ccb list failed: ${JSON.stringify(payload).slice(0, 160)}`);
  }
  const rows = Array.isArray(payload.PROD_MARKET_LIST) ? payload.PROD_MARKET_LIST : [];
  const items = [];
  for (const r of rows) {
    const it = normalizeCcbRow(r);
    if (it) items.push(it);
  }
  return {
    total: Number(payload.TOTAL_REC || 0) || 0,
    totalPage: Number(payload.TOTAL_PAGE || 0) || 0,
    items,
  };
}

// ctrl: '01' 7-day annualized (decimal -> *100), '15' wanshou, '09' unit nav, '10' acc nav
export function parseCcbHistoryTxt(payloadOrText, ctrl) {
  let payload = payloadOrText;
  if (typeof payload === 'string') payload = JSON.parse(payload);
  const group = payload && Array.isArray(payload.Index_Group) ? payload.Index_Group : [];
  const map = new Map();
  for (const r of group) {
    if (!r) continue;
    const d = ccbToIsoDate(r.Qtn_Dt);
    if (!d) continue;
    const v = toNum(r.Exp_YldRto);
    if (v === null) continue;
    map.set(d, ctrl === '01' ? v * 100 : v);
  }
  return map;
}

export function buildCcbHistorySeries(w01, w15, w09, subType) {
  if (subType === '07') {
    const dates = Array.from(new Set([...w15.keys()])).sort();
    const points = [];
    for (const d of dates) {
      const w = w15.get(d);
      if (w !== undefined) points.push({ date: d, wanshou: w, yield7d_pct: w01.get(d) ?? null });
    }
    return { uk: 'income', points };
  }
  const points = [];
  for (const [d, v] of Array.from(w09.entries()).sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (v > 0) points.push({ date: d, unit_nav: v, change_pct: null });
  }
  return { uk: 'nav', points };
}
