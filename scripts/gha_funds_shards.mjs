// GitHub Actions 基金截面采集与组级分片构建（完全无服务器托管，不占 Cloudflare D1 写配额）。
// 每次运行：从 CF 主源读全量基金代码与口径 -> 批量抓天天基金 FundValuationLast -> 货基榜补 7 日年化
// -> 产出组级分片（截面 + 倒排搜索索引 + 组级 manifest）供 GitHub Pages 同源托管。
// 用法: node scripts/gha_funds_shards.mjs <输出目录> [主源地址]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeCrossSectionItem, fnv1aHex, bjParts } from '../collector-worker/src/lib/codec.js';
import { parseFundValuationLast, parseRankHandlerHb, FUND_FIELDS, FUND_VAL_LAST_URL } from '../collector-worker/src/parsers/fund.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.resolve(ROOT, process.argv[2] || 'dist_site/data/shards/funds');
const PRIMARY = (process.argv[3] || 'https://navpulse-sync-web.pages.dev/shards/').replace(/\/+$/, '') + '/';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';
const todayBj = bjParts(Date.now()).dateStr;

function log(msg) { console.log(`[funds-shards ${new Date().toISOString()}] ${msg}`); }

async function fetchJson(url, tries = 3) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://fund.eastmoney.com/' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const text = await r.text();
      return JSON.parse(text);
    } catch (e) {
      lastErr = e;
      await new Promise((res) => setTimeout(res, 800 * (i + 1)));
    }
  }
  throw lastErr;
}

async function fetchText(url, tries = 2, headers = {}) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.text();
    } catch (e) {
      if (i === tries - 1) throw e;
      await new Promise((res) => setTimeout(res, 800));
    }
  }
}

async function loadExistingFundRows(primary) {
  // 读 CF 主源 manifest 的 funds 组分片，获得全量代码与已知口径（uk/名称/管理人）
  const m = await fetchJson(primary + 'manifest.json?t=' + Date.now());
  const grp = m && m.cross_section && m.cross_section.funds;
  if (!grp || !Array.isArray(grp.parts) || !grp.parts.length) throw new Error('primary manifest has no funds group');
  const rows = [];
  for (const rel of grp.parts) {
    const arr = await fetchJson(primary + rel.replace(/^\/+/, ''));
    if (Array.isArray(arr)) rows.push(...arr);
  }
  log(`loaded ${rows.length} existing fund rows from primary`);
  return rows;
}

async function fetchQuotesBatch(codes, ukMap) {
  const url = `${FUND_VAL_LAST_URL}?FCODES=${codes.join(',')}&FIELDS=${FUND_FIELDS}`;
  const payload = await fetchJson(url);
  const items = parseFundValuationLast(payload, (c) => ukMap[c]);
  const out = [];
  for (const it of items) {
    if (!it.nd || String(it.nd) > todayBj) continue; // 过滤节假日预披露未来点
    out.push(encodeCrossSectionItem({
      key: `fund:${it.code || it.key?.slice(5)}`,
      code: it.code || (it.key || '').slice(5),
      name: it.name,
      mgr: '',
      uk: it.uk || ukMap[it.code] || 'nav',
      nd: it.nd,
      nav: it.uk === 'income' || ukMap[it.code] === 'income' ? null : it.nav,
      w: it.w,
      y7: it.y7,
      rk: '',
      st: 'open',
      src: 'fund',
      ex: null,
    }));
  }
  return out;
}

function buildGroupManifest(rows) {
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const parts = [];
  const seen = new Set();
  const dedup = [];
  for (const r of rows) {
    if (!r || !r[0] || seen.has(r[0])) continue;
    seen.add(r[0]);
    dedup.push(r);
  }
  for (let i = 0; i < dedup.length; i += 2000) {
    parts.push(`cs/funds.${parts.length}.json`);
  }
  return { rows: dedup, parts };
}

