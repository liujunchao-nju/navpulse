<script setup>
import { ref, watch, computed, onBeforeUnmount } from 'vue';
import { trendClass } from './utils.js';

const props = defineProps({
  value: { type: [Number, String], default: 0 },
  digits: { type: Number, default: 2 },
  signed: { type: Boolean, default: false },
  prefix: { type: String, default: '¥' },
  suffix: { type: String, default: '' },
  hide: { type: Boolean, default: false },
  colored: { type: Boolean, default: true },
});

const displayNum = ref(Number(props.value || 0));
let rafId = null;
let animToken = 0;

function prefersReduced() {
  try { return typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches; }
  catch (e) { return false; }
}

watch(() => props.value, (nv, ov) => {
  const target = Number(nv || 0);
  const from = Number(displayNum.value || 0);
  animToken++;
  const token = animToken;
  if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
  if (props.hide || prefersReduced() || !Number.isFinite(target) || Math.abs(target - from) < 1e-9) {
    displayNum.value = target;
    return;
  }
  const start = performance.now();
  const dur = 350;
  const tick = (now) => {
    if (token !== animToken) return;
    const t = Math.min(1, (now - start) / dur);
    const e = 1 - Math.pow(1 - t, 3); // easeOutCubic
    displayNum.value = from + (target - from) * e;
    if (t < 1) rafId = requestAnimationFrame(tick);
    else { displayNum.value = target; rafId = null; }
  };
  rafId = requestAnimationFrame(tick);
}, { immediate: true });

onBeforeUnmount(() => { animToken++; if (rafId) cancelAnimationFrame(rafId); });

const cls = computed(() => props.colored ? trendClass(props.value) : '');
const text = computed(() => {
  if (props.hide) return '••••';
  const n = Number(displayNum.value || 0);
  const abs = Math.abs(n).toLocaleString('zh-CN', { minimumFractionDigits: props.digits, maximumFractionDigits: props.digits });
  const sign = props.signed ? (n > 0 ? '+' : n < 0 ? '-' : '') : (n < 0 ? '-' : '');
  return sign + props.prefix + abs + props.suffix;
});
</script>

<template>
  <span class="am-num" :class="cls">{{ text }}</span>
</template>

<style scoped>
.am-num { font-variant-numeric: tabular-nums; white-space: nowrap; }
</style>
