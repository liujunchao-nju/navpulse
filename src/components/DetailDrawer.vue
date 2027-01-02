<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import { useApp } from '../runtime/useApp.js';
import AppIcon from './AppIcon.vue';
import LazyEChart from './LazyEChart.vue';
import SegmentedControl from './SegmentedControl.vue';
import { tierInfo, openStatusInfo, assetLabel, trendClass } from './utils.js';
import {
  pickerItemMetrics, intervalMetricRows, caliberSummary, safeDrawdownPct, fmtDrawdown,
  fmtDrawdownMoney, riskLabelWithHint, riskCaution,
} from '../data/metricPresentation.js';
import { useDismissGesture } from '../composables/useDismissGesture.js';

const app = useApp();
const d = computed(() => app.state.detail);
const inst = computed(() => d.value.instrument || {});
const isIncome = computed(() => (inst.value.unit_kind || '') === 'income');
const tier = computed(() => tierInfo(d.value.data_tier || inst.value.data_tier));
const openSt = computed(() => openStatusInfo(inst.value.open_status));
const watched = computed(() => app.state.watchlist.indexOf(d.value.key) >= 0);
const comparing = computed(() => app.state.compare.keys.indexOf(d.value.key) >= 0);

const isHeld = computed(() => {
  const key = d.value.key;
  if (!key) return false;
  const lists = [
    app.state.overview && app.state.overview.positions,
    app.state.holdings,
    app.state.positions,
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const p of list) {
      if (!p) continue;
      if (!(p.provider_key === key || p.instrument_id === key || p.ref === key)) continue;
      if (p.shares !== undefined && p.shares !== null && Number(p.shares) <= 1e-6 && Number(p.market_value || 0) <= 0.01) continue;
      return true;
    }
  }
  return false;
});

const productCode = computed(() => {
  const it = inst.value || {};
  return it.share_code || it.code_label || it.fund_code || it.code || (d.value.key ? (d.value.key.split(':')[1] || d.value.key) : '');
});

const asideRef = ref(null);
const isMobileViewport = ref(typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 640px)').matches : false);
let mqMobile = null;
function syncMobile(e) { isMobileViewport.value = e && e.matches !== undefined ? e.matches : window.innerWidth <= 640; }

useDismissGesture({
  target: asideRef,
  panel: asideRef,
  handleSelector: '.drawer-head, .drawer-grabber',
  enabled: isMobileViewport,
  busy: computed(() => !!app.state.modal.busy),
  onClose: () => app.closeDetail(),
});

const pm = computed(() => pickerItemMetrics(inst.value, '7d'));
const ivRows = computed(() => intervalMetricRows(inst.value));
const caliberText = computed(() => caliberSummary(inst.value));
const selfCalcBasisText = computed(() => {
  if (isIncome.value) return '官方披露的 7 日年化优先；未披露官方值时，按近 7 日万份收益复利自算/估算年化，仅作参考';
  if (inst.value.provider === 'fund' || String(d.value.key || '').startsWith('fund:')) return '按公开单位净值首尾点计算区间涨跌幅（非年化），不含分红再投资差异时以平台累计净值口径为准';
  return '按公开历史净值区间涨跌幅折算为年化（自算/估算），并非银行承诺或保证收益';
});
const ivFooterNote = computed(() => {
  if (isIncome.value) return '来源：公开披露的万份收益与 7 日年化；未披露官方 7 日年化时回退自算/估算。历史数据不代表未来收益。';
  if (inst.value.provider === 'fund' || String(d.value.key || '').startsWith('fund:')) return '来源：管理人公开净值计算的实际区间涨跌幅（非年化）。历史业绩不代表未来表现，不构成收益承诺。';
  return '来源：公开净值自算的历史折算年化（非承诺收益）。历史业绩不代表未来表现，不构成收益承诺。';
});

const drawdownInfo = computed(() => {
  const m = d.value.metrics || {};
  const len = Array.isArray(d.value.series) ? d.value.series.length : undefined;
  const v = safeDrawdownPct(m, len);
  if (v === null) return null;
  const money = fmtDrawdownMoney(v, 100000);
  return { text: fmtDrawdown(m, len), moneyText: money ? '≈ ' + money : '' };
});

