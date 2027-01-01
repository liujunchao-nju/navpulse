import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../../src/core/index.js';
import { resolveConfirmedFields } from '../../src/core/domain.js';
import { createMemoryStorage } from '../../src/storage/index.js';
import { createAppRuntime } from '../../src/runtime/runtime.js';
import {
  pickerItemMetrics, safeDrawdownPct, fmtDrawdown, fmtMinBuy, intervalLabel, intervalCaliber, caliberSummary,
} from '../../src/data/metricPresentation.js';

function makeHarness() {
  const prices = {
    'fund:000001': { nav: 1.2345, date: '2026-12-31' },
    'bank:inc1': null,
  };
  const catalogUnitKind = {
    'bank:inc1': 'income',
  };
  const makeInst = (pk, extra = {}) => {
    const p = prices[pk];
    const isFund = pk.startsWith('fund:');
    return {
      provider_key: pk, name: extra.name || pk,
      asset_type: extra.asset_type || (isFund ? 'fund' : 'bank_wealth'),
      unit_kind: extra.unit_kind || catalogUnitKind[pk] || 'nav',
      currency: 'CNY', price_map: p ? { [p.date]: p.nav } : {},
      income_map: {}, change_pct_map: {},
      series: p ? [{ date: p.date, unit_nav: p.nav }] : [],
      share_code: pk.split(':')[1], data_tier: 'cross_section',
    };
  };
  const market = {
    async init() {},
    getStatus() { return { generated_at: 'test', sources_health: [] }; },
    async buildInstrumentsForLedger(ls) {
      const keys = new Set(['fund:000001']);
      (ls.transactions || []).forEach((t) => {
        // 模拟目录未收录的现金类标的：buildInstrumentsForLedger 中也不存在该 provider_key
        if (String(t.instrument_id) !== 'bank:inc1' && String(t.instrument_id) !== 'bank:inc-pend') keys.add(String(t.instrument_id));
      });
      (ls.instruments_extra || []).forEach((i) => {
        if (i.provider_key !== 'bank:inc1' && i.provider_key !== 'bank:inc-pend') keys.add(i.provider_key);
      });
      return Array.from(keys).map((k) => makeInst(k));
    },
    async getInstrumentBundle(pk) { return makeInst(pk); },
    async ensureCurve() { return { available: true }; },
    async search(q) {
      const s = String(q);
      if (s === '000001') {
        return { items: [
          { provider_key: 'fund:000001C', code_label: '000001C', share_code: '000001C', title: '模糊首条干扰', unit_kind: 'nav', asset_type: 'fund' },
          { provider_key: 'fund:000001', code_label: '000001', share_code: '000001', title: '精确基金', unit_kind: 'nav', asset_type: 'fund' },
        ], hint: '' };
      }
      if (s === '000999') {
        return { items: [{ provider_key: 'fund:000999A', code_label: '000999A', share_code: '000999A', title: '仅模糊相似', unit_kind: 'nav' }], hint: '' };
      }
      return { items: [], hint: '' };
    },
    async getCrossSection() { return { items: [], total: 0 }; },
    async getDistributionStats() { return { enough: false }; },
    async refresh() { return { updated: false }; },
  };

  async function newRuntime() {
    const storage = createMemoryStorage();
    const runtime = createAppRuntime({ core, storage, storageLib: { createMemoryStorage }, marketStore: market, skipLegacyMigration: true });
    await runtime.init();
    return runtime;
  }
  return { newRuntime };
}

function cleanupRuntime(runtime) {
  if (runtime.toastMgr) runtime.toastMgr.clearAll();
  if (runtime._pushSyncTimer) { clearTimeout(runtime._pushSyncTimer); runtime._pushSyncTimer = null; }
}

