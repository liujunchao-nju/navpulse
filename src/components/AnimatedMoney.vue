<script setup>
import { ref, watch, computed, onBeforeUnmount } from 'vue';
import { trendClass } from './utils.js';
import { useMotion } from '../composables/useMotion.js';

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
const { prefersReducedMotion, animateValue } = useMotion();
let currentAnim = null;
let rafId = null;

watch([() => props.value, () => props.hide, prefersReducedMotion], ([nv]) => {
  const target = Number(nv || 0);
  const from = Number(displayNum.value || 0);
  if (currentAnim) { currentAnim.cancel(); currentAnim = null; }
  if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
  if (props.hide || prefersReducedMotion.value || !Number.isFinite(target) || Math.abs(target - from) < 1e-9 || typeof requestAnimationFrame !== 'function') {
    displayNum.value = target;
    return;
  }
  const h = animateValue({
    from,
    to: target,
    duration: 350,
    easing: (t) => 1 - Math.pow(1 - t, 3),
    onUpdate: (v) => { displayNum.value = v; },
  });
  if (h && !h.done) currentAnim = h;
  else currentAnim = null;
}, { immediate: true });

onBeforeUnmount(() => { if (currentAnim) currentAnim.cancel(); if (rafId) cancelAnimationFrame(rafId); });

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
