import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  applyOperationToState, applyOperationsBatch, bootstrapFromLegacyState,
  cleanStateForExport, mergeStates, stableStringify,
} from '../../src/sync/reducer.js';
import { nextHLC, compareHLC } from '../../src/sync/hlc.js';

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function baseLedger() {
  return {
    accounts: [{ id: 1, uid: 'acc-1', name: '默认账户', channel_org: '招行' }],
    instruments_extra: [{ provider_key: 'fund:000001', name: '测试基金', unit_kind: 'nav' }],
    transactions: [
      { id: 10, uid: 'tx-pend-1', account_id: 1, instrument_id: 'fund:000001', side: 'BUY', status: 'pending', order_date: '2026-12-30', confirm_date: null, amount: 1000, net_amount: 1000, shares: null, nav: null, fee: 0, note: '初始' },
    ],
    balances: [], rules: [], quotas: [], watchlist: ['fund:000001'],
    custom_navs: { 'fund:000001': { '2026-12-31': 1.01 } },
    custom_incomes: {}, meta_overrides: {}, settings: { theme: 'light' }, next_id: 20, _rev: 0,
  };
}

function opId(dev, n) {
  return `${dev}-op-${n}-${Math.random().toString(36).slice(2, 8)}`;
}

test('同步 reducer 属性测试（种子 PRNG 200 轮）：3 设备任意交错/重复/分批应用与合并后 cleanStateForExport 哈希一致', () => {
  const roundSummaries = { total: 0 };
  for (let round = 0; round < 200; round++) {
    const rnd = mulberry32(100003 + round * 97);
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
    const base = baseLedger();
    const globalOps = [];

    // 各设备基于 base 本地已见 HLC 离线生成操作（不立即互相同步）
    const localLast = { A: null, B: null, C: null };
    const mkHlc = (dev, nowBase) => {
      localLast[dev] = nextHLC(localLast[dev], nowBase + Math.floor(rnd() * 5000), dev);
      return localLast[dev];
    };
    const t0 = 1800000000000 + round * 100000;

    // 1) 同产品同金额两笔独立新增（不同 entity_id）-> 不能被内容哈希吞成一笔
    const buy1 = 'buy-A-' + round, buy2 = 'buy-B-' + round;
    globalOps.push(
      { op_id: opId('A', 1), entity_type: 'tx', entity_id: buy1, kind: 'put', fields: { id: 101, uid: buy1, account_id: 1, instrument_id: 'fund:000001', side: 'BUY', status: 'pending', order_date: '2026-12-31', amount: 666, net_amount: 666, fee: 0, note: '同额独立1' }, hlc: mkHlc('A', t0), device_id: 'A' },
      { op_id: opId('B', 2), entity_type: 'tx', entity_id: buy2, kind: 'put', fields: { id: 102, uid: buy2, account_id: 1, instrument_id: 'fund:000001', side: 'BUY', status: 'pending', order_date: '2026-12-31', amount: 666, net_amount: 666, fee: 0, note: '同额独立2' }, hlc: mkHlc('B', t0), device_id: 'B' },
    );

    // 2) 并发改同一笔不同字段 note vs amount
    globalOps.push(
      { op_id: opId('A', 3), entity_type: 'tx', entity_id: 'tx-pend-1', kind: 'patch', fields: { note: 'A改的备注' + round }, hlc: mkHlc('A', t0), device_id: 'A' },
      { op_id: opId('B', 4), entity_type: 'tx', entity_id: 'tx-pend-1', kind: 'patch', fields: { amount: 1800 + (round % 7), net_amount: 1800 + (round % 7) }, hlc: mkHlc('B', t0), device_id: 'B' },
    );

    // 3) 同时 confirm 同一 pending（一半轮次给相同值，一半给不同值）
    const confSame = rnd() < 0.5;
    const hConfA = mkHlc('A', t0);
    const hConfB = mkHlc('B', t0 + 50);
    globalOps.push(
      { op_id: opId('A', 5), entity_type: 'tx', entity_id: 'tx-pend-1', kind: 'confirm', fields: { confirm_date: '2027-01-01', nav: 1.2, shares: 1500, amount: 1800, net_amount: 1800 }, hlc: hConfA, device_id: 'A' },
      { op_id: opId('B', 6), entity_type: 'tx', entity_id: 'tx-pend-1', kind: 'confirm', fields: { confirm_date: '2027-01-01', nav: 1.2, shares: confSame ? 1500 : 1600, amount: 1800, net_amount: 1800 }, hlc: hConfB, device_id: 'B' },
    );

    // 4) 并发删除与修改（随机目标 buy1 或旧流水），外加 confirm 新建不存在流水
    const targetDel = pick([buy1, buy2, 'tx-pend-1']);
    globalOps.push(
      { op_id: opId('C', 7), entity_type: 'tx', entity_id: targetDel, kind: 'delete', hlc: mkHlc('C', t0 + 10), device_id: 'C' },
      { op_id: opId('A', 8), entity_type: 'tx', entity_id: targetDel, kind: 'patch', fields: { note: '删除同时改的备注' + round }, hlc: mkHlc('A', t0 + 20), device_id: 'A' },
    );

    // 5) watchlist 并发加/删、kv_field 点级并发写不同日期
    globalOps.push(
      { op_id: opId('B', 9), entity_type: 'watchlist', entity_id: 'fund:110011', kind: 'put', value: 'fund:110011', hlc: mkHlc('B', t0), device_id: 'B' },
      { op_id: opId('C', 10), entity_type: 'kv_field', entity_id: 'custom_navs|fund:000001|2027-01-01', kind: 'put', value: 1.05, hlc: mkHlc('C', t0), device_id: 'C' },
      { op_id: opId('A', 11), entity_type: 'kv_field', entity_id: 'custom_navs|fund:000001|2027-01-02', kind: 'put', value: 1.06, hlc: mkHlc('A', t0), device_id: 'A' },
    );

    // 6) 重复发送同 op_id（池里随机塞入副本）并打乱三台设备各自的到达顺序
    const poolWithDup = globalOps.slice();
    for (let i = 0; i < 4; i++) poolWithDup.push(pick(globalOps));

    const shuffle = (arr) => {
      const a = arr.slice();
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
      }
      return a;
    };

    let replicas = [base, base, base].map((s) => applyOperationsBatch(s, []).state);
    for (let r = 0; r < 3; r++) {
      const seq = shuffle(poolWithDup);
      if (r === 0) {
        // 单大批次
        replicas[r] = applyOperationsBatch(replicas[r], seq).state;
      } else if (r === 1) {
        // 多个小批次
        for (let i = 0; i < seq.length; i += 3) replicas[r] = applyOperationsBatch(replicas[r], seq.slice(i, i + 3)).state;
      } else {
        // 逐条 applyOperationToState
        for (const op of seq) replicas[r] = applyOperationToState(replicas[r], op).state;
      }
    }

    const exp = replicas.map((s) => JSON.stringify(cleanStateForExport(s)));
    assert.equal(exp[0], exp[1], `round ${round} replica0 vs replica1 diverged`);
    assert.equal(exp[1], exp[2], `round ${round} replica1 vs replica2 diverged`);

    // 关键语义断言
    const clean = cleanStateForExport(replicas[0]);
    const survivingBuys = clean.transactions.filter((t) => t.uid === buy1 || t.uid === buy2);
    assert.equal(new Set(survivingBuys.map((t) => t.uid)).size, survivingBuys.length, `round ${round} 不得出现重复 uid 行`);
    if (targetDel !== buy1 && targetDel !== buy2) {
      assert.equal(survivingBuys.length, 2, `round ${round} 未被并发删除的两笔同额独立新增必须仍是 2 笔，实得 ${survivingBuys.length}`);
    }

    if (targetDel !== 'tx-pend-1') {
      const tPend = clean.transactions.find((t) => t.uid === 'tx-pend-1' || t.id === 10);
      assert.ok(tPend, 'seed tx exists when not targeted by concurrent delete');
      assert.ok(tPend.note !== undefined && String(tPend.note).length > 0, 'note preserved');
    }

    // kv_field 两个不同日期都保留
    assert.equal(clean.custom_navs['fund:000001']['2027-01-01'], 1.05);
    assert.equal(clean.custom_navs['fund:000001']['2027-01-02'], 1.06);
    assert.equal(clean.custom_navs['fund:000001']['2026-12-31'], 1.01);

    roundSummaries.total++;
  }
  assert.equal(roundSummaries.total, 200);
});