test('TxModal: 现金管理类仅按金额直接确认，剥离 nav/shares/fee 且 DIVIDEND 归一 BUY，取出超余额拦截', async (t) => {
  const { newRuntime } = makeHarness();
  const r = await newRuntime();
  t.after(() => cleanupRuntime(r));

  r.openTxModal({ provider_key: 'bank:inc1', title: '天天盈', unit_kind: 'income', asset_type: 'bank_wealth' });
  assert.equal(r.state.txDraft.confirmedMode, 'confirmed');
  assert.equal(r.state.txDraft.side, 'BUY');

  r.setTxDraft({ side: 'DIVIDEND', amount: '1000' });
  assert.equal(r.state.txDraft.side, 'BUY', 'income 不支持分红方向，自动归一为买入');
  r.setTxDraft({ side: 'SELL', nav: '1.2', shares: '400', fee: '9' });
  assert.equal(r.state.txDraft.nav, '');
  assert.equal(r.state.txDraft.shares, '');
  assert.equal(r.state.txDraft.fee, '0');
  assert.equal(r.state.txDraft.confirmedMode, 'confirmed');

  assert.equal(await r.submitTx(), false);
  assert.ok(r.state.modal.error);

  r.setTxDraft({ side: 'BUY', amount: '10000' });
  assert.match(r.state.txDraft.previewText, /按金额/);
  assert.equal(await r.submitTx(), true, 'income 直接确认成功: ' + r.state.modal.error);
  const buyTx = (await r.storage.getState()).transactions.find((x) => x.instrument_id === 'bank:inc1');
  assert.ok(buyTx);
  assert.equal(buyTx.status, 'confirmed');
  assert.equal(Number(buyTx.amount), 10000);
  assert.equal(buyTx.shares, null);
  assert.equal(buyTx.nav, null);

  r.openTxModal({ provider_key: 'bank:inc1', title: '天天盈', unit_kind: 'income' });
  r.setTxDraft({ side: 'SELL', amount: '999999' });
  assert.equal(await r.submitTx(), false, '取出超过可用余额必须失败');
  r.setTxDraft({ side: 'SELL', amount: '2000' });
  assert.equal(await r.submitTx(), true, 'income 取出成功: ' + r.state.modal.error);
  const sellTx = (await r.storage.getState()).transactions.filter((x) => x.instrument_id === 'bank:inc1').find((x) => x.side === 'SELL');
  assert.equal(sellTx.status, 'confirmed');
  assert.equal(Number(sellTx.amount), 2000);
  assert.equal(sellTx.shares, null);
});

test('TxModal: 在途模式绝不泄露历史净值；确认模式金额/份额/手续费按核心口径联动', async (t) => {
  const { newRuntime } = makeHarness();
  const r = await newRuntime();
  t.after(() => cleanupRuntime(r));

  r.openTxModal({ provider_key: 'fund:000001', title: '华夏成长', unit_kind: 'nav', latest_nav: 1.2345 });
  assert.equal(r.state.txDraft.confirmedMode, 'pending');
  assert.equal(r.state.txDraft.nav, '', '在途模式默认不预填历史净值');
  r.setTxDraft({ amount: '1000' });
  assert.ok(!r.state.txDraft.previewText.includes('1.2345'));

  r.setTxDraft({ confirmedMode: 'confirmed', nav: '1.25', fee: '10' });
  assert.equal(r.state.txDraft.shares, String(resolveConfirmedFields('BUY', 1000, null, 1.25, 10).shares));
  assert.match(r.state.txDraft.previewText, /手续费 ¥10/);

  r.setTxDraft({ fee: '20' });
  assert.equal(r.state.txDraft.shares, String(resolveConfirmedFields('BUY', 1000, null, 1.25, 20).shares));

  r.setTxDraft({ confirmedMode: 'pending' });
  assert.equal(r.state.txDraft.nav, '', '切回在途清空旧净值');
  assert.equal(r.state.txDraft.shares, '', '切回在途清空推算份额');
  assert.ok(!r.state.txDraft.previewText.includes('1.25'));

  assert.equal(await r.submitTx(), true, 'pending 提交成功: ' + r.state.modal.error);
  const pending = (await r.storage.getState()).transactions.find((x) => x.status === 'pending');
  assert.ok(pending);
  assert.ok(pending.nav === null || pending.nav === undefined || pending.nav === '');
});

