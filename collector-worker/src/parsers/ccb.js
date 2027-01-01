import { toNum, toPct } from '../lib/codec.js';
import { mergeExArray } from '../lib/yieldCalc.js';

export const CCB_TRAN_URL = 'https://sinfo.ccb.com/tran/WCCMainPlatV5';
export const CCB_LIST_PAGE_URL = 'https://sinfo.ccb.com/cn/finance/products/net_value/list.html';
export const CCB_AJAX_HEADERS = {
  Accept: 'application/json, text/javascript, */*; q=0.01',
  'X-Requested-With': 'XMLHttpRequest',
  Referer: CCB_LIST_PAGE_URL,
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};
export const CCB_SALE_TRAN_URL = 'https://finance.ccb.com/tran/WCCMainPlatV5';
export const CCB_SALE_LIST_PAGE_URL = 'https://finance.ccb.com/cn/finance/products/product_list.html';
export const CCB_SALE_AJAX_HEADERS = {
  Accept: 'application/json, text/javascript, */*; q=0.01',
  'X-Requested-With': 'XMLHttpRequest',
  Referer: CCB_SALE_LIST_PAGE_URL,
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

const CCB_KNOWN_MANAGERS = [
  '贝莱德建信', '施罗德交银', '高盛工银理财', '建信理财', '光大理财', '信银理财', '中邮理财',
  '招银理财', '民生理财', '兴银理财', '平安理财', '交银理财', '农银理财', '工银理财',
  '中银理财', '浦银理财', '苏银理财', '华夏理财', '青银理财', '南银理财', '宁银理财', '徽银理财',
];

function inferCcbManager(raw, name) {
  const direct = String(raw.mgr || raw.Inst_Nm || raw.Co_Nm || '').replace(/有限责任公司$/, '').trim();
  if (direct) return direct;
  const s = String(name || '');
  const m = s.match(/代销([^）)\s]{2,10}理财)/);
  if (m && m[1]) return m[1];
  for (const mgr of CCB_KNOWN_MANAGERS) {
    if (s.includes(mgr)) return mgr;
  }
  return '';
}

function normCcbRisk(v) {
  if (v === null || v === undefined) return '';
  const s = String(v).trim().toUpperCase();
  if (/^R[1-5]$/.test(s)) return s;
  const m = s.match(/^0?([1-5])$/);
  return m ? `R${m[1]}` : '';
}

function formatDays(d) {
  return Number.isInteger(d) ? String(d) : String(Number(d.toFixed(2)));
}