const keyMetricItems = computed(() => {
  const m = d.value.metrics || {};
  const out = [];
  const push = (label, val, suffix = '', fixed = 2) => {
    if (val !== null && val !== undefined && val !== '' && !Number.isNaN(Number(val))) {
      out.push({ label, val: Number(val).toFixed(fixed) + suffix });
    }
  };
  if (isIncome.value) {
    push('官方 7 日年化', m.yield7d_pct, '%');
    push('自算 7 日复利年化', m.calc_yield7d_compound_pct, '%');
    push('近 7 日均万份收益', m.avg7_wanshou, ' 元', 4);
    push('万份收益', m.wanshou, ' 元', 4);
  } else {
    push('最新单位净值', m.unit_nav, '', 4);
    push('最近一期净值涨跌', m.nav_change_pct, '%');
    if (m.stale_days !== null && m.stale_days !== undefined && Number(m.stale_days) > 0) push('净值未更新天数', m.stale_days, ' 天', 0);
  }
  return out;
});

function cssVar(name, fallback) {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof getComputedStyle !== 'function') return fallback;
  try { return (getComputedStyle(document.documentElement).getPropertyValue(name) || '').trim() || fallback; } catch (e) { return fallback; }
}

const CURVE_WINDOWS = [
  { label: '7天', value: '7d', days: 7, hintLabel: '近 7 天' },
  { label: '30天', value: '30d', days: 30, hintLabel: '近 30 天' },
  { label: '近1年', value: '1y', days: 366, hintLabel: '近 1 年' },
  { label: '近3年', value: '3y', days: 1096, hintLabel: '近 3 年' },
  { label: '全部', value: 'all', days: Infinity, hintLabel: '全部历史' },
];
const curveWindow = ref('1y');
const curveViewMode = ref('pct');
const curveModeOptions = [
  { label: '累计涨跌 %', value: 'pct' },
  { label: '单位净值', value: 'nav' },
];
const isPctView = computed(() => !isIncome.value && curveViewMode.value === 'pct');
const hasEnoughCurve = computed(() => Array.isArray(d.value.series) && d.value.series.length >= 5);
const curveTitleText = computed(() => {
  if (isIncome.value) return '万份收益走势（元 / 每万份）';
  return isPctView.value ? '区间累计涨跌走势（以窗口起点为 0%，非年化）' : '单位净值走势';
});

