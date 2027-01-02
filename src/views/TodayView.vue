<script setup>
import { ref, computed, watch, onMounted } from 'vue';
import { useApp } from '../runtime/useApp.js';
import AppIcon from '../components/AppIcon.vue';
import AnimatedMoney from '../components/AnimatedMoney.vue';
import LazyEChart from '../components/LazyEChart.vue';
import SegmentedControl from '../components/SegmentedControl.vue';
import { fmtMoney, fmtSigned, trendClass, assetLabel, shortMd } from '../components/utils.js';

const app = useApp();
const s = computed(() => app.state);
const ys = computed(() => s.value.overview.yesterday_summary || {});
const totals = computed(() => s.value.overview.totals || {});
const hide = computed(() => s.value.hideAmounts);

const detailOpen = ref(true);
const range = ref('30');
const dismissed = ref([]);

const todayMd = computed(() => {
  const t = ys.value.target_date || ys.value.expected_date || '';
  if (!t) return '';
  const parts = String(t).split('-');
  return parts.length === 3 ? `${Number(parts[1])}月${Number(parts[2])}日` : t;
});

const showWaiting = computed(() => Number(ys.value.updated_count || 0) === 0 && Number(ys.value.total_count || 0) > 0 && !ys.value.is_yesterday_complete);

const greeting = computed(() => {
  const h = new Date().getHours();
  if (h < 11) return '早上好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
});

const hasHoldings = computed(() => {
  if ((s.value.positions || []).length > 0 || Number(ys.value.total_count || 0) > 0) return true;
  return (s.value.overview.positions || []).some((p) => Number(p.shares || 0) > 1e-6 || Number(p.market_value || 0) > 0.01);
});

const summaryLine = computed(() => {
  const total = Number(ys.value.total_count || 0);
  const upd = Number(ys.value.updated_count || 0);
  if (!total) return '还没记录持仓收益。可以先去挑一只适合自己的产品，买入后回来点「记一笔」，这里每天帮你算收益。';
  if (upd === 0) return `${todayMd.value || '昨日'}的净值暂未更新到昨天，一般晚间 20 点后陆续披露，不用着急。`;
  if (ys.value.is_yesterday_complete || upd >= total) return `${todayMd.value || '昨日'}已全部披露（${upd}/${total} 只），昨日已出收益合计如下。`;
  return `${todayMd.value || '昨日'}已披露 ${upd}/${total} 只，已出收益合计如下，其余披露后会自动补上。`;
});

function goPickerWith(patch) {
  if (patch) app.setPickerFilter(patch);
  app.go('picker');
}

function goStarter(kind) {
  const baseReset = { keyword: '', manager: '', risk: '', horizon: '', onlyIncome: false, fundCategory: '', page: 1 };
  if (kind === 'steady') {
    goPickerWith({ ...baseReset, tab: 'ccb', steadyOnly: true, onlyOpen: true });
  } else if (kind === 'fund') {
    goPickerWith({ ...baseReset, tab: 'fund', steadyOnly: false });
  } else if (kind === 'watch') {
    goPickerWith({ ...baseReset, tab: 'watch', steadyOnly: false });
  }
}

const quickToolsOpen = ref(typeof window !== 'undefined' ? window.innerWidth > 900 : true);
function onQuickToggle(e) {
  quickToolsOpen.value = !!(e && e.target && e.target.open);
}

const totalAssets = computed(() => {
  if (totals.value.total_assets !== undefined && totals.value.total_assets !== null) return totals.value.total_assets;
  return Number(totals.value.confirmed_market_value || 0) + Number(totals.value.in_transit || 0);
});

const rangeGainVal = computed(() => {
  if (range.value === '7' && Array.isArray(s.value.overview.series) && s.value.overview.series.length) {
    return s.value.overview.series.slice(-7).reduce((acc, r) => acc + Number(r.gain || 0), 0);
  }
  return totals.value.period_gain || 0;
});

const visibleNotices = computed(() => (s.value.dataHealthNotices || []).filter((n) => !dismissed.value.includes(n.text)));

