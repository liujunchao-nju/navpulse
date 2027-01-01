<script setup>
import { computed } from 'vue';
import { useApp } from '../runtime/useApp.js';
import AppIcon from './AppIcon.vue';
import LazyEChart from './LazyEChart.vue';
import AnimatedMoney from './AnimatedMoney.vue';
import { tierInfo, openStatusInfo, assetLabel, fmtNum, trendClass } from './utils.js';

const app = useApp();
const d = computed(() => app.state.detail);
const inst = computed(() => d.value.instrument || {});
const isIncome = computed(() => (inst.value.unit_kind || '') === 'income');
const tier = computed(() => tierInfo(d.value.data_tier || inst.value.data_tier));
const openSt = computed(() => openStatusInfo(inst.value.open_status));
const watched = computed(() => app.state.watchlist.indexOf(d.value.key) >= 0);
const comparing = computed(() => app.state.compare.keys.indexOf(d.value.key) >= 0);

const metricItems = computed(() => {
  const m = d.value.metrics || {};
  const out = [];
  const push = (label, val, suffix = '', cls = '') => { if (val !== null && val !== undefined && val !== '' && !Number.isNaN(Number(val))) out.push({ label, val: Number(val).toFixed(label === '单位净值' ? 4 : (suffix === ' 元' ? 4 : 2)) + suffix, cls }); };
  push('官方 7 日年化', m.yield7d_pct, '%');
  push('自算 7 日复利年化', m.calc_yield7d_compound_pct, '%');
  push('近 7 日均万份收益', m.avg7_wanshou, ' 元');
  push('单位净值', m.unit_nav, '', '');
  push('万份收益', m.wanshou, ' 元');
  push('净值未更新天数', m.stale_days, ' 天');
  push('近 60 日最大回撤', m.drawdown_60d_pct, '%');
  return out;
});

const chartOption = computed(() => {
  const rows = Array.isArray(d.value.series) ? d.value.series.slice(-180) : [];
  const dates = rows.map((r) => String(r.date || '').slice(5));
  const vals = rows.map((r) => {
    if (isIncome.value) return Number(r.wanshou ?? r.value ?? 0);
    return Number(r.nav ?? r.unit_nav ?? r.value ?? 0);
  });
  const name = isIncome.value ? '万份收益（元）' : '单位净值';
  const color = isIncome.value ? '#C8372D' : '#1E3A5F';
  return {
    tooltip: { trigger: 'axis', valueFormatter: (v) => (v === null || v === undefined ? '—' : Number(v).toFixed(isIncome.value ? 4 : 4)) },
    xAxis: { type: 'category', data: dates, boundaryGap: false },
    yAxis: { type: 'value', scale: true, axisLabel: { formatter: (v) => Number(v).toFixed(isIncome.value ? 2 : 4) } },
    series: [{ name, type: 'line', data: vals, smooth: true, symbol: 'none', lineStyle: { width: 2.2, color }, itemStyle: { color }, areaStyle: { color: isIncome.value ? 'rgba(200,55,45,0.08)' : 'rgba(30,58,95,0.08)' } }],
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
</script>

<template>
  <transition name="fade">
    <div v-if="d.open" class="drawer-mask" @click="app.closeDetail()" />
  </transition>
  <transition name="drawer">
    <aside v-if="d.open" class="detail-drawer" role="dialog" aria-modal="true" aria-label="产品详情">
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
            <button v-if="(d.data_tier || inst.data_tier) !== 'full_series'" type="button" class="btn btn-ghost btn-sm" @click="app.subscribeDetailCurve()">
              订阅历史曲线
            </button>
          </div>

          <div class="section-block" style="margin-top:18px">
            <div class="card-sub-title">{{ isIncome ? '万份收益走势（元 / 每万份）' : '单位净值走势' }} <span class="muted small">（近 180 个披露点）</span></div>
            <LazyEChart v-if="d.series && d.series.length" :option="chartOption" :height="230" :eager="true" />
            <div v-else class="empty-mini">暂无本地历史曲线。{{ (d.data_tier || inst.data_tier) !== 'full_series' ? '可点击上方「订阅历史曲线」，或手工补录净值。' : '稍后刷新公开数据试试。' }}</div>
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
.drawer-enter-active, .drawer-leave-active { transition: transform 260ms var(--ease-out); }
.drawer-enter-from, .drawer-leave-to { transform: translateX(102%); }
.drawer-skeleton { display: grid; gap: 14px; padding-top: 8px; }
.sk { border-radius: 8px; background: var(--skeleton-bg); animation: skPulse 1.2s ease-in-out infinite; }
.sk-line { height: 18px; } .sk-box { height: 230px; }
.w40 { width: 40%; } .w60 { width: 60%; } .w80 { width: 80%; }
@keyframes skPulse { 50% { opacity: 0.55; } }
</style>
