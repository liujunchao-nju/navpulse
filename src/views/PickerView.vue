<script setup>
import { ref, computed, onMounted, onBeforeUnmount } from 'vue';
import { useApp } from '../runtime/useApp.js';
import AppIcon from '../components/AppIcon.vue';
import SegmentedControl from '../components/SegmentedControl.vue';
import { fmtNum, tierInfo, openStatusInfo, trendClass } from '../components/utils.js';
import { INTERVAL_OPTIONS, pickerItemMetrics } from '../data/metricPresentation.js';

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
];

const RISK_LABELS = { R1: 'R1 低风险', R2: 'R2 中低风险', R3: 'R3 中风险', R4: 'R4 中高风险', R5: 'R5 高风险' };
const availableRisks = computed(() => (Array.isArray(p.value.available_risks) ? p.value.available_risks : []));
const curInterval = computed(() => (INTERVAL_OPTIONS.some((o) => o.value === p.value.interval) ? p.value.interval : '7d'));
const intervalSortKey = computed(() => ({ '7d': 'yield7d', '1m': 'ret1m', '3m': 'ret3m', '1y': 'ret1y' }[curInterval.value] || 'yield7d'));

const kw = ref(p.value.keyword || '');
let kwTimer = null;

const isBankTab = computed(() => ['ccb', 'icbc', 'cmb', 'boc'].includes(p.value.tab));
const totalPages = computed(() => Math.max(1, Math.ceil((p.value.total || 0) / (p.value.pageSize || 40))));
const hasActiveFilters = computed(() => {
  const sb = p.value.sortBy || 'date';
  return !!(kw.value.trim() || p.value.keyword || p.value.risk || p.value.manager || p.value.onlyIncome
    || (isBankTab.value && !p.value.onlyOpen) || (sb !== 'date') || curInterval.value !== '7d');
});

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
  app.setPickerFilter({ keyword: '', risk: '', onlyIncome: false, onlyOpen: true, manager: '', sortBy: 'date', interval: '7d', page: 1 });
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
        <p class="page-sub">公开真实数据，可按区间年化、万份收益与净值自主排序对比；排序仅供横向参考，不构成产品推荐。</p>
      </div>
    </section>

    <!-- Watchlist pool -->
    <section class="card" style="margin-bottom:16px">
      <div class="card-head">
        <div>
          <h2 class="card-title">我的自选观察池 <span class="badge b-muted" style="margin-left:4px">{{ s.watchlistItems.length }}</span></h2>
        </div>
      </div>
      <div v-if="!s.watchlistItems.length" class="watch-empty-bar muted small">自选池还是空的，在下方列表点「自选」即可加入常看产品。</div>
      <div v-else class="watch-scroll">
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
    </section>

    <!-- Market picker -->
    <section class="card">
      <div class="picker-tabs-wrap">
        <SegmentedControl :model-value="p.tab" :options="tabs" aria-label="选品渠道" @update:model-value="app.setPickerFilter({ tab: $event })" />
      </div>

      <div class="interval-row">
        <span class="muted small interval-label">收益区间</span>
        <SegmentedControl :model-value="curInterval" :options="INTERVAL_OPTIONS" size="sm" aria-label="收益区间口径" @update:model-value="app.setPickerInterval($event)" />
      </div>

      <!-- Filter bar -->
      <div class="filter-bar">
        <div class="filter-kw">
          <AppIcon name="search" :size="15" class="filter-ic" />
          <input :value="kw" class="input" style="padding-left:32px" placeholder="筛选名称 / 代码 / 管理人" @input="onKw" />
        </div>
        <select v-if="availableRisks.length" class="select filter-risk" :value="p.risk" aria-label="风险等级筛选" @change="app.setPickerFilter({ risk: $event.target.value })">
          <option value="">风险不限</option>
          <option v-for="r in availableRisks" :key="r" :value="r">{{ RISK_LABELS[r] || r }}</option>
        </select>
        <label v-if="isBankTab" class="check-line filter-check">
          <input type="checkbox" :checked="p.onlyOpen" @change="app.setPickerFilter({ onlyOpen: $event.target.checked })" /> <span>只看在售 / 近期披露</span>
        </label>
        <label v-if="p.tab !== 'etf'" class="check-line filter-check">
          <input type="checkbox" :checked="p.onlyIncome" @change="app.setPickerFilter({ onlyIncome: $event.target.checked })" /> <span>只看万份收益型</span>
        </label>
        <select class="select filter-sort" :value="p.sortBy || 'date'" aria-label="排序方式" @change="app.setPickerSort($event.target.value)">
          <option value="date">按归属日期（默认）</option>
          <option value="yield7d">7 日年化 从高到低</option>
          <option value="yield7d_asc">7 日年化 从低到高</option>
          <option value="ret1m">近1月指标 从高到低</option>
          <option value="ret3m">近3月指标 从高到低</option>
          <option value="ret1y">近1年指标 从高到低</option>
          <option value="wanshou">万份收益 从高到低</option>
          <option value="wanshou_asc">万份收益 从低到高</option>
          <option value="unit_nav">单位净值 从高到低</option>
          <option value="code">按代码</option>
          <option value="name">按名称</option>
        </select>
        <button v-if="hasActiveFilters" type="button" class="btn btn-sm btn-ghost" @click="resetFilters">重置筛选</button>
      </div>
      <p v-if="isBankTab" class="muted xs filter-hint">
        {{ p.onlyOpen ? '默认只显示近 30 天内有最新净值 / 万份收益披露的在售产品（含节假日预披露）；取消勾选可查看历史全部产品。实际可申购状态以银行 App 为准。' : '当前显示该行全部披露产品（含历史已到期 / 非在售），请结合归属日判断是否仍在售。' }}
      </p>
      <p class="muted xs filter-hint" style="margin-top:2px">
        银行理财区间值为历史净值折算年化；公募基金近1/3月/1年为区间涨跌（非年化）；现金类展示官方 7 日年化。无披露值排末尾，不构成产品推荐或收益承诺。
      </p>

      <!-- Distribution -->
      <div v-if="p.dist" class="dist-card">
        <template v-if="p.dist.enough && distScale">
          <div class="dist-head">
            <strong class="small">同类万份收益型产品 7 日年化分布（样本 N={{ p.dist.count }}）</strong>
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
        </template>
        <div v-else class="muted small">{{ p.dist.sample_note || '当前样本不足以做分位分布统计，建议放宽筛选条件查看。' }}</div>
      </div>

      <!-- Pagination top -->
      <div v-if="totalPages > 1" class="pager-bar">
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
      <div v-else-if="!p.items || !p.items.length" class="empty-mini">没有符合当前筛选条件的产品。试试放宽风险等级或关闭「只看当前开放中」。</div>
      <template v-else>
        <!-- Desktop table -->
        <div class="table-wrap desktop-only">
          <table class="data-table picker-table">
            <thead>
              <tr>
                <th>产品名称 / 代码</th>
                <th>管理人 / 期限 / 风险</th>
                <th class="num-r sort-th" title="点击按万份收益/单位净值排序" @click="app.setPickerSort('wanshou', { toggle: true })">万份收益 / 单位净值<span class="sort-ind">{{ sortArrowFor('wanshou') }}</span></th>
                <th class="num-r sort-th" title="点击按当前所选区间指标排序" @click="app.setPickerSort(intervalSortKey, { toggle: true })">{{ INTERVAL_OPTIONS.find((o) => o.value === curInterval).label }}<span class="sort-ind">{{ sortArrowFor(intervalSortKey) }}</span></th>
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
                    <span v-if="it.risk_level" class="badge b-blue">{{ it.risk_level }}</span>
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
                  <div class="muted xs">{{ metricsOf(it).secondaryLabel }}</div>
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

        <!-- Mobile product cards -->
        <div class="mobile-picker-list">
          <article v-for="it in p.items" :key="'mp-' + pkOf(it)" class="picker-mcard">
            <div class="strong prod-title-2l">{{ itemTitle(it) }}</div>
            <div class="tag-row" style="margin-top:6px">
              <span class="badge b-muted mono">{{ itemCode(it) }}</span>
              <span v-if="it.risk_level" class="badge b-blue">{{ it.risk_level }}</span>
              <span class="badge" :class="openStatusInfo(it.open_status).cls">{{ openStatusInfo(it.open_status).label }}</span>
            </div>
            <div class="muted xs" style="margin-top:6px">
              {{ itemMgr(it) || '—' }} · {{ tierInfo(it.data_tier).label }}<template v-if="metricsOf(it).termText"> · {{ metricsOf(it).termText }}</template><template v-if="metricsOf(it).minBuy !== null && metricsOf(it).minBuy !== undefined"> · {{ metricsOf(it).minBuyText }}</template>
            </div>
            <div class="picker-mcard-nums">
              <div>
                <span class="muted xs">{{ metricsOf(it).primaryLabel }}</span>
                <strong class="num" style="margin-left:6px">{{ metricsOf(it).primaryText }}</strong>
              </div>
              <div>
                <span class="muted xs">{{ metricsOf(it).secondaryLabel }}</span>
                <strong class="num" :class="trendClass(metricsOf(it).secondaryValue)" style="margin-left:6px">{{ metricsOf(it).secondaryText }}</strong>
              </div>
            </div>
            <div class="muted xs" style="margin-top:4px">净值 / 收益归属日：{{ itemDate(it) }}</div>
            <div class="pos-mcard-ops">
              <button type="button" class="btn btn-xs" :class="isWatched(it) ? 'btn-soft' : 'btn-ghost'" @click="app.toggleWatch(pkOf(it))">{{ isWatched(it) ? '已自选' : '自选' }}</button>
              <button type="button" class="btn btn-xs" :class="isCmp(it) ? 'btn-soft' : 'btn-ghost'" @click="app.toggleCompare(pkOf(it))">{{ isCmp(it) ? '已对比' : '对比' }}</button>
              <button type="button" class="btn btn-xs btn-soft" @click="openTx(it)">记一笔</button>
              <button type="button" class="btn btn-xs btn-ghost" @click="app.openDetail(pkOf(it))">详情</button>
            </div>
          </article>
        </div>
      </template>

      <div v-if="totalPages > 1" class="pager-bar" style="border-top:1px solid var(--border); border-bottom:none; margin-top:8px">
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
.watch-empty-bar { padding: 8px 10px; background: var(--surface-2); border-radius: 10px; line-height: 1.5; }
.interval-row { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin: 2px 0 10px; }
.interval-label { flex-shrink: 0; }
.pager-right { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.pager-nums { display: flex; align-items: center; gap: 4px; }
.picker-count-line { padding: 8px 0 2px; }
@media (max-width: 640px) {
  .pager-right { gap: 4px; }
  .pager-nums { max-width: 100%; overflow-x: auto; }
}
</style>
