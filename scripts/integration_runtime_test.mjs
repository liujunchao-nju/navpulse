#!/usr/bin/env node
/**
 * 运行时（runtime.js）与真实 core / storage 内存存储的集成测试（Node 22，不依赖浏览器）
 * 验证：初始化无递归、记多笔账、删除撤销金额精确恢复、非白名单标的新净值发布后自动重算市值、加密口令导出与恢复往返
 */
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(process.cwd());
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

async function main() {
  const core = await load('src/core/index.js');
  const st = await load('src/storage/index.js');
  const { createAppRuntime } = await load('src/runtime/runtime.js');

  const priceState = {
    'icbc:21GS2637': { nav: 1.1113, date: '2026-12-30' },
    'fund:000001': { nav: 0.9850, date: '2026-12-31' },
  };

  const makeInst = (pk, extra = {}) => {
    const p = priceState[pk];
    const isFund = pk.startsWith('fund:');
    const pm = p ? { [p.date]: p.nav } : {};
    return {
      provider_key: pk, name: extra.name || pk, asset_type: isFund ? 'fund' : 'bank_wealth', unit_kind: extra.unit_kind || 'nav',
      currency: 'CNY', price_map: pm, income_map: {}, change_pct_map: {},
      series: p ? [{ date: p.date, unit_nav: p.nav }] : [], share_code: pk.split(':')[1], data_tier: p ? 'cross_section' : 'directory_only',
    };
  };

  const mockMarket = {
    legacySnapshot: null,
    async init() {},
    getStatus() { return { generated_at: 'test', sources_health: [], cross_section_instruments_count: 100, curve_instruments_count: 10 }; },
    async buildInstrumentsForLedger(ls) {
      const keys = new Set(['icbc:21GS2637', 'fund:000001']);
      (ls.transactions || []).forEach((t) => keys.add(String(t.instrument_id)));
      (ls.instruments_extra || []).forEach((i) => keys.add(i.provider_key));
      return Array.from(keys).map((k) => makeInst(k, (ls.instruments_extra || []).find((i) => i.provider_key === k) || {}));
    },
    async getInstrumentBundle(pk) { return makeInst(pk); },
    async ensureCurve() { return { available: true, data_tier: 'full_series', message: 'ok' }; },
    async search(q) {
      if (String(q).includes('000001')) return { items: [{ provider_key: 'fund:000001', title: '华夏成长混合', code_label: '000001', unit_kind: 'nav', asset_type: 'fund', provider: 'fund' }], hint: '' };
      return { items: [{ provider_key: 'icbc:21GS2637', title: '工银天天鑫添益', code_label: '21GS2637', unit_kind: 'nav', asset_type: 'bank_wealth', provider: 'icbc' }], hint: '' };
    },
    async getCrossSection() { return { items: [], total: 0 }; },
    async getDistributionStats() { return { enough: false }; },
    async refresh() { return { updated: false, message: 'ok' }; },
  };

  const mem = st.createMemoryStorage();
  const runtime = createAppRuntime({
    core, storage: mem, storageLib: st, marketStore: mockMarket, skipLegacyMigration: true,
  });
  await runtime.init();
  assert.equal(runtime.state.bootError, '');
  assert.equal(runtime.state.ready, true);

  // 1. 添加基金 000001 记一笔已确认 10000 元 @ nav 0.985
  await runtime.addCandidate({ provider_key: 'fund:000001', title: '华夏成长混合', unit_kind: 'nav', asset_type: 'fund', provider: 'fund' }, { silent: true });
  runtime.openTxModal({ provider_key: 'fund:000001', title: '华夏成长混合', unit_kind: 'nav', channel_org: '天天基金' });
  runtime.setTxDraft({ confirmedMode: 'confirmed', amount: '10000', nav: '0.985', shares: '10152.28' });
  const okTx = await runtime.submitTx();
  assert.equal(okTx, true, 'submitTx should succeed: ' + JSON.stringify(runtime.state.modal.error));

  // 2. 添加非白名单基金测试标的并记一笔
  await runtime.addCandidate({ provider_key: 'fund:000001', title: '华夏成长混合' });
  assert.ok(runtime.state.positions.length >= 1, 'positions should have item');
  const posBefore = runtime.state.positions[0].market_value;
  assert.ok(Math.abs(posBefore - 9999.9958) < 0.05, 'mv should be shares*nav ~ 9999.996, got ' + posBefore);

  // 3. 模拟非快照标的公布了新净值：price 从 0.985 涨到 1.005，loadAll 后市值必须自动增加（不能冻结在买入价！）
  priceState['fund:000001'] = { nav: 1.005, date: '2027-01-01' };
  await runtime.loadAll({ silent: true });
  const posAfterNewNav = runtime.state.positions.find((p) => p.instrument_id === 'fund:000001').market_value;
  assert.ok(posAfterNewNav > posBefore + 150, `expected market value to increase after new NAV: before=${posBefore}, after=${posAfterNewNav}`);

  // 4. 删除最新一笔再撤销，市值恢复原值
  const txId = runtime.state.transactions[0].id;
  await runtime.deleteTx(txId);
  const posAfterDelete = (runtime.state.positions.find((p) => p.instrument_id === 'fund:000001') || {}).market_value || 0;
  assert.ok(posAfterDelete < 10, 'after deleting only position mv should drop to ~0, got ' + posAfterDelete);
  await runtime.toastMgr.runAction(runtime.state.toasts[runtime.state.toasts.length - 1].id);
  const posAfterUndo = runtime.state.positions.find((p) => p.instrument_id === 'fund:000001').market_value;
  assert.ok(Math.abs(posAfterUndo - posAfterNewNav) < 0.02, `undo should restore exact mv: ${posAfterUndo} vs ${posAfterNewNav}`);

  // 5. 加密账本口令导出/解码/恢复往返（不清空库即可恢复覆盖）
  runtime.state.tokenBox.password = 'TestBackupPass2027';
  const token = await runtime.exportTokenNow();
  assert.ok(token.startsWith('NPE1.'), 'encrypted token should have NPE1. prefix');
  // 改一笔数据后恢复旧口令，检查金额回来
  await runtime.deleteTx(runtime.state.transactions[0].id);
  const { decodeLedgerToken } = await load('src/runtime/tokenCodec.js');
  const dec = await decodeLedgerToken(token, 'TestBackupPass2027');
  await runtime._replaceAllState(dec.payload);
  const restoredPos = runtime.state.positions.find((p) => p.instrument_id === 'fund:000001');
  assert.ok(restoredPos && Math.abs(restoredPos.market_value - posAfterNewNav) < 0.02, 'token restore should recover exact market value');

  console.log('ALL RUNTIME INTEGRATION CHECKS PASSED: init, addTx, cross-section NAV auto update, delete/undo, NPE1 roundtrip.');
}

main().catch((e) => { console.error('INTEGRATION TEST FAILED:', e); process.exit(1); });
