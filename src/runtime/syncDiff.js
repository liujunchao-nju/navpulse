// 把本地两次状态差异转为增量同步操作（实体用稳定 uid / provider_key，字段级 patch，确认状态机用 confirm 操作）
// HLC 生成：严格大于已知最大 HLC，免疫本机时钟回拨
let _lastWall = 0;
let _counter = 0;

export function nextLocalHlc(lastKnownHlc = '', deviceId = 'dev', nowMs) {
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  if (now > _lastWall) { _lastWall = now; _counter = 0; }
  else { _lastWall = _lastWall; _counter += 1; }
  if (lastKnownHlc) {
    const parts = String(lastKnownHlc).split('.');
    const lw = Number(parts[0] || 0), lc = Number(parts[1] || 0);
    if (lw > _lastWall) { _lastWall = lw; _counter = lc + 1; }
    else if (lw === _lastWall && lc >= _counter) { _counter = lc + 1; }
  }
  return `${_lastWall}.${String(_counter).padStart(5, '0')}.${String(deviceId).slice(0, 16)}`;
}

function uuid() {
  if (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

const INTERNAL_KEYS = new Set(['_field_hlc', 'updated_at']);

function cleanFields(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const k of Object.keys(obj)) {
    if (INTERNAL_KEYS.has(k)) continue;
    const v = obj[k];
    if (v === undefined) continue;
    out[k] = JSON.parse(JSON.stringify(v));
  }
  return out;
}

function diffFields(a, b) {
  const out = {};
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  for (const k of keys) {
    if (INTERNAL_KEYS.has(k)) continue;
    const va = a ? a[k] : undefined, vb = b ? b[k] : undefined;
    if (JSON.stringify(va) !== JSON.stringify(vb)) {
      // 显式记录删除的键为 null（reducer 可处理 null 表示清空或忽略，传 undefined 在 JSON 里会丢，故约定 __undefined 不在此用：用 null 清空）
      out[k] = vb === undefined ? null : vb;
    }
  }
  return out;
}

function indexBy(list, keyFn) {
  const m = new Map();
  (list || []).forEach((it, i) => {
    if (it === null || it === undefined) return;
    const k = keyFn(it, i);
    if (k !== null && k !== undefined && k !== '') m.set(String(k), it);
  });
  return m;
}

export const COLLECTION_DEFS = [
  { col: 'transactions', type: 'tx', key: (it) => it.uid || String(it.id || '') },
  { col: 'accounts', type: 'account', key: (it) => it.uid || String(it.id || '') },
  { col: 'instruments_extra', type: 'instrument_extra', key: (it) => it.provider_key || it.uid },
  { col: 'balances', type: 'balance', key: (it) => it.uid || String(it.id || '') },
  { col: 'rules', type: 'rule', key: (it) => it.uid || String(it.id || '') },
  { col: 'quotas', type: 'quota', key: (it) => it.uid || String(it.id || '') },
];

// 确保所有实体具有稳定 uid（在事务 draft 上调用一次，写入存储持久化）
export function ensureEntityUids(draft) {
  for (const def of COLLECTION_DEFS) {
    const list = Array.isArray(draft[def.col]) ? draft[def.col] : [];
    for (const it of list) {
      if (!it || typeof it !== 'object') continue;
      if (!it.uid || typeof it.uid !== 'string') {
        // 复用已存 _sync_uid 或新随机 UUID
        it.uid = it._sync_uid || uuid();
        if (!it._sync_uid) it._sync_uid = it.uid;
      }
    }
  }
}

export function diffLocalChanges(before, after, { deviceId = 'dev', lastHlc = '' } = {}) {
  const ops = [];
  let hlcCur = lastHlc || '';
  const nextH = () => { hlcCur = nextLocalHlc(hlcCur, deviceId); return hlcCur; };

  for (const def of COLLECTION_DEFS) {
    const bMap = indexBy(before && before[def.col], def.key);
    const aMap = indexBy(after && after[def.col], def.key);
    // 修改或新增
    for (const [id, aItem] of aMap.entries()) {
      const bItem = bMap.get(id);
      if (!bItem) {
        ops.push({ op_id: uuid(), entity_type: def.type, entity_id: id, kind: 'put', fields: cleanFields(aItem), hlc: nextH(), device_id: deviceId });
      } else {
        const changed = diffFields(bItem, aItem);
        const keys = Object.keys(changed);
        if (!keys.length) continue;
        // 流水 pending -> confirmed 用 confirm 状态机语义（保证多端重复确认幂等）
        if (def.type === 'tx' && bItem.status !== 'confirmed' && aItem.status === 'confirmed') {
          ops.push({ op_id: uuid(), entity_type: def.type, entity_id: id, kind: 'confirm', fields: changed, hlc: nextH(), device_id: deviceId });
        } else {
          ops.push({ op_id: uuid(), entity_type: def.type, entity_id: id, kind: 'patch', fields: changed, hlc: nextH(), device_id: deviceId });
        }
      }
    }
    // 删除（before 有 after 无）
    for (const [id] of bMap.entries()) {
      if (!aMap.has(id)) {
        ops.push({ op_id: uuid(), entity_type: def.type, entity_id: id, kind: 'delete', hlc: nextH(), device_id: deviceId });
      }
    }
  }

  // 自选列表（字符串数组）单独按集合成员处理：add 用 put(value=true)，remove 用 delete
  const bW = new Set((before && before.watchlist) || []);
  const aW = new Set((after && after.watchlist) || []);
  for (const pk of aW) {
    if (!bW.has(pk)) ops.push({ op_id: uuid(), entity_type: 'watchlist', entity_id: String(pk), kind: 'put', value: true, hlc: nextH(), device_id: deviceId });
  }
  for (const pk of bW) {
    if (!aW.has(pk)) ops.push({ op_id: uuid(), entity_type: 'watchlist', entity_id: String(pk), kind: 'delete', hlc: nextH(), device_id: deviceId });
  }

  // 字典类（手工补录净值/收益、元数据覆盖）按细粒度键同步，避免两人改不同日期互相覆盖
  for (const dict of ['custom_navs', 'custom_incomes', 'meta_overrides']) {
    const bD = (before && before[dict]) || {}, aD = (after && after[dict]) || {};
    const keys = new Set([...Object.keys(bD), ...Object.keys(aD)]);
    for (const k of keys) {
      const bSub = bD[k] || {}, aSub = aD[k] || {};
      const subKeys = new Set([...Object.keys(bSub), ...Object.keys(aSub)]);
      for (const sk of subKeys) {
        if (JSON.stringify(bSub[sk]) === JSON.stringify(aSub[sk])) continue;
        const eid = `${dict}|${k}|${sk}`;
        if (!(sk in aSub)) ops.push({ op_id: uuid(), entity_type: 'kv_field', entity_id: eid, kind: 'delete', hlc: nextH(), device_id: deviceId });
        else ops.push({ op_id: uuid(), entity_type: 'kv_field', entity_id: eid, kind: 'put', value: aSub[sk], hlc: nextH(), device_id: deviceId });
      }
    }
  }

  return { ops, lastHlc: hlcCur };
}

export function entityCollectionForType(type) {
  const map = { tx: 'transactions', account: 'accounts', instrument_extra: 'instruments_extra', balance: 'balances', rule: 'rules', quota: 'quotas' };
  return map[type] || null;
}
