import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { onRequest } from '../../pages-sync/functions/[[path]].js';
import { createTestD1, createMockKV } from './d1-shim.mjs';

let ipSeq = 10;
function nextIp() {
  ipSeq += 1;
  return `203.0.113.${(ipSeq % 250) + 1}`;
}

function makeReq(path, { method = 'GET', body, token, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  return new Request('https://navpulse-test.local' + path, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function call(env, path, opts = {}) {
  return onRequest({ request: makeReq(path, opts), env, waitUntil() {} });
}

function b64url(text) {
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function makeOp(i, prefix = 'op') {
  return {
    op_id: `${prefix}-${i}`,
    entity_type: 'tx',
    entity_id: `tx-entity-${i}`,
    kind: i % 2 === 0 ? 'put' : 'patch',
    hlc: `1700000000000.${i}.dev1`,
    payload_enc: b64url(`encrypted-payload-ciphertext-${prefix}-${i}-abcdef0123456789`),
  };
}

async function createVault(env, extra = {}) {
  const res = await call(env, '/v2/vaults', {
    method: 'POST',
    body: { label: '主账本', device_label: '电脑' },
    headers: { 'CF-Connecting-IP': extra.ip || nextIp() },
  });
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
}

function countOps(db, vaultId) {
  return Number(db.raw.prepare('SELECT COUNT(*) AS c FROM syn_ops WHERE vault_id = ?').get(vaultId).c);
}

test('创建 vault 随机性、token 哈希落库、鉴权 401、CORS 与旧 KV 路由兼容', async () => {
  const db = createTestD1();
  const kv = createMockKV();
  const env = { SYNC_DB: db, VAULT: kv };

  const v1 = await createVault(env);
  const v2 = await createVault(env);
  assert.equal(typeof v1.vault_id, 'string');
  assert.equal(v1.vault_id.length, 22);
  assert.notEqual(v1.vault_id, v2.vault_id);
  assert.notEqual(v1.device_token, v2.device_token);

  // 服务端只存 SHA-256 hex 哈希，不存明文
  const devRow = db.raw.prepare('SELECT token_hash FROM syn_devices WHERE vault_id = ? AND device_id = ?').get(v1.vault_id, v1.device_id);
  assert.match(devRow.token_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(devRow.token_hash, v1.device_token);

  // 未带 token / 错误 token 访问各接口一律 401
  for (const path of [`/v2/vaults/${v1.vault_id}/head`, `/v2/vaults/${v1.vault_id}/ops`]) {
    for (const token of [undefined, 'wrong-token']) {
      const r = await call(env, path, { token });
      assert.equal(r.status, 401);
      const j = await r.json();
      assert.equal(j.error, 'unauthorized');
    }
    if (path.endsWith('/ops')) {
      const r = await call(env, path, { method: 'POST', body: { ops: [makeOp(1)] } });
      assert.equal(r.status, 401);
    }
  }
  // 不存在的 vault 也返回 401 而非 404
  const ghost = await call(env, '/v2/vaults/nonexistent-vault/head', { token: v1.device_token });
  assert.equal(ghost.status, 401);

  // 有效 token 访问 head
  const okHead = await call(env, `/v2/vaults/${v1.vault_id}/head`, { token: v1.device_token });
  assert.equal(okHead.status, 200);
  assert.deepEqual(await okHead.json(), { latest_seq: 0, min_op_seq: 0, checkpoint_seq: 0, updated_at: null });

  // X-Device-Token 头兼容
  const xtHead = await call(env, `/v2/vaults/${v1.vault_id}/head`, { headers: { 'X-Device-Token': v1.device_token } });
  assert.equal(xtHead.status, 200);

  // CORS OPTIONS 统一 204
  for (const p of ['/v2/vaults', `/v2/vaults/${v1.vault_id}/ops`, '/v/' + 'a'.repeat(22), '/api/push/subscribe', '/shards/x.json']) {
    const opt = await call(env, p, { method: 'OPTIONS' });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get('Access-Control-Allow-Origin'), '*');
    assert.equal(opt.headers.get('Access-Control-Allow-Headers'), 'Content-Type, Authorization, X-Device-Token');
    assert.equal(opt.headers.get('Access-Control-Allow-Methods'), 'GET, POST, PUT, DELETE, OPTIONS');
  }

  // 未绑定 SYNC_DB 时 /v2 返回 503 db_not_bound，旧 KV 不受影响
  const noDb = await call(env, `/v2/vaults/${v1.vault_id}/head`, { token: v1.device_token });
  assert.equal(noDb.status, 200);
  const envNoDb = { VAULT: kv };
  const noDb2 = await call(envNoDb, `/v2/vaults/${v1.vault_id}/head`, { token: v1.device_token });
  assert.equal(noDb2.status, 503);
  assert.equal((await noDb2.json()).error, 'db_not_bound');

  // 旧 KV /v/<vaultId> GET/PUT 与 /health 原样可用
  const legacyId = 'abc12345678901234567';
  const health = await call(env, '/health');
  assert.equal(health.status, 200);
  const hj = await health.json();
  assert.equal(hj.ok, true);
  assert.equal(hj.runtime, 'pages-functions');

  const doc = { v: 1, salt: 's'.repeat(16), iv: 'i'.repeat(16), ct: 'c'.repeat(32) };
  const put1 = await call(env, `/v/${legacyId}`, { method: 'PUT', body: { doc } });
  assert.equal(put1.status, 200);
  assert.equal((await put1.json()).rev, 1);
  const get1 = await call(env, `/v/${legacyId}`);
  assert.equal(get1.status, 200);
  assert.equal((await get1.json()).rev, 1);
  const conflict = await call(env, `/v/${legacyId}`, { method: 'PUT', body: { doc, base_rev: 0 } });
  assert.equal(conflict.status, 409);

  // schema 幂等重复执行两次不报错
  db.exec(readFileSync(new URL('../../pages-sync/schema_d1.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../../pages-sync/schema_d1.sql', import.meta.url), 'utf8'));
});

test('设备配对、读写权限与吊销防自锁', async () => {
  const db = createTestD1();
  const env = { SYNC_DB: db };
  const v = await createVault(env);
  const base = `/v2/vaults/${v.vault_id}`;

  // 设备 1 配对新设备 2
  const pair = await call(env, `${base}/devices`, { method: 'POST', token: v.device_token, body: { device_label: '手机' } });
  assert.equal(pair.status, 200);
  const d2 = await pair.json();
  assert.ok(d2.device_id && d2.device_token && d2.device_label === '手机');

  // 设备 2 能写能读 ops
  const post = await call(env, `${base}/ops`, { method: 'POST', token: d2.device_token, body: { ops: [makeOp(1)] } });
  assert.equal(post.status, 200);
  assert.equal((await post.json()).accepted, 1);
  const get = await call(env, `${base}/ops`, { token: d2.device_token });
  const gj = await get.json();
  assert.equal(gj.ops.length, 1);
  assert.equal(gj.ops[0].device_id, d2.device_id);

  // 设备 1 吊销设备 2 后，设备 2 token 401，设备 1 仍可用
  const del = await call(env, `${base}/devices/${d2.device_id}`, { method: 'DELETE', token: v.device_token });
  assert.equal(del.status, 200);
  assert.equal((await del.json()).ok, true);
  assert.equal((await call(env, `${base}/head`, { token: d2.device_token })).status, 401);
  assert.equal((await call(env, `${base}/head`, { token: v.device_token })).status, 200);

  // 吊销最后一个剩余有效设备返回 would_lock_out 且 DB 不变
  const lock = await call(env, `${base}/devices/${v.device_id}`, { method: 'DELETE', token: v.device_token });
  assert.equal(lock.status, 400);
  assert.equal((await lock.json()).error, 'would_lock_out');
  const activeCnt = db.raw.prepare('SELECT COUNT(*) AS c FROM syn_devices WHERE vault_id = ? AND revoked = 0').get(v.vault_id).c;
  assert.equal(Number(activeCnt), 1);

  // 再配设备 3，设备 3 自吊销（仍有设备 1）允许；随后设备 1 自吊销（剩 0）拒绝
  const d3 = await (await call(env, `${base}/devices`, { method: 'POST', token: v.device_token, body: {} })).json();
  const selfOk = await call(env, `${base}/devices/${d3.device_id}`, { method: 'DELETE', token: d3.device_token });
  assert.equal(selfOk.status, 200);
  assert.equal((await call(env, `${base}/head`, { token: d3.device_token })).status, 401);
  assert.equal((await call(env, `${base}/head`, { token: v.device_token })).status, 200);
});

test('原子 seq、重试幂等、混合去重、并发 20x10 与整批回滚', async () => {
  const db = createTestD1();
  const env = { SYNC_DB: db };
  const v = await createVault(env);
  const url = `/v2/vaults/${v.vault_id}/ops`;

  // 50 条写入
  const batch50 = Array.from({ length: 50 }, (_, i) => makeOp(i, 'a'));
  const r1 = await call(env, url, { method: 'POST', token: v.device_token, body: { ops: batch50 } });
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { ok: true, accepted: 50, duplicated: 0, latest_seq: 50 });

  // 原样重发
  const r2 = await call(env, url, { method: 'POST', token: v.device_token, body: { ops: batch50 } });
  assert.deepEqual(await r2.json(), { ok: true, accepted: 0, duplicated: 50, latest_seq: 50 });
  assert.equal(countOps(db, v.vault_id), 50);

  // 混合 30 条已发 + 20 条新 op
  const mixed = [...batch50.slice(0, 30), ...Array.from({ length: 20 }, (_, i) => makeOp(100 + i, 'b'))];
  const r3 = await call(env, url, { method: 'POST', token: v.device_token, body: { ops: mixed } });
  assert.deepEqual(await r3.json(), { ok: true, accepted: 20, duplicated: 30, latest_seq: 70 });
  assert.equal(countOps(db, v.vault_id), 70);
  const seqsAfterMixed = db.raw.prepare('SELECT seq FROM syn_ops WHERE vault_id = ? ORDER BY seq').all(v.vault_id).map((r) => r.seq);
  assert.deepEqual(seqsAfterMixed, Array.from({ length: 70 }, (_, i) => i + 1));

  // 20 个并发批（每批 10 条）交错写入
  const batches = Array.from({ length: 20 }, (_, b) =>
    call(env, url, { method: 'POST', token: v.device_token, body: { ops: Array.from({ length: 10 }, (_, i) => makeOp(b * 10 + i, `c${b}`)) } })
  );
  const results = await Promise.all(batches);
  for (const r of results) {
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.accepted, 10);
    assert.equal(j.duplicated, 0);
  }
  assert.equal(countOps(db, v.vault_id), 270);
  const allSeqs = db.raw.prepare('SELECT seq FROM syn_ops WHERE vault_id = ? ORDER BY seq').all(v.vault_id).map((r) => r.seq);
  assert.deepEqual(allSeqs, Array.from({ length: 270 }, (_, i) => i + 1));
  const headAfter = await (await call(env, `/v2/vaults/${v.vault_id}/head`, { token: v.device_token })).json();
  assert.equal(headAfter.latest_seq, 270);
  assert.ok(headAfter.updated_at);

  // 模拟首次 batch 抛 UNIQUE(vault_id, seq) 错误 -> 自动重试一次成功且不重复
  let failOnce = true;
  const origBatch = db.batch.bind(db);
  db.batch = async (stmts) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('UNIQUE constraint failed: syn_ops.vault_id, syn_ops.seq');
    }
    return origBatch(stmts);
  };
  const retryOps = Array.from({ length: 5 }, (_, i) => makeOp(i, 'retry'));
  const rRetry = await call(env, url, { method: 'POST', token: v.device_token, body: { ops: retryOps } });
  assert.equal(rRetry.status, 200);
  assert.deepEqual(await rRetry.json(), { ok: true, accepted: 5, duplicated: 0, latest_seq: 275 });
  assert.equal(countOps(db, v.vault_id), 275);

  // 第 50 条字段非法（kind 非白名单）-> 400 且前 49 条也不入库
  const badBatch = Array.from({ length: 50 }, (_, i) => makeOp(i, 'invalid'));
  badBatch[49].kind = 'hack';
  const rBad = await call(env, url, { method: 'POST', token: v.device_token, body: { ops: badBatch } });
  assert.equal(rBad.status, 400);
  assert.equal(countOps(db, v.vault_id), 275);

  // 超过 200 或 0 条 -> 400
  assert.equal((await call(env, url, { method: 'POST', token: v.device_token, body: { ops: [] } })).status, 400);
  assert.equal((await call(env, url, { method: 'POST', token: v.device_token, body: { ops: Array.from({ length: 201 }, (_, i) => makeOp(i, 'over')) } })).status, 400);

  // 第 50 条触发数据库约束异常（触发器 RAISE ABORT）-> 整批回滚，前 49 条不入库、latest_seq 不变
  db.exec(`CREATE TRIGGER fail_op_insert BEFORE INSERT ON syn_ops WHEN NEW.op_id = 'TRIGGER_FAIL' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
  const sqlFailBatch = Array.from({ length: 50 }, (_, i) => makeOp(i, 'trig'));
  sqlFailBatch[49].op_id = 'TRIGGER_FAIL';
  const rSqlFail = await call(env, url, { method: 'POST', token: v.device_token, body: { ops: sqlFailBatch } });
  assert.equal(rSqlFail.status, 500);
  assert.equal(countOps(db, v.vault_id), 275);
  assert.equal((await (await call(env, `/v2/vaults/${v.vault_id}/head`, { token: v.device_token })).json()).latest_seq, 275);
});

test('ops 分页边界、密文原样往返与检查点存取校验', async () => {
  const db = createTestD1();
  const env = { SYNC_DB: db };
  const v = await createVault(env);
  const base = `/v2/vaults/${v.vault_id}`;

  const payloads = Array.from({ length: 23 }, (_, i) => b64url(`binary-cipher-${i}-` + 'x'.repeat(30)));
  const ops = payloads.map((p, i) => ({ ...makeOp(i, 'pg'), payload_enc: p, entity_type: 'kv_field', entity_id: `custom_navs|fund:000001|2026-01-${String(i + 1).padStart(2, '0')}` }));
  const pr = await call(env, `${base}/ops`, { method: 'POST', token: v.device_token, body: { ops } });
  assert.equal((await pr.json()).accepted, 23);

  const collected = [];
  let since = 0;
  while (true) {
    const page = await (await call(env, `${base}/ops?since_seq=${since}&limit=7`, { token: v.device_token })).json();
    for (const item of page.ops) {
      assert.equal(item.seq, since + 1);
      assert.equal(item.payload_enc, payloads[item.seq - 1]);
      assert.equal(item.entity_type, 'kv_field');
      assert.equal('fields' in item, false);
      collected.push(item.seq);
      since = item.seq;
    }
    assert.equal(page.latest_seq, 23);
    if (!page.has_more) break;
  }
  assert.deepEqual(collected, Array.from({ length: 23 }, (_, i) => i + 1));

  // limit 上限 500
  const capped = await (await call(env, `${base}/ops?limit=9999`, { token: v.device_token })).json();
  assert.equal(capped.ops.length, 23);

  // checkpoint GET 空库
  const emptyCp = await (await call(env, `${base}/checkpoint`, { token: v.device_token })).json();
  assert.equal(emptyCp.upto_seq, 0);
  assert.equal(emptyCp.payload_enc, null);

  // checkpoint PUT/GET 往返与 upto_seq 更新
  const cpPayload = b64url('compressed-checkpoint-ciphertext-' + 'z'.repeat(100));
  const putCp = await call(env, `${base}/checkpoint`, { method: 'PUT', token: v.device_token, body: { upto_seq: 23, payload_enc: cpPayload } });
  assert.equal(putCp.status, 200);
  assert.deepEqual(await putCp.json(), { ok: true, upto_seq: 23 });
  const getCp = await (await call(env, `${base}/checkpoint`, { token: v.device_token })).json();
  assert.equal(getCp.upto_seq, 23);
  assert.equal(getCp.payload_enc, cpPayload);

  const putCp2 = await call(env, `${base}/checkpoint`, { method: 'PUT', token: v.device_token, body: { upto_seq: 30, payload_enc: cpPayload } });
  assert.equal(putCp2.status, 200);
  assert.equal((await (await call(env, `${base}/checkpoint`, { token: v.device_token })).json()).upto_seq, 30);

  // 超限 413
  const tooBig = await call(env, `${base}/checkpoint`, { method: 'PUT', token: v.device_token, body: { upto_seq: 1, payload_enc: 'A'.repeat(1800001) } });
  assert.equal(tooBig.status, 413);
  assert.equal((await tooBig.json()).error, 'too_large');

  // 非法信封 / 非法 base64url -> 400，且原数据不被覆盖
  for (const bad of [
    { upto_seq: -1, payload_enc: cpPayload },
    { upto_seq: 1.5, payload_enc: cpPayload },
    { upto_seq: 5, payload_enc: 'not valid base64!!!' },
    { upto_seq: 5, payload_enc: '' },
  ]) {
    assert.equal((await call(env, `${base}/checkpoint`, { method: 'PUT', token: v.device_token, body: bad })).status, 400);
  }
  assert.equal((await (await call(env, `${base}/checkpoint`, { token: v.device_token })).json()).upto_seq, 30);
});

test('公开代码订阅队列：校验、upsert 计数、IP 日限额、队列排序与 ack', async () => {
  const db = createTestD1();
  const env = { SYNC_DB: db };
  const rowCount = () => Number(db.raw.prepare('SELECT COUNT(*) AS c FROM syn_code_requests').get().c);

  // 合法入队（code 转大写）+ 重复点击累加 request_count 只有 1 行
  const s1 = await call(env, '/api/subscribe-code', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '1.1.1.1' },
    body: { items: [{ code: 'abc001', provider_hint: 'fund' }, { code: 'XYZ002' }] },
  });
  assert.equal(s1.status, 200);
  assert.deepEqual(await s1.json(), { ok: true, queued: 2 });
  const s2 = await call(env, '/api/subscribe-code', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '1.1.1.1' },
    body: { items: [{ code: 'ABC001', provider_hint: 'fund' }] },
  });
  assert.equal(s2.status, 200);
  assert.equal(rowCount(), 2);
  const rFund = db.raw.prepare('SELECT code, provider_hint, request_count, resolved_at FROM syn_code_requests WHERE code = ? AND provider_hint = ?').get('ABC001', 'fund');
  assert.equal(rFund.code, 'ABC001');
  assert.equal(Number(rFund.request_count), 2);
  const rDefault = db.raw.prepare('SELECT provider_hint FROM syn_code_requests WHERE code = ?').get('XYZ002');
  assert.equal(rDefault.provider_hint, '');

  // 非法 code / 非法 provider_hint / 超长 items -> 400 且 DB 行数不变
  for (const items of [
    [{ code: 'AB 01' }],
    [{ code: '基金001' }],
    [{ code: 'AB/01' }],
    [{ code: "' OR 1=1 --" }],
    [{ code: 'A' }],
    [{ code: 'A'.repeat(25) }],
    [{ code: 'AB01', provider_hint: 'evil' }],
    Array.from({ length: 51 }, (_, i) => ({ code: 'C' + String(i).padStart(4, '0') })),
    [],
  ]) {
    const res = await call(env, '/api/subscribe-code', { method: 'POST', headers: { 'CF-Connecting-IP': '2.2.2.2' }, body: { items } });
    assert.equal(res.status, 400);
  }
  assert.equal(rowCount(), 2);

  // 同 IP 每日 ≤200 个代码，超限 429 且超出部分未写入代码表；不同 IP 独立计数
  let totalAcceptedByApi = 0;
  for (let k = 0; k < 4; k++) {
    const items = Array.from({ length: 50 }, (_, i) => ({ code: `F${String(k * 50 + i).padStart(5, '0')}` }));
    const r = await call(env, '/api/subscribe-code', { method: 'POST', headers: { 'CF-Connecting-IP': '3.3.3.3' }, body: { items } });
    assert.equal(r.status, 200);
    totalAcceptedByApi += 50;
  }
  const over = await call(env, '/api/subscribe-code', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '3.3.3.3' },
    body: { items: [{ code: 'ZZ9999' }] },
  });
  assert.equal(over.status, 429);
  assert.equal((await over.json()).error, 'rate_limited');
  assert.equal(rowCount(), 2 + 200);
  assert.equal(totalAcceptedByApi, 200);

  // 不同 IP 独立
  const otherIp = await call(env, '/api/subscribe-code', { method: 'POST', headers: { 'CF-Connecting-IP': '4.4.4.4' }, body: { items: [{ code: 'ZZ9999', provider_hint: 'icbc' }] } });
  assert.equal(otherIp.status, 200);

  // 队列排序：未 resolved 优先，再按 request_count DESC；ack 后 resolved_at 非空排到后面
  // 让 ZZ9999(icbc) 的 request_count 高于 ABC001 之外的项目，但 ABC001(2) 与 ZZ9999(1) 验证排序
  const q1 = await (await call(env, '/api/subscribe-queue?limit=500')).json();
  assert.equal(typeof q1.server_time, 'string');
  assert.ok(q1.items.length >= 3);
  assert.equal(q1.items[0].code, 'ABC001'); // request_count=2 最高且未 resolved
  assert.ok(q1.items.every((it) => !('resolved_at' in it)));
  const zzIndexBefore = q1.items.findIndex((x) => x.code === 'ZZ9999' && x.provider_hint === 'icbc');
  assert.ok(zzIndexBefore > 0);

  // ack 校验与批量标记
  assert.equal((await call(env, '/api/subscribe-queue/ack', { method: 'POST', body: { codes: [] } })).status, 400);
  assert.equal((await call(env, '/api/subscribe-queue/ack', { method: 'POST', body: { codes: [{ code: 'bad code' }] } })).status, 400);
  const ackRes = await call(env, '/api/subscribe-queue/ack', {
    method: 'POST',
    body: { codes: [{ code: 'abc001', provider_hint: 'fund' }, { code: 'ZZ9999', provider_hint: 'icbc' }] },
  });
  assert.equal(ackRes.status, 200);
  assert.deepEqual(await ackRes.json(), { ok: true, updated: 2 });
  const dbRow = db.raw.prepare('SELECT resolved_at FROM syn_code_requests WHERE code = ?').get('ABC001');
  assert.ok(dbRow.resolved_at);

  // 用户重新订阅会把 resolved_at 置回 NULL，重新进入未处理队列
  await call(env, '/api/subscribe-code', { method: 'POST', headers: { 'CF-Connecting-IP': '5.5.5.5' }, body: { items: [{ code: 'ABC001', provider_hint: 'fund' }] } });
  assert.equal(db.raw.prepare('SELECT resolved_at FROM syn_code_requests WHERE code = ?').get('ABC001').resolved_at, null);

  const q2 = await (await call(env, '/api/subscribe-queue?limit=500')).json();
  const resolvedIdx = q2.items.findIndex((x) => x.code === 'ZZ9999' && x.provider_hint === 'icbc');
  const unresolvedLastIdx = q2.items.reduce((acc, x, idx) => (db.raw.prepare('SELECT resolved_at FROM syn_code_requests WHERE code = ? AND provider_hint = ?').get(x.code, x.provider_hint).resolved_at ? acc : idx), -1);
  assert.ok(resolvedIdx > unresolvedLastIdx, '已 ack 的项目排在所有未处理项目之后');
});

test('POST /v2/vaults 每 IP 每分钟限速 ≤5 与 wrangler 配置断言', async () => {
  const db = createTestD1();
  const env = { SYNC_DB: db };
  const ip = '198.51.100.77';
  for (let i = 0; i < 5; i++) {
    const r = await call(env, '/v2/vaults', { method: 'POST', body: {}, headers: { 'CF-Connecting-IP': ip } });
    assert.equal(r.status, 200);
  }
  const sixth = await call(env, '/v2/vaults', { method: 'POST', body: {}, headers: { 'CF-Connecting-IP': ip } });
  assert.equal(sixth.status, 429);
  assert.equal((await sixth.json()).error, 'rate_limited');
  // 其他 IP 不受限
  assert.equal((await call(env, '/v2/vaults', { method: 'POST', body: {}, headers: { 'CF-Connecting-IP': '198.51.100.78' } })).status, 200);

  const toml = readFileSync(new URL('../../pages-sync/wrangler.toml', import.meta.url), 'utf8');
  assert.match(toml, /binding\s*=\s*"SYNC_DB"/);
  assert.match(toml, /database_name\s*=\s*"navpulse-sync-v2"/);
  assert.match(toml, /f8a24e26-7590-42bb-b265-814b2c56e93e/);
  assert.match(toml, /binding\s*=\s*"OPS_DB"/);
  assert.match(toml, /database_name\s*=\s*"navpulse-sync-ops"/);
  assert.match(toml, /binding\s*=\s*"VAULT"/);
  assert.match(toml, /pages_build_output_dir\s*=\s*"public"/);
});

test('同步账本走独立 OPS_DB，订阅队列仍走共享 SYNC_DB', async () => {
  const shared = createTestD1();
  const ops = createTestD1();
  const env = { SYNC_DB: shared, OPS_DB: ops };
  const v = await createVault(env);
  const base = `/v2/vaults/${v.vault_id}`;
  const post = await call(env, `${base}/ops`, { method: 'POST', token: v.device_token, body: { ops: [makeOp(1)] } });
  assert.equal(post.status, 200);
  assert.equal((await post.json()).accepted, 1);
  assert.equal(ops.raw.prepare('SELECT COUNT(*) AS c FROM syn_ops').get().c, 1, 'ops 写入 OPS_DB');
  assert.equal(shared.raw.prepare('SELECT COUNT(*) AS c FROM syn_ops').get().c, 0, '采集库不承载同步 ops');
  assert.equal(ops.raw.prepare('SELECT COUNT(*) AS c FROM syn_vaults').get().c, 1, 'vault 写入 OPS_DB');
  assert.equal(shared.raw.prepare('SELECT COUNT(*) AS c FROM syn_vaults').get().c, 0, '采集库不承载同步 vault');
  const sub = await call(env, '/api/subscribe-code', {
    method: 'POST',
    body: { items: [{ code: '21GS2637', provider_hint: 'icbc' }] },
    headers: { 'CF-Connecting-IP': '198.51.100.91' },
  });
  assert.equal(sub.status, 200);
  assert.equal(shared.raw.prepare('SELECT COUNT(*) AS c FROM syn_code_requests').get().c, 1, '订阅队列仍写 SYNC_DB 供采集器消费');
});

test('D1 当日写配额触顶时 /ops 走 KV 应急队列，解冻后自动回写 D1', async () => {
  const db = createTestD1();
  const kv = createMockKV();
  const env = { SYNC_DB: db, OPS_DB: db, SHARDS_KV: kv };
  const v = await createVault(env);
  const base = `/v2/vaults/${v.vault_id}`;
  const origBatch = db.batch.bind(db);
  db.batch = async () => { throw new Error("D1_ERROR: Your account has exceeded D1's free tier daily row write limit [code: 7500]"); };

  const op1 = makeOp(1);
  const post = await call(env, `${base}/ops`, { method: 'POST', token: v.device_token, body: { ops: [op1] } });
  assert.equal(post.status, 200);
  const pj = await post.json();
  assert.equal(pj.kv_deferred, true);
  assert.ok(pj.kv_op_ids.includes(op1.op_id));
  const get = await call(env, `${base}/ops`, { token: v.device_token });
  const gj = await get.json();
  assert.equal(gj.ops.length, 1, 'GET /ops 能读到 KV 应急队列中的操作');
  assert.equal(gj.ops[0].op_id, op1.op_id);
  const head = await (await call(env, `${base}/head`, { token: v.device_token })).json();
  assert.equal(head.latest_seq, gj.latest_seq, 'head 包含应急队列最新 seq');

  // 解冻后恢复 D1 写入：下一次 POST 自动回写并清理 KV
  db.batch = origBatch;
  const op2 = makeOp(2);
  const post2 = await call(env, `${base}/ops`, { method: 'POST', token: v.device_token, body: { ops: [op2] } });
  assert.equal(post2.status, 200);
  assert.equal((await post2.json()).kv_deferred, undefined);
  assert.equal(kv.map.size, 0, 'KV 应急队列已清空');
  const get2 = await (await call(env, `${base}/ops`, { token: v.device_token })).json();
  assert.equal(get2.ops.length, 2, 'D1 中包含回写与新增操作');
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS c FROM syn_ops').get().c, 2);
});

test('PUT /checkpoint compact=true 裁剪旧操作并保留 MAX(seq) 连续递增与单调 CAS 保护', async () => {
  const db = createTestD1();
  const env = { SYNC_DB: db, OPS_DB: db };
  const v = await createVault(env);
  const base = `/v2/vaults/${v.vault_id}`;
  // 写入 80 条历史操作
  const ops = Array.from({ length: 80 }, (_, i) => makeOp(i + 1));
  const post = await call(env, `${base}/ops`, { method: 'POST', token: v.device_token, body: { ops } });
  assert.equal(post.status, 200);
  assert.equal((await post.json()).latest_seq, 80);

  // 压缩至 80，保留最近 50 条热尾（删除 1..30）
  const cp = await call(env, `${base}/checkpoint`, {
    method: 'PUT',
    token: v.device_token,
    body: { upto_seq: 80, payload_enc: 'c25hcA', compact: true, keep_tail: 50 },
  });
  assert.equal(cp.status, 200);
  const cpj = await cp.json();
  assert.equal(cpj.ok, true);
  assert.equal(cpj.upto_seq, 80);
  assert.equal(cpj.compacted_deleted, 30);

  // head 返回最新 seq=80、min_op_seq=31、checkpoint_seq=80
  const head = await (await call(env, `${base}/head`, { token: v.device_token })).json();
  assert.equal(head.latest_seq, 80);
  assert.equal(head.min_op_seq, 31);
  assert.equal(head.checkpoint_seq, 80);

  // 旧设备企图用更小 upto_seq=40 覆盖检查点必须被 409 拒绝
  const stale = await call(env, `${base}/checkpoint`, {
    method: 'PUT',
    token: v.device_token,
    body: { upto_seq: 40, payload_enc: 'b2xk', compact: true },
  });
  assert.equal(stale.status, 409);

  // 压缩后继续追加新操作，seq 必须从 81 连续递增
  const post2 = await call(env, `${base}/ops`, { method: 'POST', token: v.device_token, body: { ops: [makeOp(81)] } });
  assert.equal(post2.status, 200);
  assert.equal((await post2.json()).latest_seq, 81);
});
