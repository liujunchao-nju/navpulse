import {
  CS_GROUP_NAMES, bucketOf, sha256Hex, writeShard, readShardJson, formatBjDateTime,
} from './codec.js';
import {
  kvGetJson, kvSetJson, kvGetMany, kvSetBatch, recordSourceHealth,
} from './store.js';
import { buildPostingsForBatch, serializeMapToObject, mergePostingObjects } from './search.js';
import { VERIFIED_ALIASES } from './seeds.js';

const PART_SIZE = 2000;
const SEARCH_BLOCKS_PER_JOB = 4; // 4 * 1000 rows per search job
const CHAR_FINALIZE_PER_JOB = 16;
const CP_FINALIZE_PER_JOB = 60;

const GROUP_TO_SOURCE = {
  funds: 'fund', ccb: 'ccb', cmb: 'cmb', icbc: 'icbc', bocwm: 'bocwm', etfs: 'tencent',
};

export function defaultEmptyManifestGroup() {
  return { count: 0, hash: '', parts: [], as_of: '' };
}

// Initializes an export chain. Returns enqueued job array via enqueueFn.
export async function startExportPlan(db, nowMs, enqueueFn) {
  const prevManifest = (await readShardJson(db, 'manifest.json')) || (await kvGetJson(db, 'manifest:last', null));
  const prevCs = prevManifest && prevManifest.cross_section ? prevManifest.cross_section : {};
  await kvSetJson(db, 'export_state', {
    started_at: new Date(nowMs).toISOString(),
    started_at_ms: nowMs,
    cross_section: { ...prevCs }, // groups not yet refreshed keep old entry; overwritten per group
    curve_hashes: prevManifest && prevManifest.curve_buckets ? { ...prevManifest.curve_buckets.hashes } : {},
  });
  // Write aliases shard upfront (tiny, stable).
  await writeShard(db, 'aliases.json', VERIFIED_ALIASES);
  await enqueueFn([{
    id: 'export:cs:0:0', domain: 'internal', kind: 'export_cs_group',
    payload: { groupIdx: 0, lastKey: '', partIdx: 0, partShas: [], parts: [] },
    priority: 40, nextRunAt: nowMs,
  }]);
}

function chainJob(id, kind, payload, nowMs, priority = 40) {
  return { id, domain: 'internal', kind, payload, priority, nextRunAt: nowMs };
}

