import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMemoryStorage, createIndexedDBStorage, migrateFromLocalStorage,
  exportLegacyShape, importLegacyShape,
} from '../../src/storage/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeLS(initialRaw) {
  const map = new Map();
  if (initialRaw !== undefined && initialRaw !== null) map.set('navpulse_local_v1', initialRaw);
  return {
    map,
    removed: [],
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { this.removed.push(k); map.delete(k); },
  };
}

function legacyFixture() {
  return {
    version: 1, _rev: 3,
    accounts: [{ id: 1, name: '招行', channel_org: '招行' }],
    watchlist: ['fund:000001'],
    instruments_extra: [{ provider_key: 'fund:000001', name: '基金A', unit_kind: 'nav' }],
    custom_navs: { 'fund:000001': { '2026-12-01': 1.01 } },
    custom_incomes: {},
    transactions: [
      { id: 1, uid: 'u-tx-1', account_id: 1, instrument_id: 'fund:000001', side: 'BUY', status: 'confirmed', order_date: '2026-12-01', confirm_date: '2026-12-01', amount: 1000, net_amount: 1000, shares: 990, nav: 1.01, fee: 0 },
      { id: 2, uid: 'u-tx-2', account_id: 1, instrument_id: 'fund:000001', side: 'BUY', status: 'confirmed', order_date: '2026-12-02', confirm_date: '2026-12-02', amount: 2000, net_amount: 2000, shares: 1980, nav: 1.01, fee: 0 },
    ],
    balances: [], quotas: [], rules: [], alert_events: [],
    settings: { notify_channel: 'inapp', theme: 'dark', color_scheme: 'cn' },
    onboarding_dismissed: true, next_id: 10, meta_overrides: {},
  };
}

test('memory transact：50 个 async 随机 setTimeout 交错增量串行排队，计数精确不丢更新', async () => {
  const storage = createMemoryStorage({ transactions: [{ id: 1, amount: 0 }], next_id: 2 });
  await storage.init();
  let completed = 0;
  await Promise.all(Array.from({ length: 50 }, (_, i) => storage.transact(async (draft) => {
    const cur = draft.transactions[0].amount;
    await sleep(Math.floor(Math.random() * 12) + 1);
    draft.transactions[0].amount = cur + 1;
    draft.transactions[0]['tag_' + i] = true;
    completed++;
    return i;
  })));
  assert.equal(completed, 50);
  const st = await storage.getState();
  assert.equal(st.transactions[0].amount, 50);
  assert.ok(st._rev >= 50, `_rev should advance per committed tx, got ${st._rev}`);
});

test('memory transact：抛错完整回滚；ctx.enqueueOps 同事务原子写入 outbox 且按 op_id 去重', async () => {
  const storage = createMemoryStorage();
  await storage.init();
  await storage.transact((draft, ctx) => {
    draft.next_id = 100;
    ctx.enqueueOps([{ op_id: 'op1', entity_type: 'tx', entity_id: 'e1', kind: 'put', hlc: '1.0.A' }]);
    ctx.enqueueOps([{ op_id: 'op1', entity_type: 'tx', entity_id: 'e1', kind: 'put', hlc: '1.0.A' }]);
  });
  assert.equal((await storage.getOutbox()).length, 1);
  assert.equal((await storage.getState()).next_id, 100);

  await assert.rejects(() => storage.transact((draft, ctx) => {
    draft.next_id = 999;
    draft.transactions.push({ id: 999 });
    ctx.enqueueOps([{ op_id: 'op2' }]);
    throw new Error('模拟业务校验失败');
  }), /模拟业务校验失败/);

  assert.equal((await storage.getState()).next_id, 100);
  assert.equal((await storage.getState()).transactions.length, 0);
  assert.equal((await storage.getOutbox()).length, 1);

  await storage.appendOutbox([{ op_id: 'op1' }, { op_id: 'op3' }]);
  assert.equal((await storage.getOutbox()).length, 2);
  await storage.ackOutbox(['op1', 'missing']);
  assert.deepEqual((await storage.getOutbox()).map((o) => o.op_id), ['op3']);
});

