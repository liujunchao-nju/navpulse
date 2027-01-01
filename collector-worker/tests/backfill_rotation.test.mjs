import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1Shim } from './helpers/d1Shim.mjs';
import { upsertCrossSection } from '../src/lib/store.js';
import { ensurePeriodicJobs } from '../src/lib/scheduler.js';

const T0 = 1767255600000;
const TEN_MIN = 10 * 60 * 1000;

async function seedOpen(db, group, n) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const code = String(1000 + i);
    rows.push({ key: `${group}:${code}`, code, name: `${group}产品${code}`, uk: 'nav', nd: '2026-12-30', nav: 1.0, st: 'open' });
  }
  await upsertCrossSection(db, rows, group, T0);
}

async function setGate(db, key, last) {
  await db.prepare('INSERT OR REPLACE INTO col_kv(k, v) VALUES(?, ?)').bind(`sched:${key}`, String(last)).run();
}

test('curve backfill rotation enqueues open products, advances cursor and wraps around', async () => {
  const db = createD1Shim();
  await db.prepare("INSERT OR REPLACE INTO col_kv(k, v) VALUES('bootstrap_done','1')").run();
  await seedOpen(db, 'ccb', 45);
  await seedOpen(db, 'icbc', 35);
  // 其它周期 gate 视为刚执行，只让回填 gate 触发
  for (const g of ['fund_val', 'ccb_list', 'ccb_nlcq11', 'ccb_quote_refresh', 'icbc_cycle', 'icbc_quote_refresh', 'icbc_tail', 'bocwm_curve', 'bocwm_catalog', 'tencent_quote', 'cmb_open', 'cmb_all', 'export_shards']) {
    await setGate(db, g, T0);
  }

  const r1 = await ensurePeriodicJobs(db, T0);
  const kindRows = await db.prepare("SELECT kind, COUNT(*) AS n FROM col_jobs WHERE id LIKE '%:bf_%' GROUP BY kind").all();
  const byKind = Object.fromEntries((kindRows.results || []).map((x) => [x.kind, Number(x.n)]));
  assert.equal(byKind.ccb_curve, 40, `first CCB backfill round enqueues 40, got ${byKind.ccb_curve}`);
  assert.equal(byKind.icbc_nav, 30, `first ICBC backfill round enqueues 30, got ${byKind.icbc_nav}`);
  const cur1 = await db.prepare("SELECT v FROM col_kv WHERE k = 'cursor:ccb_curve_backfill'").first();
  assert.ok(cur1 && cur1.v, 'CCB cursor advanced');

  // 模拟 10 分钟后第二轮：只剩 5 只建行、5 只工行
  await setGate(db, 'ccb_curve_backfill', T0 - TEN_MIN - 1);
  await setGate(db, 'icbc_curve_backfill', T0 - TEN_MIN - 1);
  await db.prepare("DELETE FROM col_jobs WHERE id LIKE '%:bf_%'").run();
  await ensurePeriodicJobs(db, T0 + TEN_MIN + 2000);
  const round2 = await db.prepare("SELECT kind, COUNT(*) AS n FROM col_jobs WHERE id LIKE '%:bf_%' GROUP BY kind").all();
  const byKind2 = Object.fromEntries((round2.results || []).map((x) => [x.kind, Number(x.n)]));
  assert.equal(byKind2.ccb_curve, 5, 'second round picks remaining 5 CCB products');
  assert.equal(byKind2.icbc_nav, 5, 'second round picks remaining 5 ICBC products');

  // 第三轮：游标已到尾部，自动回绕到开头重新覆盖（增量维护）
  await setGate(db, 'ccb_curve_backfill', T0 + TEN_MIN + 2000 - TEN_MIN - 1);
  await setGate(db, 'icbc_curve_backfill', T0 + TEN_MIN + 2000 - TEN_MIN - 1);
  await db.prepare("DELETE FROM col_jobs WHERE id LIKE '%:bf_%'").run();
  await ensurePeriodicJobs(db, T0 + 2 * TEN_MIN + 4000);
  const round3 = await db.prepare("SELECT kind, COUNT(*) AS n FROM col_jobs WHERE id LIKE '%:bf_%' GROUP BY kind").all();
  const byKind3 = Object.fromEntries((round3.results || []).map((x) => [x.kind, Number(x.n)]));
  assert.equal(byKind3.ccb_curve, 40, 'third round wraps around to the head of the CCB pool');
});
