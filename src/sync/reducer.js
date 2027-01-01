import { compareHLC, maxHLC, nextHLC } from './hlc.js';

const ENTITY_COLLECTION = {
  tx: 'transactions',
  account: 'accounts',
  instrument_extra: 'instruments_extra',
  balance: 'balances',
  rule: 'rules',
  quota: 'quotas',
};

const ALL_ARRAY_COLLECTIONS = ['transactions', 'accounts', 'watchlist', 'instruments_extra', 'balances', 'quotas', 'rules', 'alert_events'];
const INTERNAL_ITEM_FIELDS = new Set(['_field_hlc', '_field_dev', '_eid', '_sync_meta']);
const CONFIRM_FIELD_KEYS = ['status', 'confirm_date', 'expected_confirm_date', 'amount', 'shares', 'nav', 'fee', 'net_amount'];
const COMPARE_VALUE_KEYS = ['confirm_date', 'shares', 'nav', 'amount', 'net_amount', 'fee'];
const MAX_APPLIED_IDS = 20000;

export function cloneVal(v) {
  if (v === undefined || v === null) return v;
  if (typeof structuredClone === 'function') {
    try { return structuredClone(v); } catch (e) { /* ignore */ }
  }
  return JSON.parse(JSON.stringify(v));
}

export function stableStringify(v) {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  let out = '{';
  let first = true;
  for (const k of keys) {
    if (v[k] === undefined) continue;
    if (!first) out += ',';
    first = false;
    out += JSON.stringify(k) + ':' + stableStringify(v[k]);
  }
  return out + '}';
}

function strCmp(a, b) {
  const sa = String(a), sb = String(b);
  return sa < sb ? -1 : (sa > sb ? 1 : 0);
}

function cleanFields(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const k of Object.keys(obj)) {
    if (INTERNAL_ITEM_FIELDS.has(k) || obj[k] === undefined) continue;
    out[k] = cloneVal(obj[k]);
  }
  return out;
}

function valuesEqual(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number' && isFinite(a) && isFinite(b)) return Math.abs(a - b) < 1e-9;
  return stableStringify(a) === stableStringify(b);
}

function compareLWW(hlc, dev, val, curHlc, curDev, curVal) {
  const c = compareHLC(hlc, curHlc);
  if (c !== 0) return c;
  const dc = strCmp(dev || '', curDev || '');
  if (dc !== 0) return dc;
  return strCmp(stableStringify(val), stableStringify(curVal));
}

function setMetaField(meta, field, value, hlc, dev) {
  if (value === undefined) return;
  const hasCur = Object.prototype.hasOwnProperty.call(meta.fields, field) && meta.hlc[field] !== undefined;
  if (!hasCur || compareLWW(hlc, dev, value, meta.hlc[field], meta.dev[field], meta.fields[field]) >= 0) {
    meta.fields[field] = cloneVal(value);
    meta.hlc[field] = hlc;
    meta.dev[field] = String(dev || '');
  }
}

function matchItemEntityId(item, type, eid) {
  if (!item || eid === undefined || eid === null || eid === '') return false;
  const s = String(eid);
  if (type === 'watchlist') {
    if (typeof item === 'string') return item === s;
    return String(item.provider_key || item.id || item.uid || '') === s;
  }
  if (item._eid !== undefined && item._eid !== null && String(item._eid) === s) return true;
  if (type === 'instrument_extra' && item.provider_key !== undefined && String(item.provider_key) === s) return true;
  if (item.uid !== undefined && item.uid !== null && String(item.uid) === s) return true;
  if (item.id !== undefined && item.id !== null && String(item.id) === s) return true;
  return false;
}

function canonicalItemKey(item, type) {
  if (type === 'watchlist') return typeof item === 'string' ? item : String(item.provider_key || item.id || '');
  if (item._eid !== undefined && item._eid !== null) return String(item._eid);
  if (type === 'instrument_extra' && item.provider_key) return String(item.provider_key);
  if (item.uid !== undefined && item.uid !== null) return String(item.uid);
  if (item.id !== undefined && item.id !== null) return String(item.id);
  return stableStringify(item);
}

