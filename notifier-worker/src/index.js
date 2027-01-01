// NavPulse 晚间净值披露主动推送定时 Worker（严格 $0 Cloudflare Cron，只读公开净值日期，不碰任何私人金额）
// 按订阅用户在本地选择的公开产品代码比对 col_cross_section 的归属日 nd，发现推进到 ≤ 今天的有效新日期才推送
import { sendWebPush } from '../../pages-sync/lib/webpush.js';

function todayBeijingIso() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  return now.toISOString().slice(0, 10);
}

async function getVapid(env) {
  const row = await env.SYNC_DB.prepare('SELECT v FROM pub_config WHERE k = ?').bind('vapid').first();
  return row && row.v ? JSON.parse(row.v) : null;
}

function providerKeyOf(item) {
  const code = String(item.code || '');
  const p = String(item.provider || '');
  if (p === 'fund') return 'fund:' + code;
  if (p === 'icbc' || p === 'ccb' || p === 'cmb' || p === 'bocwm') return p + ':' + code;
  if (p === 'tencent') return 'tencent:' + code;
  return '';
}

async function fetchCrossRowsForKeys(env, keys) {
  const map = new Map();
  for (let i = 0; i < keys.length; i += 45) {
    const slice = keys.slice(i, i + 45);
    const placeholders = slice.map(() => '?').join(',');
    const res = await env.SYNC_DB.prepare(`SELECT provider_key, item_json FROM col_cross_section WHERE provider_key IN (${placeholders})`).bind(...slice).all();
    for (const r of (res.results || [])) {
      try { map.set(r.provider_key, JSON.parse(r.item_json)); } catch (e) {}
    }
  }
  return map;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(this.runBatch(env, 60));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/notifier/run' && request.method === 'POST') {
      const r = await this.runBatch(env, 100);
      return new Response(JSON.stringify({ ok: true, result: r }), { headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true, service: 'navpulse-notifier' }), { headers: { 'Content-Type': 'application/json' } });
  },

  async runBatch(env, limit = 60) {
    const vapid = await getVapid(env);
    if (!vapid) return { skipped: 'no_vapid_key' };
    const today = todayBeijingIso();

    // 游标分页读取订阅，避免每次只扫前 N 个导致后面的订阅收不到推送
    let lastCursor = '';
    try { lastCursor = await env.SYNC_DB.prepare("SELECT v FROM pub_config WHERE k = ?").bind('push_cursor').first().then((r) => (r && r.v) || ''); } catch (e) {}
    let subsRes = await env.SYNC_DB.prepare('SELECT endpoint, p256dh, auth, codes_json, seen_json FROM push_subs WHERE endpoint > ? ORDER BY endpoint ASC LIMIT ?').bind(lastCursor, limit).all();
    let rows = subsRes.results || [];
    if (rows.length === 0) {
      lastCursor = '';
      subsRes = await env.SYNC_DB.prepare('SELECT endpoint, p256dh, auth, codes_json, seen_json FROM push_subs WHERE endpoint > ? ORDER BY endpoint ASC LIMIT ?').bind('', limit).all();
      rows = subsRes.results || [];
    }
    if (rows.length) {
      const nextCur = rows[rows.length - 1].endpoint;
      await env.SYNC_DB.prepare("INSERT INTO pub_config (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind('push_cursor', nextCur, new Date().toISOString()).run();
    }

    let checked = 0, notified = 0, cleaned = 0, baselineSet = 0;
    for (const s of rows) {
      checked++;
      let codes = [], seen = {};
      try { codes = JSON.parse(s.codes_json || '[]'); } catch (e) {}
      try { seen = JSON.parse(s.seen_json || '{}'); } catch (e) {}
      if (!codes.length) continue;

      const keyByPk = {};
      for (const c of codes) {
        const pk = providerKeyOf(c);
        if (pk) keyByPk[pk] = c.code;
      }
      const keys = Object.keys(keyByPk);
      if (!keys.length) continue;
      const crossMap = await fetchCrossRowsForKeys(env, keys);

      const nextSeen = Object.assign({}, seen);
      const updates = [];
      let isInitialBaseline = Object.keys(seen).length === 0;

      for (const pk of keys) {
        const row = crossMap.get(pk);
        if (!row) continue;
        const nd = String(row[5] || '');
        if (!nd || nd > today) continue; // 排除未来节假日预披露归属日，不提前推成昨日收益
        const val = row[7] !== null && row[7] !== undefined ? `w:${row[7]}` : `n:${row[6]}`;
        const sig = `${nd}|${val}`;
        const prev = seen[pk];
        nextSeen[pk] = sig;
        if (prev !== undefined && prev !== sig) {
          updates.push({ name: String(row[2] || pk), nd, code: keyByPk[pk] });
        }
      }

      const subObj = { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } };
      if (updates.length > 0) {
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
          if (r.ok) notified++;
        } catch (e) { continue; }
      } else if (isInitialBaseline) {
        baselineSet++;
      }

      await env.SYNC_DB.prepare('UPDATE push_subs SET seen_json = ? WHERE endpoint = ?').bind(JSON.stringify(nextSeen), s.endpoint).run();
    }
    return { checked, notified, baselineSet, cleaned };
  },
};
