import { runPump } from './lib/runner.js';
import { processPendingKvImport } from './lib/kvImport.js';
import { enqueueBootstrap, resolveCodeRoute, executeJobByKind } from './lib/jobs.js';
import { enqueueJobs, kvGetMany, kvGetJson, kvSetJson } from './lib/store.js';

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function isAuthorized(request, env) {
  if (env.INTERNAL_TOKEN) {
    return request.headers.get('X-Internal-Token') === env.INTERNAL_TOKEN;
  }
  // No token configured: allow internal service-binding requests, log for audit.
  console.log('[collector] internal request allowed without INTERNAL_TOKEN:', new URL(request.url).pathname);
  return true;
}

function domainForKind(kind) {
  if (kind.startsWith('icbc_')) return 'icbc';
  if (kind.startsWith('ccb_')) return 'ccb';
  if (kind.startsWith('cmb_')) return 'cmb';
  if (kind.startsWith('bocwm_')) return kind === 'bocwm_curve' ? 'bocwm' : 'bocwm';
  if (kind === 'fund_val_batch') return 'fund_em';
  if (kind === 'fund_curve' || kind === 'rank_hb_page' || kind === 'fund_catalog_start') return 'fund_em_web';
  if (kind.startsWith('tencent_')) return 'tencent';
  return 'internal';
}

async function handleKick(request, env) {
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const db = env.SYNC_DB;
  const nowMs = Date.now();
  let queued = 0;
  let unresolved = 0;

  if (body.kind) {
    const kind = String(body.kind);
    if (kind === 'bootstrap_seed') {
      queued += await enqueueBootstrap(db, nowMs);
    } else {
      const jobs = [];
      if (kind === 'rebuild_search') {
        jobs.push({ id: `manual:rebuild_search:${nowMs}`, domain: 'internal', kind, payload: { stage: 'init' }, priority: 20, nextRunAt: nowMs });
      } else if (kind === 'export_shards') {
        jobs.push({ id: `manual:export_shards:${nowMs}`, domain: 'internal', kind: 'export_start', payload: {}, priority: 20, nextRunAt: nowMs });
      } else {
        jobs.push({
          id: `manual:${kind}:${nowMs}`, domain: domainForKind(kind), kind,
          payload: body.payload || {}, priority: Number(body.priority || 15), nextRunAt: nowMs,
        });
      }
      queued += await enqueueJobs(db, jobs, nowMs);
    }
  }

  const codes = Array.isArray(body.codes) ? body.codes.slice(0, 200) : [];
  if (codes.length) {
    const userJobs = [];
    const userCodesByProvider = {};
    for (const rawCode of codes) {
      const code = String(rawCode || '').trim();
      if (!code) continue;
      const route = await resolveCodeRoute(db, code, body.provider_hint || '');
      if (!route.provider) { unresolved++; continue; }
      let payload;
      if (route.kind === 'icbc_nav') payload = { code: route.code, pageSize: 300 };
      else if (route.kind === 'bocwm_curve') payload = { code: route.code, pages: 2 };
      else if (route.kind === 'tencent_kline') payload = { secids: [route.secid || route.code] };
      else payload = { code: route.code, full: true };
      userJobs.push({
        id: `${route.domain}:${route.kind}:user_${route.code}`, domain: route.domain, kind: route.kind,
        payload, priority: 12, nextRunAt: nowMs,
      });
      if (!userCodesByProvider[route.provider]) userCodesByProvider[route.provider] = [];
      userCodesByProvider[route.provider].push(route.code);
    }
    queued += await enqueueJobs(db, userJobs, nowMs);
    for (const [provider, list] of Object.entries(userCodesByProvider)) {
      const key = `user_codes:${provider}`;
      const prev = await kvGetJson(db, key, []);
      const merged = Array.from(new Set([...(Array.isArray(prev) ? prev : []), ...list])).slice(-2000);
      await kvSetJson(db, key, merged);
    }
  }
  return jsonResponse({ ok: true, queued, unresolved });
}

