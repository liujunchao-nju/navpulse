import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1Shim } from './helpers/d1Shim.mjs';
import { upsertCrossSection } from '../src/lib/store.js';
import { processPendingKvImport } from '../src/lib/kvImport.js';

function makeFakeKv() {
  const m = new Map();
  return {
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async put(k, v) { m.set(k, String(v)); },
    _map: m,
  };
}

test('processPendingKvImport: 清理指定组后分批回写 13 列行并推进 index', async () => {
  const db = createD1Shim();
  const kv = makeFakeKv();
  await upsertCrossSection(db, [
    { key: 'icbc:OLD1', code: 'OLD1', name: '旧法人产品', uk: 'nav', nd: '2026-12-01', nav: 1.0, st: 'closed' },
    { key: 'ccb:KEEP1', code: 'KEEP1', name: '建行保留', uk: 'nav', nd: '2026-12-30', nav: 1.02, st: 'open' },
  ], 'icbc', Date.now());
  await upsertCrossSection(db, [{ key: 'ccb:OLD2', code: 'OLD2', name: '建行旧', uk: 'nav', nd: '2020-01-01', nav: 1.0, st: 'closed' }], 'ccb', Date.now());
  const row1 = ['icbc:21GS2637', '21GS2637', '工银天天鑫', '工银理财', 'nav', '2026-12-30', 1.1113, null, null, '', 'open', 'icbc', null];
  const row2 = ['icbc:18G0101J', '18G0101J', '工银添利宝', '工银理财', 'income', '2026-12-30', null, 0.2364, 0.8695, '', 'open', 'icbc', null];
  const ccbRow = ['ccb:JXJXZDCY7D0529065', 'JXJXZDCY7D0529065', '建信理财嘉鑫', '建信理财', 'nav', '2026-12-30', 1.015889, null, null, '', 'open', 'ccb', null];
  await kv.put('pending_import:banks:index', JSON.stringify({ chunks: ['delete:icbc', 'delete:ccb', 'icbc_00', 'ccb_00'] }));
  await kv.put('pending_import:banks:chunk:icbc_00', JSON.stringify([{ g: 'icbc', r: row1 }, { g: 'icbc', r: row2 }]));
  await kv.put('pending_import:banks:chunk:ccb_00', JSON.stringify([{ g: 'ccb', r: ccbRow }]));

  // 第一轮最多处理 2 块（两个 delete）；第二轮处理两个数据块
  const r1 = await processPendingKvImport({ SYNC_DB: db, SHARDS_KV: kv }, 2);
  assert.deepEqual(r1.processed, ['delete:icbc', 'delete:ccb']);
  let icbcRows = await db.prepare("SELECT provider_key FROM col_cross_section WHERE group_name='icbc' ORDER BY provider_key").all();
  assert.equal((icbcRows.results || []).length, 0, 'icbc 旧行已被清空');

  const r2 = await processPendingKvImport({ SYNC_DB: db, SHARDS_KV: kv }, 2);
  assert.deepEqual(r2.processed, ['icbc_00', 'ccb_00']);
  icbcRows = await db.prepare("SELECT provider_key, item_json FROM col_cross_section WHERE group_name='icbc' ORDER BY provider_key").all();
  assert.equal((icbcRows.results || []).length, 2);
  const row = icbcRows.results.find((x) => x.provider_key === 'icbc:18G0101J');
  assert.ok(row && JSON.parse(row.item_json)[4] === 'income' && JSON.parse(row.item_json)[7] === 0.2364);
  const ccbRows = await db.prepare("SELECT provider_key FROM col_cross_section WHERE group_name='ccb'").all();
  assert.deepEqual((ccbRows.results || []).map((x) => x.provider_key), ['ccb:JXJXZDCY7D0529065']);

  const idx = JSON.parse(await kv.get('pending_import:banks:index'));
  assert.deepEqual(idx.chunks, []);
  assert.ok(idx.done_at);
  const jobs = await db.prepare("SELECT id, kind, payload FROM col_jobs WHERE id = 'export:force_after_kv_import'").all();
  assert.equal((jobs.results || []).length, 1, '回写完成后应入队一次强制导出，保证 KV 覆盖层过期后 D1 原生分片已更新');
  assert.equal(JSON.parse(jobs.results[0].payload).force, true);
  // 幂等：再次调用不得重复入队
  await processPendingKvImport({ SYNC_DB: db, SHARDS_KV: kv }, 2);
  const jobs2 = await db.prepare("SELECT COUNT(*) AS c FROM col_jobs WHERE id = 'export:force_after_kv_import'").first();
  assert.equal(Number(jobs2.c), 1);
});

test('processPendingKvImport: D1 写配额未恢复(7500)时返回 deferred 且不丢 index 进度', async () => {
  const kv = makeFakeKv();
  await kv.put('pending_import:banks:index', JSON.stringify({ chunks: ['delete:icbc', 'icbc_00'] }));
  const failingDb = {
    prepare() { throw new Error("D1_ERROR: Your account has exceeded D1's free tier daily row write limit [code: 7500]"); },
    async batch() { throw new Error('should not batch'); },
  };
  const res = await processPendingKvImport({ SYNC_DB: failingDb, SHARDS_KV: kv }, 2);
  assert.match(res.deferred, /write limit|7500/i);
  const idx = JSON.parse(await kv.get('pending_import:banks:index'));
  assert.deepEqual(idx.chunks, ['delete:icbc', 'icbc_00'], 'deferred 时队列不得前移');
});
