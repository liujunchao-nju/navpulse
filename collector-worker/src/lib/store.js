import { encodeCrossSectionItem, fnv1aHex, mergeCurvePoints, bucketOf } from './codec.js';

export async function kvGet(db, key) {
  const row = await db.prepare('SELECT v FROM col_kv WHERE k = ?').bind(key).first();
  return row ? row.v : null;
}

export async function kvSet(db, key, value) {
  await db.prepare(
    'INSERT INTO col_kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
  ).bind(key, value === null || value === undefined ? '' : String(value)).run();
}

export async function kvGetJson(db, key, fallback = null) {
  const v = await kvGet(db, key);
  if (v === null || v === undefined || v === '') return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
}

export async function kvSetJson(db, key, obj) {
  await kvSet(db, key, JSON.stringify(obj));
}

export async function kvGetMany(db, keys) {
  const map = new Map();
  for (let i = 0; i < keys.length; i += 80) {
    const sub = keys.slice(i, i + 80);
    const ph = sub.map(() => '?').join(',');
    const res = await db.prepare(`SELECT k, v FROM col_kv WHERE k IN (${ph})`).bind(...sub).all();
    for (const r of res.results || []) map.set(r.k, r.v);
  }
  return map;
}

export async function kvSetBatch(db, entries) {
  const stmts = entries.map(([k, v]) => db.prepare(
    'INSERT INTO col_kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
  ).bind(k, v === null || v === undefined ? '' : String(v)));
  for (let i = 0; i < stmts.length; i += 40) await db.batch(stmts.slice(i, i + 40));
}

export function csItemToRow(itemArr, groupName, nowIso) {
  const key = itemArr[0];
  const code = String(itemArr[1] || '');
  const name = String(itemArr[2] || code);
  const itemJson = JSON.stringify(itemArr);
  return {
    provider_key: key,
    group_name: groupName,
    code,
    code_lower: code.toLowerCase(),
    name,
    item_json: itemJson,
    hash: fnv1aHex(itemJson),
    updated_at: nowIso,
  };
}

// Merge patch into existing 13-col array without clobbering known fresh fields with empty placeholders.
export function mergeItemArray(existing, patch) {
  if (!existing) return patch;
  const out = patch.slice();
  out[2] = patch[2] && patch[2] !== patch[1] ? patch[2] : (existing[2] || patch[2]);
  for (const idx of [3, 9]) {
    if (patch[idx] === null || patch[idx] === '') {
      if (existing[idx] !== null && existing[idx] !== undefined && existing[idx] !== '') out[idx] = existing[idx];
    }
  }
  if (Array.isArray(patch[12]) || Array.isArray(existing[12])) {
    const a = Array.isArray(existing[12]) ? existing[12] : [];
    const b = Array.isArray(patch[12]) ? patch[12] : [];
    const mergedEx = [];
    for (let i = 0; i < 7; i++) mergedEx.push(b[i] !== null && b[i] !== undefined && b[i] !== '' ? b[i] : (a[i] === undefined ? null : a[i]));
    const dd = b[7] !== null && b[7] !== undefined && b[7] !== '' ? b[7] : (a[7] === undefined ? null : a[7]);
    if (dd !== null) mergedEx.push(dd);
    out[12] = mergedEx.some((v) => v !== null) ? mergedEx : null;
  }
  if (patch[10] === 'unknown' && existing[10] && existing[10] !== 'unknown') out[10] = existing[10];
  // Once confirmed income (uk='income'), a nav-typed list/catalog patch without wanshou must not flip it back.
  if (existing[4] === 'income' && patch[4] === 'nav' && patch[7] === null && patch[7] !== undefined) {
    out[4] = 'income';
    out[6] = null;
  }
  const patchHasValue = patch[6] !== null || patch[7] !== null;
  const isIsoDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
  const patchIsOlder = isIsoDate(existing[5]) && isIsoDate(patch[5]) && patch[5] < existing[5];
  const dateChanged = !!(patch[5] && existing[5] && String(patch[5]) !== String(existing[5]));
  if ((!patchHasValue && !patch[5] && existing[5]) || patchIsOlder) {
    // patch has no fresh NAV/wanshou/date OR carries an older date: preserve existing fresher quote fields
    out[4] = existing[4] || patch[4];
    out[5] = existing[5];
    out[6] = existing[6];
    out[7] = existing[7];
    out[8] = existing[8];
    if (!patchIsOlder && out[4] === 'income' && (out[8] === null || out[8] === undefined) && patch[8] !== null && patch[8] !== undefined) {
      out[8] = patch[8];
    }
  } else {
    if (patch[6] === null && out[4] === 'income') out[6] = null;
    // 收益指标（万份收益 w / 7日年化 y7）只能随同归属日保留；新归属日未披露该字段时必须留空，绝不把昨日指标挂到新日期上
    if (!dateChanged) {
      if (patch[7] === null && existing[4] === 'income' && out[4] === 'income') out[7] = existing[7];
      if (patch[8] === null && existing[8] !== null && existing[8] !== undefined) out[8] = existing[8];
    }
  }
  if (out[4] === 'income') out[6] = null;
  return out;
}

