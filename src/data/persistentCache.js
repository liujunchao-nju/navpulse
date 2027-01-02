// 轻量 IndexedDB 分片缓存（与私人账本数据库物理分离，存公开数据，容量受控自动淘汰旧键）
const DB_NAME = 'navpulse_public_cache_v2';
const STORE = 'shards';

let _dbPromise = null;

function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'cacheKey' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      setTimeout(() => resolve(null), 2500);
    } catch (e) { resolve(null); }
  });
  return _dbPromise;
}

const memFallback = new Map();
const memTs = new Map();

export async function cacheGet(cacheKey) {
  if (memFallback.has(cacheKey)) return memFallback.get(cacheKey);
  const db = await openDb();
  if (!db) return undefined;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(cacheKey);
      req.onsuccess = () => {
        const val = req.result ? req.result.value : undefined;
        if (val !== undefined) {
          memFallback.set(cacheKey, val);
          memTs.set(cacheKey, Number(req.result.ts) || Date.now());
        }
        resolve(val);
      };
      req.onerror = () => resolve(undefined);
    } catch (e) { resolve(undefined); }
  });
}

export async function cacheSet(cacheKey, value) {
  const now = Date.now();
  memFallback.set(cacheKey, value);
  memTs.set(cacheKey, now);
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put({ cacheKey, value, ts: now });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch (e) { resolve(); }
  });
}

export async function cacheDel(cacheKey) {
  memFallback.delete(cacheKey);
  memTs.delete(cacheKey);
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(cacheKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch (e) { resolve(); }
  });
}

export async function cacheDeletePrefix(prefix) {
  for (const k of Array.from(memFallback.keys())) {
    if (k.startsWith(prefix)) {
      memFallback.delete(k);
      memTs.delete(k);
    }
  }
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const req = store.openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return;
        if (String(cur.key).startsWith(prefix)) cur.delete();
        cur.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch (e) { resolve(); }
  });
}

// 清理不属于当前 manifest 的 shard:* 键，并按写入时间兜底限制分片缓存总条数
export async function cachePruneShards(keepKeysSet, maxShardEntries = 400) {
  const keep = keepKeysSet instanceof Set
    ? new Set(Array.from(keepKeysSet).map(String))
    : new Set(Array.isArray(keepKeysSet) ? keepKeysSet.map(String) : []);
  const limitNum = Number(maxShardEntries);
  const maxKeep = Number.isFinite(limitNum) ? Math.max(0, Math.floor(limitNum)) : 400;

  const tsByKey = new Map();
  for (const [k, ts] of memTs.entries()) {
    if (k.startsWith('shard:')) tsByKey.set(k, Number(ts) || 0);
  }
  for (const k of memFallback.keys()) {
    if (k.startsWith('shard:') && !tsByKey.has(k)) tsByKey.set(k, 0);
  }

  const db = await openDb();
  if (db) {
    const rows = await new Promise((resolve) => {
      const out = [];
      try {
        const tx = db.transaction(STORE, 'readonly');
        const req = tx.objectStore(STORE).openCursor();
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return;
          if (String(cur.key).startsWith('shard:')) {
            out.push({ key: String(cur.key), ts: (cur.value && Number(cur.value.ts)) || 0 });
          }
          cur.continue();
        };
        tx.oncomplete = () => resolve(out);
        tx.onerror = () => resolve(out);
        tx.onabort = () => resolve(out);
      } catch (e) { resolve(out); }
    });
    for (const r of rows) tsByKey.set(r.key, r.ts || tsByKey.get(r.key) || 0);
  }

  const delSet = new Set();
  const kept = [];
  for (const [k, ts] of tsByKey.entries()) {
    if (!keep.has(k)) delSet.add(k);
    else kept.push({ key: k, ts });
  }
  if (kept.length > maxKeep) {
    kept.sort((a, b) => (a.ts - b.ts) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (let i = 0; i < kept.length - maxKeep; i++) delSet.add(kept[i].key);
  }

  for (const k of delSet) {
    memFallback.delete(k);
    memTs.delete(k);
  }
  if (db && delSet.size > 0) {
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE, 'readwrite');
        const store = tx.objectStore(STORE);
        for (const k of delSet) store.delete(k);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch (e) { resolve(); }
    });
  }
  return delSet.size;
}
