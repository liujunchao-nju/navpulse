import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(process.cwd());
const { createMarketStore } = await import(pathToFileURL(path.join(ROOT, 'src/data/marketStore.js')).href);
const { packCurveFromSeries, bucketOf } = await import(pathToFileURL(path.join(ROOT, 'src/data/shardCodec.js')).href);

// 构造与 SHARDS.md 完全一致的测试分片集合
function buildFixture() {
  const crossRows = [];
  // 塞 2200 条基金让 funds 有 2 个 part
  for (let i = 0; i < 2200; i++) {
    const code = String(100000 + i);
    const name = i === 5 ? '华夏成长混合' : (i === 9 ? '华夏成长精选混合A' : `测试稳健债基${i}号`);
    crossRows.push([`fund:${code}`, code, name, '华夏基金', 'nav', '2026-12-31', 0.985 + i * 0.0001, null, null, 'R3', 'open', 'fund', ['ZTEST' + i, null, null, 1.2, 3.4, 5.6, null]]);
  }
  // 一只现金货币基金
  crossRows.push(['fund:000198', '000198', '天弘余额宝货币', '天弘基金', 'income', '2026-12-31', null, 0.2056, 0.752, 'R1', 'open', 'fund', null]);
  // 按 key 排序并分配 id
  crossRows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  crossRows.push(['fund:000001', '000001', '华夏成长混合', '华夏基金', 'nav', '2026-12-31', 0.985, null, null, 'R3', 'open', 'fund', null]);
  // 插入一只非快照池基金用于测试自动更新
  crossRows.push(['fund:077777', '077777', '华夏成长全市场精选测试基', '华夏基金', 'nav', '2026-12-31', 1.2345, null, null, 'R3', 'open', 'fund', null]);
  crossRows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  // 曲线：000198 有曲线
  const curve198 = packCurveFromSeries([{ date: '2026-12-30', wanshou: 0.2, yield7d_pct: 0.75 }, { date: '2026-12-31', wanshou: 0.2056, yield7d_pct: 0.752 }], 'income');
  const curvesMap = { 'fund:000198': curve198 };
  const buckets = {};
  for (const [pk, c] of Object.entries(curvesMap)) {
    const b = bucketOf(pk);
    buckets[b] = buckets[b] || {};
    buckets[b][pk] = c;
  }

  // 搜索索引：char 桶 0..63
  const charBuckets = {};
  const cpBuckets = {};
  const rowBlocks = [];
  const allIds = crossRows.map((_, i) => i);
  const rowBlocksArr = {};
  for (let bs = 0; bs < crossRows.length; bs += 1000) {
    const arr = crossRows.slice(bs, bs + 1000).map((r) => { const c = r.slice(); return c; });
    rowBlocksArr[`search/rows/${bs}.json`] = arr;
  }
  for (let id = 0; id < crossRows.length; id++) {
    const r = crossRows[id];
    const name = r[2], code = String(r[1]).toLowerCase();
    const seenChars = new Set(Array.from(name).filter((ch) => !/[\dA-Za-z\s()（）\-.,:;]/.test(ch)));
    for (const ch of seenChars) {
      const b = ch.codePointAt(0) % 64;
      charBuckets[b] = charBuckets[b] || {};
      charBuckets[b][ch] = charBuckets[b][ch] || [];
      charBuckets[b][ch].push(id);
    }
    if (code.length >= 2) {
      const p2 = code.slice(0, 2);
      cpBuckets[p2] = cpBuckets[p2] || [];
      cpBuckets[p2].push(id);
    }
  }

  const csFiles = {
    'cs/funds.0.json': crossRows.slice(0, 2000),
    'cs/funds.1.json': crossRows.slice(2000),
    'cs/etfs.0.json': [['tencent:sh510300', '510300', '沪深300ETF华泰柏瑞', '华泰柏瑞基金', 'market', '2026-12-31', 4.067, null, null, '', 'open', 'tencent', null]],
  };
  const curvesFiles = {};
  for (const [b, obj] of Object.entries(buckets)) curvesFiles[`curves/${b}.json`] = obj;

  const manifest = {
    schema: 2, version: 'v1', generated_at: '2027-01-01 21:00:00',
    cross_section: {
      funds: { count: crossRows.length, hash: 'hf1', parts: ['cs/funds.0.json', 'cs/funds.1.json'], as_of: '2026-12-31' },
      etfs: { count: 1, hash: 'he1', parts: ['cs/etfs.0.json'], as_of: '2026-12-31' },
    },
    search_index: { hash: 'hs1', count: crossRows.length, block_size: 1000, char_buckets: 64 },
    curve_buckets: { count: 256, hashes: Object.fromEntries(Array.from({ length: 256 }, (_, b) => [String(b), curvesFiles[`curves/${b}.json`] ? `hc${b}` : null])) },
    aliases: { hash: 'ha1' },
    sources_health: [], stats: { cross_section_total: crossRows.length, curve_total: 1 },
  };
  const files = Object.assign({ 'manifest.json': manifest, 'aliases.json': { WFDY1D1A01: 'icbc:WFDY1D1A' } }, csFiles, curvesFiles, rowBlocksArr);
  for (const [k, v] of Object.entries(charBuckets)) files[`search/char/${k}.json`] = v;
  for (const [k, v] of Object.entries(cpBuckets)) files[`search/cp/${k}.json`] = v;
  return { files, manifest, crossRows };
}

