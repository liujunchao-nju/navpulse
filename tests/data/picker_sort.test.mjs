import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(process.cwd());
const { createMarketStore } = await import(pathToFileURL(path.join(ROOT, 'src/data/marketStore.js')).href);

const rows = [
  ['ccb:A1', 'A1', '建行现金A', '建信理财', 'income', '2026-12-30', null, 0.35, 1.35, 'R1', 'open', 'ccb', null],
  ['ccb:B2', 'B2', '建行现金B', '建信理财', 'income', '2026-12-31', null, 0.22, 1.20, 'R1', 'open', 'ccb', null],
  ['ccb:C3', 'C3', '建行净值C', '建信理财', 'nav', '2026-12-31', 1.05, null, null, 'R2', 'open', 'ccb', null],
  ['ccb:D4', 'D4', '建行现金D', '建信理财', 'income', '2026-12-29', null, null, null, 'R1', 'open', 'ccb', null],
];

const files = {
  'manifest.json': {
    schema: 2, version: 'sort-test', generated_at: '2027-01-01 21:00:00',
    cross_section: { ccb: { count: rows.length, hash: 'hccb1', parts: ['cs/ccb.0.json'], as_of: '2026-12-31' } },
    search_index: { hash: 'hs1', count: 0, block_size: 1000, char_buckets: 64 },
    curve_buckets: { count: 256, hashes: Object.fromEntries(Array.from({ length: 256 }, (_, b) => [String(b), null])) },
    aliases: { hash: 'ha1' }, sources_health: [], stats: { cross_section_total: rows.length, curve_total: 0 },
  },
  'aliases.json': {},
  'cs/ccb.0.json': rows,
};

function withMockedFetch(fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(String(url), 'http://localhost/');
    if (u.pathname.includes('/data/snapshot.json')) return new Response('{}', { status: 404 });
    const clean = u.pathname.replace(/^.*\/shards\//, '').replace(/^.*\/data\/shards\//, '');
    const obj = files[clean];
    if (obj === undefined) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  return Promise.resolve(fn()).finally(() => { globalThis.fetch = orig; });
}

test('picker: 7 日年化、万份收益、净值排序与空值末尾、全量排序后分页', async () => {
  await withMockedFetch(async () => {
    const store = createMarketStore({ shardsBase: 'https://sort-test.local/shards/', fallbackShardsBase: 'https://sort-fallback.local/shards/' });
    await store.init();
    const codes = async (extra) => {
      const r = await store.getCrossSection(Object.assign({ group: 'ccb', limit: 40 }, extra));
      return { codes: (r.items || []).map((x) => x.code_label), total: r.total };
    };

    assert.deepEqual((await codes({})).codes, ['B2', 'C3', 'A1', 'D4'], '默认按归属日新鲜度');
    assert.deepEqual((await codes({ sort_by: 'yield7d' })).codes, ['A1', 'B2', 'C3', 'D4'], '7 日年化降序，空值末尾');
    assert.deepEqual((await codes({ sort_by: 'yield7d_asc' })).codes, ['B2', 'A1', 'C3', 'D4'], '7 日年化升序仍把空值放末尾');
    assert.deepEqual((await codes({ sort_by: 'wanshou' })).codes, ['A1', 'B2', 'C3', 'D4'], '万份收益降序');
    assert.deepEqual((await codes({ sort_by: 'unit_nav' })).codes, ['C3', 'B2', 'A1', 'D4'], '单位净值降序，无净值项按归属日排末尾');

    // 全量排序后再分页，而不是只排当前页
    const p1 = await codes({ sort_by: 'yield7d', offset: 0, limit: 2 });
    const p2 = await codes({ sort_by: 'yield7d', offset: 2, limit: 2 });
    assert.deepEqual(p1.codes, ['A1', 'B2']);
    assert.deepEqual(p2.codes, ['C3', 'D4']);
    assert.equal(p1.total, 4);

    const inc = await codes({ sort_by: 'yield7d', unit_kind: 'income' });
    assert.deepEqual(inc.codes, ['A1', 'B2', 'D4']);
    assert.equal(inc.total, 3);
  });
});
