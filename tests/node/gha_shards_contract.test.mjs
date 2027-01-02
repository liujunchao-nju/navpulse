import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

import { exportShardsToDir } from '../../scripts/lib/export_shards_fs.mjs';
import { computeSeriesReturns } from '../../collector-worker/src/lib/yieldCalc.js';
import {
  encodeCrossSectionItem, mergeCurvePoints, sha256Hex, dayNum, isoFromDayNum, bjParts,
} from '../../collector-worker/src/lib/codec.js';
import { createClientSearcher } from '../../collector-worker/src/lib/search.js';
import { VERIFIED_ALIASES } from '../../collector-worker/src/lib/seeds.js';
import { unpackCurve, decodeCrossRow, bucketOf } from '../../src/data/shardCodec.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const NOW_MS = Date.parse('2027-01-05T04:00:00.000Z'); // 北京 2027-01-05 12:00:00
const TODAY_BJ = '2027-01-05';

function mkTmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

function pad(n, w) { return String(n).padStart(w, '0'); }
function cmpStr(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

function walkRel(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkRel(full, base, out);
    else if (e.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

function isoOff(baseIso, off) { return isoFromDayNum(dayNum(baseIso) + off); }

// 构造确定性多组截面与曲线（funds > 2000 触发 2 片；总数 > 3000 触发多个 search/rows 块）
function buildRichFixture() {
  const groups = { funds: [], ccb: [], icbc: [], cmb: [], bocwm: [], etfs: [] };

  for (let i = 0; i < 2300; i++) {
    if (i === 198) {
      groups.funds.push(encodeCrossSectionItem({
        key: 'fund:000198', code: '000198', name: '天弘余额宝货币', mgr: '天弘基金', uk: 'income',
        nd: '2027-01-04', nav: null, w: 0.3681, y7: 1.42, rk: '', st: 'open', src: 'fund',
        ex: [null, null, null, 1.35, 1.38, 1.4, 1.41],
      }));
    } else if (i === 1981) {
      groups.funds.push(encodeCrossSectionItem({
        key: 'fund:110022', code: '110022', name: '易方达消费行业股票成长', mgr: '易方达基金', uk: 'nav',
        nd: '2027-01-04', nav: 2.34567, w: null, y7: null, rk: 'R3', st: 'open', src: 'fund',
        ex: [null, '开放式', 100, 3.2, 4.5, 8.9, 0.5],
      }));
    } else if (i === 2299) {
      // 节假日预披露未来点：截面 as_of 与 push-digest 都必须排除
      groups.funds.push(encodeCrossSectionItem({
        key: 'fund:002299', code: '002299', name: '预披露未来净值基金', uk: 'nav',
        nd: '2027-01-08', nav: 1.2345, st: 'open', src: 'fund',
      }));
    } else if (i === 2298) {
      // 纯目录条目：nd 为空，不进 push-digest
      groups.funds.push(encodeCrossSectionItem({
        key: 'fund:002298', code: '002298', name: '目录基金无净值', uk: 'nav',
        nd: '', nav: null, st: 'unknown', src: 'fund',
      }));
    } else {
      const code = pad(i, 6);
      groups.funds.push(encodeCrossSectionItem({
        key: `fund:${code}`, code, name: `成长精选基金第${i}号`, uk: 'nav',
        nd: '2027-01-04', nav: 1 + i * 0.0001, st: 'open', src: 'fund',
        ex: [null, null, 1000, 1.1, 2.2, 3.3, 0.2],
      }));
    }
  }

  for (let i = 0; i < 600; i++) {
    const code = `CCB${pad(i, 5)}`;
    groups.ccb.push(encodeCrossSectionItem({
      key: `ccb:${code}`, code, name: `建信稳健固收${i}号`, mgr: '建信理财', uk: 'nav',
      nd: '2027-01-03', nav: 1.01 + i * 0.0002, rk: 'R2', st: 'open', src: 'ccb',
      ex: ['Z7000123', '90天', 1000, 2.1, 2.8, 3.5, 1.9],
    }));
  }
  for (let i = 0; i < 300; i++) {
    const code = `21GS${pad(i, 4)}`;
    groups.icbc.push(encodeCrossSectionItem({
      key: `icbc:${code}`, code, name: `工银理财鑫添益${i}`, mgr: '工银理财', uk: 'nav',
      nd: '2027-01-04', nav: 1.05 + i * 0.0003, rk: 'R2', st: 'open', src: 'icbc',
    }));
  }
  groups.icbc.push(encodeCrossSectionItem({
    key: 'icbc:WFDY1D1A', code: 'WFDY1D1A', name: '工银万利丰盈1号', mgr: '工银理财', uk: 'income',
    nd: '2027-01-04', w: 0.41, y7: 1.5, st: 'open', src: 'icbc',
  }));

  for (let i = 0; i < 50; i++) {
    const code = `CMB${pad(i, 5)}`;
    groups.cmb.push(encodeCrossSectionItem({
      key: `cmb:${code}`, code, name: i === 7 ? '招睿添金成长6个月持有' : `招银理财朝招金${i}号`,
      mgr: '招银理财', uk: 'nav', nd: '2027-01-04', nav: 1.02 + i * 0.001, rk: 'R2', st: 'open', src: 'cmb',
    }));
  }
  for (let i = 0; i < 20; i++) {
    const code = `LXTT${pad(i, 3)}`;
    groups.bocwm.push(encodeCrossSectionItem({
      key: `bocwm:${code}`, code, name: `中银理财乐享天天${i}`, mgr: '中银理财', uk: 'income',
      nd: '2027-01-04', w: 0.35, y7: 1.3, st: 'open', src: 'bocwm',
    }));
  }
  for (let i = 0; i < 16; i++) {
    const secid = `sh${pad(510300 + i, 6)}`;
    const code = secid.slice(2);
    groups.etfs.push(encodeCrossSectionItem({
      key: `tencent:${secid}`, code, name: i === 0 ? '沪深300ETF华泰柏瑞' : `宽基ETF${i}`, uk: 'market',
      nd: '2027-01-05', nav: 4.1 + i * 0.01, st: 'open', src: 'tencent',
    }));
  }

  // 曲线：420 点原始数组、420 点 packed（超过 370 都应在导出时截为最近 370 点）
  const curves = {};
  const navRaw = [];
  for (let k = 0; k < 420; k++) {
    navRaw.push({ date: isoOff('2026-12-31', -(419 - k)), unit_nav: 2 + k * 0.001, change_pct: 0.05 });
  }
  // 追加 1 个未来预披露点（曲线允许保留，截断到 370 点时也在内）
  const navRawWithFuture = navRaw.concat([{ date: '2027-01-08', unit_nav: 2.5, change_pct: 0.1 }]);
  curves['fund:110022'] = navRawWithFuture;

  const incRaw = [];
  for (let k = 0; k < 420; k++) {
    incRaw.push({ date: isoOff('2026-12-31', -(419 - k)), wanshou: 0.35 + (k % 7) * 0.01, yield7d_pct: 1.4 });
  }
  curves['fund:000198'] = mergeCurvePoints(null, incRaw, 'income', 500).curve; // packed 输入

  curves['tencent:sh510300'] = {
    type: 'market',
    points: navRaw.slice(0, 120).map((p) => ({ date: p.date, unit_nav: 4 + (p.unit_nav - 2) })),
  };

  for (const r of groups.ccb) {
    curves[r[0]] = { type: 'nav', points: navRaw.slice(0, 30).map((p, idx) => ({ date: p.date, unit_nav: 1 + (r[6] % 0.01) + idx * 0.0001 })) };
  }

  return { groups, curves };
}

function totalRowsOf(groups) {
  return Object.values(groups).reduce((s, arr) => s + arr.length, 0);
}

test('1. exportShardsToDir 端到端：版本目录、顶层副本、370 点曲线、13 列反向解包、真实内容 hash、搜索、push-digest、_headers 与 2 版保留', async (t) => {
  const tmp = mkTmp(t, 'np-exp-e2e-');
  const { groups, curves } = buildRichFixture();
  const out1 = path.join(tmp, 'out1');
  const nowMs = NOW_MS;

  const r1 = await exportShardsToDir({
    outDir: out1, groupsMap: groups, curvesMap: curves,
    aliases: VERIFIED_ALIASES,
    sourcesHealth: [{ provider: 'icbc', status: 'ok', message: 'icbc lane ok' }],
    nowMs,
  });
  const m = readJson(path.join(out1, 'manifest.json'));
  const expectedN = totalRowsOf(groups);

  assert.equal(m.version, r1.version);
  assert.match(m.version, /^gha-20270105-120000-[0-9a-f]{8}$/);
  assert.equal(m.schema, 2);
  assert.equal(m.shard_base, `releases/${m.version}/`);
  assert.equal(m.generated_at, '2027-01-05 12:00:00');
  assert.equal(m.generated_tz, 'Asia/Shanghai');
  assert.equal(m.stats.cross_section_total, expectedN);
  assert.ok(expectedN >= 1000);

  const relRoot = path.join(out1, m.shard_base.replace(/\/$/, ''));
  assert.ok(fs.existsSync(relRoot), 'release dir must exist');

  // 顶层副本与 release 目录内对应分片逐文件字节一致，且互不残留多余文件
  for (const sub of ['cs', 'curves', 'search']) {
    const relFiles = walkRel(path.join(relRoot, sub), path.join(relRoot, sub)).sort();
    const topFiles = walkRel(path.join(out1, sub), path.join(out1, sub)).sort();
    assert.deepEqual(topFiles, relFiles, `top-level ${sub} file set matches release dir`);
    for (const f of relFiles) {
      assert.ok(fs.readFileSync(path.join(relRoot, sub, f)).equals(fs.readFileSync(path.join(out1, sub, f))), `bytes equal for ${sub}/${f}`);
    }
  }
  assert.ok(fs.readFileSync(path.join(relRoot, 'aliases.json')).equals(fs.readFileSync(path.join(out1, 'aliases.json'))));

  // 截面 13 列、分片上限 2000、provider_key 排序、part_shas、hash、as_of
  assert.equal(m.cross_section.funds.count, 2300);
  assert.equal(m.cross_section.funds.parts.length, 2);
  assert.deepEqual(m.cross_section.funds.parts, ['cs/funds.0.json', 'cs/funds.1.json']);
  assert.equal(m.cross_section.funds.part_shas.length, 2);
  assert.equal(m.cross_section.funds.as_of, '2027-01-04', 'as_of excludes future holiday pre-disclosed nd');

  for (const g of Object.keys(groups)) {
    const entry = m.cross_section[g];
    const expectedKeys = groups[g].map((r) => r[0]).sort(cmpStr);
    const gotKeys = [];
    let prevKey = null;
    entry.part_shas.forEach((sha) => assert.match(sha, /^[0-9a-f]{64}$/));
    for (let i = 0; i < entry.parts.length; i++) {
      const relPart = entry.parts[i];
      const content = fs.readFileSync(path.join(relRoot, relPart), 'utf8');
      assert.equal(entry.part_shas[i], await sha256Hex(content), `part_shas[${i}] matches sha256 of file content`);
      const rows = JSON.parse(content);
      assert.ok(Array.isArray(rows) && rows.length <= 2000 && rows.length > 0);
      for (const row of rows) {
        assert.equal(row.length, 13);
        assert.ok(prevKey === null || prevKey < row[0], 'rows sorted ascending by provider_key');
        prevKey = row[0];
        const dec = decodeCrossRow(row); // src/data/shardCodec.js 反向解包
        assert.ok(dec);
        assert.equal(dec.provider_key, row[0]);
        assert.equal(dec.key, row[0]);
        assert.equal(dec.code, row[1]);
        assert.equal(dec.name, row[2]);
        assert.equal(dec.nav_date, row[5]);
        assert.equal(dec.provider, row[11]);
        if (row[4] === 'income') {
          assert.equal(dec.unit_kind, 'income');
          assert.equal(dec.unit_nav, null, 'income row never puts wanshou into nav');
          assert.equal(dec.wanshou, row[7]);
        } else if (row[4] === 'market') {
          assert.equal(dec.unit_kind, 'market');
          assert.equal(dec.unit_nav, row[6]);
        } else {
          assert.equal(dec.unit_kind, 'nav');
          assert.equal(dec.unit_nav, row[6]);
        }
        const ex = Array.isArray(row[12]) ? row[12] : [];
        assert.equal(dec.ret_1m_pct, ex[3] ?? null);
        assert.equal(dec.ret_3m_pct, ex[4] ?? null);
        assert.equal(dec.ret_1y_pct, ex[5] ?? null);
        assert.equal(dec.ret_7d_pct, ex[6] ?? null);
        gotKeys.push(row[0]);
      }
    }
    assert.deepEqual(gotKeys, expectedKeys, `group ${g} exported keys match input set`);
    assert.equal(entry.hash, await sha256Hex(entry.part_shas.join('')));
    assert.equal(entry.count, gotKeys.length);
  }

  // 曲线桶：256 个 hash 槽、370 点截断、shardCodec.unpackCurve 反解
  assert.equal(m.curve_buckets.count, 256);
  assert.equal(Object.keys(m.curve_buckets.hashes).length, 256);
  for (let b = 0; b < 256; b++) {
    const h = m.curve_buckets.hashes[String(b)];
    const file = path.join(relRoot, 'curves', `${b}.json`);
    if (h === null) assert.equal(fs.existsSync(file), false, `empty bucket ${b} file must not be written`);
    else {
      assert.ok(fs.existsSync(file), `non-empty bucket ${b} file exists`);
      assert.equal(h, await sha256Hex(fs.readFileSync(file, 'utf8')), `bucket ${b} hash matches file bytes`);
    }
  }

  const findBucketObj = (pk) => {
    const b = bucketOf(pk);
    assert.equal(b, bucketOf(pk));
    return readJson(path.join(relRoot, 'curves', `${b}.json`))[pk];
  };
  const navPacked = findBucketObj('fund:110022');
  assert.equal(navPacked.rows.length, 370);
  assert.equal(navPacked.t, 'nav');
  const navUnpacked = unpackCurve(navPacked); // src/data/shardCodec.js
  assert.equal(navUnpacked.unit_kind, 'nav');
  assert.equal(navUnpacked.series.length, 370);
  // 421 个输入点（含未来预披露点）保留最后 370 个 -> 首个保留点对应原序列下标 51
  const expectedFirstDate = isoOff('2026-12-31', -(419 - 51));
  assert.equal(navUnpacked.series[0].date, expectedFirstDate);
  assert.ok(Math.abs(navUnpacked.price_map[expectedFirstDate] - (2 + 51 * 0.001)) < 1e-9);
  assert.equal(navUnpacked.series[navUnpacked.series.length - 1].date, '2027-01-08');

  const incPacked = findBucketObj('fund:000198');
  assert.equal(incPacked.rows.length, 370);
  assert.equal(incPacked.t, 'income');
  const incUnpacked = unpackCurve(incPacked);
  assert.equal(incUnpacked.unit_kind, 'income');
  assert.equal(incUnpacked.series.length, 370);
  const incSampleDate = incUnpacked.series[10].date;
  assert.equal(incSampleDate, isoOff('2026-12-31', -(419 - 60)));
  assert.ok(Math.abs(incUnpacked.income_map[incSampleDate].wanshou - (0.35 + (60 % 7) * 0.01)) < 1e-9);
  assert.ok(Math.abs(incUnpacked.income_map[incSampleDate].yield7d_pct - 1.4) < 1e-9);

  const mktUnpacked = unpackCurve(findBucketObj('tencent:sh510300'));
  assert.equal(mktUnpacked.unit_kind, 'market');
  assert.ok(mktUnpacked.series.length >= 100 && mktUnpacked.series.length <= 120);

  // 搜索：所有分片真实内容 sha256 按路径排序拼接后再 sha256
  const searchFiles = walkRel(path.join(relRoot, 'search'), relRoot).sort(cmpStr);
  assert.equal(searchFiles.filter((p) => p.startsWith('search/char/')).length, 64, 'all 64 char shards written');
  const expectedRowBlocks = Math.ceil(expectedN / 1000);
  assert.equal(searchFiles.filter((p) => p.startsWith('search/rows/')).length, expectedRowBlocks);
  for (let b = 0; b < 64; b++) assert.ok(searchFiles.includes(`search/char/${b}.json`));

  const contentShas = [];
  for (const rel of searchFiles) contentShas.push(await sha256Hex(fs.readFileSync(path.join(relRoot, rel), 'utf8')));
  const expectedSearchHash = await sha256Hex(contentShas.join(''));
  assert.equal(m.search_index.hash, expectedSearchHash, 'search_index.hash is sha256 of content-sha list ordered by path');
  assert.notEqual(m.search_index.hash, await sha256Hex(searchFiles.join('')), 'must not hash filenames only');
  assert.equal(m.search_index.count, expectedN);
  assert.equal(m.search_index.block_size, 1000);
  assert.equal(m.search_index.char_buckets, 64);
  assert.ok(Array.isArray(m.search_index.cp_prefixes) && m.search_index.cp_prefixes.includes('wf'));

  const allSearchRows = [];
  for (let bs = 0; bs < expectedN; bs += 1000) {
    const blk = readJson(path.join(relRoot, 'search', 'rows', `${bs}.json`));
    assert.ok(Array.isArray(blk) && blk.length > 0 && blk.length <= 1000);
    allSearchRows.push(...blk);
  }
  assert.equal(allSearchRows.length, expectedN);
  for (let i = 1; i < allSearchRows.length; i++) assert.ok(allSearchRows[i - 1][0] < allSearchRows[i][0], 'global id order strictly ascending');

  const searcherOnRelease = createClientSearcher(
    async (rel) => readJson(path.join(relRoot, rel)),
    async () => readJson(path.join(relRoot, 'aliases.json')),
  );
  const s1 = await searcherOnRelease('招睿添');
  assert.ok(s1.items.some((it) => it[2].includes('招睿添')), 'Chinese substring inverted search finds CMB item');
  const s2 = await searcherOnRelease('成长精选基金第7号');
  assert.ok(s2.items.some((it) => it[2] === '成长精选基金第7号'));
  const s3 = await searcherOnRelease('WFDY1D1A');
  assert.ok(s3.items.some((it) => it[0] === 'icbc:WFDY1D1A'), 'code prefix search finds ICBC item');
  const s4 = await searcherOnRelease('icbc:WFDY1D1A');
  assert.ok(s4.items.some((it) => it[0] === 'icbc:WFDY1D1A'), 'provider_key search works');
  const s5 = await searcherOnRelease('WFDY1D1A01');
  assert.equal(s5.aliasTarget, 'icbc:WFDY1D1A', 'verified alias resolves');

  // 旧客户端（忽略 shard_base、直接读顶层路径）也能完整搜索
  const searcherTopLevel = createClientSearcher(async (rel) => readJson(path.join(out1, rel)), async () => readJson(path.join(out1, 'aliases.json')));
  const sTop = await searcherTopLevel('招睿添');
  assert.deepEqual(sTop.items.map((x) => x[0]), s1.items.map((x) => x[0]));

  // push-digest.json
  const pd = readJson(path.join(out1, 'push-digest.json'));
  assert.equal(pd.version, m.version);
  assert.equal(pd.generated_at, m.generated_at);
  assert.deepEqual(pd.items['fund:000198'], ['2027-01-04', 'w:0.3681', '天弘余额宝货币']);
  assert.deepEqual(pd.items['fund:110022'], ['2027-01-04', 'n:2.34567', '易方达消费行业股票成长']);
  assert.equal('fund:002299' in pd.items, false, 'future nd excluded from push-digest');
  assert.equal('fund:002298' in pd.items, false, 'empty nd excluded from push-digest');
  let expectedDigestCount = 0;
  for (const row of allSearchRows) if (row[5] && row[5] <= TODAY_BJ) expectedDigestCount++;
  assert.equal(Object.keys(pd.items).length, expectedDigestCount);

  // _headers 精确契约（CORS 仅全局声明一次、缓存规则互斥避免 CF Pages 合并重复头）
  const headersText = fs.readFileSync(path.join(out1, '_headers'), 'utf8');
  const expectedHeaders = [
    '/*',
    '  Access-Control-Allow-Origin: *',
    '',
    '/releases/*',
    '  Cache-Control: public, max-age=31536000, immutable',
    '',
    '/manifest.json',
    '  Cache-Control: no-cache',
    '',
    '/push-digest.json',
    '  Cache-Control: no-cache',
    '',
    '/cs/*',
    '  Cache-Control: no-cache',
    '',
    '/curves/*',
    '  Cache-Control: no-cache',
    '',
    '/search/*',
    '  Cache-Control: no-cache',
    '',
    '/aliases.json',
    '  Cache-Control: no-cache',
    '',
  ].join('\n');
  assert.equal(headersText, expectedHeaders);

  // build_summary.json
  const bs = readJson(path.join(out1, 'build_summary.json'));
  assert.equal(bs.ok, true);
  assert.ok(bs.max_file_bytes < 20 * 1024 * 1024);
  assert.ok(bs.files_total < 12000);
  assert.ok(bs.cross_section_total >= 1000);

  // 保留最近 2 个 releases（新目录复制 prevReleasesDir；复用旧目录清理最老版本与旧顶层文件）
  const r2 = await exportShardsToDir({
    outDir: path.join(tmp, 'out2'), groupsMap: groups, curvesMap: curves, nowMs: nowMs + 60000,
    prevManifest: m, prevReleasesDir: path.join(out1, 'releases'),
  });
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'out2', 'releases')).sort(cmpStr), [r1.version, r2.version].sort(cmpStr));

  // 第 3 次复用 out2，并缩减曲线让部分旧桶变空 -> 顶层旧桶文件必须被清理
  const fewerCurves = { 'fund:000198': curves['fund:000198'] };
  const r3 = await exportShardsToDir({
    outDir: path.join(tmp, 'out2'), groupsMap: groups, curvesMap: fewerCurves, nowMs: nowMs + 120000,
    prevManifest: r2.manifest, prevReleasesDir: path.join(tmp, 'out2', 'releases'),
  });
  const keptReleases = fs.readdirSync(path.join(tmp, 'out2', 'releases')).sort(cmpStr);
  assert.equal(keptReleases.length, 2, 'at most 2 release dirs retained');
  assert.deepEqual(keptReleases, [r2.version, r3.version].sort(cmpStr));
  assert.equal(keptReleases.includes(r1.version), false, 'oldest release pruned');
  const nonNullBucketsV3 = Object.values(r3.manifest.curve_buckets.hashes).filter(Boolean).length;
  assert.equal(walkRel(path.join(tmp, 'out2', 'curves')).length, nonNullBucketsV3, 'top-level curves has no stale bucket files');
});

