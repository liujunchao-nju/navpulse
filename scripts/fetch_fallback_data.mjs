#!/usr/bin/env node
/**
 * 前端部署时把 navpulse-market.pages.dev 已发布的公开分片镜像为 GitHub Pages 同源兜底（只下载我们自己的公开分片，不抓上游银行接口）。
 * - 默认主源 https://navpulse-market.pages.dev/，支持 NAVPULSE_SHARDS_PRIMARY 覆盖（兼容旧 NAVPULSE_FALLBACK_SOURCE）。
 * - 支持 manifest.shard_base 拼真实分片 URL（如 releases/<version>/cs/...）。
 * - 落盘到 dist/data/shards/ 时写出干净顶层分片与去掉 shard_base 的 manifest.json，前端同源 ./data/shards/ 100% 对齐。
 * - 严格防残缺：manifest 或任何必需分片（全部 cs 分片、aliases、非空曲线桶、search 行块等）拉取失败即非零退出，绝不写残缺 manifest。
 * 用法：node scripts/fetch_fallback_data.mjs [dist_site 目录]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

async function getBuf(url, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'NavPulse-Fallback-Mirror/2.0' } });
    const buf = r.ok ? Buffer.from(await r.arrayBuffer()) : null;
    return { ok: r.ok, status: r.status, buf };
  } catch (e) {
    return { ok: false, status: 0, error: e && e.message ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

async function mapPool(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : [];
  let next = 0;
  async function runner() {
    while (true) {
      const i = next++;
      if (i >= list.length) return;
      await worker(list[i], i);
    }
  }
  const n = Math.max(1, Math.min(concurrency, list.length || 1));
  await Promise.all(Array.from({ length: n }, () => runner()));
}

function ensureTrailingSlash(s) {
  return String(s || '').replace(/\/+$/, '') + '/';
}

function parseJsonChecked(buf, expectKind, rel) {
  let j;
  try { j = JSON.parse(buf.toString('utf8')); } catch (e) {
    throw new Error(`shard ${rel} is not valid JSON: ${e.message}`);
  }
  if (expectKind === 'array' && !Array.isArray(j)) throw new Error(`shard ${rel} expected JSON array`);
  if (expectKind === 'object' && (!j || typeof j !== 'object' || Array.isArray(j))) {
    throw new Error(`shard ${rel} expected JSON object`);
  }
  return j;
}

function writeRelFile(rootDir, rel, buf) {
  const cleanRel = String(rel).replace(/^\/+/, '');
  const dest = path.join(rootDir, cleanRel);
  // 防目录穿越
  const relCheck = path.relative(rootDir, dest);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) throw new Error(`unsafe shard relative path: ${rel}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
}

export async function fetchFallbackData({
  distDir = process.argv[2] || 'dist_site',
  primaryBaseRaw = process.env.NAVPULSE_SHARDS_PRIMARY || process.env.NAVPULSE_FALLBACK_SOURCE || 'https://navpulse-market.pages.dev/',
  liveSiteRaw = process.env.NAVPULSE_LIVE_SITE || 'https://liujunchao-nju.github.io/navpulse/',
} = {}) {
  const dist = path.resolve(distDir);
  const primaryBase = ensureTrailingSlash(primaryBaseRaw);
  const outDir = path.join(dist, 'data', 'shards');
  const dataDir = path.join(dist, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const manifestRes = await getBuf(primaryBase + 'manifest.json?t=' + Date.now(), 15000);
  if (!manifestRes.ok || !manifestRes.buf) {
    throw new Error(`[fallback] primary manifest unreachable (${manifestRes.status || manifestRes.error}) from ${primaryBase}; refusing to write partial mirror`);
  }
  let manifest;
  try { manifest = JSON.parse(manifestRes.buf.toString('utf8')); } catch (e) {
    throw new Error(`[fallback] primary manifest JSON parse failed: ${e.message}`);
  }
  if (!manifest || manifest.schema !== 2) {
    throw new Error(`[fallback] primary manifest is not schema 2 (got schema=${manifest && manifest.schema})`);
  }

  // shard_base 解析：支持相对（releases/<ver>/）与绝对 URL，分片请求全部基于 shard_base 发起
  const rawShardBase = typeof manifest.shard_base === 'string' && manifest.shard_base.trim() ? manifest.shard_base.trim() : '';
  const shardBaseUrl = new URL(rawShardBase ? ensureTrailingSlash(rawShardBase) : '', primaryBase);
  const shardUrl = (rel) => {
    const u = new URL(String(rel).replace(/^\/+/, ''), shardBaseUrl);
    if (manifest.version) u.searchParams.set('v', String(manifest.version));
    return u.toString();
  };

  const stagingDir = path.join(dataDir, `.shards-staging-${process.pid}-${Math.floor(Math.random() * 1e8)}`);
  fs.mkdirSync(stagingDir, { recursive: true });

  const stats = { ok: 0, emptyDefaults: 0 };
  try {
    // 1. 必需集合：aliases + 全部 cs 分片 + 非空曲线桶 + search 行块（任何一项失败 -> 抛错非零退出）
    const required = new Map();
    required.set('aliases.json', 'object');
    for (const g of Object.values(manifest.cross_section || {})) {
      for (const p of (g && Array.isArray(g.parts) ? g.parts : [])) {
        if (p) required.set(String(p).replace(/^\/+/, ''), 'array');
      }
    }
    for (const [b, h] of Object.entries((manifest.curve_buckets && manifest.curve_buckets.hashes) || {})) {
      if (h) required.set(`curves/${b}.json`, 'object');
    }
    const searchMeta = manifest.search_index || {};
    const blockSize = Number(searchMeta.block_size || 1000) || 1000;
    const rowBlocks = Math.min(2000, Math.ceil(Number(searchMeta.count || 0) / blockSize));
    const wantSearch = Boolean(searchMeta.hash) || Number(searchMeta.count || 0) > 0;
    if (wantSearch) {
      for (let i = 0; i < rowBlocks; i++) required.set(`search/rows/${i * blockSize}.json`, 'array');
    }

    const reqList = Array.from(required.entries());
    const errors = [];
    await mapPool(reqList, 12, async ([rel, kind]) => {
      const res = await getBuf(shardUrl(rel), 25000);
      if (!res.ok || !res.buf) {
        errors.push(`${rel} (HTTP ${res.status || res.error})`);
        return;
      }
      try {
        parseJsonChecked(res.buf, kind, rel);
      } catch (e) {
        errors.push(e.message);
        return;
      }
      writeRelFile(stagingDir, rel, res.buf);
      stats.ok++;
    });

    if (errors.length) {
      throw new Error(`[fallback] ${errors.length}/${reqList.length} required shards failed; refusing to write incomplete mirror: ${errors.slice(0, 10).join('; ')}`);
    }

    // 2. 搜索 char 0..63 与 cp 分片（按契约 404 视为空桶/空前缀；非 404 拉取失败同样报错防残缺）
    if (wantSearch) {
      const charTasks = [];
      for (let b = 0; b < 64; b++) charTasks.push(b);
      await mapPool(charTasks, 12, async (b) => {
        const rel = `search/char/${b}.json`;
        const res = await getBuf(shardUrl(rel), 20000);
        if (res.status === 404) {
          writeRelFile(stagingDir, rel, Buffer.from('{}'));
          stats.emptyDefaults++;
          return;
        }
        if (!res.ok || !res.buf) { errors.push(`${rel} (HTTP ${res.status || res.error})`); return; }
        try { parseJsonChecked(res.buf, 'object', rel); } catch (e) { errors.push(e.message); return; }
        writeRelFile(stagingDir, rel, res.buf);
        stats.ok++;
      });

      const cpSet = new Set();
      if (Array.isArray(searchMeta.cp_prefixes)) {
        for (const p2 of searchMeta.cp_prefixes) {
          const s = String(p2).toLowerCase();
          if (/^[a-z0-9]{2}$/.test(s)) cpSet.add(s);
        }
      } else {
        // 旧 manifest 无 cp_prefixes 时，从已下载行块推导存在的前缀
        for (let i = 0; i < rowBlocks; i++) {
          const f = path.join(stagingDir, `search/rows/${i * blockSize}.json`);
          if (!fs.existsSync(f)) continue;
          const rows = JSON.parse(fs.readFileSync(f, 'utf8'));
          for (const r of rows || []) {
            const p2 = String(r && r[1] || '').toLowerCase().slice(0, 2);
            if (/^[a-z0-9]{2}$/.test(p2)) cpSet.add(p2);
          }
        }
      }
      await mapPool(Array.from(cpSet).sort(), 12, async (p2) => {
        const rel = `search/cp/${p2}.json`;
        const res = await getBuf(shardUrl(rel), 20000);
        if (res.status === 404) {
          writeRelFile(stagingDir, rel, Buffer.from('[]'));
          stats.emptyDefaults++;
          return;
        }
        if (!res.ok || !res.buf) { errors.push(`${rel} (HTTP ${res.status || res.error})`); return; }
        try { parseJsonChecked(res.buf, 'array', rel); } catch (e) { errors.push(e.message); return; }
        writeRelFile(stagingDir, rel, res.buf);
        stats.ok++;
      });

      if (errors.length) {
        throw new Error(`[fallback] search shards fetch failed (${errors.length}); refusing to write incomplete mirror: ${errors.slice(0, 10).join('; ')}`);
      }
    }

    // 3. 写去掉 shard_base 的干净顶层 manifest.json（最后落盘，前端无论按 shard_base 还是顶层路径读都一致）
    const cleanManifest = JSON.parse(JSON.stringify(manifest));
    delete cleanManifest.shard_base;
    fs.writeFileSync(path.join(stagingDir, 'manifest.json'), JSON.stringify(cleanManifest), 'utf8');

    // 3.5 顺带镜像公开 push-digest.json 供 notifier-worker 静态兜底读取（尽力而为，不阻断分片镜像）
    const digestRes = await getBuf(primaryBase + 'push-digest.json?t=' + Date.now(), 12000);
    if (digestRes.ok && digestRes.buf) {
      try {
        parseJsonChecked(digestRes.buf, 'object', 'push-digest.json');
        writeRelFile(stagingDir, 'push-digest.json', digestRes.buf);
        stats.ok++;
      } catch { /* ignore invalid digest */ }
    }

    // 4. 全部就绪后原子替换 outDir（失败时恢复原目录，绝不留下残缺镜像）
    const backupDir = path.join(dataDir, `.shards-backup-${process.pid}`);
    let movedOld = false;
    try {
      if (fs.existsSync(backupDir)) fs.rmSync(backupDir, { recursive: true, force: true });
      if (fs.existsSync(outDir)) {
        fs.renameSync(outDir, backupDir);
        movedOld = true;
      }
      fs.renameSync(stagingDir, outDir);
      if (movedOld && fs.existsSync(backupDir)) fs.rmSync(backupDir, { recursive: true, force: true });
    } catch (e) {
      if (movedOld && !fs.existsSync(outDir) && fs.existsSync(backupDir)) {
        try { fs.renameSync(backupDir, outDir); } catch { /* best effort restore */ }
      }
      throw e;
    }
  } finally {
    if (fs.existsSync(stagingDir)) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore cleanup */ }
    }
  }

  console.log(`[fallback] mirrored ${stats.ok} shard files (${stats.emptyDefaults} empty defaults) from ${primaryBase} (shard_base=${rawShardBase || '(none)'}) into ${outDir}`);

  // 5. 兼容老版本 legacy snapshot.json 兜底（尽力而为，失败不影响分片镜像结果）
  const liveSite = ensureTrailingSlash(liveSiteRaw);
  const snapRes = await getBuf(liveSite + 'data/snapshot.json?t=' + Date.now(), 12000).catch(() => ({ ok: false }));
  if (snapRes.ok && snapRes.buf) {
    try {
      const s = JSON.parse(snapRes.buf.toString('utf8'));
      if (s && Array.isArray(s.instruments)) {
        fs.mkdirSync(path.join(dist, 'data'), { recursive: true });
        fs.writeFileSync(path.join(dist, 'data', 'snapshot.json'), snapRes.buf);
        console.log(`[fallback] mirrored legacy snapshot.json instruments=${s.instruments.length}`);
      }
    } catch { /* ignore */ }
  }
  return { ok: true, outDir, version: manifest.version, files: stats.ok, emptyDefaults: stats.emptyDefaults };
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  fetchFallbackData().catch((e) => {
    console.error(e && e.message ? e.message : e);
    process.exit(1);
  });
}
