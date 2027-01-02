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

const DEFAULT_DIGEST_PRIMARY = 'https://navpulse-market.pages.dev/push-digest.json';
const DEFAULT_DIGEST_FALLBACK = 'https://liujunchao-nju.github.io/navpulse/data/shards/push-digest.json';

function todayBeijingIso() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  return now.toISOString().slice(0, 10);
}

function providerKeyOf(item) {
  const code = String((item && item.code) || '');
  const p = String((item && item.provider) || '');
  if (!code) return '';
  if (p === 'fund') return 'fund:' + code;
  if (p === 'icbc' || p === 'ccb' || p === 'cmb' || p === 'bocwm') return p + ':' + code;
  if (p === 'tencent') return 'tencent:' + code;
  return '';
}

async function fetchStaticDigest(urls) {
  for (const url of urls) {
    if (!url) continue;
    try {
      const r = await fetch(url + (url.includes('?') ? '&' : '?') + 't=' + Date.now(), {
        headers: { 'User-Agent': 'NavPulse-Notifier/2.0' },
      });
      if (!r.ok) continue;
      const j = await r.json();
      if (j && j.items && typeof j.items === 'object') {
        return { source: url, items: j.items, alerts: Array.isArray(j.alerts) ? j.alerts : [] };
      }
    } catch (_e) {}
  }
  return null;
}

async function fetchD1FallbackDigest(env, keys) {
  const items = {};
  for (let i = 0; i < keys.length; i += 45) {
    const slice = keys.slice(i, i + 45);
    const ph = slice.map(() => '?').join(',');
    const res = await env.SYNC_DB.prepare(`SELECT provider_key, item_json FROM col_cross_section WHERE provider_key IN (${ph})`).bind(...slice).all();
    for (const r of (res.results || [])) {
      try {
        const row = JSON.parse(r.item_json);
        const nd = String(row[5] || '');
        const valTag = row[7] !== null && row[7] !== undefined ? `w:${row[7]}` : `n:${row[6]}`;
        items[r.provider_key] = [nd, valTag, String(row[2] || r.provider_key)];
      } catch (_e) {}
    }
  }
  return items;
}

