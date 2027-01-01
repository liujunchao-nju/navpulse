import { dparse, todayIso, nowLocalIso, normDateIso, addTradingDays } from './dates.js';
import { isBalanceBased, resolveConfirmedFields, checkNoOversell, replayBalanceTimeline } from './domain.js';

export function cloneState(s) {
  if (typeof structuredClone === 'function') return structuredClone(s);
  return JSON.parse(JSON.stringify(s));
}

export function defaultLedgerState() {
  return {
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
    alert_events: [],
    settings: { notify_channel: 'inapp', theme: 'light', color_scheme: 'cn' },
    onboarding_dismissed: false,
    next_id: 1,
    meta_overrides: {},
  };
}

export function allocId(s) {
  const id = Number(s.next_id) || 1;
  s.next_id = id + 1;
  return id;
}

export function buildExpectedConfirmDate(orderDate, confirmT = 1, afterCutoff = false) {
  return addTradingDays(orderDate, Number(confirmT || 1) + (afterCutoff ? 1 : 0));
}

export function expectedConfirmDate(orderDate, confirmT = 1, afterCutoff = false) {
  return buildExpectedConfirmDate(orderDate, confirmT, afterCutoff);
}

export function parseCsvRecords(text) {
  let s = String(text || '');
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += ch;
    } else {
      if (ch === '"') inQuotes = true;
      else if (ch === ',') { row.push(field); field = ''; }
      else if (ch === '\r') {
        if (s[i + 1] === '\n') i++;
        row.push(field); rows.push(row); row = []; field = '';
      } else if (ch === '\n') {
        row.push(field); rows.push(row); row = []; field = '';
      } else field += ch;
    }
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}

export function parseCsvNum(v, label, defaultVal) {
  if (v === null || v === undefined || String(v).trim() === '') return defaultVal;
  const cleaned = String(v).replace(/[,，\s]/g, '');
  if (cleaned === '') return defaultVal;
  const n = Number(cleaned);
  if (!isFinite(n)) throw new Error((label || '数值') + '格式无效：' + v);
  return n;
}

export function resolveSide(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return 'BUY';
  const s = String(raw).trim(), u = s.toUpperCase();
  const map = { BUY: 'BUY', SELL: 'SELL', DIVIDEND: 'DIVIDEND' };
  if (map[u]) return map[u];
  if (s === '买入' || s === '申购') return 'BUY';
  if (s === '卖出' || s === '赎回') return 'SELL';
  if (s === '分红' || s === '现金分红') return 'DIVIDEND';
  throw new Error('无法识别方向: ' + raw);
}

function ensureArrays(s) {
  const d = defaultLedgerState();
  for (const k of Object.keys(d)) {
    if (s[k] === undefined || s[k] === null) s[k] = Array.isArray(d[k]) ? [] : (typeof d[k] === 'object' ? cloneState(d[k]) : d[k]);
  }
  return s;
}

function findInstrumentIn(state, instrumentId, opts) {
  const key = String(instrumentId);
  const pools = [];
  if (opts && Array.isArray(opts.instruments)) pools.push(...opts.instruments);
  if (Array.isArray(state.instruments)) pools.push(...state.instruments);
  if (Array.isArray(state.instruments_extra)) pools.push(...state.instruments_extra);
  for (const it of pools) {
    if (!it) continue;
    if (String(it.provider_key) === key || (it.id !== undefined && it.id !== null && String(it.id) === key)) {
      const pk = it.provider_key || key;
      const cn = (state.custom_navs || {})[pk];
      const ci = (state.custom_incomes || {})[pk];
      if (cn || ci) {
        return Object.assign({}, it, {
          price_map: Object.assign({}, it.price_map || {}, cn || {}),
          income_map: Object.assign({}, it.income_map || {}, ci || {}),
        });
      }
      return it;
    }
  }
  return null;
}