test('marketStore: 倒排索引搜索只拉小分片、别名与身份防错、截面产品真实净值自动更新', async () => {
  const fx = buildFixture();
  const fetchedUrls = [];
  let failPrimary = false;

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    fetchedUrls.push(u);
    const uObj = new URL(u, 'http://localhost/');
    if (failPrimary && uObj.host === 'test-primary.local') throw new Error('simulated network fail');
    if (u.includes('/data/snapshot.json')) return new Response('{}', { status: 404 });
    let cleanPath = uObj.pathname.replace(/^.*\/shards\//, '').replace(/^.*\/data\/shards\//, '');
    if (uObj.pathname.startsWith('./data/shards/')) cleanPath = uObj.pathname.slice('/data/shards/'.length);
    const obj = fx.files[cleanPath];
    if (obj === undefined) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } }); // Response.json() 会新解析对象，与 HTTP 一致
  };

  try {
    const store = createMarketStore({ shardsBase: 'https://test-primary.local/shards/', fallbackShardsBase: 'https://test-fallback.local/shards/' });
    await store.init();
    fetchedUrls.length = 0;

    // 1. 倒排搜索中文子串 '成长'：只拉 char 分片 + 少量行块，绝不预拉 cs/funds.0 大文件
    const r1 = await store.search('成长', { limit: 10 });
    assert.ok(r1.items.some((x) => x.provider_key === 'fund:000198' || x.title.includes('成长')), 'should find 成长 items');
    assert.ok(r1.items.every((x) => x.provider_key && x.provider_key.indexOf(':') > 0), 'every candidate has canonical provider_key');
    assert.ok(!fetchedUrls.some((u) => u.includes('cs/funds.')), `inverted search should NOT download full cross-section parts, fetched: ${fetchedUrls}`);
    assert.ok(fetchedUrls.length <= 8, `expected few small index shards, got ${fetchedUrls.length} urls`);

    // 2. 代码错配回归：000001 普通基金绝不拼成 bocwm:000001
    fetchedUrls.length = 0;
    const r2 = await store.search('000001', { limit: 5 });
    assert.ok(r2.items[0] && r2.items[0].provider_key.startsWith('fund:'), `000001 should resolve to fund provider, got ${r2.items[0]?.provider_key}`);

    // 3. 别名命中 WFDY1D1A01 -> icbc:WFDY1D1A
    const rAlias = await store.search('WFDY1D1A01');
    assert.equal(rAlias.items[0].provider_key, 'icbc:WFDY1D1A');

    // 4. 非曲线截面标的 buildInstrumentsForLedger 有真实净值和归属日，且 refresh 新分片后自动更新净值
    fx.crossRows = fx.crossRows; // noop
    // 修改 cs/funds 里 077777 的净值从 1.2345 到 1.3000 并换 hash/version
    const targetRow = fx.files['cs/funds.0.json'].find((r) => r[0] === 'fund:077777') || fx.files['cs/funds.1.json'].find((r) => r[0] === 'fund:077777');
    targetRow[6] = 1.3000; targetRow[5] = '2027-01-01';
    fx.manifest.version = 'v2'; fx.manifest.cross_section.funds.hash = 'hf2'; fx.manifest.generated_at = '2027-01-01 22:00:00';

    // 先测试 refresh 前加载（注意 store 缓存 manifest 后 _fetchJsonShard 按 hash 拉对应分片）
    // 首次先加载旧版 hf1 截面：把 targetRow 先存旧值测一遍再 refresh 更严谨，这里直接测试 build + refresh 更新
    fetchedUrls.length = 0;
    const store2 = createMarketStore({ shardsBase: 'https://test-primary.local/shards/', fallbackShardsBase: 'https://test-fallback.local/shards/' });
    await store2.init();
    targetRow[6] = 1.2345; targetRow[5] = '2026-12-31'; fx.manifest.version = 'v1b'; fx.manifest.cross_section.funds.hash = 'hf1b';
    const instBefore = await store2.getInstrumentBundle('fund:077777');
    assert.equal(instBefore.data_tier, 'cross_section');
    assert.equal(instBefore.price_map['2026-12-31'], 1.2345);

    // 触发 refresh 拉新分片
    targetRow[6] = 1.3000; targetRow[5] = '2027-01-01';
    fx.manifest.version = 'v2c'; fx.manifest.cross_section.funds.hash = 'hf2c'; fx.manifest.generated_at = '2027-01-01 22:05:00';
    const ref = await store2.refresh({ force: true });
    assert.equal(ref.updated, true);
    // 重新拉该截面组（refresh 清掉了已加载组的 loaded 标记）
    await store2.ensureCrossGroupsLoaded(['funds']);
    const instAfter = await store2.getInstrumentBundle('fund:077777');
    assert.equal(instAfter.price_map['2027-01-01'], 1.3000, 'cross-section-only instrument NAV must update after refresh');
    assert.ok(instAfter.series.some((s) => s.date === '2027-01-01'));

    // 5. 主源网络故障且本地无该哈希缓存时自动回退备用源
    failPrimary = true;
    fx.files['cs/etfs.99.json'] = fx.files['cs/etfs.0.json'];
    await store2._fetchJsonShard('cs/etfs.99.json', 'brand-new-hash-not-in-cache', 2000);
    assert.ok(fetchedUrls.some((u) => u.includes('test-fallback.local') && u.includes('cs/etfs.99.json')), 'must fall back to fallback base on primary network failure for uncached shard');
  } finally {
    globalThis.fetch = origFetch;
  }
});
