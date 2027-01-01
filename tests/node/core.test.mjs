import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as core from '../../src/core/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const oldDomain = require(path.resolve(__dirname, '../../frontend/js/domain.js'));

test('domain.js 所有旧导出函数保留且额外导出合同工具', () => {
  for (const k of Object.keys(oldDomain)) {
    assert.equal(typeof core[k], typeof oldDomain[k], `missing export ${k}`);
  }
  for (const fn of [
    'compareOp', 'parseCsvRecords', 'buildExpectedConfirmDate', 'computeNavGrowthSeries',
    'applyTxToState', 'confirmTxInState', 'cancelTxInState', 'deleteTxInState',
    'restoreTxInState', 'autoConfirmPendingInState', 'canonicalProviderKey', 'resolveSearchCandidate',
  ]) {
    assert.equal(typeof core[fn], 'function', `expected function export ${fn}`);
  }
});

test('无净值点时诚实标记成本暂估（price_is_cost_fallback / has_real_price / totals）', () => {
  const inst = [{ id: 'fund:999999', provider_key: 'fund:999999', name: '无净值新基金', asset_type: 'fund', unit_kind: 'nav', price_map: {} }];
  const txs = [
    { id: 1, account_id: 1, instrument_id: 'fund:999999', side: 'BUY', status: 'confirmed', order_date: '2026-12-20', confirm_date: '2026-12-20', amount: 10000, net_amount: 10000, shares: 5000, nav: 2.0, fee: 0 },
  ];
  const res = core.computePortfolio({
    anchor_date: '2026-12-31', start_date: '2026-12-01', accounts: [{ id: 1, name: 'A', channel_org: 'A' }],
    instruments: inst, transactions: txs, balances: [],
  });
  assert.equal(res.positions.length, 1);
  const p = res.positions[0];
  assert.equal(p.price_is_cost_fallback, true);
  assert.equal(p.has_real_price, false);
  assert.ok(p.latest_gain === null || p.has_real_price === false);
  assert.equal(res.totals.cost_fallback_count, 1);
  assert.ok(res.totals.cost_fallback_value > 0);
  assert.ok(Math.abs(p.reconcile_diff) < 0.02);
});

test('未来日期点过滤：2027-01-03 预披露不进 as_of/avg7/昨日收益，计入 pre_disclosed', () => {
  const incMap = {};
  const base = core.dparse('2026-12-01');
  for (let i = 0; i < 30; i++) {
    const iso = core.fromDayNum(base + i);
    incMap[iso] = { wanshou: 0.5, yield7d_pct: 1.82 };
  }
  incMap['2026-12-31'] = { wanshou: 0.6, yield7d_pct: 1.9 };
  incMap['2027-01-01'] = { wanshou: 0.61, yield7d_pct: 1.92 };
  incMap['2027-01-03'] = { wanshou: 88.88, yield7d_pct: 99.9 };

  const inst = { id: 'fund:110000', provider_key: 'fund:110000', name: '货基', asset_type: 'money_fund', unit_kind: 'income', income_map: incMap, data_tier: 'full_series' };
  const metrics = core.computeInstrumentMetrics(inst, '2027-01-01');
  assert.equal(metrics.as_of, '2027-01-01');
  assert.ok(metrics.as_of <= '2027-01-01');
  assert.ok(metrics.avg7_wanshou < 2, 'avg7 must not be polluted by future 88.88 wanshou');
  assert.equal(metrics.pre_disclosed_count, 1);
  assert.equal(metrics.pre_disclosed.count, 1);
  assert.equal(metrics.pre_disclosed.next_date, '2027-01-03');
  assert.equal(metrics.data_tier, 'full_series');

  const txs = [{ id: 1, account_id: 1, instrument_id: inst.id, side: 'BUY', status: 'confirmed', order_date: '2026-12-20', confirm_date: '2026-12-20', amount: 100000, net_amount: 100000, fee: 0 }];
  const pres = core.computePortfolio({
    anchor_date: '2027-01-01', start_date: '2026-12-01', instruments: [inst], transactions: txs, balances: [],
  });
  assert.equal(pres.yesterday_summary.target_date, '2026-12-31');
  assert.ok(Math.abs(pres.yesterday_summary.yesterday_settled_gain - 6) < 0.02, 'income gain uses net principal 100000 * 0.6/10000 = 6');
  assert.equal(pres.yesterday_summary.is_yesterday_complete, true);

  const navInst = { id: 'fund:000002', provider_key: 'fund:000002', asset_type: 'fund', unit_kind: 'nav', price_map: { '2026-12-31': 1.5, '2027-01-01': 1.52, '2027-01-03': 2.0 } };
  const m2 = core.computeInstrumentMetrics(navInst, '2027-01-01');
  assert.equal(m2.as_of, '2027-01-01');
  assert.equal(m2.unit_nav, 1.52);
  assert.ok(m2.pre_disclosed_count >= 1);
  assert.ok(core.computeNavGrowthSeries(navInst, '2027-01-01').every((r) => r.date <= '2027-01-01'));
});

