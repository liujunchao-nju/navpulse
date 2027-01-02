import { createHttpClient, WafCircuitError, SubrequestBudgetError } from './http.js';
import { executeJobByKind } from './jobs.js';
import { ensurePeriodicJobs } from './scheduler.js';
import { recordSourceHealth, kvSetJson, kvSet } from './store.js';

const DOMAIN_PROVIDER_MAP = {
  icbc: 'icbc', ccb: 'ccb', cmb: 'cmb', bocwm: 'bocwm',
  fund_em: 'fund', fund_em_web: 'fund', tencent: 'tencent', internal: 'internal',
};

export async function runPump(env, options = {}) {
  const db = env.SYNC_DB;
  if (!db) throw new Error('SYNC_DB binding missing');
  const fixedNow = options.nowMs !== undefined ? options.nowMs : null;
  const nowFn = options.nowFn || (() => (fixedNow !== null ? fixedNow : Date.now()));
  const nowMs = nowFn();
  const wallStart = Date.now();
  const maxWallMs = options.maxWallMs || 40000;

  // 账户级 D1 写配额耗尽时暂停采集直到 UTC 零点，把剩余写入额度让给多端账本同步
  const kv = env.SHARDS_KV;
  if (kv && typeof kv.get === 'function') {
    try {
      const until = Number(await kv.get('collector:d1_cooldown_until') || 0);
      if (until > Date.now()) return { skipped: 'd1_cooldown', until, jobsRun: 0 };
    } catch (_e) {}
  }

  let sleepAccMs = 0;
  const userSleep = options.sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const sleepImpl = async (ms) => { sleepAccMs += Math.max(0, ms); return userSleep(ms); };

  const http = createHttpClient({
    db,
    fetchImpl: options.fetchImpl || globalThis.fetch,
    nowFn,
    sleepImpl,
    maxSubrequests: options.maxSubrequests || 40,
  });

  let schedSummary = null;
  const okProviders = new Set();
  if (options.doSchedule !== false) {
    try {
      schedSummary = await ensurePeriodicJobs(db, nowMs, env);
    } catch (e) {
      await kvSetJson(db, 'last_schedule_error', String(e && e.message ? e.message : e));
    }
  }

  const perDomainExternal = options.maxJobsPerDomain || 2;
  const perDomainInternal = options.internalJobsPerRound || 3;

  const dRes = await db.prepare(
    'SELECT DISTINCT domain FROM col_jobs WHERE next_run_at <= ? AND lease_until < ? ORDER BY domain ASC LIMIT 16',
  ).bind(nowMs, nowMs).all();
  const domains = ((dRes && dRes.results) || []).map((r) => r.domain);

  const stats = {
    at: new Date(nowMs).toISOString(),
    nowMs,
    jobsRun: 0,
    succeeded: 0,
    failed: 0,
    retried: 0,
    circuitDeferred: 0,
    byKind: {},
    approxCpuMs: 0,
    wallMs: 0,
  };

  const runDomainWorker = async (domain) => {
    const isInternal = domain === 'internal';
    const maxJobs = isInternal ? perDomainInternal : perDomainExternal;

    for (let i = 0; i < maxJobs; i++) {
      if (Date.now() - wallStart > maxWallMs) break;
      if (http.subrequestStats().count >= http.subrequestStats().maxSubrequests) break;
      // Circuit pre-check (1 cached read per invocation): defer due jobs without making fetch calls.
      if (!isInternal) {
        const openUntil = await http.circuitOpenUntil(domain);
        if (openUntil > nowFn()) {
          const u = await db.prepare('UPDATE col_jobs SET next_run_at = ?, lease_until = 0 WHERE domain = ? AND next_run_at <= ? AND lease_until < ?')
            .bind(openUntil, domain, nowFn(), nowFn()).run();
          stats.circuitDeferred += Number(u.meta && u.meta.changes || 0);
          if (domain === 'tencent') {
            await recordSourceHealth(db, 'tencent', { status: 'degraded', message: '腾讯行情被限流/拦截，已熔断暂缓，不影响其他源' }, nowFn());
          }
          break;
        }
      }

      const sel = await db.prepare(
        'SELECT id, domain, kind, payload, priority, next_run_at, attempts FROM col_jobs WHERE domain = ? AND next_run_at <= ? AND lease_until < ? ORDER BY priority ASC, next_run_at ASC LIMIT 1',
      ).bind(domain, nowFn(), nowFn()).first();
      if (!sel) break;

      const claimTime = nowFn();
      const leaseExp = claimTime + 120000;
      const claim = await db.prepare('UPDATE col_jobs SET lease_until = ?, updated_at = ? WHERE id = ? AND lease_until < ?')
        .bind(leaseExp, new Date(claimTime).toISOString(), sel.id, claimTime).run();
      if (!claim.meta || Number(claim.meta.changes || 0) === 0) continue;

      let payload = {};
      try { payload = JSON.parse(sel.payload || '{}'); } catch { payload = {}; }

      const tCpu0 = performance.now();
      const slp0 = sleepAccMs;
      try {
        await executeJobByKind(sel.kind, payload, { db, env, http, nowMs: nowFn(), fetchImpl: options.fetchImpl });
        const cpuDelta = Math.max(0, (performance.now() - tCpu0) - (sleepAccMs - slp0));
        stats.approxCpuMs += cpuDelta;
        // 仅当租约仍归属本轮领取实例时删除任务，防止超时重领后旧实例误删新实例任务
        await db.prepare('DELETE FROM col_jobs WHERE id = ? AND lease_until = ?').bind(sel.id, leaseExp).run();
        stats.succeeded++;
        stats.jobsRun++;
        stats.byKind[sel.kind] = (stats.byKind[sel.kind] || 0) + 1;

        const provider = DOMAIN_PROVIDER_MAP[domain] || domain;
        if (!isInternal && provider && provider !== 'internal') {
          if (provider === 'tencent') {
            okProviders.add(provider);
          } else {
            const openNow = await http.circuitOpenUntil(domain);
            if (openNow <= nowFn()) okProviders.add(provider);
          }
        }
      } catch (e) {
        if (e instanceof SubrequestBudgetError || (e && e.subrequestBudget)) {
          // 子请求预算触顶：立即释放租约且不增加 attempts，顺延给下一次泵执行
          await db.prepare('UPDATE col_jobs SET lease_until = 0, updated_at = ? WHERE id = ? AND lease_until = ?')
            .bind(new Date(nowFn()).toISOString(), sel.id, leaseExp).run();
          stats.budgetDeferred = (stats.budgetDeferred || 0) + 1;
          stats.jobsRun++;
          break;
        }
        const errMsg = String(e && e.message ? e.message : e);
        if (/daily row write limit|7500/i.test(errMsg)) {
          // D1 账户写配额触顶：冷却到 UTC 零点，不重试、不累加 attempts，把写入让给同步
          if (kv && typeof kv.put === 'function') {
            const nextUtcMidnight = Math.ceil(Date.now() / 86400000) * 86400000;
            try { await kv.put('collector:d1_cooldown_until', String(nextUtcMidnight), { expirationTtl: 86400 }); } catch (_e) {}
          }
          await db.prepare('UPDATE col_jobs SET lease_until = 0, updated_at = ? WHERE id = ? AND lease_until = ?')
            .bind(new Date(nowFn()).toISOString(), sel.id, leaseExp).run();
          stats.d1Cooldown = true;
          stats.jobsRun++;
          break;
        }
        stats.jobsRun++;
        const msg = String(e && e.message ? e.message : e).slice(0, 180);
        if (e instanceof WafCircuitError || (e && e.circuit)) {
          stats.circuitDeferred++;
          const openUntil = await http.circuitOpenUntil(domain);
          await db.prepare('UPDATE col_jobs SET next_run_at = ?, lease_until = 0, updated_at = ? WHERE id = ? AND lease_until = ?')
            .bind(openUntil || (nowFn() + 2 * 3600 * 1000), new Date(nowFn()).toISOString(), sel.id, leaseExp).run();
          if (domain === 'tencent') {
            await recordSourceHealth(db, 'tencent', { status: 'degraded', message: `腾讯行情不可用：${msg}` }, nowFn());
          }
        } else {
          const attempts = Number(sel.attempts || 0) + 1;
          const delayMs = Math.min(30 * 60 * 1000, 30000 * Math.pow(2, Math.min(attempts - 1, 6)));
          stats.retried++;
          stats.failed++;
          if (attempts >= 8) {
            await db.prepare('DELETE FROM col_jobs WHERE id = ? AND lease_until = ?').bind(sel.id, leaseExp).run();
            if (payload.synReq && payload.synReq.code) {
              try {
                await db.prepare('UPDATE syn_code_requests SET resolved_at = ? WHERE code = ? AND provider_hint = ?')
                  .bind('failed', payload.synReq.code, payload.synReq.provider_hint || '').run();
              } catch { /* ignore */ }
            }
            // 导出链任务彻底失败被丢弃时清理 export_state，避免孤立状态永久阻塞 30 分钟周期导出
            if (['export_cs_group', 'export_curves_batch', 'rebuild_search', 'publish_manifest'].includes(sel.kind)) {
              await db.prepare("DELETE FROM col_kv WHERE k = 'export_state'").run();
            }
          } else {
            await db.prepare('UPDATE col_jobs SET attempts = ?, next_run_at = ?, lease_until = 0, updated_at = ? WHERE id = ? AND lease_until = ?')
              .bind(attempts, nowFn() + delayMs, new Date(nowFn()).toISOString(), sel.id, leaseExp).run();
          }
          const provider = DOMAIN_PROVIDER_MAP[domain];
          if (provider === 'tencent') {
            await recordSourceHealth(db, 'tencent', { status: 'degraded', message: msg }, nowFn());
          } else if (provider && provider !== 'internal') {
            await recordSourceHealth(db, provider, { status: 'degraded', message: msg }, nowFn());
          }
        }
      }
    }
  };

  await Promise.all(domains.map((d) => runDomainWorker(d)));
  // 合并写回各来源健康状态：每轮泵每来源最多 1 次 KV 写入，避免批量回填时每任务写一次耗尽 D1 写配额或并发覆盖
  for (const provider of okProviders) {
    await recordSourceHealth(db, provider, { status: 'ok', message: provider === 'tencent' ? '腾讯行情正常' : '最近批次正常' }, nowFn());
  }
  stats.wallMs = Date.now() - wallStart;
  stats.approxCpuMs = Math.round(stats.approxCpuMs * 100) / 100;
  try { await kvSetJson(db, 'last_pump_stats', stats); } catch (_e) {}
  try { await kvSet(db, 'last_run_at', new Date(nowMs).toISOString()); } catch (_e) {}
  return { ...stats, sched: schedSummary };
}