// Normalize a single TXCODE=NLCQ11 PROD_INFO_GRP row (also accepts already-normalized fields).
export function normalizeCcbNlcq11Item(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const code = String(raw.code || raw.IvsmPd_ECD || '').trim();
  if (!code) return null;
  const subType = String(raw.subType || raw.SubTp_ID || '').trim();
  const uk = raw.uk === 'income' || subType === '07' ? 'income' : 'nav';
  const rk = normCcbRisk(raw.Rsk_Grd_Cd) || normCcbRisk(raw.rk);

  const ivs = toNum(raw.Ivs_Trm);
  const chn = toNum(raw.ChnBnd_Bsn_Trm);
  let termText = '';
  if (ivs !== null && ivs > 0 && ivs < 20000) termText = `${formatDays(ivs)}天`;
  else if (chn !== null && chn > 0) termText = `最低持有${formatDays(chn)}天`;
  else if (ivs !== null && ivs >= 20000) termText = '无固定期限';
  if (!termText && (raw.termText || raw.term)) termText = String(raw.termText || raw.term).trim();

  const txn = Array.isArray(raw.Txn_Num_GRP)
    ? raw.Txn_Num_GRP[0]
    : (raw.Txn_Num_GRP && typeof raw.Txn_Num_GRP === 'object' ? raw.Txn_Num_GRP : null);
  const minBuy = toNum(
    txn && txn.Per_Txn_LwrLmt !== undefined && txn.Per_Txn_LwrLmt !== null
      ? txn.Per_Txn_LwrLmt
      : (raw.Per_Txn_LwrLmt !== undefined ? raw.Per_Txn_LwrLmt : (raw.minBuy !== undefined ? raw.minBuy : raw.min_buy)),
  );

  // Collect (Pft_Pcsg_Mod, Exg_Pft_Cmnt) pairs from the row itself or nested profit-mode groups.
  const pairs = [];
  if (raw.Pft_Pcsg_Mod !== undefined && raw.Pft_Pcsg_Mod !== null) {
    pairs.push({ mod: raw.Pft_Pcsg_Mod, val: raw.Exg_Pft_Cmnt });
  } else if (raw.pft_mod !== undefined && raw.pft_mod !== null && raw.pft_mod !== '') {
    pairs.push({ mod: raw.pft_mod, val: raw.pft_val });
  }
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'Txn_Num_GRP') continue;
    const list = Array.isArray(v)
      ? v
      : (v && typeof v === 'object' && v.Pft_Pcsg_Mod !== undefined ? [v] : null);
    if (!list) continue;
    for (const x of list) {
      if (x && typeof x === 'object' && x.Pft_Pcsg_Mod !== undefined && x.Pft_Pcsg_Mod !== null) {
        pairs.push({ mod: x.Pft_Pcsg_Mod, val: x.Exg_Pft_Cmnt });
      }
    }
  }
  const byMode = {};
  for (const p of pairs) {
    const m = String(p.mod).trim();
    const v = toPct(p.val);
    if (v !== null && byMode[m] === undefined) byMode[m] = v;
  }

  const officialY7 = byMode['3'] !== undefined ? byMode['3'] : null; // 3 = 七日年化
  const weekRet = byMode['1006'] !== undefined ? byMode['1006'] : null; // 1006 = 近1周年化
  const y7 = uk === 'income' ? (officialY7 !== null ? officialY7 : toNum(raw.y7)) : null;
  const ret7d = weekRet !== null ? weekRet : (officialY7 !== null ? officialY7 : toNum(raw.ret7d));
  const ret1m = byMode['4'] !== undefined ? byMode['4'] : toNum(raw.ret1m); // 4 = 近1月年化
  const ret3m = byMode['5'] !== undefined ? byMode['5'] : toNum(raw.ret3m); // 5 = 近3月年化
  const ret1y = byMode['7'] !== undefined ? byMode['7'] : toNum(raw.ret1y); // 7 = 近1年年化
  const retSinceInception = byMode['9'] !== undefined ? byMode['9'] : toNum(raw.retSinceInception); // 9 = 成立以来年化

  const VALID_ST = new Set(['open', 'unopen', 'closed', 'unknown']);
  const st = VALID_ST.has(raw.st) ? raw.st : 'open';
  const ex = mergeExArray(raw.ex, { termText: termText || null, minBuy, ret1m, ret3m, ret1y, ret7d });

  const nd = ccbToIsoDate(raw.nd || raw.NetVal_Dt || raw.Valt_Dt);
  const rawNav = toNum(raw.nav !== undefined ? raw.nav : raw.Unit_Ast_NetVal);
  const nav = uk === 'income' ? null : (rawNav !== null && rawNav > 0 ? rawNav : null);

  const prodName = String(raw.name || raw.Fnd_Nm || code).trim() || code;
  const mgr = inferCcbManager(raw, prodName);

  return {
    key: `ccb:${code}`,
    code,
    name: prodName,
    mgr,
    uk,
    subType,
    nd,
    nav,
    rk,
    st,
    termText: termText || null,
    termDays: ivs !== null && ivs < 20000 ? ivs : null,
    minHoldDays: chn !== null && chn > 0 ? chn : null,
    lcsCd: raw.LCS_Cd !== undefined && raw.LCS_Cd !== null ? String(raw.LCS_Cd).trim() : '',
    minBuy,
    y7,
    ret7d,
    ret1m,
    ret3m,
    ret1y,
    retSinceInception,
    ex,
  };
}

// TXCODE=NLCQ11 response: { SUCCESS: 'true', PROD_INFO_GRP: [...] } (or raw array).
export function parseCcbNlcq11Payload(payload) {
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch (e) { throw new Error(`ccb NLCQ11 non-JSON body: ${String(payload).slice(0, 80)}`); }
  }
  if (payload && !Array.isArray(payload) && typeof payload === 'object') {
    if (payload.SUCCESS !== undefined && String(payload.SUCCESS).toLowerCase() !== 'true' && !payload.PROD_INFO_GRP) {
      throw new Error(`ccb NLCQ11 failed: ${JSON.stringify(payload).slice(0, 160)}`);
    }
  }
  let rows = [];
  if (Array.isArray(payload)) rows = payload;
  else if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.PROD_INFO_GRP)) rows = payload.PROD_INFO_GRP;
    else if (payload.PROD_INFO_GRP && typeof payload.PROD_INFO_GRP === 'object') rows = [payload.PROD_INFO_GRP];
    else if (Array.isArray(payload.items)) rows = payload.items;
  }
  const items = [];
  const seen = new Set();
  for (const r of rows) {
    const it = normalizeCcbNlcq11Item(r);
    if (!it || seen.has(it.code)) continue;
    seen.add(it.code);
    items.push(it);
  }
  const totalPage = payload && !Array.isArray(payload) && typeof payload === 'object'
    ? (Number(payload.TOTAL_PAGE || 0) || 0)
    : 0;
  // Non-enumerable aliases allow both `res.items` and direct array usage without breaking deepEqual/JSON.
  Object.defineProperty(items, 'items', { value: items, enumerable: false });
  Object.defineProperty(items, 'total', { value: items.length, enumerable: false });
  Object.defineProperty(items, 'totalPage', { value: totalPage, enumerable: false });
  return items;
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
