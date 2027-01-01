import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as core from '../../src/core/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const oldDomain = require(path.resolve(__dirname, '../../frontend/js/domain.js'));

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildScenario(seed) {
  const rnd = mulberry32(seed * 7919 + 13);
  const types = [
    { pk: 'fund:000001', asset_type: 'fund', unit_kind: 'nav' },
    { pk: 'fund:110011', asset_type: 'money_fund', unit_kind: 'income' },
    { pk: 'bocwm:BW001', asset_type: 'bank_wealth', unit_kind: 'balance' },
    { pk: 'tencent:sh510300', asset_type: 'etf', unit_kind: 'market' },
    { pk: 'icbc:WFDY1D1A', asset_type: 'bank_wealth', unit_kind: 'income' },
    { pk: 'fund:000002', asset_type: 'fund', unit_kind: 'nav' },
    { pk: 'manual:MD1', asset_type: 'fixed_deposit', unit_kind: 'balance' },
  ];
  const anchorDay = core.dparse('2025-12-01') + Math.floor(rnd() * 60);
  const anchor = core.fromDayNum(anchorDay);
  const start = core.fromDayNum(anchorDay - 30);
  const instruments = [];
  for (let idx = 0; idx < types.length; idx++) {
    const t = types[idx];
    if (rnd() < 0.1) continue;
    const inst = {
      id: t.pk, provider_key: t.pk, name: '资产' + idx + '_' + seed,
      asset_type: t.asset_type, unit_kind: t.unit_kind,
      currency: rnd() < 0.18 ? (rnd() < 0.5 ? 'USD' : 'HKD') : 'CNY',
      channel_org: '渠道' + (idx % 3), confirm_t: 1,
      price_map: {}, income_map: {},
    };
    if (t.unit_kind === 'nav' || t.unit_kind === 'market') {
      let nav = 1 + rnd();
      for (let d = anchorDay - 80; d <= anchorDay; d++) {
        if (rnd() < 0.2) continue;
        nav = Math.max(0.2, nav * (1 + (rnd() - 0.48) * 0.03));
        inst.price_map[core.fromDayNum(d)] = Math.round(nav * 10000) / 10000;
      }
    } else if (t.unit_kind === 'income') {
      for (let d = anchorDay - 80; d <= anchorDay; d++) {
        inst.income_map[core.fromDayNum(d)] = {
          wanshou: Math.round((0.2 + rnd() * 0.8) * 10000) / 10000,
          yield7d_pct: Math.round((1.5 + rnd()) * 1000) / 1000,
        };
      }
    }
    instruments.push(inst);
  }

  const accounts = [
    { id: 1, name: '招行账户', channel_org: '招行' },
    { id: 2, name: '工行账户', channel_org: '工行' },
    { id: 3, name: '中行账户', channel_org: '中行' },
  ];
  const txs = [], bals = [];
  let idc = 1;
  for (const inst of instruments) {
    for (const acc of accounts) {
      if (rnd() < 0.38) continue;
      const isBal = core.isBalanceBased(inst);
      let holdSh = 0;
      const nTx = 2 + Math.floor(rnd() * 5);
      for (let k = 0; k < nTx; k++) {
        const cdDay = anchorDay - 70 + Math.floor(rnd() * 68);
        const roll = rnd();
        let side = 'BUY';
        if (k > 0 && roll > 0.85) side = 'DIVIDEND';
        else if (k > 0 && roll > 0.55) side = 'SELL';
        const pending = rnd() < 0.2 && side !== 'DIVIDEND';
        const status = pending ? 'pending' : 'confirmed';
        const confirmDate = status === 'confirmed' ? core.fromDayNum(cdDay) : null;
        const common = {
          id: idc++, account_id: acc.id, instrument_id: inst.id, side, status,
          order_date: core.fromDayNum(cdDay), confirm_date: confirmDate,
          expected_confirm_date: core.fromDayNum(cdDay + 1),
          fee: rnd() < 0.3 ? 5 : 0, is_transfer: rnd() < 0.12, note: 'n' + k,
        };
        if (side === 'DIVIDEND') {
          const amt = Math.round((50 + rnd() * 500) * 100) / 100;
          txs.push(Object.assign(common, { amount: amt, net_amount: amt, shares: 0, nav: null }));
          continue;
        }
        if (isBal) {
          let amt = Math.round((1000 + rnd() * 20000) * 100) / 100;
          if (side === 'SELL') amt = Math.min(amt, 800);
          txs.push(Object.assign(common, { side: side === 'SELL' ? 'BUY' : side, amount: amt, net_amount: amt, shares: null, nav: null }));
        } else if (side === 'SELL') {
          const sh = holdSh > 20 ? Math.round(holdSh * (0.2 + rnd() * 0.6) * 100) / 100 : Math.round(100 + rnd() * 500);
          if (status === 'confirmed') holdSh = Math.max(0, holdSh - sh);
          const nav = 1.02 + rnd() * 0.1;
          const net = Math.round(sh * nav * 100) / 100;
          txs.push(Object.assign(common, { amount: net, net_amount: net, shares: sh, nav: status === 'confirmed' ? nav : null }));
        } else {
          const sh = Math.round((1000 + rnd() * 9000) * 100) / 100;
          if (status === 'confirmed') holdSh += sh;
          const nav = 1.0 + rnd() * 0.2;
          const net = Math.round(sh * nav * 100) / 100;
          txs.push(Object.assign(common, { amount: net, net_amount: net, shares: sh, nav: status === 'confirmed' ? nav : null }));
        }
      }
    }
    if (core.isBalanceBased(inst) && rnd() < 0.7) {
      bals.push({
        id: 5000 + idc++, instrument_id: inst.id, account_id: 1 + Math.floor(rnd() * 2),
        snapshot_date: core.fromDayNum(anchorDay - 5 - Math.floor(rnd() * 10)),
        balance: Math.round((20000 + rnd() * 30000) * 100) / 100,
      });
    }
  }
  return {
    input: { anchor_date: anchor, start_date: start, accounts, instruments, transactions: txs, balances: bals },
  };
}