function dateToUtcMs(s) {
  const m = String(s || '').slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

const validCurveRows = computed(() => {
  const arr = Array.isArray(d.value.series) ? d.value.series : [];
  return arr.filter((r) => {
    if (!r || !Number.isFinite(dateToUtcMs(r.date))) return false;
    const v = isIncome.value ? (r.wanshou ?? r.value) : (r.unit_nav ?? r.nav ?? r.value);
    return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
  });
});

const curveSpanDays = computed(() => {
  const all = validCurveRows.value;
  if (all.length < 2) return 0;
  return Math.max(0, (dateToUtcMs(all[all.length - 1].date) - dateToUtcMs(all[0].date)) / 86400000);
});

const curveWindowOptions = computed(() => {
  const span = curveSpanDays.value;
  const opts = CURVE_WINDOWS.slice(0, 3);
  if (span > 1150) opts.push(CURVE_WINDOWS[3], CURVE_WINDOWS[4]);
  else if (span > 400) opts.push(CURVE_WINDOWS[4]);
  return opts.map((w) => ({ label: w.label, value: w.value }));
});

watch(curveWindowOptions, (opts) => {
  if (!opts.some((o) => o.value === curveWindow.value)) {
    curveWindow.value = '1y';
  }
});

watch(() => d.value.key, () => {
  curveWindow.value = '1y';
  curveViewMode.value = 'pct';
});

const windowedCurve = computed(() => {
  const all = validCurveRows.value;
  if (!all.length) return { rows: [], hint: '', spanDays: 0 };
  const avail = curveWindowOptions.value;
  const effVal = avail.some((o) => o.value === curveWindow.value) ? curveWindow.value : '1y';
  const cfg = CURVE_WINDOWS.find((w) => w.value === effVal) || CURVE_WINDOWS[2];
  const endMs = dateToUtcMs(all[all.length - 1].date);
  const shortSpanOn1y = cfg.value === '1y' && curveSpanDays.value < 365;
  let rows = (cfg.days === Infinity || shortSpanOn1y)
    ? all
    : all.filter((r) => {
      const diffDays = (endMs - dateToUtcMs(r.date)) / 86400000;
      return diffDays >= 0 && diffDays <= cfg.days;
    });
  let usedFallback = false;
  if (cfg.value === '7d' && rows.length < 2 && all.length >= 2) {
    rows = all.slice(-Math.min(5, all.length));
    usedFallback = true;
  }
  const spanDays = rows.length >= 2
    ? Math.max(0, (dateToUtcMs(rows[rows.length - 1].date) - dateToUtcMs(rows[0].date)) / 86400000)
    : 0;
  const hint = usedFallback
    ? `近 7 天披露点不足 2 个 · 展示最近 ${rows.length} 个披露点`
    : (shortSpanOn1y
      ? `总跨度不足 1 年 · 展示全部 ${rows.length} 个披露点`
      : `${cfg.hintLabel} · ${rows.length} 个披露点`);
  return { rows, hint, spanDays };
});
const windowedSeries = computed(() => windowedCurve.value.rows);
const windowedCurveHint = computed(() => windowedCurve.value.hint);

const chartOption = computed(() => {
  const theme = app.state.theme; // 依赖主题触发曲线配色重算
  const dark = theme === 'dark';
  const rows = windowedSeries.value;
  const showYear = windowedCurve.value.spanDays > 366;
  const dates = rows.map((r) => String(r.date || '').slice(showYear ? 2 : 5));
  const rawVals = rows.map((r) => {
    if (isIncome.value) return Number(r.wanshou ?? r.value ?? 0);
    return Number(r.unit_nav ?? r.nav ?? r.value ?? 0);
  });
  const pctMode = isPctView.value;
  const v0 = rawVals.length && rawVals[0] > 0 ? rawVals[0] : null;
  let vals = rawVals;
  if (pctMode && v0 !== null) {
    // 优先使用官方复权 change_pct 链式累计（防止基金除息日单位净值跳降误显暴跌），缺失时回退净值比
    let eq = 1;
    vals = rows.map((r, i) => {
      if (i === 0) return 0;
      const chg = r && r.change_pct !== null && r.change_pct !== undefined && r.change_pct !== '' ? Number(r.change_pct) : NaN;
      if (Number.isFinite(chg) && chg > -99 && chg < 200) {
        eq *= (1 + chg / 100);
      } else if (rawVals[i - 1] > 0 && rawVals[i] > 0) {
        eq *= (rawVals[i] / rawVals[i - 1]);
      }
      return Number(((eq - 1) * 100).toFixed(4));
    });
  }
  const name = isIncome.value ? '万份收益（元）' : (pctMode ? '区间累计涨跌（%）' : '单位净值');
  const color = isIncome.value ? (dark ? '#EB6A5E' : '#C8372D') : cssVar('--accent', dark ? '#8AB8F5' : '#1E3A5F');
  const areaColor = isIncome.value ? (dark ? 'rgba(235,106,94,0.12)' : 'rgba(200,55,45,0.08)') : cssVar('--primary-soft', dark ? 'rgba(138,184,245,0.13)' : 'rgba(30,58,95,0.08)');
  const fmtVal = (v) => {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    if (pctMode) return (Number(v) > 0 ? '+' : '') + Number(v).toFixed(2) + '%';
    return Number(v).toFixed(isIncome.value ? 2 : 4);
  };
  return {
    tooltip: { trigger: 'axis', valueFormatter: fmtVal },
    xAxis: { type: 'category', data: dates, boundaryGap: false },
    yAxis: { type: 'value', scale: true, axisLabel: { formatter: fmtVal } },
    series: [{
      name, type: 'line', data: vals, smooth: true,
      symbol: rows.length <= 1 ? 'circle' : 'none', symbolSize: 8,
      lineStyle: { width: 2.2, color }, itemStyle: { color }, areaStyle: { color: areaColor },
    }],
  };
});

const codeCopied = ref(false);
const subscribingCurve = ref(false);
let copyTimer = null;

function openTx() {
  app.openTxModal({ provider_key: d.value.key, title: inst.value.name, unit_kind: inst.value.unit_kind || 'nav', asset_type: inst.value.asset_type });
}
function openManual() {
  app.openManualNavModal(d.value.key);
  app.state.manualNavDraft._unitKind = inst.value.unit_kind || 'nav';
  app.state.manualNavDraft._name = inst.value.name || d.value.key;
}

function onWatchPrimary() {
  if (watched.value) {
    app.toast('info', '该产品已在你的自选中，可在「选品 · 我的自选」查看');
    return;
  }
  app.toggleWatch(d.value.key);
}

async function copyProductCode() {
  const code = String(productCode.value || '').trim();
  if (!code) {
    app.toast('info', '该产品暂未披露可复制的产品代码');
    return;
  }
  const msg = '已复制代码，可直接去银行 App / 支付宝搜索';
  let ok = false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(code);
      ok = true;
    }
  } catch (e) { ok = false; }
  if (!ok && typeof document !== 'undefined' && typeof document.createElement === 'function') {
    try {
      const ta = document.createElement('textarea');
      ta.value = code;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      document.body.removeChild(ta);
    } catch (e) { ok = false; }
  }
  if (ok) {
    codeCopied.value = true;
    if (copyTimer) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { codeCopied.value = false; }, 2200);
    app.toast('ok', msg);
  } else {
    app.toast('info', `代码 ${code}（请长按或手动复制，去银行 App / 支付宝搜索）`, { life: 6000 });
  }
}

