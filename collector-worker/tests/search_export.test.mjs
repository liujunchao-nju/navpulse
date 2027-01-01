import test from 'node:test';
import assert from 'node:assert/strict';
import { createD1Shim } from './helpers/d1Shim.mjs';
import { upsertCrossSection, mergeAndSaveCurves, kvSetJson } from '../src/lib/store.js';
import { readShardJson, gunzipToString } from '../src/lib/codec.js';
import { runPump } from '../src/lib/runner.js';

// Independent 30-line client search simulator per SHARDS.md section 5.
async function makeClientSearch(db) {
  const load = async (p) => {
    const r = await db.prepare('SELECT bytes FROM pub_shards WHERE path = ?').bind(p).first();
    return r ? JSON.parse(await gunzipToString(r.bytes)) : null;
  };
  return async (q) => {
    const ql = q.toLowerCase();
    let ids = null;
    const chars = Array.from(new Set(Array.from(q).filter((c) => !/[\dA-Za-z\s\(\)（）\-\.,\:\;]/.test(c))));
    if (chars.length) {
      for (const ch of chars) {
        const obj = (await load(`search/char/${ch.codePointAt(0) % 64}.json`)) || {};
        const list = obj[ch] || [];
        ids = ids === null ? list : ids.filter((x) => new Set(list).has(x));
      }
    } else if (q.length >= 2 && /^[A-Za-z0-9]/.test(q)) {
      ids = (await load(`search/cp/${q.slice(0, 2).toLowerCase()}.json`)) || [];
    } else return [];
    const blocks = [...new Set(ids.map((id) => Math.floor(id / 1000) * 1000))];
    const cache = {};
    for (const b of blocks) cache[b] = (await load(`search/rows/${b}.json`)) || [];
    const out = [];
    for (const id of ids) {
      const b = Math.floor(id / 1000) * 1000;
      const item = (cache[b] || [])[id - b];
      if (!item) continue;
      const hit = chars.length ? item[2].toLowerCase().includes(ql)
        : (item[1].toLowerCase().includes(ql) || item[0].toLowerCase().includes(ql) || item[2].toLowerCase().includes(ql));
      if (hit) out.push(item);
    }
    return out;
  };
}

async function drainInternalJobs(env, maxRounds = 300, nowMs = 1767225600000) {
  for (let i = 0; i < maxRounds; i++) {
    await runPump(env, { nowMs, doSchedule: false, internalJobsPerRound: 8 });
    const left = await env.SYNC_DB.prepare('SELECT COUNT(*) AS c FROM col_jobs').first();
    if (Number(left.c) === 0) return i + 1;
  }
  throw new Error('export chain did not finish within rounds');
}

test('inverted search shards recall Chinese & code queries via full export chain (500 items)', async () => {
  const db = createD1Shim();
  const env = { SYNC_DB: db };
  const names = [
    '华夏成长混合', '中银理财-稳富固收增强', '招银理财招睿添金日开4号', '易方达蓝筹精选混合',
    '工银瑞信货币A', '博时信用债券', '嘉实沪深300ETF联接',
  ];
  const recs = [];
  for (let i = 0; i < 500; i++) {
    const name = i === 0 ? '华夏成长混合A' : (i === 1 ? '中银理财-稳富固收增强A' : names[i % names.length] + `${i}`);
    const code = i === 2 ? '120034GH' : (i === 3 ? '000001' : (i === 4 ? 'WFDY1D1A' : String(100000 + i)));
    const key = code === '120034GH' ? 'icbc:120034GH' : (code === 'WFDY1D1A' ? 'icbc:WFDY1D1A' : `fund:${code}`);
    recs.push({
      key, code, name, mgr: '测试管理人', uk: 'nav', nd: '2026-12-31', nav: 1.1 + i * 0.001,
      w: null, y7: null, st: 'open', src: key.split(':')[0],
    });
  }
  await upsertCrossSection(db, recs, 'funds', 1767225600000);

  await db.prepare('INSERT INTO col_jobs(id, domain, kind, payload, priority, next_run_at) VALUES(?,?,?,?,?,?)')
    .bind('exp:init', 'internal', 'export_start', '{}', 40, 1767225600000).run();
  await drainInternalJobs(env);

  const search = await makeClientSearch(db);
  const manifest = await readShardJson(db, 'manifest.json');
  assert.ok(manifest, 'manifest.json published');
  assert.equal(manifest.search_index.count, 500);
  assert.ok(manifest.search_index.hash.length === 64);
  assert.ok(manifest.aliases.hash.length === 64);

  const r1 = await search('成长');
  assert.ok(r1.some((it) => it[0] === recs[0].key));
  assert.ok(r1.every((it) => it[2].includes('成长')));

  const r2 = await search('稳富');
  assert.ok(r2.some((it) => it[0] === recs[1].key));
  assert.ok(r2.every((it) => it[2].includes('稳富')));

  const r3 = await search('000001');
  assert.ok(r3.some((it) => it[1] === '000001'));

  const r4 = await search('WFDY');
  assert.ok(r4.some((it) => it[1] === 'WFDY1D1A'));

  const aliases = await readShardJson(db, 'aliases.json');
  assert.equal(aliases['WFDY1D1A01'], 'icbc:WFDY1D1A');
});

