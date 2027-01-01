export function cloneDeep(v) {
  if (v === undefined || v === null) return v;
  if (typeof structuredClone === 'function') {
    try { return structuredClone(v); } catch (e) { /* fallback below */ }
  }
  return JSON.parse(JSON.stringify(v));
}

export function defaultStorageState() {
  return {
    version: 1,
    _rev: 0,
    accounts: [],
    watchlist: [],
    instruments_extra: [],
    custom_navs: {},
    custom_incomes: {},
    transactions: [],
    balances: [],
    quotas: [],
    rules: [],
    alert_events: [],
    settings: { notify_channel: 'inapp', theme: 'light', color_scheme: 'cn' },
    onboarding_dismissed: false,
    next_id: 1,
    meta_overrides: {},
  };
}

const ARRAY_KEYS = ['accounts', 'watchlist', 'instruments_extra', 'transactions', 'balances', 'quotas', 'rules', 'alert_events'];
const OBJECT_KEYS = ['custom_navs', 'custom_incomes', 'meta_overrides', 'settings'];

export function normalizeStorageState(raw) {
  const base = defaultStorageState();
  const s = raw && typeof raw === 'object' ? cloneDeep(raw) : {};
  for (const k of ARRAY_KEYS) {
    if (!Array.isArray(s[k])) s[k] = base[k];
  }
  for (const k of OBJECT_KEYS) {
    if (!s[k] || typeof s[k] !== 'object' || Array.isArray(s[k])) s[k] = base[k];
  }
  if (s.settings && typeof s.settings === 'object') s.settings = Object.assign({}, base.settings, s.settings);
  if (typeof s.next_id !== 'number' || !isFinite(s.next_id) || s.next_id < 1) s.next_id = 1;
  if (typeof s._rev !== 'number' || !isFinite(s._rev)) s._rev = 0;
  if (typeof s.version !== 'number') s.version = 1;
  if (typeof s.onboarding_dismissed !== 'boolean') s.onboarding_dismissed = false;
  return s;
}

export const LEGACY_KEYS = [
  'version', '_rev', 'accounts', 'watchlist', 'instruments_extra', 'custom_navs', 'custom_incomes',
  'transactions', 'balances', 'quotas', 'rules', 'alert_events', 'settings', 'onboarding_dismissed',
  'next_id', 'meta_overrides',
];

const INTERNAL_ITEM_KEYS = new Set(['_field_hlc', '_field_dev', '_eid', '_sync_meta']);

function stripInternalDeep(v) {
  if (Array.isArray(v)) return v.map(stripInternalDeep);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v)) {
      if (k.startsWith('_') && k !== '_rev' && INTERNAL_ITEM_KEYS.has(k)) continue;
      if (INTERNAL_ITEM_KEYS.has(k)) continue;
      out[k] = stripInternalDeep(v[k]);
    }
    return out;
  }
  return v;
}

export function exportLegacyShape(state) {
  const s = state || {};
  const base = defaultStorageState();
  const out = {};
  for (const k of LEGACY_KEYS) {
    if (s[k] !== undefined) out[k] = stripInternalDeep(cloneDeep(s[k]));
    else out[k] = cloneDeep(base[k]);
  }
  out.version = s.version !== undefined ? s.version : 1;
  out._rev = Number(s._rev) || 0;
  out.next_id = Number(s.next_id) || 1;
  return out;
}

function txDedupeKey(t) {
  if (t.uid) return 'u:' + t.uid;
  if (t.external_ref) return 'e:' + t.external_ref;
  return 'f:' + [t.instrument_id, t.account_id, t.side, t.order_date, t.confirm_date || '', t.amount ?? '', t.shares ?? '', t.status].join('|');
}

function itemBusinessKey(item, type) {
  if (item.uid) return 'u:' + item.uid;
  if (type === 'instruments_extra' && item.provider_key) return 'p:' + item.provider_key;
  if (item.external_ref) return 'e:' + item.external_ref;
  if (type === 'balances') return 'b:' + [item.instrument_id, item.account_id, item.snapshot_date, item.balance ?? item.amount].join('|');
  if (item.id !== undefined && item.id !== null) return 'i:' + item.id;
  return 'j:' + JSON.stringify(stripInternalDeep(item));
}

function nextFreeId(draft, usedIds) {
  let n = Number(draft.next_id) || 1;
  while (usedIds.has(n)) n++;
  draft.next_id = n + 1;
  return n;
}