const POS_FIELDS = [
  'shares', 'market_value', 'cost_total', 'float_pnl', 'realized_pnl', 'dividend_income',
  'total_pnl', 'net_invested', 'external_net_invested', 'period_gain', 'in_transit',
  'period_external_flow', 'avg_cost', 'current_price', 'reconcile_diff',
];
const TOTAL_FIELDS = [
  'confirmed_market_value', 'in_transit', 'total_assets', 'cost_total', 'float_pnl',
  'realized_pnl', 'dividend_income', 'total_pnl', 'net_invested', 'external_net_invested',
  'period_external_flow', 'period_gain', 'reconcile_diff', 'holding_count',
];

test('黄金样本对齐：20 组含部分卖出/分红/pending/内部划转/货基/余额快照/多账户/外币与旧 domain.js 一致', () => {
  for (let s = 1; s <= 20; s++) {
    const { input } = buildScenario(s);
    const oldRes = oldDomain.computePortfolio(input);
    const newRes = core.computePortfolio(input);
    assert.equal(newRes.positions.length, oldRes.positions.length, `case ${s} positions length`);

    const oldMap = new Map(oldRes.positions.map((p) => [p.key, p]));
    for (const pn of newRes.positions) {
      const po = oldMap.get(pn.key);
      assert.ok(po, `case ${s} missing key ${pn.key}`);
      for (const f of POS_FIELDS) {
        assert.ok(
          Math.abs(Number(po[f]) - Number(pn[f])) < 0.02,
          `case ${s} pos ${pn.key} field ${f}: old=${po[f]} new=${pn[f]}`,
        );
      }
      // 含超卖截断/内部划转的随机样本，reconcile_diff 与旧 domain 口径完全一致
      assert.ok(Math.abs(pn.reconcile_diff - po.reconcile_diff) < 0.02, `pos reconcile_diff match: ${pn.reconcile_diff} vs ${po.reconcile_diff}`);
      assert.equal(pn.series.length, po.series.length, 'series length');
      if (pn.series.length) {
        assert.ok(Math.abs(pn.series[pn.series.length - 1].cum_gain - po.series[po.series.length - 1].cum_gain) < 0.05);
      }
    }
    for (const f of TOTAL_FIELDS) {
      assert.ok(
        Math.abs(Number(oldRes.totals[f]) - Number(newRes.totals[f])) < 0.02,
        `case ${s} totals ${f}: old=${oldRes.totals[f]} new=${newRes.totals[f]}`,
      );
    }
    assert.ok(Math.abs(newRes.totals.reconcile_diff - oldRes.totals.reconcile_diff) < 0.05, `totals reconcile_diff: ${newRes.totals.reconcile_diff}`);

    const yo = oldRes.yesterday_summary, yn = newRes.yesterday_summary;
    assert.equal(yn.expected_date, yo.expected_date);
    assert.equal(yn.target_date, yo.target_date);
    assert.equal(yn.yesterday_settled_gain, yo.yesterday_settled_gain, `case ${s} settled`);
    assert.equal(yn.latest_gain_total, yo.latest_gain_total, `case ${s} latest`);
    assert.equal(yn.updated_count, yo.updated_count, `case ${s} updated_count`);
    assert.equal(yn.total_count, yo.total_count, `case ${s} total_count`);
    assert.equal(yn.stale_count, yo.stale_count, `case ${s} stale_count`);
    assert.equal(typeof yn.is_yesterday_complete, 'boolean');
  }
});

test('computeInstrumentMetrics 黄金字段对齐（无未来点时）', () => {
  const { input } = buildScenario(7);
  for (const inst of input.instruments) {
    const mo = oldDomain.computeInstrumentMetrics(inst, input.anchor_date);
    const mn = core.computeInstrumentMetrics(inst, input.anchor_date);
    for (const f of ['as_of', 'stale_days', 'unit_nav', 'wanshou', 'yield7d_pct', 'avg7_wanshou', 'avg14_wanshou', 'nav_change_pct', 'drawdown_60d_pct']) {
      if (mo[f] === undefined || mo[f] === null) continue;
      assert.equal(mn[f], mo[f], `${inst.provider_key} ${f}`);
    }
    assert.equal(typeof mn.pre_disclosed_count, 'number');
  }
});
