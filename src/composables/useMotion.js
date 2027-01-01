import { ref, getCurrentScope, onScopeDispose } from 'vue';

let sharedReducedMotion = null;

function ensureReducedMotionRef() {
  if (sharedReducedMotion) return sharedReducedMotion;
  const initial = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;
  const r = ref(initial);
  sharedReducedMotion = r;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const handler = (e) => { r.value = !!e.matches; };
    if (mq.addEventListener) mq.addEventListener('change', handler);
    else if (mq.addListener) mq.addListener(handler);
  }
  return r;
}

export function useReducedMotion() {
  return ensureReducedMotionRef();
}

const easeOutQuart = (t) => 1 - Math.pow(1 - t, 4);
const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);

export function useMotion() {
  const prefersReducedMotion = ensureReducedMotionRef();
  const activeRafs = new Set();
  const activeAnims = new Set();

  function cancelRaf(entry) {
    if (!entry) return;
    if (entry.rafId != null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(entry.rafId);
    activeRafs.delete(entry);
  }

  function animateValue({ from = 0, to, duration = 350, easing = easeOutQuart, onUpdate, onComplete }) {
    const target = Number(to) || 0;
    if (prefersReducedMotion.value || !duration || duration <= 0 || typeof requestAnimationFrame !== 'function') {
      if (onUpdate) onUpdate(target);
      if (onComplete) onComplete();
      return { cancel() {}, done: true };
    }
    const startVal = Number(from) || 0;
    const entry = { rafId: null, cancelled: false };
    activeRafs.add(entry);
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const step = (now) => {
      if (entry.cancelled) return;
      if (prefersReducedMotion.value) {
        activeRafs.delete(entry);
        if (onUpdate) onUpdate(target);
        if (onComplete) onComplete();
        return;
      }
      const t = Math.min(1, Math.max(0, ((now || Date.now()) - t0) / duration));
      const v = startVal + (target - startVal) * easing(t);
      if (onUpdate) onUpdate(v);
      if (t >= 1) {
        activeRafs.delete(entry);
        if (onComplete) onComplete();
      } else {
        entry.rafId = requestAnimationFrame(step);
      }
    };
    entry.rafId = requestAnimationFrame(step);
    return {
      cancel() {
        entry.cancelled = true;
        cancelRaf(entry);
      },
      done: false,
    };
  }

  function animateElement(el, keyframes, options = {}) {
    if (!el || typeof el.animate !== 'function') {
      return { cancel() {}, finished: Promise.resolve(), finish() {} };
    }
    if (prefersReducedMotion.value) {
      return { cancel() {}, finished: Promise.resolve(), finish() {} };
    }
    const anim = el.animate(keyframes, options);
    activeAnims.add(anim);
    const cleanup = () => activeAnims.delete(anim);
    if (anim.finished && typeof anim.finished.then === 'function') anim.finished.then(cleanup, cleanup);
    return anim;
  }

  function cancelAll() {
    for (const entry of Array.from(activeRafs)) cancelRaf(entry);
    for (const anim of Array.from(activeAnims)) {
      try { anim.cancel(); } catch (e) { /* ignore */ }
    }
    activeAnims.clear();
  }

  if (getCurrentScope()) onScopeDispose(cancelAll);

  return { prefersReducedMotion, animateValue, animateElement, cancelAll };
}

export { easeOutQuart, easeOutCubic };
