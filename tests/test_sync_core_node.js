/* NavSyncCore Node 单测：node tests/test_sync_core_node.js */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const Sync = require("../frontend/js/sync_core.js");

const COLS = ["accounts", "transactions", "balances", "quotas", "rules", "instruments_extra"];
const tests = [];

function test(name, fn) {
  tests.push({ name, fn });
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function makeBase(overrides) {
  const s = {
    version: 1,
    _rev: 0,
    accounts: [],
    watchlist: [],
    instruments_extra: [],
    custom_navs: {},
    custom_incomes: {},
    transactions: [],
    balances: [],
    quotas: [],
    rules: [],
    settings: { notify_channel: "inapp", theme: "light", color_scheme: "cn" },
    onboarding_dismissed: false,
    next_id: 1,
    meta_overrides: {},
  };
  return Object.assign(s, overrides || {});
}

function norm(state, prev, nowMs) {
  return Sync.normalizeStateForSync(state, prev, nowMs);
}

function mutateB64u(str) {
  const bytes = Sync.b64uDecode(str);
  bytes[0] ^= 0x01;
  return Sync.b64uEncode(bytes);
}

test("模块导出与浏览器 script 全局 window.NavSyncCore 兼容", () => {
  const expected = [
    "b64uEncode", "b64uDecode", "fnv1aHex", "stableStringify",
    "deriveVaultId", "encryptState", "decryptState", "normalizeStateForSync", "mergeStates",
  ];
  expected.forEach((k) => assert.strictEqual(typeof Sync[k], "function", k));

  const sandbox = {
    TextEncoder, TextDecoder, Uint8Array, Promise, console,
    crypto: require("crypto").webcrypto,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(__dirname, "../frontend/js/sync_core.js"), "utf8");
  vm.runInContext(code, sandbox);
  assert.ok(sandbox.window.NavSyncCore);
  assert.strictEqual(sandbox.window.NavSyncCore.fnv1aHex("hello"), Sync.fnv1aHex("hello"));
});

test("b64u 编解码无填充、缺填充兼容、错误输入抛错", () => {
  for (const len of [0, 1, 2, 3, 4, 15, 16, 17, 31, 32, 255]) {
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = (i * 37 + 11) & 255;
    const enc = Sync.b64uEncode(bytes);
    assert.ok(!enc.includes("=") && !enc.includes("+") && !enc.includes("/"));
    assert.deepStrictEqual(Sync.b64uDecode(enc), bytes);
    const padded = enc + "=".repeat((4 - (enc.length % 4)) % 4);
    assert.deepStrictEqual(Sync.b64uDecode(padded), bytes);
  }
  assert.deepStrictEqual(Sync.b64uDecode("aGVsbG8"), new TextEncoder().encode("hello"));
  assert.throws(() => Sync.b64uDecode("abcde"));
  assert.throws(() => Sync.b64uDecode("ab!d"));
  assert.throws(() => Sync.b64uDecode(123));
});

test("fnv1aHex 与 stableStringify 确定性与 key 排序", () => {
  assert.strictEqual(Sync.fnv1aHex(""), "811c9dc5");
  assert.strictEqual(Sync.fnv1aHex("hello"), "4f9f2cab");
  assert.match(Sync.fnv1aHex("中文测试"), /^[0-9a-f]{8}$/);
  const a = { b: 1, a: { z: [3, { y: 2, x: 1 }], m: "s" } };
  const b = { a: { m: "s", z: [3, { x: 1, y: 2 }] }, b: 1 };
  assert.strictEqual(Sync.stableStringify(a), Sync.stableStringify(b));
  assert.notStrictEqual(Sync.stableStringify({ z: [1, 2] }), Sync.stableStringify({ z: [2, 1] }));
});

test("deriveVaultId 稳定性、长度、口令隔离与无明文泄露", async () => {
  const v1 = await Sync.deriveVaultId("my-pass-123");
  const v2 = await Sync.deriveVaultId("my-pass-123");
  const v3 = await Sync.deriveVaultId("my-pass-124");
  const vCn = await Sync.deriveVaultId("口令·测试");
  assert.strictEqual(v1, v2);
  assert.notStrictEqual(v1, v3);
  assert.notStrictEqual(v1, vCn);
  assert.match(v1, /^[A-Za-z0-9_-]{22}$/);
  assert.strictEqual(Sync.b64uDecode(v1).length, 16);
  assert.ok(!v1.includes("my-pass"));
});

test("encryptState/decryptState 往返、随机 salt/iv 与信封字段", async () => {
  const state = makeBase({
    accounts: [{ id: 1, name: "招商账户·中文", channel_org: "CMB" }],
    watchlist: ["fund:000001", "icbc:18G0101J"],
    custom_navs: { "fund:000001": { "2026-12-31": 1.2345 } },
  });
  const snapshot = clone(state);
  const blob1 = await Sync.encryptState(state, "口令-A1");
  const blob2 = await Sync.encryptState(state, "口令-A1");
  assert.strictEqual(blob1.v, 1);
  assert.strictEqual(Sync.b64uDecode(blob1.salt).length, 16);
  assert.strictEqual(Sync.b64uDecode(blob1.iv).length, 12);
  assert.notStrictEqual(blob1.salt, blob2.salt);
  assert.notStrictEqual(blob1.iv, blob2.iv);
  assert.notStrictEqual(blob1.ct, blob2.ct);
  const dec = await Sync.decryptState(blob1, "口令-A1");
  assert.deepStrictEqual(dec, state);
  assert.deepStrictEqual(state, snapshot);
});

test("错误口令与篡改密文/IV 必须抛含 BAD_PASSPHRASE 的 Error", async () => {
  const blob = await Sync.encryptState({ hello: "world", n: 123 }, "right-pass");
  await assert.rejects(() => Sync.decryptState(blob, "wrong-pass"), (err) => {
    return err instanceof Error && err.message.includes("BAD_PASSPHRASE");
  });
  const badCt = Object.assign({}, blob, { ct: mutateB64u(blob.ct) });
  await assert.rejects(() => Sync.decryptState(badCt, "right-pass"), /BAD_PASSPHRASE/);
  const badIv = Object.assign({}, blob, { iv: mutateB64u(blob.iv) });
  await assert.rejects(() => Sync.decryptState(badIv, "right-pass"), /BAD_PASSPHRASE/);
  const lastChar = blob.ct.slice(-1);
  const altChar = lastChar === "B" ? "A" : "B";
  await assert.rejects(() => Sync.decryptState(Object.assign({}, blob, { ct: blob.ct.slice(0, -1) + altChar }), "right-pass"), /BAD_PASSPHRASE/);
});

test("不合规 blob 格式抛格式错误（非口令错误）", async () => {
  const badBlobs = [
    null, "x", {}, { v: 2, salt: "a", iv: "b", ct: "c" },
    { v: 1, salt: "!!!!", iv: Sync.b64uEncode(new Uint8Array(12)), ct: Sync.b64uEncode(new Uint8Array(32)) },
    { v: 1, salt: Sync.b64uEncode(new Uint8Array(8)), iv: Sync.b64uEncode(new Uint8Array(12)), ct: Sync.b64uEncode(new Uint8Array(32)) },
    { v: 1, salt: Sync.b64uEncode(new Uint8Array(16)), iv: Sync.b64uEncode(new Uint8Array(10)), ct: Sync.b64uEncode(new Uint8Array(32)) },
    { v: 1, salt: Sync.b64uEncode(new Uint8Array(16)), iv: Sync.b64uEncode(new Uint8Array(12)), ct: "abc" },
  ];
  for (const b of badBlobs) {
    let threw = false;
    try { await Sync.decryptState(b, "pw"); } catch (e) {
      threw = true;
      assert.ok(e instanceof Error);
      assert.ok(!e.message.includes("BAD_PASSPHRASE"), e.message);
    }
    assert.ok(threw);
  }
});

test("uid 确定性：不同对象/不同 id/键序不同但内容相同生成相同 uid", () => {
  const s1 = makeBase({
    accounts: [{ id: 11, name: "招行", channel_org: "CMB", account_type: "mixed" }],
    transactions: [
      { id: 101, account_id: 1, amount: 100, note: "a", instrument_id: "fund:1" },
      { id: 102, account_id: 1, amount: 100, note: "a", instrument_id: "fund:1" },
    ],
  });
  const s2 = {
    transactions: [
      { instrument_id: "fund:1", note: "a", amount: 100, account_id: 1, id: 999 },
      { id: 888, instrument_id: "fund:1", note: "a", amount: 100, account_id: 1 },
    ],
    accounts: [{ channel_org: "CMB", account_type: "mixed", name: "招行", id: 77 }],
  };
  const n1 = norm(s1, null, 1000).state;
  const n2 = norm(s2, null, 999999).state;
  assert.deepStrictEqual(n1.transactions.map((t) => t.uid), n2.transactions.map((t) => t.uid));
  assert.notStrictEqual(n1.transactions[0].uid, n1.transactions[1].uid);
  assert.strictEqual(n1.accounts[0].uid, "acc-" + Sync.fnv1aHex(Sync.stableStringify(["招行", "CMB"])));
  assert.ok(n1.transactions[0].uid.startsWith("auto-tx-"));
  assert.strictEqual(n1.transactions[0].updated_at, 1000);
});

test("normalizeStateForSync 深拷贝不改入参、首次补齐 changed=false 且幂等", () => {
  const input = makeBase({
    transactions: [{ id: 5, amount: 10 }],
    quotas: [{ id: 6, instrument_id: "x" }],
    custom_navs: { "fund:1": { "2026-01-01": 1.1 } },
    watchlist: ["b", "a", "b"],
  });
  input.accounts = [{ id: 9, name: "A" }];
  input.balances = [{ id: 1, balance: 20 }];
  input.rules = [{ id: 2, name: "r" }];
  input.instruments_extra = [{ id: "p:1", provider_key: "p:1" }];
  const before = clone(input);
  const r1 = norm(input, null, 5000);
  assert.strictEqual(r1.changed, false);
  assert.deepStrictEqual(input, before);
  COLS.forEach((col) => {
    r1.state[col].forEach((it) => {
      assert.strictEqual(typeof it.uid, "string");
      assert.strictEqual(it.updated_at, 5000);
    });
  });
  assert.deepStrictEqual(r1.state.watchlist, ["b", "a"]);
  assert.deepStrictEqual(r1.state._tombstones, {});

  const r2 = norm(r1.state, r1.state, 8888);
  assert.strictEqual(r2.changed, false);
  assert.deepStrictEqual(r2.state, r1.state);
});

test("normalize 已有非 auto uid 与 auto uid 内容修改均保留原 uid", () => {
  const base = norm(makeBase({
    transactions: [{ id: 1, amount: 100, note: "x" }, { id: 2, uid: "custom-tx-1", amount: 200 }],
  }), null, 1000).state;
  const autoUid = base.transactions[0].uid;
  const edited = clone(base);
  edited.transactions[0].amount = 150;
  edited.transactions[1].amount = 250;
  const r = norm(edited, base, 2000);
  assert.strictEqual(r.state.transactions[0].uid, autoUid);
  assert.strictEqual(r.state.transactions[1].uid, "custom-tx-1");
  assert.strictEqual(r.state.transactions[0].updated_at, 2000);
  assert.strictEqual(r.state.transactions[1].updated_at, 2000);
  assert.strictEqual(r.changed, true);
});

test("normalize 沿用 prev updated_at / 内容未变缺 uid 匹配回 prev / 新增与删除 tombstone", () => {
  const s0 = norm(makeBase({
    transactions: [{ id: 1, amount: 10 }, { id: 2, amount: 20 }],
  }), null, 1000).state;
  const u0 = s0.transactions[0].uid, u1 = s0.transactions[1].uid;

  const missingUidCopy = makeBase({ transactions: [{ id: 99, amount: 10 }] });
  const m = norm(missingUidCopy, s0, 5000);
  assert.strictEqual(m.state.transactions[0].uid, u0);
  assert.strictEqual(m.state.transactions[0].updated_at, 1000);
  assert.strictEqual(m.state._tombstones[u1], 5000);
  assert.strictEqual(m.changed, true);

  const reAdd = clone(s0);
  const nKeep = norm(reAdd, s0, 7000);
  assert.strictEqual(nKeep.changed, false);
  assert.strictEqual(nKeep.state.transactions[0].updated_at, 1000);
  assert.strictEqual(nKeep.state.transactions[1].updated_at, 1000);

  const deleted = clone(s0);
  deleted.transactions = deleted.transactions.filter((t) => t.uid !== u0);
  const del = norm(deleted, s0, 3000);
  assert.strictEqual(del.changed, true);
  assert.strictEqual(del.state._tombstones[u0], 3000);

  const later = norm(del.state, del.state, 9999);
  assert.strictEqual(later.changed, false);
  assert.strictEqual(later.state._tombstones[u0], 3000);

  const reappear = clone(s0);
  reappear._tombstones = { [u0]: 3000 };
  const re = norm(reappear, del.state, 4000);
  assert.ok(!hasOwnProp(re.state._tombstones, u0));

  const withExplicitTs = clone(s0);
  withExplicitTs.transactions.push({ id: 9, uid: "ext-9", amount: 30, updated_at: 123 });
  const ne = norm(withExplicitTs, s0, 8000);
  assert.strictEqual(ne.state.transactions[2].updated_at, 123);
  assert.strictEqual(ne.changed, true);
});

function hasOwnProp(obj, k) {
  return Object.prototype.hasOwnProperty.call(obj, k);
}

function sampleFive() {
  const txs = [];
  for (let i = 0; i < 5; i++) {
    txs.push({ id: i + 1, account_id: 1, instrument_id: "fund:00000" + (i + 1), side: "BUY", order_date: "2026-12-0" + (i + 1), amount: 1000 * (i + 1) });
  }
  return makeBase({
    accounts: [{ id: 1, name: "主账户", channel_org: "银行A" }],
    transactions: txs,
  });
}

test("三端各自导入同一份 5 笔交易合并后仍为 5 笔（raw 直合与先 normalize 两种路径）", () => {
  const rawA = sampleFive(), rawB = sampleFive(), rawC = sampleFive();
  rawA.transactions.forEach((t) => { t.id += 100; });
  rawB.transactions.forEach((t) => { t.id += 200; });
  const beforeB = clone(rawB), beforeC = clone(rawC);

  const ab = Sync.mergeStates(rawA, rawB).merged;
  const abc = Sync.mergeStates(ab, rawC).merged;
  assert.strictEqual(abc.transactions.length, 5);
  assert.strictEqual(abc.accounts.length, 1);
  assert.strictEqual(new Set(abc.transactions.map((t) => t.uid)).size, 5);
  assert.deepStrictEqual(rawB, beforeB);
  assert.deepStrictEqual(rawC, beforeC);

  const nA = norm(sampleFive(), null, 1000).state;
  const nB = norm(sampleFive(), null, 2000).state;
  const nC = norm(sampleFive(), null, 3000).state;
  const preMerged = Sync.mergeStates(Sync.mergeStates(nA, nB).merged, nC).merged;
  assert.strictEqual(preMerged.transactions.length, 5);
});

test("两端各新增一笔不同交易合并后为 7 笔且 changed 标志正确", () => {
  const base = norm(sampleFive(), null, 1000).state;
  const a = clone(base), b = clone(base);
  a.transactions.push({ id: 1001, account_id: 1, instrument_id: "fund:A", side: "BUY", order_date: "2026-12-10", amount: 111, note: "设备A新增" });
  b.transactions.push({ id: 2001, account_id: 1, instrument_id: "fund:B", side: "BUY", order_date: "2026-12-11", amount: 222, note: "设备B新增" });
  a.transactions = a.transactions.filter((t) => t.note !== undefined || t.id <= 5);
  const na = norm(a, base, 2000), nb = norm(b, base, 2100);
  assert.strictEqual(na.changed, true);
  assert.strictEqual(nb.changed, true);

  const m = Sync.mergeStates(na.state, nb.state);
  assert.strictEqual(m.merged.transactions.length, 7);
  assert.strictEqual(m.changedFromLocal, true);
  assert.strictEqual(m.changedFromRemote, true);
  assert.deepStrictEqual(m.conflicts, []);

  const withC = Sync.mergeStates(m.merged, base);
  assert.strictEqual(withC.merged.transactions.length, 7);
  assert.strictEqual(withC.changedFromLocal, false);
});

test("删除墓碑防止复活；墓碑更早时按 LWW 保留较新修改", () => {
  const base = norm(makeBase({
    accounts: [{ id: 1, name: "A", channel_org: "C" }],
    transactions: [{ id: 1, account_id: 1, instrument_id: "x", amount: 100, order_date: "2026-01-01" }],
  }), null, 1000).state;
  const uid = base.transactions[0].uid;

  const aDel = clone(base);
  aDel.transactions = [];
  const aNorm = norm(aDel, base, 2000).state;
  const m1 = Sync.mergeStates(aNorm, base);
  assert.strictEqual(m1.merged.transactions.length, 0);
  assert.strictEqual(m1.merged._tombstones[uid], 2000);
  assert.strictEqual(m1.changedFromLocal, false);
  assert.strictEqual(m1.changedFromRemote, true);

  const bEdited = clone(base);
  bEdited.transactions[0].amount = 500;
  const bNorm = norm(bEdited, base, 3000).state;
  const m2 = Sync.mergeStates(aNorm, bNorm);
  assert.strictEqual(m2.merged.transactions.length, 1);
  assert.strictEqual(m2.merged.transactions[0].amount, 500);

  const explicitTie = {
    transactions: [Object.assign({}, base.transactions[0], { updated_at: 2000 })],
    _tombstones: { [uid]: 2000 },
  };
  assert.strictEqual(Sync.mergeStates(explicitTie, base).merged.transactions.length, 1);
});

test("同一 uid 双边修改：updated_at LWW；同时间不同内容记 conflict 且本地胜", () => {
  const l = makeBase({ transactions: [{ id: 1, uid: "tx-shared", amount: 100, updated_at: 100 }] });
  const rOld = makeBase({ transactions: [{ id: 77, uid: "tx-shared", amount: 200, updated_at: 50 }] });
  const rNew = makeBase({ transactions: [{ id: 78, uid: "tx-shared", amount: 300, updated_at: 200 }] });
  assert.strictEqual(Sync.mergeStates(l, rOld).merged.transactions[0].amount, 100);
  const winR = Sync.mergeStates(l, rNew);
  assert.strictEqual(winR.merged.transactions[0].amount, 300);
  assert.deepStrictEqual(winR.conflicts, []);

  const rTie = makeBase({ transactions: [{ id: 79, uid: "tx-shared", amount: 999, updated_at: 100 }] });
  const tie = Sync.mergeStates(l, rTie);
  assert.strictEqual(tie.merged.transactions[0].amount, 100);
  assert.ok(tie.conflicts.some((c) => c.uid === "tx-shared" && c.collection === "transactions"));

  const rSameContent = makeBase({ transactions: [{ id: 999, uid: "tx-shared", amount: 100, updated_at: 100 }] });
  assert.deepStrictEqual(Sync.mergeStates(l, rSameContent).conflicts, []);

  const placeholderPrev = norm({ transactions: [{ id: 1, amount: 5 }] }, {}, 777);
  assert.strictEqual(placeholderPrev.changed, false);

  const accL = makeBase({
    accounts: [{ id: 2, uid: "acc-same", name: "A" }],
    transactions: [{ id: 1, uid: "t-acc", account_id: 2, amount: 50, updated_at: 10 }],
  });
  const accR = makeBase({
    accounts: [{ id: 9, uid: "acc-same", name: "A" }],
    transactions: [{ id: 4, uid: "t-acc", account_id: 9, amount: 50, updated_at: 10 }],
  });
  const eqAccMerge = Sync.mergeStates(accL, accR);
  assert.deepStrictEqual(eqAccMerge.conflicts, []);
  assert.strictEqual(eqAccMerge.merged.transactions[0].account_id, 1);
});

test("账户合并重排连续 id，transaction.account_id 与 balances.account_id 正确映射", () => {
  // L 的账户 A id=10 与 R 的账户 A id=99 是同一账户（同 name/channel），合并为一个
  const l = makeBase({
    accounts: [
      { id: 10, name: "账户甲", channel_org: "甲行" },
      { id: 30, name: "账户丙", channel_org: "丙行" },
    ],
    transactions: [
      { id: 501, account_id: 10, instrument_id: "x", amount: 10, note: "L-A" },
      { id: 502, account_id: 30, instrument_id: "x", amount: 30, note: "L-C" },
    ],
    balances: [{ id: 701, account_id: 30, instrument_id: "x", snapshot_date: "2026-01-01", balance: 30 }],
    next_id: 800,
  });
  const r = makeBase({
    accounts: [
      { id: 99, name: "账户甲", channel_org: "甲行" },
      { id: 40, name: "账户乙", channel_org: "乙行" },
    ],
    transactions: [
      { id: 601, account_id: 99, instrument_id: "x", amount: 11, note: "R-A" },
      { id: 602, account_id: 40, instrument_id: "x", amount: 40, note: "R-B" },
      { id: 603, account_id: 12345, instrument_id: "x", amount: 99, note: "未知账户兜底" },
    ],
  });

  const res = Sync.mergeStates(l, r);
  const m = res.merged;
  assert.strictEqual(m.accounts.length, 3);
  assert.deepStrictEqual(m.accounts.map((a) => a.id), [1, 2, 3]);
  assert.strictEqual(new Set(m.accounts.map((a) => a.uid)).size, 3);
  assert.deepStrictEqual(m.transactions.map((t) => t.id), [1, 2, 3, 4, 5]);

  function accNameOf(accountId) {
    const a = m.accounts.find((x) => x.id === accountId);
    return a ? a.name : null;
  }
  const byNote = {};
  m.transactions.forEach((t) => { byNote[t.note] = t; });
  assert.strictEqual(accNameOf(byNote["L-A"].account_id), "账户甲");
  assert.strictEqual(accNameOf(byNote["R-A"].account_id), "账户甲");
  assert.strictEqual(accNameOf(byNote["L-C"].account_id), "账户丙");
  assert.strictEqual(accNameOf(byNote["R-B"].account_id), "账户乙");
  assert.strictEqual(byNote["未知账户兜底"].account_id, 12345);
  assert.strictEqual(accNameOf(m.balances[0].account_id), "账户丙");
  assert.ok(m.next_id >= 800 && m.next_id > 5);

  const twice = Sync.mergeStates(m, m);
  assert.strictEqual(twice.changedFromLocal, false);
  assert.deepStrictEqual(twice.merged, m);
});

test("instruments_extra 字符串 provider_key id 不被覆盖，数值 id 集合重排为 1..N", () => {
  const l = makeBase({
    instruments_extra: [
      { id: "manual:b", provider_key: "manual:b", name: "B" },
      { id: "manual:a", provider_key: "manual:a", name: "A" },
    ],
    quotas: [{ id: 90, instrument_id: "x", channel: "c1" }, { id: 50, instrument_id: "x", channel: "c2" }],
  });
  const r = makeBase({
    instruments_extra: [{ id: "manual:c", provider_key: "manual:c", name: "C" }],
    quotas: [{ id: 70, instrument_id: "x", channel: "c3" }],
  });
  const m = Sync.mergeStates(l, r).merged;
  assert.deepStrictEqual(m.quotas.map((q) => q.id), [1, 2, 3]);
  assert.deepStrictEqual(m.instruments_extra.map((i) => i.id).slice().sort(), ["manual:a", "manual:b", "manual:c"]);
  m.instruments_extra.forEach((i) => assert.strictEqual(typeof i.uid, "string"));

  const numericExtra = Sync.mergeStates(
    makeBase({ instruments_extra: [{ id: 10, provider_key: "a" }] }),
    makeBase({ instruments_extra: [{ id: 20, provider_key: "b" }] })
  ).merged;
  assert.deepStrictEqual(numericExtra.instruments_extra.map((i) => i.id), [1, 2]);
});

test("watchlist 并集、移除墓碑优先于旧加入、重新加入晚于移除则生效", () => {
  const l = makeBase({
    watchlist: ["b"],
    _watch_added: { a: 100, b: 100 },
    _watch_removed: { a: 200 },
  });
  const r = makeBase({
    watchlist: ["a", "c"],
    _watch_added: { a: 150, c: 120 },
    _watch_removed: {},
  });
  const m = Sync.mergeStates(l, r).merged;
  assert.deepStrictEqual(m.watchlist, ["b", "c"]);
  assert.strictEqual(m._watch_added.a, 150);
  assert.strictEqual(m._watch_removed.a, 200);

  const reAddLocal = makeBase({
    watchlist: ["a"],
    _watch_added: { a: 300 },
    _watch_removed: {},
  });
  const m2 = Sync.mergeStates(reAddLocal, m).merged;
  assert.deepStrictEqual(m2.watchlist, ["a", "b", "c"]);
  assert.strictEqual(m2._watch_added.a, 300);

  const n = norm(m2, null, 400).state;
  assert.strictEqual(n._watch_removed.a, undefined);
});

test("normalize watchlist 记录新增/移除时间并在重新出现时删除移除记录", () => {
  const s0 = norm(makeBase({ watchlist: ["x", "y"] }), null, 1000).state;
  assert.strictEqual(s0._watch_added.x, 1000);
  const s1In = clone(s0);
  s1In.watchlist = ["y"];
  const s1 = norm(s1In, s0, 2000).state;
  assert.strictEqual(s1._watch_removed.x, 2000);
  const s2In = clone(s1);
  s2In.watchlist = ["x", "y"];
  const s2 = norm(s2In, s1, 3000).state;
  assert.strictEqual(s2._watch_removed.x, undefined);
  assert.strictEqual(s2._watch_added.x, 3000);
});

test("custom_navs / custom_incomes / meta_overrides 按 _kv_ts 合并，同 ts 本地胜并记冲突", () => {
  const l = makeBase({
    custom_navs: { "fund:1": { "2026-01-01": 1.1 }, "fund:onlyL": { "2026-01-01": 2 } },
    _kv_ts: { "custom_navs:fund:1": 200, "custom_navs:fund:onlyL": 10 },
    meta_overrides: { "fund:1": { risk_level: "R2" } },
    _watch_added: {},
  });
  l._kv_ts["meta_overrides:fund:1"] = 100;
  const r = makeBase({
    custom_navs: { "fund:1": { "2026-01-01": 1.2 }, "fund:onlyR": { "2026-01-02": 3 } },
    _kv_ts: { "custom_navs:fund:1": 300, "custom_navs:fund:onlyR": 5 },
    meta_overrides: { "fund:1": { risk_level: "R4" } },
  });
  r._kv_ts["meta_overrides:fund:1"] = 100;
  const res = Sync.mergeStates(l, r);
  assert.strictEqual(res.merged.custom_navs["fund:1"]["2026-01-01"], 1.2);
  assert.strictEqual(res.merged._kv_ts["custom_navs:fund:1"], 300);
  assert.strictEqual(res.merged.custom_navs["fund:onlyL"]["2026-01-01"], 2);
  assert.strictEqual(res.merged.custom_navs["fund:onlyR"]["2026-01-02"], 3);
  assert.strictEqual(res.merged.meta_overrides["fund:1"].risk_level, "R2");
  assert.ok(res.conflicts.some((c) => c.collection === "meta_overrides"));

  const bad = norm(makeBase({ custom_navs: null, custom_incomes: [1, 2], meta_overrides: "bad" }), null, 50).state;
  assert.deepStrictEqual(bad.custom_navs, {});
  assert.deepStrictEqual(bad.custom_incomes, {});
  assert.deepStrictEqual(bad.meta_overrides, {});
});

test("本地偏好保留 local，_sync 与偏好差异不造成伪冲突，远端业务变化能被识别", () => {
  const base = norm(makeBase({
    accounts: [{ id: 1, name: "A", channel_org: "c" }],
    transactions: [{ id: 1, account_id: 1, instrument_id: "x", amount: 10 }],
  }), null, 1000).state;

  const l = clone(base);
  l.settings = { theme: "dark", color_scheme: "cn", notify_channel: "inapp" };
  l.onboarding_dismissed = true;
  l._rev = 42;
  l._sync = { lastAt: 111 };

  const r = clone(base);
  r.settings = { theme: "light", color_scheme: "us", notify_channel: "inapp" };
  r.onboarding_dismissed = false;
  r._rev = 3;
  r._sync = { lastAt: 999 };
  r.custom_business_field = { hello: 1 };

  const m = Sync.mergeStates(l, r);
  assert.deepStrictEqual(m.merged.settings, l.settings);
  assert.strictEqual(m.merged.onboarding_dismissed, true);
  assert.strictEqual(m.merged._rev, 42);
  assert.deepStrictEqual(m.merged._sync, { lastAt: 111 });
  assert.deepStrictEqual(m.merged.custom_business_field, { hello: 1 });
  assert.strictEqual(m.changedFromLocal, true);
  assert.strictEqual(m.changedFromRemote, false);

  const sameBusinessRemote = clone(base);
  sameBusinessRemote.settings = r.settings;
  sameBusinessRemote._rev = 99;
  sameBusinessRemote._sync = { lastAt: 777777 };
  const mPrefOnly = Sync.mergeStates(l, sameBusinessRemote);
  assert.strictEqual(mPrefOnly.changedFromLocal, false);
  assert.strictEqual(mPrefOnly.changedFromRemote, false);

  const syncedRemote = clone(m.merged);
  syncedRemote.settings = r.settings;
  syncedRemote._rev = r._rev;
  syncedRemote._sync = { lastAt: 123456 };
  const m2 = Sync.mergeStates(m.merged, syncedRemote);
  assert.strictEqual(m2.changedFromRemote, false);
  assert.strictEqual(m2.changedFromLocal, false);
});

test("mergeStates 幂等：merge(merged, merged) 无多余变化、冲突为空、结果严格相等", () => {
  const l = norm(makeBase({
    accounts: [{ id: 3, name: "甲", channel_org: "A" }, { id: 8, name: "乙", channel_org: "B" }],
    transactions: [
      { id: 5, account_id: 3, instrument_id: "x", amount: 100 },
      { id: 9, account_id: 8, instrument_id: "y", amount: 200 },
    ],
    watchlist: ["p1", "p2"],
    custom_navs: { x: { d: 1 } },
  }), null, 1000).state;

  const rIn = makeBase({
    accounts: [{ id: 1, name: "乙", channel_org: "B" }, { id: 2, name: "丙", channel_org: "C" }],
    transactions: [
      { id: 20, account_id: 1, instrument_id: "y", amount: 200 },
      { id: 21, account_id: 2, instrument_id: "z", amount: 300 },
      { id: 22, account_id: 1, instrument_id: "y", amount: 999, uid: l.transactions[1].uid, updated_at: 500 },
    ],
    watchlist: ["p2", "p3"],
    _watch_added: { p3: 800 },
    _watch_removed: { p1: 900 },
  });
  const r = norm(rIn, null, 1500).state;
  r._watch_removed = { p1: 900 };

  const m1 = Sync.mergeStates(l, r).merged;
  const m2 = Sync.mergeStates(m1, m1);
  assert.strictEqual(m2.changedFromLocal, false);
  assert.strictEqual(m2.changedFromRemote, false);
  assert.deepStrictEqual(m2.conflicts, []);
  assert.deepStrictEqual(m2.merged, m1);
  assert.strictEqual(Sync.stableStringify(m2.merged), Sync.stableStringify(m1));
});

test("mergeStates 不改入参且保留双方业务字段与 next_id 上界", () => {
  const l = makeBase({ transactions: [{ id: 4, uid: "t1", amount: 1, updated_at: 10 }], local_extra: { a: 1 }, next_id: 50 });
  const r = makeBase({ transactions: [{ id: 9, uid: "t2", amount: 2, updated_at: 10 }], remote_extra: [1, 2], next_id: 70 });
  const lBefore = clone(l), rBefore = clone(r);
  const m = Sync.mergeStates(l, r).merged;
  assert.deepStrictEqual(l, lBefore);
  assert.deepStrictEqual(r, rBefore);
  assert.deepStrictEqual(m.local_extra, { a: 1 });
  assert.deepStrictEqual(m.remote_extra, [1, 2]);
  assert.ok(m.next_id > Math.max(...m.transactions.map((t) => t.id)));
  assert.ok(m.next_id >= 70);
});

(async () => {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
    } catch (err) {
      console.error("FAIL [" + (passed + 1) + "] " + t.name);
      console.error(err && err.stack ? err.stack : err);
      process.exit(1);
    }
  }
  console.log(passed + " 项通过");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