test('multi-stage export writes 3,500 cross-section items & 200 curves with consistent manifest hashes', async () => {
  const db = createD1Shim();
  const env = { SYNC_DB: db };
  const now = 1767225600000;

  // 2,500 funds (forces 2 parts: 2000 + 500) + 1,000 ccb = 3,500 total
  const funds = [];
  for (let i = 0; i < 2500; i++) {
    const code = String(i).padStart(6, '0');
    funds.push({ key: `fund:${code}`, code, name: `测试基金${i}`, uk: 'nav', nd: '2026-12-31', nav: 1 + i * 0.0001, st: 'open' });
  }
  await upsertCrossSection(db, funds, 'funds', now);
  const ccbs = [];
  for (let i = 0; i < 1000; i++) {
    const code = `JX${String(i).padStart(15, '0')}`;
    ccbs.push({ key: `ccb:${code}`, code, name: `建行产品${i}`, uk: 'nav', nd: '2026-12-30', nav: 1.05, st: 'unknown' });
  }
  await upsertCrossSection(db, ccbs, 'ccb', now);

  const curves = [];
  for (let i = 0; i < 200; i++) {
    const key = i < 100 ? `fund:${String(i).padStart(6, '0')}` : `ccb:JX${String(i - 100).padStart(15, '0')}`;
    curves.push({
      providerKey: key,
      type: 'nav',
      points: [
        { date: '2026-12-30', unit_nav: 1.01 + i * 0.001, change_pct: 0.12 },
        { date: '2026-12-31', unit_nav: 1.02 + i * 0.001, change_pct: -0.05 },
      ],
    });
  }
  await mergeAndSaveCurves(db, curves, now);

  await db.prepare('INSERT INTO col_jobs(id, domain, kind, payload, priority, next_run_at) VALUES(?,?,?,?,?,?)')
    .bind('exp:init2', 'internal', 'export_start', '{}', 40, now).run();

  // Simulate multi-round Cron ticks with small bounded internal jobs per tick
  const rounds = await drainInternalJobs(env, 500, now);
  assert.ok(rounds > 1, `export must span multiple rounds (ran in ${rounds})`);

  const manifest = await readShardJson(db, 'manifest.json');
  assert.equal(manifest.schema, 2);
  assert.equal(manifest.cross_section.funds.count, 2500);
  assert.equal(manifest.cross_section.funds.parts.length, 2);
  assert.deepEqual(manifest.cross_section.funds.parts, ['cs/funds.0.json', 'cs/funds.1.json']);
  assert.equal(manifest.cross_section.ccb.count, 1000);
  assert.equal(manifest.cross_section.ccb.parts.length, 1);

  // Read back all 3,500 items from part files and verify completeness
  const allFundRows = [];
  for (const p of manifest.cross_section.funds.parts) {
    const part = await readShardJson(db, p);
    assert.ok(Array.isArray(part) && part.length <= 2000);
    allFundRows.push(...part);
  }
  assert.equal(allFundRows.length, 2500);
  assert.equal(new Set(allFundRows.map((r) => r[0])).size, 2500);
  assert.equal(manifest.stats.cross_section_total, 3500);

  // Verify curve bucket hashes match stored shards and non-empty buckets decode to curve objects
  let nonNullBuckets = 0;
  for (let b = 0; b < 256; b++) {
    const h = manifest.curve_buckets.hashes[String(b)];
    const row = await db.prepare('SELECT sha256, byte_len FROM pub_shards WHERE path = ?').bind(`curves/${b}.json`).first();
    if (h) {
      nonNullBuckets++;
      assert.ok(row, `curve bucket shard curves/${b}.json must exist`);
      assert.equal(row.sha256, h);
      const obj = await readShardJson(db, `curves/${b}.json`);
      for (const k of Object.keys(obj)) assert.equal((k.length ? (await import('../src/lib/codec.js')).bucketOf(k) : -1), b);
    }
  }
  assert.ok(nonNullBuckets > 0);
  assert.equal(manifest.stats.curve_total, 200);
  assert.ok(manifest.search_index.hash && manifest.search_index.count === 3500);
});
