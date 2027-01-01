<script setup>
import { ref, onMounted, onBeforeUnmount, watch, nextTick, computed } from 'vue';

const props = defineProps({
  option: { type: Object, default: null },
  height: { type: [Number, String], default: 240 },
  eager: { type: Boolean, default: false },
  label: { type: String, default: '' },
});

const host = ref(null);
const boxRef = ref(null);
const ready = ref(false);
let echartsMod = null;
let chart = null;
let io = null;
let ro = null;
let mo = null;
let inited = false;
let pendingOption = null;

const boxStyle = computed(() => ({ height: (typeof props.height === 'number' ? props.height + 'px' : props.height) }));

// Lightweight inline SVG preview while ECharts chunk loads (no layout shift)
const svgPath = computed(() => {
  const ser = props.option && props.option.series && props.option.series[0];
  const data = (ser && Array.isArray(ser.data) ? ser.data : []).map((d) => (Array.isArray(d) ? Number(d[1]) : Number(d && typeof d === 'object' && 'value' in d ? d.value : d))).filter((n) => Number.isFinite(n));
  if (data.length < 2) return '';
  const min = Math.min(...data, 0), max = Math.max(...data, 1);
  const span = max - min || 1;
  const w = 600, h = 200, pad = 16;
  return data.map((v, i) => {
    const x = pad + (i / (data.length - 1)) * (w - pad * 2);
    const y = h - pad - ((v - min) / span) * (h - pad * 2);
    return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
});

function isDark() {
  return typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme') === 'dark';
}

function buildMergedOption(opt) {
  const dark = isDark();
  const axisColor = dark ? '#A0A8B4' : '#6E6E73';
  const lineColor = dark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)';
  const base = {
    animation: !props.eager,
    animationDuration: 420,
    textStyle: { fontFamily: 'inherit' },
    tooltip: { trigger: 'axis', backgroundColor: dark ? '#232A35' : '#FFFFFF', borderWidth: 0, textStyle: { color: dark ? '#F2F4F8' : '#1D1D1F', fontSize: 12 } },
    grid: { left: 12, right: 16, top: 28, bottom: 12, containLabel: true },
  };
  const merged = Object.assign({}, base, opt || {});
  merged.xAxis = Object.assign({ axisLine: { lineStyle: { color: lineColor } }, axisTick: { show: false }, axisLabel: { color: axisColor, fontSize: 11 }, splitLine: { show: false } }, opt && opt.xAxis ? opt.xAxis : {});
  merged.yAxis = Object.assign({ axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: axisColor, fontSize: 11 }, splitLine: { lineStyle: { color: lineColor } } }, opt && opt.yAxis ? opt.yAxis : {});
  if (opt && opt.legend) merged.legend = Object.assign({ textStyle: { color: axisColor, fontSize: 11 } }, opt.legend);
  return merged;
}

async function mountChart() {
  if (inited) return;
  inited = true;
  try {
    const core = await import('echarts/core');
    const [{ LineChart, BarChart }, { GridComponent, TooltipComponent, LegendComponent, MarkLineComponent }, { CanvasRenderer }] = await Promise.all([
      import('echarts/charts'),
      import('echarts/components'),
      import('echarts/renderers'),
    ]);
    core.use([LineChart, BarChart, GridComponent, TooltipComponent, LegendComponent, MarkLineComponent, CanvasRenderer]);
    echartsMod = core;
    await nextTick();
    if (!boxRef.value) { inited = false; return; }
    chart = echartsMod.init(boxRef.value, null, { renderer: 'canvas' });
    chart.setOption(buildMergedOption(pendingOption || props.option || {}), true);
    ready.value = true;
    ro = new ResizeObserver(() => { if (chart) chart.resize(); });
    ro.observe(boxRef.value);
    if (typeof MutationObserver !== 'undefined') {
      mo = new MutationObserver(() => { if (chart && props.option) chart.setOption(buildMergedOption(props.option), true); });
      mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    }
  } catch (e) {
    console.warn('LazyEChart load failed', e);
    inited = false;
  }
}

watch(() => props.option, (opt) => {
  pendingOption = opt;
  if (chart && opt) chart.setOption(buildMergedOption(opt), true);
}, { deep: true });

onMounted(() => {
  if (props.eager) { mountChart(); return; }
  if (typeof IntersectionObserver !== 'undefined' && host.value) {
    io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        if (io) io.disconnect();
        mountChart();
      }
    }, { rootMargin: '120px' });
    io.observe(host.value);
  } else mountChart();
});

onBeforeUnmount(() => {
  if (io) io.disconnect();
  if (ro) ro.disconnect();
  if (mo) mo.disconnect();
  if (chart) { chart.dispose(); chart = null; }
});
</script>

<template>
  <div ref="host" class="lazy-chart" :style="boxStyle" role="img" :aria-label="label || '趋势图'">
    <div v-show="ready" ref="boxRef" class="lazy-chart-canvas" />
    <div v-if="!ready" class="lazy-chart-placeholder">
      <svg v-if="svgPath" viewBox="0 0 600 200" preserveAspectRatio="none" class="lazy-svg">
        <path :d="svgPath" fill="none" stroke="var(--accent)" stroke-width="2.4" stroke-linecap="round" opacity="0.55" />
      </svg>
      <div v-else class="lazy-skeleton-bars">
        <span v-for="i in 8" :key="i" :style="{ height: (28 + ((i * 23) % 55)) + '%' }" />
      </div>
      <div class="lazy-chart-hint">{{ label ? label + ' · ' : '' }}图表加载中…</div>
    </div>
  </div>
</template>

<style scoped>
.lazy-chart { position: relative; width: 100%; }
.lazy-chart-canvas { width: 100%; height: 100%; }
.lazy-chart-placeholder { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; border-radius: 12px; background: var(--surface-2); overflow: hidden; }
.lazy-svg { position: absolute; inset: 16px 12px 26px; width: calc(100% - 24px); height: calc(100% - 42px); }
.lazy-skeleton-bars { position: absolute; inset: 24px 20px 34px; display: flex; align-items: flex-end; gap: 10px; opacity: 0.6; }
.lazy-skeleton-bars span { flex: 1; border-radius: 6px 6px 0 0; background: var(--skeleton-bg); }
.lazy-chart-hint { position: absolute; bottom: 8px; left: 0; right: 0; text-align: center; font-size: 11px; color: var(--text-tertiary); }
</style>