test('2. 组级 85% 缩水保护：沿用旧组标 stale、边界 85% 与小基数、缺 prevGroupsData 回退及发布前硬断言', async (t) => {
  const tmp = mkTmp(t, 'np-shrink-');
  const { groups, curves } = buildRichFixture();
  const outBase = path.join(tmp, 'base');
  const base = await exportShardsToDir({ outDir: outBase, groupsMap: groups, curvesMap: curves, nowMs: NOW_MS });
  const prevManifest = readJson(path.join(outBase, 'manifest.json'));
  const prevCcbRows = groups.ccb; // 600 条
  const prevGroupsData = Object.fromEntries(Object.entries(groups).map(([g, arr]) => [g, arr]));

  const shrunkCcb = [];
  for (let i = 0; i < 10; i++) {
    shrunkCcb.push(encodeCrossSectionItem({ key: `ccb:SHRUNKONLY${i}`, code: `SHRUNKONLY${i}`, name: '缩水异常行', uk: 'nav', nd: '2027-01-05', nav: 1, st: 'open', src: 'ccb' }));
  }

  // 2.1 提供 prevGroupsData：自动沿用 600 条旧组、标 stale、不发布缩水行
  const extraCmb = encodeCrossSectionItem({ key: 'cmb:NEWRISK1', code: 'NEWRISK1', name: '新增招行产品', uk: 'nav', nd: '2027-01-05', nav: 1.08, st: 'open', src: 'cmb' });
  const outShrink = path.join(tmp, 'shrink1');
  const rShrink = await exportShardsToDir({
    outDir: outShrink,
    groupsMap: { ...groups, ccb: shrunkCcb, cmb: groups.cmb.concat([extraCmb]) },
    curvesMap: curves,
    prevManifest,
    prevGroupsData,
    prevReleasesDir: path.join(outBase, 'releases'),
    nowMs: NOW_MS + 60000,
  });
  const mShrink = rShrink.manifest;
  assert.equal(mShrink.cross_section.ccb.count, 600, 'shrunk ccb group reuses old 600 rows');
  assert.equal(mShrink.cross_section.ccb.as_of, prevManifest.cross_section.ccb.as_of);
  const ccbRowsNow = [];
  for (const p of mShrink.cross_section.ccb.parts) ccbRowsNow.push(...readJson(path.join(outShrink, mShrink.shard_base, p)));
  assert.equal(ccbRowsNow.length, 600);
  assert.ok(ccbRowsNow.every((r) => !String(r[0]).startsWith('ccb:SHRUNKONLY')), 'no shrunk rows published');
  assert.equal(mShrink.cross_section.cmb.count, 51, 'non-shrunk group updates normally');
  assert.notEqual(mShrink.sources_health.find((h) => h.provider === 'cmb')?.status, 'stale');
  const healthCcb = mShrink.sources_health.find((h) => h.provider === 'ccb');
  assert.ok(healthCcb, 'ccb health entry exists');
  assert.equal(healthCcb.status, 'stale');
  assert.equal(healthCcb.count, 600);
  assert.match(healthCcb.message, /缩水|85%/);

  // 搜索索引也必须与沿用的旧组一致（能搜到未在 10 条缩水样本里的旧建行产品）
  const searcher = createClientSearcher(
    async (rel) => readJson(path.join(outShrink, mShrink.shard_base, rel)),
    async () => ({ ...VERIFIED_ALIASES }),
  );
  const foundOld = await searcher('CCB00599');
  assert.ok(foundOld.items.some((it) => it[0] === 'ccb:CCB00599'), 'reused old ccb rows searchable in new global search index');

  // 2.2 精确边界：600*0.85=510 -> 510 条不触发（>=85%），509 条触发；prevCount<50 的组不触发
  const r510 = await exportShardsToDir({
    outDir: path.join(tmp, 'shrink510'), groupsMap: { ...groups, ccb: groups.ccb.slice(0, 510) },
    curvesMap: curves, prevManifest, prevGroupsData, skipMinTotalGuard: true, nowMs: NOW_MS + 120000,
  });
  assert.equal(r510.manifest.cross_section.ccb.count, 510);
  assert.notEqual(r510.manifest.sources_health.find((h) => h.provider === 'ccb')?.status, 'stale');

  const r509 = await exportShardsToDir({
    outDir: path.join(tmp, 'shrink509'), groupsMap: { ...groups, ccb: groups.ccb.slice(0, 509) },
    curvesMap: curves, prevManifest, prevGroupsData, skipMinTotalGuard: true, nowMs: NOW_MS + 180000,
  });
  assert.equal(r509.manifest.cross_section.ccb.count, 600);
  assert.equal(r509.manifest.sources_health.find((h) => h.provider === 'ccb')?.status, 'stale');

  const rSmall = await exportShardsToDir({
    outDir: path.join(tmp, 'shrinkSmall'), groupsMap: { ...groups, bocwm: groups.bocwm.slice(0, 3) },
    curvesMap: curves, prevManifest, prevGroupsData, skipMinTotalGuard: true, nowMs: NOW_MS + 240000,
  });
  assert.equal(rSmall.manifest.cross_section.bocwm.count, 3, 'prevCount < 50 group not guarded by 85%');

  // 2.3 不传 prevGroupsData 时，从 prevReleasesDir 读回旧组，同样严禁发布缩水行
  const rNoPrevData = await exportShardsToDir({
    outDir: path.join(tmp, 'shrinkNoData'), groupsMap: { ...groups, ccb: shrunkCcb },
    curvesMap: curves, prevManifest, prevReleasesDir: path.join(outBase, 'releases'),
    nowMs: NOW_MS + 300000,
  });
  assert.equal(rNoPrevData.manifest.cross_section.ccb.count, 600);
  assert.equal(rNoPrevData.manifest.sources_health.find((h) => h.provider === 'ccb')?.status, 'stale');

  // 2.4 硬断言：总数 < 1000 默认拒绝、skipMinTotalGuard 可关闭
  const tinyGroups = { funds: groups.funds.slice(0, 20), etfs: groups.etfs.slice(0, 5) };
  await assert.rejects(
    exportShardsToDir({ outDir: path.join(tmp, 'tinyFail'), groupsMap: tinyGroups, curvesMap: {}, nowMs: NOW_MS }),
    /cross_section_total|hard assertion/,
  );
  const tinySummary = readJson(path.join(tmp, 'tinyFail', 'build_summary.json'));
  assert.equal(tinySummary.ok, false, 'failed build writes build_summary.json with ok=false');
  const tinyOk = await exportShardsToDir({
    outDir: path.join(tmp, 'tinyPass'), groupsMap: tinyGroups, curvesMap: {}, nowMs: NOW_MS, skipMinTotalGuard: true,
  });
  assert.equal(tinyOk.buildSummary.ok, true);

  // 2.5 单文件 >= 20 MiB 拒绝
  const bigName = '大'.repeat(8 * 1024 * 1024); // 8M 个汉字 UTF-8 24MB > 20MiB
  const bigRow = groups.cmb[0].slice();
  bigRow[2] = bigName;
  const bigGroups = { ...groups, cmb: [bigRow] };
  await assert.rejects(
    exportShardsToDir({
      outDir: path.join(tmp, 'bigFail'), groupsMap: bigGroups, curvesMap: {}, nowMs: NOW_MS, skipMinTotalGuard: true,
    }),
    /20 MiB|hard assertion/,
  );
});

