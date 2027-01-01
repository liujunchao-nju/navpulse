// 纯 JS 指标展示与区间口径工具：不依赖 Vue / DOM，runtime、marketStore、视图与 Node 单测共用。

export const INTERVAL_OPTIONS = [
  { value: '7d', label: '7日年化' },
  { value: '1m', label: '近1月' },
  { value: '3m', label: '近3月' },
  { value: '1y', label: '近1年' },
];

export const INTERVAL_SORT_MAP = {
  '7d': 'yield7d',
  '1m': 'ret1m',
  '3m': 'ret3m',
  '1y': 'ret1y',
};

const RANGE_LABEL = {
  '7d': '近7日',
  '1m': '近1月',
  '3m': '近3月',
  '1y': '近1年',
};

const RANGE_FIELD = {
  '7d': 'ret_7d_pct',
  '1m': 'ret_1m_pct',
  '3m': 'ret_3m_pct',
  '1y': 'ret_1y_pct',
};

export function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'string' && v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function isIncomeItem(item) {
  return ((item && item.unit_kind) || (item && item.metrics && item.metrics.unit_kind) || '') === 'income';
}

export function isFundItem(item) {
  if (!item) return false;
  const prov = item.provider || (item.provider_key ? String(item.provider_key).split(':')[0] : '');
  const pk = item.provider_key || item.key || item.ref || '';
  return prov === 'fund' || String(pk).startsWith('fund:') || item.candidate_type === 'fund' || item.asset_type === 'fund' || item.asset_type === 'money_fund';
}

function crossInfo(item) {
  return (item && (item.cross_info || item.ci)) || {};
}

function pickField(item, field) {
  if (!item) return null;
  const m = item.metrics || {};
  const ci = crossInfo(item);
  const v = item[field] !== undefined && item[field] !== null ? item[field]
    : m[field] !== undefined && m[field] !== null ? m[field]
      : ci[field] !== undefined && ci[field] !== null ? ci[field] : null;
  return numOrNull(v);
}

export function getUnitNav(item) {
  if (!item) return null;
  const direct = numOrNull(item.unit_nav);
  if (direct !== null) return direct;
  const latest = numOrNull(item.latest_nav);
  if (latest !== null) return latest;
  const m = numOrNull(item.metrics && item.metrics.unit_nav);
  if (m !== null) return m;
  return pickField(item, 'unit_nav');
}

export function getWanshou(item) {
  return pickField(item, 'wanshou');
}

export function getOfficial7d(item) {
  return pickField(item, 'yield7d_pct');
}

export function intervalLabel(item, interval = '7d') {
  const iv = RANGE_FIELD[interval] ? interval : '7d';
  if (isIncomeItem(item)) {
    if (iv === '7d') return '7日年化';
    return (RANGE_LABEL[iv] || '近7日') + '折算';
  }
  if (iv === '7d') {
    const r7 = pickField(item, 'ret_7d_pct');
    if (r7 === null && getOfficial7d(item) !== null) return '7日年化';
    return '近7日折算';
  }
  const short = RANGE_LABEL[iv] || '近7日';
  return isFundItem(item) ? short + '涨跌' : short + '折算';
}

export function getIntervalValue(item, interval = '7d') {
  const iv = RANGE_FIELD[interval] ? interval : '7d';
  if (isIncomeItem(item) && iv === '7d') {
    const y = getOfficial7d(item);
    return y !== null ? y : pickField(item, 'ret_7d_pct');
  }
  const v = pickField(item, RANGE_FIELD[iv]);
  if (iv === '7d' && v === null) return getOfficial7d(item);
  return v;
}

// 判断当前展示值的口径类型：official_7d（现金类官方7日年化）/ annualized（历史净值折算年化）/ change（基金区间涨跌）
export function intervalCaliber(item, interval = '7d') {
  const iv = RANGE_FIELD[interval] ? interval : '7d';
  if (isIncomeItem(item) && iv === '7d') return 'official_7d';
  if (iv === '7d') {
    const r7 = pickField(item, 'ret_7d_pct');
    if (r7 === null && getOfficial7d(item) !== null) return 'official_7d';
    return 'annualized';
  }
  return isFundItem(item) ? 'change' : 'annualized';
}