test('专项：同产品同金额独立两笔仍是 2 笔；不同字段改动都保留；慢时钟本地修改不被远端旧 HLC 覆盖', () => {
  let st = baseLedger();
  const r1 = applyOperationsBatch(st, [
    { op_id: 'p1', entity_type: 'tx', entity_id: 'u-new-1', kind: 'put', fields: { uid: 'u-new-1', id: 201, account_id: 1, instrument_id: 'fund:000001', side: 'BUY', status: 'confirmed', order_date: '2026-12-31', confirm_date: '2026-12-31', amount: 500, net_amount: 500, shares: 100, nav: 5, note: '第一笔' }, hlc: '100.0.A', device_id: 'A' },
    { op_id: 'p2', entity_type: 'tx', entity_id: 'u-new-2', kind: 'put', fields: { uid: 'u-new-2', id: 202, account_id: 1, instrument_id: 'fund:000001', side: 'BUY', status: 'confirmed', order_date: '2026-12-31', confirm_date: '2026-12-31', amount: 500, net_amount: 500, shares: 100, nav: 5, note: '第二笔' }, hlc: '101.0.B', device_id: 'B' },
    { op_id: 'p3', entity_type: 'tx', entity_id: 'u-new-1', kind: 'patch', fields: { note: '并发改备注' }, hlc: '102.0.B', device_id: 'B' },
    { op_id: 'p4', entity_type: 'tx', entity_id: 'u-new-1', kind: 'patch', fields: { amount: 880 }, hlc: '103.0.A', device_id: 'A' },
  ]);
  st = r1.state;
  const two = st.transactions.filter((t) => String(t.uid).startsWith('u-new-'));
  assert.equal(two.length, 2);
  const t1 = two.find((t) => t.uid === 'u-new-1');
  assert.equal(t1.note, '并发改备注');
  assert.equal(t1.amount, 880);

  // 慢时钟：本机时钟比远端已见 HLC 慢 120,000ms
  const remoteHlc = nextHLC(null, 1800000120000, 'remoteDev');
  const localSlowHlc = nextHLC(remoteHlc, 1800000120000 - 120000, 'localSlowDev');
  assert.ok(compareHLC(localSlowHlc, remoteHlc) > 0);

  let st2 = applyOperationToState(baseLedger(), { op_id: 'rh1', entity_type: 'tx', entity_id: 'tx-pend-1', kind: 'patch', fields: { amount: 1111 }, hlc: remoteHlc, device_id: 'remoteDev' }).state;
  // 远端旧 HLC 到达覆盖不了更新的本地 HLC
  st2 = applyOperationToState(st2, { op_id: 'lh1', entity_type: 'tx', entity_id: 'tx-pend-1', kind: 'patch', fields: { amount: 2222 }, hlc: localSlowHlc, device_id: 'localSlowDev' }).state;
  st2 = applyOperationToState(st2, { op_id: 'rh2', entity_type: 'tx', entity_id: 'tx-pend-1', kind: 'patch', fields: { amount: 3333 }, hlc: '1800000050000.0.remoteDev', device_id: 'remoteDev' }).state;
  const tx2 = st2.transactions.find((t) => t.uid === 'tx-pend-1');
  assert.equal(tx2.amount, 2222, 'remote older HLC must not overwrite local newer HLC despite slow wall clock');
});