test('分红除息日 change_pct_map 优先：nav_change_pct 与回撤不误判暴跌，昨日收益按复权增长', () => {
  const inst = {
    id: 'fund:000300', provider_key: 'fund:000300', name: '分红基', asset_type: 'fund', unit_kind: 'nav',
    price_map: { '2026-12-28': 2.0, '2026-12-29': 2.02, '2026-12-30': 2.0, '2026-12-31': 1.05, '2027-01-01': 1.06 },
    change_pct_map: { '2026-12-29': 1.0, '2026-12-30': -0.990099, '2026-12-31': -0.5, '2027-01-01': 0.952381 },
  };
  inst.change_pct_map['2026-12-31'] = 5.0;
  inst.price_map['2026-12-31'] = 2.1;
  inst.change_pct_map['2027-01-01'] = 0.5;
  const m = core.computeInstrumentMetrics(inst, '2027-01-01');
  assert.ok(Math.abs(m.nav_change_pct - 0.5) < 1e-6, `nav_change_pct ${m.nav_change_pct}`);
  assert.ok(m.drawdown_60d_pct > -2, `drawdown should not treat dividend gap as crash: ${m.drawdown_60d_pct}`);

  const txs = [{ id: 1, account_id: 1, instrument_id: inst.id, side: 'BUY', status: 'confirmed', order_date: '2026-12-28', confirm_date: '2026-12-28', amount: 20000, net_amount: 20000, shares: 10000, nav: 2.0, fee: 0 }];
  const pres = core.computePortfolio({ anchor_date: '2027-01-01', start_date: '2026-12-20', instruments: [inst], transactions: txs, balances: [] });
  const ys = pres.yesterday_summary;
  assert.equal(ys.target_date, '2026-12-31');
  // 10000 份 * 前收 2.0 * 5% = 1000 元，而不是 (2.1-2.0)*10000=1000 或除息误判
  assert.ok(Math.abs(ys.yesterday_settled_gain - 1000) < 0.05, `settled=${ys.yesterday_settled_gain}`);

  const dropInst = {
    id: 'fund:000301', provider_key: 'fund:000301', asset_type: 'fund', unit_kind: 'nav',
    price_map: { '2026-12-30': 2.0, '2026-12-31': 1.5, '2027-01-01': 1.52 },
    change_pct_map: { '2026-12-31': 1.0, '2027-01-01': 1.3333 },
  };
  const mDrop = core.computeInstrumentMetrics(dropInst, '2027-01-01');
  assert.ok(Math.abs(mDrop.nav_change_pct - 1.3333) < 1e-6);
  assert.ok(mDrop.drawdown_60d_pct > -1, 'dividend ex-drop should not create 25% drawdown');
  const gs = core.computeNavGrowthSeries(dropInst, '2027-01-01');
  assert.equal(gs[gs.length - 1].change_pct, 1.3333);
});

test('非日频 disclosure_freq 排除于 is_yesterday_complete 并计入 non_daily_count', () => {
  const instDaily = { id: 'fund:1', provider_key: 'fund:1', asset_type: 'fund', unit_kind: 'nav', price_map: { '2026-12-31': 1.0, '2027-01-01': 1.01 } };
  const instWeekly = { id: 'bank:w', provider_key: 'bank:w', asset_type: 'bank_wealth', unit_kind: 'nav', disclosure_freq: 'non_daily', price_map: { '2026-12-25': 1.0 } };
  const txs = [
    { id: 1, account_id: 1, instrument_id: 'fund:1', side: 'BUY', status: 'confirmed', order_date: '2026-12-20', confirm_date: '2026-12-20', amount: 10000, net_amount: 10000, shares: 10000, nav: 1, fee: 0 },
    { id: 2, account_id: 1, instrument_id: 'bank:w', side: 'BUY', status: 'confirmed', order_date: '2026-12-20', confirm_date: '2026-12-20', amount: 10000, net_amount: 10000, shares: 10000, nav: 1, fee: 0 },
  ];
  const r = core.computePortfolio({ anchor_date: '2027-01-01', start_date: '2026-12-01', instruments: [instDaily, instWeekly], transactions: txs, balances: [] });
  assert.equal(r.yesterday_summary.non_daily_count, 1);
  assert.equal(r.yesterday_summary.total_count, 1);
  assert.equal(r.yesterday_summary.is_yesterday_complete, true);
});