function moneyOrHide(v) {
  return hide.value ? '••••' : '¥' + fmtMoney(v);
}

// Trend chart option
const trendOption = computed(() => {
  const rows = Array.isArray(s.value.overview.series) ? s.value.overview.series : [];
  const dates = rows.map((r) => String(r.date || '').slice(5));
  const hidden = hide.value;
  const gains = hidden ? rows.map(() => 0) : rows.map((r) => Number(Number(r.gain || 0).toFixed(2)));
  const lineColor = hidden ? '#8C97A8' : '#C8372D';
  return {
    tooltip: { trigger: 'axis', valueFormatter: (v) => (hidden ? '••••（已防窥）' : '¥' + Number(v || 0).toFixed(2)) },
    xAxis: { type: 'category', data: dates, boundaryGap: false },
    yAxis: hidden
      ? { type: 'value', min: -1, max: 1, axisLabel: { formatter: () => '••••' } }
      : { type: 'value', scale: true, axisLabel: { formatter: (v) => '¥' + (Math.abs(v) < 100 ? Number(v).toFixed(2) : Math.round(v)) } },
    series: [{
      name: '当日区间收益（元）', type: 'line', data: gains, smooth: hidden ? 0 : 0.25, symbol: 'circle', symbolSize: 5, showSymbol: false,
      lineStyle: { width: 2.4, color: lineColor }, itemStyle: { color: lineColor },
      areaStyle: { color: hidden ? 'rgba(140,151,168,0.05)' : 'rgba(200,55,45,0.08)' },
    }],
  };
});

const rangeOptions = [
  { value: '7', label: '近7天' },
  { value: '30', label: '近30天' },
];

// Asset allocation bars
const ALLOC_COLORS = ['#1E3A5F', '#C8372D', '#D98A0B', '#3B6CB0', '#1D8A63', '#7C6BB0'];
const allocBars = computed(() => {
  const arr = s.value.overview.by_asset_type || [];
  const sum = arr.reduce((a, x) => a + Number(x.market_value || x.value || 0), 0) || 1;
  return arr.map((x, i) => {
    const mv = Number(x.market_value || x.value || 0);
    return {
      key: x.key || i,
      label: x.label || assetLabel(x.key),
      mv,
      pct: Math.min(100, (mv / sum) * 100),
      color: ALLOC_COLORS[i % ALLOC_COLORS.length],
    };
  });
});

// Calendar
function curYm() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
const calMonth = ref(curYm());
const calMap = ref({});
const calLoading = ref(false);
const selectedDay = ref('');
let calSeq = 0;
let calInitDone = false;

watch(() => ys.value.target_date || ys.value.expected_date, (d) => {
  if (!calInitDone && d && /^\d{4}-\d{2}/.test(String(d))) {
    calInitDone = true;
    calMonth.value = String(d).slice(0, 7);
  }
}, { immediate: true });

async function loadCalendar() {
  const seq = ++calSeq;
  calLoading.value = true;
  try {
    const m = await app.getCalendarMonth(calMonth.value);
    if (seq === calSeq) calMap.value = m || {};
  } catch (e) {
    if (seq === calSeq) calMap.value = {};
  } finally {
    if (seq === calSeq) calLoading.value = false;
  }
}

const calTitle = computed(() => {
  const [y, m] = calMonth.value.split('-').map(Number);
  return `${y}年${m}月`;
});

const calCells = computed(() => {
  const [y, m] = calMonth.value.split('-').map(Number);
  const days = new Date(y, m, 0).getDate();
  const lead = (new Date(y, m - 1, 1).getDay() + 6) % 7; // Monday first
  const todayIso = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')}`;
  const cells = [];
  for (let i = 0; i < lead; i++) cells.push({ blank: true, key: 'b' + i });
  for (let d = 1; d <= days; d++) {
    const iso = `${calMonth.value}-${String(d).padStart(2, '0')}`;
    const has = Object.prototype.hasOwnProperty.call(calMap.value, iso) && calMap.value[iso] !== null && calMap.value[iso] !== undefined;
    const val = has ? Number(calMap.value[iso]) : 0;
    const dow = (lead + d - 1) % 7;
    cells.push({ key: iso, day: d, date: iso, has, val, future: iso > todayIso, weekend: dow >= 5, cls: !has ? 'cal-empty' : val > 0 ? 'cal-pos' : val < 0 ? 'cal-neg' : 'cal-zero' });
  }
  return cells;
});