async function subscribeCurveLocal() {
  if (subscribingCurve.value) return;
  subscribingCurve.value = true;
  const key = d.value.key;
  try {
    await app.subscribeDetailCurve();
    if (d.value.open && key && d.value.key === key) await app.openDetail(key);
  } catch (e) {
    app.toast('error', '订阅历史曲线失败，请稍后重试');
  } finally {
    subscribingCurve.value = false;
  }
}

onMounted(() => {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    mqMobile = window.matchMedia('(max-width: 640px)');
    if (mqMobile.addEventListener) mqMobile.addEventListener('change', syncMobile);
    else if (mqMobile.addListener) mqMobile.addListener(syncMobile);
  }
});

onBeforeUnmount(() => {
  if (mqMobile) {
    if (mqMobile.removeEventListener) mqMobile.removeEventListener('change', syncMobile);
    else if (mqMobile.removeListener) mqMobile.removeListener(syncMobile);
    mqMobile = null;
  }
  if (copyTimer) { clearTimeout(copyTimer); copyTimer = null; }
});
</script>

<template>
  <transition name="fade">
    <div v-if="d.open" class="drawer-mask" @click="app.closeDetail()" />
  </transition>
  <transition name="drawer">
    <aside v-if="d.open" ref="asideRef" class="detail-drawer" role="dialog" aria-modal="true" aria-label="产品详情">
      <div class="drawer-grabber" aria-hidden="true"><span /></div>
      <div class="drawer-head">
        <div style="min-width:0">
          <div class="eyebrow">产品详情与历史表现</div>
          <h3 class="drawer-title">{{ inst.name || d.key }}</h3>
        </div>
        <button type="button" class="icon-btn" aria-label="关闭详情" @click="app.closeDetail()"><AppIcon name="close" :size="20" /></button>
      </div>

      <div class="drawer-body">
        <div v-if="d.loading" class="drawer-skeleton">
          <div class="sk sk-line w60" />
          <div class="sk sk-line w40" />
          <div class="sk sk-box" />
          <div class="sk sk-line w80" />
        </div>
        <template v-else>
          <div class="tag-row" style="margin-bottom:8px">
            <span class="badge" :class="openSt.cls">{{ openSt.label }}</span>
            <span class="badge" :class="tier.cls">{{ tier.label }}</span>
            <span class="badge b-muted">{{ assetLabel(inst.asset_type) }}</span>
          </div>
          <p class="status-caveat muted xs">能否申购与赎回到账规则以银行 App / 基金平台实时页为准，复制上方代码即可直查。</p>

          <div class="kv-grid buyer-kv-grid">
            <div class="kv">
              <span class="muted">产品代码</span>
              <strong class="mono">{{ productCode || '未披露' }}</strong>
            </div>
            <div class="kv">
              <span class="muted">风险等级</span>
              <strong class="risk-kv-main">{{ inst.risk_level ? riskLabelWithHint(inst.risk_level) : '未披露' }}</strong>
              <span class="muted xs risk-kv-sub">{{ riskCaution(inst.risk_level) }}</span>
            </div>
            <div class="kv">
              <span class="muted">期限</span>
              <span>{{ pm.termText || '未披露' }}</span>
            </div>
            <div class="kv">
              <span class="muted">起购额</span>
              <span>{{ pm.minBuyText || '未披露' }}</span>
            </div>
          </div>

          <!-- 未持有：加自选 + 复制代码为主行动；已持有：记一笔顺手 + 复制代码 -->
          <div v-if="!isHeld" class="btn-row buyer-action-row">
            <button type="button" class="btn btn-primary" data-testid="drawer-primary-watch" @click="onWatchPrimary">
              <AppIcon name="star" :size="14" /> {{ watched ? '已在自选' : '加自选' }}
            </button>
            <button type="button" class="btn btn-soft" data-testid="drawer-copy-code" @click="copyProductCode">
              <AppIcon name="copy" :size="14" /> {{ codeCopied ? '已复制' : '复制代码' }}
            </button>
            <button type="button" class="btn btn-ghost btn-sm" @click="openTx">我已持有，记一笔</button>
            <button type="button" class="btn btn-ghost btn-sm" @click="app.toggleCompare(d.key)">
              <AppIcon name="compare" :size="14" /> {{ comparing ? '移出对比' : '加对比' }}
            </button>
          </div>
          <div v-else class="btn-row buyer-action-row">
            <button type="button" class="btn btn-primary" data-testid="drawer-primary-tx" @click="openTx"><AppIcon name="edit" :size="14" /> 记一笔</button>
            <button type="button" class="btn btn-soft" data-testid="drawer-copy-code-held" @click="copyProductCode">
              <AppIcon name="copy" :size="14" /> {{ codeCopied ? '已复制' : '复制代码' }}
            </button>
            <button type="button" class="btn btn-ghost btn-sm" @click="app.toggleWatch(d.key)">
              <AppIcon name="star" :size="14" /> {{ watched ? '移出自选' : '加自选' }}
            </button>
            <button type="button" class="btn btn-ghost btn-sm" @click="app.toggleCompare(d.key)">
              <AppIcon name="compare" :size="14" /> {{ comparing ? '移出对比' : '加对比' }}
            </button>
          </div>

          <div class="section-block" style="margin-top:18px">
            <div class="card-sub-title">区间指标</div>
            <div class="metrics-grid" style="margin-top:8px">
              <div v-for="r in ivRows" :key="r.key" class="metric-cell">
                <div class="muted small">{{ r.label }} <span class="xs muted">· {{ r.hint }}</span></div>
                <div class="metric-val num" :class="trendClass(r.value)">{{ r.text }}</div>
              </div>
            </div>
            <p class="muted xs" style="margin-top:8px">{{ ivFooterNote }}</p>
          </div>

          <div class="section-block" style="margin-top:18px">
            <div class="curve-head-row">
              <div class="card-sub-title curve-title">{{ curveTitleText }}</div>
              <SegmentedControl v-model="curveWindow" :options="curveWindowOptions" size="sm" aria-label="历史曲线窗口" />
            </div>
            <div v-if="!isIncome" class="curve-mode-row">
              <SegmentedControl v-model="curveViewMode" :options="curveModeOptions" size="sm" aria-label="曲线展示口径" />
            </div>
            <div v-if="windowedCurveHint" class="muted small" style="margin-bottom:8px">{{ windowedCurveHint }}</div>

            <template v-if="!hasEnoughCurve">
              <div class="curve-sparse-note">
                <p class="small">公开历史披露点较少，暂不足以评估长期波动，建议先加自选观察或查看其他披露更全的产品</p>
                <div class="btn-row" style="margin-top:10px">
                  <button type="button" class="btn btn-soft btn-sm" :disabled="subscribingCurve" @click="subscribeCurveLocal">
                    {{ subscribingCurve ? '正在订阅…' : '订阅历史曲线' }}
                  </button>
                </div>
              </div>
            </template>
            <template v-else>
              <LazyEChart v-if="windowedSeries.length" :option="chartOption" :height="230" :eager="true" />
              <div v-else class="empty-mini">该时间窗口内暂无披露点，可切换「全部」或稍后刷新公开数据试试。</div>
            </template>

            <div class="dd-strip">
              <template v-if="drawdownInfo">
                <span class="dd-strip-label muted small">近 60 日最大回撤</span>
                <strong class="num dd-val">{{ drawdownInfo.text }}</strong>
                <span v-if="drawdownInfo.moneyText" class="muted small dd-money">{{ drawdownInfo.moneyText }}</span>
              </template>
              <span v-else class="muted small">近 60 日最大回撤：历史数据不足，不代表没跌过</span>
            </div>
          </div>

          <div class="section-block" style="margin-top:18px" v-if="keyMetricItems.length">
            <div class="card-sub-title">关键指标</div>
            <div class="metrics-grid" style="margin-top:8px">
              <div v-for="m in keyMetricItems" :key="m.label" class="metric-cell">
                <div class="muted small">{{ m.label }}</div>
                <div class="metric-val num">{{ m.val }}</div>
              </div>
            </div>
          </div>

          <details class="archive-details">
            <summary class="archive-summary">
              <span>产品档案与口径说明</span>
              <AppIcon name="chevronDown" :size="15" class="muted archive-chevron" />
            </summary>
            <div class="archive-body">
              <div class="kv-rows">
                <div class="kv"><span class="muted">收益口径</span><span>{{ isIncome ? '万份收益型（现金管理类）' : '单位净值型（按净值变动计算）' }}</span></div>
                <div class="kv"><span class="muted">登记编码</span><span class="mono">{{ inst.reg_code || '未披露' }}</span></div>
                <div class="kv"><span class="muted">管理人</span><span>{{ inst.manager_org || (inst.cross_info && inst.cross_info.manager) || '未披露' }}</span></div>
                <div class="kv archive-kv-block"><span class="muted">自算依据</span><span class="archive-calc-text">{{ selfCalcBasisText }}</span></div>
              </div>
              <p class="muted xs" style="margin-top:8px">{{ caliberText }}</p>
              <p v-if="inst.cross_info && inst.cross_info.alias_note" class="muted xs" style="margin-top:6px">{{ inst.cross_info.alias_note }}</p>
              <div class="btn-row" style="margin-top:12px">
                <button type="button" class="btn btn-ghost btn-sm" @click="openManual"><AppIcon name="upload" :size="14" /> 补录净值</button>
              </div>
            </div>
          </details>

          <div class="notice-note" style="margin-top:16px">
            归属日说明：<strong>{{ (d.metrics && d.metrics.as_of) || '以银行 App / 平台披露为准' }}</strong>。非每日披露的产品只在披露日更新净值，日期停在几天前属正常现象。
          </div>
        </template>
      </div>
    </aside>
  </transition>