// Executes one small chunk of cross-section export (1 part = up to 2000 items, or group finalize).
export async function runExportCsGroup(db, payload, nowMs, enqueueFn) {
  const groupIdx = Number(payload.groupIdx || 0);
  if (groupIdx >= CS_GROUP_NAMES.length) {
    await enqueueFn([chainJob('export:curves:0', 'export_curves_batch', { batchIdx: 0 }, nowMs)]);
    return { doneGroup: true, movedToCurves: true };
  }
  const group = CS_GROUP_NAMES[groupIdx];
  const partIdx = Number(payload.partIdx || 0);
  const lastKey = payload.lastKey || '';
  const partShas = (payload.partShas || []).slice();
  const parts = (payload.parts || []).slice();

  let asOf = payload.asOf || '';
  if (partIdx === 0) {
    const todayBj = new Date(nowMs + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const metaRow = await db.prepare(
      `SELECT COUNT(*) AS c, MAX(CASE WHEN json_extract(item_json, '$[5]') <= ? THEN json_extract(item_json, '$[5]') ELSE NULL END) AS max_nd FROM col_cross_section WHERE group_name = ?`,
    ).bind(todayBj, group).first();
    const total = Number(metaRow && metaRow.c || 0);
    asOf = String(metaRow && metaRow.max_nd || '').slice(0, 10);
    const state = await kvGetJson(db, 'export_state', { cross_section: {}, curve_hashes: {} });
    const prevEntry = state.cross_section && state.cross_section[group] && state.cross_section[group].count > 0
      ? state.cross_section[group] : null;

    if (prevEntry && (total === 0 || total < prevEntry.count * 0.85)) {
      // Shrink protection: never publish a shrunk group below 85% of last published count.
      await recordSourceHealth(db, GROUP_TO_SOURCE[group], {
        status: 'stale',
        count: prevEntry.count,
        as_of: prevEntry.as_of || '',
        message: `数量缩水保护：本次抓到 ${total} 条，低于上次 ${prevEntry.count} 条的 85%，沿用上一版分片`,
      }, nowMs);
      return advanceGroupAfterSkip(db, groupIdx, nowMs, enqueueFn);
    }
    if (total === 0) {
      state.cross_section = state.cross_section || {};
      state.cross_section[group] = defaultEmptyManifestGroup();
      await kvSetJson(db, 'export_state', state);
      await recordSourceHealth(db, GROUP_TO_SOURCE[group], { status: 'degraded', count: 0, message: '该组暂无数据' }, nowMs);
      return advanceGroupAfterSkip(db, groupIdx, nowMs, enqueueFn);
    }
    payload._groupTotal = total;
  }

  const sql = lastKey
    ? 'SELECT provider_key, item_json FROM col_cross_section WHERE group_name = ? AND provider_key > ? ORDER BY provider_key ASC LIMIT ?'
    : 'SELECT provider_key, item_json FROM col_cross_section WHERE group_name = ? ORDER BY provider_key ASC LIMIT ?';
  const stmt = db.prepare(sql);
  const res = lastKey
    ? await stmt.bind(group, lastKey, PART_SIZE).all()
    : await stmt.bind(group, PART_SIZE).all();
  const rows = (res && res.results) || [];

  let partResult = null;
  if (rows.length > 0) {
    // item_json is already an encoded 13-col array JSON string: concatenate without 2000x parse+stringify.
    const jsonStr = '[' + rows.map((r) => r.item_json).join(',') + ']';
    const path = `cs/${group}.${partIdx}.json`;
    partResult = await writeShard(db, path, jsonStr);
    partShas.push(partResult.sha256);
    parts.push(path);
  }

  const nextLastKey = rows.length ? rows[rows.length - 1].provider_key : lastKey;
  if (rows.length === PART_SIZE) {
    // More rows exist in this group: enqueue next part.
    await enqueueFn([chainJob(
      `export:cs:${groupIdx}:${partIdx + 1}`, 'export_cs_group',
      { groupIdx, lastKey: nextLastKey, partIdx: partIdx + 1, partShas, parts, asOf },
      nowMs,
    )]);
    return { group, partIdx, rows: rows.length, doneGroup: false };
  }

  // Group complete: commit group entry to export_state, clean extra stale part files.
  const state = await kvGetJson(db, 'export_state', { cross_section: {}, curve_hashes: {} });
  const count = partIdx * PART_SIZE + rows.length;
  const hash = parts.length ? await sha256Hex(partShas.join('')) : '';
  const prevParts = (state.cross_section[group] && state.cross_section[group].parts) || [];
  if (prevParts.length > parts.length) {
    for (let k = parts.length; k < prevParts.length; k++) {
      await db.prepare('DELETE FROM pub_shards WHERE path = ?').bind(`cs/${group}.${k}.json`).run();
    }
  }
  state.cross_section = state.cross_section || {};
  state.cross_section[group] = { count, hash, parts, as_of: asOf };
  await kvSetJson(db, 'export_state', state);

  const openRow = await db.prepare('SELECT v FROM col_kv WHERE k = ?').bind(`circuit:${group}`).first();
  const openUntil = Number(openRow && openRow.v || 0);
  if (!(openUntil > nowMs)) {
    await recordSourceHealth(db, GROUP_TO_SOURCE[group], {
      status: 'ok', count, as_of: asOf, message: '分片导出正常',
    }, nowMs);
  }
  return advanceGroupAfterSkip(db, groupIdx, nowMs, enqueueFn);
}

async function advanceGroupAfterSkip(db, groupIdx, nowMs, enqueueFn) {
  const nextGroup = groupIdx + 1;
  if (nextGroup >= CS_GROUP_NAMES.length) {
    await enqueueFn([chainJob('export:curves:0', 'export_curves_batch', { batchIdx: 0 }, nowMs)]);
  } else {
    await enqueueFn([chainJob(
      `export:cs:${nextGroup}:0`, 'export_cs_group',
      { groupIdx: nextGroup, lastKey: '', partIdx: 0, partShas: [], parts: [] },
      nowMs,
    )]);
  }
  return { doneGroup: true, nextGroup };
}

// Export 16 curve buckets per job (16 jobs cover all 256 buckets). Uses compact JSON string assembly.
export async function runExportCurvesBatch(db, payload, nowMs, enqueueFn) {
  const batchIdx = Math.max(0, Math.min(15, Number(payload.batchIdx || 0)));
  const bStart = batchIdx * 16;
  const localHashes = {};
  const writes = [];
  for (let b = bStart; b < bStart + 16; b++) {
    const res = await db.prepare('SELECT provider_key, curve_json FROM col_curves WHERE bucket = ? ORDER BY provider_key ASC').bind(b).all();
    const rows = (res && res.results) || [];
    if (!rows.length) {
      localHashes[String(b)] = null;
      continue; // leave old file unreferenced or overwrite below if exists
    }
    const objStr = '{' + rows.map((r) => JSON.stringify(r.provider_key) + ':' + r.curve_json).join(',') + '}';
    const w = await writeShard(db, `curves/${b}.json`, objStr);
    localHashes[String(b)] = w.sha256;
    writes.push(w.path);
  }
  const state = await kvGetJson(db, 'export_state', { cross_section: {}, curve_hashes: {} });
  state.curve_hashes = Object.assign({}, state.curve_hashes, localHashes);
  // Ensure all 256 keys exist in hashes map (null for missing).
  for (let b = 0; b < 256; b++) {
    const k = String(b);
    if (!(k in state.curve_hashes)) state.curve_hashes[k] = null;
  }
  await kvSetJson(db, 'export_state', state);
  if (batchIdx < 15) {
    await enqueueFn([chainJob(`export:curves:${batchIdx + 1}`, 'export_curves_batch', { batchIdx: batchIdx + 1 }, nowMs)]);
  } else {
    await enqueueFn([chainJob('search:init', 'rebuild_search', { stage: 'init' }, nowMs)]);
  }
  return { batchIdx, nonEmptyBuckets: Object.values(localHashes).filter(Boolean).length };
}

export async function runRebuildSearch(db, payload, nowMs, enqueueFn) {
  const stage = payload.stage || 'init';
  if (stage === 'init') {
    await db.prepare(`DELETE FROM col_kv WHERE k LIKE 'search_tmp:%'`).run();
    await kvSetJson(db, 'search_scan_state', { lastKey: '', baseId: 0, count: 0 });
    await enqueueFn([chainJob('search:scan:0', 'rebuild_search', { stage: 'scan' }, nowMs)]);
    return { stage };
  }

  if (stage === 'scan') {
    const sstate = await kvGetJson(db, 'search_scan_state', { lastKey: '', baseId: 0, count: 0 });
    const limit = 1000 * SEARCH_BLOCKS_PER_JOB;
    const lastKey = sstate.lastKey || '';
    const res = lastKey
      ? await db.prepare('SELECT provider_key, item_json FROM col_cross_section WHERE provider_key > ? ORDER BY provider_key ASC LIMIT ?').bind(lastKey, limit).all()
      : await db.prepare('SELECT provider_key, item_json FROM col_cross_section ORDER BY provider_key ASC LIMIT ?').bind(limit).all();
    const rows = (res && res.results) || [];
    // Write row blocks (up to 4 blocks of 1000).
    for (let off = 0; off < rows.length; off += 1000) {
      const slice = rows.slice(off, off + 1000);
      const blockStart = sstate.baseId + off;
      const jsonStr = '[' + slice.map((r) => r.item_json).join(',') + ']';
      await writeShard(db, `search/rows/${blockStart}.json`, jsonStr);
    }
    // Parse only for postings accumulation.
    const itemArrays = rows.map((r) => { try { return JSON.parse(r.item_json); } catch { return ['', '', '', '', 'nav', '', null, null, null, '', 'unknown', '', null]; } });
    const { charMap, cpMap } = buildPostingsForBatch(itemArrays, sstate.baseId);

    // Group char postings by bucket 0..63 and merge with existing temp keys.
    const charByBucket = new Map();
    for (const [ch, ids] of charMap) {
      const b = ch.codePointAt(0) % 64;
      if (!charByBucket.has(b)) charByBucket.set(b, {});
      const obj = charByBucket.get(b);
      obj[ch] = ids;
    }
    const charKeys = Array.from(charByBucket.keys()).map((b) => `search_tmp:char:${b}`);
    const charExisting = await kvGetMany(db, charKeys);
    const charWrites = [];
    for (const [b, patchObj] of charByBucket) {
      const k = `search_tmp:char:${b}`;
      let cur = {};
      try { cur = charExisting.get(k) ? JSON.parse(charExisting.get(k)) : {}; } catch { cur = {}; }
      charWrites.push([k, JSON.stringify(mergePostingObjects(cur, patchObj))]);
    }

    // Group cp postings by first char of p2.
    const cpByFirst = new Map();
    for (const [p2, ids] of cpMap) {
      const f = p2[0];
      if (!cpByFirst.has(f)) cpByFirst.set(f, {});
      cpByFirst.get(f)[p2] = ids;
    }
    const cpKeys = Array.from(cpByFirst.keys()).map((f) => `search_tmp:cp:${f}`);
    const cpExisting = await kvGetMany(db, cpKeys);
    for (const [f, patchObj] of cpByFirst) {
      const k = `search_tmp:cp:${f}`;
      let cur = {};
      try { cur = cpExisting.get(k) ? JSON.parse(cpExisting.get(k)) : {}; } catch { cur = {}; }
      charWrites.push([k, JSON.stringify(mergePostingObjects(cur, patchObj))]);
    }
    await kvSetBatch(db, charWrites);

    const nextBaseId = sstate.baseId + rows.length;
    const nextLastKey = rows.length ? rows[rows.length - 1].provider_key : lastKey;
    await kvSetJson(db, 'search_scan_state', { lastKey: nextLastKey, baseId: nextBaseId, count: nextBaseId });
    if (rows.length === limit) {
      await enqueueFn([chainJob(`search:scan:${nextBaseId}`, 'rebuild_search', { stage: 'scan' }, nowMs)]);
    } else {
      // Clean stale trailing row blocks from older larger index.
      await db.prepare(`DELETE FROM pub_shards WHERE path LIKE 'search/rows/%' AND CAST(SUBSTR(path, 13) AS INTEGER) >= ?`).bind(nextBaseId).run();
      await enqueueFn([chainJob('search:char:0', 'rebuild_search', { stage: 'char_finalize', bucketStart: 0 }, nowMs)]);
    }
    return { stage, scanned: rows.length, baseId: nextBaseId };
  }

  if (stage === 'char_finalize') {
    const bucketStart = Number(payload.bucketStart || 0);
    const keys = [];
    for (let b = bucketStart; b < bucketStart + CHAR_FINALIZE_PER_JOB && b < 64; b++) keys.push(`search_tmp:char:${b}`);
    const vals = await kvGetMany(db, keys);
    for (let b = bucketStart; b < bucketStart + CHAR_FINALIZE_PER_JOB && b < 64; b++) {
      const raw = vals.get(`search_tmp:char:${b}`);
      const obj = raw ? JSON.parse(raw) : {};
      await writeShard(db, `search/char/${b}.json`, obj);
    }
    if (bucketStart + CHAR_FINALIZE_PER_JOB < 64) {
      const nb = bucketStart + CHAR_FINALIZE_PER_JOB;
      await enqueueFn([chainJob(`search:char:${nb}`, 'rebuild_search', { stage: 'char_finalize', bucketStart: nb }, nowMs)]);
    } else {
      await enqueueFn([chainJob('search:cp:init', 'rebuild_search', { stage: 'cp_init' }, nowMs)]);
    }
    return { stage, bucketStart };
  }

  if (stage === 'cp_init') {
    const res = await db.prepare(`SELECT k, v FROM col_kv WHERE k LIKE 'search_tmp:cp:%'`).all();
    const allKeys = new Set();
    for (const r of res.results || []) {
      try {
        const obj = JSON.parse(r.v || '{}');
        for (const p2 of Object.keys(obj)) allKeys.add(p2);
      } catch { /* ignore */ }
    }
    const sorted = Array.from(allKeys).sort();
    await kvSetJson(db, 'search_cp_queue', sorted);
    await enqueueFn([chainJob('search:cp:0', 'rebuild_search', { stage: 'cp_finalize', idx: 0 }, nowMs)]);
    return { stage, cpCount: sorted.length };
  }

  if (stage === 'cp_finalize') {
    const idx = Number(payload.idx || 0);
    const queue = await kvGetJson(db, 'search_cp_queue', []);
    const slice = queue.slice(idx, idx + CP_FINALIZE_PER_JOB);
    if (slice.length) {
      const keys = slice.map((p2) => `search_tmp:cp:${p2[0]}`);
      const firstRows = await kvGetMany(db, Array.from(new Set(keys)));
      const mergedCache = new Map();
      for (const p2 of slice) {
        const fk = `search_tmp:cp:${p2[0]}`;
        if (!mergedCache.has(fk)) {
          try { mergedCache.set(fk, JSON.parse(firstRows.get(fk) || '{}')); } catch { mergedCache.set(fk, {}); }
        }
        const obj = mergedCache.get(fk);
        await writeShard(db, `search/cp/${p2}.json`, obj[p2] || []);
      }
    }
    if (idx + CP_FINALIZE_PER_JOB < queue.length) {
      const ni = idx + CP_FINALIZE_PER_JOB;
      await enqueueFn([chainJob(`search:cp:${ni}`, 'rebuild_search', { stage: 'cp_finalize', idx: ni }, nowMs)]);
    } else {
      await enqueueFn([chainJob('export:manifest:final', 'publish_manifest', {}, nowMs, 45)]);
    }
    return { stage, written: slice.length };
  }
  return { stage, unknown: true };
}

export async function runPublishManifest(db, nowMs) {
  const state = await kvGetJson(db, 'export_state', { cross_section: {}, curve_hashes: {} });
  const prevManifest = (await readShardJson(db, 'manifest.json')) || (await kvGetJson(db, 'manifest:last', null));
  const prevCs = (prevManifest && prevManifest.cross_section) || {};
  const prevCurveHashes = (prevManifest && prevManifest.curve_buckets && prevManifest.curve_buckets.hashes) || {};
  let prevTotal = 0;
  for (const g of CS_GROUP_NAMES) prevTotal += Number((prevCs[g] || {}).count || 0);

  const scanState = await kvGetJson(db, 'search_scan_state', { count: 0 });
  const count = Number(scanState.count || 0);
  const searchRows = await db.prepare(
    `SELECT path, sha256 FROM pub_shards WHERE path LIKE 'search/rows/%' OR path LIKE 'search/char/%' OR path LIKE 'search/cp/%' ORDER BY path ASC`,
  ).all();
  const sList = (searchRows.results || []).map((r) => `${r.path}:${r.sha256}`).join('|');
  const searchHash = count > 0 ? await sha256Hex(sList) : '';
  const cpPrefixes = (searchRows.results || [])
    .map((r) => String(r.path || ''))
    .filter((p) => p.startsWith('search/cp/') && p.endsWith('.json'))
    .map((p) => p.slice('search/cp/'.length, -'.json'.length))
    .filter((s) => /^[a-z0-9]{2}$/.test(s))
    .sort();
  const aliasRow = await db.prepare('SELECT sha256 FROM pub_shards WHERE path = ?').bind('aliases.json').first();
  const curveHashes = state.curve_hashes || {};
  const fullCurveHashes = {};
  for (let b = 0; b < 256; b++) {
    const key = String(b);
    if (Object.prototype.hasOwnProperty.call(curveHashes, key)) fullCurveHashes[key] = curveHashes[key] || null;
    else fullCurveHashes[key] = prevCurveHashes[key] || null;
  }

  const csOut = {};
  let csTotal = 0;
  for (const g of CS_GROUP_NAMES) {
    // 组未在本次导出中刷新时沿用上一版 manifest 对应组（如独立 rebuild_search 后收尾发布），绝不默认成 0 清空门户行情
    const entry = state.cross_section[g] || prevCs[g] || defaultEmptyManifestGroup();
    csOut[g] = entry;
    csTotal += Number(entry.count || 0);
  }
  if (csTotal === 0 && prevTotal > 0) {
    // 防呆护栏：非首版绝不发布截面总数为 0 的 manifest
    await db.prepare("DELETE FROM col_kv WHERE k = 'export_state'").run();
    return { skipped: true, reason: 'empty_cross_section_guard', prevTotal };
  }

  const searchMeta = (count > 0 && searchHash)
    ? { hash: searchHash, count, block_size: 1000, char_buckets: 64, cp_prefixes: cpPrefixes }
    : (prevManifest && prevManifest.search_index && prevManifest.search_index.hash
      ? Object.assign({}, prevManifest.search_index, { cp_prefixes: prevManifest.search_index.cp_prefixes || cpPrefixes })
      : { hash: searchHash, count, block_size: 1000, char_buckets: 64, cp_prefixes: cpPrefixes });

  const healthMap = await kvGetJson(db, 'sources_health', {});
  const curveCountRow = await db.prepare('SELECT COUNT(*) AS c FROM col_curves').first();
  const bj = formatBjDateTime(nowMs).replace(/[-: ]/g, '').slice(0, 14);
  const randHex = (await sha256Hex(String(nowMs) + Math.random())).slice(0, 8);
  const manifest = {
    schema: 2,
    version: `${bj.slice(0, 8)}-${bj.slice(8)}-${randHex}`,
    generated_at: formatBjDateTime(nowMs),
    generated_tz: 'Asia/Shanghai',
    cross_section: csOut,
    search_index: searchMeta,
    curve_buckets: { count: 256, hashes: fullCurveHashes },
    aliases: { hash: (aliasRow && aliasRow.sha256) || '' },
    sources_health: Object.values(healthMap),
    stats: {
      cross_section_total: csTotal,
      curve_total: Number(curveCountRow && curveCountRow.c || 0),
    },
  };
  // Atomic final step: publish manifest.json AFTER all dependent shards are written.
  await writeShard(db, 'manifest.json', manifest);
  await kvSetJson(db, 'manifest:last', manifest);
  await kvSetJson(db, 'last_export_at', new Date(nowMs).toISOString());
  await db.prepare(`DELETE FROM col_kv WHERE k LIKE 'search_tmp:%' OR k IN ('export_state', 'search_scan_state', 'search_cp_queue')`).run();
  return manifest;
}
