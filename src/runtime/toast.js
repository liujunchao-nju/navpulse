// 统一 Toast 与可撤销操作管理器（不打断操作，支持悬停暂停自动消失）
let nextToastId = 1;

export function createToastManager(state) {
  const timers = new Map();
  const actions = new Map();

  function remove(id) {
    const idx = state.toasts.findIndex((t) => t.id === id);
    if (idx >= 0) state.toasts.splice(idx, 1);
    const rec = timers.get(id);
    if (rec && rec.timer) clearTimeout(rec.timer);
    timers.delete(id);
    actions.delete(id);
  }

  function push(type, text, options = {}) {
    const textStr = String(text || '');
    // 相同文本短时间去重（复用原条目不重复刷屏）
    const dup = state.toasts.find((t) => t.text === textStr);
    if (dup) {
      remove(dup.id);
    }
    const id = nextToastId++;
    const life = options.life || (options.onAction ? 8000 : 2800);
    const item = { id, type: type || 'info', text: textStr, actionLabel: options.actionLabel || '' };
    if (options.onAction) actions.set(id, options.onAction);
    state.toasts.push(item);

    // 最多同时保留 2 条不打断手边操作；优先移除不带动作按钮的普通提示，保护「撤销」入口
    while (state.toasts.length > 2) {
      const victim = state.toasts.find((t) => !t.actionLabel) || state.toasts[0];
      if (victim) remove(victim.id); else break;
    }

    if (life > 0) {
      const rec = { remaining: life, startedAt: Date.now(), timer: null };
      rec.timer = setTimeout(() => remove(id), life);
      timers.set(id, rec);
      item.pause = () => {
        const r = timers.get(id);
        if (r && r.timer) {
          clearTimeout(r.timer);
          r.timer = null;
          r.remaining = Math.max(500, r.remaining - (Date.now() - r.startedAt));
        }
      };
      item.resume = () => {
        const r = timers.get(id);
        if (r && !r.timer && r.remaining > 0) {
          r.startedAt = Date.now();
          r.timer = setTimeout(() => remove(id), r.remaining);
        }
      };
    } else {
      item.pause = () => {};
      item.resume = () => {};
    }
    return id;
  }

  async function runAction(id) {
    const fn = actions.get(id);
    remove(id);
    if (fn) {
      try { await fn(); } catch (e) { push('error', '操作未完成：' + (e && e.message ? e.message : String(e))); }
    }
  }

  function clearAll() {
    for (const t of state.toasts.slice()) remove(t.id);
  }

  return { push, remove, runAction, clearAll };
}