function resolveAccount(s, p) {
  let acc = null;
  if (p.account_id !== undefined && p.account_id !== null && p.account_id !== '') {
    acc = s.accounts.find((a) => Number(a.id) === Number(p.account_id) || (a.uid && String(a.uid) === String(p.account_id))) || null;
  }
  const chName = String(p.channel_org || '默认平台').trim() || '默认平台';
  if (!acc && p.channel_org) acc = s.accounts.find((a) => a.channel_org === p.channel_org) || null;
  if (!acc) acc = s.accounts.find((a) => a.channel_org === chName) || null;
  if (!acc) {
    acc = { id: allocId(s), name: chName, channel_org: chName, account_type: 'mixed' };
    s.accounts.push(acc);
  }
  return acc;
}

function randomUid() {
  return globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function' ? globalThis.crypto.randomUUID() : undefined;
}

function checkBalanceNonNegative(s, candB, cdB, excludeId) {
  const groupTxsB = s.transactions.filter((t) =>
    (excludeId === undefined || Number(t.id) !== Number(excludeId)) &&
    String(t.instrument_id) === String(candB.instrument_id) && Number(t.account_id || 0) === Number(candB.account_id || 0));
  const snapsB = (s.balances || []).filter((b) =>
    String(b.instrument_id) === String(candB.instrument_id) && Number(b.account_id || 0) === Number(candB.account_id || 0));
  let endB = Math.max(dparse(todayIso()), dparse(cdB));
  for (const t of groupTxsB) if (t.confirm_date && dparse(t.confirm_date) > endB) endB = dparse(t.confirm_date);
  for (const b of snapsB) if (b.snapshot_date && dparse(b.snapshot_date) > endB) endB = dparse(b.snapshot_date);
  const rb = replayBalanceTimeline(groupTxsB.concat([candB]), snapsB, dparse(cdB), endB);
  return !rb.records.some((r) => r.date >= dparse(cdB) && r.mv < -0.01);
}

function findTxIndex(s, txId) {
  // 优先按 uid 精确匹配，避免跨端合并撞数字 id 时误操作到第一笔同 id 流水
  const byUid = s.transactions.findIndex((t) => t.uid && String(t.uid) === String(txId));
  if (byUid >= 0) return byUid;
  return s.transactions.findIndex((t) => Number(t.id) === Number(txId) || String(t.id) === String(txId));
}

function confirmTxInDraft(s, txIdx, p, opts) {
  const tx = s.transactions[txIdx];
  if (!tx) throw new Error('流水不存在');
  if (tx.status === 'cancelled') throw new Error('已取消的流水不能确认');
  const inst = findInstrumentIn(s, tx.instrument_id, opts);
  const fee = p.fee !== undefined && p.fee !== null && p.fee !== '' ? Number(p.fee) : Number(tx.fee || 0);
  const cd = normDateIso(p.confirm_date) || tx.expected_confirm_date || tx.order_date;

  if (inst && isBalanceBased(inst)) {
    const amt = p.amount !== undefined && p.amount !== null && p.amount !== '' ? Number(p.amount) : Number(tx.amount !== null && tx.amount !== undefined ? tx.amount : tx.net_amount);
    if (!isFinite(amt) || amt <= 0) throw new Error('金额必须大于 0');
    const candB = Object.assign({}, tx, { status: 'confirmed', confirm_date: cd, amount: amt, net_amount: amt });
    if (!checkBalanceNonNegative(s, candB, cd, tx.id)) throw new Error('取出金额超过当日可用余额');
    Object.assign(tx, { status: 'confirmed', confirm_date: cd, expected_confirm_date: cd, amount: amt, net_amount: amt, shares: null, nav: null, fee });
    return tx;
  }

  let navIn = p.nav !== undefined && p.nav !== null && p.nav !== '' ? p.nav : tx.nav;
  if ((navIn === undefined || navIn === null || navIn === '') && inst && inst.price_map) {
    const keys = Object.keys(inst.price_map).filter((k) => k <= cd && inst.price_map[k] !== null).sort();
    if (keys.length) navIn = inst.price_map[keys[keys.length - 1]];
  }
  const amountIn = p.amount !== undefined && p.amount !== null && p.amount !== '' ? p.amount : tx.amount;
  const sharesIn = p.shares !== undefined && p.shares !== null && p.shares !== '' ? p.shares : tx.shares;
  const rf = resolveConfirmedFields(tx.side, amountIn, sharesIn, navIn, fee);
  const updated = {
    status: 'confirmed', confirm_date: cd, expected_confirm_date: cd,
    amount: p.amount !== undefined && p.amount !== null && p.amount !== '' ? Number(p.amount) : tx.amount,
    shares: rf.shares, nav: rf.nav, fee, net_amount: rf.net_amount,
  };
  if (tx.side === 'SELL') {
    const candS = Object.assign({}, tx, updated);
    const chk = checkNoOversell(s.transactions.filter((t) => Number(t.id) !== Number(tx.id)), candS);
    if (!chk.ok) throw new Error(chk.message);
  }
  Object.assign(tx, updated);
  return tx;
}

