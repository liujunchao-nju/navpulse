<script setup>
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { useApp } from '../runtime/useApp.js';
import AppIcon from '../components/AppIcon.vue';
import SegmentedControl from '../components/SegmentedControl.vue';
import { fmtNum, tierInfo, openStatusInfo, trendClass } from '../components/utils.js';
import {
  INTERVAL_OPTIONS, pickerItemMetrics, isIncomeItem,
  safeDrawdownPct, riskLabelWithHint, riskCaution,
} from '../data/metricPresentation.js';

const app = useApp();
const s = computed(() => app.state);
const p = computed(() => app.state.picker);

const tabs = [
  { value: 'ccb', label: '建设银行' },
  { value: 'icbc', label: '工商银行' },
  { value: 'cmb', label: '招商银行' },
  { value: 'fund', label: '公募基金' },
  { value: 'boc', label: '中银渠道' },
  { value: 'etf', label: '场内 ETF' },
  { value: 'watch', label: '我的自选' },
];

const horizonOptions = [
  { value: '', label: '不限' },
  { value: 'liquid', label: '随时要用' },
  { value: 'short', label: '1~3个月' },
  { value: 'long', label: '半年以上' },
];

const fundCategoryOptions = [
  { value: '', label: '全部' },
  { value: 'money', label: '货币' },
  { value: 'bond', label: '债券' },
  { value: 'index', label: '指数' },
  { value: 'equity', label: '混合股票' },
];

const availableRisks = computed(() => (Array.isArray(p.value.available_risks) ? p.value.available_risks : []));
const curInterval = computed(() => (INTERVAL_OPTIONS.some((o) => o.value === p.value.interval) ? p.value.interval : '7d'));
const intervalSortKey = computed(() => ({ '7d': 'yield7d', '1m': 'ret1m', '3m': 'ret3m', '1y': 'ret1y' }[curInterval.value] || 'yield7d'));

const kw = ref(p.value.keyword || '');
let kwTimer = null;

const isBankTab = computed(() => ['ccb', 'icbc', 'cmb', 'boc'].includes(p.value.tab));
const isFundTab = computed(() => p.value.tab === 'fund');
const intervalSegOptions = computed(() => {
  if (isFundTab.value) {
    return [
      { value: '7d', label: '近7日涨跌' },
      { value: '1m', label: '近1月涨跌' },
      { value: '3m', label: '近3月涨跌' },
      { value: '1y', label: '近1年涨跌' },
    ];
  }
  return [
    { value: '7d', label: '7日年化/折算' },
    { value: '1m', label: '近1月折算' },
    { value: '3m', label: '近3月折算' },
    { value: '1y', label: '近1年折算' },
  ];
});
const intervalColumnTitle = computed(() => {
  if (p.value.tab === 'watch') {
    return { '7d': '近7日区间指标', '1m': '近1月区间指标', '3m': '近3月区间指标', '1y': '近1年区间指标' }[curInterval.value] || '区间指标';
  }
  if (isFundTab.value) {
    if (p.value.fundCategory === 'money' || p.value.onlyIncome) {
      return curInterval.value === '7d' ? '7日年化' : ({ '1m': '近1月折算年化', '3m': '近3月折算年化', '1y': '近1年折算年化' }[curInterval.value] || '折算年化');
    }
    if (!p.value.fundCategory) {
      return curInterval.value === '7d' ? '近7日涨跌 / 7日年化' : ({ '1m': '近1月涨跌 / 折算', '3m': '近3月涨跌 / 折算', '1y': '近1年涨跌 / 折算' }[curInterval.value] || '区间指标');
    }
    return intervalSegOptions.value.find((o) => o.value === curInterval.value)?.label || '近7日涨跌';
  }
  if (curInterval.value === '7d') return '7日年化 / 近7日折算年化';
  return { '1m': '近1月折算年化', '3m': '近3月折算年化', '1y': '近1年折算年化' }[curInterval.value] || '区间指标';
});
const showCrossCaliberHint = computed(() => p.value.tab === 'watch'
  || (isBankTab.value && !p.value.onlyIncome)
  || (isFundTab.value && !p.value.fundCategory && !p.value.onlyIncome));
