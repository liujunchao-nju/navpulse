import { toNum, toPct } from '../lib/codec.js';

export const ICBC_PAPI_BASE = 'https://papi.icbc.com.cn';
export const ICBC_HEADERS = {
  Origin: 'https://www.icbc.com.cn',
  Referer: 'https://www.icbc.com.cn/webpage/finance/disclosure/',
};

export const ICBC_MANAGER_MAP = {
  GY: '工银理财', ZY1: '招银理财', Y3: '中银理财', Y05: '兴银理财', YZX: '信银理财',
  PAWM: '平安理财', Y88: '交银理财', PWM: '中邮理财', EW: '光大理财', GW: '高盛工银理财',
  Y04: '苏银理财', MS: '民生理财', PY8: '浦银理财',
};

// 12 家个人可买代销理财机构（saleTarget='7' 下除工银法人私募 GY 外的 enroFrid）
export const ICBC_CONSIGNMENT_ORGS = ['Y3', 'ZY1', 'Y05', 'YZX', 'GW', 'PAWM', 'Y04', 'MS', 'EW', 'PY8', 'PWM', 'Y88'];

// 个人零售可买判定：saleTarget ∈ {2,3,5,6}，或 saleTarget='7' 且 enroFrid 非空且非 GY（法人私募）
export function isIcbcRetailItem(item) {
  if (!item || typeof item !== 'object') return false;
  const st = String(item.saleTarget !== undefined ? item.saleTarget : '').trim();
  if (st === '2' || st === '3' || st === '5' || st === '6') return true;
  const enro = String(item.enroFrid !== undefined && item.enroFrid !== null ? item.enroFrid : '').trim();
  return st === '7' && enro !== '' && enro !== 'GY';
}

export function icbcManagerShort(enroFrid, fallbackOrg = '') {
  const k = String(enroFrid || '').trim();
  if (ICBC_MANAGER_MAP[k]) return ICBC_MANAGER_MAP[k];
  if (k) return `机构代码${k}`;
  if (fallbackOrg) return String(fallbackOrg).replace(/有限责任公司$/, '').trim();
  return '工银理财';
}

export function parseIcbcProductList(payload) {
  if (!payload || payload.code !== 0 || !payload.data || typeof payload.data !== 'object') {
    throw new Error(`icbc productList error: ${JSON.stringify(payload).slice(0, 160)}`);
  }
  const data = payload.data;
  const rawList = Array.isArray(data.list) ? data.list : (Array.isArray(data.rows) ? data.rows : []);
  const items = [];
  const seen = new Set();
  for (const r of rawList) {
    if (!r) continue;
    const prodId = String(r.prodId || '').trim();
    if (!prodId || seen.has(prodId)) continue; // dedup by prodId (keep first saleTarget representative)
    seen.add(prodId);
    const enro = String(r.enroFrid || '').trim();
    items.push({
      key: `icbc:${prodId}`,
      code: prodId,
      name: String(r.prodName || r.sysTitle || prodId).trim() || prodId,
      mgr: icbcManagerShort(enro),
      enroFrid: enro,
      saleTarget: String(r.saleTarget || '').trim(),
      prodTemplateCode: String(r.prodTemplateCode || '').trim(),
      pubDate: String(r.pubDate || '').trim(),
      uk: 'nav',
      nd: '',
      nav: null,
      w: null,
      y7: null,
      st: 'unknown',
    });
  }
  return { total: Number(data.total || items.length) || items.length, pages: Number(data.pages || 0) || 0, items };
}

export function parseIcbcRegOrgList(payload) {
  const data = payload && payload.data;
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.list) ? data.list : []);
  const map = {};
  for (const r of list) {
    if (!r) continue;
    const code = String(r.code || r.enroFrid || r.orgCode || r.id || '').trim();
    const name = String(r.name || r.orgName || r.registerOrgName || '').replace(/有限责任公司$/, '').trim();
    if (code && name) map[code] = name;
  }
  return map;
}

function validIso(raw) {
  const s = String(raw || '').trim();
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  const d = s.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : '';
}

export function parseIcbcNavList(payload, fallbackName = '') {
  if (!payload || payload.code !== 0 || !payload.data || typeof payload.data !== 'object') {
    throw new Error(`icbc getNetValueList error: ${JSON.stringify(payload).slice(0, 160)}`);
  }
  const data = payload.data;
  const rawRows = Array.isArray(data.list) ? data.list : (Array.isArray(data.rows) ? data.rows : []);
  const first = rawRows.find((r) => r && typeof r === 'object') || {};
  const tableType = String(first.tableType || '');
  const isIncome = tableType === '0';
  const name = fallbackName || String(first.prodName || '');
  const byDate = new Map();
  for (const r of rawRows) {
    if (!r) continue;
    const d = validIso(r.workDate || r.valueDate || r.date);
    if (!d) continue;
    const val = toNum(r.value);
    if (isIncome) {
      if (val === null) continue;
      byDate.set(d, { date: d, wanshou: val, yield7d_pct: toPct(r.totValue) });
    } else {
      if (val === null || val <= 0) continue;
      byDate.set(d, { date: d, unit_nav: val, change_pct: null });
    }
  }
  const points = Array.from(byDate.values()).sort((a, b) => (a.date < b.date ? -1 : 1));
  const latest = points.length ? points[points.length - 1] : null;
  return {
    tableType,
    uk: isIncome ? 'income' : 'nav',
    name,
    points,
    latest,
  };
}
