import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { computePortfolio, dparse, fromDayNum } from '../../src/core/index.js';

test('性能基准：200 持仓组 × 1500 天净值 × 确认日 4 年前，30 天窗口预热后均值 <80ms', () => {
  const anchor = '2027-01-01';
  const anchorDay = dparse(anchor);
  const startDay = anchorDay - 30;
  const instruments = [];
  const accounts = [];
  const transactions = [];
  let id = 1;

  for (let g = 0; g < 200; g++) {
    const pk = 'fund:' + String(100000 + g).slice(1);
    const pm = {};
    let nav = 1.0;
    let s = g * 131 + 7;
    const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
    for (let i = 0; i < 1500; i++) {
      const day = anchorDay - 1499 + i;
      if (day > anchorDay) continue;
      nav = Math.max(0.3, nav * (1 + (rnd() - 0.495) * 0.018));
      pm[fromDayNum(day)] = Math.round(nav * 10000) / 10000;
    }
    instruments.push({ id: pk, provider_key: pk, name: '基金' + g, asset_type: 'fund', unit_kind: 'nav', price_map: pm });

    const accId = (g % 20) + 1;
    if (accId <= 20 && accounts.length < 20) accounts.push({ id: accId, name: '账户' + accId, channel_org: '渠道' + (accId % 4) });

    // 确认日期 4 年前开始，覆盖 tlStart 早、跨度 1500 天的稀疏事件重放路径
    const firstConfirm = anchorDay - 1460;
    transactions.push({
      id: id++, account_id: accId, instrument_id: pk, side: 'BUY', status: 'confirmed',
      order_date: fromDayNum(firstConfirm - 1), confirm_date: fromDayNum(firstConfirm),
      amount: 100000, net_amount: 100000, shares: 50000, nav: 2.0, fee: 0,
    });
    for (let k = 1; k <= 3; k++) {
      const cd = firstConfirm + k * 300 + (g % 17);
      const sh = 2000 + k * 100;
      transactions.push({
        id: id++, account_id: accId, instrument_id: pk, side: k % 2 === 0 ? 'SELL' : 'BUY', status: 'confirmed',
        order_date: fromDayNum(cd - 1), confirm_date: fromDayNum(cd),
        amount: sh * 2.1, net_amount: sh * 2.1, shares: sh, nav: 2.1, fee: 0,
      });
    }
    // 每个 instrument 两账户共 200 组 -> 去掉一半 instrument 上的首笔确保恰好 200 组
  }
  // 收敛到恰好 200 个唯一 (instrument_id, account_id) 持仓组
  const seenGroup = new Set();
  const uniqTxs = [];
  for (const t of transactions) {
    const k = t.instrument_id + '|' + t.account_id;
    if (seenGroup.has(k)) {
      // 同组已有流水时只保留同组后续流水
      if (t.id % 4 !== 0) continue;
    }
    seenGroup.add(k);
    uniqTxs.push(t);
  }
  // 直接用 100 只基金 × 2 账户 = 恰好 200 组
  const inst100 = instruments.slice(0, 100);
  const txs200 = [];
  let tid = 1;
  for (let gi = 0; gi < 100; gi++) {
    for (const aid of [1, 2]) {
      const inst = inst100[gi];
      const baseDay = anchorDay - 1460 + (gi % 23);
      for (let k = 0; k < 4; k++) {
        const cd = baseDay + k * 280;
        if (cd > anchorDay) continue;
        const side = k === 3 ? 'SELL' : 'BUY';
        const sh = side === 'SELL' ? 5000 : 20000;
        txs200.push({
          id: tid++, account_id: aid, instrument_id: inst.id, side, status: 'confirmed',
          order_date: fromDayNum(cd - 1), confirm_date: fromDayNum(cd),
          amount: sh * 1.5, net_amount: sh * 1.5, shares: sh, nav: 1.5, fee: 0,
        });
      }
    }
  }

  const input = {
    anchor_date: anchor, start_date: fromDayNum(startDay), window_days: 30,
    accounts: [{ id: 1, name: 'A1', channel_org: 'c1' }, { id: 2, name: 'A2', channel_org: 'c2' }],
    instruments: inst100, transactions: txs200, balances: [],
  };

  // 预热 2 次
  for (let i = 0; i < 2; i++) computePortfolio(input);
  const times = [];
  let lastRes = null;
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    lastRes = computePortfolio(input);
    times.push(performance.now() - t0);
  }
  const mean = times.reduce((a, b) => a + b, 0) / times.length;
  console.log(`[perf] 200 groups x 1500 days window=30 mean=${mean.toFixed(2)}ms runs=${times.map((t) => t.toFixed(2)).join(',')}`);

  assert.equal(lastRes.positions.length, 200);
  assert.ok(Math.abs(lastRes.totals.reconcile_diff) < 0.05, `totals reconcile_diff=${lastRes.totals.reconcile_diff}`);
  for (const p of lastRes.positions) assert.ok(Math.abs(p.reconcile_diff) < 0.05, `pos reconcile_diff=${p.reconcile_diff}`);
  assert.ok(mean < 80, `computePortfolio mean ${mean.toFixed(2)}ms >= 80ms`);
});
