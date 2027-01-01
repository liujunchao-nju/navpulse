#!/usr/bin/env node
/**
 * 本地构建建行/工行全量覆盖分片（不使用 D1 写入配额）
 * 输入：client-tmp/bank_collect/{ccb_pages.json, icbc_catalog.json, icbc_quotes.json}
 * 输出：client-tmp/bank_collect/out/{overlay_kv_bulk.json, pending_kv_bulk.json, build_summary.json} 与本地分片文件
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeCrossSectionItem, sha256Hex, formatBjDateTime, toNum, toPct } from '../collector-worker/src/lib/codec.js';
import { buildPostingsForBatch } from '../collector-worker/src/lib/search.js';
import { ccbToIsoDate } from '../collector-worker/src/parsers/ccb.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.NAVPULSE_BANK_COLLECT || 'C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/bank_collect';
const OUT = path.join(BASE, 'out');
fs.mkdirSync(path.join(OUT, 'shards'), { recursive: true });

const PRIMARY = 'https://navpulse-sync-web.pages.dev/shards/';
const nowMs = Date.now();
const bjIso = new Date(nowMs + 8 * 3600 * 1000).toISOString();
const todayBj = bjIso.slice(0, 10);

function recencySt(nd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(nd || ''))) return 'closed';
  const a = Date.parse(nd + 'T00:00:00Z');
  const b = Date.parse(todayBj + 'T00:00:00Z');
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 'closed';
  const diff = (b - a) / 86400000;
  return diff <= 30 && diff >= -30 ? 'open' : 'closed';
}

async function fetchJson(rel) {
  const url = PRIMARY + rel + (rel.includes('?') ? '&' : '?') + 't=' + Date.now();
  const r = await fetch(url, { headers: { 'User-Agent': 'NavPulse-Builder/1.0', 'Cache-Control': 'no-cache' } });
  if (!r.ok) throw new Error(`fetch ${rel} HTTP ${r.status}`);
  return await r.json();
}

const files = new Map();
const fileSha = new Map();
async function putShard(rel, contentStr) {
  const sha = await sha256Hex(contentStr);
  files.set(rel, contentStr);
  fileSha.set(rel, sha);
  return { path: rel, sha, len: contentStr.length };
}

function sortRows(rows) {
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return rows;
}

async function buildCsGroup(group, rows) {
  rows = sortRows(rows);
  const parts = [];
  const partShas = [];
  for (let i = 0; i < rows.length; i += 2000) {
    const slice = rows.slice(i, i + 2000);
    const rel = `cs/${group}.${i / 2000}.json`;
    const str = JSON.stringify(slice);
    const w = await putShard(rel, str);
    parts.push(rel);
    partShas.push(w.sha);
  }
  const hash = await sha256Hex(partShas.join(''));
  let asOf = '';
  for (const r of rows) {
    const nd = String(r[5] || '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(nd) && nd <= todayBj && nd > asOf) asOf = nd;
  }
  return { count: rows.length, hash, parts, as_of: asOf };
}

async function main() {
  console.log(`[build] today(BJ)=${todayBj}`);
  // 1. 建行数据
  const ccbPages = JSON.parse(fs.readFileSync(path.join(BASE, 'ccb_pages.json'), 'utf8'));
  const ccbRaw = new Map();
  for (const p of Object.keys(ccbPages).map(Number).sort((a, b) => a - b)) {
    for (const r of (ccbPages[String(p)].rows || [])) {
      const code = String(r.IvsmPd_ECD || '').trim();
      if (code) ccbRaw.set(code, r);
    }
  }
  // 合并 D1 既有建行 13 列行作为基底（本次新抓到的行优先覆盖，并统一按当前日期重算在售状态）
  const ccbByKey = new Map();
  const d1CcbPath = path.join(BASE, 'd1_ccb_rows.json');
  let d1CcbCount = 0;
  if (fs.existsSync(d1CcbPath)) {
    const prev = JSON.parse(fs.readFileSync(d1CcbPath, 'utf8'));
    for (const row of Array.isArray(prev) ? prev : []) {
      if (!Array.isArray(row) || !row[0]) continue;
      const copy = row.slice();
      copy[10] = recencySt(copy[5]);
      ccbByKey.set(String(copy[0]), copy);
      d1CcbCount++;
    }
  }
  let ccbFresh = 0;
  for (const [code, r] of ccbRaw) {
    const subType = String(r.SubTp_ID || '').trim();
    const isIncome = subType === '07';
    const unitNav = toNum(r.Unit_Ast_NetVal);
    const w = isIncome ? toNum(r.Each_TenThsnd_Pft_Amt) : null;
    const y7 = isIncome ? toNum(r.CrFd_7_Day_AnulRtRet) : null;
    const nd = ccbToIsoDate(r.Valt_Dt);
    const rec = {
      key: `ccb:${code}`, code,
      name: String(r.Fnd_Nm || code).trim() || code,
      mgr: String(r.Inst_Nm || '').trim(),
      uk: isIncome ? 'income' : 'nav',
      nd, nav: isIncome ? null : (unitNav !== null && unitNav > 0 ? unitNav : null),
      w, y7, rk: '', st: recencySt(nd), src: 'ccb',
    };
    ccbByKey.set(`ccb:${code}`, encodeCrossSectionItem(rec));
    ccbFresh++;
  }
  const ccbRows = Array.from(ccbByKey.values());
  let ccbIncome = 0, ccbNoQuote = 0;
  for (const row of ccbRows) {
    if (row[4] === 'income') ccbIncome++;
    if (row[4] === 'income' ? row[7] === null || row[7] === undefined : row[6] === null || row[6] === undefined) ccbNoQuote++;
  }
  console.log(`[build] CCB merged: d1_base=${d1CcbCount} fresh_raw=${ccbFresh} total=${ccbRows.length} income=${ccbIncome} noQuote=${ccbNoQuote}`);

  // 2. 工行数据
  const icbcCat = JSON.parse(fs.readFileSync(path.join(BASE, 'icbc_catalog.json'), 'utf8'));
  let icbcQuotes = {};
  try { icbcQuotes = JSON.parse(fs.readFileSync(path.join(BASE, 'icbc_quotes.json'), 'utf8')); } catch (e) { icbcQuotes = {}; }
  const icbcRows = [];
  let icbcQuoted = 0, icbcIncome = 0, icbcNoQuote = 0, icbcEmpty = 0;
  for (const [code, c] of Object.entries(icbcCat)) {
    const q = icbcQuotes[code] || {};
    let uk = 'nav', nd = '', nav = null, w = null, y7 = null;
    if (q && q.ok && !q.empty) {
      const isIncome = String(q.tableType) === '0';
      const dRaw = String(q.workDate || '').slice(0, 10);
      nd = /^\d{4}-\d{2}-\d{2}$/.test(dRaw) ? dRaw : '';
      const val = toNum(q.value);
      if (isIncome) { uk = 'income'; w = val; y7 = toPct(q.totValue); if (val !== null) icbcQuoted++; else icbcNoQuote++; }
      else { uk = 'nav'; nav = val !== null && val > 0 ? val : null; if (nav !== null) icbcQuoted++; else icbcNoQuote++; }
    } else if (q && q.ok && q.empty) { icbcEmpty++; icbcNoQuote++; } else { icbcNoQuote++; }
    if (uk === 'income') icbcIncome++;
    const rec = {
      key: `icbc:${code}`, code,
      name: String(c.name || code).trim() || code,
      mgr: String(c.mgr || '').trim(),
      uk, nd, nav: uk === 'income' ? null : nav, w: uk === 'income' ? w : null, y7: uk === 'income' ? y7 : null,
      rk: '', st: recencySt(nd), src: 'icbc',
    };
    icbcRows.push(encodeCrossSectionItem(rec));
  }
  console.log(`[build] ICBC catalog=${Object.keys(icbcCat).length} quoted=${icbcQuoted} income=${icbcIncome} noQuote=${icbcNoQuote} empty=${icbcEmpty}`);

  // 3. 读取当前旧 manifest 与保留组数据
  const oldManifest = await fetchJson('manifest.json');
  console.log(`[build] old manifest version=${oldManifest.version}`);
  const keepGroups = ['funds', 'cmb', 'bocwm', 'etfs'];
  const keepRows = {};
  for (const g of keepGroups) {
    const entry = oldManifest.cross_section && oldManifest.cross_section[g];
    const rows = [];
    if (entry && Array.isArray(entry.parts)) {
      for (const part of entry.parts) {
        const arr = await fetchJson(part);
        if (Array.isArray(arr)) rows.push(...arr);
      }
    }
    keepRows[g] = rows;
    console.log(`[build] existing group ${g}: ${rows.length} rows from ${entry ? entry.parts.length : 0} parts`);
  }

  // 4. 生成新截面分片
  const ccbEntry = await buildCsGroup('ccb', ccbRows);
  const icbcEntry = await buildCsGroup('icbc', icbcRows);
  console.log('[build] new ccb entry:', JSON.stringify(ccbEntry));
  console.log('[build] new icbc entry:', JSON.stringify(icbcEntry));

  // 5. 全市场排序 + 搜索索引
  const allRows = [];
  for (const g of ['funds']) allRows.push(...keepRows[g]);
  allRows.push(...ccbRows);
  allRows.push(...keepRows.cmb);
  allRows.push(...icbcRows);
  allRows.push(...keepRows.bocwm);
  allRows.push(...keepRows.etfs);
  sortRows(allRows);
  console.log(`[build] all rows for search index: ${allRows.length}`);

  const charBuckets = new Map();
  const cpMap = new Map();
  let rowBlocks = 0;
  for (let start = 0; start < allRows.length; start += 1000) {
    const block = allRows.slice(start, start + 1000);
    const rel = `search/rows/${start}.json`;
    await putShard(rel, JSON.stringify(block));
    rowBlocks++;
    const { charMap, cpMap: cp } = buildPostingsForBatch(block, start);
    for (const [ch, ids] of charMap) {
      const b = ch.codePointAt(0) % 64;
      if (!charBuckets.has(b)) charBuckets.set(b, {});
      const obj = charBuckets.get(b);
      if (!obj[ch]) obj[ch] = [];
      for (const id of ids) obj[ch].push(id);
    }
    for (const [p2, ids] of cp) {
      if (!cpMap.has(p2)) cpMap.set(p2, []);
      const arr = cpMap.get(p2);
      for (const id of ids) arr.push(id);
    }
  }
  for (let b = 0; b < 64; b++) {
    await putShard(`search/char/${b}.json`, JSON.stringify(charBuckets.get(b) || {}));
  }
  const cpPrefixes = Array.from(cpMap.keys()).sort();
  for (const p2 of cpPrefixes) {
    await putShard(`search/cp/${p2}.json`, JSON.stringify(cpMap.get(p2)));
  }
  const searchKeys = Array.from(files.keys()).filter((k) => k.startsWith('search/')).sort();
  const searchHash = await sha256Hex(searchKeys.map((k) => `${k}:${fileSha.get(k)}`).join('|'));

  // 6. 新 manifest
  const bjStr = formatBjDateTime(nowMs);
  const compact = bjStr.replace(/[-: ]/g, '');
  const rand = (await sha256Hex(String(nowMs) + Math.random())).slice(0, 8);
  const version = `${compact.slice(0, 8)}-${compact.slice(8, 14)}-${rand}`;
  const csOut = {};
  const OLD_CS = oldManifest.cross_section || {};
  csOut.funds = OLD_CS.funds;
  csOut.ccb = ccbEntry;
  csOut.cmb = OLD_CS.cmb;
  csOut.icbc = icbcEntry;
  csOut.bocwm = OLD_CS.bocwm;
  csOut.etfs = OLD_CS.etfs;
  let csTotal = 0;
  for (const g of Object.keys(csOut)) csTotal += Number((csOut[g] || {}).count || 0);
  const oldHealth = Array.isArray(oldManifest.sources_health) ? oldManifest.sources_health : [];
  const healthMap = new Map(oldHealth.map((h) => [h.provider, Object.assign({}, h)]));
  const nowIso = new Date(nowMs).toISOString();
  healthMap.set('ccb', { provider: 'ccb', status: 'ok', as_of: ccbEntry.as_of, count: ccbEntry.count, checked_at: nowIso, message: '分片导出正常' });
  healthMap.set('icbc', { provider: 'icbc', status: 'ok', as_of: icbcEntry.as_of, count: icbcEntry.count, checked_at: nowIso, message: '分片导出正常' });
  const manifest = {
    schema: 2,
    version,
    generated_at: bjStr,
    generated_tz: 'Asia/Shanghai',
    cross_section: csOut,
    search_index: { hash: searchHash, count: allRows.length, block_size: 1000, char_buckets: 64, cp_prefixes: cpPrefixes },
    curve_buckets: oldManifest.curve_buckets || { count: 256, hashes: {} },
    aliases: oldManifest.aliases || { hash: '' },
    sources_health: Array.from(healthMap.values()),
    stats: {
      cross_section_total: csTotal,
      curve_total: Number((oldManifest.stats && oldManifest.stats.curve_total) || 0),
    },
  };
  const manifestStr = JSON.stringify(manifest);
  const mw = await putShard('manifest.json', manifestStr);
  console.log(`[build] new manifest version=${version} csTotal=${csTotal} searchHash=${searchHash.slice(0, 12)} manifestLen=${manifestStr.length}`);

  // 7. 写本地分片文件到 out/shards
  for (const [rel, content] of files) {
    const dest = path.join(OUT, 'shards', rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, 'utf8');
  }

  // 8. KV 覆盖层 bulk（key = shard:<path>, 带 metadata.sha）
  const overlayBulk = [];
  const expSec = Math.floor(nowMs / 1000) + 16 * 3600; // 16 小时后自动过期：覆盖次日上午 D1 配额重置 + 自动回写 + 重新导出完成
  for (const rel of Array.from(files.keys()).sort()) {
    overlayBulk.push({ key: 'shard:' + rel, value: files.get(rel), metadata: { sha: fileSha.get(rel) }, expiration: expSec });
  }
  fs.writeFileSync(path.join(OUT, 'overlay_kv_bulk.json'), JSON.stringify(overlayBulk), 'utf8');

  // 9. 待回写 D1 分块（解冻后由 collector cron 自动导入）
  const pendingEntries = [];
  const chunkIds = ['delete:icbc', 'delete:ccb'];
  function addChunks(group, rows) {
    for (let i = 0; i < rows.length; i += 500) {
      const id = `${group}_${String(i / 500).padStart(2, '0')}`;
      chunkIds.push(id);
      pendingEntries.push({
        key: 'pending_import:banks:chunk:' + id,
        value: JSON.stringify(rows.slice(i, i + 500).map((r) => ({ g: group, r }))),
      });
    }
  }
  addChunks('icbc', icbcRows);
  addChunks('ccb', ccbRows);
  const pendingIndex = { chunks: chunkIds, created_at: nowIso, note: 'full rebuild ccb + retail icbc' };
  const pendingBulk = [{ key: 'pending_import:banks:index', value: JSON.stringify(pendingIndex) }, ...pendingEntries];
  fs.writeFileSync(path.join(OUT, 'pending_kv_bulk.json'), JSON.stringify(pendingBulk), 'utf8');

  const summary = {
    built_at: new Date(nowMs).toISOString(),
    version,
    today_bj: todayBj,
    ccb: {
      total: ccbRows.length,
      open: ccbRows.filter((r) => r[10] === 'open').length,
      open_missing_quote: ccbRows.filter((r) => r[10] === 'open' && (r[4] === 'income' ? (r[7] === null || r[7] === undefined) : (r[6] === null || r[6] === undefined))).length,
      income: ccbIncome,
      no_quote: ccbNoQuote,
      as_of: ccbEntry.as_of,
      parts: ccbEntry.parts.length,
    },
    icbc: {
      total: icbcRows.length,
      open: icbcRows.filter((r) => r[10] === 'open').length,
      open_missing_quote: icbcRows.filter((r) => r[10] === 'open' && (r[4] === 'income' ? (r[7] === null || r[7] === undefined) : (r[6] === null || r[6] === undefined))).length,
      income: icbcIncome,
      quoted: icbcQuoted,
      no_quote: icbcNoQuote,
      as_of: icbcEntry.as_of,
      parts: icbcEntry.parts.length,
    },
    search: { count: allRows.length, row_blocks: rowBlocks, cp_prefixes: cpPrefixes.length },
    overlay_keys: overlayBulk.length,
    pending_keys: pendingBulk.length,
    overlay_bytes: overlayBulk.reduce((s, x) => s + x.value.length, 0),
  };
  fs.writeFileSync(path.join(OUT, 'build_summary.json'), JSON.stringify(summary, null, 2), 'utf8');
  console.log('[build] SUMMARY:', JSON.stringify(summary, null, 2));
}

main().catch((e) => { console.error('[build] FAILED:', e); process.exit(1); });