function ensureBaseState(state) {
  const s = state && typeof state === 'object' ? state : {};
  for (const k of ALL_ARRAY_COLLECTIONS) {
    if (!Array.isArray(s[k])) s[k] = [];
  }
  for (const k of ['custom_navs', 'custom_incomes', 'meta_overrides', 'settings']) {
    if (!s[k] || typeof s[k] !== 'object' || Array.isArray(s[k])) s[k] = {};
  }
  if (!s._sync_meta || typeof s._sync_meta !== 'object') s._sync_meta = {};
  if (!s._tombstones || typeof s._tombstones !== 'object') s._tombstones = {};
  if (!Array.isArray(s._applied_op_ids)) s._applied_op_ids = [];
  if (!Array.isArray(s._sync_conflicts)) s._sync_conflicts = [];
  if (typeof s.next_id !== 'number' || !isFinite(s.next_id)) s.next_id = 1;
  return s;
}

function ensureMeta(state, type, entityId) {
  const eid = String(entityId);
  const key = type + '|' + eid;
  const store = state._sync_meta;
  if (store[key]) {
    if (!store[key].aliases) store[key].aliases = [eid];
    if (!store[key].aliases.includes(eid)) store[key].aliases.push(eid);
    return store[key];
  }

  for (const k of Object.keys(store)) {
    if (!k.startsWith(type + '|')) continue;
    const m = store[k];
    if (m.entity_type === type && Array.isArray(m.aliases) && m.aliases.includes(eid)) return m;
  }

  const ck = ENTITY_COLLECTION[type];
  const list = ck ? state[ck] : [];
  const found = Array.isArray(list) ? list.find((it) => matchItemEntityId(it, type, eid)) : null;
  const meta = {
    entity_type: type,
    entity_id: found && type !== 'watchlist' ? canonicalItemKey(found, type) : eid,
    aliases: [eid],
    fields: {},
    hlc: {},
    dev: {},
    alive_hlc: null,
    del_hlc: null,
    value: undefined,
    value_hlc: null,
  };
  if (type === 'watchlist') {
    if (found !== undefined) meta.value = typeof found === 'string' ? found : (found.provider_key || found.value || eid);
  } else if (type === 'kv_field' || type === 'setting') {
    const parsed = parseKvEntity(type, eid);
    const target = state[parsed.root];
    if (target && parsed.pk !== null && target[parsed.pk] && typeof target[parsed.pk] === 'object' && parsed.subkey in target[parsed.pk]) {
      meta.value = cloneVal(target[parsed.pk][parsed.subkey]);
      meta.value_hlc = null;
    }
  } else if (found && typeof found === 'object') {
    meta.fields = cleanFields(found);
    const fh = found._field_hlc || {};
    for (const f of Object.keys(meta.fields)) {
      meta.hlc[f] = fh[f] || '';
      meta.dev[f] = '';
    }
  }
  if (!meta.aliases.includes(meta.entity_id)) meta.aliases.push(meta.entity_id);
  store[key] = meta;
  if (store[type + '|' + meta.entity_id] && store[type + '|' + meta.entity_id] !== meta) {
    store[type + '|' + meta.entity_id] = meta;
  }
  return meta;
}

function parseKvEntity(type, eid) {
  if (type === 'setting') return { root: 'settings', pk: null, subkey: eid };
  const parts = String(eid).split('|');
  const root = parts[0];
  const pk = parts.length > 1 ? parts[1] : '';
  const subkey = parts.length > 2 ? parts.slice(2).join('|') : '';
  return { root, pk, subkey };
}

function isMetaVisible(meta) {
  if (meta.del_hlc === null || meta.del_hlc === undefined) return true;
  if (meta.alive_hlc === null || meta.alive_hlc === undefined) return false;
  return compareHLC(meta.alive_hlc, meta.del_hlc) > 0;
}

function materializeEntityItem(meta, type) {
  const out = cleanFields(meta.fields);
  out._eid = meta.entity_id;
  out._field_hlc = Object.assign({}, meta.hlc);
  if (out.id === undefined && type !== 'instrument_extra') out.id = meta.entity_id;
  return out;
}

function collectMetasForType(state, type) {
  const seen = new Set();
  const out = [];
  for (const k of Object.keys(state._sync_meta)) {
    if (!k.startsWith(type + '|')) continue;
    const m = state._sync_meta[k];
    if (!m || m.entity_type !== type || seen.has(m)) continue;
    seen.add(m);
    out.push(m);
  }
  return out;
}

