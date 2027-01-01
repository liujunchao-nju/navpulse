#!/usr/bin/env node
/**
 * 前端部署时把已生成的公开分片镜像为 GitHub Pages 同源兜底（只下载我们自己的公开分片，绝不抓取上游银行接口）
 * 用法：node scripts/fetch_fallback_data.mjs [dist_site 目录]
 */
import fs from 'node:fs';
import path from 'node:path';

const dist = path.resolve(process.argv[2] || 'dist_site');
const primaryBase = process.env.NAVPULSE_FALLBACK_SOURCE || 'https://navpulse-sync-web.pages.dev/shards/';
const liveSite = process.env.NAVPULSE_LIVE_SITE || 'https://liujunchao-nju.github.io/navpulse/';
const outDir = path.join(dist, 'data', 'shards');
fs.mkdirSync(outDir, { recursive: true });

async function getBuf(url, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'NavPulse-Fallback-Mirror/2.0' } });
    if (!r.ok) return null;
    return Buffer.from(await r.arrayBuffer());
  } catch (e) {
    return null;
  } finally { clearTimeout(timer); }
}

const manifestBuf = await getBuf(primaryBase + 'manifest.json?t=' + Date.now(), 12000);
if (manifestBuf) {
  try {
    const manifest = JSON.parse(manifestBuf.toString('utf8'));
    if (manifest && manifest.schema === 2) {
      fs.writeFileSync(path.join(outDir, 'manifest.json'), manifestBuf);
      const paths = new Set(['aliases.json']);
      for (const g of Object.values(manifest.cross_section || {})) {
        for (const p of (g.parts || [])) paths.add(p);
      }
      // 曲线桶只镜像有内容的桶（非空哈希对应的桶文件）
      for (const [b, h] of Object.entries((manifest.curve_buckets && manifest.curve_buckets.hashes) || {})) {
        if (h) paths.add(`curves/${b}.json`);
      }
      // 倒排搜索分片：镜像 char 0..63、row 块（文件名为块起始下标 0,1000,2000…）与 manifest 列出的 cp 前缀分片
      const searchMeta = manifest.search_index || {};
      const blockSize = Number(searchMeta.block_size || 1000) || 1000;
      const rowBlocks = Math.min(120, Math.ceil(Number(searchMeta.count || 0) / blockSize));
      if (searchMeta.hash && rowBlocks > 0) {
        for (let b = 0; b < 64; b++) paths.add(`search/char/${b}.json`);
        for (let i = 0; i < rowBlocks; i++) paths.add(`search/rows/${i * blockSize}.json`);
        if (Array.isArray(searchMeta.cp_prefixes)) {
          for (const p2 of searchMeta.cp_prefixes) {
            if (/^[a-z0-9]{2}$/i.test(String(p2))) paths.add(`search/cp/${String(p2).toLowerCase()}.json`);
          }
        }
      }
      const list = Array.from(paths);
      let ok = 0;
      for (let i = 0; i < list.length; i += 10) {
        const batch = list.slice(i, i + 10);
        await Promise.all(batch.map(async (rel) => {
          const buf = await getBuf(primaryBase + rel + (manifest.version ? '?v=' + encodeURIComponent(manifest.version) : ''), 15000);
          if (!buf) return;
          const dest = path.join(outDir, rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          // 从服务端收到的是 HTTP 自动解压后的 JSON 或原始 gzip：manifest 服务端带 Content-Encoding:gzip，fetch arrayBuffer 在 undici 已自动解压
          fs.writeFileSync(dest, buf);
          ok++;
        }));
      }
      console.log(`[fallback] mirrored ${ok}/${list.length} shard files from ${primaryBase} into ${outDir}`);
    } else {
      console.log('[fallback] primary manifest not schema 2, skipped shard mirror');
    }
  } catch (e) {
    console.warn('[fallback] manifest parse failed:', e.message);
  }
} else {
  console.warn('[fallback] primary manifest unreachable, keeping existing fallback shards if any');
}

// 拉取现有线上 legacy snapshot.json 作为兼容兜底（老用户自选中未入桶标的仍有曲线）
const snapBuf = await getBuf(liveSite + 'data/snapshot.json?t=' + Date.now(), 15000);
if (snapBuf) {
  try {
    const s = JSON.parse(snapBuf.toString('utf8'));
    if (s && Array.isArray(s.instruments)) {
      fs.mkdirSync(path.join(dist, 'data'), { recursive: true });
      fs.writeFileSync(path.join(dist, 'data', 'snapshot.json'), snapBuf);
      console.log('[fallback] mirrored legacy snapshot.json instruments=', s.instruments.length);
    }
  } catch (e) {}
}