export function getYield7SortValue(item) {
  if (isIncomeItem(item)) {
    const y = getOfficial7d(item);
    return y !== null ? y : pickField(item, 'ret_7d_pct');
  }
  const r7 = pickField(item, 'ret_7d_pct');
  return r7 !== null ? r7 : getOfficial7d(item);
}

export function getSortValue(item, sortBy = 'date') {
  const raw = String(sortBy || 'date');
  const base = raw.endsWith('_asc') ? raw.slice(0, -4) : raw;
  const canonical = base === 'y7' || base === 'y7_desc' || base === 'y7_asc' ? 'yield7d'
    : base === 'wanshou_desc' ? 'wanshou'
      : base === 'nav_desc' || base === 'nav' ? 'unit_nav'
        : base === 'ret_1m' ? 'ret1m'
          : base === 'ret_3m' ? 'ret3m'
            : base === 'ret_1y' ? 'ret1y'
              : base === 'ret_7d' ? 'ret7d' : base;
  if (canonical === 'yield7d' || canonical === 'ret7d') return getYield7SortValue(item);
  if (canonical === 'ret1m') return pickField(item, 'ret_1m_pct');
  if (canonical === 'ret3m') return pickField(item, 'ret_3m_pct');
  if (canonical === 'ret1y') return pickField(item, 'ret_1y_pct');
  if (canonical === 'wanshou') return getWanshou(item);
  if (canonical === 'unit_nav') return getUnitNav(item);
  if (canonical === 'date') {
    const d = (item && (item.nav_date || item.navDate || (item.metrics && item.metrics.as_of) || crossInfo(item).nav_date)) || '';
    return d ? String(d).slice(0, 10) : '';
  }
  if (canonical === 'code') return String((item && (item.code_label || item.share_code || item.code)) || '');
  if (canonical === 'name') return String((item && (item.title || item.name)) || '');
  return null;
}

export function fmtPct(v, digits = 2) {
  const n = numOrNull(v);
  return n === null ? '—' : n.toFixed(digits) + '%';
}

export function fmtPrice(v, digits = 4) {
  const n = numOrNull(v);
  return n === null ? '—' : n.toFixed(digits);
}

export function fmtMinBuy(v) {
  const n = numOrNull(v);
  if (n === null) return '';
  if (n >= 10000 && n % 10000 === 0) return (n / 10000) + '万元起购';
  return Number(n.toFixed(2)) + '元起购';
}

export function fmtMinBuyText(v) {
  return fmtMinBuy(v) || '—';
}

export function safeDrawdownPct(metrics, seriesLength) {
  if (!metrics) return null;
  if (seriesLength !== undefined && seriesLength !== null && Number(seriesLength) < 2) return null;
  if ((seriesLength === undefined || seriesLength === null) && metrics.point_count !== undefined && Number(metrics.point_count) < 2) return null;
  return numOrNull(metrics.drawdown_60d_pct);
}

export function fmtDrawdown(metrics, seriesLength) {
  const v = safeDrawdownPct(metrics, seriesLength);
  return v === null ? '—' : v.toFixed(2) + '%';
}

export function pickerItemMetrics(item, interval = '7d') {
  const iv = RANGE_FIELD[interval] ? interval : '7d';
  const income = isIncomeItem(item);
  const primaryLabel = income ? '万份收益' : '单位净值';
  const primaryText = income ? fmtPrice(getWanshou(item), 4) : fmtPrice(getUnitNav(item), 4);
  const subIv = iv;
  const subLabel = intervalLabel(item, subIv);
  const subValue = getIntervalValue(item, subIv);
  const ci = crossInfo(item);
  const termText = (item && (item.term_text || ci.term_text)) || '';
  const minBuyRaw = item && item.min_buy !== undefined && item.min_buy !== null ? item.min_buy : ci.min_buy;
  return {
    primaryLabel,
    primaryValue: income ? getWanshou(item) : getUnitNav(item),
    primaryText,
    secondaryLabel: subLabel,
    secondaryValue: subValue,
    secondaryText: fmtPct(subValue, 2),
    caliber: intervalCaliber(item, subIv),
    termText: termText || '',
    minBuy: numOrNull(minBuyRaw),
    minBuyText: fmtMinBuy(minBuyRaw),
    riskLevel: (item && item.risk_level) || '',
  };
}

