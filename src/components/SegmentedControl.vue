<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue';

const props = defineProps({
  modelValue: { type: [String, Number], default: '' },
  options: { type: Array, default: () => [] },
  size: { type: String, default: '' },
  full: { type: Boolean, default: false },
  ariaLabel: { type: String, default: '分段选择' },
});

const emit = defineEmits(['update:modelValue', 'change']);

const rootRef = ref(null);
const btnRefs = ref([]);
const thumbReady = ref(false);
const thumbX = ref(0);
const thumbY = ref(0);
const thumbW = ref(0);
const thumbH = ref(0);

const normalized = computed(() => (props.options || []).map((o) => {
  if (o && typeof o === 'object') {
    const val = o.value !== undefined ? o.value : o.key;
    const badge = o.badge !== undefined ? o.badge : (o.count ? o.count : undefined);
    return { value: val, label: o.label !== undefined ? o.label : String(val), badge, disabled: !!o.disabled };
  }
  return { value: o, label: String(o), badge: undefined, disabled: false };
}));

const thumbStyle = computed(() => ({
  transform: 'translate3d(' + thumbX.value + 'px,' + thumbY.value + 'px,0)',
  width: thumbW.value + 'px',
  height: thumbH.value + 'px',
}));

let ro = null;
let measureRaf = null;

function measure() {
  const root = rootRef.value;
  if (!root) return;
  const idx = normalized.value.findIndex((o) => o.value === props.modelValue);
  const btns = btnRefs.value || [];
  const btn = idx >= 0 ? btns[idx] : null;
  if (!btn || !btn.offsetWidth || !root.offsetWidth) {
    thumbReady.value = false;
    return;
  }
  thumbX.value = btn.offsetLeft;
  thumbY.value = btn.offsetTop;
  thumbW.value = btn.offsetWidth;
  thumbH.value = btn.offsetHeight;
  thumbReady.value = true;
}

function scheduleMeasure() {
  if (typeof requestAnimationFrame === 'function') {
    if (measureRaf != null) cancelAnimationFrame(measureRaf);
    measureRaf = requestAnimationFrame(() => { measureRaf = null; measure(); });
  } else {
    measure();
  }
}

watch(() => [props.modelValue, normalized.value.length, props.size, props.full], () => {
  nextTick(() => { measure(); scheduleMeasure(); scrollActiveIntoView(false); });
}, { deep: true });

watch(() => props.options, () => nextTick(scheduleMeasure), { deep: true });

function scrollActiveIntoView(smooth = true) {
  const root = rootRef.value;
  const idx = normalized.value.findIndex((o) => o.value === props.modelValue);
  const btn = idx >= 0 ? (btnRefs.value || [])[idx] : null;
  if (!root || !btn) return;
  const left = btn.offsetLeft - 8;
  const right = btn.offsetLeft + btn.offsetWidth + 8;
  if (left < root.scrollLeft) root.scrollTo({ left: Math.max(0, left), behavior: smooth ? 'smooth' : 'auto' });
  else if (right > root.scrollLeft + root.clientWidth) root.scrollTo({ left: right - root.clientWidth, behavior: smooth ? 'smooth' : 'auto' });
}

function select(opt) {
  if (!opt || opt.disabled) return;
  if (opt.value !== props.modelValue) {
    emit('update:modelValue', opt.value);
    emit('change', opt.value);
  }
  nextTick(scheduleMeasure);
}

function onKeydown(e) {
  const list = normalized.value.filter((o) => !o.disabled);
  if (!list.length) return;
  const curIdx = list.findIndex((o) => o.value === props.modelValue);
  let next = curIdx;
  if (e.key === 'ArrowRight') next = curIdx < 0 ? 0 : (curIdx + 1) % list.length;
  else if (e.key === 'ArrowLeft') next = curIdx < 0 ? 0 : (curIdx - 1 + list.length) % list.length;
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = list.length - 1;
  else return;
  e.preventDefault();
  const targetOpt = list[next];
  select(targetOpt);
  const root = rootRef.value;
  if (root) {
    const allBtns = Array.from(root.querySelectorAll('button[role="tab"]'));
    const idxInAll = normalized.value.findIndex((o) => o.value === targetOpt.value);
    if (allBtns[idxInAll]) allBtns[idxInAll].focus();
  }
}

