import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { onRequest } from '../../pages-sync/functions/[[path]].js';
import { createTestD1 } from './d1-shim.mjs';

function ensureShardTable(db) {
  db.exec('CREATE TABLE IF NOT EXISTS pub_shards (path TEXT PRIMARY KEY, bytes BLOB, sha256 TEXT, byte_len INTEGER)');
}

function call(env, path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  let body;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const request = new Request('https://navpulse-test.local' + path, { method: opts.method || 'GET', headers, body });
  return onRequest({ request, env, waitUntil() {} });
}

test('/shards/* 解压 D1 pub_shards 中的 gzip BLOB 返回纯 JSON、ETag/304 与路径安全', async () => {
  const db = createTestD1();
  ensureShardTable(db);
  const env = { SYNC_DB: db };

  const payload = JSON.stringify({ schema: 2, generated_at: '2026-12-31T16:00:00Z', items: [1, 2, 3] });
  const gz = gzipSync(Buffer.from(payload));
  const ab = gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength);
  const sha = 'deadbeef0123456789abcdef';
  await db.prepare('INSERT INTO pub_shards (path, bytes, sha256, byte_len) VALUES (?, ?, ?, ?)')
    .bind('manifest.json', ab, sha, gz.byteLength).run();

  const res = await call(env, '/shards/manifest.json');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Encoding'), null, '不应手动输出 Content-Encoding 头以免被 Pages 边缘剥离头后留下裸 gzip');
  assert.equal(res.headers.get('ETag'), `"${sha}"`);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.toString('utf8'), payload, '返回内容应为解压后的 UTF-8 JSON 字符串');

  // ETag 命中返回 304
  const notMod = await call(env, '/shards/manifest.json', { headers: { 'If-None-Match': `"${sha}"` } });
  assert.equal(notMod.status, 304);
  assert.equal(notMod.headers.get('ETag'), `"${sha}"`);

  // 不存在的分片 404；路径穿越 400；无效路径参数 400
  assert.equal((await call(env, '/shards/missing.json')).status, 404);
  assert.equal((await call(env, '/shards/..%2Fsecret.json')).status, 400);
  assert.equal((await call(env, '/shards/')).status, 400);

  // 未绑定 D1 时 503
  const noDb = await call({}, '/shards/manifest.json');
  assert.equal(noDb.status, 503);
});

test('/api/push/* VAPID 密钥幂等、订阅 upsert 与退订删除（含全新 D1 实例）', async () => {
  const db = createTestD1();
  const env = { SYNC_DB: db };

  // 创建接口：VAPID 公钥两次获取一致（幂等）
  const r1 = await call(env, '/api/push/vapid-public-key');
  assert.equal(r1.status, 200);
  const k1 = (await r1.json()).public_key;
  assert.ok(typeof k1 === 'string' && k1.length > 50);
  const r2 = await call(env, '/api/push/vapid-public-key');
  assert.equal((await r2.json()).public_key, k1);

  // 即便 pushApi 模块级 _schemaPromise 已缓存，换一个全新 D1 库（schema_d1.sql 已含表）也能正常工作
  const db2 = createTestD1();
  const env2 = { SYNC_DB: db2 };
  const r3 = await call(env2, '/api/push/vapid-public-key');
  assert.equal(r3.status, 200);

  const subBody = {
    subscription: { endpoint: 'https://push.example.com/ep-123', keys: { p256dh: 'p256dh-key-1', auth: 'auth-secret-1' } },
    codes: [{ code: 'abc001', provider: 'fund' }, { code: 'BAD!!CODE', provider: 'icbc' }],
  };
  const s1 = await call(env, '/api/push/subscribe', { method: 'POST', body: subBody });
  assert.equal(s1.status, 200);
  assert.deepEqual(await s1.json(), { ok: true, subscribed_codes: 2 });
  let rows = db.raw.prepare('SELECT endpoint, p256dh, auth, codes_json FROM push_subs').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].p256dh, 'p256dh-key-1');
  assert.match(rows[0].codes_json, /abc001/);

  // 同 endpoint 再次订阅走 ON CONFLICT(endpoint) DO UPDATE：不新增行，更新 keys 与 codes
  const s2 = await call(env, '/api/push/subscribe', {
    method: 'POST',
    body: { subscription: { endpoint: 'https://push.example.com/ep-123', keys: { p256dh: 'p256dh-key-2', auth: 'auth-secret-2' } }, codes: [] },
  });
  assert.equal(s2.status, 200);
  rows = db.raw.prepare('SELECT p256dh, codes_json FROM push_subs').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].p256dh, 'p256dh-key-2');
  assert.equal(rows[0].codes_json, '[]');

  // 非法订阅 400
  const badSub = await call(env, '/api/push/subscribe', { method: 'POST', body: { subscription: { endpoint: 'http://insecure.local/x' } } });
  assert.equal(badSub.status, 400);

  // 退订删除记录
  const un = await call(env, '/api/push/unsubscribe', { method: 'POST', body: { endpoint: 'https://push.example.com/ep-123' } });
  assert.equal(un.status, 200);
  assert.equal((await un.json()).ok, true);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS c FROM push_subs').get().c, 0);

  // 未知 push 子路由 404
  assert.equal((await call(env, '/api/push/nope')).status, 404);
});