export function applyTxToState(state, payload, opts) {
  const s = ensureArrays(cloneState(state || defaultLedgerState()));
  const p = payload || {};
  const side = p.side;
  if (['BUY', 'SELL', 'DIVIDEND'].indexOf(side) < 0) throw new Error('不支持的交易方向：' + side);
  const orderDate = normDateIso(p.order_date);
  if (!orderDate) throw new Error('申请日期格式无效');
  const fee = p.fee !== undefined && p.fee !== null && p.fee !== '' ? Number(p.fee) : 0;
  if (!isFinite(fee) || fee < 0) throw new Error('手续费必须是非负数字');

  let inst = findInstrumentIn(s, p.instrument_id, opts);
  if (!inst && (p.unit_kind || p.asset_type)) {
    inst = { id: String(p.instrument_id), provider_key: String(p.instrument_id), name: p.name || '', unit_kind: p.unit_kind || 'nav', asset_type: p.asset_type || 'fund', confirm_t: p.confirm_t };
  }
  if (!inst) throw new Error('找不到该资产，请先添加产品');
  const acc = resolveAccount(s, p);

  if (isBalanceBased(inst)) {
    const amtRaw = p.amount !== undefined && p.amount !== null && p.amount !== '' ? p.amount : p.net_amount;
    const amt = Number(amtRaw);
    if (!isFinite(amt) || amt <= 0) throw new Error('金额必须大于 0');
    const cdB = normDateIso(p.confirm_date) || orderDate;
    const candB = {
      account_id: acc.id, account_uid: acc.uid || null, instrument_id: inst.provider_key || String(p.instrument_id), side, status: 'confirmed',
      order_date: orderDate, confirm_date: cdB, expected_confirm_date: cdB,
      amount: amt, shares: null, nav: null, fee, net_amount: amt,
      note: p.note || '', external_ref: p.external_ref || '', is_transfer: !!p.is_transfer,
    };
    if (!checkBalanceNonNegative(s, candB, cdB)) throw new Error('取出金额超过当日可用余额（余额型资产取出后余额不能为负）');
    candB.id = allocId(s);
    candB.uid = p.uid || randomUid();
    if (!candB.uid) delete candB.uid;
    s.transactions.push(candB);
    return { state: s, result: { transaction: candB, mode: 'balance_snapshot', deduplicated: false }, tx: candB, mode: 'balance_snapshot' };
  }

  const hasNav = p.nav !== undefined && p.nav !== null && p.nav !== '' && Number(p.nav) > 0 && isFinite(Number(p.nav));
  const hasSh = p.shares !== undefined && p.shares !== null && p.shares !== '' && Number(p.shares) > 0;
  const hasAmt = p.amount !== undefined && p.amount !== null && p.amount !== '' && Number(p.amount) > 0;
  const isConfirmed = p.status === 'confirmed' || side === 'DIVIDEND' || (p.status !== 'pending' && hasNav && (hasSh || hasAmt));
  let status, cd = null, exp = null, sh = null, nav = null, net = 0;

  if (isConfirmed) {
    let navForConfirm = p.nav;
    if ((navForConfirm === undefined || navForConfirm === null || navForConfirm === '') && p.status === 'confirmed' && inst.price_map) {
      const cd0 = normDateIso(p.confirm_date) || orderDate;
      const keys = Object.keys(inst.price_map).filter((k) => k <= cd0 && inst.price_map[k] !== null).sort();
      if (keys.length) navForConfirm = inst.price_map[keys[keys.length - 1]];
    }
    const rf = resolveConfirmedFields(side, p.amount, p.shares, navForConfirm, fee);
    sh = rf.shares; net = rf.net_amount; nav = rf.nav; status = 'confirmed';
    cd = normDateIso(p.confirm_date) || orderDate;
    exp = cd;
  } else {
    status = 'pending';
    sh = p.shares !== undefined && p.shares !== null && p.shares !== '' ? Number(p.shares) : null;
    net = p.amount !== undefined && p.amount !== null && p.amount !== '' ? Number(p.amount) : 0;
    if (side === 'BUY') {
      if (!isFinite(net) || net <= 0) throw new Error('请填写申购金额，或勾选已确认并填写净值与份额');
    } else {
      if ((sh === null || !isFinite(sh) || sh <= 0) && (!isFinite(net) || net <= 0)) throw new Error('请填写赎回份额或有效金额');
    }
    exp = buildExpectedConfirmDate(orderDate, Number(inst.confirm_t || 1), !!p.after_cutoff);
  }
  const tx = {
    account_id: acc.id, account_uid: acc.uid || null, instrument_id: inst.provider_key || String(p.instrument_id), side, status,
    order_date: orderDate, confirm_date: cd, expected_confirm_date: exp,
    amount: p.amount !== undefined && p.amount !== null && p.amount !== '' ? Number(p.amount) : null,
    shares: sh, nav, fee, net_amount: net,
    note: p.note || '', external_ref: p.external_ref || '', is_transfer: !!p.is_transfer,
  };
  if (p.uid) tx.uid = p.uid;
  else { const u = randomUid(); if (u) tx.uid = u; }
  if (side === 'SELL' && sh !== null && sh > 0) {
    const checkTx = Object.assign({}, tx, { status: 'confirmed', confirm_date: cd || exp });
    const chk = checkNoOversell(s.transactions, checkTx);
    if (!chk.ok) throw new Error(chk.message);
  }
  tx.id = allocId(s);
  s.transactions.push(tx);
  return { state: s, result: { transaction: tx, mode: 'share_tx' }, tx, mode: 'share_tx' };
}

