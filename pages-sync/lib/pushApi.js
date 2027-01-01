// Pages Function Web Push 订阅/退订/测试推送 API（D1 持久化订阅与 VAPID 密钥，自动初始化幂等表与密钥）
import { generateVapidKeyPair, sendWebPush } from './webpush.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, CORS) });
}

let _schemaPromise = null;
function ensureSchema(env) {
  if (_schemaPromise) return _schemaPromise;
  _schemaPromise = (async () => {
    await env.SYNC_DB.batch([
      env.SYNC_DB.prepare('CREATE TABLE IF NOT EXISTS pub_config (k TEXT PRIMARY KEY, v TEXT, updated_at TEXT)'),
      env.SYNC_DB.prepare('CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, codes_json TEXT NOT NULL DEFAULT \'[]\', seen_json TEXT NOT NULL DEFAULT \'{}\', created_at TEXT, updated_at TEXT)'),
      env.SYNC_DB.prepare('CREATE INDEX IF NOT EXISTS idx_push_subs_updated ON push_subs(updated_at)'),
    ]);
  })();
  return _schemaPromise;
}

export async function getVapidKeys(env) {
  await ensureSchema(env);
  const row = await env.SYNC_DB.prepare('SELECT v FROM pub_config WHERE k = ?').bind('vapid').first();
  if (row && row.v) {
    try { return JSON.parse(row.v); } catch (e) {}
  }
  const kp = await generateVapidKeyPair();
  const jsonStr = JSON.stringify(kp);
  // 并发首次初始化防覆盖：仅当不存在时插入，随后统一读回数据库实际保存的密钥，避免两台设备拿到不同 VAPID 公钥
  await env.SYNC_DB.prepare('INSERT INTO pub_config (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO NOTHING')
    .bind('vapid', jsonStr, new Date().toISOString()).run();
  const saved = await env.SYNC_DB.prepare('SELECT v FROM pub_config WHERE k = ?').bind('vapid').first();
  if (saved && saved.v) {
    try { return JSON.parse(saved.v); } catch (e) {}
  }
  return kp;
}

export async function handlePushApi(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const url = new URL(request.url);
  const path = url.pathname;
  if (!env.SYNC_DB) return json({ error: 'db_not_bound', message: '同步数据库未绑定' }, 503);

  if (path === '/api/push/vapid-public-key' && request.method === 'GET') {
    try {
      const kp = await getVapidKeys(env);
      return json({ public_key: kp.publicKey });
    } catch (e) { return json({ error: 'vapid_error', message: String(e.message || e) }, 500); }
  }

  if (path === '/api/push/subscribe' && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: 'bad_json' }, 400); }
    const sub = body && body.subscription;
    if (!sub || typeof sub.endpoint !== 'string' || sub.endpoint.length > 1200 || !/^https:\/\//.test(sub.endpoint)) return json({ error: 'invalid_subscription' }, 400);
    const keys = sub.keys || {};
    if (!keys.p256dh || !keys.auth || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') return json({ error: 'missing_keys' }, 400);
    const codes = Array.isArray(body.codes) ? body.codes.slice(0, 100).map((c) => ({
      code: String((c && c.code) || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 24),
      provider: String((c && c.provider) || '').slice(0, 12),
    })).filter((c) => c.code.length >= 2) : [];
    await ensureSchema(env);
    const now = new Date().toISOString();
    // 首次订阅先记录当前已知归属日基线（避免订阅瞬间给所有产品群发一遍历史提醒）：由 notifier 首轮补齐 seen_json
    await env.SYNC_DB.prepare(
      'INSERT INTO push_subs (endpoint, p256dh, auth, codes_json, seen_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, codes_json = excluded.codes_json, updated_at = excluded.updated_at'
    ).bind(sub.endpoint, keys.p256dh, keys.auth, JSON.stringify(codes), '{}', now, now).run();
    return json({ ok: true, subscribed_codes: codes.length });
  }

  if (path === '/api/push/unsubscribe' && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: 'bad_json' }, 400); }
    const ep = String((body && body.endpoint) || '');
    if (ep) {
      await ensureSchema(env);
      await env.SYNC_DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(ep).run();
    }
    return json({ ok: true });
  }

  if (path === '/api/push/test' && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: 'bad_json' }, 400); }
    const sub = body && body.subscription;
    if (!sub || !sub.endpoint) return json({ error: 'invalid_subscription' }, 400);
    try {
      const kp = await getVapidKeys(env);
      const r = await sendWebPush(sub, { title: '份额观测台测试通知', body: '净值提醒通道已打通：晚间披露新净值时会这样通知你。', url: './#/today', tag: 'navpulse-test' }, kp.publicKey, kp.privateJwk);
      if (!r.ok) return json({ error: 'push_rejected', status: r.status }, 502);
      return json({ ok: true, status: r.status });
    } catch (e) { return json({ error: 'push_error', message: String(e.message || e) }, 500); }
  }

  return json({ error: 'not_found' }, 404);
}
