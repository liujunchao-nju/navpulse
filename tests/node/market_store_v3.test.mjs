import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const {
  createMarketStore,
  resolveShardPath,
  groupNameForKey,
  GROUP_META,
  DEFAULT_PRIMARY_SHARDS,
  DEFAULT_SYNC_API,
  DEFAULT_FALLBACK_SHARDS,
} = await import(pathToFileURL(path.join(ROOT, 'src/data/marketStore.js')).href);
const { cacheGet, cacheSet, cacheDel, cacheDeletePrefix, cachePruneShards } = await import(
  pathToFileURL(path.join(ROOT, 'src/data/persistentCache.js')).href
);
const { createMemoryStorage } = await import(pathToFileURL(path.join(ROOT, 'src/storage/index.js')).href);
const { createSyncEngine, generateDEK } = await import(pathToFileURL(path.join(ROOT, 'src/sync/index.js')).href);

function respJson(obj, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return obj; },
    async text() { return JSON.stringify(obj); },
  };
}

function respText(text, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return JSON.parse(text); },
    async text() { return text; },
  };
}

async function sha256Hex(text) {
  const buf = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

function cleanUrlPath(u) {
  return String(u).split('?')[0];
}

test('1. 默认静态主源常量、同步域名不变与 base 覆盖钩子', () => {
  assert.equal(DEFAULT_PRIMARY_SHARDS, 'https://navpulse-market.pages.dev/');
  assert.equal(DEFAULT_SYNC_API, 'https://navpulse-sync-web.pages.dev');
  assert.equal(DEFAULT_FALLBACK_SHARDS, './data/shards/');

  const defaultStore = createMarketStore();
  assert.equal(defaultStore.primaryBase, 'https://navpulse-market.pages.dev/');
  assert.equal(defaultStore.fallbackBase, './data/shards/');
  assert.equal(defaultStore.syncApiBase, 'https://navpulse-sync-web.pages.dev');

  const prevWindow = globalThis.window;
  const lsData = new Map();
  try {
    globalThis.window = {
      NAVPULSE_DATA_BASE: 'https://win.example/shards/',
      localStorage: {
        getItem: (k) => (lsData.has(k) ? lsData.get(k) : null),
        setItem: (k, v) => lsData.set(k, String(v)),
      },
    };

    // 非 https:// 或 ./ 开头的覆盖值必须忽略
    lsData.set('navpulse_shards_base_override', 'http://insecure.example/');
    assert.equal(createMarketStore().primaryBase, 'https://win.example/shards/');
    lsData.set('navpulse_shards_base_override', 'https://evil.example/%22');
    lsData.set('navpulse_shards_base_override', 'javascript:alert(1)');
    assert.equal(createMarketStore().primaryBase, 'https://win.example/shards/');

    lsData.set('navpulse_shards_base_override', 'https://gray.example/shards/');
    assert.equal(createMarketStore().primaryBase, 'https://gray.example/shards/');

    lsData.set('navpulse_shards_base_override', './gray-shards/');
    assert.equal(createMarketStore().primaryBase, './gray-shards/');

    // options.shardsBase 显式参数最高优先
    assert.equal(createMarketStore({ shardsBase: 'https://opt.example/' }).primaryBase, 'https://opt.example/');
  } finally {
    if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
  }
});

test('兼容无 part_shas 时的 64 位组聚合哈希（仅作缓存/版本键，不误做原文 SHA）', async () => {
  await cacheDeletePrefix('shard:');
  await cacheDel('meta:manifest_version');
  const groupHash64 = await sha256Hex('group-level-aggregate-sha');
  const rows = [['cmb:C1', 'C1', '招银测试', '招银理财', 'nav', '2027-01-01', 1.01, null, null, 'R2', 'open', 'cmb', null]];
  const manifest = {
    schema: 2, version: 'grp64-1', generated_at: '2027-01-02',
    cross_section: { cmb: { count: 1, hash: groupHash64, parts: ['cs/cmb.0.json'] } },
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const clean = cleanUrlPath(String(input));
    if (clean === 'https://grp64.example/manifest.json') return respJson(manifest);
    if (clean === 'https://grp64.example/cs/cmb.0.json') return respText(JSON.stringify(rows));
    return respJson({}, 404);
  };
  try {
    const store = createMarketStore({ shardsBase: 'https://grp64.example/' });
    await store.init();
    await store.ensureCrossGroupsLoaded(['cmb']);
    assert.equal(store._crossByKey.get('cmb:C1')[2], '招银测试');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('GROUP_META 注册表与未知组名回退', () => {
  assert.ok(GROUP_META.funds && GROUP_META.icbc && GROUP_META.ccb && GROUP_META.cmb && GROUP_META.bocwm && GROUP_META.etfs);
  assert.equal(groupNameForKey('fund'), 'funds');
  assert.equal(groupNameForKey('tencent'), 'etfs');
  assert.equal(groupNameForKey('boc'), 'bocwm');
  assert.equal(groupNameForKey('icbc'), 'icbc');
  assert.equal(groupNameForKey('abc'), 'abc');
  assert.equal(groupNameForKey('bocom'), 'bocom');
});

test('resolveShardPath 拼接规则', () => {
  const m = { shard_base: '/releases/20270102-abc/' };
  assert.equal(resolveShardPath('cs/funds.0.json', m), 'releases/20270102-abc/cs/funds.0.json');
  assert.equal(resolveShardPath('manifest.json', m), 'manifest.json');
  assert.equal(resolveShardPath('releases/20270102-abc/cs/funds.0.json', m), 'releases/20270102-abc/cs/funds.0.json');
  assert.equal(resolveShardPath('cs/funds.0.json', { shard_base: 'releases/v1' }), 'releases/v1/cs/funds.0.json');
  assert.equal(resolveShardPath('cs/funds.0.json', {}), 'cs/funds.0.json');
  assert.equal(resolveShardPath('cs/funds.0.json', { shard_base: '  ' }), 'cs/funds.0.json');
  assert.equal(resolveShardPath('cs/funds.0.json', null), 'cs/funds.0.json');
});

test('2. manifest.shard_base 主源拼路径、未知组按组名回退、回退源不拼主源 shard_base 且不写主源哈希缓存', async () => {
  await cacheDeletePrefix('shard:');
  await cacheDel('meta:manifest_version');

  const state = {
    version: 'v100',
    failPrimaryGroup2: false,
    fallbackHitsGroup2: 0,
  };
  const manifest = {
    schema: 2,
    version: state.version,
    generated_at: '2027-01-02 10:00:00',
    shard_base: 'releases/rel-v100/',
    cross_section: {
      abc: { count: 1, hash: 'grp-hash-abc', parts: ['cs/abc.0.json'], as_of: '2027-01-01' },
      def: { count: 1, hash: 'grp-hash-def', parts: ['cs/def.0.json'], as_of: '2027-01-01' },
    },
    curve_buckets: { count: 256, hashes: {} },
    sources_health: [],
  };
  const rowAbc = [['abc:P1', 'P1', '农行测试产品', '农银理财', 'nav', '2027-01-01', 1.0234, null, null, 'R2', 'open', 'abc', null]];
  const rowDef = [['def:P2', 'P2', '交行测试产品', '交银理财', 'nav', '2027-01-01', 1.0567, null, null, 'R2', 'open', 'def', null]];

  const urls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = String(input);
    urls.push(u);
    const clean = cleanUrlPath(u);
    if (u.includes('snapshot.json')) return respJson({}, 404);
    if (u === 'https://primary.example/manifest.json') return respJson(manifest);
    if (clean === 'https://primary.example/releases/rel-v100/cs/abc.0.json') return respJson(rowAbc);
    if (clean === 'https://primary.example/releases/rel-v100/cs/def.0.json') {
      if (state.failPrimaryGroup2) return respJson({ error: 'bad gateway' }, 503);
      return respJson(rowDef);
    }
    if (clean === './data/shards/cs/def.0.json') {
      state.fallbackHitsGroup2++;
      return respJson(rowDef);
    }
    return respJson({ error: 'not found', path: clean }, 404);
  };

  try {
    const store = createMarketStore({ shardsBase: 'https://primary.example/', fallbackShardsBase: './data/shards/' });
    await store.init();
    assert.equal(store._activeBase, 'https://primary.example/');
    assert.equal(store._activeShardBase, 'releases/rel-v100/');

    // 未知组 abc 不在旧硬编码映射里，按组名本身回退加载
    await store.ensureCrossGroupsLoaded(['abc']);
    assert.ok(store._crossByKey.get('abc:P1'), 'unknown group abc loaded from primary');
    assert.ok(urls.some((u) => cleanUrlPath(u) === 'https://primary.example/releases/rel-v100/cs/abc.0.json'), 'primary shard URL must include shard_base');
    assert.ok(!urls.some((u) => cleanUrlPath(u) === 'https://primary.example/cs/abc.0.json'), 'must not request unprefixed primary shard path');

    // 主源分片失败 -> 回退 ./data/shards/<path>（不拼主源 shard_base），且不写主源 expectedHash 缓存
    urls.length = 0;
    state.failPrimaryGroup2 = true;
    await store.ensureCrossGroupsLoaded(['def']);
    assert.ok(store._crossByKey.get('def:P2'), 'fallback group def loaded');
    assert.ok(urls.some((u) => cleanUrlPath(u) === 'https://primary.example/releases/rel-v100/cs/def.0.json'), 'primary attempted with shard_base first');
    assert.ok(urls.some((u) => cleanUrlPath(u) === './data/shards/cs/def.0.json'), 'fallback uses raw path');
    assert.ok(!urls.some((u) => u.startsWith('./data/shards/releases/')), 'fallback must not prepend primary shard_base');
    assert.equal(await cacheGet('shard:cs/def.0.json:grp-hash-def'), undefined, 'fallback payload must not be cached under primary hash key');

    urls.length = 0;
    store._crossGroupsLoaded.delete('def');
    await store.ensureCrossGroupsLoaded(['def']);
    assert.equal(state.fallbackHitsGroup2, 2, 'uncached fallback shard is fetched again on reload');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('3. part_shas 单文件 SHA-256 校验拦截篡改响应、不写缓存、全源篡改拒绝且可重试恢复', async () => {
  await cacheDeletePrefix('shard:');
  await cacheDel('meta:manifest_version');

  const rows0 = [['fund:000001', '000001', '真基金0', '基金', 'nav', '2027-01-01', 1.1, null, null, 'R3', 'open', 'fund', null]];
  const rows1 = [['fund:000002', '000002', '真基金1', '基金', 'nav', '2027-01-01', 1.2, null, null, 'R3', 'open', 'fund', null]];
  const raw0 = JSON.stringify(rows0);
  const raw1 = JSON.stringify(rows1);
  const sha0 = await sha256Hex(raw0);
  const sha1 = await sha256Hex(raw1);
  const tamperedRaw0 = JSON.stringify([['fund:000001', '000001', '篡改基金', '黑客', 'nav', '2027-01-01', 99.99, null, null, 'R1', 'open', 'fund', null]]);
  const tamperedRaw1 = '{"evil":true}';

  const mode = { part0PrimaryTampered: true, part1AllTampered: false };
  const manifest = {
    schema: 2,
    version: 'v-sha-1',
    generated_at: '2027-01-02',
    cross_section: {
      funds: { count: 2, hash: 'group-hash-not-64-hex', parts: ['cs/sec.0.json', 'cs/sec.1.json'], part_shas: [sha0, sha1] },
    },
    curve_buckets: { hashes: {} },
  };
  const requestedUrls = [];

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = String(input);
    requestedUrls.push(u);
    const clean = cleanUrlPath(u);
    if (u.includes('snapshot.json')) return respJson({}, 404);
    if (u === 'https://static-primary.example/manifest.json') return respJson(manifest);
    if (clean === 'https://static-primary.example/cs/sec.0.json') {
      return respText(mode.part0PrimaryTampered ? tamperedRaw0 : raw0);
    }
    if (clean === 'https://static-primary.example/cs/sec.1.json') return respText(raw1);
    if (clean === 'https://static-primary.example/cs/recover.json') {
      return respText(mode.part1AllTampered ? tamperedRaw1 : raw1);
    }
    if (clean === './data/shards/cs/sec.0.json') return respText(raw0); // 同源兜底内容完好 -> 哈希匹配可用
    if (clean === './data/shards/cs/sec.1.json') return respText(raw1);
    if (clean === './data/shards/cs/recover.json') return respText(mode.part1AllTampered ? tamperedRaw1 : raw1);
    return respJson({}, 404);
  };

  try {
    const store = createMarketStore({ shardsBase: 'https://static-primary.example/', fallbackShardsBase: './data/shards/' });
    await store.init();

    // _loadCrossGroup 传 part_shas[i]：第 0 片主源篡改被拦截 -> 回退源哈希匹配成功；第 1 片主源正常 -> 校验通过写缓存
    await store.ensureCrossGroupsLoaded(['funds']);
    assert.ok(store._crossGroupsLoaded.has('funds'), 'cross group loads when tampered part falls back to valid content');
    assert.equal(store._crossByKey.get('fund:000001')[2], '真基金0');
    assert.equal(store._crossByKey.get('fund:000002')[2], '真基金1');
    assert.ok(requestedUrls.some((u) => u.startsWith(`https://static-primary.example/cs/sec.0.json?v=${sha0}`)), 'part 0 requested with part_shas[0]');
    assert.ok(requestedUrls.some((u) => u.startsWith(`https://static-primary.example/cs/sec.1.json?v=${sha1}`)), 'part 1 requested with part_shas[1]');
    assert.equal(await cacheGet(`shard:cs/sec.0.json:${sha0}`), undefined, 'tampered primary and fallback response must not populate primary hash cache');
    assert.deepEqual(await cacheGet(`shard:cs/sec.1.json:${sha1}`), rows1, 'verified primary response is cached');

    // 全源篡改：拒绝返回并拒绝写缓存（未缓存路径确保真实走网络校验）
    mode.part1AllTampered = true;
    await assert.rejects(store._fetchJsonShard('cs/recover.json', sha1, 2000), /SHA-256|分片/);
    assert.equal(await cacheGet(`shard:cs/recover.json:${sha1}`), undefined, 'tampered shard never written to cache even after retries');

    // 恢复正版后重试成功并写缓存
    mode.part1AllTampered = false;
    const recovered = await store._fetchJsonShard('cs/recover.json', sha1, 2000);
    assert.deepEqual(recovered, rows1);
    assert.deepEqual(await cacheGet(`shard:cs/recover.json:${sha1}`), rows1);

    // 非 64 位 hex expectedHash 保持兼容：不做 SHA 强校验
    const legacy = await store._fetchJsonShard('cs/recover.json', 'legacy-short-hash', 2000);
    assert.deepEqual(legacy, rows1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('4. cachePruneShards 精准删除旧 shard 键、按上限裁剪且不动其他键；manifest 版本切换自动清旧分片', async () => {
  await cacheDeletePrefix('shard:');
  await cacheDel('meta:manifest_version');
  await cacheSet('meta:other', { keep: true });

  await cacheSet('shard:cs/old.0.json:oldhash1', [[1]]);
  await cacheSet('shard:cs/old.1.json:oldhash2', [[2]]);
  const keepA = 'shard:cs/new.0.json:newhash';
  const keepB = 'shard:curves/1.json:curvehash';
  await cacheSet(keepA, [[3]]);
  await cacheSet(keepB, { a: 1 });

  const removed = await cachePruneShards(new Set([keepA, keepB]), 400);
  assert.ok(removed >= 2);
  assert.equal(await cacheGet('shard:cs/old.0.json:oldhash1'), undefined);
  assert.equal(await cacheGet('shard:cs/old.1.json:oldhash2'), undefined);
  assert.deepEqual(await cacheGet(keepA), [[3]]);
  assert.deepEqual(await cacheGet(keepB), { a: 1 });
  assert.deepEqual(await cacheGet('meta:other'), { keep: true }, 'non-shard keys are never pruned');

  // 超出 maxShardEntries 时按时间/键序裁掉最旧条目
  await cacheDeletePrefix('shard:');
  const manyKeys = [];
  for (let i = 0; i < 10; i++) {
    const k = `shard:trim/${String(i).padStart(2, '0')}.json:h`;
    manyKeys.push(k);
    await cacheSet(k, i);
    await new Promise((r) => setTimeout(r, 2));
  }
  await cachePruneShards(new Set(manyKeys), 4);
  let remainTrim = 0;
  for (const k of manyKeys) if ((await cacheGet(k)) !== undefined) remainTrim++;
  assert.equal(remainTrim, 4);
  assert.equal(await cacheGet('shard:trim/00.json:h'), undefined);
  assert.equal(await cacheGet('shard:trim/09.json:h'), 9);
  assert.deepEqual(await cacheGet('meta:other'), { keep: true });

  // marketStore 版本变化自动清理不属于新 manifest 的 shard:* 键
  await cacheDeletePrefix('shard:');
  await cacheDel('meta:manifest_version');
  const rowsV1 = [['icbc:IC1', 'IC1', '旧版产品', '工银理财', 'nav', '2027-01-01', 1.01, null, null, 'R2', 'open', 'icbc', null]];
  const rowsV2 = [['icbc:IC1', 'IC1', '新版产品', '工银理财', 'nav', '2027-01-02', 1.02, null, null, 'R2', 'open', 'icbc', null]];
  const rawV1 = JSON.stringify(rowsV1);
  const rawV2 = JSON.stringify(rowsV2);
  const shaV1 = await sha256Hex(rawV1);
  const shaV2 = await sha256Hex(rawV2);
  const shaCurV1 = await sha256Hex('{"old":1}');
  const shaCurV2 = await sha256Hex('{"new":2}');

  let currentManifest = {
    schema: 2, version: 'rel-20270101', generated_at: '2027-01-01',
    cross_section: { icbc: { count: 1, hash: shaV1, parts: ['cs/icbc.0.json'], part_shas: [shaV1] } },
    curve_buckets: { hashes: { '1': shaCurV1 } },
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const clean = cleanUrlPath(String(input));
    if (clean === 'https://ver.example/manifest.json') return respJson(currentManifest);
    if (clean === 'https://ver.example/cs/icbc.0.json') return respText(currentManifest.version === 'rel-20270101' ? rawV1 : rawV2);
    if (clean === 'https://ver.example/curves/1.json') return respText(currentManifest.version === 'rel-20270101' ? '{"old":1}' : '{"new":2}');
    return respJson({}, 404);
  };
  try {
    const store = createMarketStore({ shardsBase: 'https://ver.example/', fallbackShardsBase: './data/shards/' });
    await store.init();
    await store.ensureCrossGroupsLoaded(['icbc']);
    await store.ensureCurveBucketsFor(['icbc:IC1']).catch(() => {});
    // 手动放入一条确定属于 v1 桶键的缓存，验证版本切换被清掉
    await cacheSet(`shard:curves/1.json:${shaCurV1}`, { old: 1 });
    assert.deepEqual(await cacheGet(`shard:cs/icbc.0.json:${shaV1}`), rowsV1);
    assert.notEqual(await cacheGet(`shard:curves/1.json:${shaCurV1}`), undefined);

    currentManifest = {
      schema: 2, version: 'rel-20270102', generated_at: '2027-01-02',
      cross_section: { icbc: { count: 1, hash: shaV2, parts: ['cs/icbc.0.json'], part_shas: [shaV2] } },
      curve_buckets: { hashes: { '1': shaCurV2 } },
    };
    const r = await store.refreshMarket({ force: true });
    assert.equal(r.updated, true);
    assert.equal(await cacheGet('meta:manifest_version'), 'rel-20270102');
    assert.equal(await cacheGet(`shard:cs/icbc.0.json:${shaV1}`), undefined, 'old version cross shard pruned on version switch');
    assert.equal(await cacheGet(`shard:curves/1.json:${shaCurV1}`), undefined, 'old version curve bucket pruned on version switch');
    assert.deepEqual(await cacheGet('meta:other'), { keep: true }, 'non-shard metadata survives market version prune');
  } finally {
    globalThis.fetch = origFetch;
    await cacheDel('meta:other');
  }
});

test('5. engine.js 收到 kv_deferred: true 不提前 ack 本地 outbox、本轮跳出推送、D1 恢复后幂等 ack 清空', async () => {
  const storage = createMemoryStorage();
  await storage.init();
  await storage.transact((draft) => {
    draft.accounts = [{ id: 1, uid: 'acc-1', name: '测试账户', channel_org: '招行' }];
    draft.transactions = [];
    for (let i = 0; i < 205; i++) {
      draft.transactions.push({
        id: i + 1, uid: `tx-defer-${i}`, account_id: 1, instrument_id: 'fund:000001',
        side: 'BUY', status: 'confirmed', order_date: '2026-12-31', confirm_date: '2026-12-31',
        amount: 100, net_amount: 100, shares: 100, nav: 1, fee: 0, note: '',
      });
    }
    draft.next_id = 206;
  });

  let ackCalls = 0;
  let ackedIdsTotal = 0;
  const origAck = storage.ackOutbox.bind(storage);
  storage.ackOutbox = async (ids) => {
    ackCalls++;
    ackedIdsTotal += (Array.isArray(ids) ? ids : [ids]).length;
    return origAck(ids);
  };

  let d1Recovered = false;
  let postCalls = 0;
  const receivedInD1 = new Set();
  const dek = await generateDEK();

  const fetchImpl = async (urlStr, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const u = new URL(String(urlStr));
    if (method === 'GET' && u.pathname.endsWith('/head')) {
      return respJson({ latest_seq: 0 });
    }
    if (method === 'GET' && u.pathname.endsWith('/ops')) {
      return respJson({ ops: [], has_more: false, latest_seq: 0 });
    }
    if (method === 'POST' && u.pathname.endsWith('/ops')) {
      postCalls++;
      const parsed = JSON.parse(init.body);
      if (!d1Recovered) {
        return respJson({ ok: true, accepted: parsed.ops.length, kv_deferred: true, message: 'simulated kv defer' });
      }
      for (const item of parsed.ops) receivedInD1.add(item.op_id); // ON CONFLICT(op_id) DO NOTHING 幂等
      return respJson({ ok: true, accepted: parsed.ops.length, duplicated: 0, latest_seq: receivedInD1.size });
    }
    return respJson({}, 404);
  };

  const engine = createSyncEngine({
    storage, fetchImpl, dek, getDEK: async () => dek,
    endpoint: 'https://sync.example.com/v2/vaults/v-defer', deviceId: 'dev-defer-test',
  });

  try {
    const r1 = await engine.syncOnce();
    const totalLocalOps = (await storage.getOutbox()).length;
    assert.ok(totalLocalOps >= 205);
    assert.equal(r1.ok, true);
    assert.equal(r1.kv_deferred, true);
    assert.equal(r1.pending_count, totalLocalOps);
    assert.equal(r1.status.ok, true);
    assert.equal(r1.status.kv_deferred, true);
    assert.equal(r1.status.pending_count, totalLocalOps);
    assert.equal(r1.status.error, null);
    assert.equal(r1.status.errorMessage, null);
    assert.equal(ackCalls, 0, 'kv_deferred must never ack local outbox');
    assert.equal(postCalls, 1, 'must break push loop after first deferred batch instead of spinning chunks');

    const r2 = await engine.syncOnce();
    assert.equal(r2.ok, true);
    assert.equal(r2.kv_deferred, true);
    assert.equal(ackCalls, 0);
    assert.equal((await storage.getOutbox()).length, totalLocalOps);

    // D1 恢复：重推同一批 op_id，服务端幂等吸收，客户端安全 ack 清空 outbox
    d1Recovered = true;
    const r3 = await engine.syncOnce();
    assert.equal(r3.ok, true);
    assert.equal(r3.kv_deferred, false);
    assert.equal(r3.status.ok, true);
    assert.equal(r3.status.kv_deferred, false);
    assert.equal(r3.status.error, null);
    assert.equal(r3.status.errorMessage, null);
    assert.equal(r3.status.pending_count, 0);
    assert.equal(r3.pushed, totalLocalOps);
    assert.equal(ackedIdsTotal, totalLocalOps, 'all deferred ops acked after D1 persisted them');
    assert.equal(receivedInD1.size, totalLocalOps, 'server deduplicated by op_id');
    assert.equal((await storage.getOutbox()).length, 0, 'outbox drained after D1 persistence');
  } finally {
    engine.close();
  }
});

test('DetailDrawer.vue 使用 SegmentedControl 窗口切换、默认近1年收益率视角与买家行动区', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/components/DetailDrawer.vue'), 'utf8');
  assert.ok(src.includes('SegmentedControl'));
  assert.ok(src.includes("'30d'") && src.includes("'7d'") && src.includes("'1y'"));
  assert.ok(src.includes("label: '7天'") && src.includes("label: '30天'") && src.includes("label: '近1年'"));
  assert.ok(src.includes("const curveWindow = ref('1y')"));
  assert.ok(src.includes('366'));
  assert.ok(src.includes('hasEnoughCurve'));
  assert.ok(!src.includes('slice(-180)'));
  assert.ok(!src.includes('近 180 个披露点'));

  // 新口径与买家引导契约
  assert.ok(src.includes("curveViewMode = ref('pct')") && src.includes('累计涨跌 %'));
  assert.ok(src.includes('fmtDrawdownMoney') && src.includes('历史数据不足，不代表没跌过'));
  assert.ok(src.includes('公开历史披露点较少，暂不足以评估长期波动，建议先加自选观察或查看其他披露更全的产品'));
  assert.ok(!src.includes('手工补录'), '不再诱导普通买家手工补录净值');
  assert.ok(src.includes('订阅历史曲线'));
  assert.ok(src.includes('产品档案与口径说明') && src.includes('自算依据'));
  assert.ok(src.includes('复制代码') && src.includes('已复制代码，可直接去银行 App / 支付宝搜索'));
  assert.ok(src.includes('我已持有，记一笔') && src.includes('isHeld'));
  assert.ok(src.includes('能否申购与赎回到账规则以银行 App / 基金平台实时页为准，复制上方代码即可直查。'));
});

test('TodayView / PickerView 文案防误导与手机瘦身契约', () => {
  const today = fs.readFileSync(path.join(ROOT, 'src/views/TodayView.vue'), 'utf8');
  assert.ok(!today.includes('下方搜索框'), '首页不再提不存在的下方搜索框');
  assert.ok(today.includes('还没买？先去挑一挑'));
  assert.ok(today.includes('挑稳健理财') && today.includes('挑公募基金') && today.includes('看我的自选'));
  assert.ok(today.includes("app.go('picker')"));
  assert.ok(!today.includes('当前主要持仓参考') && !today.includes('selectedDayHoldings'));
  assert.ok(today.includes('当日合计收益'));
  assert.ok(today.includes('数据导入与备份') && today.includes('<details'));

  const picker = fs.readFileSync(path.join(ROOT, 'src/views/PickerView.vue'), 'utf8');
  assert.ok(picker.includes('这笔钱多久会用') && picker.includes('只看 R1/R2 稳健'));
  assert.ok(picker.includes('混合股票') && picker.includes('基金二级分类'));
  assert.ok(picker.includes('只看近 30 天有披露的'));
  assert.ok(!picker.includes('只看当前开放中') && !picker.includes('只看在售 / 近期披露'));
  assert.ok(picker.includes('只看现金管理类（类余额宝）') && !picker.includes('只看万份收益型</span>'));
  assert.ok(picker.includes('近 1 年折算年化 / 涨跌 从高到低'));
  assert.ok(!picker.includes('value="unit_nav"'), '排序下拉移除无意义的单位净值排序');
  assert.ok(picker.includes('近 60 日最大回撤') && picker.includes('safeDrawdownPct'));
  assert.ok(picker.includes('同类一半产品在') && picker.includes('dist-details'));
  assert.ok(picker.includes('我的自选（') && picker.includes('pager-top'));
  assert.ok(picker.includes('@click.stop') && picker.includes('app.openDetail(pkOf(it))'));
});

test('getCrossSection / getDistributionStats 支持 fund_category、horizon、risk_levels 筛选且分布样本一致', async () => {
  await cacheDeletePrefix('shard:');
  await cacheDel('meta:manifest_version');

  const mkRow = (pk, code, name, uk, risk, term = '', wanshou = null, y7 = null) => [
    pk, code, name, '测试机构', uk, '2026-12-31', uk === 'nav' ? 1.05 : null, wanshou, y7, risk, 'open', pk.split(':')[0],
    ['REG-' + code, term, 1, null, null, null, null],
  ];
  const rows = [
    mkRow('fund:110001', '110001', '沪深300ETF联接A', 'nav', 'R3', ''),
    mkRow('fund:110002', '110002', '纯债30天持有债券A', 'nav', 'R2', '30天'),
    mkRow('fund:110003', '110003', '天弘余额宝货币', 'income', 'R1', '', 0.5, 1.5),
    mkRow('fund:110004', '110004', '中证500指数增强', 'nav', 'R3', '180天'),
    mkRow('fund:110005', '110005', '华夏短债债券C', 'nav', 'R2', ''),
    mkRow('fund:110006', '110006', '成长精选混合A', 'nav', 'R4', ''),
    mkRow('fund:110007', '110007', '现金管理天天盈', 'nav', 'R1', '日开'),
    mkRow('fund:110008', '110008', '某某货币增强B', 'income', 'R3', '30天', 0.9, 3.5),
  ];
  const manifest = {
    schema: 2, version: 'ux-filter-v1', generated_at: '2027-01-02 09:00:00',
    cross_section: { funds: { count: rows.length, hash: 'hash-ux-filter-1', parts: ['cs/funds.0.json'] } },
    curve_buckets: { hashes: {} }, sources_health: [],
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const clean = cleanUrlPath(String(input));
    if (clean.includes('snapshot.json')) return respJson({}, 404);
    if (clean === 'https://ux-filter.example/manifest.json') return respJson(manifest);
    if (clean.endsWith('/cs/funds.0.json')) return respJson(rows);
    return respJson({}, 404);
  };

  try {
    const store = createMarketStore({ shardsBase: 'https://ux-filter.example/', fallbackShardsBase: 'https://ux-filter-fb.example/' });
    await store.init();
    const codes = async (f) => (await store.getCrossSection(Object.assign({ group: 'funds', limit: 50 }, f))).items.map((x) => x.code_label).sort();

    assert.equal((await store.getCrossSection({ group: 'funds', limit: 50 })).total, 8);
    assert.deepEqual(await codes({ fund_category: 'money' }), ['110003', '110008']);
    assert.deepEqual(await codes({ fund_category: 'bond' }), ['110002', '110005']);
    assert.deepEqual(await codes({ fund_category: 'index' }), ['110001', '110004']);
    assert.deepEqual(await codes({ fund_category: 'equity' }), ['110006']);

    assert.deepEqual(await codes({ horizon: 'liquid' }), ['110003', '110007']);
    assert.deepEqual(await codes({ horizon: 'short' }), ['110002', '110005', '110008']);
    assert.deepEqual(await codes({ horizon: 'long' }), ['110001', '110004', '110006']);

    const r12 = await codes({ risk_levels: ['R1', 'R2'] });
    assert.deepEqual(r12, ['110002', '110003', '110005', '110007']);
    assert.deepEqual(await codes({ risk_levels: 'R3,R4' }), ['110001', '110004', '110006', '110008']);

    // 组合筛选
    assert.deepEqual(await codes({ fund_category: 'bond', risk_levels: ['R2'], horizon: 'short' }), ['110002', '110005']);

    // 分布统计同样按新筛选收敛样本，不受截面 limit 截断影响
    const dAll = await store.getDistributionStats({ group: 'funds', unit_kind: 'income' });
    assert.equal(dAll.count, 2, '两只 income 均披露 7 日年化');
    const dR1 = await store.getDistributionStats({ group: 'funds', unit_kind: 'income', risk_levels: ['R1'] });
    assert.equal(dR1.count, 1);
    const dR3Short = await store.getDistributionStats({ group: 'funds', unit_kind: 'income', risk_levels: ['R3'], horizon: 'short', fund_category: 'money' });
    assert.equal(dR3Short.count, 1);
    const dLongMoney = await store.getDistributionStats({ group: 'funds', unit_kind: 'income', horizon: 'long', fund_category: 'money' });
    assert.equal(dLongMoney.count, 0, '货币基金不匹配半年以上期限');
  } finally {
    globalThis.fetch = origFetch;
  }
});