test('ConfirmTxModal: 金额/份额双向联动、手续费触发重算，现金类在途确认走金额口径', async (t) => {
  const { newRuntime } = makeHarness();
  const r = await newRuntime();
  t.after(() => cleanupRuntime(r));

  r.openTxModal({ provider_key: 'fund:000001', title: '华夏成长', unit_kind: 'nav' });
  r.setTxDraft({ amount: '1000' });
  assert.equal(await r.submitTx(), true);
  const pendingNav = r.state.transactions.find((x) => x.status === 'pending' && x.instrument_id === 'fund:000001');
  assert.ok(pendingNav);

  r.openConfirmModal(pendingNav);
  r.setConfirmDraft({ confirm_date: '2026-12-31', nav: '2', fee: '5', amount: '1005' });
  assert.equal(r.state.confirmDraft.shares, '500');
  r.setConfirmDraft({ shares: '200' });
  assert.equal(r.state.confirmDraft._sharesManual, true);
  assert.equal(r.state.confirmDraft.amount, '405');
  r.setConfirmDraft({ fee: '10' });
  assert.equal(r.state.confirmDraft.amount, '410', '手续费改动需按手填份额联动重算金额');
  r.setConfirmDraft({ amount: '500' });
  assert.equal(r.state.confirmDraft._sharesManual, false);
  assert.equal(Number(r.state.confirmDraft.shares), resolveConfirmedFields('BUY', 500, null, 2, 10).shares);

  assert.equal(await r.submitConfirm(), true, '净值类确认提交成功: ' + r.state.modal.error);
  const doneNav = (await r.storage.getState()).transactions.find((x) => (x.uid || String(x.id)) === (pendingNav.uid || String(pendingNav.id)));
  assert.equal(doneNav.status, 'confirmed');
  assert.equal(Number(doneNav.nav), 2);
  assert.equal(Number(doneNav.fee), 10);

  await r._mutateLedger((draft) => {
    const acc = (draft.accounts || [])[0] || { id: 1 };
    if (!draft.accounts || !draft.accounts.length) draft.accounts = [{ id: 1, name: '默认账户', channel_org: '默认平台' }];
    draft.transactions = draft.transactions || [];
    draft.transactions.push({
      id: 9999, uid: 'tx-income-pending-1', account_id: acc.id, instrument_id: 'bank:inc-pend', side: 'BUY',
      status: 'pending', order_date: '2026-12-29', confirm_date: null, expected_confirm_date: '2026-12-31',
      amount: 1500, shares: null, nav: null, fee: 0, net_amount: 1500, channel_org: '测试银行', note: '', external_ref: '',
    });
  });
  await r.loadAll({ silent: true });
  const pendingInc = r.state.transactions.find((x) => x.instrument_id === 'bank:inc-pend' && x.status === 'pending');
  assert.ok(pendingInc);
  r._lastInstrumentsForCore = null;

  r.openConfirmModal({ ...pendingInc, unit_kind: 'income' });
  assert.equal(r.state.confirmDraft._unitKind, 'income');
  r.setConfirmDraft({ amount: '' });
  assert.equal(await r.submitConfirm(), false, '现金类确认金额为空/0 必须拦截');
  assert.ok(r.state.modal.error);

  r.setConfirmDraft({ amount: '2000' });
  assert.equal(await r.submitConfirm(), true, '现金类在途确认成功: ' + r.state.modal.error);
  const doneInc = (await r.storage.getState()).transactions.find((x) => x.instrument_id === 'bank:inc-pend');
  assert.equal(doneInc.status, 'confirmed');
  assert.equal(Number(doneInc.amount), 2000);
  assert.equal(doneInc.shares, null);
  assert.equal(doneInc.nav, null);
});

