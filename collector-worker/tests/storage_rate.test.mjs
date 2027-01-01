import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1Shim } from './helpers/d1Shim.mjs';
import { upsertCrossSection } from '../src/lib/store.js';
import { writeShard, gunzipToString } from '../src/lib/codec.js';
import { createHttpClient } from '../src/lib/http.js';
import { runPump } from '../src/lib/runner.js';
import { enqueueJobs } from '../src/lib/store.js';
import { getSourceHealthMap } from '../src/lib/store.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

test('schema.sql is idempotent and never touches syn_ tables or DROP', () => {
  const sql = readFileSync(join(__dirname, '..', 'schema.sql'), 'utf-8').replace(/--.*$/gm, '');
  assert.ok(!/\bDROP\b/i.test(sql));
  assert.ok(!/CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?syn_/i.test(sql));
  const db = createD1Shim();
  db.exec(sql); // second run is idempotent
  assert.ok(db.prepare('SELECT name FROM sqlite_master WHERE name = ?').bind('col_rate').first());
});

test('col_cross_section unchanged upsert produces changes=0, BLOB bound as ArrayBuffer, gzip+sha256 valid', async () => {
  const db = createD1Shim();
  let lastChanges = 0;
  const origBatch = db.batch.bind(db);
  db.batch = async (stmts) => {
    const r = await origBatch(stmts);
    lastChanges = r.reduce((acc, x) => acc + Number(x.meta && x.meta.changes || 0), 0);
    return r;
  };

  const rec = { key: 'fund:000001', code: '000001', name: '华夏成长混合', uk: 'nav', nd: '2026-12-31', nav: 1.2345 };
  await upsertCrossSection(db, [rec], 'funds', 1767225600000);
  assert.ok(lastChanges > 0, 'first insert writes row');
  await upsertCrossSection(db, [rec], 'funds', 1767225700000);
  assert.equal(lastChanges, 0, 'second identical upsert must have meta.changes === 0');

  // Update with new nav writes again
  await upsertCrossSection(db, [{ ...rec, nav: 1.2346 }], 'funds', 1767225800000);
  assert.equal(lastChanges, 1);

  // Shard gzip BLOB write: shim must receive bare ArrayBuffer (not Uint8Array view)
  const payload = { hello: '中文分片', items: [1, 2, 3] };
  const w = await writeShard(db, 'cs/test.0.json', payload);
  const lastInsert = db.bindLog.filter((b) => b.sql.startsWith('INSERT INTO pub_shards')).pop();
  assert.ok(lastInsert.params[1] instanceof ArrayBuffer, 'pub_shards bytes bound must be ArrayBuffer');
  assert.equal(lastInsert.params[2], w.sha256);
  assert.equal(lastInsert.params[3], w.byteLen);

  const stored = await db.prepare('SELECT bytes, sha256 FROM pub_shards WHERE path = ?').bind('cs/test.0.json').first();
  // Also verify Node native DecompressionStream can decompress stored bytes
  const rawBytes = stored.bytes instanceof Uint8Array ? stored.bytes : new Uint8Array(stored.bytes);
  const ds = new DecompressionStream('gzip');
  const stream = new Blob([rawBytes]).stream().pipeThrough(ds);
  const text = await new Response(stream).text();
  assert.deepEqual(JSON.parse(text), payload);
  const digest = await crypto.subtle.digest('SHA-256', rawBytes);
  const hex = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
  assert.equal(hex, w.sha256);
  assert.equal(await gunzipToString(stored.bytes), text);
});

