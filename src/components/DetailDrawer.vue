<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import { useApp } from '../runtime/useApp.js';
import AppIcon from './AppIcon.vue';
import LazyEChart from './LazyEChart.vue';
import SegmentedControl from './SegmentedControl.vue';
import { tierInfo, openStatusInfo, assetLabel, trendClass } from './utils.js';
import { fmtDrawdown, pickerItemMetrics, intervalMetricRows, caliberSummary, fmtMinBuyText } from '../data/metricPresentation.js';
import { useDismissGesture } from '../composables/useDismissGesture.js';

const app = useApp();
const d = computed(() => app.state.detail);
const inst = computed(() => d.value.instrument || {});
const isIncome = computed(() => (inst.value.unit_kind || '') === 'income');
const tier = computed(() => tierInfo(d.value.data_tier || inst.value.data_tier));
const openSt = computed(() => openStatusInfo(inst.value.open_status));
const watched = computed(() => app.state.watchlist.indexOf(d.value.key) >= 0);
const comparing = computed(() => app.state.compare.keys.indexOf(d.value.key) >= 0);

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

const metricItems = computed(() => {
  const m = d.value.metrics || {};
  const out = [];
  const push = (label, val, suffix = '', fixed = 2) => { if (val !== null && val !== undefined && val !== '' && !Number.isNaN(Number(val))) out.push({ label, val: Number(val).toFixed(fixed) + suffix }); };
  push('官方 7 日年化', m.yield7d_pct, '%');
  push('自算 7 日复利年化', m.calc_yield7d_compound_pct, '%');
  push('近 7 日均万份收益', m.avg7_wanshou, ' 元', 4);
  push('单位净值', m.unit_nav, '', 4);
  push('万份收益', m.wanshou, ' 元', 4);
  push('净值未更新天数', m.stale_days, ' 天', 0);
  out.push({ label: '近 60 日最大回撤', val: fmtDrawdown(m, Array.isArray(d.value.series) ? d.value.series.length : undefined) });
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
const curveWindow = ref('30d');
const hasEnoughCurve = computed(() => Array.isArray(d.value.series) && d.value.series.length >= 7);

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

const windowedCurve = computed(() => {
  const all = validCurveRows.value;
  if (!all.length) return { rows: [], hint: '', spanDays: 0 };
  const avail = curveWindowOptions.value;
  const effVal = avail.some((o) => o.value === curveWindow.value) ? curveWindow.value : '1y';
  const cfg = CURVE_WINDOWS.find((w) => w.value === effVal) || CURVE_WINDOWS[1];
  const endMs = dateToUtcMs(all[all.length - 1].date);
  let rows = cfg.days === Infinity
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
    : `${cfg.hintLabel} · ${rows.length} 个披露点`;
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
  const vals = rows.map((r) => {
    if (isIncome.value) return Number(r.wanshou ?? r.value ?? 0);
    return Number(r.unit_nav ?? r.nav ?? r.value ?? 0);
  });
  const name = isIncome.value ? '万份收益（元）' : '单位净值';
  const color = isIncome.value ? (dark ? '#EB6A5E' : '#C8372D') : cssVar('--accent', dark ? '#8AB8F5' : '#1E3A5F');
  const areaColor = isIncome.value ? (dark ? 'rgba(235,106,94,0.12)' : 'rgba(200,55,45,0.08)') : cssVar('--primary-soft', dark ? 'rgba(138,184,245,0.13)' : 'rgba(30,58,95,0.08)');
  return {
    tooltip: { trigger: 'axis', valueFormatter: (v) => (v === null || v === undefined ? '—' : Number(v).toFixed(4)) },
    xAxis: { type: 'category', data: dates, boundaryGap: false },
    yAxis: { type: 'value', scale: true, axisLabel: { formatter: (v) => Number(v).toFixed(isIncome.value ? 2 : 4) } },
    series: [{
      name, type: 'line', data: vals, smooth: true,
      symbol: rows.length <= 1 ? 'circle' : 'none', symbolSize: 8,
      lineStyle: { width: 2.2, color }, itemStyle: { color }, areaStyle: { color: areaColor },
    }],
  };
});

function openTx() {
  app.openTxModal({ provider_key: d.value.key, title: inst.value.name, unit_kind: inst.value.unit_kind || 'nav', asset_type: inst.value.asset_type });
}
function openManual() {
  app.openManualNavModal(d.value.key);
  app.state.manualNavDraft._unitKind = inst.value.unit_kind || 'nav';
  app.state.manualNavDraft._name = inst.value.name || d.value.key;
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
          <div class="eyebrow">产品档案与净值曲线</div>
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
          <div class="tag-row" style="margin-bottom:12px">
            <span v-if="inst.risk_level" class="badge b-muted">{{ inst.risk_level }}</span>
            <span class="badge" :class="openSt.cls">{{ openSt.label }}</span>
            <span class="badge" :class="tier.cls">{{ tier.label }}</span>
          </div>

          <div class="kv-grid">
            <div class="kv"><span class="muted">份额/产品代码</span><strong class="mono">{{ inst.share_code || inst.fund_code || (d.key.split(':')[1] || d.key) }}</strong></div>
            <div class="kv"><span class="muted">管理人</span><span>{{ inst.manager_org || (inst.cross_info && inst.cross_info.manager) || '—' }}</span></div>
            <div class="kv"><span class="muted">资产类别</span><span>{{ assetLabel(inst.asset_type) }}</span></div>
            <div class="kv"><span class="muted">收益口径</span><span>{{ isIncome ? '万份收益型（现金类）' : '单位净值型（净值差）' }}</span></div>
            <div class="kv"><span class="muted">期限</span><span>{{ pm.termText || '—' }}</span></div>
            <div class="kv"><span class="muted">起购额</span><span>{{ fmtMinBuyText(pm.minBuy) }}</span></div>
            <div class="kv"><span class="muted">风险等级</span><span>{{ inst.risk_level || '—' }}</span></div>
            <div class="kv"><span class="muted">登记编码</span><span class="mono">{{ inst.reg_code || '—' }}</span></div>
          </div>
          <p v-if="inst.subtitle || (inst.cross_info && inst.cross_info.alias_note)" class="muted small" style="margin-top:8px">
            {{ inst.subtitle || inst.cross_info.alias_note }}
          </p>

          <div class="btn-row" style="margin-top:14px">
            <button type="button" class="btn btn-primary btn-sm" @click="openTx"><AppIcon name="edit" :size="14" /> 记一笔</button>
            <button type="button" class="btn btn-soft btn-sm" @click="openManual"><AppIcon name="upload" :size="14" /> 补录净值</button>
            <button type="button" class="btn btn-sm" :class="watched ? 'btn-soft' : 'btn-ghost'" @click="app.toggleWatch(d.key)">
              <AppIcon name="star" :size="14" /> {{ watched ? '已自选' : '加自选' }}
            </button>
            <button type="button" class="btn btn-sm" :class="comparing ? 'btn-soft' : 'btn-ghost'" @click="app.toggleCompare(d.key)">
              <AppIcon name="compare" :size="14" /> {{ comparing ? '移出对比' : '加对比' }}
            </button>
            <button v-if="(d.data_tier || inst.data_tier) !== 'full_series' && !hasEnoughCurve" type="button" class="btn btn-ghost btn-sm" @click="app.subscribeDetailCurve()">
              订阅历史曲线
            </button>
          </div>

          <div class="section-block" style="margin-top:18px">
            <div class="card-sub-title">区间指标 <span class="muted small">（{{ caliberText }}）</span></div>
            <div class="metrics-grid" style="margin-top:8px">
              <div v-for="r in ivRows" :key="r.key" class="metric-cell">
                <div class="muted small">{{ r.label }} <span class="xs muted">· {{ r.hint }}</span></div>
                <div class="metric-val num" :class="trendClass(r.value)">{{ r.text }}</div>
              </div>
            </div>
            <p class="muted xs" style="margin-top:8px">来源：银行/管理人公开披露净值与万份收益计算。折算年化与历史业绩不代表未来表现，不构成收益承诺。</p>
          </div>

          <div class="section-block" style="margin-top:18px">
            <div class="curve-head-row">
              <div class="card-sub-title curve-title">{{ isIncome ? '万份收益走势（元 / 每万份）' : '单位净值走势' }}</div>
              <SegmentedControl v-model="curveWindow" :options="curveWindowOptions" size="sm" aria-label="历史曲线窗口" />
            </div>
            <div v-if="windowedCurveHint" class="muted small" style="margin-bottom:8px">{{ windowedCurveHint }}</div>
            <LazyEChart v-if="windowedSeries.length" :option="chartOption" :height="230" :eager="true" />
            <div v-else class="empty-mini">暂无本地历史曲线。{{ !hasEnoughCurve && (d.data_tier || inst.data_tier) !== 'full_series' ? '可点击上方「订阅历史曲线」，或手工补录净值。' : '稍后刷新公开数据试试。' }}</div>
          </div>

          <div class="section-block" style="margin-top:18px" v-if="metricItems.length">
            <div class="card-sub-title">关键指标</div>
            <div class="metrics-grid">
              <div v-for="m in metricItems" :key="m.label" class="metric-cell">
                <div class="muted small">{{ m.label }}</div>
                <div class="metric-val num">{{ m.val }}</div>
              </div>
            </div>
          </div>

          <div class="notice-note" style="margin-top:16px">
            归属日说明：<strong>{{ (d.metrics && d.metrics.as_of) || '以银行 App 披露为准' }}</strong>。非每日披露的产品只在披露日更新净值，日期停在几天前属正常现象。
          </div>
        </template>
      </div>
    </aside>
  </transition>
</template>

<style scoped>
.drawer-mask { position: fixed; inset: 0; background: var(--mask-bg); backdrop-filter: blur(3px); z-index: 900; }
.curve-head-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-bottom: 6px; }
.curve-title { margin-bottom: 0; }
.drawer-skeleton { display: grid; gap: 14px; padding-top: 8px; }
.sk { border-radius: 8px; background: var(--skeleton-bg); animation: skPulse 1.2s ease-in-out infinite; }
.sk-line { height: 18px; } .sk-box { height: 230px; }
.w40 { width: 40%; } .w60 { width: 60%; } .w80 { width: 80%; }
@keyframes skPulse { 50% { opacity: 0.55; } }
@media (prefers-reduced-motion: reduce) { .sk { animation: none; } }
</style>