async function selectExistingByKeys(db, keys) {
  const map = new Map();
  for (let i = 0; i < keys.length; i += 80) {
    const sub = keys.slice(i, i + 80);
    const ph = sub.map(() => '?').join(',');
    const res = await db.prepare(`SELECT provider_key, item_json FROM col_cross_section WHERE provider_key IN (${ph})`).bind(...sub).all();
    for (const r of res.results || []) map.set(r.provider_key, r.item_json);
  }
  return map;
}

// records: array of raw record objects OR pre-encoded 13-col arrays with group_name attached.
// options.mergeExisting: merge non-empty patch fields with existing DB row (prevents catalog clobbering nav).
// Returns { writtenStatements, changedItems }.
export async function upsertCrossSection(db, records, groupName, nowMs = Date.now(), options = {}) {
  if (!records || records.length === 0) return { count: 0 };
  const nowIso = new Date(nowMs).toISOString();
  const encoded = [];
  const seen = new Set();
  for (const rec of records) {
    const arr = Array.isArray(rec) ? rec : encodeCrossSectionItem(rec);
    if (!arr || !arr[0] || seen.has(arr[0])) continue;
    seen.add(arr[0]);
    encoded.push(arr);
  }
  const existingMap = options.mergeExisting !== false
    ? await selectExistingByKeys(db, encoded.map((a) => a[0]))
    : new Map();
  const rows = encoded.map((arr) => {
    let finalArr = arr;
    if (existingMap.has(arr[0])) {
      try { finalArr = mergeItemArray(JSON.parse(existingMap.get(arr[0])), arr); } catch { /* use arr */ }
    }
    return csItemToRow(finalArr, groupName, nowIso);
  });
  for (let i = 0; i < rows.length; i += 40) {
    const stmts = rows.slice(i, i + 40).map((r) => db.prepare(
      'INSERT INTO col_cross_section(provider_key, group_name, code, code_lower, name, item_json, hash, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(provider_key) DO UPDATE SET ' +
      'group_name = excluded.group_name, code = excluded.code, code_lower = excluded.code_lower, ' +
      'name = excluded.name, item_json = excluded.item_json, hash = excluded.hash, updated_at = excluded.updated_at ' +
      'WHERE excluded.hash != col_cross_section.hash',
    ).bind(r.provider_key, r.group_name, r.code, r.code_lower, r.name, r.item_json, r.hash, r.updated_at));
    await db.batch(stmts);
  }
  return { count: rows.length };
}

// Merge points into packed curves in col_curves; ONLY write rows that actually changed.
// updates: [{ providerKey, type, points: [...] }]
export async function mergeAndSaveCurves(db, updates, nowMs = Date.now()) {
  if (!updates || !updates.length) return { written: 0, writtenKeys: [] };
  const grouped = new Map();
  for (const u of updates) {
    if (!u || !u.providerKey || !u.points || !u.points.length) continue;
    if (!grouped.has(u.providerKey)) grouped.set(u.providerKey, { type: u.type, points: [] });
    const g = grouped.get(u.providerKey);
    if (u.type) g.type = u.type;
    g.points.push(...u.points);
  }
  const keys = Array.from(grouped.keys());
  const existing = new Map();
  for (let i = 0; i < keys.length; i += 80) {
    const sub = keys.slice(i, i + 80);
    const ph = sub.map(() => '?').join(',');
    const res = await db.prepare(`SELECT provider_key, curve_json FROM col_curves WHERE provider_key IN (${ph})`).bind(...sub).all();
    for (const r of res.results || []) {
      try { existing.set(r.provider_key, JSON.parse(r.curve_json)); } catch { /* ignore corrupt */ }
    }
  }
  const nowIso = new Date(nowMs).toISOString();
  const toWrite = [];
  for (const [key, g] of grouped) {
    const prev = existing.get(key) || null;
    const merged = mergeCurvePoints(prev, g.points, g.type || (prev ? prev.t : 'nav'), 150);
    if (merged.curve && merged.changed) {
      toWrite.push({ key, curve: merged.curve, latestDate: merged.latestDate, count: merged.count });
    }
  }
  for (let i = 0; i < toWrite.length; i += 40) {
    const stmts = toWrite.slice(i, i + 40).map((w) => db.prepare(
      'INSERT INTO col_curves(provider_key, curve_json, latest_date, count, bucket, updated_at) VALUES(?,?,?,?,?,?) ' +
      'ON CONFLICT(provider_key) DO UPDATE SET curve_json=excluded.curve_json, latest_date=excluded.latest_date, count=excluded.count, bucket=excluded.bucket, updated_at=excluded.updated_at',
    ).bind(w.key, JSON.stringify(w.curve), w.latestDate, w.count, bucketOf(w.key), nowIso));
    await db.batch(stmts);
  }
  return { written: toWrite.length, writtenKeys: toWrite.map((w) => w.key) };
}

