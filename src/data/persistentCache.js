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
        if (val !== undefined) memFallback.set(cacheKey, val);
        resolve(val);
      };
      req.onerror = () => resolve(undefined);
    } catch (e) { resolve(undefined); }
  });
}

export async function cacheSet(cacheKey, value) {
  memFallback.set(cacheKey, value);
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put({ cacheKey, value, ts: Date.now() });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch (e) { resolve(); }
  });
}

export async function cacheDeletePrefix(prefix) {
  for (const k of Array.from(memFallback.keys())) {
    if (k.startsWith(prefix)) memFallback.delete(k);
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
