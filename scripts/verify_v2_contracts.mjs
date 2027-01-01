#!/usr/bin/env node
/**
 * 跨模块契约自动核验：一旦 src/core、src/storage、src/sync 合并进来立即运行
 * 检查 runtime.js 对它们的全部调用签名是否吻合、storage ctx.enqueueOps 是否工作、
 * syncDiff 生成的 op 能否被 Qoder 的 reducer 正确重放并保持多副本收敛。
 */
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(process.cwd());
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

const results = [];
function ok(name, detail = '') { results.push({ ok: true, name, detail }); console.log(`PASS  ${name} ${detail}`); }
function fail(name, err) { results.push({ ok: false, name, detail: String(err && err.message || err) }); console.error(`FAIL  ${name}: ${err && err.stack || err}`); }

async function run() {
  const core = await load('src/core/index.js');
  const st = await load('src/storage/index.js');
  const syncLib = await load('src/sync/index.js');
  const { diffLocalChanges, ensureEntityUids } = await load('src/runtime/syncDiff.js');

  const coreFns = ['computePortfolio', 'computeInstrumentMetrics', 'evaluateRules', 'applyTxToState', 'confirmTxInState', 'cancelTxInState', 'deleteTxInState', 'restoreTxInState', 'autoConfirmPendingInState'];
  for (const fn of coreFns) {
    if (typeof core[fn] !== 'function') fail(`core.${fn} exported`, `missing function (keys: ${Object.keys(core).slice(0,40).join(',')})`);
    else ok(`core.${fn} exported`);
  }

  // Storage transact ctx.enqueueOps
  const mem = st.createMemoryStorage();
  await mem.init();
  let enqueueWorks = false;
  await mem.transact((draft, ctx) => {
    draft.transactions = [{ id: 1, uid: 't1', side: 'BUY', status: 'confirmed', amount: 100, net_amount: 100, instrument_id: 'fund:000001', order_date: '2026-12-28', confirm_date: '2026-12-29' }];
    if (ctx && typeof ctx.enqueueOps === 'function') { ctx.enqueueOps([{ op_id: 'op-test-1', entity_type: 'tx', entity_id: 't1', kind: 'put', fields: { amount: 100 } }]); enqueueWorks = true; }
    return 'done';
  });
  const outbox = await mem.getOutbox();
  if (enqueueWorks && outbox.some((o) => o.op_id === 'op-test-1')) ok('storage.transact ctx.enqueueOps 与 getOutbox 联动正常');
  else fail('storage.transact ctx.enqueueOps', `enqueueWorks=${enqueueWorks}, outboxLen=${outbox.length} (需 runtime fallback appendOutbox 兜底检查)`);

  // syncDiff -> Qoder reducer 双向合并测试
  if (typeof syncLib.applyOperationsBatch === 'function' || typeof syncLib.applyOperationToState === 'function') {
    const applyOps = (s, ops) => {
      if (syncLib.applyOperationsBatch) return syncLib.applyOperationsBatch(s, ops).state || syncLib.applyOperationsBatch(s, ops);
      let cur = s;
      for (const op of ops) cur = syncLib.applyOperationToState(cur, op).state || cur;
      return cur;
    };
    const base0 = { transactions: [], accounts: [{ id: 1, uid: 'acc1', name: '工商银行', channel_org: '工商银行' }], instruments_extra: [], balances: [], rules: [], quotas: [], watchlist: [], custom_navs: {}, custom_incomes: {}, meta_overrides: {} };
    ensureEntityUids(base0);

    // 场景 1: 两台独立设备各自录入同产品同金额 4000 元两笔真实交易 -> 合并必须保留 2 笔！
    const makeBuy = (uid, amount) => ({ id: 1, uid, _sync_uid: uid, account_id: 1, instrument_id: 'icbc:21GS2637', side: 'BUY', status: 'confirmed', order_date: '2026-12-28', confirm_date: '2026-12-29', amount, net_amount: amount, shares: 3600, nav: 1.111 });
    const sA = structuredClone(base0); sA.transactions.push(makeBuy('uuid-A-1', 4000));
    const sB = structuredClone(base0); sB.transactions.push(makeBuy('uuid-B-1', 4000));
    const opsA = diffLocalChanges(base0, sA, { deviceId: 'devA' }).ops;
    const opsB = diffLocalChanges(base0, sB, { deviceId: 'devB' }).ops;
    const merged = applyOps(applyOps(structuredClone(base0), opsA), opsB);
    if ((merged.transactions || []).length === 2) ok('syncDiff+reducer: 两笔独立同额交易合并保留 2 笔');
    else fail('syncDiff+reducer 独立同额合并', `merged tx count = ${(merged.transactions||[]).length}`);

    // 场景 2: 同一起点，A 改 amount，B 改 note，字段级合并两者都保留
    const s0 = structuredClone(base0); const t0 = makeBuy('uuid-tx-shared', 4000); s0.transactions.push(t0);
    const sA2 = structuredClone(s0); sA2.transactions[0].amount = 4500; sA2.transactions[0].net_amount = 4500;
    const sB2 = structuredClone(s0); sB2.transactions[0].note = 'B写的备注';
    const m2 = applyOps(applyOps(structuredClone(s0), diffLocalChanges(s0, sA2, { deviceId: 'devA' }).ops), diffLocalChanges(s0, sB2, { deviceId: 'devB' }).ops);
    if (m2.transactions[0].amount === 4500 && m2.transactions[0].note === 'B写的备注') ok('syncDiff+reducer: 并发改不同字段两个修改都保留');
    else fail('syncDiff+reducer 并发字段合并', JSON.stringify({ amount: m2.transactions[0].amount, note: m2.transactions[0].note }));

    // 场景 3: 幂等重放同一批 op 两次，不产生重复数据或变化
    const once = applyOps(structuredClone(s0), opsA.concat(opsB));
    const twice = applyOps(structuredClone(once), opsA.concat(opsB));
    const stripMeta = (o) => JSON.stringify(o.transactions);
    if (stripMeta(once) === stripMeta(twice)) ok('syncDiff+reducer: 重复重放同一批操作幂等');
    else fail('syncDiff+reducer 幂等', '两次重放 transactions 不一致');
  } else {
    fail('syncLib reducer export', '缺少 applyOperationsBatch 或 applyOperationToState');
  }

  for (const fn of ['deriveKEK', 'generateDEK', 'wrapDEK', 'unwrapDEK', 'createSyncEngine']) {
    if (typeof syncLib[fn] !== 'function') fail(`syncLib.${fn} exported`, 'missing');
    else ok(`syncLib.${fn} exported`);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nContract check summary: ${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

run().catch((e) => { console.error('Runner exception:', e); process.exit(1); });