const calDir = ref('next');
function shiftMonth(delta) {
  const [y, m] = calMonth.value.split('-').map(Number);
  const dt = new Date(y, m - 1 + delta, 1);
  calDir.value = delta >= 0 ? 'next' : 'prev';
  calMonth.value = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
  selectedDay.value = '';
}

function pickDay(cell) {
  if (!cell.has) return;
  selectedDay.value = selectedDay.value === cell.date ? '' : cell.date;
}

watch(calMonth, loadCalendar);
onMounted(loadCalendar);
</script>

<template>
  <div class="view-page" data-testid="view-today">
    <!-- Greeting & refresh -->
    <section class="today-top">
      <div>
        <h1 class="page-title">{{ greeting }}，今天也稳稳的</h1>
        <p class="page-sub">{{ summaryLine }}</p>
      </div>
      <div class="today-refresh">
        <button type="button" class="btn btn-primary" :disabled="s.refreshing || s.overviewLoading" data-testid="refresh-market-btn" @click="app.refreshMarket({ silent: false })">
          <span v-if="s.refreshing || s.overviewLoading" class="spinner light" />
          <AppIcon v-else name="refresh" :size="15" />
          {{ s.refreshing || s.overviewLoading ? '正在更新…' : '更新净值' }}
        </button>
        <div class="refresh-meta">
          <div v-if="s.lastRefreshAt">本机上次检查：{{ s.lastRefreshAt }}</div>
          <div v-if="s.marketStatus.generated_at">公开数据时点：{{ s.marketStatus.generated_at }}</div>
        </div>
      </div>
    </section>

    <!-- New buyer starter guide -->
    <section v-if="!hasHoldings" class="card starter-card" data-testid="starter-guide-card">
      <div class="starter-title">还没买？先去挑一挑</div>
      <p class="starter-sub">先想清楚这笔钱多久要用、能接受多大波动。看好后复制产品代码去银行 App 或基金平台购买，本站不代买。</p>
      <div class="starter-actions">
        <button type="button" class="btn btn-primary" data-testid="starter-steady-btn" @click="goStarter('steady')">挑稳健理财</button>
        <button type="button" class="btn btn-soft" data-testid="starter-fund-btn" @click="goStarter('fund')">挑公募基金</button>
        <button type="button" class="btn btn-ghost" data-testid="starter-watch-btn" @click="goStarter('watch')">看我的自选</button>
      </div>
      <p class="muted xs" style="margin-top:10px">已经买过了？直接点「记一笔」记上持仓，每天自动帮你算收益。</p>
    </section>

    <!-- Health notices -->
    <div v-for="n in visibleNotices" :key="n.text" class="notice-banner" :class="n.type === 'warn' ? 'notice-warn' : 'notice-info'">
      <AppIcon name="info" :size="16" />
      <span>{{ n.text }}</span>
      <button type="button" class="icon-btn sm" aria-label="关闭提示" @click="dismissed.push(n.text)"><AppIcon name="close" :size="14" /></button>
    </div>

    <!-- Yesterday hero card -->
    <section class="card hero-card" :class="{ 'hero-card-compact': !hasHoldings }" data-testid="yesterday-card">
      <template v-if="hasHoldings">
        <div class="hero-main">
          <div class="hero-left">
            <div class="hero-label">昨日收益<span class="hero-date">（基准日 {{ ys.target_date || ys.expected_date || '待确定' }}）</span></div>
            <div class="hero-amount" :class="{ waiting: showWaiting }">
              <span v-if="showWaiting" data-testid="waiting-text">等待披露</span>
              <AnimatedMoney v-else :value="Number(ys.yesterday_settled_gain || 0)" signed colored :hide="hide" />
            </div>
            <div class="tag-row" style="margin-top:14px">
              <span class="badge" :class="Number(ys.updated_count || 0) > 0 ? 'b-ok' : 'b-muted'">已更新 {{ ys.updated_count || 0 }}/{{ ys.total_count || 0 }} 只</span>
              <span v-if="Number(ys.stale_count || 0) > 0" class="badge b-warn">待披露 {{ ys.stale_count }} 只</span>
              <span v-if="ys.is_yesterday_complete" class="badge b-ok">昨日已完整披露</span>
            </div>
            <div class="latest-total-line">
              <span>全部持仓最近一期收益合计：<strong class="num" :class="trendClass(ys.latest_gain_total)">{{ hide ? '••••' : (Number(ys.latest_gain_total || 0) >= 0 ? '+' : '') + '¥' + fmtMoney(ys.latest_gain_total) }}</strong></span>
              <span class="muted xs">（含不同净值归属日，非全属昨天）</span>
            </div>
          </div>
          <div class="hero-right">
            <button type="button" class="btn btn-soft" @click="detailOpen = !detailOpen">
              {{ detailOpen ? '收起明细' : '看明细' }} <AppIcon name="chevronDown" :size="15" :style="{ transform: detailOpen ? 'rotate(180deg)' : 'none', transition: 'transform 170ms' }" />
            </button>
            <div class="muted xs hero-side-note">按各产品实际净值归属日计算</div>
          </div>
        </div>

        <div class="collapse-grid" :class="{ 'is-open': detailOpen }">
          <div class="collapse-grid-inner">
            <div class="ys-detail">
              <div v-if="!ys.items || !ys.items.length" class="muted small" style="padding:10px 0">暂无持仓收益明细。添加持仓并记一笔后，这里会逐只列出。</div>
              <div v-for="(it, i) in ys.items" :key="it.key || i" class="ys-item">
                <div class="ys-item-left">
                  <div class="strong ellipsis">{{ it.name }}</div>
                  <div class="muted xs">归属日 {{ it.val_date || '—' }} · {{ it.unit_kind === 'income' ? '现金类按万份收益估算' : '净值型按净值差计算' }}</div>
                </div>
                <div class="ys-item-right">
                  <AnimatedMoney :value="Number(it.latest_gain || 0)" signed :hide="hide" />
                  <span class="badge" :class="it.is_updated_to_yesterday ? 'b-ok' : 'b-warn'">{{ it.is_updated_to_yesterday ? '已更新至昨日' : '净值停在 ' + shortMd(it.val_date) }}</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </template>
      <div v-else class="hero-empty-row">
        <div>
          <div class="hero-label">昨日收益</div>
          <p class="muted small" style="margin-top:6px">记一笔持仓后，这里会显示昨日收益与每只产品的收益明细。</p>
        </div>
        <button type="button" class="btn btn-soft btn-sm" @click="app.openTxModal()">记一笔</button>
      </div>
    </section>


    <!-- 3 KPI cards -->
    <section class="kpi-grid">
      <div class="card kpi-card">
        <div class="kpi-label">总资产（含在途）</div>
        <div class="kpi-val">{{ moneyOrHide(totalAssets) }}</div>
        <div class="kpi-sub">持仓市值 {{ moneyOrHide(totals.confirmed_market_value) }} + 在途待确认 {{ moneyOrHide(totals.in_transit) }}</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-head-row">
          <div class="kpi-label">区间收益</div>
          <SegmentedControl :model-value="range" :options="rangeOptions" size="sm" aria-label="区间收益范围" @update:model-value="range = String($event)" />
        </div>
        <div class="kpi-val"><AnimatedMoney :value="Number(rangeGainVal)" signed :hide="hide" /></div>
        <div class="kpi-sub">{{ range === '7' ? '按最近 7 个披露日收益加总' : '近 30 天净值归属区间合计' }}</div>
      </div>
      <div class="card kpi-card">
        <div class="kpi-label">持有浮动盈亏</div>
        <div class="kpi-val"><AnimatedMoney :value="Number(totals.float_pnl || 0)" signed :hide="hide" /></div>
        <div class="kpi-sub">当前持仓相对买入成本浮盈浮亏{{ totals.realized_pnl ? ' · 已实现 ' + moneyOrHide(totals.realized_pnl) : '' }}</div>
      </div>
    </section>

    <!-- Chart + Allocation -->
    <section class="grid-2-3" :class="{ 'grid-single': !hasHoldings }">
      <div v-if="hasHoldings" class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">收益曲线</h2>
            <p class="card-sub">按净值归属日统计的每日区间收益（元）</p>
          </div>
          <span class="badge b-muted">近 30 天</span>
        </div>
        <LazyEChart :option="trendOption" :height="248" label="收益曲线" />
        <div v-if="hide" class="chart-privacy-note"><span>防窥模式已开启：曲线已压平，坐标与悬浮提示不显示真实金额。</span></div>
      </div>
      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">资产构成</h2>
            <p class="card-sub">已确认持仓市值占比</p>
          </div>
        </div>
        <div v-if="allocBars.length" class="alloc-list">
          <div v-for="b in allocBars" :key="b.key" class="alloc-row">
            <div class="row-between small" style="margin-bottom:6px">
              <span class="strong">{{ b.label }}</span>
              <span class="muted num">{{ b.pct.toFixed(1) }}% · {{ moneyOrHide(b.mv) }}</span>
            </div>
            <div class="alloc-track"><div class="alloc-fill" :style="{ transform: 'scaleX(' + (Math.max(1.5, b.pct) / 100).toFixed(4) + ')', background: b.color }" /></div>
          </div>
        </div>
        <div v-else class="alloc-empty">
          <div class="alloc-illus"><span /><span /><span /></div>
          <p class="muted small">还没有持仓构成。去「记一笔」或「选品」添加第一笔，这里会出现你的资产配置条。</p>
          <button type="button" class="btn btn-soft btn-sm" @click="app.openTxModal()">记第一笔</button>
        </div>
      </div>
    </section>

    <!-- Calendar + Quick actions -->
    <section class="grid-2-3" style="margin-top:16px">
      <div class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">收益归属日历</h2>
            <p class="card-sub">涨红跌绿，点击有色日期格子看当日合计</p>
          </div>
          <div class="cal-nav">
            <button type="button" class="icon-btn sm" aria-label="上一月" @click="shiftMonth(-1)"><AppIcon name="chevronLeft" :size="16" /></button>
            <span class="cal-month-title">{{ calTitle }}</span>
            <button type="button" class="icon-btn sm" aria-label="下一月" @click="shiftMonth(1)"><AppIcon name="chevronRight" :size="16" /></button>
          </div>
        </div>
        <div class="cal-weekdays">
          <span v-for="w in ['一','二','三','四','五','六','日']" :key="w">{{ w }}</span>
        </div>
        <transition :name="calDir === 'next' ? 'cal-next' : 'cal-prev'" mode="out-in">
          <div class="cal-grid" :key="calMonth">
            <template v-for="c in calCells" :key="c.key">
              <div v-if="c.blank" class="cal-cell cal-blank" />
              <button
                v-else
                type="button"
                class="cal-cell"
                :class="[c.cls, { weekend: c.weekend && !c.has, selected: selectedDay === c.date }]"
                :disabled="!c.has"
                @click="pickDay(c)"
              >
                <span class="cal-day">{{ c.day }}</span>
                <span v-if="c.has && hide" class="cal-signal-dot" :class="c.val > 0 ? 'dot-up' : c.val < 0 ? 'dot-down' : 'dot-zero'" />
                <span v-else-if="c.has" class="cal-gain num">{{ fmtSigned(c.val, Math.abs(c.val) >= 100 ? 0 : 2) }}</span>
                <span v-else class="cal-dot">·</span>
              </button>
            </template>
          </div>
        </transition>
        <transition name="fade">
          <div v-if="selectedDay" class="cal-detail-pop">
            <div class="row-between">
              <strong class="small">{{ selectedDay }} 当日合计收益</strong>
              <AnimatedMoney :value="Number(calMap[selectedDay] || 0)" signed :hide="hide" />
            </div>
          </div>
        </transition>
      </div>

      <details class="card quick-card quick-details" :open="quickToolsOpen" @toggle="onQuickToggle">
        <summary class="quick-summary">
          <span>
            <strong class="quick-summary-title">数据导入与备份</strong>
            <span class="muted xs quick-summary-sub">批量粘贴 · CSV 导入 · 备份换机 · 安装到桌面</span>
          </span>
          <AppIcon name="chevronDown" :size="16" class="muted quick-chevron" />
        </summary>
        <div class="quick-grid" style="margin-top:12px">
          <button type="button" class="quick-item" @click="app.openModal('pasteImport')">
            <span class="quick-ic"><AppIcon name="copy" :size="18" /></span>
            <span class="quick-txt"><strong>批量粘贴导入</strong><small>银行 App 文字一键识别</small></span>
            <AppIcon name="chevronRight" :size="15" class="muted" />
          </button>
          <button type="button" class="quick-item" @click="app.openModal('csvImport')">
            <span class="quick-ic"><AppIcon name="upload" :size="18" /></span>
            <span class="quick-txt"><strong>CSV 表格导入</strong><small>Excel 记录一次导入</small></span>
            <AppIcon name="chevronRight" :size="15" class="muted" />
          </button>
          <button type="button" class="quick-item" @click="app.openTokenModal('export')">
            <span class="quick-ic"><AppIcon name="shield" :size="18" /></span>
            <span class="quick-txt"><strong>备份与换机</strong><small>加密口令防丢失</small></span>
            <AppIcon name="chevronRight" :size="15" class="muted" />
          </button>
          <button type="button" class="quick-item" @click="app.openTokenModal('install')">
            <span class="quick-ic"><AppIcon name="phone" :size="18" /></span>
            <span class="quick-txt"><strong>安装到手机桌面</strong><small>像 App 一样每天点开</small></span>
            <AppIcon name="chevronRight" :size="15" class="muted" />
          </button>
        </div>
      </details>
    </section>

    <footer class="app-footer-note">
      数据来自公开渠道，仅供参考，不构成投资建议；实际净值与购买状态以银行 App 及管理人公告为准。
    </footer>
  </div>
