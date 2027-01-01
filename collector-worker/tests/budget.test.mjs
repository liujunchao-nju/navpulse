import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1Shim } from './helpers/d1Shim.mjs';
import { createHttpClient, SubrequestBudgetError } from '../src/lib/http.js';
import { runPump } from '../src/lib/runner.js';
import { upsertCrossSection } from '../src/lib/store.js';

test('subrequest budget guard stops external fetches at cap without reserving extra rate slots', async () => {
  const db = createD1Shim();
  let calls = 0;
  const http = createHttpClient({
    db,
    fetchImpl: async () => { calls++; return new Response('{"ok":true}', { status: 200 }); },
    sleepImpl: async () => {},
    maxSubrequests: 3,
  });
  await http.request('fund_em', 'https://example.com/1');
  await http.request('fund_em', 'https://example.com/2');
  await http.request('fund_em', 'https://example.com/3');
  let err = null;
  try { await http.request('fund_em', 'https://example.com/4'); } catch (e) { err = e; }
  assert.ok(err instanceof SubrequestBudgetError);
  assert.equal(calls, 3);
  assert.deepEqual(http.subrequestStats(), { count: 3, maxSubrequests: 3 });
});

test('runPump defers budget-hit jobs cleanly at loop boundary (lease released, attempts not incremented)', async () => {
  const db = createD1Shim();
  const t0 = Date.now();
  const seeds = [];
  for (let i = 0; i < 30; i++) {
    const code = String(100000 + i).padStart(6, '0');
    seeds.push({ key: `fund:${code}`, code, name: '测试基金' + code, uk: 'nav', nd: '2026-12-31', nav: 1.0 });
  }
  await upsertCrossSection(db, seeds, 'funds', t0);
  for (let i = 0; i < 30; i++) {
    const code = String(100000 + i).padStart(6, '0');
    await db.prepare('INSERT INTO col_jobs(id, domain, kind, payload, priority, next_run_at, lease_until, attempts) VALUES(?,?,?,?,?,?,?,?)')
      .bind(`fund_em:fund_val_batch:b${i}`, 'fund_em', 'fund_val_batch', JSON.stringify({ codes: [code] }), 10, t0 - 1000, 0, 0).run();
  }
  const res = await runPump({ SYNC_DB: db }, {
    doSchedule: false, nowMs: t0, maxWallMs: 20000, maxJobsPerDomain: 30, maxSubrequests: 5,
    sleepImpl: async () => {},
    fetchImpl: async () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  assert.ok(res.succeeded <= 6, `jobs run must be bounded by subrequest budget, got succeeded=${res.succeeded}`);
  const rows = await db.prepare('SELECT COUNT(*) AS n FROM col_jobs WHERE attempts = 0 AND lease_until = 0').all();
  const remaining = Number(rows.results[0].n);
  assert.ok(remaining >= 24, `deferred jobs must remain unpenalized, remaining=${remaining}`);
});

test('mid-job subrequest budget exception releases lease and preserves attempts=0 for next pump retry', async () => {
  const db = createD1Shim();
  const t0 = Date.now();
  // 单任务含 300 个已知口径代码 -> 内部 2 个 200 只批次串行发请求；预算仅 1 次外部 fetch，第二次必在执行中途抛 SubrequestBudgetError
  const codes = [];
  const seeds = [];
  for (let i = 0; i < 300; i++) {
    const code = String(200000 + i).padStart(6, '0');
    codes.push(code);
    seeds.push({ key: `fund:${code}`, code, name: '测试基金' + code, uk: 'nav', nd: '2026-12-31', nav: 1.0 });
  }
  await upsertCrossSection(db, seeds, 'funds', t0);
  await db.prepare('INSERT INTO col_jobs(id, domain, kind, payload, priority, next_run_at, lease_until, attempts) VALUES(?,?,?,?,?,?,?,?)')
    .bind('fund_em:fund_val_batch:multi', 'fund_em', 'fund_val_batch', JSON.stringify({ codes }), 10, t0 - 1000, 0, 0).run();

  const res = await runPump({ SYNC_DB: db }, {
    doSchedule: false, nowMs: t0, maxWallMs: 20000, maxJobsPerDomain: 5, maxSubrequests: 1,
    sleepImpl: async () => {},
    fetchImpl: async () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  assert.equal(res.budgetDeferred, 1, 'mid-job budget exception should be caught and counted');
  assert.equal(res.failed, 0, 'budget deferral must not count as failure');
  const row = await db.prepare('SELECT lease_until, attempts FROM col_jobs WHERE id = ?').bind('fund_em:fund_val_batch:multi').first();
  assert.ok(row, 'job must NOT be deleted on budget deferral');
  assert.equal(Number(row.attempts), 0, 'attempts must stay 0');
  assert.equal(Number(row.lease_until), 0, 'lease must be released immediately');
});
