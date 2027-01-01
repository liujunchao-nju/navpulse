import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1Shim } from './helpers/d1Shim.mjs';
import { upsertCrossSection, getSourceHealthMap, kvGetJson } from '../src/lib/store.js';
import { writeShard, readShardJson } from '../src/lib/codec.js';
import { runPump } from '../src/lib/runner.js';
import worker from '../src/index.js';

const T0 = 1767225600000;

test('shrink protection: group with <85% of previous count keeps previous parts/hash and marks stale while healthy groups update', async () => {
  const db = createD1Shim();
  // Pre-existing published manifest where ccb had 5000 items and funds had 200
  const prevManifest = {
    schema: 2, version: 'old-1',
    cross_section: {
      funds: { count: 200, hash: 'oldfundhash', parts: ['cs/funds.0.json'], as_of: '2026-12-30' },
      ccb: { count: 5000, hash: 'oldccbhash', parts: ['cs/ccb.0.json', 'cs/ccb.1.json', 'cs/ccb.2.json'], as_of: '2026-12-30' },
    },
    search_index: { hash: '', count: 0, block_size: 1000, char_buckets: 64 },
    curve_buckets: { count: 256, hashes: {} },
    aliases: { hash: '' },
  };
  await writeShard(db, 'manifest.json', prevManifest);
  // Seed dummy old ccb part files so we can verify they were NOT overwritten
  await writeShard(db, 'cs/ccb.0.json', [['ccb:OLD', 'OLD', '旧建行产品', '', 'nav', '2026-12-30', 1, null, null, '', 'unknown', 'ccb', null]]);

  // Current DB: ccb only has 100 items (<85% of 5000), funds has 300 (healthy growth)
  const ccbs = [];
  for (let i = 0; i < 100; i++) {
    ccbs.push({ key: `ccb:NEW${i}`, code: `NEW${i}`, name: `新建行${i}`, uk: 'nav', nd: '2026-12-31', nav: 1.02 });
  }
  await upsertCrossSection(db, ccbs, 'ccb', T0);
  const funds = [];
  for (let i = 0; i < 300; i++) {
    funds.push({ key: `fund:${String(i).padStart(6, '0')}`, code: String(i).padStart(6, '0'), name: `基金${i}`, uk: 'nav', nd: '2026-12-31', nav: 1.1 });
  }
  await upsertCrossSection(db, funds, 'funds', T0);

  await db.prepare('INSERT INTO col_jobs(id, domain, kind, payload, priority, next_run_at) VALUES(?,?,?,?,?,?)')
    .bind('exp:shrink', 'internal', 'export_start', '{}', 40, T0).run();
  for (let i = 0; i < 200; i++) {
    await runPump({ SYNC_DB: db }, { nowMs: T0, doSchedule: false, internalJobsPerRound: 10 });
    const left = await db.prepare('SELECT COUNT(*) AS c FROM col_jobs').first();
    if (Number(left.c) === 0) break;
  }

  const m = await readShardJson(db, 'manifest.json');
  assert.equal(m.cross_section.ccb.count, 5000, 'shrunk ccb must keep previous count');
  assert.equal(m.cross_section.ccb.hash, 'oldccbhash');
  assert.deepEqual(m.cross_section.ccb.parts, prevManifest.cross_section.ccb.parts);
  assert.equal(m.cross_section.funds.count, 300, 'healthy funds group updates normally');
  assert.notEqual(m.cross_section.funds.hash, 'oldfundhash');

  const oldPart = await readShardJson(db, 'cs/ccb.0.json');
  assert.equal(oldPart[0][0], 'ccb:OLD', 'old ccb part file untouched');
  assert.equal(await readShardJson(db, 'cs/ccb.1.json'), null, 'no new partial ccb parts published');

  const health = await getSourceHealthMap(db);
  assert.equal(health.ccb.status, 'stale');
  assert.ok(/85%|缩水/.test(health.ccb.message));
});