test('昨日已赎回但昨天有持仓的仓位仍计入昨日收益（is_yesterday_complete）', () => {
  const inst = { id: 'fund:2', provider_key: 'fund:2', asset_type: 'fund', unit_kind: 'nav', price_map: { '2026-12-31': 1.1, '2027-01-01': 1.11 } };
  const txs = [
    { id: 1, account_id: 1, instrument_id: 'fund:2', side: 'BUY', status: 'confirmed', order_date: '2026-12-20', confirm_date: '2026-12-20', amount: 11000, net_amount: 11000, shares: 10000, nav: 1.1, fee: 0 },
    { id: 2, account_id: 1, instrument_id: 'fund:2', side: 'SELL', status: 'confirmed', order_date: '2026-12-31', confirm_date: '2026-12-31', amount: 11000, net_amount: 11000, shares: 10000, nav: 1.1, fee: 0 },
  ];
  const r = core.computePortfolio({ anchor_date: '2027-01-01', start_date: '2026-12-01', instruments: [inst], transactions: txs, balances: [] });
  assert.equal(r.yesterday_summary.total_count, 1);
  assert.ok(Math.abs(r.yesterday_summary.yesterday_settled_gain) < 0.05);
});

test('记账状态机：BUY/SELL/DIVIDEND、pending 自动确认、超卖拒绝、余额超取拒绝、取消/删除/恢复', () => {
  const instruments = [
    { id: 'fund:000001', provider_key: 'fund:000001', name: '基金A', asset_type: 'fund', unit_kind: 'nav', confirm_t: 1, price_map: { '2026-12-21': 1.25, '2026-12-22': 1.3 } },
    { id: 'bank:bal', provider_key: 'bank:bal', name: '余额理财', asset_type: 'fixed_deposit', unit_kind: 'balance' },
  ];
  let st = { accounts: [{ id: 1, name: 'A', channel_org: '招行' }], transactions: [], balances: [], instruments_extra: instruments, custom_navs: {}, custom_incomes: {} };

  const rBuyPend = core.applyTxToState(st, { instrument_id: 'fund:000001', side: 'BUY', order_date: '2026-12-18', amount: 2500, channel_org: '招行' }, { instruments });
  st = rBuyPend.state;
  assert.equal(rBuyPend.mode, 'share_tx');
  assert.equal(rBuyPend.tx.status, 'pending');
  assert.ok(rBuyPend.tx.expected_confirm_date >= '2026-12-19');

  const auto = core.autoConfirmPendingInState(st, { instruments });
  assert.equal(auto.confirmedCount, 1);
  assert.equal(auto.state.transactions[0].status, 'confirmed');
  assert.ok(Math.abs(auto.state.transactions[0].nav - 1.25) < 1e-9, `expected first nav >= exp date: ${auto.state.transactions[0].nav}`);
  assert.ok(Math.abs(auto.state.transactions[0].shares - 2000) < 0.02);
  st = auto.state;

  const rSellConf = core.applyTxToState(st, { instrument_id: 'fund:000001', account_id: 1, channel_org: '招行', side: 'SELL', order_date: '2026-12-21', shares: 500, status: 'confirmed', confirm_date: '2026-12-21', nav: 1.25 }, { instruments });
  assert.equal(rSellConf.tx.status, 'confirmed');
  assert.throws(() => core.applyTxToState(rSellConf.state, { instrument_id: 'fund:000001', account_id: 1, channel_org: '招行', side: 'SELL', order_date: '2026-12-21', shares: 5000, status: 'confirmed', confirm_date: '2026-12-21', nav: 1.25 }, { instruments }), /超过当时可用持仓|超卖|份额/);

  const rDiv = core.applyTxToState(rSellConf.state, { instrument_id: 'fund:000001', side: 'DIVIDEND', order_date: '2026-12-22', amount: 120 }, { instruments });
  assert.equal(rDiv.tx.status, 'confirmed');
  assert.equal(rDiv.tx.net_amount, 120);

  // autoConfirm 超卖 pending 不硬崩（直接构造历史遗留 pending 超卖单）
  const badPend = JSON.parse(JSON.stringify(rDiv.state));
  badPend.transactions.push({ id: 8888, uid: 'bad-pend-sell', account_id: 1, instrument_id: 'fund:000001', side: 'SELL', status: 'pending', order_date: '2026-12-18', expected_confirm_date: '2026-12-21', shares: 99999, amount: 120000 });
  const ac2 = core.autoConfirmPendingInState(badPend, { instruments });
  const stillPending = ac2.state.transactions.find((t) => t.uid === 'bad-pend-sell');
  assert.equal(stillPending.status, 'pending');

  const rBalBuy = core.applyTxToState(st, { instrument_id: 'bank:bal', side: 'BUY', order_date: '2026-12-20', amount: 10000, channel_org: '招行' }, { instruments });
  assert.equal(rBalBuy.mode, 'balance_snapshot');
  assert.throws(() => core.applyTxToState(rBalBuy.state, { instrument_id: 'bank:bal', side: 'SELL', order_date: '2026-12-21', amount: 20000, channel_org: '招行' }, { instruments }), /超过当日可用余额/);
  assert.throws(() => core.applyTxToState(rBalBuy.state, { instrument_id: 'bank:bal', side: 'SELL', order_date: '2026-12-21', amount: 20000, channel_org: '招行' }, { instruments }), (e) => e instanceof Error && e.message.length > 0);

  const pend2 = core.applyTxToState(rDiv.state, { instrument_id: 'fund:000001', side: 'BUY', order_date: '2026-12-18', amount: 1250, channel_org: '招行' }, { instruments });
  const tid = pend2.tx.id;
  assert.equal(pend2.tx.status, 'pending');
  const conf2 = core.confirmTxInState(pend2.state, tid, { nav: 1.25, confirm_date: '2026-12-21' }, { instruments });
  assert.equal(conf2.tx.status, 'confirmed');
  assert.equal(conf2.tx.shares, 1000);
  const can = core.cancelTxInState(conf2.state, tid);
  assert.equal(can.state.transactions.find((t) => t.id === tid).status, 'cancelled');
  const del = core.deleteTxInState(can.state, tid);
  assert.ok(del.deleted);
  assert.ok(!del.state.transactions.some((t) => t.id === tid));
  const rest = core.restoreTxInState(del.state, del.deleted);
  assert.ok(rest.state.transactions.some((t) => t.uid === del.deleted.uid));

  assert.equal(core.parseCsvRecords('﻿a,b\r\n"1,2",3\n"x""y",z\n')[1][0], '1,2');
  assert.equal(core.buildExpectedConfirmDate('2026-12-18', 1, false), '2026-12-21');
});

