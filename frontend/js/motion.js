(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.NavMotion = api;
  }
}(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  var EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';
  var PRESS_SELECTOR = 'button, .seg-btn, .chip, .icon-btn';

  var inited = false;
  var pressBound = false;
  var reducedMotionFlag = false;
  var mediaQuery = null;
  var pressingEl = null;

  function getWindow() {
    return typeof window !== 'undefined' ? window : null;
  }

  function getDocument() {
    return typeof document !== 'undefined' ? document : null;
  }

  function getRaf() {
    var win = getWindow();
    if (win && typeof win.requestAnimationFrame === 'function') {
      return win.requestAnimationFrame.bind(win);
    }
    if (typeof requestAnimationFrame === 'function') {
      return requestAnimationFrame;
    }
    return null;
  }

  function getCancelRaf() {
    var win = getWindow();
    if (win && typeof win.cancelAnimationFrame === 'function') {
      return win.cancelAnimationFrame.bind(win);
    }
    if (typeof cancelAnimationFrame === 'function') {
      return cancelAnimationFrame;
    }
    return null;
  }

  function readReducedMotion() {
    if (mediaQuery) return !!mediaQuery.matches;
    var win = getWindow();
    if (win && typeof win.matchMedia === 'function') {
      return !!win.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }
    return reducedMotionFlag;
  }

  function clearPressing() {
    if (pressingEl && pressingEl.classList) {
      pressingEl.classList.remove('is-pressing');
    }
    pressingEl = null;
  }

  function pressFeedback() {
    var doc = getDocument();
    if (pressBound || !doc || typeof doc.addEventListener !== 'function') {
      return pressBound;
    }
    pressBound = true;

    doc.addEventListener('pointerdown', function (event) {
      if (event.button !== undefined && event.button !== 0) return;
      clearPressing();
      var target = event.target;
      if (!target || typeof target.closest !== 'function') return;
      var hit = target.closest(PRESS_SELECTOR);
      if (!hit || hit.disabled) return;
      pressingEl = hit;
      hit.classList.add('is-pressing');
    }, { passive: true });

    var release = function () {
      clearPressing();
    };
    doc.addEventListener('pointerup', release, { passive: true });
    doc.addEventListener('pointercancel', release, { passive: true });
    doc.addEventListener('pointerleave', release, { passive: true });
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('blur', release);
      window.addEventListener('pointerup', release, { passive: true });
      window.addEventListener('pointercancel', release, { passive: true });
    }
    return true;
  }

  function syncPageVisibility() {
    var doc = getDocument();
    if (!doc || !doc.documentElement) return;
    if (doc.hidden || doc.visibilityState === 'hidden') {
      doc.documentElement.classList.add('page-hidden');
    } else {
      doc.documentElement.classList.remove('page-hidden');
    }
  }

  function init() {
    var win = getWindow();
    var doc = getDocument();

    if (win && typeof win.matchMedia === 'function') {
      mediaQuery = win.matchMedia('(prefers-reduced-motion: reduce)');
      reducedMotionFlag = !!mediaQuery.matches;
    }

    if (!inited) {
      inited = true;
      if (mediaQuery) {
        var onChange = function (event) {
          reducedMotionFlag = !!(event && typeof event.matches === 'boolean'
            ? event.matches
            : mediaQuery && mediaQuery.matches);
        };
        if (typeof mediaQuery.addEventListener === 'function') {
          mediaQuery.addEventListener('change', onChange);
        } else if (typeof mediaQuery.addListener === 'function') {
          mediaQuery.addListener(onChange);
        }
      }
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('visibilitychange', syncPageVisibility);
      }
    }

    syncPageVisibility();
    pressFeedback();
    return true;
  }

  function finishAnimation(animation) {
    if (!animation) return Promise.resolve();
    if (animation.finished && typeof animation.finished.then === 'function') {
      return animation.finished.then(function () {}, function () {});
    }
    return new Promise(function (resolve) {
      animation.onfinish = function () { resolve(); };
      animation.oncancel = function () { resolve(); };
    });
  }

  function flipElements(elements, mutateFn, duration) {
    var list;
    if (!elements) {
      list = [];
    } else if (typeof elements.length === 'number' && typeof elements.getBoundingClientRect !== 'function') {
      list = Array.prototype.slice.call(elements);
    } else {
      list = [elements];
    }

    var dur = (typeof duration === 'number' && isFinite(duration)) ? duration : 260;

    if (readReducedMotion()) {
      try {
        if (typeof mutateFn === 'function') mutateFn();
        return Promise.resolve();
      } catch (err) {
        return Promise.reject(err);
      }
    }

    list.forEach(function (el) {
      if (el && el.__navFlipAnim) {
        try { el.__navFlipAnim.cancel(); } catch (e) {}
        el.__navFlipAnim = null;
      }
    });

    var firstRects = list.map(function (el) {
      return (el && typeof el.getBoundingClientRect === 'function')
        ? el.getBoundingClientRect()
        : null;
    });

    try {
      if (typeof mutateFn === 'function') mutateFn();
    } catch (err) {
      return Promise.reject(err);
    }

    var running = [];
    list.forEach(function (el, index) {
      var first = firstRects[index];
      if (!el || !first || typeof el.animate !== 'function') return;
      var last = el.getBoundingClientRect();
      var dx = first.left - last.left;
      var dy = first.top - last.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;

      var anim = el.animate(
        [
          { transform: 'translate(' + dx + 'px, ' + dy + 'px)' },
          { transform: 'none' }
        ],
        { duration: dur, easing: EASE_OUT, fill: 'none' }
      );
      el.__navFlipAnim = anim;
      running.push(finishAnimation(anim).then(function () {
        if (el.__navFlipAnim === anim) el.__navFlipAnim = null;
      }));
    });

    return Promise.all(running).then(function () {});
  }

  function pulseOnce(el, clsName, durationMs) {
    if (!el || !el.classList || !clsName) return;
    var ms = (typeof durationMs === 'number' && isFinite(durationMs)) ? durationMs : 280;

    if (el._pulseTimer) {
      clearTimeout(el._pulseTimer);
      el._pulseTimer = null;
    }
    if (el._pulseRaf) {
      var cancelRaf = getCancelRaf();
      if (cancelRaf) cancelRaf(el._pulseRaf);
      clearTimeout(el._pulseRaf);
      el._pulseRaf = null;
    }

    el.classList.remove(clsName);
    var raf = getRaf();

    var applyClass = function () {
      el._pulseRaf = null;
      el.classList.add(clsName);
      el._pulseTimer = setTimeout(function () {
        el.classList.remove(clsName);
        el._pulseTimer = null;
      }, ms);
    };

    if (raf) {
      el._pulseRaf = raf(applyClass);
    } else {
      el._pulseRaf = setTimeout(applyClass, 0);
    }
  }

  function animateNumber(el, from, to, options) {
    if (!el) return function () {};
    var opts = options || {};
    var reduced = readReducedMotion();
    var duration = (typeof opts.duration === 'number' && isFinite(opts.duration) && opts.duration >= 0)
      ? opts.duration
      : (reduced ? 0 : 240);
    var format = typeof opts.format === 'function'
      ? opts.format
      : function (v) {
          var rounded = Math.round(v * 100) / 100;
          return String(rounded);
        };

    if (typeof el._cancelRaf === 'function') {
      el._cancelRaf();
      el._cancelRaf = null;
    }

    var startVal = Number(from);
    var endVal = Number(to);
    if (!isFinite(startVal)) startVal = 0;
    if (!isFinite(endVal)) endVal = 0;

    if (duration <= 0 || startVal === endVal) {
      el.textContent = format(endVal);
      if (startVal !== endVal && !reduced) {
        pulseOnce(el, 'pulse-flash', 520);
      }
      return function () {};
    }

    var raf = getRaf();
    var cancelRaf = getCancelRaf();
    if (!raf) {
      el.textContent = format(endVal);
      return function () {};
    }

    var cancelled = false;
    var rafId = null;
    var startTime = null;

    el.textContent = format(startVal);

    var step = function (timestamp) {
      if (cancelled) return;
      var now = (typeof timestamp === 'number') ? timestamp : Date.now();
      if (startTime === null) startTime = now;
      var progress = Math.min(1, Math.max(0, (now - startTime) / duration));
      var eased = progress === 1 ? 1 : 1 - Math.pow(2, -10 * progress);
      var value = startVal + (endVal - startVal) * eased;
      el.textContent = format(progress === 1 ? endVal : value);

      if (progress < 1) {
        rafId = raf(step);
      } else {
        el._cancelRaf = null;
        if (!cancelled && startVal !== endVal && !reduced) {
          pulseOnce(el, 'pulse-flash', 520);
        }
      }
    };

    var cancel = function () {
      cancelled = true;
      if (rafId !== null && cancelRaf) cancelRaf(rafId);
      if (el._cancelRaf === cancel) el._cancelRaf = null;
    };

    el._cancelRaf = cancel;
    rafId = raf(step);
    return cancel;
  }

  function transitionView(containerEl, updateFn) {
    var runUpdate = function () {
      if (typeof updateFn === 'function') updateFn();
    };

    if (readReducedMotion()) {
      try {
        runUpdate();
        return Promise.resolve();
      } catch (err) {
        return Promise.reject(err);
      }
    }

    if (containerEl) {
      if (containerEl.__navViewAnim) {
        try { containerEl.__navViewAnim.cancel(); } catch (e) {}
        containerEl.__navViewAnim = null;
      }
      if (containerEl.classList) containerEl.classList.remove('view-switching');
    }

    try {
      runUpdate();
    } catch (err) {
      return Promise.reject(err);
    }

    if (!containerEl || typeof containerEl.animate !== 'function') {
      return Promise.resolve();
    }

    if (containerEl.classList) containerEl.classList.add('view-switching');
    var anim = containerEl.animate(
      [
        { opacity: 0, transform: 'translateY(6px)' },
        { opacity: 1, transform: 'translateY(0px)' }
      ],
      { duration: 200, easing: EASE_OUT, fill: 'none' }
    );
    containerEl.__navViewAnim = anim;

    return finishAnimation(anim).then(function () {
      if (containerEl.__navViewAnim === anim) {
        containerEl.__navViewAnim = null;
        if (containerEl.classList) containerEl.classList.remove('view-switching');
      }
    });
  }

  function measureFrames(durationMs) {
    var ms = (typeof durationMs === 'number' && isFinite(durationMs) && durationMs > 0)
      ? durationMs
      : 2000;
    var raf = getRaf();

    return new Promise(function (resolve, reject) {
      if (!raf) {
        reject(new Error('requestAnimationFrame is not available in this environment'));
        return;
      }

      var intervals = [];
      var startTime = null;
      var prevTime = null;

      var tick = function (timestamp) {
        var now = (typeof timestamp === 'number') ? timestamp : Date.now();
        if (startTime === null) {
          startTime = now;
          prevTime = now;
        } else {
          intervals.push(now - prevTime);
          prevTime = now;
        }

        if (now - startTime < ms) {
          raf(tick);
          return;
        }

        var elapsed = now - startTime;
        var safeElapsed = elapsed > 0 ? elapsed : ms;
        var sorted = intervals.slice().sort(function (a, b) { return a - b; });
        var maxFrame = sorted.length ? sorted[sorted.length - 1] : 0;
        var p95Index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
        var p95 = sorted.length ? sorted[p95Index] : 0;
        var longFrames = 0;
        var smoothFrames = 0;
        intervals.forEach(function (delta) {
          if (delta > 32) longFrames += 1;
          if (delta <= 20) smoothFrames += 1;
        });
        var count = intervals.length;
        var smoothRatio = count ? smoothFrames / count : 0;

        resolve({
          frames: count,
          duration_ms: Math.round(safeElapsed * 100) / 100,
          avg_fps: Math.round((count / (safeElapsed / 1000)) * 100) / 100,
          p95_frame_ms: Math.round(p95 * 100) / 100,
          max_frame_ms: Math.round(maxFrame * 100) / 100,
          long_frames_over_32ms: longFrames,
          estimated_smooth_ratio: Math.round(smoothRatio * 10000) / 10000
        });
      };

      raf(tick);
    });
  }

  var api = {
    init: init,
    get prefersReducedMotion() {
      return readReducedMotion();
    },
    reducedMotion: function () {
      return readReducedMotion();
    },
    flipElements: flipElements,
    animateNumber: animateNumber,
    pulseOnce: pulseOnce,
    transitionView: transitionView,
    pressFeedback: pressFeedback,
    measureFrames: measureFrames
  };

  return api;
}));