test('Worker scheduled auto-bootstrap + pump with mocked upstream populates seed curves & cross-section, HTTP endpoints work', async () => {
  const db = createD1Shim({ withSynTable: true });
  const env = { SYNC_DB: db };

  // 1. health is unauthenticated; status requires token when configured
  env.INTERNAL_TOKEN = 'secret-token';
  const h = await (await worker.fetch(new Request('https://worker.local/collector/health'), env)).json();
  assert.deepEqual(h, { ok: true, service: 'navpulse-collector' });
  const unauthorized = await worker.fetch(new Request('https://worker.local/collector/status'), env);
  assert.equal(unauthorized.status, 401);
  env.INTERNAL_TOKEN = ''; // disable token for internal service-binding simulation

  // Kick user codes & bootstrap directly
  const kickRes = await worker.fetch(new Request('https://worker.local/collector/kick', {
    method: 'POST', body: JSON.stringify({ kind: 'bootstrap_seed' }),
  }), env);
  const kickJson = await kickRes.json();
  assert.equal(kickJson.ok, true);
  assert.ok(kickJson.queued > 50);

  // Kick codes priority idempotency: repeated kick with higher priority uses MIN(priority)
  await worker.fetch(new Request('https://worker.local/collector/kick', {
    method: 'POST', body: JSON.stringify({ codes: ['110022', '120034GH', '7007', 'LXTT54A'] }),
  }), env);
  await worker.fetch(new Request('https://worker.local/collector/kick', {
    method: 'POST', body: JSON.stringify({ codes: ['110022'] }),
  }), env);
  const dupRows = await db.prepare("SELECT COUNT(*) AS c FROM col_jobs WHERE id LIKE '%110022%'").first();
  assert.ok(Number(dupRows.c) <= 2, 'kick upsert does not duplicate unbounded jobs');

  // Insert syn_code_requests: fund 6-digit (routed), explicit icbc, unknown alpha with no hint and not in cross_section
  await db.prepare("INSERT INTO syn_code_requests(code, provider_hint, first_seen_at, last_seen_at, request_count) VALUES ('161725','','2027-01-01','2027-01-01',5)").run();
  await db.prepare("INSERT INTO syn_code_requests(code, provider_hint, first_seen_at, last_seen_at, request_count) VALUES ('ZZZZUNKNOWN1','','2027-01-01','2027-01-01',1)").run();

  const fundTrend = [];
  for (let i = 0; i < 80; i++) fundTrend.push({ x: Date.UTC(2026, 8, 1, 16, 0, 0) + i * 86400000, y: 1.1 + i * 0.002, equityReturn: 0.15 });

  const mockFetch = async (url, init) => {
    const u = String(url);
    const json = (obj, ct = 'application/json') => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': ct } });
    if (u.includes('rankhandler')) {
      return new Response('var rankData = {datas:["000198,天弘余额宝,THYEB,2026-12-31,0.21,1.25"],allRecords:1,pages:1,curpage:1};', { status: 200, headers: { 'Content-Type': 'text/plain' } });
    }
    if (u.includes('pingzhongdata')) {
      const code = u.match(/pingzhongdata\/(\w+)\.js/)[1];
      if (code === '000198') {
        const inc = fundTrend.map((p, i) => [p.x, 0.3 + i * 0.001]);
        const y7 = fundTrend.map((p, i) => [p.x, 1.2 + i * 0.01]);
        return new Response(`var fS_name="余额宝";var Data_netWorthTrend=[{"x":${p0x()},"y":1}];var Data_millionCopiesIncome=${JSON.stringify(inc)};var Data_sevenDaysYearIncome=${JSON.stringify(y7)};`);
      }
      return new Response(`var fS_name="测试基金${code}";var Data_netWorthTrend=${JSON.stringify(fundTrend)};var Data_millionCopiesIncome=[];var Data_sevenDaysYearIncome=[];`);
    }
    if (u.includes('getNetValueList')) {
      return json({ code: 0, data: { list: [{ prodId: '120034GH', tableType: '3', workDate: '2026-12-31', value: '1.0456', totValue: '1.08' }] } });
    }
    if (u.includes('FundValuationLast')) {
      return json({ success: true, data: [{ FCODE: '000198', SHORTNAME: '余额宝', NAV: 0.21, PDATE: '2026-12-31' }] });
    }
    return json({ ok: true, data: [] });
  };
  function p0x() { return Date.UTC(2026, 8, 1, 16, 0, 0); }

  // Run pump rounds with mutable clock aligned to HTTP Date.now() and advanced by sleeps
  let clock = Date.now();
  for (let r = 0; r < 40; r++) {
    await runPump({ SYNC_DB: db }, {
      nowFn: () => clock,
      sleepImpl: async (ms) => { clock += ms; },
      fetchImpl: mockFetch,
      doSchedule: true,
      maxJobsPerDomain: 5,
      internalJobsPerRound: 2,
    });
    clock += 60000; // advance 1 minute per simulated Cron tick
  }

  const fundCurve = await db.prepare("SELECT * FROM col_curves WHERE provider_key = 'fund:000198'").first();
  assert.ok(fundCurve, 'seed money fund curve exists');
  const curveObj = JSON.parse(fundCurve.curve_json);
  assert.equal(curveObj.t, 'income');
  assert.ok(curveObj.rows.length >= 60);

  const icbcCurve = await db.prepare("SELECT * FROM col_curves WHERE provider_key = 'icbc:120034GH'").first();
  assert.ok(icbcCurve, 'ICBC holding curve exists from 1 getNetValueList request');
  const icbcRow = await db.prepare("SELECT item_json FROM col_cross_section WHERE provider_key = 'icbc:120034GH'").first();
  assert.equal(JSON.parse(icbcRow.item_json)[6], 1.0456);

  const sub = await db.prepare("SELECT resolved_at FROM syn_code_requests WHERE code = '161725'").first();
  assert.ok(sub && sub.resolved_at && sub.resolved_at !== 'needs_hint', 'fund subscription resolved after curve fetch');
  const unknown = await db.prepare("SELECT resolved_at FROM syn_code_requests WHERE code = 'ZZZZUNKNOWN1'").first();
  assert.equal(unknown.resolved_at, 'needs_hint', 'unknown alpha code marked needs_hint without guessing provider');

  const st = await (await worker.fetch(new Request('https://worker.local/collector/status'), env)).json();
  assert.equal(st.ok, true);
  assert.ok(st.last_run_at);
  assert.ok(Array.isArray(st.sources_health));
});

