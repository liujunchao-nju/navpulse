import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMemoryStorage,
} from '../../src/storage/index.js';
import {
  generateDEK, createSyncEngine, applyOperationsBatch, cleanStateForExport, bootstrapFromLegacyState,
} from '../../src/sync/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const VALID_TYPES = new Set(['tx', 'account', 'instrument_extra', 'balance', 'rule', 'quota', 'watchlist', 'kv_field']);
const VALID_KINDS = new Set(['put', 'patch', 'delete', 'confirm']);

function createMockServer(opts = {}) {
  const state = {
    latest_seq: 0,
    ops: [],
    opIds: new Set(),
    tokens: new Map([['tokA', 'A'], ['tokB', 'B']]),
    revokedTokens: new Set(),
    dropNextPostResponse: false,
    stats: { getHead: 0, getOps: 0, postOps: 0, rejected: 0 },
  };

  function handle(method, urlObj, headers, rawBody) {
    const auth = headers['authorization'] || headers['Authorization'] || '';
    const m = auth.match(/^Bearer\s+(.+)$/i);
    const token = m ? m[1].trim() : '';
    if (!token || !state.tokens.has(token) || state.revokedTokens.has(token)) {
      return { status: 401, body: { error: 'unauthorized' } };
    }
    const path = urlObj.pathname;
    const seg = path.split('/').filter(Boolean); // ['v2', 'vaults', 'vid', ...]
    const route = seg.slice(3).join('/');
    if (method === 'GET' && route === 'head') {
      state.stats.getHead++;
      return { status: 200, body: { latest_seq: state.latest_seq, updated_at: new Date().toISOString() } };
    }
    if (method === 'GET' && route === 'ops') {
      state.stats.getOps++;
      const since = Number(urlObj.searchParams.get('since_seq') || 0);
      const limit = Math.min(500, Number(urlObj.searchParams.get('limit') || 500));
      const rows = state.ops.filter((o) => o.seq > since).slice(0, limit);
      const lastRowSeq = rows.length ? rows[rows.length - 1].seq : since;
      return {
        status: 200,
        body: { ops: rows.map((r) => Object.assign({}, r)), latest_seq: state.latest_seq, has_more: lastRowSeq < state.latest_seq },
      };
    }
    if (method === 'POST' && route === 'ops') {
      state.stats.postOps++;
      let parsed;
      try { parsed = JSON.parse(rawBody); } catch (e) { return { status: 400, body: { error: 'bad_json' } }; }
      const arr = parsed && parsed.ops;
      if (!Array.isArray(arr) || arr.length < 1 || arr.length > 200) return { status: 400, body: { error: 'bad_batch' } };
      for (const item of arr) {
        if (!item || typeof item.op_id !== 'string' || !item.op_id || item.op_id.length > 80) return { status: 400, body: { error: 'bad_op_id' } };
        if (!VALID_TYPES.has(item.entity_type)) return { status: 400, body: { error: 'bad_entity_type' } };
        if (!VALID_KINDS.has(item.kind)) return { status: 400, body: { error: 'bad_kind' } };
        if (typeof item.hlc !== 'string' || !item.hlc) return { status: 400, body: { error: 'bad_hlc' } };
        if (typeof item.payload_enc !== 'string' || item.payload_enc.length < 20 || item.payload_enc.length > 32768 || !/^[A-Za-z0-9_-]+$/.test(item.payload_enc)) {
          return { status: 400, body: { error: 'bad_payload_enc' } };
        }
      }
      let accepted = 0, duplicated = 0;
      for (const item of arr) {
        if (state.opIds.has(item.op_id)) { duplicated++; continue; }
        state.opIds.add(item.op_id);
        const row = Object.assign({}, item, { seq: ++state.latest_seq, device_id: state.tokens.get(token) });
        state.ops.push(row);
        accepted++;
      }
      if (state.dropNextPostResponse) {
        state.dropNextPostResponse = false;
        throw new Error('模拟服务端已入库但响应阶段网络断开');
      }
      return { status: 200, body: { ok: true, accepted, duplicated, latest_seq: state.latest_seq } };
    }
    return { status: 404, body: { error: 'not_found' } };
  }

  function makeFetch(latencyMs = [5, 15], hooks) {
    return async function fetchImpl(urlStr, init = {}) {
      const method = (init.method || 'GET').toUpperCase();
      const u = new URL(urlStr);
      const headers = Object.assign({}, init.headers || {});
      const delayRange = typeof latencyMs === 'function' ? latencyMs() : latencyMs;
      const ms = delayRange[0] + Math.floor(Math.random() * Math.max(1, delayRange[1] - delayRange[0] + 1));
      let midPromise = null;
      if (hooks && typeof hooks.onRequestStart === 'function') {
        const p = hooks.onRequestStart(method, u, headers, init.body);
        if (p && typeof p.then === 'function') midPromise = p;
      }
      await sleep(ms);
      let res;
      try {
        res = handle(method, u, headers, init.body);
      } catch (err) {
        throw err; // network error simulation
      }
      if (midPromise) await midPromise;
      return {
        status: res.status,
        ok: res.status >= 200 && res.status < 300,
        async json() { return res.body; },
        async text() { return JSON.stringify(res.body); },
      };
    };
  }

  return { state, makeFetch };
}