const totalPages = computed(() => Math.max(1, Math.ceil((p.value.total || 0) / (p.value.pageSize || 40))));
const hasActiveFilters = computed(() => {
  const sb = p.value.sortBy || 'date';
  return !!(kw.value.trim() || p.value.keyword || p.value.risk || p.value.steadyOnly || p.value.manager || p.value.onlyIncome
    || p.value.horizon || p.value.fundCategory
    || (isBankTab.value && !p.value.onlyOpen) || (sb !== 'date') || curInterval.value !== '7d');
});

const watchMobileOpen = ref(false);

const pageItems = computed(() => {
  const total = totalPages.value, cur = p.value.page || 1;
  const nums = new Set([1, total]);
  for (let i = cur - 2; i <= cur + 2; i++) if (i >= 1 && i <= total) nums.add(i);
  const arr = Array.from(nums).sort((a, b) => a - b);
  const out = [];
  let prev = 0;
  for (const n of arr) {
    if (n - prev > 1) out.push({ key: 'gap-' + prev, gap: true });
    out.push({ key: 'pg-' + n, n });
    prev = n;
  }
  return out;
});

onMounted(() => {
  if (!p.value.items || !p.value.items.length) app.loadPicker().catch(() => {});
});
onBeforeUnmount(() => { if (kwTimer) clearTimeout(kwTimer); });

function onKw(e) {
  kw.value = e.target.value;
  if (kwTimer) clearTimeout(kwTimer);
  kwTimer = setTimeout(() => { app.setPickerFilter({ keyword: kw.value.trim() }); }, 300);
}

function resetFilters() {
  kw.value = '';
  app.setPickerFilter({
    keyword: '', risk: '', steadyOnly: false, horizon: '', fundCategory: '',
    onlyIncome: false, onlyOpen: true, manager: '', sortBy: 'date', interval: '7d', page: 1,
  });
}

function sortArrowFor(base) {
  const sBy = p.value.sortBy || 'date';
  if (sBy === base) return ' ↓';
  if (sBy === base + '_asc') return ' ↑';
  if (base === 'yield7d') return (sBy === 'y7_desc') ? ' ↓' : sBy === 'y7_asc' ? ' ↑' : '';
  return '';
}

function metricsOf(it) { return pickerItemMetrics(it, curInterval.value); }
function itemDate(it) { return it.nav_date || it.metrics?.as_of || it.cross_info?.nav_date || '—'; }
function itemCode(it) { return it.share_code || it.code_label || ''; }
function itemMgr(it) { return it.manager_org || it.manager_short || ''; }
function itemTitle(it) { return it.title || it.name || '未命名产品'; }
function pkOf(it) { return it.provider_key || it.ref; }
function isWatched(it) { return app.state.watchlist.indexOf(pkOf(it)) >= 0; }
function isCmp(it) { return app.state.compare.keys.indexOf(pkOf(it)) >= 0; }

function openTx(it) {
  app.openTxModal({ provider_key: pkOf(it), title: itemTitle(it), unit_kind: it.unit_kind || 'nav', asset_type: it.asset_type });
}

function caliberSubNote(it) {
  const m = metricsOf(it);
  if (m.caliber === 'official_7d') return '官方披露';
  if (m.caliber === 'annualized' && curInterval.value === '7d') return '自算/估算';
  return '';
}

function drawdownCell(it) {
  const m = (it && it.metrics) || (it && it.drawdown_60d_pct !== undefined ? it : {});
  const len = Array.isArray(it?.series)
    ? it.series.length
    : (m.point_count !== undefined && m.point_count !== null ? Number(m.point_count) : undefined);
  const v = safeDrawdownPct(m, len);
  if (v === null) return { text: '—', cls: 'muted dd-na' };
  return { text: v.toFixed(2) + '%', cls: v < 0 ? 'down' : 'muted' };
}

const distScale = computed(() => {
  const d = p.value.dist;
  if (!d || !d.enough) return null;
  const vals = [Number(d.p25), Number(d.median), Number(d.p75)].filter((v) => Number.isFinite(v));
  if (!vals.length) return null;
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = Math.max((hi - lo) * 0.45, Math.abs(hi) * 0.08, 0.05);
  lo -= pad; hi += pad;
  if (hi - lo < 1e-6) hi = lo + 1;
  const pos = (v) => Math.min(97, Math.max(3, ((Number(v) - lo) / (hi - lo)) * 100));
  return { p25: pos(d.p25), med: pos(d.median), p75: pos(d.p75) };
});
</script>