test('identity.js：fund/icbc 别名/缺 provider 不默认中银而标 needs_clarification', () => {
  assert.equal(core.canonicalProviderKey({ provider: 'fund', share_code: '000001', fund_code: '000001' }), 'fund:000001');
  assert.equal(core.canonicalProviderKey({ provider: 'eastmoney', fund_code: '1' }), 'fund:000001');
  assert.equal(core.canonicalProviderKey({ provider: 'icbc', share_code: 'WFDY1D1A01' }), 'icbc:WFDY1D1A');
  assert.equal(core.canonicalProviderKey({ provider: 'icbc', share_code: 'WFDY1D1A' }), 'icbc:WFDY1D1A');
  assert.equal(core.canonicalProviderKey({ provider_key: 'icbc:WFDY1D1A01' }), 'icbc:WFDY1D1A');
  assert.equal(core.canonicalProviderKey({ provider: 'tencent', secid: '510300' }), 'tencent:sh510300');

  const cFund = core.resolveSearchCandidate({ provider: 'fund', fund_code: '000001', name: '华夏成长', candidate_type: 'fund', in_snapshot: true });
  assert.equal(cFund.provider_key, 'fund:000001');
  assert.equal(cFund.code_label, '000001');
  assert.ok(!cFund.needs_clarification);
  for (const k of ['provider_key', 'provider', 'code_label', 'title', 'subtitle', 'unit_kind', 'asset_type', 'share_code', 'fund_code', 'manager_org', 'risk_level', 'open_status', 'nav_date', 'latest_nav', 'wanshou', 'yield7d_pct', 'data_tier', 'in_cross_section', 'in_curve_pool', 'action_label']) {
    assert.ok(k in cFund, `candidate missing field ${k}`);
  }

  const cIcbc = core.resolveSearchCandidate({ provider: 'icbc', share_code: 'WFDY1D1A01', name: '工银理财' });
  assert.equal(cIcbc.provider_key, 'icbc:WFDY1D1A');

  const cMissing = core.resolveSearchCandidate({ share_code: 'WFDY1D1A01', code_label: 'WFDY1D1A01', name: '某理财' });
  assert.equal(cMissing.needs_clarification, true);
  assert.ok(!cMissing.provider_key || !String(cMissing.provider_key).startsWith('bocwm:'));
  assert.notEqual(cMissing.provider_key, 'bocwm:WFDY1D1A01');
});