function buildSearchIndex(rows) {
  // 与 SHARDS.md 契约一致：rows 1000/块、char 0..63（codePointAt%64）、cp 两位前缀
  const rowBlocks = {};
  for (let bs = 0; bs < rows.length; bs += 1000) {
    rowBlocks[`search/rows/${bs}.json`] = rows.slice(bs, bs + 1000).map((r) => r.slice());
  }
  const charBuckets = {};
  const cpBuckets = {};
  for (let id = 0; id < rows.length; id++) {
    const r = rows[id];
    const name = String(r[2] || '');
    const code = String(r[1] || '').toLowerCase();
    for (const ch of new Set(Array.from(name).filter((c) => !/[\dA-Za-z\s()（）\-.,:;]/.test(c)))) {
      const b = ch.codePointAt(0) % 64;
      (charBuckets[b] = charBuckets[b] || {})[ch] = charBuckets[b][ch] || [];
      if (!charBuckets[b][ch].includes(id)) charBuckets[b][ch].push(id);
    }
    if (code.length >= 2) {
      const p2 = code.slice(0, 2);
      (cpBuckets[p2] = cpBuckets[p2] || []).push(id);
    }
  }
  return { rowBlocks, charBuckets, cpBuckets, count: rows.length };
}

async function fetchMoneyRankY7() {
  // 货基 7 日年化榜（每页 100 行，翻页到 total）；与 CF 侧 rank_hb_page 同源同口径
  const y7Map = new Map();
  const wMap = new Map();
  let page = 1;
  let total = Infinity;
  while (page <= Math.ceil(total / 100) && page <= 40) {
    const url = `https://fund.eastmoney.com/data/rankhandler.aspx?op=ph&dt=hb&ft=hb&rs=&gs=0&sc=7r&st=desc&sd=&ed=&qdii=&tabSubtype=,,,,,&pi=${page}&pn=100&dx=0&v=0.2`;
    const text = await fetchText(url, 2, { Referer: 'https://fund.eastmoney.com/data/fundranking.html' });
    const parsed = parseRankHandlerHb(text);
    total = Number(parsed.total) || 0;
    for (const it of parsed.items) {
      if (it.code && it.y7 !== null && it.y7 !== undefined) y7Map.set(String(it.code), Number(it.y7));
      if (it.code && it.w !== null && it.w !== undefined) wMap.set(String(it.code), Number(it.w));
    }
    if (!parsed.items || !parsed.items.length) break;
    page++;
    await new Promise((res) => setTimeout(res, 300));
  }
  log(`money rank pages fetched: ${page - 1}, y7 entries: ${y7Map.size}, total=${total}`);
  return { y7Map, wMap };
}