export function confirmTxInState(state, txId, payload, opts) {
  const s = ensureArrays(cloneState(state));
  const idx = findTxIndex(s, txId);
  if (idx < 0) throw new Error('流水不存在');
  const tx = confirmTxInDraft(s, idx, payload || {}, opts);
  return { state: s, tx, result: tx };
}

export function cancelTxInState(state, txId) {
  const s = ensureArrays(cloneState(state));
  const idx = findTxIndex(s, txId);
  let tx = null;
  if (idx >= 0) { s.transactions[idx].status = 'cancelled'; tx = s.transactions[idx]; }
  return { state: s, tx };
}

export function deleteTxInState(state, txId) {
  const s = ensureArrays(cloneState(state));
  const idx = findTxIndex(s, txId);
  let deleted = null;
  if (idx >= 0) deleted = s.transactions.splice(idx, 1)[0];
  return { state: s, deleted, result: { ok: true } };
}

export function restoreTxInState(state, txSnapshot) {
  const s = ensureArrays(cloneState(state));
  const copy = cloneState(txSnapshot || {});
  if (copy.external_ref) {
    const ex = s.transactions.find((t) => t.external_ref && t.external_ref === copy.external_ref);
    if (ex) return { state: s, tx: ex, result: { ok: true, deduplicated: true, transaction: ex } };
  }
  if (copy.uid) {
    const ex = s.transactions.find((t) => t.uid && t.uid === copy.uid);
    if (ex) return { state: s, tx: ex, result: { ok: true, deduplicated: true, transaction: ex } };
  }
  const idExists = copy.id !== undefined && s.transactions.some((t) => String(t.id) === String(copy.id));
  if (copy.id === undefined || idExists) copy.id = allocId(s);
  else s.next_id = Math.max(Number(s.next_id) || 1, Number(copy.id) + 1);
  s.transactions.push(copy);
  return { state: s, tx: copy, result: { ok: true, transaction: copy } };
}