</template>

<style scoped>
.cal-signal-dot { margin-top: 6px; }
.starter-card { margin-bottom: 16px; background: linear-gradient(135deg, var(--primary-soft, rgba(30,58,95,0.07)), var(--surface)); border: 1px solid var(--border); }
.starter-title { font-size: 18px; font-weight: 700; color: var(--text); letter-spacing: -0.01em; }
.starter-sub { font-size: 13px; color: var(--text-secondary); line-height: 1.6; margin-top: 6px; }
.starter-actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 14px; }
.hero-card-compact { padding-top: 16px; padding-bottom: 16px; }
.hero-empty-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.grid-single { grid-template-columns: 1fr; }
.quick-details { align-self: start; }
.quick-summary { display: flex; align-items: center; justify-content: space-between; gap: 10px; cursor: pointer; list-style: none; user-select: none; }
.quick-summary::-webkit-details-marker { display: none; }
.quick-summary-title { display: block; font-size: 15px; font-weight: 650; color: var(--text); }
.quick-summary-sub { display: block; margin-top: 3px; line-height: 1.4; }
.quick-chevron { transition: transform 220ms var(--ease-spring, cubic-bezier(0.32, 0.72, 0, 1)); }
.quick-details[open] .quick-chevron { transform: rotate(180deg); }
@media (max-width: 900px) {
  .starter-card { padding: 16px 14px; }
  .starter-title { font-size: 16.5px; }
  .starter-actions .btn { flex: 1 1 auto; }
}
@media (prefers-reduced-motion: reduce) {
  .quick-chevron { transition: none; }
}
</style>