test('3. yieldCalc.js 现金类 ret1y：>=180 点、endDay-d<=366 窗口、复利年化公式、300% 上限与 asOfDate', () => {
  const AS_OF = '2026-12-31';
  const mkSeries = (count, wanshou, endIso = AS_OF) => {
    const arr = [];
    for (let i = 0; i < count; i++) arr.push({ date: isoOff(endIso, -(count - 1 - i)), wanshou, yield7d_pct: 1.4 });
    return arr;
  };
  const round2 = (v) => { const r = Math.round(v * 100) / 100; return r === 0 ? 0 : r; };

  // 365 天日频 w=0.4
  const r365 = computeSeriesReturns(mkSeries(365, 0.4), 'income', AS_OF);
  const expected365 = round2((Math.pow(1 + 0.4 / 10000, 365) - 1) * 100);
  assert.ok(r365.ret1y !== null);
  assert.ok(Math.abs(r365.ret1y - expected365) < 1e-9, `ret1y=${r365.ret1y} expected=${expected365}`);
  assert.ok(r365.ret7d !== null && r365.ret1m !== null && r365.ret3m !== null, 'existing income windows still present');

  // 179 点 -> null；180 点 -> 非 null 且公式一致
  assert.equal(computeSeriesReturns(mkSeries(179, 0.4), 'income', AS_OF).ret1y, null);
  const r180 = computeSeriesReturns(mkSeries(180, 0.4), 'income', AS_OF).ret1y;
  let prod180 = 1;
  for (let i = 0; i < 180; i++) prod180 *= (1 + 0.4 / 10000);
  const expected180 = round2((Math.pow(prod180, 365 / 180) - 1) * 100);
  assert.equal(r180, expected180);

  // 窗口恰好 endDay - d = 366 纳入，367 排除
  const base179 = [];
  for (let off = -178; off <= 0; off++) base179.push({ date: isoOff(AS_OF, off), wanshou: 0.4 });
  const with366 = base179.concat([{ date: isoOff(AS_OF, -366), wanshou: 0.4 }]);
  const with367 = base179.concat([{ date: isoOff(AS_OF, -367), wanshou: 0.4 }]);
  assert.ok(computeSeriesReturns(with366, 'income', AS_OF).ret1y !== null, 'offset -366 counted inside <=366 window');
  assert.equal(computeSeriesReturns(with367, 'income', AS_OF).ret1y, null, 'offset -367 excluded from <=366 window');

  // 总数 >=180 但窗口内 <180 -> null
  const oldPts = [];
  for (let off = -500; off <= -321; off++) oldPts.push({ date: isoOff(AS_OF, off), wanshou: 5 });
  const recent50 = [];
  for (let off = -49; off <= 0; off++) recent50.push({ date: isoOff(AS_OF, off), wanshou: 0.4 });
  assert.equal(computeSeriesReturns(oldPts.concat(recent50), 'income', AS_OF).ret1y, null);

  // 异常年化 >300% 拒绝为 null
  assert.equal(computeSeriesReturns(mkSeries(200, 100), 'income', AS_OF).ret1y, null);

  // asOfDate 过滤未来预披露点，不污染 ret1y
  const clean200 = mkSeries(200, 0.4);
  const withFuture = clean200.concat([{ date: isoOff(AS_OF, 3), wanshou: 99 }]);
  assert.deepEqual(computeSeriesReturns(withFuture, 'income', AS_OF), computeSeriesReturns(clean200, 'income', AS_OF));
});

