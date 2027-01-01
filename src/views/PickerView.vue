<script setup>
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue';
import { useApp } from '../runtime/useApp.js';
import AppIcon from '../components/AppIcon.vue';
import { fmtNum, tierInfo, openStatusInfo } from '../components/utils.js';

const app = useApp();
const s = computed(() => app.state);
const p = computed(() => app.state.picker);

const tabs = [
  { key: 'ccb', label: '建设银行' },
  { key: 'icbc', label: '工商银行' },
  { key: 'cmb', label: '招商银行' },
  { key: 'fund', label: '公募基金' },
  { key: 'boc', label: '中银渠道' },
  { key: 'etf', label: '场内 ETF' },
];

const kw = ref(p.value.keyword || '');
let kwTimer = null;

const isBankTab = computed(() => ['ccb', 'icbc', 'cmb', 'boc'].includes(p.value.tab));
const totalPages = computed(() => Math.max(1, Math.ceil((p.value.total || 0) / (p.value.pageSize || 40))));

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
  app.setPickerFilter({ keyword: '', risk: '', onlyIncome: false, onlyOpen: true, manager: '', sortBy: 'date', page: 1 });
}

function sortArrow(group) {
  const s = p.value.sortBy || 'date';
  if (group === 'yield7d') return (s === 'yield7d' || s === 'y7_desc') ? ' ↓' : (s === 'yield7d_asc' || s === 'y7_asc') ? ' ↑' : '';
  if (group === 'wanshou') return (s === 'wanshou' || s === 'wanshou_desc') ? ' ↓' : s === 'wanshou_asc' ? ' ↑' : '';
  return '';
}

function itemWanshou(it) { return it.wanshou !== undefined && it.wanshou !== null ? it.wanshou : (it.metrics && it.metrics.wanshou); }
function itemY7(it) { return it.yield7d_pct !== undefined && it.yield7d_pct !== null ? it.yield7d_pct : (it.metrics && it.metrics.yield7d_pct); }
function itemNav(it) { return it.latest_nav !== undefined && it.latest_nav !== null ? it.latest_nav : (it.metrics && it.metrics.unit_nav); }
function itemDate(it) { return it.nav_date || (it.metrics && it.metrics.as_of) || '—'; }
function itemCode(it) { return it.share_code || it.code_label || ''; }
function itemMgr(it) { return it.manager_org || it.manager_short || it.subtitle || ''; }
function itemTitle(it) { return it.title || it.name || '未命名产品'; }
function pkOf(it) { return it.provider_key || it.ref; }
function isWatched(it) { return app.state.watchlist.indexOf(pkOf(it)) >= 0; }
function isCmp(it) { return app.state.compare.keys.indexOf(pkOf(it)) >= 0; }

function openTx(it) {
  app.openTxModal({ provider_key: pkOf(it), title: itemTitle(it), unit_kind: it.unit_kind || 'nav', asset_type: it.asset_type });
}