export async function runStaticMarketNotify(env, opts = {}) {
  if (!env || !env.SYNC_DB) return { skipped: 'db_not_bound' };
  const vapidRow = await env.SYNC_DB.prepare('SELECT v FROM pub_config WHERE k = ?').bind('vapid').first();
  const vapid = vapidRow && vapidRow.v ? JSON.parse(vapidRow.v) : null;
  if (!vapid) return { skipped: 'no_vapid_key' };

  const today = todayBeijingIso();
  const limit = Math.max(1, Math.min(200, Number(opts.limit || 200)));
  const subsRes = await env.SYNC_DB.prepare(
    'SELECT endpoint, p256dh, auth, codes_json, seen_json FROM push_subs ORDER BY endpoint ASC LIMIT ?'
  ).bind(limit).all();
  const rows = subsRes.results || [];
  if (!rows.length) return { checked: 0, notified: 0, baselineSet: 0, cleaned: 0, source: 'none' };

  const urls = [
    opts.digestUrl || env.MARKET_DIGEST_URL || DEFAULT_DIGEST_PRIMARY,
    opts.fallbackDigestUrl || DEFAULT_DIGEST_FALLBACK,
  ];
  let digest = await fetchStaticDigest(urls);
  let digestSource = digest ? digest.source : '';
  let digestItems = digest ? digest.items : null;
  const digestAlerts = digest && Array.isArray(digest.alerts) ? digest.alerts : [];

  if (!digestItems && opts.allowD1Fallback) {
    const allKeys = new Set();
    for (const s of rows) {
      try {
        for (const c of JSON.parse(s.codes_json || '[]')) {
          const pk = providerKeyOf(c);
          if (pk) allKeys.add(pk);
        }
      } catch (_e) {}
    }
    if (allKeys.size) {
      digestItems = await fetchD1FallbackDigest(env, Array.from(allKeys));
      digestSource = 'd1_fallback';
    }
  }
  if (!digestItems) return { skipped: 'digest_unavailable', checked: rows.length, notified: 0 };

  let checked = 0, notified = 0, cleaned = 0, baselineSet = 0, written = 0;
  for (const s of rows) {
    checked++;
    let codes = [], seen = {};
    try { codes = JSON.parse(s.codes_json || '[]'); } catch (_e) {}
    try { seen = JSON.parse(s.seen_json || '{}'); } catch (_e) {}
    if (!codes.length) continue;

    const keyByPk = {};
    for (const c of codes) {
      const pk = providerKeyOf(c);
      if (pk) keyByPk[pk] = c.code;
    }
    const keys = Object.keys(keyByPk);
    if (!keys.length) continue;

    const nextSeen = Object.assign({}, seen);
    const updates = [];
    const isInitialBaseline = Object.keys(seen).length === 0;

    for (const pk of keys) {
      let entry = digestItems[pk];
      if (!entry && pk.startsWith('tencent:')) {
        const rawCode = pk.slice(8).toLowerCase();
        if (/^\d{6}$/.test(rawCode)) {
          entry = digestItems['tencent:sh' + rawCode] || digestItems['tencent:sz' + rawCode];
        }
      }
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const nd = String(entry[0] || '');
      const valTag = String(entry[1] || '');
      if (!nd || nd > today) continue;
      if (/^(n:(null|undefined|NaN|0)|w:(null|undefined|NaN))$/i.test(valTag)) continue;
      const prev = seen[pk];
      const prevNd = typeof prev === 'string' ? prev.split('|')[0] : '';
      if (prevNd && nd < prevNd) continue; // 备用源滞后时绝不倒退基线或误报新披露
      const sig = `${nd}|${valTag}`;
      nextSeen[pk] = sig;
      if (prev !== undefined && prev !== sig) {
        updates.push({ name: String(entry[2] || pk), nd, code: keyByPk[pk] });
      }
    }

    const prevSeenStr = String(s.seen_json || '{}');
    const nextSeenStr = JSON.stringify(nextSeen);
    const subObj = { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } };
    if (updates.length > 0) {
      // CAS 原子认领防回调与 Cron 并发重复推送；推送失败则回滚 seen_json 供下次重试
      if (nextSeenStr !== prevSeenStr) {
        const claim = await env.SYNC_DB.prepare(
          'UPDATE push_subs SET seen_json = ? WHERE endpoint = ? AND seen_json = ?'
        ).bind(nextSeenStr, s.endpoint, prevSeenStr).run();
        if (!claim || !claim.meta || Number(claim.meta.changes || 0) === 0) continue;
        written++;
      }
      const firstName = updates[0].name.slice(0, 14);
      const payload = {
        title: '您关注的产品有净值更新',
        body: `「${firstName}」${updates.length > 1 ? `等 ${updates.length} 只` : ''}已披露截至 ${updates[0].nd.slice(5)} 的新数据，点击查看昨日收益。`,
        url: './#/today',
        tag: 'navpulse-nav-' + Date.now().toString(36),
      };
      try {
        const r = await sendWebPush(subObj, payload, vapid.publicKey, vapid.privateJwk);
        if (r.gone) {
          await env.SYNC_DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(s.endpoint).run();
          cleaned++;
          continue;
        }
        if (r.ok) {
          notified++;
        } else if (nextSeenStr !== prevSeenStr) {
          await env.SYNC_DB.prepare('UPDATE push_subs SET seen_json = ? WHERE endpoint = ? AND seen_json = ?')
            .bind(prevSeenStr, s.endpoint, nextSeenStr).run();
        }
      } catch (_e) {
        if (nextSeenStr !== prevSeenStr) {
          try {
            await env.SYNC_DB.prepare('UPDATE push_subs SET seen_json = ? WHERE endpoint = ? AND seen_json = ?')
              .bind(prevSeenStr, s.endpoint, nextSeenStr).run();
          } catch (_e2) {}
        }
        continue;
      }
    } else {
      if (isInitialBaseline) baselineSet++;
      if (nextSeenStr !== prevSeenStr) {
        await env.SYNC_DB.prepare('UPDATE push_subs SET seen_json = ? WHERE endpoint = ?').bind(nextSeenStr, s.endpoint).run();
        written++;
      }
    }
  }

  // 数据源连续停更 / 异常主动告警（按来源独立 CAS 认领、24h 去重，全部失败自动回滚不吞冷却）
  let sysAlertsSent = 0;
  if (digestAlerts.length > 0 && rows.length > 0) {
    try {
      const nowMs = Date.now();
      const cooldownMs = 24 * 3600 * 1000;
      const cutoffIso = new Date(nowMs - cooldownMs).toISOString();
      const nowIso = new Date(nowMs).toISOString();
      const claimId = nowMs.toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      const claimedAlerts = [];
      for (const a of digestAlerts) {
        if (!a || !a.provider) continue;
        const cfgKey = 'sys_alert:' + String(a.provider).replace(/[^a-z0-9_]/gi, '').slice(0, 24);
        const claimVal = JSON.stringify({ as_of: a.as_of || '', sent_ms: nowMs, claim: claimId });
        const claimRes = await env.SYNC_DB.prepare(
          'INSERT INTO pub_config (k, v, updated_at) VALUES (?, ?, ?) ' +
          'ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at ' +
          'WHERE pub_config.updated_at IS NULL OR pub_config.updated_at <= ?'
        ).bind(cfgKey, claimVal, nowIso, cutoffIso).run();
        if (claimRes && claimRes.meta && Number(claimRes.meta.changes || 0) > 0) {
          claimedAlerts.push({ alert: a, cfgKey, claimVal });
        }
      }
      if (claimedAlerts.length > 0) {
        const names = claimedAlerts.map((x) => x.alert.label || x.alert.provider).join('、');
        const firstMsg = claimedAlerts[0].alert.message || `${names} 数据源采集异常`;
        const sysPayload = {
          title: 'NavPulse 数据源巡检告警',
          body: claimedAlerts.length > 1 ? `${names} 等 ${claimedAlerts.length} 个数据源异常或停更，请检查采集日志。` : firstMsg,
          url: './#/picker',
          tag: 'navpulse-sys-alert-' + today,
        };
        for (const s of rows) {
          try {
            const r = await sendWebPush({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, sysPayload, vapid.publicKey, vapid.privateJwk);
            if (r && r.gone) {
              await env.SYNC_DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(s.endpoint).run();
              cleaned++;
            } else if (r && r.ok) {
              sysAlertsSent++;
            }
          } catch (_e) {}
        }
        // 全部订阅推送均失败时，按 claim 标识原子回滚冷却，供下次重试
        if (sysAlertsSent === 0) {
          for (const x of claimedAlerts) {
            try {
              await env.SYNC_DB.prepare('DELETE FROM pub_config WHERE k = ? AND v = ?').bind(x.cfgKey, x.claimVal).run();
            } catch (_e2) {}
          }
        }
      }
    } catch (_e) {}
  }

  return { checked, notified, baselineSet, cleaned, written, sysAlertsSent, source: digestSource };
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
