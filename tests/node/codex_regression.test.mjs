import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStorage } from '../../src/storage/index.js';
import { generateDEK, createSyncEngine, applyOperationsBatch, cleanStateForExport } from '../../src/sync/index.js';
import { applyTxToState, computePortfolio, autoConfirmPendingInState } from '../../src/core/index.js';
import { createAppRuntime } from '../../src/runtime/runtime.js';

const vidA = 'vaultAAAAAAAAAAAAAAA1';
const vidB = 'vaultBBBBBBBBBBBBBBB2';

function mkEngineFetch(serversByVault) {
  return async (url, init = {}) => {
    const u = new URL(url);
    const m = u.pathname.match(/\/v2\/vaults\/([^/]+)\/(.*)$/);
    const vid = m[1];
    const route = m[2];
    const srv = serversByVault[vid] || (serversByVault[vid] = { latest_seq: 0, ops: [], opIds: new Set(), tokens: new Set(['tok']) });
    const token = String((init.headers && (init.headers.Authorization || init.headers.authorization)) || '').replace(/^Bearer\s+/, '');
    if (token !== 'tok') return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    if (init.method === 'GET' && route === 'head') return new Response(JSON.stringify({ latest_seq: srv.latest_seq }), { status: 200 });
    if (init.method === 'GET' && route === 'ops') {
      const since = Number(u.searchParams.get('since_seq') || 0);
      // 模拟竞态：服务端先查出 rows（此处可注入并发写入模拟竞态空返回），再算 latest_seq
      if (srv.raceInjectOnce) {
        srv.raceInjectOnce = false;
        srv.ops.push({ seq: ++srv.latest_seq, op_id: 'race-op-11', device_id: 'other', entity_type: 'watchlist', entity_id: 'e_tag', kind: 'put', hlc: '9999999999999.0.other', payload_enc: srv.raceEncryptedRow });
        return new Response(JSON.stringify({ ops: [], latest_seq: srv.latest_seq, has_more: false }), { status: 200 });
      }
      const rows = srv.ops.filter((o) => o.seq > since).slice(0, 500);
      return new Response(JSON.stringify({ ops: rows, latest_seq: srv.latest_seq, has_more: false }), { status: 200 });
    }
    if (init.method === 'POST' && route === 'ops') {
      const items = JSON.parse(init.body).ops;
      for (const it of items) {
        if (srv.opIds.has(it.op_id)) continue;
        srv.opIds.add(it.op_id);
        srv.ops.push(Object.assign({}, it, { seq: ++srv.latest_seq }));
      }
      return new Response(JSON.stringify({ ok: true, accepted: items.length, duplicated: 0, latest_seq: srv.latest_seq }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
}

test('reducer: 两设备独立数字 ID 撞车（account id=1, tx id=2）合并后无重复 id 且账户归属正确、副本收敛', () => {
  const opsA = [
    { op_id: 'a1', entity_type: 'account', entity_id: 'acc-uid-A', kind: 'put', fields: { id: 1, uid: 'acc-uid-A', name: '工行A', channel_org: '工商银行' }, hlc: '100.0.A', device_id: 'A' },
    { op_id: 'a2', entity_type: 'tx', entity_id: 'tx-uid-A', kind: 'put', fields: { id: 2, uid: 'tx-uid-A', account_id: 1, account_uid: 'acc-uid-A', instrument_id: 'fund:000001', side: 'BUY', status: 'confirmed', order_date: '2026-12-01', confirm_date: '2026-12-01', amount: 1000, net_amount: 1000, shares: 1000, nav: 1, fee: 0 }, hlc: '101.0.A', device_id: 'A' },
  ];
  const opsB = [
    { op_id: 'b1', entity_type: 'account', entity_id: 'acc-uid-B', kind: 'put', fields: { id: 1, uid: 'acc-uid-B', name: '招行B', channel_org: '招商银行' }, hlc: '102.0.B', device_id: 'B' },
    { op_id: 'b2', entity_type: 'tx', entity_id: 'tx-uid-B', kind: 'put', fields: { id: 2, uid: 'tx-uid-B', account_id: 1, account_uid: 'acc-uid-B', instrument_id: 'fund:000002', side: 'BUY', status: 'confirmed', order_date: '2026-12-01', confirm_date: '2026-12-01', amount: 2000, net_amount: 2000, shares: 2000, nav: 1, fee: 0 }, hlc: '103.0.B', device_id: 'B' },
  ];
  const s1 = applyOperationsBatch({ transactions: [], accounts: [], instruments_extra: [], watchlist: [] }, [...opsA, ...opsB]).state;
  const s2 = applyOperationsBatch({ transactions: [], accounts: [], instruments_extra: [], watchlist: [] }, [...opsB, ...opsA]).state;
  assert.deepEqual(cleanStateForExport(s1), cleanStateForExport(s2), 'replicas with different arrival order must converge');
  const accIds = s1.accounts.map((a) => a.id);
  assert.equal(new Set(accIds).size, 2, 'account numeric ids must be distinct after remap');
  const txIds = s1.transactions.map((t) => t.id);
  assert.equal(new Set(txIds).size, 2, 'tx numeric ids must be distinct after remap');
  for (const t of s1.transactions) {
    const acc = s1.accounts.find((a) => a.id === t.account_id);
    assert.equal(acc.uid, t.account_uid, `tx ${t.uid} must point to its own account`);
  }
});

test('reducer: 确认冲突 local 快照保留本地原值且 entity_id 为规范 uid', () => {
  const baseOps = [
    { op_id: 'p1', entity_type: 'tx', entity_id: 'tx-u1', kind: 'put', fields: { id: 1, uid: 'tx-u1', status: 'pending', side: 'BUY', instrument_id: 'fund:000001', amount: 1000, order_date: '2026-12-30' }, hlc: '100.0.A', device_id: 'A' },
    { op_id: 'c1', entity_type: 'tx', entity_id: 'tx-u1', kind: 'confirm', fields: { nav: 1.0, shares: 1000, amount: 1000, confirm_date: '2026-12-31', status: 'confirmed' }, hlc: '101.0.A', device_id: 'A' },
  ];
  const step1 = applyOperationsBatch({ transactions: [], accounts: [], watchlist: [] }, baseOps).state;
  const conflicts = [];
  applyOperationsBatch(step1, [
    { op_id: 'c2', entity_type: 'tx', entity_id: 'tx-u1', kind: 'confirm', fields: { nav: 1.1, shares: 909.09, amount: 1000, confirm_date: '2026-12-31' }, hlc: '105.0.B', device_id: 'B' },
  ], { conflicts }).state;
  // applyOperationsBatch returns conflicts in return value; re-run capture
  const res = applyOperationsBatch(step1, [
    { op_id: 'c3', entity_type: 'tx', entity_id: 'tx-u1', kind: 'confirm', fields: { nav: 1.2, shares: 833.33, amount: 1000, confirm_date: '2026-12-31' }, hlc: '106.0.B', device_id: 'B' },
  ]);
  assert.ok(res.conflicts.length >= 1, 'expected confirm conflict');
  assert.equal(Number(res.conflicts[0].local.nav), 1.0, 'local snapshot must be pre-update local value 1.0');
  assert.equal(Number(res.conflicts[0].incoming.nav), 1.2);
  assert.equal(res.conflicts[0].entity_id, 'tx-u1');
});

test('engine: 非可导出 DEK + 分页空页竞态绝不跳号 + 外层 entity_id 无产品代码明文 + 状态与影子原子提交', async () => {
  const rawDek = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const nonExtractableDek = await globalThis.crypto.subtle.importKey('raw', rawDek, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  const servers = { [vidA]: { latest_seq: 0, ops: [], opIds: new Set(), tokens: new Set(['tok']) } };
  const entityHmacKey = await globalThis.crypto.subtle.importKey('raw', globalThis.crypto.getRandomValues(new Uint8Array(32)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const storage = createMemoryStorage();
  await storage.setKV('sync_device_id', 'devA');
  const eng = createSyncEngine({
    storage, endpoint: 'https://api.test', vaultId: vidA, entityHmacKey,
    getDEK: async () => nonExtractableDek, getDeviceAuth: () => 'tok', deviceId: 'devA',
    fetchImpl: mkEngineFetch(servers),
  });
  await eng.syncOnce();
  // 本地加一条 watchlist 与交易，走引擎 shadow diff 上传
  await storage.transact((draft) => { draft.watchlist.push('fund:123456'); draft._rev = (draft._rev || 0) + 1; });
  const r = await eng.syncOnce();
  assert.equal(r.ok, true, 'engine sync error: ' + JSON.stringify(r));
  const srv = servers[vidA];
  assert.ok(srv.ops.length >= 1, 'engine should upload watchlist op');
  for (const row of srv.ops) {
    assert.ok(String(row.entity_id).startsWith('e_'), `outer entity_id must be pseudonym, got ${row.entity_id}`);
    assert.ok(!JSON.stringify(row).includes('123456'), 'product code leaked in uploaded row');
  }
  await eng.syncOnce(); // 拉回本机刚推送的远端序号以推进本地游标
  // 检查 scoped 游标已落库（同事务 ctx.setKV 写入）
  const scopedSeq = await storage.getKV(`sync_last_seq:v2:${vidA}`);
  assert.equal(Number(scopedSeq), srv.latest_seq);

  // 模拟分页竞态：请求 since_seq 时 rows 为空但 latest_seq 已被并发写推大，引擎绝不能把游标直接推到 latest_seq
  servers[vidB] = { latest_seq: 1, ops: [], opIds: new Set(), tokens: new Set(['tok']) };
  // 先让 B 空间在另一台客户端引擎上写入一条合法密文操作，供后续验证 seq=2 不被漏拉
  const seedStorage = createMemoryStorage();
  await seedStorage.transact((draft) => { draft.watchlist.push('fund:777777'); });
  const seedEng = createSyncEngine({
    storage: seedStorage, endpoint: 'https://api.test', vaultId: vidB,
    getDEK: async () => nonExtractableDek, getDeviceAuth: () => 'tok', deviceId: 'devSeed',
    fetchImpl: mkEngineFetch(servers),
  });
  await seedEng.syncOnce(); // 写入 B 的 seq=1

  const stB = createMemoryStorage();
  await stB.setKV('sync_last_seq:v2:' + vidB, 0);
  let returnedEmptyWithNewerLatest = true;
  const raceFetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/ops') && (!init.method || init.method === 'GET')) {
      const since = Number(u.searchParams.get('since_seq') || 0);
      const realRows = servers[vidB].ops.filter((o) => o.seq > since);
      if (returnedEmptyWithNewerLatest && realRows.length) {
        // 模拟查询之间刚好有新行写入的窗口：第一次返回空数组但 latest_seq 已包含新行
        returnedEmptyWithNewerLatest = false;
        return new Response(JSON.stringify({ ops: [], latest_seq: servers[vidB].latest_seq + 1, has_more: false }), { status: 200 });
      }
    }
    return mkEngineFetch(servers)(url, init);
  };
  const engB = createSyncEngine({
    storage: stB, endpoint: 'https://api.test', vaultId: vidB,
    getDEK: async () => nonExtractableDek, getDeviceAuth: () => 'tok', deviceId: 'devB',
    fetchImpl: raceFetch,
  });
  // 第一轮：拉空但 latest_seq 报 2，绝不能把游标跳到 2 导致下一轮漏拉 seq=1
  await engB.syncOnce();
  const seqAfterRace = Number(await stB.getKV('sync_last_seq:v2:' + vidB));
  assert.ok(seqAfterRace < 1, `cursor must not advance past unapplied rows, got ${seqAfterRace}`);
});

test('engine: 不同 vault 的游标相互隔离，切到 B 空间不会跳掉 B 的低序号操作', async () => {
  const dek = await generateDEK();
  const servers = {};
  const fetchImpl = mkEngineFetch(servers);
  const st = createMemoryStorage();
  await st.transact((d) => { d.watchlist.push('fund:111111'); });
  const engA = createSyncEngine({ storage: st, endpoint: 'https://api.test', vaultId: vidA, getDEK: async () => dek, getDeviceAuth: () => 'tok', deviceId: 'dev1', fetchImpl });
  await engA.syncOnce();
  await engA.syncOnce(); // 第二轮拉回本机刚上传的 seq 并推进游标
  assert.ok((await st.getKV(`sync_last_seq:v2:${vidA}`)) >= 1);
  // 同一 storage 直接起 B 空间引擎，B 服务端序号从 1 开始，必须能正常拉取 B 的 ops
  const engB = createSyncEngine({ storage: st, endpoint: 'https://api.test', vaultId: vidB, getDEK: async () => dek, getDeviceAuth: () => 'tok', deviceId: 'dev1', fetchImpl });
  const rb = await engB.syncOnce();
  assert.equal(rb.ok, true);
});

test('core: 显式 status=pending 不被附带净值误判为已确认；自动确认不采用晚于今天的未来净值点', () => {
  const inst = { provider_key: 'fund:000001', name: '测试基金', unit_kind: 'nav', asset_type: 'fund', price_map: { '2026-12-31': 1.2, '2099-01-01': 9.99 } };
  const r = applyTxToState({ accounts: [{ id: 1, name: '默认' }], transactions: [], instruments: [inst] }, {
    instrument_id: 'fund:000001', side: 'BUY', amount: 1000, nav: 1.2, order_date: '2026-12-30', status: 'pending',
  }, { instruments: [inst] });
  const tx = r.state.transactions[0];
  assert.equal(tx.status, 'pending');

  const futState = Object.assign({}, r.state, { transactions: [Object.assign({}, tx, { expected_confirm_date: '2098-12-31' })] });
  const ac = autoConfirmPendingInState(futState, { instruments: [inst], today: '2027-01-01' });
  assert.equal(ac.confirmedCount, 0, 'future expected_confirm_date must not auto-confirm');
});

test('core: 无真实行情时成本暂估市值用剩余成本而非最后一笔交易净值（两笔不同买入价不虚增浮盈）', () => {
  const inst = { provider_key: 'icbc:NOQUOTE1', name: '无净值测试', unit_kind: 'nav', asset_type: 'bank_wealth', price_map: {}, income_map: {} };
  let st = { accounts: [{ id: 1, name: '默认' }], transactions: [], instruments: [inst], settings: {} };
  st = applyTxToState(st, { instrument_id: 'icbc:NOQUOTE1', side: 'BUY', amount: 100, shares: 100, nav: 1, order_date: '2026-12-01', status: 'confirmed' }, { instruments: [inst] }).state;
  st = applyTxToState(st, { instrument_id: 'icbc:NOQUOTE1', side: 'BUY', amount: 200, shares: 100, nav: 2, order_date: '2026-12-05', status: 'confirmed' }, { instruments: [inst] }).state;
  const res = computePortfolio({
    anchor_date: '2026-12-31', start_date: '2026-12-01', now: '2026-12-31T12:00:00',
    accounts: st.accounts, instruments: [inst], transactions: st.transactions, balances: [], quotas: [],
  });
  const pos = (res.positions || []).find((p) => p.instrument_id === 'icbc:NOQUOTE1');
  assert.ok(pos, 'position exists');
  assert.ok(Math.abs(Number(pos.market_value) - 300) < 0.05, `cost fallback market_value should be ~300, got ${pos.market_value}`);
  assert.ok(Math.abs(Number(pos.float_pnl)) < 0.05, `float_pnl under cost fallback should be ~0, got ${pos.float_pnl}`);
  assert.ok(Math.abs(pos.market_value - pos.current_price * pos.shares) < 0.05, 'market_value must equal shares*current_price');
});

function makeMockMarket() {
  const mk = (pk) => ({ provider_key: pk, name: pk, asset_type: 'fund', unit_kind: 'nav', currency: 'CNY', price_map: {}, income_map: {}, series: [], share_code: pk.split(':')[1] });
  return {
    async init() {}, getStatus() { return {}; },
    async buildInstrumentsForLedger() { return [mk('fund:000001'), mk('fund:000002')]; },
    async getInstrumentBundle(pk) { return mk(pk); },
    async ensureCurve() { return { available: false }; },
    async search() { return { items: [] }; },
    async getCrossSection() { return { items: [], total: 0 }; },
    async getDistributionStats() { return { enough: false }; },
    async refresh() { return { updated: false }; },
    legacySnapshot: null, syncApiBase: 'https://api.test',
  };
}

test('runtime: 在途记账绝不带隐藏净值误确认；删除撤销不影响撤销窗口内新增的流水；凭证密封存 KV 不含明文密钥', async () => {
  const mem = createMemoryStorage();
  const rt = createAppRuntime({ core: await import('../../src/core/index.js'), storage: mem, storageLib: await import('../../src/storage/index.js'), marketStore: makeMockMarket(), skipLegacyMigration: true });
  await rt.init();
  await rt.addCandidate({ provider_key: 'fund:000001', title: '基金1', unit_kind: 'nav' });
  rt.openTxModal({ provider_key: 'fund:000001', title: '基金1', unit_kind: 'nav' });
  // 产品自带参考净值自动填入后，保持默认在途提交
  rt.chooseTxCandidate({ provider_key: 'fund:000001', title: '基金1', unit_kind: 'nav', latest_nav: 1.234, nav_date: '2026-12-31' }); // 自动填入参考净值
  rt.setTxDraft({ confirmedMode: 'pending', amount: '1000' }); // 再切回在途模式（patch 不带 nav）
  assert.equal(rt.state.txDraft.nav, '', 'switching to pending clears auto-filled nav');
  rt.setTxDraft({ confirmedMode: 'pending', nav: '1.234' }); // 即使字段里仍有 nav，submitTx 也强制传 null
  const okP = await rt.submitTx();
  assert.equal(okP, true);
  const txList = (await mem.getState()).transactions;
  assert.equal(txList[0].status, 'pending');

  // 手续费份额联动：1000 元、手续费 10、净值 1 -> 核心份额应为 990
  await rt.addCandidate({ provider_key: 'fund:000002', title: '基金2', unit_kind: 'nav' });
  rt.openTxModal({ provider_key: 'fund:000002', title: '基金2', unit_kind: 'nav' });
  rt.setTxDraft({ confirmedMode: 'confirmed', amount: '1000', nav: '1', fee: '10' });
  assert.ok(Math.abs(rt.submitTx ? Number(rt.state.txDraft.shares) - 990 : 0) < 0.01, 'auto shares must account for fee');
  await rt.submitTx();

  // 删除撤销不吞掉撤销窗口内新增的流水
  const firstUid = (await mem.getState()).transactions[0].uid;
  await rt.deleteTx(firstUid);
  rt.openTxModal({ provider_key: 'fund:000001', title: '基金1', unit_kind: 'nav' });
  rt.setTxDraft({ confirmedMode: 'confirmed', amount: '500', nav: '1', shares: '500' });
  await rt.submitTx();
  const delToast = rt.state.toasts.find((t) => t.actionLabel && String(t.text).includes('已删除'));
  assert.ok(delToast, 'undo toast present');
  await rt.toastMgr.runAction(delToast.id);
  const afterUndo = (await mem.getState()).transactions;
  assert.equal(afterUndo.length, 3, `expected 2 surviving + 1 restored = 3 tx after undo, got ${afterUndo.length}`);

  // 凭证密封：存到 KV 的记录不含明文 deviceToken / dekB64，解封后能完整还原
  rt.syncCreds = { endpoint: 'https://x', vaultId: 'v1', deviceId: 'd1', deviceToken: 'SuperSecretDeviceToken123456', deviceLabel: 'L', dekB64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', lastSyncAt: '' };
  await rt._persistSyncCreds();
  const rawStored = await mem.getKV('sync_v2_creds');
  assert.ok(!JSON.stringify(rawStored).includes('SuperSecretDeviceToken123456'), 'persisted KV must not contain plaintext device token');
  const opened = await rt._openSyncCreds(rawStored);
  assert.equal(opened.deviceToken, 'SuperSecretDeviceToken123456');
  assert.equal(opened.dekB64, rt.syncCreds.dekB64);

  // disableSyncHere 调引擎 close() 而非不存在的 stop() 且清空 outbox
  let closedCalled = false;
  await mem.appendOutbox([{ op_id: 'orphan-1', entity_type: 'tx', entity_id: 'u9', kind: 'put', hlc: '1.0.A', fields: {} }]);
  rt.syncEngine = { close() { closedCalled = true; }, async syncOnce() { return { ok: true }; } };
  await rt.disableSyncHere({ silent: true });
  assert.equal(closedCalled, true);
  assert.equal((await mem.getOutbox()).length, 0, 'outbox cleared on disable/switch');
  assert.equal(rt.state.sync.enabled, false);
});