test('/collector-api/* 服务绑定转发、管理员鉴权防滥用与未绑定降级', async () => {
  const seen = [];
  const env = {
    COLLECTOR_ADMIN_TOKEN: 'admin-secret',
    COLLECTOR_INTERNAL_TOKEN: 'internal-secret',
    COLLECTOR: {
      async fetch(req) {
        seen.push({ url: req.url, method: req.method });
        return new Response(JSON.stringify({
          path: new URL(req.url).pathname,
          body: await req.text(),
          token: req.headers.get('X-Custom'),
          internalToken: req.headers.get('X-Internal-Token'),
          adminForwarded: req.headers.has('X-Admin-Token'),
        }), {
          status: 202,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  };

  // 公开 GET 健康检查直接放行并注入内部令牌
  const pubHealth = await call(env, '/collector-api/collector/health');
  assert.equal(pubHealth.status, 202);
  const ph = await pubHealth.json();
  assert.equal(ph.path, '/collector/health');
  assert.equal(ph.internalToken, 'internal-secret');

  // 未带管理员令牌的写触发/POST 一律 403 不转发
  const blocked = await call(env, '/collector-api/collector/kick', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: { kind: 'bootstrap_seed' },
  });
  assert.equal(blocked.status, 403);
  const resPost = await call(env, '/collector-api/status?fresh=1', {
    method: 'POST', headers: { 'X-Custom': 'abc' }, body: { hello: 'world' },
  });
  assert.equal(resPost.status, 403);
  assert.equal(seen.length, 1, 'blocked requests must not reach collector');

  // 携带正确管理员令牌后放行，且不向内部泄露管理员令牌、防伪造 X-Internal-Token
  const res = await call(env, '/collector-api/status?fresh=1', {
    method: 'POST',
    headers: { 'X-Custom': 'abc', 'X-Admin-Token': 'admin-secret', 'X-Internal-Token': 'spoofed' },
    body: { hello: 'world' },
  });
  assert.equal(res.status, 202);
  const j = await res.json();
  assert.equal(j.path, '/collector/status');
  assert.equal(j.body, '{"hello":"world"}');
  assert.equal(j.token, 'abc');
  assert.equal(j.internalToken, 'internal-secret');
  assert.equal(j.adminForwarded, false);
  assert.equal(seen[1].url, 'https://internal.local/collector/status?fresh=1');
  assert.equal(seen[1].method, 'POST');

  // OPTIONS 预检直接 204 带 CORS，不转发
  const opt = await call(env, '/collector-api/status', { method: 'OPTIONS' });
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(seen.length, 2);

  // 未配置 COLLECTOR 返回 503 collector_not_bound 不崩溃
  const unbound = await call({}, '/collector-api/status');
  assert.equal(unbound.status, 503);
  assert.equal((await unbound.json()).error, 'collector_not_bound');
});