test('专项：confirm 幂等不翻倍/不重复乘份额；同值重复 applied:false；不同确认值记入 _sync_conflicts 且各副本收敛', () => {
  const base = applyOperationsBatch(baseLedger(), []).state;
  const confirmOp = {
    op_id: 'conf-1', entity_type: 'tx', entity_id: 'tx-pend-1', kind: 'confirm',
    fields: { confirm_date: '2027-01-02', nav: 1.25, shares: 800, amount: 1000, net_amount: 1000 },
    hlc: '200.0.A', device_id: 'A',
  };

  const first = applyOperationToState(base, confirmOp);
  assert.equal(first.applied, true);
  const second = applyOperationToState(first.state, confirmOp);
  assert.equal(second.applied, false, '重复 confirm 返回 applied:false');
  const txList = cleanStateForExport(second.state).transactions.filter((t) => t.uid === 'tx-pend-1');
  assert.equal(txList.length, 1, 'confirm 不新建第二笔');
  assert.equal(txList[0].shares, 800, 'confirm 幂等不翻倍份额');
  assert.equal(txList[0].status, 'confirmed');

  // 同值不同 op_id 的重复 confirm -> 不重复、无冲突
  const sameValDiffOp = applyOperationToState(second.state, Object.assign({}, confirmOp, { op_id: 'conf-1-dup-id', hlc: '201.0.B', device_id: 'B' }));
  assert.equal(sameValDiffOp.applied, false);
  assert.ok(!sameValDiffOp.conflict);
  assert.equal(sameValDiffOp.state._sync_conflicts.length, 0);

  // 不同确认值并发 confirm
  const conflictOp = {
    op_id: 'conf-2', entity_type: 'tx', entity_id: 'tx-pend-1', kind: 'confirm',
    fields: { confirm_date: '2027-01-02', nav: 1.3, shares: 900, amount: 1170, net_amount: 1170 },
    hlc: '202.0.C', device_id: 'C',
  };
  const rA = applyOperationsBatch(base, [confirmOp, conflictOp]);
  const rB = applyOperationsBatch(base, [conflictOp, confirmOp]);
  assert.ok(rA.state._sync_conflicts.length >= 1, 'conflict recorded');
  assert.ok(rB.state._sync_conflicts.length >= 1, 'conflict recorded regardless of order');
  assert.ok(rA.conflicts.length >= 1 && rA.conflicts[0].local && rA.conflicts[0].incoming, 'conflict shape {entity_id, local, incoming, at}');
  assert.equal(rA.conflicts[0].entity_id, 'tx-pend-1');
  assert.equal(rA.conflicts[0].at, conflictOp.hlc);

  // 不盲目覆盖与收敛兼得：最终确认值按 LWW 全序确定且两副本一致、不翻倍
  assert.equal(JSON.stringify(cleanStateForExport(rA.state)), JSON.stringify(cleanStateForExport(rB.state)));
  const txsA = cleanStateForExport(rA.state).transactions.filter((t) => t.uid === 'tx-pend-1');
  assert.equal(txsA.length, 1);
  assert.equal(txsA[0].status, 'confirmed');
  assert.ok(txsA[0].shares === 800 || txsA[0].shares === 900);
});

