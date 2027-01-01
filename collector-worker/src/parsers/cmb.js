import { toNum } from '../lib/codec.js';
import { sm4EcbEncryptB64 } from '../lib/sm4.js';

export const CMB_CF_HOST = 'cfweb.paas.cmbchina.com';
export const CMB_FINPROD_HOST = 'finprod.paas.cmbchina.com';
export const CMB_CF_APP_ID = 'LB50.22_CFWebUI';
export const CMB_CF_KEY_RAW = '9qwBGju73JAXid48';
export const CMB_FINPROD_APP_ID = 'FinProd';
export const CMB_FINPROD_KEY_RAW = 'XBILEWN2h1DJACiF'; // base64 'WEJJTEVXTjJoMURKQUNpRg==' decoded
export const CMB_BUSINESS_ID = 'LB502215022898';

export function cmbSignedHeaders(appId, keyRaw, tsMs = null, originHost = CMB_CF_HOST, businessId = CMB_BUSINESS_ID) {
  const ts = String(tsMs !== null ? tsMs : Date.now());
  const host = originHost.replace(/^https?:\/\//, '').replace(/\/$/, '');
  return {
    appId,
    timespan: ts,
    signature: sm4EcbEncryptB64(`${appId}|${ts}`, keyRaw),
    'X-B3-BusinessId': businessId,
    Origin: `https://${host}`,
    Referer: `https://${host}/`,
    'Content-Type': 'application/json',
  };
}

export function finprodHeaders(tsMs = null) {
  return cmbSignedHeaders(CMB_FINPROD_APP_ID, CMB_FINPROD_KEY_RAW, tsMs, CMB_FINPROD_HOST);
}

export function cfwebHeaders(tsMs = null) {
  return cmbSignedHeaders(CMB_CF_APP_ID, CMB_CF_KEY_RAW, tsMs, CMB_CF_HOST);
}

export function parseCmbZprfDate(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  if (m) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  return '';
}

const RET_TYPE_MAP = { G: 6, A: 3, B: 4, D: 5 }; // ex indices: [reg, term, minBuy, ret1m, ret3m, ret1y, ret7d]

function perfVal(entry) {
  if (!entry) return null;
  // Prefer znavYld (interval return pct); fallback zyeaYld if znavYld missing (not for D/YTD ambiguous).
  const z = toNum(entry.znavYld);
  const v = z !== null ? z : null;
  if (v === null || Math.abs(v - -100) < 1e-9 || v === -100) return null;
  return v;
}

export function normalizeCmbFinprodRow(raw, knownUk = null) {
  if (!raw) return null;
  const code = String(raw.code || raw.ripcod || '').trim();
  if (!code) return null;
  const nd = parseCmbZprfDate(raw.zprfDat);
  const dnvflg = String(raw.dnvflg || '').trim();
  let dnv = toNum(raw.dnvval);
  if (dnvflg === 'N' || dnvflg === '不适用') dnv = null;
  const prdsts = raw.prdsts;
  const st = (prdsts === 1 || prdsts === '1') ? 'open' : ((prdsts === 2 || prdsts === '2') ? 'unopen' : 'unknown');
  const uk = knownUk === 'income' ? 'income' : 'nav'; // conservative: never guess income from name
  // Unit_kind default nav: dnvval shown as nav, never put y7 into nav. No reliable wanshou in list.
  const past = raw.pastPerf && typeof raw.pastPerf === 'object' ? raw.pastPerf : {};
  const list = Array.isArray(past.tqilstw4z3) ? past.tqilstw4z3 : [];
  const ex = [null, null, toNum(raw.buynfq) ?? toNum(raw.buyrun), null, null, null, null];
  for (const p of list) {
    if (!p) continue;
    if (String(p.zripCod || '').trim() !== code) continue;
    const idx = RET_TYPE_MAP[String(p.zprfTyp || '').trim()];
    if (idx !== undefined) {
      const v = perfVal(p);
      if (ex[idx] === null && v !== null) ex[idx] = v;
    }
  }
  const hasEx = ex.some((v) => v !== null);
  const minBuy = toNum(raw.buynfq) ?? toNum(raw.buyrun);
  if (minBuy !== null) ex[2] = minBuy;
  return {
    key: `cmb:${code}`,
    code,
    name: String(raw.shortName || raw.name || code).trim() || code,
    mgr: String(raw.orgName || '').trim(),
    uk,
    nd: (dnv !== null || uk === 'income') ? nd : '',
    nav: uk === 'income' ? null : dnv,
    w: null,
    y7: null,
    rk: (String(raw.risk || '').match(/R[1-5]/) || [''])[0],
    st,
    ex: (hasEx || minBuy !== null) ? ex : null,
    saaCode: String(raw.saacod || '').trim(),
    point: (nd && uk === 'nav' && dnv !== null && dnv > 0) ? { date: nd, unit_nav: dnv } : null,
  };
}

export function parseCmbFinprodPage(payload, knownUkMap = null) {
  let container = {};
  if (payload && typeof payload.data === 'object' && payload.data !== null && !Array.isArray(payload.data)) container = payload.data;
  else if (payload && typeof payload.body === 'object' && payload.body !== null) container = payload.body;
  else container = payload || {};
  let rows = container.list || container.data || container.records;
  if (!Array.isArray(rows) && Array.isArray(payload && payload.data)) rows = payload.data;
  if (!Array.isArray(rows)) rows = [];
  const totalSize = Number(container.totalSize ?? container.totalRecord ?? container.total ?? rows.length) || 0;
  const items = [];
  for (const r of rows) {
    const it = normalizeCmbFinprodRow(r, knownUkMap ? knownUkMap[r && r.code] : null);
    if (it) items.push(it);
  }
  return { totalSize, items };
}

export function parseCmbFilterItems(payload) {
  const body = payload && payload.body;
  const rows = Array.isArray(body) ? body : (body && Array.isArray(body.data) ? body.data : []);
  const out = [];
  for (const r of rows) {
    if (!r) continue;
    const code = String(r.prdCode || '').trim();
    if (!code) continue;
    const m = String(r.risk || '').match(/R[1-5]/);
    out.push({
      code,
      name: String(r.prdBrief || r.prdName || code).trim() || code,
      regCode: String(r.regCode || '').trim(),
      mgr: String(r.comNam || '').replace(/有限责任公司$/, '').trim(),
      rk: m ? m[0] : '',
      style: String(r.style || '').trim(),
      term: String(r.term || '').trim(),
      isSa: String(r.isSA || '') === '1',
      saaCode: String(r.saaCod || '').trim(),
      funCode: String(r.funCod || '').trim() || code,
      typeCode: String(r.typeCode || '').trim(),
    });
  }
  return out;
}

function ymdToIso(v) {
  const s = String(v || '').trim();
  if (!/^\d{8}$/.test(s)) return '';
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

export function parseCmbSaValue(payload, styleHint = '') {
  const body = payload && payload.body;
  const rows = Array.isArray(body) ? body : (body && Array.isArray(body.data) ? body.data : []);
  const byDate = new Map();
  for (const r of rows) {
    const d = ymdToIso(r && r.znavDat);
    if (!d) continue;
    byDate.set(d, {
      date: d,
      unit_nav: toNum(r.znavVal),
      rht: toNum(r.rhtAmt),
      y7: toNum(r.rhtYld),
    });
  }
  const entries = Array.from(byDate.values()).sort((a, b) => (a.date < b.date ? -1 : 1));
  const posInc = entries.filter((e) => e.rht !== null && e.rht > 0);
  const allNearOne = entries.length > 0 && entries.every((e) => e.unit_nav !== null && Math.abs(e.unit_nav - 1) < 0.0001);
  if (posInc.length > 0 && (String(styleHint).includes('现金') || allNearOne || posInc.length >= entries.length * 0.5)) {
    const points = posInc.map((e) => ({ date: e.date, wanshou: e.rht, yield7d_pct: e.y7 }));
    const last = points[points.length - 1];
    return { uk: 'income', points, last };
  }
  const points = entries.filter((e) => e.unit_nav !== null && e.unit_nav > 0).map((e) => ({ date: e.date, unit_nav: e.unit_nav, change_pct: null }));
  return { uk: 'nav', points, last: points[points.length - 1] || null };
}

export function parseCmbNonSaValue(payload) {
  const body = payload && payload.body;
  const rows = body && Array.isArray(body.data) ? body.data : (Array.isArray(body) ? body : []);
  const byDate = new Map();
  for (const r of rows) {
    const d = ymdToIso(r && r.valueDate);
    const u = toNum(r && r.netValue);
    if (d && u !== null && u > 0) byDate.set(d, { date: d, unit_nav: u, change_pct: null });
  }
  const points = Array.from(byDate.values()).sort((a, b) => (a.date < b.date ? -1 : 1));
  return { uk: 'nav', points, last: points[points.length - 1] || null };
}

export function cmbPayloadOk(payload) {
  return Boolean(payload && (payload.returnCode === 'SUC0000' || payload.code === 'SUC0000' || payload.returnCode === undefined && payload.data));
}