function materializeCollection(state, type) {
  const ck = ENTITY_COLLECTION[type];
  const metas = collectMetasForType(state, type);
  const metaAliasSet = new Set();
  for (const m of metas) {
    for (const a of m.aliases || [m.entity_id]) metaAliasSet.add(String(a));
    metaAliasSet.add(String(m.entity_id));
    if (m.fields) {
      if (m.fields.uid !== undefined) metaAliasSet.add(String(m.fields.uid));
      if (m.fields.id !== undefined) metaAliasSet.add(String(m.fields.id));
      if (type === 'instrument_extra' && m.fields.provider_key) metaAliasSet.add(String(m.fields.provider_key));
    }
  }

  const current = Array.isArray(state[ck]) ? state[ck] : [];
  const kept = [];
  for (const it of current) {
    if (!it || typeof it !== 'object') continue;
    const keys = new Set([canonicalItemKey(it, type)]);
    if (it.uid !== undefined) keys.add(String(it.uid));
    if (it.id !== undefined) keys.add(String(it.id));
    if (it._eid !== undefined) keys.add(String(it._eid));
    if (type === 'instrument_extra' && it.provider_key) keys.add(String(it.provider_key));
    let covered = false;
    for (const k of keys) if (metaAliasSet.has(k)) { covered = true; break; }
    if (!covered) kept.push(cloneVal(it));
  }

  for (const m of metas) {
    if (isMetaVisible(m)) kept.push(materializeEntityItem(m, type));
  }
  kept.sort((a, b) => {
    const c = strCmp(canonicalItemKey(a, type), canonicalItemKey(b, type));
    return c !== 0 ? c : strCmp(stableStringify(a), stableStringify(b));
  });
  state[ck] = kept;

  for (const m of metas) {
    if (m.del_hlc) {
      const tk = type + '|' + m.entity_id;
      state._tombstones[tk] = maxHLC(state._tombstones[tk], m.del_hlc);
    }
  }
}

function materializeWatchlist(state) {
  const metas = collectMetasForType(state, 'watchlist');
  const values = [];
  const used = new Set();
  for (const it of state.watchlist) {
    const s = typeof it === 'string' ? it : String(it && it.provider_key || '');
    if (s && !used.has(s)) { used.add(s); values.push(s); }
  }
  for (const m of metas) {
    const val = m.value !== undefined && m.value !== null ? m.value : m.entity_id;
    const s = String(val);
    if (isMetaVisible(m)) {
      if (!used.has(s)) { used.add(s); values.push(s); }
    } else if (s) {
      if (used.has(s)) {
        const idx = values.indexOf(s);
        if (idx >= 0) values.splice(idx, 1);
        used.delete(s);
      }
    }
  }
  values.sort(strCmp);
  state.watchlist = values;
}

function materializeKvField(state, type, m) {
  if (type === 'setting') {
    const key = m.entity_id;
    if (isMetaVisible(m) && m.value !== undefined) state.settings[key] = cloneVal(m.value);
    else if (!isMetaVisible(m)) delete state.settings[key];
    return;
  }
  const parsed = parseKvEntity(type, m.entity_id);
  if (!parsed.root || parsed.subkey === '') return;
  if (!state[parsed.root] || typeof state[parsed.root] !== 'object') state[parsed.root] = {};
  if (isMetaVisible(m)) {
    if (!state[parsed.root][parsed.pk] || typeof state[parsed.root][parsed.pk] !== 'object') state[parsed.root][parsed.pk] = {};
    state[parsed.root][parsed.pk][parsed.subkey] = cloneVal(m.value);
  } else if (state[parsed.root][parsed.pk]) {
    delete state[parsed.root][parsed.pk][parsed.subkey];
  }
}