test('bootstrapFromLegacyState：生成 uid 与 put ops、entity_id 用 uid/provider_key、重放状态与 cleanStateForExport 等价', () => {
  const legacy = baseLedger();
  const { ops, state } = bootstrapFromLegacyState(legacy, 'devBoot', 1800000000000);
  assert.ok(Array.isArray(ops) && ops.length >= 4);
  assert.ok(ops.every((o) => o.kind === 'put' && o.op_id && o.hlc && o.entity_id));
  assert.ok(ops.filter((o) => o.entity_type === 'tx').every((o) => o.entity_id === o.fields.uid));

  const replayed = applyOperationsBatch(legacy, ops);
  assert.equal(stableStringify(cleanStateForExport(replayed.state)), stableStringify(cleanStateForExport(state)));
  assert.equal(cleanStateForExport(state).transactions.length, legacy.transactions.length);

  // mergeStates 直接合并两个含内部 _sync_meta 的副本也收敛
  const sA = applyOperationToState(state, { op_id: 'mA', entity_type: 'tx', entity_id: 'm-new-a', kind: 'put', fields: { uid: 'm-new-a', amount: 50, side: 'BUY', status: 'pending', order_date: '2026-12-31' }, hlc: nextHLC(null, 1800000001000, 'A'), device_id: 'A' }).state;
  const sB = applyOperationToState(state, { op_id: 'mB', entity_type: 'tx', entity_id: 'm-new-b', kind: 'put', fields: { uid: 'm-new-b', amount: 60, side: 'BUY', status: 'pending', order_date: '2026-12-31' }, hlc: nextHLC(null, 1800000001000, 'B'), device_id: 'B' }).state;
  const mergedAB = mergeStates(sA, sB);
  const mergedBA = mergeStates(sB, sA);
  assert.equal(stableStringify(cleanStateForExport(mergedAB)), stableStringify(cleanStateForExport(mergedBA)));
  assert.equal(cleanStateForExport(mergedAB).transactions.filter((t) => String(t.uid || '').startsWith('m-new-')).length, 2);
});