function seedLocalLedger() {
  return {
    accounts: [{ id: 1, uid: 'acc-shared', name: '共用账户', channel_org: '招行' }],
    instruments_extra: [{ provider_key: 'fund:000001', name: '基金A', unit_kind: 'nav' }],
    transactions: [], balances: [], rules: [], quotas: [], watchlist: [],
    custom_navs: {}, custom_incomes: {}, meta_overrides: {},
    settings: { notify_channel: 'inapp', theme: 'light', color_scheme: 'cn' }, next_id: 1, _rev: 0,
  };
}

async function seedStorage(ledger) {
  const storage = createMemoryStorage(ledger);
  await storage.init();
  return storage;
}

test('同步引擎端到端：50~200ms 网络延迟中途本机 transact 新写流水不丢失、双端收敛；POST 假断网重试幂等；401 停止并报未授权', async (t) => {
  await t.test('A/B 增量推拉、延迟中途直写 storage.transact 新流水、outbox 叠加', async () => {
    const mock = createMockServer();
    const dek = await generateDEK();
    const lat = () => [50, 200];
    let midWriteDone = false;
    let midWritePromise = null;

    const fetchA = mock.makeFetch(lat, {
      onRequestStart(method, u) {
        if (!midWriteDone && method === 'GET' && u.pathname.endsWith('/ops')) {
          midWriteDone = true;
          // 在网络 GET 延迟期间（不经过引擎）直接向本机 storage.transact 写入新流水
          midWritePromise = sleep(30).then(() => storageA.transact((draft) => {
            draft.transactions.push({
              id: 9001, uid: 'tx-mid-flight-A', account_id: 1, instrument_id: 'fund:000001',
              side: 'BUY', status: 'confirmed', order_date: '2026-12-31', confirm_date: '2026-12-31',
              amount: 4321, net_amount: 4321, shares: 100, nav: 43.21, fee: 0, note: '网络拉取期间新写流水',
            });
            draft.next_id = Math.max(draft.next_id || 1, 9002);
          }));
        }
      },
    });

    const storageA = await seedStorage(seedLocalLedger());
    const storageB = await seedStorage(seedLocalLedger());
    const statusesA = [];
    const engineA = createSyncEngine({
      storage: storageA, fetchImpl: fetchA, endpoint: 'http://mock.local/v2/vaults/vault-e2e',
      getDEK: async () => dek, getDeviceAuth: async () => ({ token: 'tokA' }), deviceId: 'A',
      onStatus: (s) => statusesA.push(s),
    });
    const engineB = createSyncEngine({
      storage: storageB, fetchImpl: mock.makeFetch(lat), endpoint: 'http://mock.local',
      vaultId: 'vault-e2e', getDEK: async () => dek, getDeviceAuth: async () => 'tokB', deviceId: 'B',
    });

    // 初始 A 本地写一笔 -> 直接 storage.transact（未显式 enqueueOps），引擎应自动捕获并入 outbox
    await storageA.transact((draft) => {
      draft.transactions.push({
        id: 1, uid: 'tx-A-init', account_id: 1, instrument_id: 'fund:000001', side: 'BUY', status: 'confirmed',
        order_date: '2026-12-30', confirm_date: '2026-12-30', amount: 1000, net_amount: 1000, shares: 500, nav: 2, fee: 0,
      });
    });

    const rA1 = await engineA.syncOnce();
    assert.equal(rA1.ok, true, `A sync1 failed: ${rA1.error}`);
    assert.ok(rA1.pushed >= 1, `expected pushed >= 1, got ${rA1.pushed}`);
    assert.ok(midWriteDone, 'mid-flight local write hook should have run during GET /ops');
    if (midWritePromise) await midWritePromise;

    const rB1 = await engineB.syncOnce();
    assert.equal(rB1.ok, true, `B sync1 failed: ${rB1.error}`);
    const rA2 = await engineA.syncOnce();
    assert.equal(rA2.ok, true, `A sync2 failed: ${rA2.error}`);
    const rB2 = await engineB.syncOnce();
    assert.equal(rB2.ok, true, `B sync2 failed: ${rB2.error}`);

    const stA = await storageA.getState();
    const stB = await storageB.getState();
    const uidsA = stA.transactions.map((t) => t.uid).sort();
    const uidsB = stB.transactions.map((t) => t.uid).sort();
    assert.ok(uidsA.includes('tx-mid-flight-A'), '中途写入 A 的流水必须在 A 本地保留');
    assert.ok(uidsB.includes('tx-mid-flight-A'), '中途写入 A 的流水必须同步到 B');
    assert.ok(uidsB.includes('tx-A-init'), 'A 初始流水同步到 B');
    assert.deepEqual(uidsA, uidsB, 'A/B 流水集合一致');

    // 引擎自动捕获的未显式入 outbox 的 A 初始流水已被识别推送
    assert.equal((await storageA.getOutbox()).length, 0);
    assert.equal((await storageB.getOutbox()).length, 0);

    // B 在首个 GET 请求延迟期间直写一笔 -> 再验证 B 方向不覆盖（/head 或 /ops 均可能触发）
    let midBDone = false;
    const midB = mock.makeFetch([80, 120], {
      onRequestStart(method, u) {
        if (!midBDone && method === 'GET' && (u.pathname.endsWith('/head') || u.pathname.endsWith('/ops'))) {
          midBDone = true;
          return sleep(25).then(() => storageB.transact((draft) => {
            draft.transactions.push({
              id: 9002, uid: 'tx-mid-flight-B', account_id: 1, instrument_id: 'fund:000001',
              side: 'BUY', status: 'confirmed', order_date: '2026-12-31', confirm_date: '2026-12-31',
              amount: 555, net_amount: 555, shares: 10, nav: 55.5, fee: 0, note: 'B 拉取期间直写',
            });
          }));
        }
      },
    });
    const engineB2 = createSyncEngine({
      storage: storageB, fetchImpl: midB, endpoint: 'http://mock.local/v2/vaults/vault-e2e',
      getDEK: async () => dek, getDeviceAuth: async () => 'tokB', deviceId: 'B',
    });
    await engineB2.syncOnce();
    await engineA.syncOnce();
    await engineB2.syncOnce();
    const finalA = (await storageA.getState()).transactions.map((t) => t.uid).sort();
    const finalB = (await storageB.getState()).transactions.map((t) => t.uid).sort();
    assert.ok(finalA.includes('tx-mid-flight-B'));
    assert.deepEqual(finalA, finalB);

    engineA.close(); engineB.close(); engineB2.close();
  });

  await t.test('POST 服务端已入库但响应抛网络错误 -> outbox 保留 op_id，重试服务端去重不产生重复流水', async () => {
    const mock = createMockServer();
    const dek = await generateDEK();
    const storageA = await seedStorage(seedLocalLedger());
    const storageB = await seedStorage(seedLocalLedger());
    const fetchA = mock.makeFetch([2, 5]);
    const engineA = createSyncEngine({
      storage: storageA, fetchImpl: fetchA, endpoint: 'http://mock.local/v2/vaults/vault-drop',
      getDEK: async () => dek, getDeviceAuth: async () => 'tokA', deviceId: 'A',
    });
    const engineB = createSyncEngine({
      storage: storageB, fetchImpl: mock.makeFetch([2, 5]), endpoint: 'http://mock.local/v2/vaults/vault-drop',
      getDEK: async () => dek, getDeviceAuth: async () => 'tokB', deviceId: 'B',
    });

    await engineA.syncOnce(); // 同步初始空账本
    mock.state.dropNextPostResponse = true;

    await storageA.transact((draft) => {
      draft.transactions.push({
        id: 501, uid: 'tx-drop-retry', account_id: 1, instrument_id: 'fund:000001', side: 'BUY', status: 'confirmed',
        order_date: '2026-12-31', confirm_date: '2026-12-31', amount: 777, net_amount: 777, shares: 100, nav: 7.77, fee: 0,
      });
    });

    const rDrop = await engineA.syncOnce();
    assert.equal(rDrop.ok, false, '首次响应断网返回 ok:false');
    assert.ok(rDrop.error && rDrop.error.length > 0);
    const outboxMid = await storageA.getOutbox();
    assert.ok(outboxMid.length >= 1, '失败批次保留在 outbox');
    const pendingOpIds = outboxMid.map((o) => o.op_id);

    const serverSeqBeforeRetry = mock.state.latest_seq;
    const rRetry = await engineA.syncOnce();
    assert.equal(rRetry.ok, true, `重试应成功: ${rRetry.error}`);
    assert.equal((await storageA.getOutbox()).length, 0, 'ackOutbox 后 outbox 清空');
    // 第二次 POST 服务端按 op_id 去重，不新增 seq
    assert.equal(mock.state.latest_seq, serverSeqBeforeRetry, `服务端 op_id 幂等去重，seq 不应增长 (${serverSeqBeforeRetry} -> ${mock.state.latest_seq})`);

    await engineB.syncOnce();
    const txBList = (await storageB.getState()).transactions.filter((t) => t.uid === 'tx-drop-retry');
    assert.equal(txBList.length, 1, 'B 端只有 1 笔对应流水');
    const txAList = (await storageA.getState()).transactions.filter((t) => t.uid === 'tx-drop-retry');
    assert.equal(txAList.length, 1, 'A 端也只有 1 笔对应流水');
    assert.deepEqual(pendingOpIds.every((id) => typeof id === 'string'), true);

    engineA.close(); engineB.close();
  });

  await t.test('令牌吊销返回 401 -> 停止重试、onStatus 与 getStatus 报“设备授权失效，请重新配对”', async () => {
    const mock = createMockServer();
    const dek = await generateDEK();
    const storageA = await seedStorage(seedLocalLedger());
    const events = [];
    const engineA = createSyncEngine({
      storage: storageA, fetchImpl: mock.makeFetch([1, 3]), endpoint: 'http://mock.local/v2/vaults/vault-401',
      getDEK: async () => dek, getDeviceAuth: async () => 'tokA', deviceId: 'A',
      onStatus: (s) => events.push(s),
    });
    const r0 = await engineA.syncOnce();
    assert.equal(r0.ok, true);

    mock.state.revokedTokens.add('tokA');
    const postCountBefore = mock.state.stats.postOps;
    const r401 = await engineA.syncOnce();
    assert.equal(r401.ok, false);
    const st = engineA.getStatus();
    assert.equal(st.authorized, false);
    assert.equal(st.unauthorized, true);
    assert.ok(String(st.error || st.errorMessage).includes('设备授权失效，请重新配对'));
    assert.ok(events.some((s) => s.unauthorized === true || s.authorized === false));
    assert.equal(mock.state.stats.postOps, postCountBefore, '401 后不再盲目重试上传');
    engineA.close();
  });

  await t.test('notifyLocalChange 防抖 1.2s 合并多次触发', async () => {
    const mock = createMockServer();
    const dek = await generateDEK();
    const storage = await seedStorage(seedLocalLedger());
    const engine = createSyncEngine({
      storage, fetchImpl: mock.makeFetch([1, 2]), endpoint: 'http://mock.local/v2/vaults/vault-debounce',
      getDEK: async () => dek, getDeviceAuth: async () => 'tokA', deviceId: 'A',
    });
    const headBefore = mock.state.stats.getHead;
    engine.notifyLocalChange();
    engine.notifyLocalChange();
    engine.notifyLocalChange();
    assert.equal(mock.state.stats.getHead, headBefore, '防抖窗口内未立即触发');
    await sleep(1400);
    assert.equal(mock.state.stats.getHead, headBefore + 1, '多次触发合并为一次 sync');
    engine.close();
  });
});