test('ManualNavModal: 万份收益空白拦截不隐式转 0，字符串 0 合法保存，busy 正确释放', async (t) => {
  const { newRuntime } = makeHarness();
  const r = await newRuntime();
  t.after(() => cleanupRuntime(r));

  r.openManualNavModal({ provider_key: 'bank:inc1', unit_kind: 'income', title: '天天盈' });
  r.state.manualNavDraft.wanshou = '   ';
  assert.equal(await r.submitManualNav(), false);
  assert.match(r.state.modal.error, /万份收益/);
  assert.equal(r.state.modal.busy, false);
  let ls = await r.storage.getState();
  assert.ok(!((ls.custom_incomes || {}).bank && ls.custom_incomes.bank['bank:inc1']));

  r.state.manualNavDraft.wanshou = '0';
  assert.equal(await r.submitManualNav(), true, "'0' 是合法万份收益: " + r.state.modal.error);
  ls = await r.storage.getState();
  const d = r.state.manualNavDraft.date;
  assert.equal(ls.custom_incomes['bank:inc1'][d].wanshou, 0);

  r.openManualNavModal({ provider_key: 'fund:000001', unit_kind: 'nav', title: '华夏成长' });
  r.state.manualNavDraft.unit_nav = '';
  assert.equal(await r.submitManualNav(), false);
  r.state.manualNavDraft.unit_nav = '1.8888';
  assert.equal(await r.submitManualNav(), true);
  ls = await r.storage.getState();
  assert.equal(ls.custom_navs['fund:000001'][r.state.manualNavDraft.date], 1.8888);
});

test('TokenModal: 预览后篡改口令/密码拒绝恢复且不自动重解析，旧序号预览结果被丢弃', async (t) => {
  const { newRuntime } = makeHarness();
  const r = await newRuntime();
  t.after(() => cleanupRuntime(r));

  r.openTokenModal('export');
  const pw = 'BackupPw2027';
  r.state.tokenBox.password = pw;
  const token = await r.exportTokenNow();
  assert.ok(token && token.startsWith('NPE1.'));
  assert.equal(r.state.modal.busy, false);

  r.state.tokenBox.input = token;
  r.state.tokenBox.password = pw;
  await r.previewTokenNow();
  assert.ok(r.state.tokenBox.preview, '正确口令预览成功');
  assert.ok(r.state.tokenBox._decodedPayload);

  // 1. 仅改 password（不调用 invalidate），applyTokenNow 也必须拒绝且不自动重新解析
  r.state.tokenBox.password = pw + '-tampered';
  assert.equal(await r.applyTokenNow(), false);
  assert.equal(r.state.tokenBox._decodedInput, token, '拒绝后不自动重新解析写入新 payload');
  r.state.tokenBox.password = pw;

  // 2. 显式 invalidate 后拒绝恢复
  r.invalidateTokenPreview();
  assert.equal(r.state.tokenBox._decodedPayload, null);
  assert.equal(await r.applyTokenNow(), false);

  // 3. 竞态：先发起的慢/失败预览不得覆盖后一次有效预览
  const p1 = r.previewTokenNow();
  r.state.tokenBox.input = token;
  r.state.tokenBox.password = pw;
  const p2 = r.previewTokenNow();
  await Promise.all([p1, p2]);
  assert.ok(r.state.tokenBox.preview, '最后一次预览生效');
  assert.equal(r.state.tokenBox._decodedPw, pw);
  assert.equal(r.state.modal.busy, false);

  assert.equal(await r.applyTokenNow(), true, '未篡改状态下恢复成功: ' + r.state.tokenBox.message);
});