</template>

<style scoped>
.drawer-mask { position: fixed; inset: 0; background: var(--mask-bg); backdrop-filter: blur(3px); z-index: 900; }
.status-caveat { margin: 0 0 10px; line-height: 1.5; }
.buyer-kv-grid { gap: 12px 14px; }
.risk-kv-main { font-size: 13px; font-weight: 650; color: var(--text); }
.risk-kv-sub { line-height: 1.35; }
.buyer-action-row { margin-top: 14px; }
.curve-head-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-bottom: 6px; }
.curve-title { margin-bottom: 0; }
.curve-mode-row { display: flex; align-items: center; justify-content: flex-end; margin: 4px 0 8px; }
.curve-sparse-note { padding: 14px; border-radius: 12px; background: var(--surface-2); border: 1px dashed var(--border-strong, var(--border)); line-height: 1.6; color: var(--text-secondary); }
.dd-strip { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px 10px; margin-top: 12px; padding: 10px 12px; border-radius: 10px; background: var(--surface-2); line-height: 1.5; }
.dd-val { font-size: 15px; font-weight: 700; }
.dd-money { font-size: 12px; }
.archive-details { margin-top: 16px; padding: 10px 12px; border-radius: 12px; background: var(--surface-2); border: 1px solid var(--border); }
.archive-summary { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12.5px; font-weight: 600; color: var(--text-secondary); cursor: pointer; list-style: none; user-select: none; }
.archive-summary::-webkit-details-marker { display: none; }
.archive-chevron { transition: transform 220ms var(--ease-spring, cubic-bezier(0.32, 0.72, 0, 1)); }
.archive-details[open] .archive-chevron { transform: rotate(180deg); }
.archive-body { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border); }
.archive-kv-block { flex-direction: column; align-items: flex-start; gap: 3px; }
.archive-calc-text { font-size: 12px; line-height: 1.5; color: var(--text-secondary); }
.drawer-skeleton { display: grid; gap: 14px; padding-top: 8px; }
.sk { border-radius: 8px; background: var(--skeleton-bg); animation: skPulse 1.2s ease-in-out infinite; }
.sk-line { height: 18px; } .sk-box { height: 230px; }
.w40 { width: 40%; } .w60 { width: 60%; } .w80 { width: 80%; }
@keyframes skPulse { 50% { opacity: 0.55; } }
@media (prefers-reduced-motion: reduce) {
  .sk { animation: none; }
  .archive-chevron { transition: none; }
}
</style>
