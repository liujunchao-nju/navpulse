// 公开分片编码/解码纯函数（严格对应 src/contracts/SHARDS.md，可在浏览器与 Node 直接运行）

export function bucketOf(providerKey) {
  let h = 2166136261 >>> 0;
  const s = String(providerKey || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h % 256;
}

const DAY_MS = 86400000;
function isoToEpochDay(iso) {
  const parts = String(iso || '').slice(0, 10).split('-').map(Number);
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
  return Math.floor(Date.UTC(parts[0], parts[1] - 1, parts[2]) / DAY_MS);
}
function epochDayToIso(day) {
  const d = new Date(day * DAY_MS);
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dayStr = String(d.getUTCDate()).padStart(2, '0');
  return `${d.getUTCFullYear()}-${m}-${dayStr}`;
}

export function unpackCurve(packed) {
  if (!packed || typeof packed !== 'object' || !packed.d0 || !Array.isArray(packed.rows)) {
    return { unit_kind: 'nav', price_map: {}, income_map: {}, change_pct_map: {}, series: [] };
  }
  const d0Day = isoToEpochDay(packed.d0);
  if (d0Day === null) return { unit_kind: packed.t || 'nav', price_map: {}, income_map: {}, change_pct_map: {}, series: [] };
  const uk = packed.t || 'nav';
  const price_map = {};
  const income_map = {};
  const change_pct_map = {};
  const series = [];
  for (const row of packed.rows) {
    if (!Array.isArray(row) || row.length < 2) continue;
    const date = epochDayToIso(d0Day + Number(row[0] || 0));
    const val = row[1];
    if (val === null || val === undefined || !Number.isFinite(Number(val))) continue;
    if (uk === 'income') {
      const wanshou = Number(val) / 10000;
      const y7 = row[3] !== null && row[3] !== undefined ? Number(row[3]) / 10000 : null;
      income_map[date] = { wanshou, yield7d_pct: y7 };
      series.push({ date, wanshou, yield7d_pct: y7 });
    } else {
      const nav = Number(val) / 100000;
      const chg = row[2] !== null && row[2] !== undefined ? Number(row[2]) / 100 : null;
      price_map[date] = nav;
      if (chg !== null && Number.isFinite(chg)) change_pct_map[date] = chg;
      series.push({ date, unit_nav: nav, acc_nav: nav, change_pct: chg });
    }
  }
  series.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { unit_kind: uk, price_map, income_map, change_pct_map, series };
}

export function packCurveFromSeries(series, unitKind) {
  const rows = [];
  let d0 = '';
  const sorted = (series || []).slice().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (!sorted.length) return { t: unitKind === 'income' ? 'income' : 'nav', d0: '', rows: [] };
  d0 = sorted[0].date;
  const d0Day = isoToEpochDay(d0);
  for (const s of sorted) {
    const off = isoToEpochDay(s.date) - d0Day;
    if (unitKind === 'income') {
      if (s.wanshou === null || s.wanshou === undefined) continue;
      rows.push([off, Math.round(Number(s.wanshou) * 10000), null, s.yield7d_pct !== null && s.yield7d_pct !== undefined ? Math.round(Number(s.yield7d_pct) * 10000) : null]);
    } else {
      const v = s.unit_nav !== undefined && s.unit_nav !== null ? s.unit_nav : s.wanshou;
      if (v === null || v === undefined) continue;
      const chg = s.change_pct !== undefined ? s.change_pct : null;
      rows.push([off, Math.round(Number(v) * 100000), chg !== null && chg !== undefined ? Math.round(Number(chg) * 100) : null, null]);
    }
  }
  return { t: unitKind === 'income' ? 'income' : 'nav', d0, rows };
}

// 13 列定长截面条目 -> 前端标准截面记录（兼容 12 列无 ex 的容错）
export function decodeCrossRow(row) {
  if (!Array.isArray(row)) return null;
  const key = String(row[0] || '');
  if (!key) return null;
  const ex = Array.isArray(row[12]) ? row[12] : [];
  return {
    provider_key: key,
    key,
    code: String(row[1] || ''),
    name: String(row[2] || row[1] || ''),
    manager_short: String(row[3] || ''),
    manager_org: String(row[3] || ''),
    unit_kind: row[4] === 'income' ? 'income' : row[4] === 'market' ? 'market' : 'nav',
    nav_date: String(row[5] || ''),
    unit_nav: row[6] !== null && row[6] !== undefined && row[6] !== '' && Number.isFinite(Number(row[6])) ? Number(row[6]) : null,
    wanshou: row[7] !== null && row[7] !== undefined && row[7] !== '' && Number.isFinite(Number(row[7])) ? Number(row[7]) : null,
    yield7d_pct: row[8] !== null && row[8] !== undefined && row[8] !== '' && Number.isFinite(Number(row[8])) ? Number(row[8]) : null,
    risk_level: String(row[9] || ''),
    open_status: ['open', 'unopen', 'closed', 'unknown'].includes(row[10]) ? row[10] : 'unknown',
    provider: String(row[11] || key.split(':')[0] || ''),
    reg_code: ex[0] ? String(ex[0]) : '',
    term_text: ex[1] ? String(ex[1]) : '',
    min_buy: ex[2] !== undefined && ex[2] !== null && ex[2] !== '' && Number.isFinite(Number(ex[2])) ? Number(ex[2]) : null,
    ret_1m_pct: ex[3] !== undefined && ex[3] !== null && ex[3] !== '' && Number.isFinite(Number(ex[3])) ? Number(ex[3]) : null,
    ret_3m_pct: ex[4] !== undefined && ex[4] !== null && ex[4] !== '' && Number.isFinite(Number(ex[4])) ? Number(ex[4]) : null,
    ret_1y_pct: ex[5] !== undefined && ex[5] !== null && ex[5] !== '' && Number.isFinite(Number(ex[5])) ? Number(ex[5]) : null,
    ret_7d_pct: ex[6] !== undefined && ex[6] !== null && ex[6] !== '' && Number.isFinite(Number(ex[6])) ? Number(ex[6]) : null,
    drawdown_60d_pct: ex[7] !== undefined && ex[7] !== null && ex[7] !== '' && Number.isFinite(Number(ex[7])) ? Number(ex[7]) : null,
    raw: row,
  };
}

export function assetTypeForCross(c) {
  if (c.unit_kind === 'income') {
    return c.provider === 'fund' ? 'money_fund' : 'bank_wealth';
  }
  if (c.unit_kind === 'market' || c.provider === 'tencent') return 'etf';
  return c.provider === 'fund' ? 'fund' : 'bank_wealth';
}

export function crossRowToInstrumentParts(c, existingExtra) {
  if (!c) return null;
  const price_map = {};
  const income_map = {};
  const change_pct_map = {};
  const hasDatedValue = !!c.nav_date && (
    (c.unit_kind === 'income' && c.wanshou !== null) ||
    (c.unit_kind !== 'income' && c.unit_nav !== null)
  );
  if (hasDatedValue && c.nav_date) {
    if (c.unit_kind === 'income') {
      income_map[c.nav_date] = { wanshou: c.wanshou, yield7d_pct: c.yield7d_pct };
    } else {
      price_map[c.nav_date] = c.unit_nav;
    }
  }
  const dataTier = hasDatedValue ? 'cross_section' : 'directory_only';
  return {
    provider_key: c.provider_key,
    name: c.name || (existingExtra && existingExtra.name) || c.code,
    asset_type: assetTypeForCross(c),
    unit_kind: c.unit_kind === 'market' ? 'market' : c.unit_kind,
    currency: (existingExtra && existingExtra.currency) || 'CNY',
    price_map,
    income_map,
    change_pct_map,
    manager_org: c.manager_short || (existingExtra && existingExtra.manager_org) || '',
    channel_org: (existingExtra && existingExtra.channel_org) || '',
    share_code: c.code,
    fund_code: c.provider === 'fund' ? c.code : '',
    risk_level: c.risk_level || '',
    open_status: c.open_status || 'unknown',
    data_tier: dataTier,
    as_of_cross: hasDatedValue ? c.nav_date : '',
    term_text: c.term_text || '',
    min_buy: c.min_buy !== undefined ? c.min_buy : null,
    ret_7d_pct: c.ret_7d_pct !== undefined ? c.ret_7d_pct : null,
    ret_1m_pct: c.ret_1m_pct !== undefined ? c.ret_1m_pct : null,
    ret_3m_pct: c.ret_3m_pct !== undefined ? c.ret_3m_pct : null,
    ret_1y_pct: c.ret_1y_pct !== undefined ? c.ret_1y_pct : null,
    cross_info: {
      ret_7d_pct: c.ret_7d_pct, ret_1m_pct: c.ret_1m_pct, ret_3m_pct: c.ret_3m_pct, ret_1y_pct: c.ret_1y_pct,
      min_buy: c.min_buy, term_text: c.term_text, reg_code: c.reg_code, yield7d_pct: c.yield7d_pct, wanshou: c.wanshou, unit_nav: c.unit_nav,
    },
  };
}
