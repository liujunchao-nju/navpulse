import { ref, unref, watch, onMounted, onBeforeUnmount } from 'vue';
import { useReducedMotion } from './useMotion.js';

function resolveEl(v) {
  if (!v) return null;
  const val = typeof v === 'function' ? v() : unref(v);
  return val && val.$el ? val.$el : val;
}

function evalOption(v) {
  return typeof v === 'function' ? v() : unref(v);
}

// 跟手下拉关闭：支持 handleSelector 事件委托，标题栏/把手起手，尊重内部滚动容器顶边界。
export function useDismissGesture(options = {}) {
  const {
    target,
    panel,
    handleSelector = '',
    ignoreSelector = 'button, a, input, select, textarea, label, [data-no-drag]',
    scrollSelectors = ['.modal-body', '.drawer-body'],
    onClose,
    busy = false,
    disabled = false,
    enabled = true,
  } = options;

  const dragging = ref(false);
  const prefersReducedMotion = useReducedMotion();

  let offsetY = 0;
  let startOffset = 0;
  let rafId = null;
  let activePointerId = null;
  let captureEl = null;
  let startX = 0;
  let startY = 0;
  let tracking = false;
  let engaged = false;
  let samples = [];
  let boundEls = [];

  function readBool(v) {
    try { return !!evalOption(v); } catch (e) { return false; }
  }

  function isEnabled() {
    return readBool(enabled) && !readBool(disabled) && !readBool(busy);
  }

  function cancelRaf() {
    if (rafId != null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function setOffset(y) {
    offsetY = y;
    const el = resolveEl(panel);
    if (!el || !el.style) return;
    if (Math.abs(y) < 0.5) {
      el.style.transform = '';
      el.style.willChange = '';
      el.style.transition = '';
    } else {
      // 拖动/回弹逐帧驱动时必须关掉 CSS transform transition，避免跟手滞后
      el.style.transition = 'none';
      el.style.willChange = 'transform';
      el.style.transform = 'translate3d(0,' + y.toFixed(1) + 'px,0)';
    }
  }

  function clearTransform() {
    offsetY = 0;
    const el = resolveEl(panel);
    if (el && el.style) {
      el.style.transform = '';
      el.style.willChange = '';
      el.style.transition = '';
    }
  }

  function animateOffsetTo(toY, duration, onDone) {
    cancelRaf();
    const fromY = offsetY;
    if (prefersReducedMotion.value || duration <= 0 || typeof requestAnimationFrame !== 'function') {
      setOffset(toY);
      if (Math.abs(toY) < 0.5) clearTransform();
      if (onDone) onDone();
      return;
    }
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const ease = (t) => 1 - Math.pow(1 - t, 3);
    const step = (now) => {
      const t = Math.min(1, Math.max(0, ((now || Date.now()) - t0) / duration));
      const cur = fromY + (toY - fromY) * ease(t);
      setOffset(cur);
      if (t >= 1) {
        rafId = null;
        if (Math.abs(toY) < 0.5) clearTransform();
        if (onDone) onDone();
      } else {
        rafId = requestAnimationFrame(step);
      }
    };
    rafId = requestAnimationFrame(step);
  }

  function findScroller(el, panelEl) {
    let node = el;
    while (node && node !== panelEl) {
      if (node.nodeType === 1 && node.classList && (node.classList.contains('modal-body') || node.classList.contains('drawer-body'))) return node;
      node = node.parentNode;
    }
    return null;
  }

  function insideHandle(e, hostEl) {
    if (!e.target || !e.target.closest) return false;
    if (ignoreSelector && e.target.closest(ignoreSelector)) {
      const explicit = handleSelector ? e.target.closest(handleSelector) : null;
      if (!explicit || explicit.classList.contains('modal-head') || explicit.classList.contains('drawer-head')) return false;
    }
    if (handleSelector) {
      const h = e.target.closest(handleSelector);
      if (h && hostEl.contains(h)) return true;
      return false;
    }
    return hostEl.contains(e.target);
  }

  function onPointerDown(e) {
    if (!isEnabled()) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (activePointerId !== null) return;
    const panelEl = resolveEl(panel);
    const targetEls = boundEls.length ? boundEls : collectTargetEls();
    const hostEl = targetEls.find((t) => t && e.target && t.contains(e.target));
    if (!hostEl || !insideHandle(e, hostEl)) return;
    const scroller = findScroller(e.target, panelEl);
    if (scroller && scroller.scrollTop > 1) return;
    if (panelEl && panelEl.scrollTop > 1) return;

    cancelRaf();
    activePointerId = e.pointerId;
    tracking = true;
    engaged = false;
    startX = e.clientX;
    startY = e.clientY;
    startOffset = offsetY;
    samples = [{ t: e.timeStamp || Date.now(), y: offsetY }];
    captureEl = hostEl;
    try { hostEl.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    document.addEventListener('pointermove', onPointerMove, { passive: false });
    document.addEventListener('pointerup', onPointerUp);
    document.addEventListener('pointercancel', onPointerCancel);
  }

  function onPointerMove(e) {
    if (!tracking || e.pointerId !== activePointerId) return;
    const dx = e.clientX - startX;
    const dyRaw = e.clientY - startY;
    if (!engaged) {
      if (Math.abs(dyRaw) < 5 && Math.abs(dx) < 5) return;
      if (Math.abs(dx) > Math.abs(dyRaw) || dyRaw <= 0) {
        cleanupTracking(true);
        clearTransform();
        return;
      }
      engaged = true;
      dragging.value = true;
    }
    if (e.cancelable) e.preventDefault();
    const rawNext = startOffset + dyRaw;
    const nextY = rawNext > 0 ? rawNext : rawNext * 0.15;
    setOffset(nextY);
    const t = e.timeStamp || Date.now();
    samples.push({ t, y: nextY });
    while (samples.length > 2 && t - samples[0].t > 120) samples.shift();
  }

  function cleanupTracking(resetCapture) {
    const id = activePointerId;
    tracking = false;
    engaged = false;
    dragging.value = false;
    activePointerId = null;
    document.removeEventListener('pointermove', onPointerMove);
    document.removeEventListener('pointerup', onPointerUp);
    document.removeEventListener('pointercancel', onPointerCancel);
    if (resetCapture && id !== null && captureEl) {
      try { if (captureEl.hasPointerCapture && captureEl.hasPointerCapture(id)) captureEl.releasePointerCapture(id); } catch (err) { /* ignore */ }
    }
    captureEl = null;
  }

  function onPointerUp(e) {
    if (!tracking || (e && e.pointerId !== activePointerId)) return;
    const moved = engaged;
    cleanupTracking(true);
    if (!moved) {
      animateOffsetTo(0, 140);
      return;
    }
    const el = resolveEl(panel);
    const height = (el && el.getBoundingClientRect ? el.getBoundingClientRect().height : 0) || 320;
    const now = e.timeStamp || Date.now();
    const last = samples[samples.length - 1] || { t: now, y: offsetY };
    const prev = samples[0] || last;
    const dt = Math.max(1, last.t - prev.t);
    const velocity = (last.y - prev.y) / dt;

    const passDistance = offsetY > 110 || offsetY > height * 0.22;
    const passVelocity = offsetY > 24 && velocity > 0.55;
    if (passDistance || passVelocity) {
      const closeFn = typeof onClose === 'function' ? onClose : null;
      animateOffsetTo(height + 40, 170, () => {
        // 先触发关闭交给 Vue 离场过渡接管；立即清 inline transform 会让面板瞬移回原位闪一帧
        if (closeFn) closeFn();
        cancelClearTimer();
        clearTimer = setTimeout(() => { clearTimer = null; clearTransform(); }, 320);
      });
    } else {
      animateOffsetTo(0, 240);
    }
  }

  let clearTimer = null;
  function cancelClearTimer() {
    if (clearTimer !== null) { clearTimeout(clearTimer); clearTimer = null; }
  }

  function onPointerCancel(e) {
    if (!tracking || (e && e.pointerId !== activePointerId)) return;
    cleanupTracking(true);
    animateOffsetTo(0, 200);
  }

  function collectTargetEls() {
    const t = resolveEl(target);
    return t ? [t] : [];
  }

  function bind() {
    unbind();
    boundEls = collectTargetEls();
    for (const el of boundEls) el.addEventListener('pointerdown', onPointerDown, { passive: true });
  }

  function unbind() {
    for (const el of boundEls) el.removeEventListener('pointerdown', onPointerDown);
    boundEls = [];
  }

  onMounted(() => {
    bind();
    watch(() => resolveEl(target), () => bind());
  });

  onBeforeUnmount(() => {
    cancelClearTimer();
    cancelRaf();
    cleanupTracking(true);
    unbind();
    clearTransform();
  });

  return {
    dragging,
    reset() {
      cancelClearTimer();
      cancelRaf();
      cleanupTracking(false);
      clearTransform();
    },
  };
}