export function autoConfirmPendingInState(state, opts) {
  const s = ensureArrays(cloneState(state));
  const allInst = []
    .concat(opts && Array.isArray(opts.instruments) ? opts.instruments : [])
    .concat(Array.isArray(s.instruments) ? s.instruments : [])
    .concat(Array.isArray(s.instruments_extra) ? s.instruments_extra : []);
  const instMap = new Map();
  for (const it of allInst) {
    if (!it) continue;
    const pk = String(it.provider_key || it.id);
    const prev = instMap.get(pk) || it;
    instMap.set(pk, Object.assign({}, prev, it, {
      price_map: Object.assign({}, prev.price_map || {}, it.price_map || {}, (s.custom_navs || {})[pk] || {}),
      income_map: Object.assign({}, prev.income_map || {}, it.income_map || {}, (s.custom_incomes || {})[pk] || {}),
    }));
  }

  const pend = s.transactions
    .map((t, idx) => ({ t, idx }))
    .filter(({ t }) => t.status === 'pending' && (t.side === 'BUY' || t.side === 'SELL'))
    .sort((a, b) => {
      const ea = a.t.expected_confirm_date || '9999-12-31', eb = b.t.expected_confirm_date || '9999-12-31';
      if (ea !== eb) return ea < eb ? -1 : 1;
      if (a.t.order_date !== b.t.order_date) return a.t.order_date < b.t.order_date ? -1 : 1;
      return String(a.t.id) < String(b.t.id) ? -1 : 1;
    });

  const todayStr = (opts && opts.today) || todayIso();
  let confirmedCount = 0;
  for (const { t, idx } of pend) {
    if (!t.expected_confirm_date || t.expected_confirm_date > todayStr) continue;
    const inst = instMap.get(String(t.instrument_id));
    if (!inst) continue;
    if (isBalanceBased(inst)) {
      const incKeys = Object.keys(inst.income_map || {}).filter((k) => k >= t.expected_confirm_date && k <= todayStr && inst.income_map[k] && inst.income_map[k].wanshou !== null).sort();
      const cd = incKeys[0];
      if (!cd) continue;
      try {
        confirmTxInDraft(s, idx, { confirm_date: cd }, { instruments: [inst] });
        confirmedCount++;
      } catch (e) { /* 超取等跳过 */ }
      continue;
    }
    const pm = inst.price_map || {};
    const navDate = Object.keys(pm).filter((k) => k >= t.expected_confirm_date && k <= todayStr && pm[k] !== null && Number(pm[k]) > 0).sort()[0];
    if (!navDate) continue;
    try {
      confirmTxInDraft(s, idx, { confirm_date: navDate, nav: Number(pm[navDate]) }, { instruments: [inst] });
      confirmedCount++;
    } catch (e) { /* 超卖等跳过不硬崩 */ }
  }
  return { state: s, confirmedCount };
}

export { nowLocalIso, normDateIso };