test('CSV 导入: 精确代码匹配、external_ref 去重跳过、统计准确、撤销仅删除本次导入批次', async (t) => {
  const { newRuntime } = makeHarness();
  const r = await newRuntime();
  t.after(() => cleanupRuntime(r));

  r.openTxModal({ provider_key: 'fund:000001', title: '华夏成长', unit_kind: 'nav' });
  r.setTxDraft({ confirmedMode: 'confirmed', amount: '500', nav: '1.0', fee: '0' });
  assert.equal(await r.submitTx(), true);
  const preTx = (await r.storage.getState()).transactions;
  assert.equal(preTx.length, 1);

  const csv = [
    'code,date,amount,nav,shares,external_ref',
    '000001,2026-12-01,1000,1.0,1000,csv-ref-1',
    '000001,2026-12-02,2000,1.0,2000,csv-ref-1',
    '000999,2026-12-03,3000,1.0,3000,csv-ref-3',
    ',2026-12-04,4000,1.0,4000,csv-ref-4',
  ].join('\n');

  const res1 = await r.importCsvText(csv, '测试渠道');
  assert.deepEqual(res1, { imported: 1, skipped: 1, errors: 2 });
  let ls = await r.storage.getState();
  assert.equal(ls.transactions.length, 2);
  const csvTx = ls.transactions.find((x) => x.external_ref === 'csv-ref-1');
  assert.ok(csvTx);
  assert.equal(csvTx.instrument_id, 'fund:000001', '精确匹配到 000001 而非模糊首条 000001C');

  const res2 = await r.importCsvText(csv, '测试渠道');
  assert.deepEqual(res2, { imported: 0, skipped: 2, errors: 2 }, '重复 external_ref 再次导入计入跳过');
  ls = await r.storage.getState();
  assert.equal(ls.transactions.length, 2);

  const undoToast = r.state.toasts.find((x) => x.actionLabel === '撤销本次导入');
  assert.ok(undoToast, '存在撤销本次导入入口');
  await r.runToastAction(undoToast.id);
  ls = await r.storage.getState();
  assert.equal(ls.transactions.length, 1, '撤销只移除本次导入批次');
  assert.ok(!ls.transactions.some((x) => x.external_ref === 'csv-ref-1'));
  assert.equal(ls.transactions[0].uid || ls.transactions[0].id, preTx[0].uid || preTx[0].id);
});

test('metricPresentation: 现金类与基金/理财口径分离、回撤样本保护、起购额格式化', () => {
  const inc = { provider_key: 'bank:inc1', unit_kind: 'income', wanshou: 0.6543, yield7d_pct: 2.31, ret_1m_pct: 2.15, unit_nav: 1, min_buy: 10000 };
  const mInc7 = pickerItemMetrics(inc, '7d');
  assert.equal(mInc7.primaryLabel, '万份收益');
  assert.equal(mInc7.primaryText, '0.6543');
  assert.equal(mInc7.secondaryLabel, '7日年化');
  assert.equal(mInc7.secondaryValue, 2.31);
  assert.equal(mInc7.caliber, 'official_7d');
  assert.equal(mInc7.minBuyText, '1万元起购');
  const mInc1m = pickerItemMetrics(inc, '1m');
  assert.equal(mInc1m.secondaryLabel, '近1月折算');
  assert.equal(mInc1m.secondaryValue, 2.15);
  assert.match(caliberSummary(inc), /现金管理类/);

  const fund = { provider_key: 'fund:000001', unit_kind: 'nav', unit_nav: 1.2345, ret_7d_pct: 0.42, ret_1m_pct: 1.5 };
  const mFund = pickerItemMetrics(fund, '1m');
  assert.equal(mFund.primaryLabel, '单位净值');
  assert.equal(mFund.primaryText, '1.2345');
  assert.equal(mFund.secondaryLabel, '近1月涨跌');
  assert.equal(mFund.caliber, 'change');
  assert.equal(intervalLabel(fund, '7d'), '近7日折算');
  assert.equal(intervalCaliber(fund, '7d'), 'annualized');

  const bankNav = { provider_key: 'icbc:x', asset_type: 'bank_wealth', unit_kind: 'nav', ret_1y_pct: 3.2 };
  assert.equal(intervalCaliber(bankNav, '1y'), 'annualized');
  assert.match(caliberSummary(bankNav), /折算年化/);

  assert.equal(safeDrawdownPct({ drawdown_60d_pct: -1.23, point_count: 1 }), null);
  assert.equal(safeDrawdownPct({ drawdown_60d_pct: -1.23 }, 1), null);
  assert.equal(safeDrawdownPct({ drawdown_60d_pct: 0 }, 20), 0);
  assert.equal(fmtDrawdown({ drawdown_60d_pct: -2.5 }, 30), '-2.50%');
  assert.equal(fmtMinBuy(0), '0元起购');
  assert.equal(fmtMinBuy(null), '');
});