// 跨设备各自独立建账时数字 id（如 account id=1、tx id=2）可能撞车但 uid 不同。
// 这里在元数据层按确定性规则（按 entity_id 排序后首项保留原 id，其余分配最小空闲正整数）去重，
// 所有副本在同一元数据集合上计算结果完全一致，保证收敛；同时重映射唯一归属的 account_id 引用。
function dedupeNumericEntityIds(state, touchedTypes) {
  const store = state._sync_meta || {};
  const numericTypes = ['account', 'tx', 'balance', 'rule', 'quota'];
  const oldAccountIdCounts = new Map();
  for (const k of Object.keys(store)) {
    const m = store[k];
    if (m && m.entity_type === 'account' && m.fields && m.fields.id !== undefined && m.fields.id !== null) {
      const ks = String(m.fields.id);
      oldAccountIdCounts.set(ks, (oldAccountIdCounts.get(ks) || 0) + 1);
    }
  }
  const remapUniqueOldAccId = new Map();
  const accUidToFinalId = new Map();

  for (const type of numericTypes) {
    const seen = new Set();
    const metas = [];
    for (const k of Object.keys(store)) {
      const m = store[k];
      if (!m || m.entity_type !== type || seen.has(m) || !isMetaVisible(m)) continue;
      seen.add(m);
      metas.push(m);
    }
    metas.sort((a, b) => strCmp(String(a.entity_id), String(b.entity_id)));
    const usedIds = new Set();
    const needAssign = [];
    for (const m of metas) {
      const n = Number(m.fields.id);
      if (m.fields.id !== undefined && m.fields.id !== null && isFinite(n) && n > 0 && !usedIds.has(n)) {
        usedIds.add(n);
      } else {
        needAssign.push(m);
      }
    }
    let nextFree = 1;
    for (const m of needAssign) {
      while (usedIds.has(nextFree)) nextFree++;
      const oldN = m.fields.id !== undefined && m.fields.id !== null ? Number(m.fields.id) : null;
      usedIds.add(nextFree);
      m.fields.id = nextFree;
      if (type === 'account' && oldN !== null && oldAccountIdCounts.get(String(oldN)) === 1 && !remapUniqueOldAccId.has(String(oldN))) {
        remapUniqueOldAccId.set(String(oldN), nextFree);
      }
      touchedTypes.add(type);
    }
    if (type === 'account') {
      for (const m of metas) {
        if (m.fields && m.fields.uid !== undefined && m.fields.id !== undefined) accUidToFinalId.set(String(m.fields.uid), m.fields.id);
      }
    }
  }

  // 账户引用重映射：优先按 tx.account_uid 精确归属；无 account_uid 的老流水仅在旧 account_id 无歧义（仅 1 个账户）时映射
  for (const tName of ['tx', 'balance', 'quota', 'rule']) {
    const list = collectMetasForType(state, tName);
    for (const m of list) {
      if (!m.fields || !isMetaVisible(m)) continue;
      const aUid = m.fields.account_uid;
      if (aUid !== undefined && aUid !== null && aUid !== '' && accUidToFinalId.has(String(aUid))) {
        const newAid = accUidToFinalId.get(String(aUid));
        if (m.fields.account_id !== newAid) { m.fields.account_id = newAid; touchedTypes.add(tName); }
      } else if (m.fields.account_id !== undefined && m.fields.account_id !== null && remapUniqueOldAccId.has(String(m.fields.account_id))) {
        m.fields.account_id = remapUniqueOldAccId.get(String(m.fields.account_id));
        touchedTypes.add(tName);
      }
    }
  }
}