async function handleStatus(env) {
  const db = env.SYNC_DB;
  const kvRows = await kvGetMany(db, ['last_run_at', 'last_pump_stats', 'sources_health', 'manifest:last']);
  const parse = (k) => {
    const raw = kvRows.get(k);
    if (!raw) return null;
    if (k === 'last_run_at') return raw;
    try { return JSON.parse(raw); } catch { return null; }
  };
  const jobsCount = await db.prepare(
    'SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN next_run_at <= ? THEN 1 ELSE 0 END), 0) AS due FROM col_jobs',
  ).bind(Date.now()).first();
  const healthMap = parse('sources_health') || {};
  return jsonResponse({
    ok: true,
    last_run_at: kvRows.get('last_run_at') || null,
    next_jobs_count: Number(jobsCount && jobsCount.total || 0),
    due_jobs_count: Number(jobsCount && jobsCount.due || 0),
    sources_health: Object.values(healthMap),
    stats: parse('last_pump_stats') || {},
    manifest_version: (parse('manifest:last') && parse('manifest:last').version) || null,
  });
}

export default {
  async scheduled(event, env, ctx) {
    if (env && env.COLLECTOR_PAUSED === '1') return;
    const p = runPump(env, { nowFn: () => Date.now(), maxWallMs: 50000, maxSubrequests: 40 }).catch((e) => {
      console.error('[collector] scheduled pump error:', e && e.stack ? e.stack : e);
    });
    const runImp = async () => {
      const kv = env && env.SHARDS_KV;
      if (kv && typeof kv.get === 'function') {
        try {
          const until = Number(await kv.get('collector:d1_cooldown_until') || 0);
          if (until > Date.now()) return;
        } catch (_e) {}
      }
      await processPendingKvImport(env, 2);
    };
    const imp = runImp().catch((e) => {
      console.error('[collector] kv import error:', e && e.stack ? e.stack : e);
    });
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(p);
      ctx.waitUntil(imp);
      await p; // also await so direct invocation tests / callers can rely on completion
    } else {
      await p;
      await imp;
    }
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (path === '/collector/health' || path === '/health') {
      return jsonResponse({ ok: true, service: 'navpulse-collector' });
    }

    if (!isAuthorized(request, env)) {
      return jsonResponse({ ok: false, error: 'unauthorized' }, 401);
    }

    try {
      if (path === '/collector/status' && (request.method === 'GET' || request.method === 'POST')) {
        return await handleStatus(env);
      }
      if (path === '/collector/kick' && request.method === 'POST') {
        return await handleKick(request, env);
      }
      if ((path === '/collector/run' || path === '/collector/cron-run') && (request.method === 'POST' || request.method === 'GET')) {
        let opts = {};
        if (request.method === 'POST') {
          try { opts = await request.json(); } catch { opts = {}; }
        }
        const mw = Math.min(60000, Math.max(5000, Number(opts.maxWallMs) || 22000));
        const res = await runPump(env, {
          nowFn: () => Date.now(),
          doSchedule: opts.doSchedule !== false,
          maxJobsPerDomain: opts.maxJobsPerDomain || 3,
          internalJobsPerRound: Math.min(12, Math.max(1, Number(opts.internalJobsPerRound) || 5)),
          maxWallMs: mw,
          maxSubrequests: Math.min(44, Math.max(10, Number(opts.maxSubrequests) || 40)),
        });
        return jsonResponse({ ok: true, pump: res });
      }
      // Optional direct handler invocation for small pure tests/debug (guarded by token when configured)
      if (path === '/collector/exec' && request.method === 'POST' && env.ALLOW_DIRECT_EXEC === '1') {
        const body = await request.json();
        const r = await executeJobByKind(body.kind, body.payload || {}, {
          db: env.SYNC_DB, env, nowMs: Date.now(),
          http: (await import('./lib/http.js')).createHttpClient({ db: env.SYNC_DB }),
        });
        return jsonResponse({ ok: true, result: r });
      }
      return jsonResponse({ ok: false, error: 'not_found' }, 404);
    } catch (e) {
      console.error('[collector] fetch handler error:', e && e.stack ? e.stack : e);
      return jsonResponse({ ok: false, error: String(e && e.message ? e.message : e) }, 500);
    }
  },
};