<template>
  <div class="view-page" data-testid="view-picker">
    <section class="page-head-row">
      <div>
        <h1 class="page-title">选品 · 看清再挑</h1>
        <p class="page-sub">先选这笔钱多久会用与能承受的风险，再看收益与回撤。公开数据自主排序仅供横向参考，不构成产品推荐。</p>
      </div>
    </section>

    <!-- Watchlist pool: 空池整张隐藏；有自选时手机端折叠为紧凑条 -->
    <section v-if="s.watchlistItems.length" class="card watch-pool-card">
      <div class="card-head watch-desktop-head">
        <div>
          <h2 class="card-title">我的自选观察池 <span class="badge b-muted" style="margin-left:4px">{{ s.watchlistItems.length }}</span></h2>
        </div>
      </div>
      <button type="button" class="watch-mobile-bar" :aria-expanded="watchMobileOpen" @click="watchMobileOpen = !watchMobileOpen">
        <span class="strong">我的自选（{{ s.watchlistItems.length }}）</span>
        <span class="muted xs watch-mobile-bar-right">{{ watchMobileOpen ? '收起' : '展开' }} <AppIcon name="chevronRight" :size="15" :style="{ transform: watchMobileOpen ? 'rotate(90deg)' : 'none' }" /></span>
      </button>
      <div class="watch-body" :class="{ 'mobile-open': watchMobileOpen }">
        <div class="watch-scroll">
          <div v-for="w in s.watchlistItems" :key="w.provider_key" class="watch-card">
            <div class="watch-card-top">
              <div class="strong watch-title" :title="w.name">{{ w.name }}</div>
            </div>
            <div class="tag-row" style="margin-top:5px">
              <span class="badge b-muted mono">{{ w.code_label || w.share_code }}</span>
              <span class="badge" :class="tierInfo(w.data_tier).cls">{{ tierInfo(w.data_tier).label }}</span>
            </div>
            <div class="watch-nums">
              <div>
                <div class="muted xs">{{ metricsOf(w).primaryLabel }}</div>
                <div class="strong num">{{ metricsOf(w).primaryText }}</div>
              </div>
              <div class="text-r">
                <div class="muted xs">{{ metricsOf(w).secondaryLabel }}</div>
                <div class="strong num" :class="trendClass(metricsOf(w).secondaryValue)">{{ metricsOf(w).secondaryText }}</div>
              </div>
            </div>
            <div class="muted xs" style="margin:6px 0 10px">
              {{ w.manager_short || '—' }} · 归属 {{ w.metrics?.as_of || w.nav_date || '—' }}<template v-if="metricsOf(w).termText"> · {{ metricsOf(w).termText }}</template>
            </div>
            <div class="watch-ops">
              <button type="button" class="btn btn-xs" :class="isCmp(w) ? 'btn-soft' : 'btn-ghost'" @click="app.toggleCompare(pkOf(w))">{{ isCmp(w) ? '已对比' : '对比' }}</button>
              <button type="button" class="btn btn-xs btn-soft" @click="openTx(w)">记一笔</button>
              <button type="button" class="btn btn-xs btn-ghost" @click="app.openDetail(pkOf(w))">详情</button>
              <button type="button" class="btn btn-xs btn-ghost danger-text" @click="app.removeWatch(pkOf(w))">移除</button>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- Market picker -->
    <section class="card">
      <div class="picker-tabs-wrap">
        <SegmentedControl :model-value="p.tab" :options="tabs" aria-label="选品渠道" @update:model-value="app.setPickerFilter({ tab: $event })" />
      </div>

      <div class="interval-row">
        <span class="muted small interval-label">收益区间</span>
        <SegmentedControl :model-value="curInterval" :options="intervalSegOptions" size="sm" aria-label="收益区间口径" @update:model-value="app.setPickerInterval($event)" />
      </div>

      <!-- Buyer-friendly horizon & risk & fund sub-category chips -->
      <div class="buyer-filter-block">
        <div class="buyer-filter-row">
          <span class="muted small interval-label">这笔钱多久会用</span>
          <SegmentedControl :model-value="p.horizon || ''" :options="horizonOptions" size="sm" aria-label="这笔钱多久会用" @update:model-value="app.setPickerFilter({ horizon: String($event || '') })" />
          <button
            type="button"
            class="steady-chip"
            :class="{ active: p.steadyOnly }"
            :aria-pressed="!!p.steadyOnly"
            @click="app.setPickerFilter({ steadyOnly: !p.steadyOnly })"
          >{{ p.steadyOnly ? '✓ ' : '' }}只看 R1/R2 稳健</button>
        </div>
        <div v-if="isFundTab" class="buyer-filter-row fund-cat-row">
          <span class="muted small interval-label">基金二级分类</span>
          <SegmentedControl :model-value="p.fundCategory || ''" :options="fundCategoryOptions" size="sm" aria-label="公募基金二级分类" @update:model-value="app.setPickerFilter({ fundCategory: String($event || '') })" />
        </div>
      </div>

      <!-- Filter bar -->
      <div class="filter-bar">
        <div class="filter-kw">
          <AppIcon name="search" :size="15" class="filter-ic" />
          <input :value="kw" class="input" style="padding-left:32px" placeholder="筛选名称 / 代码 / 管理人" @input="onKw" />
        </div>
        <select v-if="availableRisks.length" class="select filter-risk" :value="p.risk" aria-label="风险等级筛选" @change="app.setPickerFilter({ risk: $event.target.value })">
          <option value="">{{ p.steadyOnly ? '仅 R1/R2 稳健' : '风险不限' }}</option>
          <option v-for="r in availableRisks" :key="r" :value="r">{{ riskLabelWithHint(r) }}</option>
        </select>
        <label v-if="isBankTab" class="check-line filter-check">
          <input type="checkbox" :checked="p.onlyOpen" @change="app.setPickerFilter({ onlyOpen: $event.target.checked })" /> <span>只看近 30 天有披露的</span>
        </label>
        <label v-if="p.tab !== 'etf' && p.tab !== 'watch'" class="check-line filter-check">
          <input type="checkbox" :checked="p.onlyIncome" @change="app.setPickerFilter({ onlyIncome: $event.target.checked })" /> <span>只看现金管理类（类余额宝）</span>
        </label>
        <select class="select filter-sort" :value="p.sortBy || 'date'" aria-label="排序方式" @change="app.setPickerSort($event.target.value)">
          <option value="date">按最新披露日期 从新到旧（默认）</option>
          <option value="yield7d">近 7 日年化 / 折算年化 / 涨跌 从高到低</option>
          <option value="yield7d_asc">近 7 日年化 / 折算年化 / 涨跌 从低到高</option>
          <option value="ret1m">近 1 月折算年化 / 涨跌 从高到低</option>
          <option value="ret3m">近 3 月折算年化 / 涨跌 从高到低</option>
          <option value="ret1y">近 1 年折算年化 / 涨跌 从高到低</option>
          <option value="wanshou">最新万份收益 从高到低</option>
          <option value="wanshou_asc">最新万份收益 从低到高</option>
          <option value="code">按产品代码排序</option>
          <option value="name">按产品名称排序</option>
        </select>
        <button v-if="hasActiveFilters" type="button" class="btn btn-sm btn-ghost" @click="resetFilters">重置筛选</button>
      </div>
      <p v-if="isBankTab" class="muted xs filter-hint">
        {{ p.onlyOpen ? '已开启「只看近 30 天有披露的」，过滤较早或长期未披露的产品；是否仍可申购、赎回到账以银行 App 实时页面为准。' : '已关闭「只看近 30 天有披露的」，列表含更早披露或历史产品，请结合下方归属日查看；能否购买以银行 App 为准。' }}
      </p>
      <p class="muted xs filter-hint" style="margin-top:4px">
        公募基金（非货币）近7日/1月/3月/1年均为实际区间涨跌幅（非年化）；银行理财为历史净值折算年化（自算/估算）；现金管理类优先展示官方 7 日年化，缺官方披露时为自算/估算。无披露值排末尾，不构成收益承诺。
      </p>
      <p v-if="showCrossCaliberHint" class="caliber-mix-hint">
        提示：当前列表可能同时出现现金管理类（7 日年化）与净值型产品（区间涨跌 / 折算年化），口径不同不宜直接比数字大小，请对照每行下方的小字标签。
      </p>

      <!-- Distribution: 默认折叠为一行白话摘要，点开看原标尺图 -->
      <details v-if="p.dist && p.dist.enough && distScale" class="dist-card dist-details">
        <summary class="dist-summary">
          <span class="dist-summary-text">同类一半产品在 <strong class="num">{{ fmtNum(p.dist.p25) }}% ~ {{ fmtNum(p.dist.p75) }}%</strong>，中位数 <strong class="num">{{ fmtNum(p.dist.median) }}%</strong></span>
          <span class="muted xs dist-summary-meta">同类 7 日年化 · 样本 N={{ p.dist.count }} <AppIcon name="chevronDown" :size="14" class="dist-chevron" /></span>
        </summary>
        <div class="dist-detail-body">
          <div class="dist-head">
            <strong class="small">同类现金管理类产品 7 日年化分布（样本 N={{ p.dist.count }}）</strong>
            <span class="badge b-blue">{{ p.dist.metric_label || '7 日年化' }}</span>
          </div>
          <div class="dist-values">
            <span>25% 分位 <strong class="num">{{ fmtNum(p.dist.p25) }}%</strong></span>
            <span>中位数 <strong class="num">{{ fmtNum(p.dist.median) }}%</strong></span>
            <span>75% 分位 <strong class="num">{{ fmtNum(p.dist.p75) }}%</strong></span>
          </div>
          <div class="dist-ruler">
            <div class="dist-band" :style="{ left: distScale.p25 + '%', width: Math.max(1, distScale.p75 - distScale.p25) + '%' }" />
            <span class="dist-mark m-p25" :style="{ left: distScale.p25 + '%' }"><i>P25</i></span>
            <span class="dist-mark m-med" :style="{ left: distScale.med + '%' }"><i>中位</i></span>
            <span class="dist-mark m-p75" :style="{ left: distScale.p75 + '%' }"><i>P75</i></span>
          </div>
          <p class="muted xs" style="margin-top:22px">{{ p.dist.sample_note || '中间一半产品落在这条区间内，仅供横向参考，不代表未来收益。' }}</p>
        </div>
      </details>
      <div v-else-if="p.dist" class="dist-card">
        <div class="muted small">{{ p.dist.sample_note || '当前样本不足以做分位分布统计，建议放宽筛选条件查看。' }}</div>
      </div>

      <!-- Pagination top (手机端隐藏，避免与底部分页重复) -->
      <div v-if="totalPages > 1" class="pager-bar pager-top">
        <span class="muted small">共 <strong>{{ p.total || 0 }}</strong> 只 · 第 {{ p.page }} / {{ totalPages }} 页</span>
        <div class="pager-right">
          <button type="button" class="btn btn-sm btn-ghost" :disabled="p.page <= 1 || p.loading" @click="app.pickerPage(-1)"><AppIcon name="chevronLeft" :size="14" /> 上一页</button>
          <div class="pager-nums">
            <template v-for="pg in pageItems" :key="pg.key">
              <span v-if="pg.gap" class="muted small">…</span>
              <button v-else type="button" class="btn btn-xs" :class="pg.n === p.page ? 'btn-primary' : 'btn-ghost'" :disabled="p.loading || pg.n === p.page" @click="app.setPickerPage(pg.n)">{{ pg.n }}</button>
            </template>
          </div>
          <button type="button" class="btn btn-sm btn-ghost" :disabled="p.page >= totalPages || p.loading" @click="app.pickerPage(1)">下一页 <AppIcon name="chevronRight" :size="14" /></button>
        </div>
      </div>
      <div v-else class="picker-count-line muted xs">共 {{ p.total || 0 }} 只产品</div>

      <!-- Products -->
      <div v-if="p.loading" class="loading-rows">
        <div v-for="i in 5" :key="i" class="loading-row" />
      </div>
      <div v-else-if="!p.items || !p.items.length" class="empty-mini">
        没有符合当前筛选条件的产品。{{ isBankTab ? '试试放宽期限、风险等级，或关闭「只看近 30 天有披露的」。' : '试试放宽期限、风险等级或分类筛选条件。' }}
      </div>
      <template v-else>
        <!-- Desktop table -->
        <div class="table-wrap desktop-only">
          <table class="data-table picker-table">
            <thead>
              <tr>
                <th>产品名称 / 代码</th>
                <th>管理人 / 期限 / 风险</th>
                <th class="num-r sort-th" title="点击按万份收益/单位净值排序" @click="app.setPickerSort('wanshou', { toggle: true })">万份收益 / 单位净值<span class="sort-ind">{{ sortArrowFor('wanshou') }}</span></th>
                <th class="num-r sort-th" title="点击按当前所选区间指标排序；每行下方标注具体口径" @click="app.setPickerSort(intervalSortKey, { toggle: true })">{{ intervalColumnTitle }}<span class="sort-ind">{{ sortArrowFor(intervalSortKey) }}</span></th>
                <th class="num-r" title="近 60 个披露点区间内的最大跌幅，历史最大回撤不代表未来不会下跌">近 60 日最大回撤</th>
                <th>开放状态 / 归属日</th>
                <th class="ops-col">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="it in p.items" :key="pkOf(it)">
                <td>
                  <div class="strong prod-name-clamp">{{ itemTitle(it) }}</div>
                  <div class="tag-row" style="margin-top:4px">
                    <span class="badge b-muted mono">{{ itemCode(it) }}</span>
                    <span class="badge" :class="tierInfo(it.data_tier).cls">{{ tierInfo(it.data_tier).label }}</span>
                  </div>
                </td>
                <td>
                  <div class="small">{{ itemMgr(it) || '—' }}</div>
                  <div class="tag-row" style="margin-top:4px">
                    <span v-if="it.risk_level" class="badge b-blue" :title="riskCaution(it.risk_level)">{{ riskLabelWithHint(it.risk_level) }}</span>
                    <span v-if="metricsOf(it).termText" class="badge b-muted">{{ metricsOf(it).termText }}</span>
                    <span v-if="metricsOf(it).minBuy !== null && metricsOf(it).minBuy !== undefined" class="muted xs">{{ metricsOf(it).minBuyText }}</span>
                  </div>
                </td>
                <td class="num-r">
                  <div class="strong num">{{ metricsOf(it).primaryText }}</div>
                  <div class="muted xs">{{ metricsOf(it).primaryLabel }}</div>
                </td>
                <td class="num-r">
                  <div class="num strong" :class="trendClass(metricsOf(it).secondaryValue)">{{ metricsOf(it).secondaryText }}</div>
                  <div class="muted xs">{{ metricsOf(it).secondaryLabel }}<template v-if="caliberSubNote(it)"> · {{ caliberSubNote(it) }}</template></div>
                </td>
                <td class="num-r">
                  <span class="num" :class="drawdownCell(it).cls">{{ drawdownCell(it).text }}</span>
                </td>
                <td><span class="badge" :class="openStatusInfo(it.open_status).cls">{{ openStatusInfo(it.open_status).label }}</span><div class="muted xs" style="margin-top:4px">归属 {{ itemDate(it) }}</div></td>
                <td class="ops-col">
                  <div class="row-ops">
                    <button type="button" class="btn btn-xs" :class="isWatched(it) ? 'btn-soft' : 'btn-ghost'" @click="app.toggleWatch(pkOf(it))">{{ isWatched(it) ? '已自选' : '自选' }}</button>
                    <button type="button" class="btn btn-xs" :class="isCmp(it) ? 'btn-soft' : 'btn-ghost'" @click="app.toggleCompare(pkOf(it))">{{ isCmp(it) ? '已对比' : '对比' }}</button>
                    <button type="button" class="btn btn-xs btn-soft" @click="openTx(it)">记一笔</button>
                    <button type="button" class="btn btn-xs btn-ghost" @click="app.openDetail(pkOf(it))">详情</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Mobile product cards: 整卡可点，内部按钮 stop 冒泡 -->
        <div class="mobile-picker-list">
          <article
            v-for="it in p.items"
            :key="'mp-' + pkOf(it)"
            class="picker-mcard"
            role="button"
            tabindex="0"
            :aria-label="'查看 ' + itemTitle(it) + ' 详情'"
            @click="app.openDetail(pkOf(it))"
            @keydown.enter.self.prevent="app.openDetail(pkOf(it))"
            @keydown.space.self.prevent="app.openDetail(pkOf(it))"
          >
            <div class="mcard-head-row">
              <div class="strong prod-title-2l">{{ itemTitle(it) }}</div>
              <AppIcon name="chevronRight" :size="16" class="muted mcard-chevron" />
            </div>
            <div class="tag-row" style="margin-top:6px">
              <span class="badge b-muted mono">{{ itemCode(it) }}</span>
              <span v-if="it.risk_level" class="badge b-blue" :title="riskCaution(it.risk_level)">{{ riskLabelWithHint(it.risk_level) }}</span>
              <span class="badge" :class="openStatusInfo(it.open_status).cls">{{ openStatusInfo(it.open_status).label }}</span>
            </div>
            <div class="muted xs" style="margin-top:6px">
              {{ itemMgr(it) || '—' }}<template v-if="metricsOf(it).termText"> · {{ metricsOf(it).termText }}</template><template v-if="metricsOf(it).minBuy !== null && metricsOf(it).minBuy !== undefined"> · {{ metricsOf(it).minBuyText }}</template>
            </div>
            <div class="mcard-return-hero">
              <div class="muted xs mcard-ret-label">{{ metricsOf(it).secondaryLabel }}<template v-if="caliberSubNote(it)"> · {{ caliberSubNote(it) }}</template></div>
              <div class="mcard-ret-val num" :class="trendClass(metricsOf(it).secondaryValue)">{{ metricsOf(it).secondaryText }}</div>
              <div class="mcard-nav-line">{{ isIncomeItem(it) ? '万份收益' : '净值' }} {{ metricsOf(it).primaryText }} · 归属 {{ itemDate(it) }}</div>
            </div>
            <div class="pos-mcard-ops">
              <button type="button" class="btn btn-xs" :class="isWatched(it) ? 'btn-soft' : 'btn-ghost'" @click.stop="app.toggleWatch(pkOf(it))">{{ isWatched(it) ? '已自选' : '自选' }}</button>
              <button type="button" class="btn btn-xs" :class="isCmp(it) ? 'btn-soft' : 'btn-ghost'" @click.stop="app.toggleCompare(pkOf(it))">{{ isCmp(it) ? '已对比' : '对比' }}</button>
              <button type="button" class="btn btn-xs btn-soft" @click.stop="openTx(it)">记一笔</button>
              <button type="button" class="btn btn-xs btn-ghost" @click.stop="app.openDetail(pkOf(it))">详情</button>
            </div>
          </article>
        </div>
      </template>

      <div v-if="totalPages > 1" class="pager-bar pager-bottom" style="border-top:1px solid var(--border); border-bottom:none; margin-top:8px">
        <span class="muted small">共 {{ p.total || 0 }} 只 · 第 {{ p.page }} / {{ totalPages }} 页</span>
        <div class="pager-right">
          <button type="button" class="btn btn-sm btn-ghost" :disabled="p.page <= 1 || p.loading" @click="app.pickerPage(-1)">上一页</button>
          <div class="pager-nums">
            <template v-for="pg in pageItems" :key="'b' + pg.key">
              <span v-if="pg.gap" class="muted small">…</span>
              <button v-else type="button" class="btn btn-xs" :class="pg.n === p.page ? 'btn-primary' : 'btn-ghost'" :disabled="p.loading || pg.n === p.page" @click="app.setPickerPage(pg.n)">{{ pg.n }}</button>
            </template>
          </div>
          <button type="button" class="btn btn-sm btn-ghost" :disabled="p.page >= totalPages || p.loading" @click="app.pickerPage(1)">下一页</button>
        </div>
      </div>
    </section>

    <footer class="app-footer-note">数据来自公开渠道，仅供参考，不构成投资建议；实际净值与购买状态以银行 App 及管理人公告为准。</footer>
  </div>
