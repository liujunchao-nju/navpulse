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
    const isActionable = !!(options.onAction || options.actionLabel);
    // 仅普通提示按文案去重；带撤销/动作入口的提示绝不被同文案或后续提示挤掉
    if (!isActionable) {
      const dup = state.toasts.find((t) => !t.actionLabel && t.text === textStr);
      if (dup) remove(dup.id);
    }
    const id = nextToastId++;
    const life = options.life || (isActionable ? 8000 : 2800);
    const item = { id, type: type || 'info', text: textStr, actionLabel: options.actionLabel || '' };
    if (options.onAction) actions.set(id, options.onAction);
    state.toasts.push(item);

    // 普通提示最多同时 2 条；撤销入口独立保护（最多 10 条兜底防爆屏，正常 8 秒过期自动清理）
    const plainToasts = () => state.toasts.filter((t) => !t.actionLabel);
    while (plainToasts().length > 2) {
      remove(plainToasts()[0].id);
    }
    const actionToasts = () => state.toasts.filter((t) => !!t.actionLabel);
    while (actionToasts().length > 10) {
      remove(actionToasts()[0].id);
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