export function mergeLegacyIntoState(draftRaw, legacyRaw) {
  const draft = normalizeStorageState(draftRaw);
  const legacy = legacyRaw && typeof legacyRaw === 'object' ? legacyRaw : {};

  Object.assign(draftRaw, draft);
  const d = draftRaw;

  const accIdMap = new Map();
  const accByBiz = new Map();
  for (const a of d.accounts) {
    accByBiz.set(a.uid || (String(a.channel_org || '') + '|' + String(a.name || '')), a);
    if (a.id !== undefined) accIdMap.set(a.id, a.id);
  }
  const usedAccIds = new Set(d.accounts.map((a) => a.id).filter((v) => v !== undefined));
  for (const la of Array.isArray(legacy.accounts) ? legacy.accounts : []) {
    const biz = la.uid || (String(la.channel_org || '') + '|' + String(la.name || ''));
    if (accByBiz.has(biz)) {
      const existing = accByBiz.get(biz);
      if (la.id !== undefined) accIdMap.set(la.id, existing.id);
      continue;
    }
    const copy = cloneDeep(la);
    if (copy.id === undefined || usedAccIds.has(copy.id)) copy.id = nextFreeId(d, usedAccIds);
    usedAccIds.add(copy.id);
    d.accounts.push(copy);
    accByBiz.set(biz, copy);
    if (la.id !== undefined) accIdMap.set(la.id, copy.id);
  }
  for (const t of d.transactions) {
    if (t.account_id !== undefined && accIdMap.has(t.account_id)) t.account_id = accIdMap.get(t.account_id);
  }

  const mapArr = (key, label) => {
    const existingKeys = new Set(d[key].map((it) => itemBusinessKey(it, label)));
    const usedIds = new Set(d[key].map((it) => it.id).filter((v) => v !== undefined));
    for (const raw of Array.isArray(legacy[key]) ? legacy[key] : []) {
      const item = cloneDeep(raw);
      if (item.account_id !== undefined && accIdMap.has(item.account_id)) item.account_id = accIdMap.get(item.account_id);
      const bk = itemBusinessKey(item, label);
      if (existingKeys.has(bk)) continue;
      if (item.id !== undefined && usedIds.has(item.id)) item.id = nextFreeId(d, usedIds);
      if (item.id !== undefined) usedIds.add(item.id);
      d[key].push(item);
      existingKeys.add(bk);
    }
  };
  for (const k of ['transactions', 'instruments_extra', 'balances', 'quotas', 'rules', 'alert_events']) mapArr(k, k);

  const wl = new Set(d.watchlist.map((w) => (typeof w === 'string' ? w : JSON.stringify(w))));
  for (const w of Array.isArray(legacy.watchlist) ? legacy.watchlist : []) {
    const k = typeof w === 'string' ? w : JSON.stringify(w);
    if (!wl.has(k)) { d.watchlist.push(cloneDeep(w)); wl.add(k); }
  }

  for (const k of ['custom_navs', 'custom_incomes', 'meta_overrides']) {
    const src = legacy[k] && typeof legacy[k] === 'object' ? legacy[k] : {};
    d[k] = Object.assign({}, cloneDeep(src), d[k]);
  }
  if (legacy.settings && typeof legacy.settings === 'object') {
    d.settings = Object.assign({}, cloneDeep(d.settings), cloneDeep(legacy.settings));
  }
  if (legacy.onboarding_dismissed) d.onboarding_dismissed = true;

  let maxId = 0;
  for (const arr of [d.transactions, d.accounts, d.rules, d.quotas, d.balances]) {
    for (const it of arr) if (typeof it.id === 'number' && isFinite(it.id) && it.id > maxId) maxId = it.id;
  }
  d.next_id = Math.max(Number(d.next_id) || 1, Number(legacy.next_id) || 1, maxId + 1);
  return d;
}

export function sourceCountsOf(legacy) {
  const out = {};
  for (const k of ['accounts', 'transactions', 'balances', 'rules', 'quotas', 'watchlist', 'instruments_extra', 'alert_events']) {
    out[k] = Array.isArray(legacy && legacy[k]) ? legacy[k].length : 0;
  }
  return out;
}

export function resolveLocalStorageLike(localStorageLike) {
  if (localStorageLike) return localStorageLike;
  try {
    if (typeof globalThis.localStorage !== 'undefined') return globalThis.localStorage;
  } catch (e) { /* SecurityError */ }
  return null;
}

export async function migrateFromLocalStorage(storage, localStorageLike) {
  await storage.init();
  const already = await storage.getKV('migration_from_ls_v1_done');
  if (already === true) {
    return { migrated: false, alreadyMigrated: true, sourceCounts: {} };
  }
  const ls = resolveLocalStorageLike(localStorageLike);
  if (!ls || typeof ls.getItem !== 'function') {
    return { migrated: false, sourceCounts: {} };
  }
  const raw = ls.getItem('navpulse_local_v1');
  if (raw === null || raw === undefined || raw === '') {
    await storage.setKV('migration_from_ls_v1_done', true);
    return { migrated: false, sourceCounts: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('旧数据不是 JSON 对象');
  } catch (err) {
    const backupKey = 'corrupt_backup_' + Date.now();
    await storage.setKV(backupKey, String(raw));
    await storage.transact((draft) => {
      if (!draft.kv || typeof draft.kv !== 'object') draft.kv = {};
      draft.kv[backupKey] = String(raw);
      return true;
    });
    throw new Error('本地旧账本 localStorage(navpulse_local_v1) JSON 解析失败，原始字符串已隔离备份到 ' + backupKey + '，未覆盖现有账本：' + (err && err.message ? err.message : String(err)));
  }
  const counts = sourceCountsOf(parsed);
  await storage.transact((draft) => {
    mergeLegacyIntoState(draft, parsed);
    if (!draft.kv || typeof draft.kv !== 'object') draft.kv = {};
    draft.kv.migration_from_ls_v1_done = true;
    return true;
  });
  await storage.setKV('migration_from_ls_v1_done', true);
  return { migrated: true, sourceCounts: counts };
}

export async function importLegacyShape(storage, legacyObj) {
  await storage.init();
  await storage.transact((draft) => {
    mergeLegacyIntoState(draft, legacyObj || {});
    return true;
  });
  return storage.getState();
}

export function makeStorageContext(enqueuedOps, outboxSnapshot, kvOps) {
  return {
    enqueueOps(ops) {
      if (!ops) return;
      const arr = Array.isArray(ops) ? ops : [ops];
      for (const op of arr) {
        if (!op || !op.op_id) continue;
        if (enqueuedOps.some((e) => e.op_id === op.op_id)) continue;
        if (outboxSnapshot.some((e) => e.op_id === op.op_id)) continue;
        enqueuedOps.push(cloneDeep(op));
      }
    },
    setKV(key, value) {
      kvOps.set(String(key), cloneDeep(value));
    },
    getOutbox() {
      return outboxSnapshot.concat(enqueuedOps);
    },
  };
}
