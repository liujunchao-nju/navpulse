// KV 暂存数据 → D1 自动分批回写器
// 用于 D1 免费档当日写行数达上限（code 7500，UTC 零点重置）期间：应急数据先写 KV 覆盖层发布，
// 解冻后由每分钟 Cron 自动把 KV 中分块的完整 13 列截面行回写到 D1 col_cross_section（每轮最多 2 块，避免 CPU 峰值）。
import { fnv1aHex } from './codec.js';

const INDEX_KEY = 'pending_import:banks:index';
const CHUNK_PREFIX = 'pending_import:banks:chunk:';

export async function processPendingKvImport(env, maxChunks = 2) {
  const kv = env.SHARDS_KV;
  const db = env.SYNC_DB;
  if (!kv || !db) return { skipped: 'no_binding' };
  let idxRaw = null;
  try { idxRaw = await kv.get(INDEX_KEY); } catch (e) { return { skipped: 'kv_read_failed' }; }
  if (!idxRaw) return { skipped: 'empty' };
  let idx;
  try { idx = JSON.parse(idxRaw); } catch (e) { return { skipped: 'bad_index' }; }
  if (!Array.isArray(idx.chunks) || !idx.chunks.length) return { skipped: 'done' };
  const processed = [];
  for (let c = 0; c < maxChunks && idx.chunks.length > 0; c++) {
    const chunkId = String(idx.chunks[0]);
    try {
      if (chunkId.startsWith('delete:')) {
        const group = chunkId.slice('delete:'.length);
        await db.prepare('DELETE FROM col_cross_section WHERE group_name = ?').bind(group).run();
      } else {
        const raw = await kv.get(CHUNK_PREFIX + chunkId);
        if (!raw) { idx.chunks.shift(); continue; }
        const rows = JSON.parse(raw);
        const nowIso = new Date().toISOString();
        const stmts = [];
        for (const item of rows) {
          const row = item && item.r;
          const group = item && item.g;
          if (!Array.isArray(row) || !row[0] || !group) continue;
          const key = String(row[0]);
          const code = String(row[1] || '');
          const name = String(row[2] || code);
          const itemJson = JSON.stringify(row);
          stmts.push(db.prepare(
            'INSERT INTO col_cross_section (provider_key, group_name, code, code_lower, name, item_json, hash, updated_at) VALUES (?,?,?,?,?,?,?,?) ' +
            'ON CONFLICT(provider_key) DO UPDATE SET group_name=excluded.group_name, code=excluded.code, code_lower=excluded.code_lower, name=excluded.name, item_json=excluded.item_json, hash=excluded.hash, updated_at=excluded.updated_at',
          ).bind(key, group, code, code.toLowerCase(), name, itemJson, fnv1aHex(itemJson), nowIso));
        }
        for (let i = 0; i < stmts.length; i += 50) {
          await db.batch(stmts.slice(i, i + 50));
        }
      }
      idx.chunks.shift();
      idx.updated_at = new Date().toISOString();
      await kv.put(INDEX_KEY, JSON.stringify(idx));
      processed.push(chunkId);
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      if (/write limit|7500|daily row write/i.test(msg)) {
        return { deferred: msg.slice(0, 160), processed, remaining: idx.chunks.length };
      }
      // 其他错误跳过该块避免卡死，并记录
      idx.chunks.shift();
      idx.last_error = msg.slice(0, 200);
      try { await kv.put(INDEX_KEY, JSON.stringify(idx)); } catch (e2) {}
      processed.push(chunkId + ':error');
    }
  }
  if (!idx.chunks.length) {
    idx.done_at = new Date().toISOString();
    // 回写完成后强制重导 D1 原生分片，使 KV 覆盖层 16h 过期后无缝衔接、不回退到旧数据
    try {
      await db.prepare(
        'INSERT OR IGNORE INTO col_jobs (id, domain, kind, payload, priority, next_run_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).bind('export:force_after_kv_import', 'internal', 'export_start', '{"force":true}', 40, new Date().toISOString()).run();
    } catch (e) {}
    try { await kv.put(INDEX_KEY, JSON.stringify(idx)); } catch (e) {}
  }
  return { processed, remaining: idx.chunks.length };
}