export function caliberSummary(item) {
  if (isIncomeItem(item)) return '现金管理类：万份收益 + 7日年化（官方披露或近7日万份复利自算）';
  if (isFundItem(item)) return '公募基金：近7日为折算年化，近1/3月/1年为区间净值涨跌幅（非年化）';
  return '银行理财：近7日/1月/3月/1年为历史净值折算年化（非承诺收益）';
}

export function intervalMetricRows(item, opts = {}) {
  const income = isIncomeItem(item);
  const iws = income ? ['7d'] : ['7d', '1m', '3m', '1y'];
  return iws.map((iv) => {
    const v = getIntervalValue(item, iv);
    const caliber = intervalCaliber(item, iv);
    return {
      key: 'interval_' + iv,
      label: intervalLabel(item, iv),
      value: v,
      text: fmtPct(v, 2),
      caliber,
      hint: caliber === 'change' ? '区间涨跌' : caliber === 'official_7d' ? '官方披露' : '折算年化',
    };
  });
}

export function compareMatrixFor(items = []) {
  const list = Array.isArray(items) ? items : [];
  const rows = [];
  const add = (key, label, fn) => rows.push({ key, label, cells: list.map(fn) });
  add('code', '份额代码', (it) => it.share_code || it.code_label || '—');
  add('mgr', '管理人', (it) => it.manager_short || it.manager_org || it.subtitle || '—');
  add('kind', '计量方式', (it) => (isIncomeItem(it) ? '万份收益型' : '单位净值型'));
  add('risk', '风险等级', (it) => it.risk_level || '—');
  add('term', '期限', (it) => pickerItemMetrics(it).termText || '—');
  add('min_buy', '起购额', (it) => fmtMinBuyText(pickerItemMetrics(it).minBuy));
  add('open', '当前开放状态', (it) => it.open_label || it.open_status || '—');
  add('tier', '数据更新能力', (it) => it.data_tier_label || it.data_tier || '—');
  add('wanshou', '最新万份收益', (it) => (isIncomeItem(it) ? fmtPrice(getWanshou(it), 4) : '—'));
  add('y7', '官方 7 日年化', (it) => fmtPct(getOfficial7d(it)));
  add('self_y7', '自算 7 日复利年化', (it) => {
    const m = it.metrics || {};
    const v = it.calc_yield7d_compound_pct !== undefined && it.calc_yield7d_compound_pct !== null ? it.calc_yield7d_compound_pct : (m.calc_yield7d_compound_pct !== undefined ? m.calc_yield7d_compound_pct : m.self_compounded_7d_pct);
    return fmtPct(v);
  });
  add('avg_w', '近 7 日平均万份收益', (it) => { const m = it.metrics || {}; const v = it.avg7_wanshou !== undefined ? it.avg7_wanshou : m.avg7_wanshou; return v === null || v === undefined ? '—' : Number(v).toFixed(4); });
  add('iv_7d', '近 7 日区间指标', (it) => fmtPct(getIntervalValue(it, '7d')));
  add('iv_1m', '近 1 月区间指标', (it) => fmtPct(getIntervalValue(it, '1m')));
  add('iv_3m', '近 3 月区间指标', (it) => fmtPct(getIntervalValue(it, '3m')));
  add('iv_1y', '近 1 年区间指标', (it) => fmtPct(getIntervalValue(it, '1y')));
  add('caliber', '区间指标口径', (it) => caliberSummary(it));
  add('nav', '单位净值', (it) => (isIncomeItem(it) ? '—' : fmtPrice(getUnitNav(it), 4)));
  add('dd', '近 60 日最大回撤', (it) => {
    const m = it.metrics || it;
    const len = Array.isArray(it.series) ? it.series.length : (it.series_count !== undefined ? it.series_count : undefined);
    return fmtDrawdown(m, len);
  });
  add('date', '最新净值日期', (it) => it.nav_date || (it.metrics && it.metrics.as_of) || '—');
  add('idx', '跟踪指数', (it) => it.track_index_name || (it.metrics && it.metrics.track_index_name) || '—');
  return rows;
}