function materializeTouched(state, touchedTypes, touchedKv) {
  dedupeNumericEntityIds(state, touchedTypes);
  for (const t of touchedTypes) {
    if (t === 'watchlist') materializeWatchlist(state);
    else if (ENTITY_COLLECTION[t]) materializeCollection(state, t);
  }
  for (const pair of touchedKv.values()) materializeKvField(state, pair[0], pair[1]);

  let maxNum = 0;
  for (const ck of ['transactions', 'accounts', 'balances', 'rules', 'quotas']) {
    for (const it of state[ck]) {
      const n = Number(it.id);
      if (isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  state.next_id = Math.max(Number(state.next_id) || 1, maxNum + 1);
}

function pushAppliedOpId(state, opId, appliedSet) {
  if (!opId) return;
  if (appliedSet && appliedSet.has(opId)) return;
  if (appliedSet) appliedSet.add(opId);
  state._applied_op_ids.push(opId);
  if (state._applied_op_ids.length > MAX_APPLIED_IDS) {
    state._applied_op_ids.splice(0, state._applied_op_ids.length - MAX_APPLIED_IDS);
  }
}

function applyOpInPlace(state, op, env) {
  if (!op || typeof op !== 'object') return { applied: false };
  const type = String(op.entity_type || '');
  const eid = op.entity_id !== undefined && op.entity_id !== null ? String(op.entity_id) : '';
  const kind = String(op.kind || '');
  const hlc = op.hlc || '';
  const dev = String(op.device_id || op.hlc?.split('.').slice(2).join('.') || '');
  if (!type || !eid || !hlc) return { applied: false };

  if (op.op_id) {
    if (env.appliedSet.has(op.op_id)) return { applied: false };
    if (state._applied_op_ids.includes(op.op_id)) {
      env.appliedSet.add(op.op_id);
      return { applied: false };
    }
  }

  let result = { applied: false };
  const fieldsIn = op.fields && typeof op.fields === 'object' ? op.fields : (op.value && typeof op.value === 'object' && kind !== 'kv_field' && type !== 'watchlist' ? op.value : null);

  if (type === 'kv_field' || type === 'setting') {
    const m = ensureMeta(state, type, eid);
    m.aliases = m.aliases || [eid];
    env.touchedKv.set(type + '|' + eid, [type, m]);
    if (kind === 'put' || kind === 'patch') {
      const val = op.value !== undefined ? op.value : (fieldsIn && fieldsIn.value !== undefined ? fieldsIn.value : fieldsIn);
      if (val !== undefined && (!m.value_hlc || compareLWW(hlc, dev, val, m.value_hlc, m.value_dev || '', m.value) >= 0)) {
        m.value = cloneVal(val);
        m.value_hlc = hlc;
        m.value_dev = dev;
      }
      m.alive_hlc = maxHLC(m.alive_hlc, hlc);
      result = { applied: true };
    } else if (kind === 'delete') {
      m.del_hlc = maxHLC(m.del_hlc, hlc);
      result = { applied: true };
    }
  } else if (type === 'watchlist') {
    const m = ensureMeta(state, type, eid);
    m.aliases = m.aliases || [eid];
    env.touchedTypes.add(type);
    if (kind === 'put' || kind === 'patch') {
      const val = op.value !== undefined ? op.value : (fieldsIn && fieldsIn.provider_key ? fieldsIn.provider_key : eid);
      if (m.value_hlc === null || m.value_hlc === undefined || compareLWW(hlc, dev, val, m.value_hlc, m.value_dev || '', m.value) >= 0) {
        m.value = val;
        m.value_hlc = hlc;
        m.value_dev = dev;
      }
      m.alive_hlc = maxHLC(m.alive_hlc, hlc);
      result = { applied: true };
    } else if (kind === 'delete') {
      m.del_hlc = maxHLC(m.del_hlc, hlc);
      result = { applied: true };
    }
  } else if (ENTITY_COLLECTION[type]) {
    const m = ensureMeta(state, type, eid);
    m.aliases = m.aliases || [eid];
    env.touchedTypes.add(type);

    if (kind === 'put' || kind === 'patch') {
      if (fieldsIn) for (const f of Object.keys(fieldsIn)) setMetaField(m, f, fieldsIn[f], hlc, dev);
      m.alive_hlc = maxHLC(m.alive_hlc, hlc);
      result = { applied: true };
    } else if (kind === 'delete') {
      m.del_hlc = maxHLC(m.del_hlc, hlc);
      state._tombstones[type + '|' + m.entity_id] = maxHLC(state._tombstones[type + '|' + m.entity_id], hlc);
      result = { applied: true };
    } else if (kind === 'confirm') {
      const incoming = {};
      for (const k of CONFIRM_FIELD_KEYS) if (op.fields && op.fields[k] !== undefined) incoming[k] = op.fields[k];
      incoming.status = 'confirmed';
      if (incoming.confirm_date === undefined && op.fields && op.fields.confirm_date !== undefined) incoming.confirm_date = op.fields.confirm_date;

      const curStatus = m.fields.status || (m.fields._rawStatus) || 'pending';
      const isAlreadyConfirmed = curStatus === 'confirmed';
      let differs = false;
      if (isAlreadyConfirmed) {
        const compareKeys = new Set();
        for (const k of COMPARE_VALUE_KEYS) if (incoming[k] !== undefined || m.fields[k] !== undefined) compareKeys.add(k);
        for (const k of compareKeys) {
          if (incoming[k] !== undefined && !valuesEqual(incoming[k], m.fields[k])) differs = true;
        }
      }

      // 先捕获本地原值快照再写字段，避免 localSnap 被覆盖成 incoming 导致裁决界面两边一样
      const localSnapBefore = {};
      for (const k of COMPARE_VALUE_KEYS.concat(['status'])) if (m.fields[k] !== undefined) localSnapBefore[k] = cloneVal(m.fields[k]);

      // 字段写入对所有 confirm 一视同仁走 LWW max 寄存器，保证与到达顺序无关地收敛；
      // applied/conflict 仅作为当前副本的过程提示与人工裁决记录（cleanStateForExport 会剥离）。
      if (fieldsIn) for (const f of Object.keys(fieldsIn)) setMetaField(m, f, fieldsIn[f], hlc, dev);
      for (const k of Object.keys(incoming)) setMetaField(m, k, incoming[k], hlc, dev);
      setMetaField(m, 'status', 'confirmed', hlc, dev);
      m.alive_hlc = maxHLC(m.alive_hlc, hlc);

      if (!isAlreadyConfirmed) {
        result = { applied: true };
      } else if (!differs) {
        result = { applied: false };
      } else {
        const localSnap = localSnapBefore;
        const incomingSnap = Object.assign({}, incoming);
        const conflict = { entity_id: m.entity_id, local: localSnap, incoming: incomingSnap, at: hlc, op_id: op.op_id || null };
        state._sync_conflicts.push(conflict);
        if (state._sync_conflicts.length > 2000) state._sync_conflicts.splice(0, state._sync_conflicts.length - 2000);
        env.conflicts.push(conflict);
        result = { applied: false, conflict };
      }
    } else {
      return { applied: false };
    }
  } else {
    return { applied: false };
  }

  if (op.op_id) pushAppliedOpId(state, op.op_id, env.appliedSet);
  return result;
}

function newEnv() {
  return { appliedSet: new Set(), touchedTypes: new Set(), touchedKv: new Map(), conflicts: [], appliedCount: 0 };
}

export function applyOperationToState(state, op, ctx) {
  const next = ensureBaseState(cloneVal(state || {}));
  const env = newEnv();
  const r = applyOpInPlace(next, op, env);
  materializeTouched(next, env.touchedTypes, env.touchedKv);
  if (r.applied) env.appliedCount = 1;
  if (ctx && ctx.conflicts && env.conflicts.length) ctx.conflicts.push(...env.conflicts);
  return { state: next, applied: Boolean(r.applied), conflict: r.conflict };
}

export function applyOperationsBatch(state, ops, ctx) {
  const next = ensureBaseState(cloneVal(state || {}));
  const env = newEnv();
  for (const opId of next._applied_op_ids) env.appliedSet.add(opId);
  const list = Array.isArray(ops) ? ops : [];
  for (const op of list) {
    const r = applyOpInPlace(next, op, env);
    if (r.applied) env.appliedCount++;
  }
  materializeTouched(next, env.touchedTypes, env.touchedKv);
  if (ctx && ctx.conflicts && env.conflicts.length) ctx.conflicts.push(...env.conflicts);
  return { state: next, appliedCount: env.appliedCount, conflicts: env.conflicts };
}

function randomUuid() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export function createOperation(entityType, entityId, kind, fieldsOrValue, opts) {
  const o = opts || {};
  const op = {
    op_id: o.op_id || (String(o.device_id || 'dev').slice(0, 20) + '-' + randomUuid()),
    entity_type: entityType,
    entity_id: String(entityId),
    kind,
    hlc: o.hlc || nextHLC(o.lastHlc || null, o.nowMs, o.device_id),
    device_id: String(o.device_id || 'device'),
  };
  if (kind !== 'delete' && fieldsOrValue !== undefined) {
    if (entityType === 'kv_field' || entityType === 'setting' || entityType === 'watchlist') {
      if (entityType === 'watchlist' && kind !== 'delete') op.value = String(entityId);
      else op.value = cloneVal(fieldsOrValue);
    } else {
      op.fields = cloneVal(fieldsOrValue);
    }
  } else if (kind === 'delete' && fieldsOrValue !== undefined && entityType === 'watchlist') {
    op.value = cloneVal(fieldsOrValue);
  }
  return op;
}

export const makeOperation = createOperation;

export function bootstrapFromLegacyState(legacyState, deviceId, nowMs) {
  const base = cleanStateForExport(legacyState || {});
  base._rev = Number(legacyState && legacyState._rev) || 0;
  if (legacyState && legacyState.next_id) base.next_id = legacyState.next_id;
  const dev = String(deviceId || 'device');
  const ops = [];
  let lastHlc = null;
  const now = nowMs !== undefined && nowMs !== null ? Number(nowMs) : Date.now();

  const mk = (type, eid, fields) => {
    lastHlc = nextHLC(lastHlc, now, dev);
    const op = {
      op_id: (dev.slice(0, 20) + '-' + randomUuid()).slice(0, 80),
      entity_type: type,
      entity_id: String(eid),
      kind: 'put',
      fields: cloneVal(fields),
      hlc: lastHlc,
      device_id: dev,
    };
    ops.push(op);
  };

  const cleanItem = (it) => {
    const out = {};
    for (const k of Object.keys(it || {})) {
      if (INTERNAL_ITEM_FIELDS.has(k) || it[k] === undefined) continue;
      out[k] = cloneVal(it[k]);
    }
    return out;
  };

  const typeByColl = [
    ['transactions', 'tx'], ['accounts', 'account'], ['instruments_extra', 'instrument_extra'],
    ['balances', 'balance'], ['rules', 'rule'], ['quotas', 'quota'],
  ];
  for (const [ck, type] of typeByColl) {
    const arr = Array.isArray(base[ck]) ? base[ck] : [];
    const cleaned = [];
    for (const raw of arr) {
      if (!raw || typeof raw !== 'object') continue;
      const item = cleanItem(raw);
      let eid;
      if (type === 'instrument_extra') {
        eid = String(item.provider_key || item.uid || item.id || randomUuid());
        if (!item.provider_key) item.provider_key = eid;
      } else {
        if (!item.uid) item.uid = randomUuid();
        eid = String(item.uid);
      }
      cleaned.push(item);
      mk(type, eid, item);
    }
    base[ck] = cleaned;
  }

  base.watchlist = Array.from(new Set((Array.isArray(base.watchlist) ? base.watchlist : []).map((w) => typeof w === 'string' ? w : String(w && w.provider_key || '')).filter(Boolean))).sort(strCmp);
  for (const w of base.watchlist) {
    lastHlc = nextHLC(lastHlc, now, dev);
    ops.push({
      op_id: (dev.slice(0, 20) + '-' + randomUuid()).slice(0, 80),
      entity_type: 'watchlist', entity_id: w, kind: 'put', value: w, hlc: lastHlc, device_id: dev,
    });
  }

  for (const root of ['custom_navs', 'custom_incomes', 'meta_overrides']) {
    const obj = base[root] && typeof base[root] === 'object' ? base[root] : {};
    for (const pk of Object.keys(obj).sort(strCmp)) {
      const inner = obj[pk];
      if (!inner || typeof inner !== 'object') continue;
      for (const sub of Object.keys(inner).sort(strCmp)) {
        lastHlc = nextHLC(lastHlc, now, dev);
        const eid = root + '|' + pk + '|' + sub;
        ops.push({
          op_id: (dev.slice(0, 20) + '-' + randomUuid()).slice(0, 80),
          entity_type: 'kv_field', entity_id: eid, kind: 'put', value: cloneVal(inner[sub]), hlc: lastHlc, device_id: dev,
        });
      }
    }
  }

  const res = applyOperationsBatch(base, ops);
  return { ops, state: res.state };
}

function stripCleanValue(v, isTopLevel) {
  if (Array.isArray(v)) {
    const arr = v.map((x) => stripCleanValue(x, false));
    arr.sort((a, b) => strCmp(stableStringify(a), stableStringify(b)));
    return arr;
  }
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort(strCmp)) {
      if (k.startsWith('_')) continue;
      if (isTopLevel && (k === 'next_id' || k === 'kv')) continue;
      if (!isTopLevel && INTERNAL_ITEM_FIELDS.has(k)) continue;
      const cv = stripCleanValue(v[k], false);
      if (cv !== undefined) out[k] = cv;
    }
    return out;
  }
  return v === undefined ? null : v;
}

export function cleanStateForExport(state) {
  const out = {};
  const src = state || {};
  for (const k of Object.keys(src).sort(strCmp)) {
    if (k.startsWith('_') || k === 'next_id' || k === 'kv') continue;
    const v = stripCleanValue(src[k], true);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function mergeStates(a, b) {
  const base = ensureBaseState(cloneVal(a || {}));
  ensureBaseState(base);
  const other = ensureBaseState(cloneVal(b || {}));
  const touchedTypes = new Set();
  const touchedKv = new Map();

  const mergeMeta = (targetStore, m) => {
    const key = m.entity_type + '|' + m.entity_id;
    let tm = targetStore[key];
    if (!tm) {
      tm = cloneVal(m);
      tm.aliases = Array.from(new Set((m.aliases || [m.entity_id]).concat([m.entity_id])));
      targetStore[key] = tm;
      return tm;
    }
    tm.aliases = Array.from(new Set((tm.aliases || []).concat(m.aliases || [], [m.entity_id])));
    for (const f of Object.keys(m.fields || {})) {
      setMetaField(tm, f, m.fields[f], m.hlc[f] || '', (m.dev && m.dev[f]) || '');
    }
    tm.alive_hlc = maxHLC(tm.alive_hlc, m.alive_hlc);
    tm.del_hlc = maxHLC(tm.del_hlc, m.del_hlc);
    if (m.entity_type === 'kv_field' || m.entity_type === 'setting' || m.entity_type === 'watchlist') {
      if (m.value !== undefined && (tm.value_hlc === null || tm.value_hlc === undefined || compareLWW(m.value_hlc || '', m.value_dev || '', m.value, tm.value_hlc, tm.value_dev || '', tm.value) >= 0)) {
        tm.value = cloneVal(m.value);
        tm.value_hlc = m.value_hlc || null;
        tm.value_dev = m.value_dev || '';
      }
    }
    return tm;
  };

  // Include untouched plain items from both states into meta so nothing is lost on direct state merge.
  const absorbItems = (s) => {
    for (const [type, ck] of Object.entries(ENTITY_COLLECTION)) {
      for (const item of s[ck] || []) {
        const k = canonicalItemKey(item, type);
        const hasMeta = Object.keys(base._sync_meta).some((mk) => {
          const m = base._sync_meta[mk];
          return m && m.entity_type === type && ((m.aliases || []).includes(k) || m.entity_id === k);
        });
        if (!hasMeta && item && typeof item === 'object') {
          const fh = item._field_hlc || {};
          const m = { entity_type: type, entity_id: k, aliases: [k], fields: cleanFields(item), hlc: {}, dev: {}, alive_hlc: null, del_hlc: null };
          for (const f of Object.keys(m.fields)) m.hlc[f] = fh[f] || '';
          base._sync_meta[type + '|' + k] = m;
          touchedTypes.add(type);
        }
      }
    }
  };
  absorbItems(other);

  for (const k of Object.keys(other._sync_meta)) {
    const m = other._sync_meta[k];
    if (!m) continue;
    mergeMeta(base._sync_meta, m);
    if (m.entity_type === 'kv_field' || m.entity_type === 'setting') {
      touchedKv.set(k, [m.entity_type, base._sync_meta[m.entity_type + '|' + m.entity_id]]);
    } else touchedTypes.add(m.entity_type);
  }
  for (const t of touchedTypes) {
    for (const m of collectMetasForType(base, t)) {
      if (m.entity_type === 'kv_field' || m.entity_type === 'setting') touchedKv.set(m.entity_type + '|' + m.entity_id, [m.entity_type, m]);
    }
  }
  for (const tk of Object.keys(other._tombstones || {})) base._tombstones[tk] = maxHLC(base._tombstones[tk], other._tombstones[tk]);
  const idSet = new Set(base._applied_op_ids);
  for (const id of other._applied_op_ids) if (!idSet.has(id)) { idSet.add(id); base._applied_op_ids.push(id); }
  base._applied_op_ids = base._applied_op_ids.slice(-MAX_APPLIED_IDS);

  materializeTouched(base, touchedTypes, touchedKv);
  return base;
}