</template>

<style scoped>
.interval-row { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin: 2px 0 10px; }
.interval-label { flex-shrink: 0; }
.pager-right { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.pager-nums { display: flex; align-items: center; gap: 4px; }
.picker-count-line { padding: 8px 0 2px; }

.watch-mobile-bar { display: none; }
.buyer-filter-block { display: grid; gap: 8px; margin: 0 0 12px; padding: 10px 12px; background: var(--surface-2); border-radius: 12px; border: 1px solid var(--border); }
.buyer-filter-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 10px; }
.steady-chip {
  display: inline-flex; align-items: center; min-height: 32px; padding: 5px 12px; border-radius: 99px;
  border: 1px solid var(--border-strong, var(--border)); background: var(--surface); color: var(--text-secondary);
  font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap;
  transition: background-color var(--dur-fast, 150ms) ease, color var(--dur-fast, 150ms) ease, border-color var(--dur-fast, 150ms) ease, transform 90ms ease;
}
.steady-chip:active { transform: scale(0.96); }
.steady-chip.active { background: var(--ok-soft, rgba(29,138,99,0.12)); color: var(--ok-text, #1D8A63); border-color: currentColor; font-weight: 600; }

.caliber-mix-hint { margin-top: 8px; padding: 8px 10px; border-radius: 10px; background: var(--warn-soft, rgba(217,138,11,0.1)); color: var(--text-secondary); font-size: 11.5px; line-height: 1.5; }
.dd-na { color: var(--text-tertiary); opacity: 0.75; }

.dist-summary { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px 12px; cursor: pointer; list-style: none; user-select: none; font-size: 13px; color: var(--text); }
.dist-summary::-webkit-details-marker { display: none; }
.dist-summary-text strong { font-weight: 700; }
.dist-summary-meta { display: inline-flex; align-items: center; gap: 4px; }
.dist-chevron { transition: transform 220ms var(--ease-spring, cubic-bezier(0.32, 0.72, 0, 1)); }
.dist-details[open] .dist-chevron { transform: rotate(180deg); }
.dist-detail-body { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border); }

.mcard-head-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
.mcard-chevron { flex-shrink: 0; margin-top: 2px; }
.mcard-return-hero { margin-top: 10px; padding: 10px 12px; border-radius: 11px; background: var(--surface); }
.mcard-ret-val { font-size: 24px; font-weight: 750; line-height: 1.2; margin-top: 3px; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
.mcard-ret-label { line-height: 1.4; }
.mcard-nav-line { margin-top: 6px; font-size: 11.5px; color: var(--text-tertiary); line-height: 1.4; }
.picker-mcard { cursor: pointer; -webkit-tap-highlight-color: transparent; transition: border-color 160ms ease, transform 120ms ease; }
.picker-mcard:active { transform: scale(0.988); }
@media (hover: hover) {
  .picker-mcard:hover { border-color: var(--accent); }
}

@media (max-width: 900px) {
  .watch-pool-card { padding-top: 12px; padding-bottom: 12px; margin-bottom: 12px !important; }
  .watch-desktop-head { display: none; }
  .watch-mobile-bar { display: flex; width: 100%; align-items: center; justify-content: space-between; background: transparent; border: 0; padding: 0; color: var(--text); font-size: 13.5px; cursor: pointer; text-align: left; }
  .watch-mobile-bar-right { display: inline-flex; align-items: center; gap: 2px; }
  .watch-mobile-bar-right svg, .watch-mobile-bar-right .app-icon { transition: transform 180ms ease; }
  .watch-body { display: none; margin-top: 10px; }
  .watch-body.mobile-open { display: block; }

  .pager-top { display: none; }
  .pager-bottom .pager-nums { display: none; }
  .pager-bottom { justify-content: space-between; flex-wrap: nowrap; padding: 12px 0 2px; margin-top: 10px !important; }
  .pager-right { flex-wrap: nowrap; gap: 6px; }
  .buyer-filter-block { padding: 9px 10px; }
  .buyer-filter-row { gap: 7px; }
  .interval-label { font-size: 11.5px; }
  .dist-summary-text { font-size: 12.5px; line-height: 1.5; }
}
@media (max-width: 640px) {
  .pager-right { gap: 4px; }
  .pager-nums { max-width: 100%; overflow-x: auto; }
}
@media (prefers-reduced-motion: reduce) {
  .picker-mcard, .steady-chip, .dist-chevron, .watch-mobile-bar-right svg { transition: none !important; }
  .picker-mcard:active, .steady-chip:active { transform: none !important; }
}
</style>