function startMirrorServer(siteDir, manifestObj, opts = {}) {
  const requestedPaths = [];
  const failPaths = new Set();
  const state = { legacyNoShardBase: false };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const pathname = decodeURIComponent(u.pathname);
    requestedPaths.push(pathname);

    if (failPaths.has(pathname)) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('injected upstream failure');
      return;
    }

    const activeManifest = state.legacyNoShardBase
      ? (() => { const c = JSON.parse(JSON.stringify(manifestObj)); delete c.shard_base; return c; })()
      : manifestObj;
    const activeBase = state.legacyNoShardBase ? '' : String(activeManifest.shard_base || '');

    if (pathname === '/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify(activeManifest));
      return;
    }

    let rel = null;
    if (activeBase) {
      if (pathname.startsWith('/' + activeBase)) rel = pathname.slice(1 + activeBase.length);
    } else if (/^(cs|curves|search)\//.test(pathname.slice(1)) || pathname === '/aliases.json') {
      rel = pathname.slice(1);
    }
    if (rel) {
      const file = path.join(siteDir, rel);
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        fs.createReadStream(file).pipe(res);
        return;
      }
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"not_found"}');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        server, port, baseUrl: `http://127.0.0.1:${port}/`, requestedPaths, failPaths, state,
      });
    });
  });
}