// Distribution scale positions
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
        <p class="page-sub">公开真实数据，可按 7 日年化、万份收益与净值自主排序对比；排序仅供横向参考，不构成产品推荐。</p>
      </div>
    </section>

    <!-- Watchlist pool -->
    <section class="card" style="margin-bottom:16px">
      <div class="card-head">
        <div>
          <h2 class="card-title">我的自选观察池 <span class="badge b-muted" style="margin-left:4px">{{ s.watchlistItems.length }}</span></h2>
          <p class="card-sub">常看的产品放在这里，曲线和净值自动更新</p>
        </div>
      </div>
      <div v-if="!s.watchlistItems.length" class="empty-mini">自选池还是空的。在下方选品列表点「自选」，或在顶部搜索产品加入。</div>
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
              <div class="muted xs">{{ w.unit_kind === 'income' ? '万份收益' : '单位净值' }}</div>
              <div class="strong num">{{ w.unit_kind === 'income' ? fmtNum(w.metrics?.wanshou, 4) : fmtNum(w.metrics?.unit_nav, 4) }}</div>
            </div>
            <div class="text-r">
              <div class="muted xs">7 日年化</div>
              <div class="strong num">{{ w.metrics?.yield7d_pct !== null && w.metrics?.yield7d_pct !== undefined ? fmtNum(w.metrics.yield7d_pct) + '%' : '—' }}</div>
            </div>
          </div>
          <div class="muted xs" style="margin:6px 0 10px">{{ w.manager_short || '—' }} · 归属 {{ w.metrics?.as_of || '—' }}</div>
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
        <div class="seg picker-tabs" role="tablist">
          <button v-for="t in tabs" :key="t.key" type="button" role="tab" :class="{ active: p.tab === t.key }" @click="app.setPickerFilter({ tab: t.key })">{{ t.label }}</button>
        </div>
      </div>

      <!-- Filter bar -->
      <div class="filter-bar">
        <div class="filter-kw">
          <AppIcon name="search" :size="15" class="filter-ic" />
          <input :value="kw" class="input" style="padding-left:32px" placeholder="筛选名称 / 代码 / 管理人" @input="onKw" />
        </div>
        <select class="select filter-risk" :value="p.risk" aria-label="风险等级筛选" @change="app.setPickerFilter({ risk: $event.target.value })">
          <option value="">风险不限</option>
          <option value="R1">R1 低风险</option>
          <option value="R2">R2 中低风险</option>
          <option value="R3">R3 中风险</option>
          <option value="R4">R4 中高风险</option>
          <option value="R5">R5 高风险</option>
        </select>
        <label v-if="isBankTab" class="check-line filter-check">
          <input type="checkbox" :checked="p.onlyOpen" @change="app.setPickerFilter({ onlyOpen: $event.target.checked })" /> <span>只看在售 / 近期披露</span>
        </label>
        <label class="check-line filter-check">
          <input type="checkbox" :checked="p.onlyIncome" @change="app.setPickerFilter({ onlyIncome: $event.target.checked })" /> <span>只看万份收益型</span>
        </label>
        <select class="select filter-sort" :value="p.sortBy || 'date'" aria-label="排序方式" @change="app.setPickerSort($event.target.value)">
          <option value="date">按归属日期（默认）</option>
          <option value="yield7d">7 日年化 从高到低</option>
          <option value="yield7d_asc">7 日年化 从低到高</option>
          <option value="wanshou">万份收益 从高到低</option>
          <option value="wanshou_asc">万份收益 从低到高</option>
          <option value="unit_nav">单位净值 从高到低</option>
          <option value="code">按代码</option>
          <option value="name">按名称</option>
        </select>
        <button type="button" class="btn btn-sm btn-ghost" @click="resetFilters">重置筛选</button>
      </div>
      <p v-if="isBankTab" class="muted xs filter-hint">
        {{ p.onlyOpen ? '默认只显示近 30 天内有最新净值 / 万份收益披露的在售产品（含节假日预披露）；取消勾选可查看历史全部产品。实际可申购状态以银行 App 为准。' : '当前显示该行全部披露产品（含历史已到期 / 非在售），请结合归属日判断是否仍在售。' }}
      </p>
      <p class="muted xs filter-hint" style="margin-top:2px">排序按各自最新一期公开披露数据计算，无披露值排在末尾；仅便于横向对比，不构成产品推荐或收益承诺，请同时看风险等级与归属日。</p>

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
      <div class="pager-bar">
        <span class="muted small">共 <strong>{{ p.total || 0 }}</strong> 只 · 第 {{ p.page }} / {{ totalPages }} 页</span>
        <div class="btn-row" style="gap:6px">
          <button type="button" class="btn btn-sm btn-ghost" :disabled="p.page <= 1 || p.loading" @click="app.pickerPage(-1)"><AppIcon name="chevronLeft" :size="14" /> 上一页</button>
          <button type="button" class="btn btn-sm btn-ghost" :disabled="p.page >= totalPages || p.loading" @click="app.pickerPage(1)">下一页 <AppIcon name="chevronRight" :size="14" /></button>
        </div>
      </div>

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
                <th>管理人 / 风险</th>
                <th class="num-r sort-th" title="点击按万份收益排序" @click="app.setPickerSort('wanshou', { toggle: true })">万份收益 / 单位净值<span class="sort-ind">{{ sortArrow('wanshou') }}</span></th>
                <th class="num-r sort-th" title="点击按 7 日年化排序" @click="app.setPickerSort('yield7d', { toggle: true })">7 日年化<span class="sort-ind">{{ sortArrow('yield7d') }}</span></th>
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
                <td><div class="small">{{ itemMgr(it) || '—' }}</div><span v-if="it.risk_level" class="badge b-blue" style="margin-top:4px">{{ it.risk_level }}</span></td>
                <td class="num-r">
                  <template v-if="it.unit_kind === 'income' || (itemWanshou(it) !== undefined && itemWanshou(it) !== null)">
                    <div class="strong num">{{ fmtNum(itemWanshou(it), 4) }}</div>
                    <div class="muted xs">万份收益</div>
                  </template>
                  <template v-else>
                    <div class="strong num">{{ itemNav(it) !== undefined && itemNav(it) !== null ? fmtNum(itemNav(it), 4) : '—' }}</div>
                    <div class="muted xs">单位净值</div>
                  </template>
                </td>
                <td class="num-r"><div class="num" :class="itemY7(it) !== undefined && itemY7(it) !== null ? 'strong up-text' : 'muted'">{{ itemY7(it) !== undefined && itemY7(it) !== null ? fmtNum(itemY7(it)) + '%' : '—' }}</div></td>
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
            <div class="muted xs" style="margin-top:6px">{{ itemMgr(it) || '—' }} · {{ tierInfo(it.data_tier).label }}</div>
            <div class="picker-mcard-nums">
              <div>
                <span class="muted xs">{{ it.unit_kind === 'income' ? '万份收益' : '单位净值' }}</span>
                <strong class="num" style="margin-left:6px">{{ it.unit_kind === 'income' ? fmtNum(itemWanshou(it), 4) : fmtNum(itemNav(it), 4) }}</strong>
              </div>
              <div>
                <span class="muted xs">7 日年化</span>
                <strong class="num" :class="itemY7(it) !== undefined && itemY7(it) !== null ? 'up-text' : 'muted'" style="margin-left:6px">{{ itemY7(it) !== undefined && itemY7(it) !== null ? fmtNum(itemY7(it)) + '%' : '—' }}</strong>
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

      <div class="pager-bar" style="border-top:1px solid var(--border); border-bottom:none; margin-top:8px">
        <span class="muted small">共 {{ p.total || 0 }} 只 · 第 {{ p.page }} / {{ totalPages }} 页</span>
        <div class="btn-row" style="gap:6px">
          <button type="button" class="btn btn-sm btn-ghost" :disabled="p.page <= 1 || p.loading" @click="app.pickerPage(-1)">上一页</button>
          <button type="button" class="btn btn-sm btn-ghost" :disabled="p.page >= totalPages || p.loading" @click="app.pickerPage(1)">下一页</button>
        </div>
      </div>
    </section>

    <footer class="app-footer-note">数据来自公开渠道，仅供参考，不构成投资建议；实际净值与购买状态以银行 App 及管理人公告为准。</footer>
  </div>
</template>
