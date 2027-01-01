// Vue 3 响应式包装：所有视图组件统一 import { useApp } from '@/runtime/useApp.js'（或相对路径）
import { reactive, computed } from 'vue';
import { createAppRuntime } from './runtime.js';

let _appProxy = null;

function bindActions(rt, stateProxy) {
  const out = { state: stateProxy, rt };
  // 将 runtime 上的公开方法绑定到返回对象上（state 除外）
  for (const k of Object.keys(rt)) {
    if (k === 'state' || k.startsWith('_') || k === 'toastMgr') continue;
    if (typeof rt[k] === 'function') out[k] = (...args) => rt[k](...args);
  }
  return out;
}

export function getAppRuntime(deps) {
  if (!_appProxy) {
    const rt = createAppRuntime(deps);
    const stateProxy = reactive(rt.state);
    rt.state = stateProxy;
    _appProxy = bindActions(rt, stateProxy);
  }
  return _appProxy;
}

export function useApp() {
  return getAppRuntime();
}

// 供非响应式环境（测试、Node）直接取底层纯运行时实例
export function getRawRuntime() {
  return _appProxy ? _appProxy.rt : null;
}
