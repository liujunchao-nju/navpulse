// Shared display helpers (pure functions, no runtime mutation)
export function fmtNum(v, digits = 2) {
  if (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) return '—';
  return Number(v).toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function fmtMoney(v, digits = 2) {
  const n = Number(v || 0);
  return n.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function fmtSigned(v, digits = 2) {
  if (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) return '—';
  const n = Number(v);
  const abs = Math.abs(n).toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return (n > 0 ? '+' : n < 0 ? '-' : '') + abs;
}

export function trendClass(v) {
  const n = Number(v || 0);
  if (!v && v !== 0) return 'muted';
  if (Math.abs(n) < 1e-9) return 'muted';
  return n > 0 ? 'up' : 'down';
}

export function tierInfo(tier) {
  if (tier === 'full_series') return { label: '曲线自动更新', cls: 'b-ok' };
  if (tier === 'cross_section') return { label: '截面自动更新', cls: 'b-blue' };
  if (tier === 'directory_only') return { label: '仅目录·订阅曲线', cls: 'b-muted' };
  if (tier === 'manual') return { label: '手动维护', cls: 'b-muted' };
  return { label: tier || '公开数据', cls: 'b-muted' };
}

export function openStatusInfo(s) {
  if (s === 'open') return { label: '在售/开放中', cls: 'b-ok' };
  if (s === 'unopen') return { label: '未开放', cls: 'b-muted' };
  if (s === 'closed') return { label: '非在售/历史', cls: 'b-warn' };
  return { label: '以披露为准', cls: 'b-muted' };
}

export function sideInfo(side) {
  if (side === 'BUY') return { label: '买入', short: '买', cls: 'b-up' };
  if (side === 'SELL') return { label: '卖出', short: '卖', cls: 'b-blue' };
  if (side === 'DIVIDEND') return { label: '分红', short: '分红', cls: 'b-warn' };
  return { label: side || '—', short: side || '—', cls: 'b-muted' };
}

export function txStatusInfo(st) {
  if (st === 'confirmed') return { label: '已确认', cls: 'b-ok' };
  if (st === 'pending') return { label: '待确认', cls: 'b-warn' };
  if (st === 'cancelled') return { label: '已取消', cls: 'b-muted' };
  return { label: st || '—', cls: 'b-muted' };
}

const ASSET_LABELS = { bank_wealth: '银行理财', fund: '公募基金', money_fund: '现金管理', etf: '场内 ETF', stock: '股票', reverse_repo: '逆回购', fixed_deposit: '定期存款', manual: '其他资产' };
export function assetLabel(k) { return ASSET_LABELS[k] || k || '其他资产'; }

export const RULE_METRICS = [
  { value: 'yield7d_pct', label: '7日年化收益率 (%)' },
  { value: 'wanshou', label: '每万份收益 (元)' },
  { value: 'wanshou_avg7_chg_pct', label: '万份收益周均变化 (%)' },
  { value: 'holding_pnl_pct', label: '持仓浮动收益率 (%)' },
  { value: 'nav_stale_days', label: '净值未更新天数' },
];

export function metricLabel(m) {
  const f = RULE_METRICS.find((x) => x.value === m);
  return f ? f.label : (m || '指标');
}

export const RULE_OPERATORS = [
  { value: 'lt', label: '低于（<）' },
  { value: 'gt', label: '高于（>）' },
  { value: 'lte', label: '不高于（≤）' },
  { value: 'gte', label: '不低于（≥）' },
];

export function operatorLabel(op) {
  const f = RULE_OPERATORS.find((x) => x.value === op);
  return f ? f.label : (op || '—');
}

export function shortMd(dateStr) {
  const s = String(dateStr || '');
  const m = s.match(/(\d{2})-(\d{2})$/);
  return m ? `${m[1]}-${m[2]}` : (s || '—');
}

export function fmtTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  } catch (e) { return String(iso); }
}
