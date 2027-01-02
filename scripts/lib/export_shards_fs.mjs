// 纯文件系统公开分片导出器（零 D1 / KV 依赖，严格遵循 src/contracts/SHARDS.md）。
// 输出结构：
//   outDir/releases/<version>/{cs,curves,search}/... 与 aliases.json
//   outDir/{cs,curves,search,aliases.json} 顶层最新副本（兼容未升级、不读 shard_base 的旧客户端）
//   outDir/manifest.json（含 shard_base）、push-digest.json、_headers、build_summary.json
// 分片为 UTF-8 纯 JSON 文件（Cloudflare Pages 边缘自动 gzip/br，前端直接 r.json()）。

import fs from 'node:fs';
import path from 'node:path';
import {
  CS_GROUP_NAMES,
  bucketOf,
  mergeCurvePoints,
  encodeCrossSectionItem,
  sha256Hex,
  bjParts,
  formatBjDateTime,
  dayNum,
  isIsoDate,
} from '../../collector-worker/src/lib/codec.js';
import {
  buildPostingsForBatch,
  mergePostingObjects,
  serializeMapToObject,
} from '../../collector-worker/src/lib/search.js';
import { VERIFIED_ALIASES } from '../../collector-worker/src/lib/seeds.js';

const PART_SIZE = 2000;
const SEARCH_BLOCK_SIZE = 1000;
const CHAR_BUCKETS = 64;
const CURVE_BUCKET_COUNT = 256;
const MAX_FILE_BYTES_LIMIT = 20 * 1024 * 1024; // 严格 < 20 MiB
const MAX_FILES_LIMIT = 12000; // 严格 < 12000
const MIN_CROSS_SECTION_TOTAL = 1000; // 严格 >= 1000

const GROUP_TO_SOURCE = {
  funds: 'fund', ccb: 'ccb', cmb: 'cmb', icbc: 'icbc', bocwm: 'bocwm', etfs: 'tencent',
};

export const CF_PAGES_HEADERS_TEXT = [
  '/*',
  '  Access-Control-Allow-Origin: *',
  '',
  '/releases/*',
  '  Cache-Control: public, max-age=31536000, immutable',
  '',
  '/manifest.json',
  '  Cache-Control: no-cache',
  '',
  '/push-digest.json',
  '  Cache-Control: no-cache',
  '',
  '/cs/*',
  '  Cache-Control: no-cache',
  '',
  '/curves/*',
  '  Cache-Control: no-cache',
  '',
  '/search/*',
  '  Cache-Control: no-cache',
  '',
  '/aliases.json',
  '  Cache-Control: no-cache',
  '',
].join('\n');

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normGroupRows(input) {
  let raw = [];
  if (Array.isArray(input)) raw = input;
  else if (input && Array.isArray(input.rows)) raw = input.rows;
  else if (input && typeof input === 'object') raw = Object.values(input);
  const byKey = new Map();
  for (const item of raw) {
    if (!item) continue;
    let row;
    if (Array.isArray(item)) {
      if (!item[0]) continue;
      row = item.length >= 13 ? item.slice(0, 13) : item.concat(new Array(13 - item.length).fill(null));
    } else {
      try { row = encodeCrossSectionItem(item); } catch { continue; }
    }
    byKey.set(row[0], row);
  }
  return Array.from(byKey.values()).sort((a, b) => cmpStr(String(a[0]), String(b[0])));
}

function toPackedCurve(val, maxCurvePoints) {
  if (!val) return null;
  let curve = null;
  if (Array.isArray(val)) {
    const first = val.find((p) => p && typeof p === 'object');
    const typeHint = first && (first.wanshou !== undefined || first.w !== undefined) && first.unit_nav === undefined ? 'income' : 'nav';
    curve = mergeCurvePoints(null, val, typeHint, maxCurvePoints).curve;
  } else if (val.d0 && Array.isArray(val.rows)) {
    curve = mergeCurvePoints(val, [], val.t || 'nav', maxCurvePoints).curve;
  } else if (Array.isArray(val.points)) {
    const prev = val.curve && val.curve.d0 ? val.curve : null;
    curve = mergeCurvePoints(prev, val.points, val.type || val.uk || val.t || (prev && prev.t) || 'nav', maxCurvePoints).curve;
  }
  if (!curve || !curve.d0 || !Array.isArray(curve.rows) || !curve.rows.length) return null;
  return curve;
}