onMounted(() => {
  measure();
  nextTick(() => { scheduleMeasure(); scrollActiveIntoView(false); });
  if (typeof ResizeObserver !== 'undefined' && rootRef.value) {
    ro = new ResizeObserver(() => scheduleMeasure());
    ro.observe(rootRef.value);
  }
  if (typeof window !== 'undefined') window.addEventListener('resize', scheduleMeasure, { passive: true });
  if (typeof document !== 'undefined' && document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => scheduleMeasure()).catch(() => {});
  }
});

onBeforeUnmount(() => {
  if (measureRaf != null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(measureRaf);
  if (ro) ro.disconnect();
  if (typeof window !== 'undefined') window.removeEventListener('resize', scheduleMeasure);
});
</script>

<template>
  <div
    ref="rootRef"
    class="seg np-seg"
    :class="{ 'np-seg-full': full, 'np-seg-sm': size === 'sm', 'np-seg-ready': thumbReady }"
    role="tablist"
    :aria-label="ariaLabel"
    @keydown="onKeydown"
  >
    <span v-show="thumbReady" class="np-seg-thumb" aria-hidden="true" :style="thumbStyle" />
    <button
      v-for="(opt, i) in normalized"
      :key="String(opt.value)"
      :ref="(el) => { if (el) btnRefs[i] = el; }"
      type="button"
      role="tab"
      :aria-selected="opt.value === modelValue"
      :tabindex="opt.value === modelValue ? 0 : -1"
      :disabled="opt.disabled"
      :class="{ active: opt.value === modelValue }"
      @click="select(opt)"
    >
      <span class="np-seg-label">{{ opt.label }}</span>
      <span v-if="opt.badge !== undefined && opt.badge !== null && opt.badge !== ''" class="seg-badge">{{ opt.badge }}</span>
    </button>
  </div>
</template>

<style>
.np-seg {
  position: relative;
  isolation: isolate;
  max-width: 100%;
  scrollbar-width: none;
}
.np-seg::-webkit-scrollbar { display: none; }
.np-seg > button { position: relative; z-index: 1; white-space: nowrap; transition: color var(--motion-micro, 130ms) var(--ease-out), background-color var(--motion-micro, 130ms) var(--ease-out), transform var(--motion-press, 90ms) var(--ease-out); }
.np-seg > button:active:not(:disabled) { transform: scale(0.96); }
.np-seg-thumb {
  position: absolute;
  left: 0;
  top: 0;
  z-index: 0;
  border-radius: 9px;
  background: var(--surface, #FFFFFF);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.09), 0 0 0 0.5px rgba(0, 0, 0, 0.04);
  transition: transform 220ms var(--ease-spring, cubic-bezier(0.32, 0.72, 0, 1));
  pointer-events: none;
  will-change: transform;
}
.np-seg-ready > button.active { background: transparent; box-shadow: none; }
.np-seg-full { display: flex; width: 100%; }
.np-seg-full > button { flex: 1 1 0; justify-content: center; }
.np-seg-sm { padding: 2px; }
.np-seg-sm > button { padding: 5px 10px; font-size: 12px; min-height: 28px; }
@media (max-width: 640px) {
  .np-seg { overflow-x: auto; }
  .np-seg > button { flex-shrink: 0; }
  .np-seg-full > button { flex: 1 0 auto; }
}
@media (prefers-reduced-motion: reduce) {
  .np-seg-thumb, .np-seg > button { transition: none !important; }
}
</style>
