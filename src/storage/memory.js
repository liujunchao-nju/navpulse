import { cloneDeep, defaultStorageState, normalizeStorageState, makeStorageContext } from './common.js';

function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

export function createMemoryStorage(initialState) {
  let state = normalizeStorageState(initialState ? Object.assign(defaultStorageState(), cloneDeep(initialState)) : defaultStorageState());
  let outbox = [];
  const kvMap = new Map();
  const kvMirror = {};
  let queue = Promise.resolve();
  let initialized = false;

  function runExclusive(fn) {
    const run = queue.then(fn, fn);
    queue = run.then(() => undefined, () => undefined);
    return run;
  }

  const api = {
    kv: kvMirror,
    async init() {
      initialized = true;
    },
    async getState() {
      return cloneDeep(state);
    },
    async transact(mutatorFn) {
      return runExclusive(async () => {
        if (typeof mutatorFn !== 'function') throw new Error('transact 需要 mutator 函数');
        const draft = cloneDeep(state);
        const beforeJson = stableStringify(draft);
        const enqueued = [];
        const kvOps = new Map();
        const ctx = makeStorageContext(enqueued, outbox, kvOps);
        const result = await mutatorFn(draft, ctx);
        const afterJson = stableStringify(draft);
        const changed = beforeJson !== afterJson || enqueued.length > 0 || kvOps.size > 0;
        if (changed) {
          draft._rev = (Number(state._rev) || 0) + 1;
          state = normalizeStorageState(draft);
          if (enqueued.length) outbox = outbox.concat(cloneDeep(enqueued));
          for (const [k, v] of kvOps) {
            kvMap.set(k, cloneDeep(v));
            kvMirror[k] = cloneDeep(v);
          }
        }
        return { result, state: cloneDeep(state), changed };
      });
    },
    async getOutbox() {
      return cloneDeep(outbox);
    },
    async appendOutbox(ops) {
      return runExclusive(async () => {
        const arr = Array.isArray(ops) ? ops : [ops];
        const seen = new Set(outbox.map((o) => o.op_id));
        for (const op of arr) {
          if (!op || !op.op_id || seen.has(op.op_id)) continue;
          seen.add(op.op_id);
          outbox.push(cloneDeep(op));
        }
      });
    },
    async ackOutbox(opIds) {
      return runExclusive(async () => {
        const ids = new Set((Array.isArray(opIds) ? opIds : [opIds]).map(String));
        outbox = outbox.filter((o) => !ids.has(String(o.op_id)));
      });
    },
    async getKV(key) {
      if (!kvMap.has(key)) return undefined;
      return cloneDeep(kvMap.get(key));
    },
    async setKV(key, value) {
      return runExclusive(async () => {
        kvMap.set(String(key), cloneDeep(value));
        kvMirror[String(key)] = cloneDeep(value);
      });
    },
    get initialized() { return initialized; },
  };
  return api;
}