function walkFiles(dir, baseDir = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, baseDir, out);
    else if (entry.isFile()) {
      const rel = path.relative(baseDir, full).split(path.sep).join('/');
      out.push({ rel, bytes: fs.statSync(full).size });
    }
  }
  return out;
}

function writeJsonFile(filePath, valueOrString) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const str = typeof valueOrString === 'string' ? valueOrString : JSON.stringify(valueOrString);
  fs.writeFileSync(filePath, str, 'utf8');
  return str;
}

/**
 * 导出纯文件系统分片站点目录。
 * prevReleasesDir 指向上一次站点输出的 releases/ 目录（保留其中最新 1 个旧版本目录，总数最多 2 个）。
 */
export async function exportShardsToDir({
  outDir,
  groupsMap = {},
  curvesMap = {},
  aliases,
  sourcesHealth,
  prevManifest = null,
  prevGroupsData = null,
  prevReleasesDir = null,
  nowMs = Date.now(),
  maxCurvePoints = 370,
  skipMinTotalGuard = false,
} = {}) {
  if (!outDir) throw new Error('exportShardsToDir: outDir is required');
  nowMs = Number(nowMs) || Date.now();
  outDir = path.resolve(outDir);
  const bj = bjParts(nowMs);
  const dateCompact = bj.dateStr.replace(/-/g, '');
  const dtStr = formatBjDateTime(nowMs); // YYYY-MM-DD HH:mm:ss (Asia/Shanghai)
  const timeCompact = dtStr.slice(11, 19).replace(/:/g, '');
  const randHex = (await sha256Hex(`${nowMs}:${Math.random()}:${outDir}`)).slice(0, 8);
  const version = `gha-${dateCompact}-${timeCompact}-${randHex}`;
  const shardBase = `releases/${version}/`;
  const generatedAt = formatBjDateTime(nowMs);
  const todayBj = bj.dateStr;

  const releasesRoot = path.join(outDir, 'releases');
  const relRoot = path.join(releasesRoot, version);
  fs.mkdirSync(path.join(relRoot, 'cs'), { recursive: true });
  fs.mkdirSync(path.join(relRoot, 'curves'), { recursive: true });
  fs.mkdirSync(path.join(relRoot, 'search', 'rows'), { recursive: true });
  fs.mkdirSync(path.join(relRoot, 'search', 'char'), { recursive: true });
  fs.mkdirSync(path.join(relRoot, 'search', 'cp'), { recursive: true });

  // ---- 保留最近 1 个旧版本（最多 2 个版本）----
  let copiedPrevVer = '';
  if (prevReleasesDir && fs.existsSync(prevReleasesDir) && fs.statSync(prevReleasesDir).isDirectory()) {
    const prevVers = fs.readdirSync(prevReleasesDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== version && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort(cmpStr)
      .reverse();
    if (prevVers.length) {
      copiedPrevVer = prevVers[0];
      const srcDir = path.join(prevReleasesDir, copiedPrevVer);
      const destDir = path.join(releasesRoot, copiedPrevVer);
      if (path.resolve(srcDir) !== path.resolve(destDir)) {
        fs.rmSync(destDir, { recursive: true, force: true });
        fs.cpSync(srcDir, destDir, { recursive: true });
      }
    }
  }
  const keepSet = new Set([version]);
  if (copiedPrevVer) {
    keepSet.add(copiedPrevVer);
  } else {
    const existingOthers = fs.readdirSync(releasesRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== version && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort(cmpStr)
      .reverse();
    if (existingOthers.length) keepSet.add(existingOthers[0]);
  }
  for (const e of fs.readdirSync(releasesRoot, { withFileTypes: true })) {
    if (e.isDirectory() && !keepSet.has(e.name)) {
      fs.rmSync(path.join(releasesRoot, e.name), { recursive: true, force: true });
    }
  }

  // ---- 旧组数据回退读取（85% 缩水保护）----
  const prevRowsCache = new Map();
  function loadPrevGroupRows(g) {
    if (prevRowsCache.has(g)) return prevRowsCache.get(g);
    let result = [];
    const direct = prevGroupsData && prevGroupsData[g];
    if (direct !== undefined && direct !== null) {
      result = normGroupRows(direct);
    }
    if (!result.length && prevManifest && prevManifest.cross_section && prevManifest.cross_section[g]
      && Array.isArray(prevManifest.cross_section[g].parts) && prevManifest.cross_section[g].parts.length && prevReleasesDir) {
      const baseCandidates = [];
      for (const e of fs.readdirSync(prevReleasesDir, { withFileTypes: true }).filter((x) => x.isDirectory())) {
        baseCandidates.push(path.join(prevReleasesDir, e.name));
      }
      baseCandidates.sort().reverse();
      baseCandidates.push(prevReleasesDir);
      for (const base of baseCandidates) {
        try {
          const all = [];
          let ok = true;
          for (const part of prevManifest.cross_section[g].parts) {
            const p = path.join(base, part);
            if (!fs.existsSync(p)) { ok = false; break; }
            const arr = JSON.parse(fs.readFileSync(p, 'utf8'));
            if (!Array.isArray(arr)) { ok = false; break; }
            all.push(...arr);
          }
          if (ok && all.length) { result = normGroupRows(all); break; }
        } catch { /* try next candidate */ }
      }
    }
    prevRowsCache.set(g, result);
    return result;
  }

  // ---- 截面分片 + 85% 缩水保护 ----
  const allGroupNames = CS_GROUP_NAMES.slice();
  for (const g of Object.keys(groupsMap || {})) {
    if (!allGroupNames.includes(g)) allGroupNames.push(g);
  }
  const csOut = {};
  const exportedGroupRows = {};
  const staleByGroup = {};
  const prevCs = (prevManifest && prevManifest.cross_section) || {};

  for (const g of allGroupNames) {
    let rows = normGroupRows(groupsMap ? groupsMap[g] : null);
    const prevEntry = prevCs[g] || {};
    const prevCount = Number(prevEntry.count || 0);
    if (prevCount >= 50 && rows.length < prevCount * 0.85) {
      const fallbackRows = loadPrevGroupRows(g);
      staleByGroup[g] = `数量缩水保护：本次抓到 ${rows.length} 条，低于上次 ${prevCount} 条的 85%，` +
        (fallbackRows.length ? `沿用上一版该组数据（${fallbackRows.length} 条）` : '拒绝发布缩水分片，该组置空等待下轮恢复');
      rows = fallbackRows; // 严禁发布缩水组覆盖旧组
    }

    const parts = [];
    const partShas = [];
    let asOf = '';
    for (const r of rows) {
      const nd = typeof r[5] === 'string' ? r[5] : '';
      if (nd && nd <= todayBj && nd > asOf) asOf = nd;
    }
    for (let i = 0; i < rows.length; i += PART_SIZE) {
      const slice = rows.slice(i, i + PART_SIZE);
      const relPath = `cs/${g}.${parts.length}.json`;
      const jsonStr = writeJsonFile(path.join(relRoot, relPath), slice);
      partShas.push(await sha256Hex(jsonStr));
      parts.push(relPath);
    }
    csOut[g] = rows.length
      ? { count: rows.length, hash: await sha256Hex(partShas.join('')), parts, part_shas: partShas, as_of: asOf }
      : { count: 0, hash: '', parts: [], part_shas: [], as_of: '' };
    exportedGroupRows[g] = rows;
  }

  // ---- 曲线桶 0..255（每桶按 provider_key 升序，空桶 hashes 为 null 且不写文件）----
  const curveHashes = {};
  let curveTotal = 0;
  const bucketObjs = Array.from({ length: CURVE_BUCKET_COUNT }, () => ({}));
  for (const pk of Object.keys(curvesMap || {}).sort(cmpStr)) {
    const packed = toPackedCurve(curvesMap[pk], maxCurvePoints);
    if (!packed) continue;
    bucketObjs[bucketOf(pk)][pk] = packed;
    curveTotal++;
  }
  for (let b = 0; b < CURVE_BUCKET_COUNT; b++) {
    const obj = bucketObjs[b];
    const keys = Object.keys(obj);
    if (!keys.length) {
      curveHashes[String(b)] = null;
      continue;
    }
    const sortedObj = {};
    for (const k of keys.sort(cmpStr)) sortedObj[k] = obj[k];
    const jsonStr = writeJsonFile(path.join(relRoot, 'curves', `${b}.json`), sortedObj);
    curveHashes[String(b)] = await sha256Hex(jsonStr);
  }

  // ---- 全局倒排搜索索引（合并全部已导出组，按 provider_key 全局字典序分配 id=0..N-1）----
  const globalByKey = new Map();
  for (const g of allGroupNames) {
    for (const r of exportedGroupRows[g] || []) {
      if (!globalByKey.has(r[0])) globalByKey.set(r[0], r);
    }
  }
  const allItems = Array.from(globalByKey.values()).sort((a, b) => cmpStr(String(a[0]), String(b[0])));
  const N = allItems.length;
  const searchRelPaths = [];

  let charObj = {};
  let cpObj = {};
  for (let bs = 0; bs < N; bs += SEARCH_BLOCK_SIZE) {
    const slice = allItems.slice(bs, bs + SEARCH_BLOCK_SIZE);
    const relPath = `search/rows/${bs}.json`;
    writeJsonFile(path.join(relRoot, relPath), slice);
    searchRelPaths.push(relPath);

    const { charMap, cpMap } = buildPostingsForBatch(slice, bs);
    charObj = mergePostingObjects(charObj, serializeMapToObject(charMap));
    cpObj = mergePostingObjects(cpObj, serializeMapToObject(cpMap));
  }

  for (let b = 0; b < CHAR_BUCKETS; b++) {
    const bucketMap = new Map();
    for (const [ch, ids] of Object.entries(charObj)) {
      if (ch.codePointAt(0) % CHAR_BUCKETS === b) bucketMap.set(ch, ids);
    }
    const relPath = `search/char/${b}.json`;
    writeJsonFile(path.join(relRoot, relPath), serializeMapToObject(bucketMap));
    searchRelPaths.push(relPath);
  }

  const cpPrefixes = Object.keys(cpObj).sort(cmpStr);
  for (const p2 of cpPrefixes) {
    const relPath = `search/cp/${p2}.json`;
    writeJsonFile(path.join(relRoot, relPath), cpObj[p2]);
    searchRelPaths.push(relPath);
  }

  // search_index.hash：所有搜索分片文件内容 sha256 按路径升序排列后拼接，再做 sha256
  searchRelPaths.sort(cmpStr);
  const searchContentShas = [];
  for (const relPath of searchRelPaths) {
    const content = fs.readFileSync(path.join(relRoot, relPath), 'utf8');
    searchContentShas.push(await sha256Hex(content));
  }
  const searchHash = await sha256Hex(searchContentShas.join(''));

  // ---- aliases.json ----
  const aliasObj = aliases && typeof aliases === 'object' ? aliases : VERIFIED_ALIASES;
  const aliasStr = writeJsonFile(path.join(relRoot, 'aliases.json'), aliasObj);
  const aliasHash = await sha256Hex(aliasStr);

  // ---- sources_health（含缩水 stale 标记）----
  const healthMap = {};
  if (Array.isArray(sourcesHealth)) {
    for (const h of sourcesHealth) {
      if (h && h.provider) healthMap[h.provider] = { ...h, provider: h.provider };
    }
  } else if (sourcesHealth && typeof sourcesHealth === 'object') {
    for (const [k, v] of Object.entries(sourcesHealth)) {
      if (v && typeof v === 'object') {
        const p = v.provider || k;
        healthMap[p] = { ...v, provider: p };
      }
    }
  }
  const checkedAtIso = new Date(nowMs).toISOString();
  for (const g of allGroupNames) {
    const prov = GROUP_TO_SOURCE[g] || g;
    if (staleByGroup[g]) {
      const prev = healthMap[prov] || { provider: prov };
      healthMap[prov] = {
        ...prev,
        provider: prov,
        status: 'stale',
        count: csOut[g].count,
        as_of: csOut[g].as_of || prev.as_of || '',
        checked_at: checkedAtIso,
        message: staleByGroup[g],
      };
    } else if (!healthMap[prov]) {
      healthMap[prov] = {
        provider: prov,
        status: csOut[g].count > 0 ? 'ok' : 'degraded',
        as_of: csOut[g].as_of || '',
        count: csOut[g].count,
        checked_at: checkedAtIso,
        message: csOut[g].count > 0 ? '分片导出正常' : '该组暂无数据',
      };
    }
  }
  const knownProvOrder = ['fund', 'ccb', 'cmb', 'icbc', 'bocwm', 'tencent'];
  const healthKeys = Object.keys(healthMap).sort((a, b) => {
    const ia = knownProvOrder.indexOf(a);
    const ib = knownProvOrder.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return cmpStr(a, b);
  });
  const healthArr = healthKeys.map((k) => healthMap[k]);

  // ---- 数据源停更 / 异常主动告警（连续 >=5 个自然日 ≈ 3 个交易日无推进，或状态 error/stale）----
  const CORE_ALERT_LABELS = {
    fund: '公募基金', ccb: '建设银行', icbc: '工商银行', cmb: '招商银行', bocwm: '中银理财',
  };
  const todayDay = isIsoDate(todayBj) ? dayNum(todayBj) : 0;
  const alerts = [];
  for (const h of healthArr) {
    if (!h || !CORE_ALERT_LABELS[h.provider]) continue;
    const asOf = String(h.as_of || '').slice(0, 10);
    const staleDays = (todayDay && isIsoDate(asOf)) ? Math.max(0, todayDay - dayNum(asOf)) : null;
    const isErr = h.status === 'error' || h.status === 'stale';
    const isStale = staleDays !== null && staleDays >= 5;
    if (isErr || isStale) {
      alerts.push({
        provider: h.provider,
        label: CORE_ALERT_LABELS[h.provider],
        severity: isErr || (staleDays !== null && staleDays >= 7) ? 'error' : 'warn',
        status: h.status || 'unknown',
        as_of: asOf,
        stale_days: staleDays,
        message: isStale
          ? `${CORE_ALERT_LABELS[h.provider]}已连续 ${staleDays} 天未推进净值（最新 ${asOf}）`
          : `${CORE_ALERT_LABELS[h.provider]}采集状态异常（${h.status}）：${String(h.message || '').slice(0, 80)}`,
      });
    }
  }

  // ---- manifest.json ----
  let csTotal = 0;
  for (const g of allGroupNames) csTotal += Number(csOut[g].count || 0);
  const manifest = {
    schema: 2,
    version,
    generated_at: generatedAt,
    generated_tz: 'Asia/Shanghai',
    shard_base: shardBase,
    cross_section: csOut,
    search_index: {
      hash: searchHash,
      count: N,
      block_size: SEARCH_BLOCK_SIZE,
      char_buckets: CHAR_BUCKETS,
      cp_prefixes: cpPrefixes,
    },
    curve_buckets: { count: CURVE_BUCKET_COUNT, hashes: curveHashes },
    aliases: { hash: aliasHash },
    sources_health: healthArr,
    alerts,
    stats: { cross_section_total: csTotal, curve_total: curveTotal },
  };

  // ---- push-digest.json（仅 nd 非空且 nd <= todayBj 且具备有效报价数值的条目 + 系统巡检告警）----
  const pushItems = {};
  for (const r of allItems) {
    const nd = typeof r[5] === 'string' ? r[5] : '';
    if (!nd || nd > todayBj) continue;
    if (r[4] === 'income') {
      if (r[7] === null || r[7] === undefined || !Number.isFinite(Number(r[7]))) continue;
      pushItems[r[0]] = [nd, `w:${r[7]}`, r[2]];
    } else {
      if (r[6] === null || r[6] === undefined || !Number.isFinite(Number(r[6])) || Number(r[6]) <= 0) continue;
      pushItems[r[0]] = [nd, `n:${r[6]}`, r[2]];
    }
  }
  const pushDigest = { version, generated_at: generatedAt, items: pushItems, alerts };

  // ---- 顶层最新副本（先清理旧的顶层分片目录，杜绝残留过期桶/块）----
  for (const sub of ['cs', 'curves', 'search']) {
    const dest = path.join(outDir, sub);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(path.join(relRoot, sub), dest, { recursive: true });
  }
  fs.copyFileSync(path.join(relRoot, 'aliases.json'), path.join(outDir, 'aliases.json'));
  writeJsonFile(path.join(outDir, 'manifest.json'), manifest);
  writeJsonFile(path.join(outDir, 'push-digest.json'), pushDigest);
  fs.writeFileSync(path.join(outDir, '_headers'), CF_PAGES_HEADERS_TEXT, 'utf8');

  // ---- 发布前硬断言与 build_summary.json ----
  const summaryPath = path.join(outDir, 'build_summary.json');
  const baseSummary = {
    version,
    shard_base: shardBase,
    generated_at: generatedAt,
    generated_tz: 'Asia/Shanghai',
    cross_section_total: csTotal,
    curve_total: curveTotal,
    search_count: N,
    max_curve_points: maxCurvePoints,
    groups: Object.fromEntries(allGroupNames.map((g) => [g, csOut[g].count])),
    releases_kept: Array.from(keepSet).sort(cmpStr),
    alerts_count: alerts.length,
    alerts,
  };
  writeJsonFile(summaryPath, { ok: false, ...baseSummary });
  const files = walkFiles(outDir, outDir);
  let maxFileBytes = 0;
  let maxFilePath = '';
  for (const f of files) {
    if (f.bytes > maxFileBytes) { maxFileBytes = f.bytes; maxFilePath = f.rel; }
  }
  const checks = {
    max_file_bytes_ok: maxFileBytes < MAX_FILE_BYTES_LIMIT,
    file_count_ok: files.length < MAX_FILES_LIMIT,
    min_total_ok: skipMinTotalGuard ? true : csTotal >= MIN_CROSS_SECTION_TOTAL,
  };
  const ok = checks.max_file_bytes_ok && checks.file_count_ok && checks.min_total_ok;
  const buildSummary = {
    ok,
    ...baseSummary,
    files_total: files.length,
    max_file_bytes: maxFileBytes,
    max_file_path: maxFilePath,
    limits: {
      max_file_bytes_exclusive: MAX_FILE_BYTES_LIMIT,
      max_files_exclusive: MAX_FILES_LIMIT,
      min_cross_section_total: skipMinTotalGuard ? null : MIN_CROSS_SECTION_TOTAL,
    },
    checks,
  };
  writeJsonFile(summaryPath, buildSummary);

  if (!ok) {
    const reasons = [];
    if (!checks.max_file_bytes_ok) reasons.push(`max file ${maxFilePath} is ${maxFileBytes} bytes (>= 20 MiB)`);
    if (!checks.file_count_ok) reasons.push(`total files ${files.length} (>= 12000)`);
    if (!checks.min_total_ok) reasons.push(`cross_section_total ${csTotal} (< 1000)`);
    throw new Error(`exportShardsToDir hard assertion failed: ${reasons.join('; ')}`);
  }

  return {
    outDir,
    version,
    shard_base: shardBase,
    shardBase,
    manifest,
    pushDigest,
    buildSummary,
    releasesKept: Array.from(keepSet).sort(cmpStr),
  };
}