function runNodeScript(scriptRel, args, envExtra = {}, cwd = ROOT) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptRel, ...args], {
      cwd,
      env: { ...process.env, ...envExtra },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.on('error', (e) => resolve({ code: -1, stdout, stderr: String(e) }));
  });
}

test('4. fetch_fallback_data.mjs：按 shard_base 拉取并落干净顶层分片 + 去掉 shard_base 的 manifest；任一 cs 失败非零退出且不产残缺包', async (t) => {
  const tmp = mkTmp(t, 'np-fallback-');
  const siteDir = path.join(tmp, 'site');
  const { groups, curves } = buildRichFixture();
  // 小规模但覆盖全部分片类型
  const smallGroups = Object.fromEntries(Object.entries(groups).map(([g, arr]) => [g, arr.slice(0, 25)]));
  const smallCurves = { 'fund:110022': curves['fund:110022'].slice(0, 100) };
  await exportShardsToDir({ outDir: siteDir, groupsMap: smallGroups, curvesMap: smallCurves, nowMs: NOW_MS, skipMinTotalGuard: true });
  const manifest = readJson(path.join(siteDir, 'manifest.json'));
  const shardBase = manifest.shard_base; // releases/<version>/
  assert.ok(shardBase.startsWith('releases/'));

  const srv = await startMirrorServer(siteDir, manifest);
  t.after(async () => {
    await new Promise((resolve) => srv.server.close(() => resolve()));
    try { srv.server.closeAllConnections?.(); } catch { /* ignore */ }
  });

  // 4.1 正常拉取：NAVPULSE_SHARDS_PRIMARY 优先生效
  const distOk = path.join(tmp, 'distOk');
  const rOk = await runNodeScript('scripts/fetch_fallback_data.mjs', [distOk], {
    NAVPULSE_SHARDS_PRIMARY: srv.baseUrl,
    NAVPULSE_FALLBACK_SOURCE: 'http://127.0.0.1:1/should-not-be-used/', // 若误用旧变量这里必失败
    NAVPULSE_LIVE_SITE: srv.baseUrl + 'legacy/',
  });
  assert.equal(rOk.code, 0, `fallback exited ${rOk.code}: ${rOk.stderr}\n${rOk.stdout}`);

  const mirrorDir = path.join(distOk, 'data', 'shards');
  const mMirror = readJson(path.join(mirrorDir, 'manifest.json'));
  assert.equal('shard_base' in mMirror, false, 'mirrored manifest.json strips shard_base');
  assert.equal(mMirror.version, manifest.version);
  assert.deepEqual(mMirror.cross_section, manifest.cross_section);
  assert.deepEqual(mMirror.curve_buckets, manifest.curve_buckets);
  assert.deepEqual(mMirror.search_index, manifest.search_index);

  // 干净顶层分片真实存在且可反向解包
  for (const g of Object.keys(smallGroups)) {
    const parts = mMirror.cross_section[g].parts;
    const rows = [];
    for (const p of parts) rows.push(...readJson(path.join(mirrorDir, p)));
    assert.equal(rows.length, smallGroups[g].length);
    for (const r of rows) assert.ok(decodeCrossRow(r));
  }
  assert.ok(fs.existsSync(path.join(mirrorDir, 'aliases.json')));
  for (let b = 0; b < 64; b++) assert.ok(fs.existsSync(path.join(mirrorDir, 'search', 'char', `${b}.json`)));
  for (const p2 of mMirror.search_index.cp_prefixes) assert.ok(fs.existsSync(path.join(mirrorDir, 'search', 'cp', `${p2}.json`)));
  for (const [b, h] of Object.entries(mMirror.curve_buckets.hashes)) {
    if (h) {
      const f = path.join(mirrorDir, 'curves', `${b}.json`);
      assert.ok(fs.existsSync(f));
      assert.equal(await sha256Hex(fs.readFileSync(f, 'utf8')), h, 'mirrored curve bucket content sha matches manifest');
      const obj = readJson(f);
      for (const pk of Object.keys(obj)) assert.ok(unpackCurve(obj[pk]).series.length > 0);
    }
  }
  // 同源 ./data/shards/ 顶层读取即可完整搜索
  const localSearcher = createClientSearcher(async (rel) => readJson(path.join(mirrorDir, rel)), async () => readJson(path.join(mirrorDir, 'aliases.json')));
  const sLocal = await localSearcher('建信稳健固收');
  assert.ok(sLocal.items.length > 0);

  // 证明请求全部走了 shard_base 路径，未请求远端顶层 /cs/
  assert.ok(srv.requestedPaths.some((p) => p.startsWith('/' + shardBase + 'cs/')), 'fetched cs via shard_base URL');
  assert.equal(srv.requestedPaths.some((p) => /^\/cs\//.test(p)), false, 'never requested remote top-level /cs/...');
  assert.ok(srv.requestedPaths.every((p) => !p.startsWith('/legacy/') || p.includes('snapshot.json')));

  // 4.2 任一必需 cs 分片失败 -> 非零退出；已有旧镜像原封不动；无临时残留目录
  const beforeManifestBytes = fs.readFileSync(path.join(mirrorDir, 'manifest.json'));
  const beforeFiles = walkRel(mirrorDir).sort(cmpStr);
  srv.failPaths.add('/' + shardBase + mMirror.cross_section.icbc.parts[0]);
  const rFailExisting = await runNodeScript('scripts/fetch_fallback_data.mjs', [distOk], {
    NAVPULSE_SHARDS_PRIMARY: srv.baseUrl,
    NAVPULSE_LIVE_SITE: srv.baseUrl + 'legacy/',
  });
  assert.notEqual(rFailExisting.code, 0, 'must exit non-zero when any required cs part fails');
  assert.ok(fs.readFileSync(path.join(mirrorDir, 'manifest.json')).equals(beforeManifestBytes), 'existing manifest untouched on failure');
  assert.deepEqual(walkRel(mirrorDir).sort(cmpStr), beforeFiles, 'existing mirror file set unchanged');
  const dataEntries = fs.readdirSync(path.join(distOk, 'data'));
  assert.deepEqual(dataEntries, ['shards'], 'no staging or backup directories left behind');

  // 4.3 全新目录遇 cs 失败 -> 不生成 manifest 或 shards 目录
  const distFreshBad = path.join(tmp, 'distFreshBad');
  const rFailFresh = await runNodeScript('scripts/fetch_fallback_data.mjs', [distFreshBad], {
    NAVPULSE_SHARDS_PRIMARY: srv.baseUrl,
    NAVPULSE_LIVE_SITE: srv.baseUrl + 'legacy/',
  });
  assert.notEqual(rFailFresh.code, 0);
  assert.equal(fs.existsSync(path.join(distFreshBad, 'data', 'shards', 'manifest.json')), false);
  assert.equal(fs.existsSync(path.join(distFreshBad, 'data', 'shards')), false);

  // 4.4 兼容无 shard_base 的旧 manifest（顶层拉取路径）
  srv.failPaths.clear();
  srv.state.legacyNoShardBase = true;
  const distLegacy = path.join(tmp, 'distLegacy');
  const rLegacy = await runNodeScript('scripts/fetch_fallback_data.mjs', [distLegacy], {
    NAVPULSE_SHARDS_PRIMARY: srv.baseUrl,
    NAVPULSE_LIVE_SITE: srv.baseUrl + 'legacy/',
  });
  assert.equal(rLegacy.code, 0, `legacy fallback failed: ${rLegacy.stderr}`);
  const mLegacy = readJson(path.join(distLegacy, 'data', 'shards', 'manifest.json'));
  assert.equal(mLegacy.version, manifest.version);
  assert.ok(fs.existsSync(path.join(distLegacy, 'data', 'shards', 'cs', 'funds.0.json')));

  // 4.5 manifest 本身不可达 -> 非零退出
  srv.state.legacyNoShardBase = false;
  srv.failPaths.add('/manifest.json');
  const rNoManifest = await runNodeScript('scripts/fetch_fallback_data.mjs', [path.join(tmp, 'distNoManifest')], {
    NAVPULSE_SHARDS_PRIMARY: srv.baseUrl,
  });
  assert.notEqual(rNoManifest.code, 0);
});

test('5. gha_market_collect --mode=merge 离线链路：lane 合并、370 点曲线并集、ex 重算回填、状态包更新与空 lane 保护', async (t) => {
  const tmp = mkTmp(t, 'np-merge-cli-');
  const stateDir = path.join(tmp, 'state');
  const partsDir = path.join(tmp, 'parts');
  const outDir = path.join(tmp, 'market_out');
  fs.mkdirSync(partsDir, { recursive: true });

  // 预置状态库曲线 350 点
  fs.mkdirSync(path.join(stateDir, 'groups'), { recursive: true });
  fs.mkdirSync(path.join(stateDir, 'curves'), { recursive: true });
  const pk = 'fund:110022';
  const basePts = [];
  for (let k = 0; k < 350; k++) basePts.push({ date: isoOff('2026-12-01', -(349 - k)), unit_nav: 1.5 + k * 0.001 });
  const packedState = mergeCurvePoints(null, basePts, 'nav', 370).curve;
  const b = bucketOf(pk);
  fs.writeFileSync(path.join(stateDir, 'curves', `${b}.json`), JSON.stringify({ [pk]: packedState }));
  fs.writeFileSync(path.join(stateDir, 'groups', 'funds.json'), JSON.stringify({
    [pk]: encodeCrossSectionItem({ key: pk, code: '110022', name: '易方达消费行业股票成长', uk: 'nav', nd: '2026-12-01', nav: 1.849, st: 'open', src: 'fund' }),
  }));

  // lane 0 提供 1200 条基金（覆盖 merge 默认 >=1000 硬断言）+ 曲线 30 点旧重叠段
  const fundsL0 = {};
  for (let i = 0; i < 1200; i++) {
    const code = pad(i, 6);
    fundsL0[`fund:${code}`] = encodeCrossSectionItem({
      key: `fund:${code}`, code, name: `公募基金${i}`, uk: 'nav', nd: '2027-01-04', nav: 1.001 + i * 0.0001, st: 'open', src: 'fund',
    });
  }
  // lane 1 提供同曲线更新的 30 点尾部增量（与状态重叠部分覆盖、最新点推进到 2027-01-06）+ 另一个源的交叉行
  const newPtsL1 = [];
  for (let k = 0; k < 30; k++) {
    const d = isoOff('2027-01-06', -(29 - k));
    newPtsL1.push({ date: d, unit_nav: 2.0 + k * 0.002, change_pct: 0.1 });
  }
  const ccbRowsL1 = {};
  for (let i = 0; i < 30; i++) {
    const code = `C${pad(i, 5)}`;
    ccbRowsL1[`ccb:${code}`] = encodeCrossSectionItem({
      key: `ccb:${code}`, code, name: `建行产品${i}`, uk: 'nav', nd: '2027-01-05', nav: 1.02, st: 'open', src: 'ccb',
    });
  }

  fs.writeFileSync(path.join(partsDir, 'part-0.json'), JSON.stringify({
    kind: 'gha_lane_part', lane: 0, total_lanes: 2,
    groups: { funds: fundsL0 }, curves: {}, curve_fetched: {}, curve_attempted: {},
  }));
  fs.writeFileSync(path.join(partsDir, 'part-1.json'), JSON.stringify({
    kind: 'gha_lane_part', lane: 1, total_lanes: 2,
    groups: { funds: { [pk]: encodeCrossSectionItem({ key: pk, code: '110022', name: '易方达消费行业股票成长', uk: 'nav', nd: '2027-01-06', nav: 2.058, st: 'open', src: 'fund' }) }, ccb: ccbRowsL1 },
    curves: { [pk]: { t: 'nav', d0: newPtsL1[0].date, rows: mergeCurvePoints(null, newPtsL1, 'nav', 370).curve.rows } },
    curve_fetched: { [pk]: NOW_MS },
  }));

  const mergeNowMs = Date.parse('2027-01-07T04:00:00.000Z'); // 北京 2027-01-07，覆盖曲线最新点 2027-01-06
  const rMerge = await runNodeScript('scripts/gha_market_collect.mjs', [
    '--mode=merge', `--parts-dir=${partsDir}`, `--state-dir=${stateDir}`, `--out-dir=${outDir}`, `--now-ms=${mergeNowMs}`,
  ]);
  assert.equal(rMerge.code, 0, `merge CLI failed: ${rMerge.stderr}\n${rMerge.stdout}`);

  const m = readJson(path.join(outDir, 'manifest.json'));
  assert.ok(m.shard_base.startsWith('releases/'));
  assert.equal(m.cross_section.funds.count, 1201);
  assert.equal(m.cross_section.ccb.count, 30);
  assert.ok(m.stats.cross_section_total >= 1000);

  const mergedPacked = readJson(path.join(stateDir, 'curves', `${b}.json`))[pk];
  assert.equal(mergedPacked.rows.length, 380, 'curve merged without 370 truncation (full history up to 1500 points)');
  const unpacked = unpackCurve(mergedPacked);
  assert.equal(unpacked.series[unpacked.series.length - 1].date, '2027-01-06');

  // 截面 ex 重算非空、最新归属日推进到曲线最新有效点
  const csFundsFiles = m.cross_section.funds.parts.map((p) => readJson(path.join(outDir, m.shard_base, p))).flat();
  const targetRow = csFundsFiles.find((r) => r[0] === pk);
  assert.ok(targetRow && Array.isArray(targetRow[12]));
  assert.ok(targetRow[12][3] !== null && targetRow[12][4] !== null, `ret1m/ret3m filled from 370d curve: ${JSON.stringify(targetRow[12])}`);
  assert.equal(targetRow[5], '2027-01-06');

  // state-dir 已更新（meta.json、manifest.json）
  assert.ok(fs.existsSync(path.join(stateDir, 'meta.json')));
  assert.equal(readJson(path.join(stateDir, 'manifest.json')).version, m.version);

  // 空 lane 目录拒绝合并，绝不覆盖已有状态
  const emptyParts = path.join(tmp, 'emptyParts');
  fs.mkdirSync(emptyParts, { recursive: true });
  const metaBefore = fs.readFileSync(path.join(stateDir, 'meta.json'));
  const rEmpty = await runNodeScript('scripts/gha_market_collect.mjs', [
    '--mode=merge', `--parts-dir=${emptyParts}`, `--state-dir=${stateDir}`, `--out-dir=${path.join(tmp, 'should_not_publish')}`,
  ]);
  assert.notEqual(rEmpty.code, 0, 'merge with 0 lane parts must exit non-zero');
  assert.ok(fs.readFileSync(path.join(stateDir, 'meta.json')).equals(metaBefore), 'state untouched when 0 lane parts');
  assert.equal(fs.existsSync(path.join(tmp, 'should_not_publish')), false);
});

test('6. Workflows 静态契约：market-collect 名称/cron/权限/concurrency，pages-snapshot 触发与 success 校验，funds-shards 去 schedule', () => {
  const mc = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'market-collect.yml'), 'utf8');
  assert.ok(mc.includes('name: 全市场行情采集与静态分片发布'));
  assert.ok(mc.includes('cron: "17 1 * * *"') && mc.includes('cron: "37 13 * * *"'));
  assert.ok(mc.includes('workflow_dispatch:') && mc.includes('backfill_limit:') && mc.includes('sources:'));
  assert.ok(/contents:\s*write/.test(mc));
  assert.ok(/group:\s*market-collect/.test(mc) && /cancel-in-progress:\s*false/.test(mc));
  assert.ok(mc.includes('lane: [0, 1, 2, 3]') && mc.includes('timeout-minutes: 60'));
  assert.ok(mc.includes('market-state') && mc.includes('state-latest.tar.gz'));
  assert.ok(mc.includes('npx --yes wrangler@4 pages deploy market_out --project-name=navpulse-market --branch=main --commit-dirty=true'));
  assert.ok(mc.includes('CF_PAGES_MARKET_TOKEN') && mc.includes('CLOUDFLARE_ACCOUNT_ID'));
  assert.ok(mc.includes('https://navpulse-sync-web.pages.dev/internal/market-notify') && mc.includes('PUSH_NOTIFY_SECRET'));

  const ps = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'pages-snapshot.yml'), 'utf8');
  assert.ok(ps.includes('"全市场行情采集与静态分片发布"'));
  assert.ok(ps.includes("github.event.workflow_run.conclusion == 'success'"));
  assert.equal(ps.includes('funds-data'), false, 'pages-snapshot.yml must not reference funds-data branch');

  const fsYml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'funds-shards.yml'), 'utf8');
  assert.equal(/^\s*schedule\s*:/m.test(fsYml), false, 'funds-shards.yml schedule removed');
  assert.ok(/workflow_dispatch\s*:/.test(fsYml));
});