test('migrateFromLocalStorage：幂等两次不翻倍、不删除原 LS 键、sourceCounts 正确、可并入已有库去重', async () => {
  const legacy = legacyFixture();
  const raw = JSON.stringify(legacy);
  const ls = fakeLS(raw);
  const storage = createMemoryStorage();
  await storage.init();

  const r1 = await migrateFromLocalStorage(storage, ls);
  assert.equal(r1.migrated, true);
  assert.equal(r1.sourceCounts.transactions, 2);
  const s1 = await storage.getState();
  assert.equal(s1.transactions.length, 2);
  assert.equal(s1.accounts.length, 1);
  assert.equal(await storage.getKV('migration_from_ls_v1_done'), true);
  assert.equal(ls.getItem('navpulse_local_v1'), raw);
  assert.deepEqual(ls.removed, []);

  const r2 = await migrateFromLocalStorage(storage, ls);
  assert.equal(r2.migrated, false);
  const s2 = await storage.getState();
  assert.equal(s2.transactions.length, 2);
  assert.equal(s2.accounts.length, 1);

  // 未标记迁移标记但库内已有同样 uid 流水时合并也不重复翻倍
  await storage.setKV('migration_from_ls_v1_done', false);
  const r3 = await migrateFromLocalStorage(storage, ls);
  assert.equal(r3.migrated, true);
  const s3 = await storage.getState();
  assert.equal(s3.transactions.length, 2);
});

test('migrateFromLocalStorage：损坏 JSON 隔离备份原始字符串到 corrupt_backup_* 且绝不覆盖现有账本', async () => {
  const storage = createMemoryStorage();
  await storage.init();
  await storage.transact((d) => { d.transactions.push({ id: 77, amount: 888 }); });
  const badRaw = '{"transactions": [ {broken json,,,';
  const ls = fakeLS(badRaw);

  await assert.rejects(() => migrateFromLocalStorage(storage, ls), /corrupt_backup_|隔离备份|解析失败/);

  const keys = Object.keys(storage.kv).filter((k) => k.startsWith('corrupt_backup_'));
  assert.ok(keys.length >= 1, 'expected corrupt_backup_ key in kv');
  assert.equal(await storage.getKV(keys[0]), badRaw);
  assert.equal(storage.kv[keys[0]], badRaw);

  const st = await storage.getState();
  assert.equal(st.transactions.length, 1);
  assert.equal(st.transactions[0].amount, 888);
  assert.equal(ls.getItem('navpulse_local_v1'), badRaw);
  assert.deepEqual(ls.removed, []);
  assert.notEqual(await storage.getKV('migration_from_ls_v1_done'), true);
});

test('exportLegacyShape / importLegacyShape 往返与字段形状兼容 localStorage', async () => {
  const legacy = legacyFixture();
  const sA = createMemoryStorage();
  await importLegacyShape(sA, legacy);
  const exported = exportLegacyShape(await sA.getState());
  for (const k of ['transactions', 'accounts', 'instruments_extra', 'balances', 'rules', 'quotas', 'watchlist', 'custom_navs', 'settings', 'next_id']) {
    assert.ok(k in exported, `exportLegacyShape missing ${k}`);
  }
  assert.equal(exported.transactions.length, 2);

  const sB = createMemoryStorage();
  const imported = await importLegacyShape(sB, exported);
  assert.equal(imported.transactions.length, 2);
  assert.equal(imported.accounts[0].name, '招行');
  assert.equal(imported.settings.theme, 'dark');

  // getState 返回值副本隔离，外部修改不污染存储
  const ext = await sB.getState();
  ext.transactions.length = 0;
  assert.equal((await sB.getState()).transactions.length, 2);

  // CryptoKey 可存入 memory KV 且取出后仍可正常用于加解密
  const keyPair = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  await sB.setKV('dek_handle', keyPair);
  const kRead = await sB.getKV('dek_handle');
  assert.ok(kRead && kRead.type === 'secret' && kRead.algorithm.name === 'AES-GCM');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, kRead, new TextEncoder().encode('kv-key-ok'));
  assert.equal(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, keyPair, ct)), 'kv-key-ok');
});

test('createIndexedDBStorage 在 Node 无 indexedDB 时按需在 init 报错而不在模块加载时报错', async () => {
  assert.equal(typeof createIndexedDBStorage, 'function');
  const idb = createIndexedDBStorage('test_no_idb');
  await assert.rejects(() => idb.init(), /IndexedDB/);
});
