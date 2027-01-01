#!/usr/bin/env node
/**
 * 真实 Cloudflare D1 /v2 服务端 + 客户端同步引擎 + runtime 的全链路端到端测试
 * 覆盖：建空间上传、服务端零明文泄露、配对码生成/加入、异端本地流水合并、并发改不同字段保留、同额两笔独立保留、401 鉴权、测试 vault 清理
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(process.cwd());
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const SYNC_ORIGIN = 'https://navpulse-sync-web.pages.dev';
const WRANGLER = 'C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/wrangler_env/node_modules/wrangler/bin/wrangler.js';

function makeMockMarket() {
  const mk = (pk) => ({
    provider_key: pk, name: pk, asset_type: pk.startsWith('fund:') ? 'fund' : 'bank_wealth', unit_kind: 'nav',
    currency: 'CNY', price_map: { '2026-12-31': 1.0 }, income_map: {}, change_pct_map: {},
    series: [{ date: '2026-12-31', unit_nav: 1.0 }], share_code: pk.split(':')[1],
  });
  return {
    async init() {},
    getStatus() { return {}; },
    async buildInstrumentsForLedger(ls) {
      const keys = new Set((ls.transactions || []).map((t) => String(t.instrument_id)));
      (ls.instruments_extra || []).forEach((i) => keys.add(i.provider_key));
      (ls.watchlist || []).forEach((w) => keys.add(String(typeof w === 'string' ? w : w && w.provider_key)));
      keys.delete('undefined'); keys.delete('');
      return Array.from(keys).map(mk);
    },
    async getInstrumentBundle(pk) { return mk(pk); },
    async ensureCurve() { return { available: true }; },
    async search() { return { items: [] }; },
    async getCrossSection() { return { items: [], total: 0 }; },
    async getDistributionStats() { return { enough: false }; },
    async refresh() { return { updated: false }; },
  };
}

async function makeRuntime(label) {
  const core = await load('src/core/index.js');
  const st = await load('src/storage/index.js');
  const { createAppRuntime } = await load('src/runtime/runtime.js');
  const mem = st.createMemoryStorage();
  const rt = createAppRuntime({
    core, storage: mem, storageLib: st, marketStore: makeMockMarket(), skipLegacyMigration: true,
  });
  await rt.init();
  rt._label = label;
  return rt;
}

async function addTx(rt, pk, amount, note = '') {
  await rt.addCandidate({ provider_key: pk, title: pk, unit_kind: 'nav', asset_type: 'bank_wealth' }, { silent: true });
  rt.openTxModal({ provider_key: pk, title: pk, unit_kind: 'nav' });
  rt.setTxDraft({ confirmedMode: 'confirmed', amount: String(amount), nav: '1.0', shares: String(amount), note });
  const ok = await rt.submitTx();
  assert.equal(ok, true, rt._label + ' submitTx failed: ' + JSON.stringify(rt.state.modal.error));
}

async function converge(rts, rounds = 4) {
  for (let i = 0; i < rounds; i++) {
    await Promise.all(rts.map((r) => r.syncNow({ silent: true })));
    await new Promise((res) => setTimeout(res, 300));
  }
  await new Promise((res) => setTimeout(res, 500));
  for (const r of rts) await r.loadAll({ silent: true });
}

function cleanupVaultD1(vaultId) {
  const env = { ...process.env, NO_PROXY: '*', HTTP_PROXY: '', HTTPS_PROXY: '', http_proxy: '', https_proxy: '', ALL_PROXY: '' };
  const sql = `DELETE FROM syn_ops WHERE vault_id='${vaultId}'; DELETE FROM syn_devices WHERE vault_id='${vaultId}'; DELETE FROM syn_vaults WHERE vault_id='${vaultId}'; DELETE FROM syn_checkpoints WHERE vault_id='${vaultId}';`;
  execFileSync('node', [WRANGLER, 'd1', 'execute', 'navpulse-sync-v2', '--remote', '--yes', '--command', sql], {
    env, stdio: 'pipe', timeout: 120000,
  });
}

async function main() {
  const A = await makeRuntime('设备A');
  await addTx(A, 'icbc:21GS2637', 10000, 'A主设备初始本金');
  console.log('1. 开启新同步（口令 PBKDF2 派生 KEK 包裹 DEK）...');
  const enabled = await A.enableNewSync('SyncTestPass_2027_Strong', '测试电脑A');
  assert.equal(enabled, true, 'enableNewSync failed: ' + A.state.sync.error + ' ' + JSON.stringify(A.state.toasts));
  const credsA = A.syncCreds;
  const vaultId = credsA.vaultId;
  console.log('   vaultId =', vaultId);

  let cleaned = false;
  try {
    // 零明文检查：直接读 D1 syn_ops 原始内容（含密文 payload_enc），绝不能出现金额备注或产品代码
    const rawList = await fetch(`${SYNC_ORIGIN}/v2/vaults/${encodeURIComponent(vaultId)}/ops?since_seq=0&limit=100`, {
      headers: { Authorization: `Bearer ${credsA.deviceToken}` },
    }).then((r) => r.json());
    assert.ok(Array.isArray(rawList.ops) && rawList.ops.length > 0, 'server should have uploaded ops');
    const rawStr = JSON.stringify(rawList);
    assert.ok(!rawStr.includes('A主设备初始本金'), 'plaintext note leaked in ciphertext ops');
    assert.ok(!rawStr.includes('21GS2637'), 'plaintext product code leaked in ops payload');

    console.log('2. 无 token / 错 token 访问应返回 401...');
    const unauth = await fetch(`${SYNC_ORIGIN}/v2/vaults/${encodeURIComponent(vaultId)}/head`);
    assert.equal(unauth.status, 401);
    const badAuth = await fetch(`${SYNC_ORIGIN}/v2/vaults/${encodeURIComponent(vaultId)}/head`, { headers: { Authorization: 'Bearer wrong-token-000000000000' } });
    assert.equal(badAuth.status, 401);

    console.log('3. A 生成配对码，B（自带一笔独立本地流水）通过配对码加入...');
    const pair = await A.createPairBundleForAnotherDevice();
    assert.ok(pair && pair.text && pair.text.length > 20, 'pair bundle failed: ' + JSON.stringify(A.state.toasts));

    const B = await makeRuntime('设备B');
    await addTx(B, 'fund:000001', 5000, 'B加入前本地独有流水');
    const joined = await B.joinSyncWithPairText(pair.text);
    assert.equal(joined, true, 'B join failed: ' + JSON.stringify(B.state.toasts));
    assert.equal(B.syncCreds.vaultId, vaultId);

    await converge([A, B], 4);
    const lsA = await A.storage.getState();
    const lsB = await B.storage.getState();
    console.log('   A tx count:', lsA.transactions.length, 'B tx count:', lsB.transactions.length);
    assert.equal(lsA.transactions.length, 2, 'both initial transactions should merge onto A');
    assert.equal(lsB.transactions.length, 2, 'both initial transactions should merge onto B');
    assert.ok(lsB.transactions.some((t) => t.note === 'A主设备初始本金'));
    assert.ok(lsA.transactions.some((t) => t.note === 'B加入前本地独有流水'));

    console.log('4. 两台设备同时对同一笔流水修改不同字段（并发 LWW 字段级合并）...');
    const targetUid = lsA.transactions.find((t) => t.instrument_id === 'icbc:21GS2637').uid;
    await A.storage.transact((draft) => {
      const t = draft.transactions.find((x) => x.uid === targetUid);
      t.note = 'A改了备注字段_并发';
    });
    await B.storage.transact((draft) => {
      const t = draft.transactions.find((x) => x.uid === targetUid);
      t.amount = 12345.67;
      t.shares = 12345.67;
    });
    await converge([A, B], 5);
    const fA = (await A.storage.getState()).transactions.find((t) => t.uid === targetUid);
    const fB = (await B.storage.getState()).transactions.find((t) => t.uid === targetUid);
    assert.equal(fA.note, 'A改了备注字段_并发');
    assert.equal(fB.note, 'A改了备注字段_并发');
    assert.equal(Math.round(fA.amount * 100) / 100, 12345.67);
    assert.equal(Math.round(fB.amount * 100) / 100, 12345.67);

    console.log('5. 两台设备独立录入同产品同金额两笔流水，绝不能合并丢一笔...');
    await Promise.all([
      addTx(A, 'icbc:120034GH', 4000, '同额第一笔A'),
      addTx(B, 'icbc:120034GH', 4000, '同额第二笔B'),
    ]);
    await converge([A, B], 5);
    const txA = (await A.storage.getState()).transactions;
    const txB = (await B.storage.getState()).transactions;
    const cntA = txA.filter((t) => t.instrument_id === 'icbc:120034GH' && Math.round(Number(t.amount) * 100) === 400000).length;
    const cntB = txB.filter((t) => t.instrument_id === 'icbc:120034GH' && Math.round(Number(t.amount) * 100) === 400000).length;
    assert.equal(cntA, 2, 'A should have 2 independent 4000 tx, got ' + cntA);
    assert.equal(cntB, 2, 'B should have 2 independent 4000 tx, got ' + cntB);
    assert.equal(txA.length, 4);
    assert.equal(txB.length, 4);

    // 验证 DB 中明文备注同样不可读
    const rawList2 = await fetch(`${SYNC_ORIGIN}/v2/vaults/${encodeURIComponent(vaultId)}/ops?since_seq=0&limit=500`, {
      headers: { Authorization: `Bearer ${credsA.deviceToken}` },
    }).then((r) => r.json());
    const rawStr2 = JSON.stringify(rawList2);
    for (const secret of ['A改了备注字段_并发', '120034GH', '同额第一笔A']) {
      const idx = rawStr2.indexOf(secret);
      if (idx >= 0) {
        console.error(`Context around leaked "${secret}":`, rawStr2.slice(Math.max(0, idx - 120), idx + 120));
      }
      assert.ok(idx < 0, `plaintext "${secret}" leaked to D1`);
    }

    console.log('6. 验证 outbox 已清空、两端无未解决错误...');
    assert.equal((await A.storage.getOutbox()).length, 0);
    assert.equal((await B.storage.getOutbox()).length, 0);
    console.log('ALL LIVE CLOUD D1 SYNC E2E CHECKS PASSED.');
  } finally {
    try {
      if (A.syncEngine && A.syncEngine.close) A.syncEngine.close();
      console.log('Cleaning up test vault from D1...');
      cleanupVaultD1(vaultId);
      cleaned = true;
      console.log('Test vault cleaned up:', vaultId);
    } catch (e) {
      console.error('WARN cleanup failed for vault', vaultId, e.message);
    }
  }
}

main().catch((e) => { console.error('CLOUD SYNC E2E FAILED:', e); process.exit(1); });