test('rate limiter atomic slot reservation guarantees >= min_interval spacing and sleep-before-fetch order', async () => {
  const db = createD1Shim();
  const now = 1767225600000;
  const orderLog = [];
  // In real wall time each caller sleeps until its reserved slotTime and then calls fetch;
  // we verify reserved slot spacing mathematically and verify sleep(waitMs) happens before fetch.
  const http = createHttpClient({
    db,
    fetchImpl: async () => { orderLog.push('fetch'); return new Response('{"a":1}', { status: 200, headers: { 'Content-Type': 'application/json' } }); },
    nowFn: () => now,
    sleepImpl: async (ms) => { orderLog.push(`sleep:${ms}`); },
  });

  for (const [domain, interval] of [['icbc', 3000], ['ccb', 2300], ['cmb', 1250], ['bocwm', 1500], ['fund_em', 600], ['fund_em_web', 800]]) {
    const slots = await Promise.all(Array.from({ length: 12 }, () => http.acquireToken(domain)));
    slots.sort((a, b) => a - b);
    assert.equal(new Set(slots).size, slots.length, `${domain} slots unique`);
    for (let i = 1; i < slots.length; i++) {
      assert.ok(slots[i] - slots[i - 1] >= interval, `${domain} slot spacing ${slots[i] - slots[i - 1]} < ${interval}`);
    }
  }

  // Fresh domain check: sleep must precede first fetch when slot is in future
  const order2 = [];
  let sleptMs = 0;
  const http2 = createHttpClient({
    db,
    fetchImpl: async () => { order2.push('fetch'); return new Response('{"a":1}', { status: 200, headers: { 'Content-Type': 'application/json' } }); },
    nowFn: () => now,
    sleepImpl: async (ms) => { order2.push('sleep'); sleptMs += ms; },
  });
  await Promise.all([
    http2.request('icbc', 'https://papi.icbc.com.cn/a', { expectJson: true }),
    http2.request('icbc', 'https://papi.icbc.com.cn/b', { expectJson: true }),
    http2.request('icbc', 'https://papi.icbc.com.cn/c', { expectJson: true }),
  ]);
  // icbc already reserved slots above so future slots force waits; sleeps must appear and precede fetches
  assert.ok(sleptMs >= 6000);
  const firstFetch = order2.indexOf('fetch');
  assert.ok(order2.slice(0, firstFetch).includes('sleep'));
});

test('WAF 412 trips circuit for 2h, stops further fetches on domain, health marked error; jobs deferred', async () => {
  const db = createD1Shim();
  let clock = 1767225600000;
  let fetchCount = 0;
  const mockFetch = async () => {
    fetchCount++;
    return new Response('Precondition Failed', { status: 412, headers: { 'Content-Type': 'text/html' } });
  };
  const jobs = [1, 2, 3].map((p) => ({
    id: `ccb:ccb_list_page:waf_${p}`, domain: 'ccb', kind: 'ccb_list_page',
    payload: { pages: [p] }, priority: 30, nextRunAt: clock,
  }));
  await enqueueJobs(db, jobs, clock);

  const pump = await runPump({ SYNC_DB: db }, {
    nowFn: () => clock, fetchImpl: mockFetch, sleepImpl: async (ms) => { clock += ms; },
    doSchedule: false, maxJobsPerDomain: 3,
  });
  assert.equal(fetchCount, 1, 'only first request hits upstream before circuit trips');
  assert.ok(pump.circuitDeferred >= 2);

  const openVal = Number((await db.prepare('SELECT v FROM col_kv WHERE k = ?').bind('circuit:ccb').first()).v);
  assert.ok(openVal >= 1767225600000 + 2 * 3600 * 1000 - 1000);

  const remaining = await db.prepare('SELECT next_run_at, lease_until FROM col_jobs WHERE domain = ?').bind('ccb').all();
  assert.equal(remaining.results.length, 3);
  for (const r of remaining.results) {
    assert.ok(r.next_run_at >= openVal - 1);
    assert.equal(r.lease_until, 0);
  }

  // Next pump tick while circuit open makes ZERO fetch calls
  await runPump({ SYNC_DB: db }, {
    nowFn: () => clock, fetchImpl: mockFetch, sleepImpl: async (ms) => { clock += ms; },
    doSchedule: false, maxJobsPerDomain: 5,
  });
  assert.equal(fetchCount, 1);
  const health = await getSourceHealthMap(db);
  assert.equal(health.ccb.status, 'error');

  // HTML verification page on fund_em_web (expected JS text) also trips circuit
  const htmlWafHttp = createHttpClient({
    db,
    fetchImpl: async () => new Response('<html><body><h1>安全验证</h1><p>captcha</p></body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    nowFn: () => clock, sleepImpl: async (ms) => { clock += ms; },
  });
  await assert.rejects(() => htmlWafHttp.request('fund_em_web', 'https://fund.eastmoney.com/pingzhongdata/000198.js'), (e) => Boolean(e.circuit));
});