// For bulk list jobs: append points ONLY to provider_keys that already have a curve row.
export async function appendPointsToExistingCurves(db, keyedPoints, nowMs = Date.now()) {
  const byKey = new Map();
  for (const kp of keyedPoints || []) {
    if (!kp || !kp.point || !kp.providerKey) continue;
    if (!byKey.has(kp.providerKey)) byKey.set(kp.providerKey, []);
    byKey.get(kp.providerKey).push(kp.point);
  }
  const keys = Array.from(byKey.keys());
  const existKeys = [];
  for (let i = 0; i < keys.length; i += 80) {
    const sub = keys.slice(i, i + 80);
    const ph = sub.map(() => '?').join(',');
    const res = await db.prepare(`SELECT provider_key FROM col_curves WHERE provider_key IN (${ph})`).bind(...sub).all();
    for (const r of res.results || []) existKeys.push(r.provider_key);
  }
  if (!existKeys.length) return { written: 0 };
  return mergeAndSaveCurves(db, existKeys.map((k) => ({ providerKey: k, points: byKey.get(k) })), nowMs);
}

export function makeJobId(domain, kind, tag = '') {
  return tag ? `${domain}:${kind}:${tag}` : `${domain}:${kind}`;
}

export async function enqueueJobs(db, jobs, nowMs = Date.now()) {
  if (!jobs || !jobs.length) return 0;
  const dedup = new Map();
  for (const j of jobs) {
    if (!j || !j.id || !j.kind) continue;
    const id = String(j.id);
    const prio = j.priority === undefined ? 50 : Number(j.priority);
    const nextRun = j.nextRunAt === undefined ? nowMs : Number(j.nextRunAt);
    const domain = j.domain || 'internal';
    const payload = JSON.stringify(j.payload || {});
    const prev = dedup.get(id);
    if (!prev) dedup.set(id, { id, domain, kind: j.kind, payload, priority: prio, nextRunAt: nextRun });
    else {
      prev.priority = Math.min(prev.priority, prio);
      prev.nextRunAt = Math.min(prev.nextRunAt, nextRun);
    }
  }
  const nowIso = new Date(nowMs).toISOString();
  const list = Array.from(dedup.values());
  for (let i = 0; i < list.length; i += 40) {
    const stmts = list.slice(i, i + 40).map((j) => db.prepare(
      'INSERT INTO col_jobs(id, domain, kind, payload, priority, next_run_at, lease_until, attempts, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET ' +
      'priority = MIN(col_jobs.priority, excluded.priority), ' +
      // 已失败重试中的任务保留退避时间，不被重复轮询用 MIN 提前唤醒
      'next_run_at = CASE WHEN col_jobs.attempts > 0 AND col_jobs.next_run_at > excluded.next_run_at THEN col_jobs.next_run_at ELSE MIN(col_jobs.next_run_at, excluded.next_run_at) END, ' +
      'updated_at = excluded.updated_at',
    ).bind(j.id, j.domain, j.kind, j.payload, j.priority, j.nextRunAt, nowIso));
    await db.batch(stmts);
  }
  return list.length;
}

export async function getSourceHealthMap(db) {
  return kvGetJson(db, 'sources_health', {});
}

export async function recordSourceHealth(db, provider, patch, nowMs = Date.now()) {
  const all = await getSourceHealthMap(db);
  const prev = all[provider] || { provider, status: 'unknown', as_of: '', count: 0, checked_at: '', message: '' };
  all[provider] = { ...prev, ...patch, provider, checked_at: patch.checked_at || new Date(nowMs).toISOString() };
  await kvSetJson(db, 'sources_health', all);
  return all[provider];
}