test('fund_catalog chunked parsing via mock 3.6MB-style catalog builds funds cross-section with money uk=income', async () => {
  const db = createD1Shim();
  const rows = [];
  for (let i = 1; i <= 18000; i++) {
    const code = String(i).padStart(6, '0');
    const type = i % 20 === 0 ? '货币型' : '股票型';
    rows.push(`["${code}","PY","基金简称${i}号","${type}","PINYIN"]`);
  }
  const bigJs = `var r = [${rows.join(',')}];`;
  assert.ok(bigJs.length > 65536 * 5, 'spans multiple KV slices');

  let clock = T0;
  const mockFetch = async () => new Response(bigJs, { status: 200, headers: { 'Content-Type': 'application/javascript' } });
  const httpMod = await import('../src/lib/http.js');
  const http = httpMod.createHttpClient({ db, fetchImpl: mockFetch, nowFn: () => clock, sleepImpl: async (ms) => { clock += ms; } });
  const { executeJobByKind } = await import('../src/lib/jobs.js');
  await executeJobByKind('fund_catalog_start', {}, { db, http, nowMs: clock });

  for (let i = 0; i < 200; i++) {
    const done = await kvGetJson(db, 'fundcat:completed', null);
    if (done) break;
    clock += 1000;
    await runPump({ SYNC_DB: db }, {
      nowFn: () => clock, sleepImpl: async (ms) => { clock += ms; }, fetchImpl: mockFetch,
      doSchedule: false, internalJobsPerRound: 5, maxJobsPerDomain: 5,
    });
  }
  const completed = await kvGetJson(db, 'fundcat:completed', null);
  assert.ok(completed, 'catalog cursor chain reached completion');
  const cnt = await db.prepare("SELECT COUNT(*) AS c FROM col_cross_section WHERE group_name = 'funds'").first();
  assert.equal(Number(cnt.c), 18000);
  const moneyRow = await db.prepare("SELECT item_json FROM col_cross_section WHERE provider_key = 'fund:000020'").first();
  assert.equal(JSON.parse(moneyRow.item_json)[4], 'income');
  const navRow = await db.prepare("SELECT item_json FROM col_cross_section WHERE provider_key = 'fund:000021'").first();
  assert.equal(JSON.parse(navRow.item_json)[4], 'nav');
});