async function main() {
  log(`output dir: ${OUT_DIR}`);
  const existing = await loadExistingFundRows(PRIMARY);
  const ukMap = {};
  const baseByName = new Map();
  for (const r of existing) {
    const code = String(r[1] || '');
    ukMap[code] = r[4] === 'income' ? 'income' : 'nav';
    baseByName.set(`fund:${code}`, r);
  }
  const codes = Array.from(new Set(existing.map((r) => String(r[1])).filter((c) => /^\d{6}$/.test(c))));
  if (!codes.length) throw new Error('no fund codes loaded');

  // 1. 全量批量估值（200 码/批，并发 6）
  log(`fetching FundValuationLast for ${codes.length} codes in batches of 200`);
  const newRows = [];
  for (let i = 0; i < codes.length; i += 1200) {
    const slice = codes.slice(i, i + 1200);
    const batches = [];
    for (let j = 0; j < slice.length; j += 200) batches.push(slice.slice(j, j + 200));
    const results = await Promise.all(batches.map((b) => fetchQuotesBatch(b, ukMap).catch((e) => { log(`batch ${b[0]} failed: ${e.message}`); return []; })));
    newRows.push(...results.flat());
    log(`progress ${Math.min(i + 1200, codes.length)}/${codes.length}, fresh rows so far ${newRows.length}`);
  }
  log(`fresh quoted rows: ${newRows.length}`);

  // 1.5 货基榜补 7 日年化与万份收益
  const { y7Map, wMap } = await fetchMoneyRankY7();
  for (const r of newRows) {
    const code = String(r[1] || '');
    if (r[4] === 'income') {
      if (y7Map.has(code)) r[8] = y7Map.get(code);
      if (wMap.has(code) && (r[7] === null || r[7] === undefined)) r[7] = wMap.get(code);
    }
  }

  // 2. 合并：新估值覆盖旧行的报价字段，未抓到的行（上游临时缺）保留原截面数据
  const freshByKey = new Map(newRows.map((r) => [r[0], r]));
  const merged = [];
  for (const base of existing) {
    const fresh = freshByKey.get(base[0]);
    if (!fresh) { merged.push(base); continue; }
    const out = base.slice();
    for (let idx of [2, 4, 5, 6, 7, 8]) {
      if (fresh[idx] !== null && fresh[idx] !== undefined && fresh[idx] !== '') out[idx] = fresh[idx];
    }
    // 归属日推进才更新；静态字段（管理人/风险）保留旧值
    if (fresh[5] && String(fresh[5]) >= String(out[5] || '')) {
      out[5] = fresh[5];
      out[6] = fresh[6] !== null && fresh[6] !== undefined ? fresh[6] : out[6];
      out[7] = fresh[7] !== null && fresh[7] !== undefined ? fresh[7] : out[7];
      out[8] = fresh[8] !== null && fresh[8] !== undefined ? fresh[8] : out[8];
    }
    merged.push(out);
  }
  const changed = merged.filter((r) => {
    const base = baseByName.get(r[0]);
    return !base || fnv1aHex(JSON.stringify(base)) !== fnv1aHex(JSON.stringify(r));
  });
  log(`changed rows vs primary: ${changed.length}`);

  // 3. 构建组级分片与搜索索引
  const { rows, parts } = buildGroupManifest(merged);
  const search = buildSearchIndex(rows);
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT_DIR, 'cs'), { recursive: true });
  fs.mkdirSync(path.join(OUT_DIR, 'search', 'rows'), { recursive: true });
  fs.mkdirSync(path.join(OUT_DIR, 'search', 'char'), { recursive: true });
  fs.mkdirSync(path.join(OUT_DIR, 'search', 'cp'), { recursive: true });
  let blockIdx = 0;
  for (let i = 0; i < rows.length; i += 2000) {
    fs.writeFileSync(path.join(OUT_DIR, 'cs', `funds.${blockIdx}.json`), JSON.stringify(rows.slice(i, i + 2000)));
    blockIdx++;
  }
  for (const [rel, val] of Object.entries(search.rowBlocks)) {
    fs.writeFileSync(path.join(OUT_DIR, rel), JSON.stringify(val));
  }
  for (const [b, obj] of Object.entries(search.charBuckets)) {
    fs.writeFileSync(path.join(OUT_DIR, 'search', 'char', `${b}.json`), JSON.stringify(obj));
  }
  for (const [p2, arr] of Object.entries(search.cpBuckets)) {
    fs.writeFileSync(path.join(OUT_DIR, 'search', 'cp', `${p2}.json`), JSON.stringify(arr));
  }
  const searchHash = fnv1aHex(JSON.stringify(Object.keys(search.rowBlocks).sort().join('|') + search.count));
  const groupManifest = {
    schema: 2,
    kind: 'group',
    group: 'funds',
    version: `gha-${bjParts(Date.now()).dateStr.replace(/-/g, '')}-${Date.now().toString(36)}`,
    generated_at: new Date().toISOString(),
    as_of: todayBj,
    count: rows.length,
    changed: changed.length,
    parts: parts.map((p) => p),
    search_index: { hash: searchHash, count: search.count, block_size: 1000, char_buckets: 64 },
  };
  fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(groupManifest));
  log(`done: group=${rows.length} parts=${parts.length} search=${search.count} -> ${OUT_DIR}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
