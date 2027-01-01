import { cloneDeep, defaultStorageState, normalizeStorageState, makeStorageContext } from './common.js';

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB 请求失败'));
  });
}

function txComplete(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB 事务失败'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务中止'));
  });
}

export function createIndexedDBStorage(dbName = 'navpulse_local_v2') {
  let db = null;
  let queue = Promise.resolve();
  const DB_NAME = String(dbName || 'navpulse_local_v2');

  function runExclusive(fn) {
    const run = queue.then(fn, fn);
    queue = run.then(() => undefined, () => undefined);
    return run;
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('当前环境不支持 IndexedDB，请改用 createMemoryStorage'));
        return;
      }
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('state')) d.createObjectStore('state', { keyPath: 'key' });
        if (!d.objectStoreNames.contains('outbox')) d.createObjectStore('outbox', { keyPath: 'op_id' });
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('打开 IndexedDB 失败'));
      req.onblocked = () => reject(new Error('IndexedDB 被其他连接阻塞'));
    });
  }

  async function ensureDb() {
    if (!db) db = await openDb();
    return db;
  }

  async function readStateAndOutbox() {
    const d = await ensureDb();
    const tx = d.transaction(['state', 'outbox'], 'readonly');
    const sReq = tx.objectStore('state').get('main');
    const oReq = tx.objectStore('outbox').getAll();
    const done = txComplete(tx);
    const [sRec, ob] = await Promise.all([reqToPromise(sReq), reqToPromise(oReq)]);
    await done;
    const st = normalizeStorageState(sRec && sRec.data ? sRec.data : defaultStorageState());
    return { state: st, outbox: Array.isArray(ob) ? ob : [] };
  }

  async function writeAll(stateToWrite, replaceOutbox, outboxArr) {
    const d = await ensureDb();
    const tx = d.transaction(['state', 'outbox', 'kv'], 'readwrite');
    const done = txComplete(tx);
    tx.objectStore('state').put({ key: 'main', data: cloneDeep(stateToWrite) });
    if (replaceOutbox) {
      tx.objectStore('outbox').clear();
      for (const op of outboxArr) tx.objectStore('outbox').put(cloneDeep(op));
    } else {
      for (const op of outboxArr) tx.objectStore('outbox').put(cloneDeep(op));
    }
    await done;
  }

  return {
    async init() {
      await ensureDb();
      return runExclusive(async () => {
        // 幂等初始化：只在单个 readwrite 事务内发现无状态时写入默认值，绝不每次 init 重写账本
        const d = await ensureDb();
        await new Promise((resolve, reject) => {
          const tx = d.transaction(['state'], 'readwrite');
          const store = tx.objectStore('state');
          const req = store.get('main');
          req.onsuccess = () => {
            if (!req.result) store.put({ key: 'main', data: defaultStorageState() });
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('IndexedDB init 失败'));
          tx.onabort = () => reject(tx.error || new Error('IndexedDB init 中止'));
        });
      });
    },
    async getState() {
      const { state } = await readStateAndOutbox();
      return cloneDeep(state);
    },
    async transact(mutatorFn) {
      if (typeof mutatorFn !== 'function') throw new Error('transact 需要 mutator 函数');
      return runExclusive(async () => {
        for (let attempt = 0; attempt < 12; attempt++) {
          const snap = await readStateAndOutbox();
          const draft = cloneDeep(snap.state);
          const beforeJson = JSON.stringify(draft);
          const enqueued = [];
          const kvOps = new Map();
          const ctx = makeStorageContext(enqueued, snap.outbox, kvOps);
          const result = await mutatorFn(draft, ctx);
          const afterJson = JSON.stringify(draft);
          const changed = beforeJson !== afterJson || enqueued.length > 0 || kvOps.size > 0;

          // 版本核对与写入全部在同一个 readwrite 事务的 onsuccess 同步块内完成，消除跨标签页 TOCTOU 空窗
          const d = await ensureDb();
          let conflictAbort = false;
          let committedState = null;
          try {
            await new Promise((resolve, reject) => {
              const tx = d.transaction(['state', 'outbox', 'kv'], 'readwrite');
              const stateStore = tx.objectStore('state');
              const getReq = stateStore.get('main');
              getReq.onsuccess = () => {
                const curRec = getReq.result;
                const curState = curRec && curRec.data ? curRec.data : defaultStorageState();
                if (Number(curState._rev || 0) !== Number(snap.state._rev || 0)) {
                  conflictAbort = true;
                  try { tx.abort(); } catch (e) {}
                  return;
                }
                const nextState = normalizeStorageState(draft);
                nextState._rev = changed ? (Number(curState._rev || 0) + 1) : Number(curState._rev || 0);
                stateStore.put({ key: 'main', data: cloneDeep(nextState) });
                const outStore = tx.objectStore('outbox');
                for (const op of enqueued) outStore.put(cloneDeep(op));
                const kvStore = tx.objectStore('kv');
                for (const [k, v] of kvOps) kvStore.put({ key: k, value: cloneDeep(v) });
                committedState = nextState;
              };
              tx.oncomplete = () => resolve();
              tx.onerror = () => {
                if (conflictAbort) resolve();
                else reject(tx.error || new Error('IndexedDB 事务失败'));
              };
              tx.onabort = () => {
                if (conflictAbort) resolve();
                else reject(tx.error || new Error('IndexedDB 事务中止'));
              };
            });
          } catch (err) {
            if (conflictAbort) continue;
            throw err;
          }
          if (!conflictAbort && committedState) {
            return { result, state: cloneDeep(committedState), changed };
          }
        }
        throw new Error('IndexedDB 事务冲突重试超限');
      });
    },
    async getOutbox() {
      const { outbox } = await readStateAndOutbox();
      return cloneDeep(outbox);
    },
    async appendOutbox(ops) {
      return runExclusive(async () => {
        const cur = await readStateAndOutbox();
        const seen = new Set(cur.outbox.map((o) => o.op_id));
        const d = await ensureDb();
        const tx = d.transaction(['outbox'], 'readwrite');
        const done = txComplete(tx);
        for (const op of Array.isArray(ops) ? ops : [ops]) {
          if (!op || !op.op_id || seen.has(op.op_id)) continue;
          seen.add(op.op_id);
          tx.objectStore('outbox').put(cloneDeep(op));
        }
        await done;
      });
    },
    async ackOutbox(opIds) {
      return runExclusive(async () => {
        const ids = (Array.isArray(opIds) ? opIds : [opIds]).map(String);
        const d = await ensureDb();
        const tx = d.transaction(['outbox'], 'readwrite');
        const done = txComplete(tx);
        for (const id of ids) tx.objectStore('outbox').delete(id);
        await done;
      });
    },
    async getKV(key) {
      const d = await ensureDb();
      const tx = d.transaction(['kv'], 'readonly');
      const rec = await reqToPromise(tx.objectStore('kv').get(String(key)));
      return rec ? rec.value : undefined;
    },
    async setKV(key, value) {
      return runExclusive(async () => {
        const d = await ensureDb();
        const tx = d.transaction(['kv'], 'readwrite');
        const done = txComplete(tx);
        tx.objectStore('kv').put({ key: String(key), value: cloneDeep(value) });
        await done;
      });
    },
  };
}
