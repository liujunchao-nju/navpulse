import { dparse, fromDayNum, monthOfDayNum, addTradingDays, todayIso, r2, r4, r6 } from './dates.js';
import { xirr, modifiedDietz, wanshouTo7dPct, simpleAnnualizedPct, maxDrawdownPct, monthZeroNeg } from './quant.js';

export { xirr, modifiedDietz, wanshouTo7dPct, simpleAnnualizedPct, compoundAnnualizedPct, accruedInterest, maxDrawdownPct, monthZeroNeg } from './quant.js';
export { dparse, fromDayNum, todayIso, nowLocalIso, addDaysIso, isWeekendDayNum, addTradingDays, normDateIso } from './dates.js';

export function isBalanceBased(inst) {
  const uk = (inst && inst.unit_kind) || '';
  if (uk === 'income' || uk === 'balance') return true;
  if (uk === 'nav' || uk === 'market') return false;
  return ['money_fund', 'fixed_deposit', 'demand_deposit', 'reverse_repo'].indexOf(inst.asset_type) >= 0;
}

export function latestOnOrBefore(points, dayNum) {
  let vd = null, vv = null;
  for (let i = 0; i < points.length; i++) {
    if (points[i][0] <= dayNum) { vd = points[i][0]; vv = points[i][1]; }
    else break;
  }
  return [vd, vv];
}

function isEmptyVal(v) { return v === null || v === undefined || v === ''; }

export function resolveConfirmedFields(side, amount, shares, nav, fee) {
  fee = Number(fee || 0);
  if (!isFinite(fee)) throw new Error('手续费必须有限');
  if (side === 'DIVIDEND') {
    if (isEmptyVal(amount)) throw new Error('分红必须填写大于 0 的分红金额');
    const da = Number(amount);
    if (!isFinite(da) || da <= 0) throw new Error('分红必须填写大于 0 的分红金额');
    return { shares: 0, net_amount: r2(da), nav: null };
  }
  if (isEmptyVal(nav)) throw new Error('确认净值必须大于 0');
  const navF = Number(nav);
  if (!isFinite(navF) || navF <= 0) throw new Error('确认净值必须大于 0');
  if (side === 'BUY') {
    let sh;
    if (isEmptyVal(shares)) {
      if (isEmptyVal(amount)) throw new Error('申购确认需要金额+净值或份额+净值');
      const am = Number(amount);
      if (!isFinite(am) || am <= 0) throw new Error('申购金额必须大于 0');
      sh = r2(Math.max(0, am - fee) / navF);
    } else {
      sh = Number(shares);
      if (!isFinite(sh) || sh <= 0) throw new Error('确认份额必须大于 0');
    }
    const netB = !isEmptyVal(amount) ? r2(Number(amount)) : r2(sh * navF + fee);
    if (!isFinite(netB)) throw new Error('申购金额无效');
    return { shares: r4(sh), net_amount: Math.max(0, netB), nav: navF };
  }
  if (side === 'SELL') {
    let shS;
    if (isEmptyVal(shares)) {
      if (isEmptyVal(amount)) throw new Error('赎回确认需要份额或有效金额与净值');
      const amS = Number(amount);
      if (!isFinite(amS) || amS <= 0) throw new Error('赎回金额必须大于 0');
      shS = r4(amS / navF);
    } else {
      shS = Number(shares);
      if (!isFinite(shS) || shS <= 0) throw new Error('赎回份额必须大于 0');
    }
    if (!isFinite(shS) || shS <= 0) throw new Error('赎回份额无效');
    const netS = Math.max(0, r2(shS * navF - fee));
    return { shares: r4(shS), net_amount: netS, nav: navF };
  }
  throw new Error('不支持的流水方向 ' + side);
}

export function checkNoOversell(existingConfirmedTxs, candidateTx) {
  if (!candidateTx) return { ok: true };
  const iid = String(candidateTx.instrument_id), aid = Number(candidateTx.account_id || 0);
  let list = (existingConfirmedTxs || []).filter((t) =>
    String(t.instrument_id) === iid && Number(t.account_id || 0) === aid && (t.status || 'confirmed') === 'confirmed');
  if ((candidateTx.status || 'confirmed') === 'confirmed') list = list.concat([candidateTx]);
  list.sort((a, b) => {
    const da = String(a.confirm_date || ''), db = String(b.confirm_date || '');
    if (da < db) return -1; if (da > db) return 1;
    const ia = String(a.id), ib = String(b.id);
    return ia < ib ? -1 : (ia > ib ? 1 : 0);
  });
  let cur = 0;
  for (const t of list) {
    const sh = Number(t.shares || 0);
    if (t.side === 'BUY') cur += sh;
    else if (t.side === 'SELL') {
      if (sh - cur > 1e-6) {
        return { ok: false, message: '卖出份额超过当时可用持仓（当时可用 ' + r4(Math.max(0, cur)) + ' 份，拟卖出 ' + sh + ' 份）' };
      }
      cur -= sh;
      if (cur < 0 && cur > -1e-6) cur = 0;
    }
  }
  return { ok: true };
}

export function replayBalanceTimeline(txs, manualSnaps, startDayNum, endDayNum, incomeMap) {
  let startDay = typeof startDayNum === 'string' ? dparse(startDayNum) : startDayNum;
  let endDay = typeof endDayNum === 'string' ? dparse(endDayNum) : endDayNum;
  const conf = (txs || []).filter((t) => (t.status || 'confirmed') === 'confirmed' && t.confirm_date && isFinite(dparse(t.confirm_date)));
  const snaps = (manualSnaps || []).filter((b) => b.snapshot_date && isFinite(dparse(b.snapshot_date)));
  const allDays = conf.map((t) => dparse(t.confirm_date)).concat(snaps.map((b) => dparse(b.snapshot_date)));
  if (isFinite(startDay)) allDays.push(startDay);
  if (allDays.length) startDay = Math.min.apply(null, allDays);
  if (!isFinite(endDay)) endDay = startDay;

  const txByDay = new Map(), snapByDay = new Map();
  for (const t of conf) {
    const d = dparse(t.confirm_date);
    if (d < startDay || d > endDay) continue;
    if (!txByDay.has(d)) txByDay.set(d, []);
    txByDay.get(d).push(t);
  }
  snaps.forEach((b, idx) => {
    const d = dparse(b.snapshot_date);
    if (d < startDay || d > endDay) return;
    if (!snapByDay.has(d)) snapByDay.set(d, []);
    snapByDay.get(d).push({ b, ord: idx });
  });

  const records = [];
  let bal = 0, prevMv = 0, netInvestedAll = 0, minBal = 0, divIncome = 0;
  for (let cur = startDay; cur <= endDay; cur++) {
    const list = txByDay.get(cur) || [];
    let dayTxBalDelta = 0, dayTxPrincipalCf = 0;
    for (const t of list) {
      let amt = t.amount !== undefined && t.amount !== null ? Number(t.amount) : (t.net_amount !== undefined && t.net_amount !== null ? Number(t.net_amount) : 0);
      if (!isFinite(amt)) amt = 0;
      if (t.side === 'BUY') { dayTxBalDelta += amt; dayTxPrincipalCf += amt; }
      else if (t.side === 'SELL') { dayTxBalDelta -= amt; dayTxPrincipalCf -= amt; }
      else if (t.side === 'DIVIDEND') { dayTxBalDelta += amt; divIncome += amt; }
    }
    const balAfterTx = bal + dayTxBalDelta;
    let dayCf = dayTxPrincipalCf, manualUsed = false;
    const ms = snapByDay.get(cur);
    if (ms && ms.length) {
      let best = ms[0];
      for (let mi = 1; mi < ms.length; mi++) {
        const curId = Number(ms[mi].b.id || 0), bestId = Number(best.b.id || 0);
        if (curId > bestId || (curId === bestId && ms[mi].ord > best.ord)) best = ms[mi];
      }
      const mbal = Number(best.b.balance);
      if (isFinite(mbal)) { bal = mbal; dayCf = dayTxPrincipalCf + (bal - balAfterTx); manualUsed = true; }
    }
    if (!manualUsed) bal = balAfterTx;
    const mv = bal, gain = mv - prevMv - dayCf;
    records.push({ date: cur, dateIso: fromDayNum(cur), bal, mv, cf: dayCf, cf_ext: dayCf, gain });
    netInvestedAll += dayCf;
    if (mv < minBal) minBal = mv;
    prevMv = mv;
  }
  return { records, endBal: bal, netInvestedAll, minBal, divIncome };
}

export function replayStep(st, t) {
  const side = t.side, sh = Number(t.shares || 0), net = Number(t.net_amount || 0);
  if (side === 'BUY') { st.shares += sh; st.cost += net; }
  else if (side === 'SELL') {
    let effSh = sh, effNet = net;
    if (sh - st.shares > 1e-6) {
      st.oversellAnomaly = true;
      effSh = Math.max(0, st.shares);
      effNet = sh > 0 ? net * (effSh / sh) : 0;
    }
    const avg = st.shares > 0 ? st.cost / st.shares : 0;
    st.realized += effNet - avg * effSh;
    st.shares -= effSh; st.cost -= avg * effSh;
    if (st.shares <= 1e-9) { st.shares = 0; st.cost = 0; }
  } else if (side === 'DIVIDEND') { st.div += net; }
  else throw new Error('不支持的流水方向 ' + side);
  return st;
}

export function txFlowForGain(t) {
  const net = Number(t.net_amount || 0);
  if (t.side === 'BUY') return net;
  if (t.side === 'SELL' || t.side === 'DIVIDEND') return -net;
  return 0;
}

export function txFlowIntoPortfolio(t) {
  if (t.is_transfer) return 0;
  return txFlowForGain(t);
}

export function sortedConfirmedTx(txs) {
  return txs.filter((t) => (t.status || 'confirmed') === 'confirmed' && t.confirm_date)
    .sort((a, b) => {
      const da = dparse(a.confirm_date), db = dparse(b.confirm_date);
      if (da !== db) return da - db;
      const ia = String(a.id), ib = String(b.id);
      return ia < ib ? -1 : (ia > ib ? 1 : 0);
    });
}

function upperBound(arr, x) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= x) lo = mid + 1; else hi = mid;
  }
  return lo - 1;
}

function sharesAtDay(tList, dayNum) {
  const st = { shares: 0, cost: 0, realized: 0, div: 0 };
  for (const t of tList) {
    if (dparse(t.confirm_date) > dayNum) break;
    replayStep(st, t);
  }
  return st.shares;
}

const INST_SERIES_CACHE = new WeakMap();
const EMPTY_SERIES_MAP = Object.freeze({});

function getInstSeriesCache(inst, anchorDay) {
  const pm = inst.price_map || EMPTY_SERIES_MAP;
  const im = inst.income_map || EMPTY_SERIES_MAP;
  let byAnchor = INST_SERIES_CACHE.get(inst);
  if (!byAnchor) { byAnchor = new Map(); INST_SERIES_CACHE.set(inst, byAnchor); }
  const hit = byAnchor.get(anchorDay);
  if (hit && hit.pmRef === pm && hit.imRef === im) return hit;
  let pmLen = 0, imLen = 0;
  for (const k in pm) if (Object.prototype.hasOwnProperty.call(pm, k)) pmLen++;
  for (const k in im) if (Object.prototype.hasOwnProperty.call(im, k)) imLen++;

  const rawDays = [];
  for (const k of Object.keys(pm)) {
    const v = pm[k];
    if (v === null || v === undefined) continue;
    const dn = dparse(k);
    if (dn > anchorDay) continue;
    rawDays.push(dn);
  }
  rawDays.sort((a, b) => a - b);
  const cpm = inst.change_pct_map || {};
  const cpMap = new Map();
  for (const k of Object.keys(cpm)) {
    if (cpm[k] === null || cpm[k] === undefined) continue;
    const dn = dparse(k);
    if (dn <= anchorDay) cpMap.set(dn, Number(cpm[k]));
  }
  const pmDays = [], pmVals = [], pmCps = [], pmAdj = [];
  for (let i = 0; i < rawDays.length; i++) {
    const dn = rawDays[i];
    const v = Number(pm[fromDayNum(dn)]);
    if (!isFinite(v)) continue;
    pmDays.push(dn);
    pmVals.push(v);
    const cp = cpMap.has(dn) ? cpMap.get(dn) : null;
    pmCps.push(cp);
    if (i === 0) pmAdj.push(pmVals[0]);
    else pmAdj.push(pmAdj[i - 1] * (cp !== null ? 1 + cp / 100 : (pmVals[i - 1] > 0 ? pmVals[i] / pmVals[i - 1] : 1)));
  }

  const vdIncome = [];
  for (const k of Object.keys(im)) {
    const v = im[k];
    if (v && v.wanshou !== null && v.wanshou !== undefined) {
      const dn = dparse(k);
      if (dn <= anchorDay) vdIncome.push(dn);
    }
  }
  vdIncome.sort((a, b) => a - b);

  const preKeys = new Set();
  for (const k of Object.keys(im)) {
    if (im[k] && im[k].wanshou !== null && im[k].wanshou !== undefined && dparse(k) > anchorDay) preKeys.add(k);
  }
  for (const k of Object.keys(pm)) {
    if (pm[k] !== null && pm[k] !== undefined && dparse(k) > anchorDay) preKeys.add(k);
  }
  const preDn = Array.from(preKeys).map(dparse).sort((a, b) => a - b);

  const entry = {
    pmDays, pmVals, pmCps, pmAdj,
    vdIncome, vdPrice: pmDays.slice(),
    preCount: preDn.length, preNext: preDn.length ? fromDayNum(preDn[0]) : null,
    pmLen, imLen, pmRef: pm, imRef: im,
  };
  byAnchor.set(anchorDay, entry);
  return entry;
}

export function computeNavGrowthSeries(inst, anchorDateStr) {
  const anchor = anchorDateStr ? dparse(anchorDateStr) : Infinity;
  const pm = (inst && inst.price_map) || {};
  const cpm = (inst && inst.change_pct_map) || {};
  const rows = [];
  for (const k of Object.keys(pm)) {
    const v = pm[k];
    if (v === null || v === undefined) continue;
    const dn = dparse(k);
    if (dn > anchor) continue;
    const iso = fromDayNum(dn);
    const cp = cpm[iso] !== null && cpm[iso] !== undefined ? Number(cpm[iso])
      : (cpm[k] !== null && cpm[k] !== undefined ? Number(cpm[k]) : null);
    rows.push({ date: iso, unit_nav: Number(v), _dn: dn, _cp: cp });
  }
  rows.sort((a, b) => a._dn - b._dn);
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    let cp = rows[i]._cp;
    if (cp === null) cp = i > 0 && rows[i - 1].unit_nav > 0 ? (rows[i].unit_nav / rows[i - 1].unit_nav - 1) * 100 : null;
    out.push({ date: rows[i].date, unit_nav: rows[i].unit_nav, change_pct: cp !== null ? r6(cp) : null });
  }
  return out;
}

export function computeInstrumentMetrics(inst, anchorDateStr) {
  const anchor = dparse(anchorDateStr);
  const out = { as_of: null, stale_days: null, price_is_cost_fallback: false, is_estimated_price: false };
  const inc = inst.income_map || {};
  const sc = getInstSeriesCache(inst, anchor);
  const dataTier = inst.data_tier || null;

  if (isBalanceBased(inst) && Object.keys(inc).length > 0) {
    const dayNums = [];
    for (const k of Object.keys(inc)) {
      const v = inc[k];
      if (v && v.wanshou !== null && v.wanshou !== undefined && dparse(k) <= anchor) dayNums.push(dparse(k));
    }
    dayNums.sort((a, b) => a - b);
    const keys = new Map();
    for (const dn of dayNums) keys.set(dn, inc[fromDayNum(dn)] || {});
    const n = dayNums.length;
    out.as_of = n ? fromDayNum(dayNums[n - 1]) : null;
    out.stale_days = n ? anchor - dayNums[n - 1] : null;
    out.wanshou = n ? keys.get(dayNums[n - 1]).wanshou : null;
    out.yield7d_pct = n ? (keys.get(dayNums[n - 1]).yield7d_pct ?? null) : null;
    const series = dayNums.map((dn) => [dn, Number(keys.get(dn).wanshou)]);
    const last7 = series.slice(-7).map((p) => p[1]);
    const prev7 = series.slice(-14, -7).map((p) => p[1]);
    out.avg7_wanshou = last7.length ? r6(last7.reduce((a, b) => a + b, 0) / last7.length) : null;
    out.avg14_wanshou = series.length ? r6(series.slice(-14).reduce((a, b) => a + b[1], 0) / Math.min(14, series.length)) : null;
    if (last7.length === 7) {
      out.calc_yield7d_compound_pct = r6(wanshouTo7dPct(last7));
      if (out.yield7d_pct !== null) out.yield7d_official_minus_calc_bp = r4((out.yield7d_pct - out.calc_yield7d_compound_pct) * 100);
    }
    if (last7.length === 7 && prev7.length === 7) {
      const pa = prev7.reduce((a, b) => a + b, 0) / 7;
      const la = last7.reduce((a, b) => a + b, 0) / 7;
      if (pa > 0) out.wanshou_avg7_chg_pct = r4((la / pa - 1) * 100);
    }
    const zneg = monthZeroNeg(series, monthOfDayNum(anchor));
    out.zero_days_month = zneg[0]; out.negative_days_month = zneg[1];
    const last7s = series.slice(-7);
    out.zero_days_7d = last7s.length ? last7s.filter((p) => Math.abs(p[1]) < 1e-12).length : 0;
    out.data_tier = dataTier || (n >= 2 ? 'full_series' : (n === 1 ? 'cross_section' : 'none'));
    out.pre_disclosed = { count: sc.preCount, next_date: sc.preNext };
    out.pre_disclosed_count = sc.preCount;
    out.has_real_price = false;
    return out;
  }

  const pts = sc.pmDays.map((dn, i) => [dn, sc.pmVals[i], sc.pmCps[i], sc.pmAdj[i]]);
  const n = pts.length;
  out.as_of = n ? fromDayNum(pts[n - 1][0]) : null;
  out.stale_days = n ? anchor - pts[n - 1][0] : null;
  out.unit_nav = n ? pts[n - 1][1] : null;
  if (n >= 1 && pts[n - 1][2] !== null) {
    out.nav_change_pct = r6(pts[n - 1][2]);
  } else if (n >= 2 && pts[n - 2][1] > 0) {
    out.nav_change_pct = r6((pts[n - 1][1] / pts[n - 2][1] - 1) * 100);
  }
  const hasCp = sc.pmCps.some((c) => c !== null);
  for (const [label, ndays] of [['7d', 7], ['30d', 30]]) {
    const cutoff = anchor - ndays;
    const baseIdx = upperBound(sc.pmDays, cutoff);
    if (baseIdx >= 0 && n && pts[n - 1][0] > pts[baseIdx][0]) {
      const actualDays = pts[n - 1][0] - pts[baseIdx][0];
      if (hasCp) {
        const ratio = pts[baseIdx][3] > 0 ? pts[n - 1][3] / pts[baseIdx][3] : 1;
        out['chg_' + label + '_pct'] = r4((ratio - 1) * 100);
        const ann = simpleAnnualizedPct(1, ratio, actualDays, 365);
        out['ann_' + label + '_simple_pct'] = ann !== null ? r4(ann) : null;
      } else {
        out['chg_' + label + '_pct'] = r4((pts[n - 1][1] / pts[baseIdx][1] - 1) * 100);
        const ann = simpleAnnualizedPct(pts[baseIdx][1], pts[n - 1][1], actualDays, 365);
        out['ann_' + label + '_simple_pct'] = ann !== null ? r4(ann) : null;
      }
    }
  }
  if (n >= 2) {
    out.drawdown_60d_pct = hasCp
      ? r4(maxDrawdownPct(pts.slice(-60).map((p) => [p[0], p[3]])))
      : r4(maxDrawdownPct(pts.slice(-60).map((p) => [p[0], p[1]])));
  } else out.drawdown_60d_pct = 0;
  out.data_tier = dataTier || (n >= 2 ? 'full_series' : (n === 1 ? 'cross_section' : 'none'));
  out.pre_disclosed = { count: sc.preCount, next_date: sc.preNext };
  out.pre_disclosed_count = sc.preCount;
  out.has_real_price = n > 0;
  return out;
}

export function computePortfolio(data) {
  const stWrap = data.state && typeof data.state === 'object' ? data.state : null;
  const anchorIso = data.anchor_date || todayIso();
  const anchor = dparse(anchorIso);
  const winDays = data.window_days !== undefined && data.window_days !== null ? Math.max(1, Number(data.window_days)) : null;
  const startIso = data.start_date || fromDayNum(anchor - (winDays || 30));
  const start = dparse(startIso);
  if (start > anchor) throw new Error('start_date 不能晚于 anchor_date');
  const baseline = winDays ? anchor - winDays : start - 1;
  const periodDays = anchor - baseline;
  const targetDay = data.target_date ? dparse(data.target_date) : anchor - 1;
  const targetIso = fromDayNum(targetDay);

  const rawInsts = data.instruments || (stWrap && stWrap.instruments) || [];
  const customNavs = data.custom_navs || (stWrap && stWrap.custom_navs) || null;
  const customIncomes = data.custom_incomes || (stWrap && stWrap.custom_incomes) || null;
  const instruments = new Map();
  for (const raw of rawInsts) {
    if (!raw) continue;
    let inst = raw;
    const pk = raw.provider_key !== undefined && raw.provider_key !== null ? String(raw.provider_key) : '';
    const cn = pk && customNavs ? customNavs[pk] : null;
    const ci = pk && customIncomes ? customIncomes[pk] : null;
    if (cn || ci) {
      inst = Object.assign({}, raw, {
        price_map: Object.assign({}, raw.price_map || {}, cn || {}),
        income_map: Object.assign({}, raw.income_map || {}, ci || {}),
      });
    }
    if (inst.id !== undefined && inst.id !== null) instruments.set(String(inst.id), inst);
    if (pk) instruments.set(pk, inst);
  }
  const txsAll = data.transactions || (stWrap && stWrap.transactions) || [];
  const balsAll = data.balances || (stWrap && stWrap.balances) || [];
  const accountsIn = data.accounts || (stWrap && stWrap.accounts) || [];

  const txsByGroup = new Map(), balsByGroup = new Map();
  for (const t of txsAll) {
    const iid = String(t.instrument_id);
    const inst = instruments.get(iid);
    if (!inst || t.status === 'cancelled') continue;
    const inScope = t.status === 'pending'
      ? (t.order_date && dparse(t.order_date) <= anchor)
      : (t.confirm_date && dparse(t.confirm_date) <= anchor);
    if (!inScope) continue;
    const gk = iid + '||' + Number(t.account_id || 0);
    if (!txsByGroup.has(gk)) txsByGroup.set(gk, { iid, aid: Number(t.account_id || 0), txs: [] });
    txsByGroup.get(gk).txs.push(t);
  }
  for (const b of balsAll) {
    const iid = String(b.instrument_id);
    const inst = instruments.get(iid);
    if (!inst || !isBalanceBased(inst) || !b.snapshot_date || dparse(b.snapshot_date) > anchor) continue;
    const gk = iid + '||' + Number(b.account_id || 0);
    if (!balsByGroup.has(gk)) balsByGroup.set(gk, { iid, aid: Number(b.account_id || 0), bals: [] });
    balsByGroup.get(gk).bals.push(b);
  }
  const groupsMap = new Map();
  for (const [gk, v] of txsByGroup) groupsMap.set(gk, { iid: v.iid, aid: v.aid, txs: v.txs, bals: [] });
  for (const [gk, v] of balsByGroup) {
    const g = groupsMap.get(gk);
    if (g) g.bals = v.bals;
    else groupsMap.set(gk, { iid: v.iid, aid: v.aid, txs: [], bals: v.bals });
  }
  const groupEntries = Array.from(groupsMap.entries()).sort((a, b) => {
    if (a[1].iid < b[1].iid) return -1; if (a[1].iid > b[1].iid) return 1; return a[1].aid - b[1].aid;
  });

  const accNameById = new Map();
  for (const a of accountsIn) accNameById.set(Number(a.id), a.name);

  const positions = [];
  const groupMeta = new Map();
  const groupWindowRows = new Map(), groupBaseMv = new Map();
  const posDailyInfo = {};
  let costFallbackCount = 0, costFallbackValue = 0, nonDailyActiveCount = 0;

  for (const [gk, entry] of groupEntries) {
    const iid = entry.iid, aid = entry.aid, inst = instruments.get(iid);
    const unitKind = inst.unit_kind || 'nav', balanceBased = isBalanceBased(inst);
    const currency = inst.currency || 'CNY';
    const rawTxs = entry.txs || [];
    const tList = sortedConfirmedTx(rawTxs.filter((t) => t.confirm_date && dparse(t.confirm_date) <= anchor));
    const bList = entry.bals || [];

    const actDates = tList.map((t) => dparse(t.confirm_date)).concat(bList.map((b) => dparse(b.snapshot_date)));
    const firstDay = actDates.length ? Math.min.apply(null, actDates) : baseline;
    const tlStart = Math.min(firstDay, baseline);

    let netInvestedAll = 0, extNetInvestedAll = 0, divIncome = 0;
    const xirrAllCfs = [];
    let mvEnd = 0, baseMv = 0, shares = 0, costTotal = 0, avgCost = 0, realizedPnl = 0, floatPnl = 0, totalPnl = 0, reconcileDiff = 0;
    let st = { shares: 0, cost: 0, realized: 0, div: 0 };
    let window = [];
    let mvAtFn = () => 0, gainAtFn = () => 0;
    let vdList = [], hasRealPrice = false, curPrice = null, priceDateStr = null, priceIsCostFallback = false;
    const sc = getInstSeriesCache(inst, anchor);

    if (balanceBased) {
      const tByDay = new Map(), snapByDay = new Map();
      for (const t of tList) {
        const d = dparse(t.confirm_date);
        if (d < tlStart || d > anchor) continue;
        if (!tByDay.has(d)) tByDay.set(d, []);
        tByDay.get(d).push(t);
      }
      bList.forEach((b, idx) => {
        const d = dparse(b.snapshot_date);
        if (d < tlStart || d > anchor) return;
        if (!snapByDay.has(d)) snapByDay.set(d, []);
        snapByDay.get(d).push({ b, ord: idx });
      });
      const evDays = Array.from(new Set([...tByDay.keys(), ...snapByDay.keys()])).sort((a, b) => a - b);
      const evBal = [], evCf = [];
      let bal = 0;
      for (const day of evDays) {
        const list = tByDay.get(day) || [];
        let delta = 0, pCf = 0;
        for (const t of list) {
          let amt = t.amount !== undefined && t.amount !== null ? Number(t.amount) : (t.net_amount !== undefined && t.net_amount !== null ? Number(t.net_amount) : 0);
          if (!isFinite(amt)) amt = 0;
          if (t.side === 'BUY') { delta += amt; pCf += amt; }
          else if (t.side === 'SELL') { delta -= amt; pCf -= amt; }
          else if (t.side === 'DIVIDEND') { delta += amt; divIncome += amt; }
        }
        const balAfterTx = bal + delta;
        let dayCf = pCf, newBal = balAfterTx;
        const ms = snapByDay.get(day);
        if (ms && ms.length) {
          let best = ms[0];
          for (let mi = 1; mi < ms.length; mi++) {
            const curId = Number(ms[mi].b.id || 0), bestId = Number(best.b.id || 0);
            if (curId > bestId || (curId === bestId && ms[mi].ord > best.ord)) best = ms[mi];
          }
          const mbal = Number(best.b.balance);
          if (isFinite(mbal)) { newBal = mbal; dayCf = pCf + (newBal - balAfterTx); }
        }
        bal = newBal;
        evBal.push(bal); evCf.push(dayCf);
        netInvestedAll += dayCf;
        extNetInvestedAll += dayCf;
        if (dayCf !== 0) xirrAllCfs.push([fromDayNum(day), -dayCf]);
      }
      const mvAt = (d) => { const k = upperBound(evDays, d); return k >= 0 ? evBal[k] : 0; };
      const cfAt = (d) => { const k = upperBound(evDays, d); return (k >= 0 && evDays[k] === d) ? evCf[k] : 0; };
      mvAtFn = mvAt;
      gainAtFn = (d) => mvAt(d) - mvAt(d - 1) - cfAt(d);
      baseMv = mvAt(baseline);
      mvEnd = mvAt(anchor);
      for (let wd = baseline + 1; wd <= anchor; wd++) {
        const mv = mvAt(wd), cf = cfAt(wd);
        window.push({ date: wd, mv, cf, cf_ext: cf, gain: mv - mvAt(wd - 1) - cf });
      }
      shares = mvEnd !== 0 ? 1 : 0; costTotal = netInvestedAll; avgCost = 0; realizedPnl = 0;
      floatPnl = mvEnd - costTotal; totalPnl = floatPnl; reconcileDiff = 0;
      const lbs = bList.map((b) => dparse(b.snapshot_date));
      priceDateStr = lbs.length ? fromDayNum(Math.max.apply(null, lbs)) : fromDayNum(anchor);
      hasRealPrice = true;
    } else {
      let gDays = sc.pmDays, gNavs = sc.pmVals;
      let needMerge = false;
      const extraNav = new Map();
      for (const t of tList) {
        if (!t.nav) continue;
        const cd = dparse(t.confirm_date);
        if (cd > anchor) continue;
        const idx = upperBound(sc.pmDays, cd);
        if (idx < 0 || sc.pmDays[idx] !== cd) { extraNav.set(cd, Number(t.nav)); needMerge = true; }
      }
      if (needMerge) {
        const merged = new Map(sc.pmDays.map((d, i) => [d, sc.pmVals[i]]));
        for (const [d, v] of extraNav) merged.set(d, v);
        gDays = Array.from(merged.keys()).sort((a, b) => a - b);
        gNavs = gDays.map((d) => merged.get(d));
      }

      const L = tList.length;
      const txDays = new Array(L), pref = new Array(L + 1);
      const flowByDay = new Map();
      pref[0] = { shares: 0, cost: 0 };
      const running = { shares: 0, cost: 0, realized: 0, div: 0 };
      for (let i = 0; i < L; i++) {
        const t = tList[i];
        const cd = dparse(t.confirm_date);
        txDays[i] = cd;
        replayStep(running, t);
        pref[i + 1] = { shares: running.shares, cost: running.cost };
        const cfG = txFlowForGain(t), cfE = txFlowIntoPortfolio(t);
        const prev = flowByDay.get(cd);
        flowByDay.set(cd, prev ? [prev[0] + cfG, prev[1] + cfE] : [cfG, cfE]);
        netInvestedAll += cfG;
        extNetInvestedAll += cfE;
        if (!t.is_transfer && Math.abs(-cfE) > 1e-12) xirrAllCfs.push([t.confirm_date, -cfE]);
      }
      st = running;
      const mvCache = new Map();
      const mvAt = (d) => {
        if (d < tlStart) return 0;
        let v = mvCache.get(d);
        if (v !== undefined) return v;
        const ti = upperBound(txDays, d);
        const sh = ti >= 0 ? pref[ti + 1].shares : 0;
        const cost = ti >= 0 ? pref[ti + 1].cost : 0;
        const pi = upperBound(gDays, d);
        const pval = pi >= 0 ? gNavs[pi] : (sh > 0 ? cost / sh : 0);
        v = sh * pval;
        mvCache.set(d, v);
        return v;
      };
      mvAtFn = mvAt;
      gainAtFn = (d) => (d < tlStart ? 0 : mvAt(d) - mvAt(d - 1) - (flowByDay.get(d) ? flowByDay.get(d)[0] : 0));
      baseMv = mvAt(baseline);
      mvEnd = mvAt(anchor);
      for (let wd = baseline + 1; wd <= anchor; wd++) {
        const fl = flowByDay.get(wd);
        const cf = fl ? fl[0] : 0, cfExt = fl ? fl[1] : 0;
        window.push({ date: wd, mv: mvAt(wd), cf, cf_ext: cfExt, gain: mvAt(wd) - mvAt(wd - 1) - cf });
      }
      divIncome = st.div;
      shares = st.shares; costTotal = st.cost; avgCost = shares > 0 ? costTotal / shares : 0;
      realizedPnl = st.realized;
      floatPnl = mvEnd - costTotal; totalPnl = floatPnl + realizedPnl + divIncome;
      reconcileDiff = (mvEnd - netInvestedAll) - totalPnl;
      if (Math.abs(reconcileDiff) < 1e-6) reconcileDiff = 0;

      // has_real_price 仅依据产品自身真实净值序列（不把流水买入成本价当成行情点）
      const lpIdx = upperBound(sc.pmDays, anchor);
      hasRealPrice = lpIdx >= 0;
      priceIsCostFallback = !hasRealPrice;
      curPrice = lpIdx >= 0 ? sc.pmVals[lpIdx] : (shares > 0 ? costTotal / shares : 0);
      priceDateStr = lpIdx >= 0 ? fromDayNum(sc.pmDays[lpIdx]) : null;
    }

    groupWindowRows.set(gk, window);
    groupBaseMv.set(gk, baseMv);
    groupMeta.set(gk, { currency });

    const periodGain = window.reduce((a, r) => a + r.gain, 0);
    const periodExternalFlow = window.reduce((a, r) => a + r.cf_ext, 0);

    const xirrCfs = xirrAllCfs.filter((c) => Math.abs(c[1]) > 1e-12);
    if (mvEnd > 0) xirrCfs.push([anchorIso, mvEnd]);
    const xv = xirr(xirrCfs);

    const pxCfs = [];
    if (baseMv > 0) pxCfs.push([fromDayNum(baseline), -baseMv]);
    for (const r of window) if (r.cf_ext !== 0) pxCfs.push([fromDayNum(r.date), -r.cf_ext]);
    if (mvEnd > 0) pxCfs.push([anchorIso, mvEnd]);
    const px = xirr(pxCfs);

    const flowsForDietz = window.filter((r) => Math.abs(r.cf) > 1e-12)
      .map((r) => [Math.max(0, Math.min(periodDays, r.date - baseline)), r.cf]);
    const dv = modifiedDietz(baseMv, mvEnd, flowsForDietz, periodDays, false);
    const pnlPct = costTotal > 1e-9 ? floatPnl / costTotal * 100 : null;

    const cumSeries = [];
    let cumRaw = 0, prevCumR = 0;
    for (const r of window) {
      cumRaw += r.gain;
      const cumR = r2(cumRaw);
      const gR = r2(cumR - prevCumR);
      prevCumR = cumR;
      cumSeries.push({ date: fromDayNum(r.date), mv: r2(r.mv), gain: gR, cum_gain: cumR });
    }

    const inTransit = rawTxs.filter((t) => t.status === 'pending' && t.side === 'BUY' && t.order_date && dparse(t.order_date) <= anchor)
      .reduce((a, t) => a + Number(t.amount || t.net_amount || 0), 0);
    const accName = accNameById.get(aid) || '未指定账户';

    vdList = (unitKind === 'income' && inst.income_map) ? sc.vdIncome.slice() : sc.vdPrice.slice();
    const valDay = vdList.length ? vdList[vdList.length - 1] : null;
    const prevValDay = vdList.length >= 2 ? vdList[vdList.length - 2] : null;
    const vdIso = valDay !== null ? fromDayNum(valDay) : priceDateStr;

    function netPrinBefore(dayNumX) {
      let s = 0;
      for (const t of tList) {
        const cdT = dparse(t.confirm_date);
        if (cdT < dayNumX) {
          const amT = t.amount !== null && t.amount !== undefined ? Number(t.amount) : Number(t.net_amount || 0);
          if (t.side === 'BUY') s += amT;
          else if (t.side === 'SELL') s -= amT;
        }
      }
      return s > 0 ? s : 0;
    }

    let gainOnVd = 0;
    if (unitKind === 'income' && valDay !== null) {
      const entryI = (inst.income_map || {})[fromDayNum(valDay)] || {};
      const wvI = entryI.wanshou;
      const basePrin = netPrinBefore(valDay);
      if (wvI !== null && wvI !== undefined && basePrin > 0) gainOnVd = Math.round(basePrin * Number(wvI) / 10000 * 1e6) / 1e6;
    } else if (valDay !== null && valDay >= tlStart) {
      gainOnVd = gainAtFn(valDay);
    }

    let hasTarget = false, targetGain = 0, spanDays = 1;
    if (unitKind === 'income') {
      const tEntry = (inst.income_map || {})[targetIso] || {};
      if (tEntry.wanshou !== null && tEntry.wanshou !== undefined && targetDay <= anchor) {
        targetGain = Math.round(netPrinBefore(targetDay) * Number(tEntry.wanshou) / 10000 * 1e6) / 1e6;
        hasTarget = true;
      }
    } else if (inst.price_map && inst.price_map[targetIso] !== null && inst.price_map[targetIso] !== undefined && targetDay <= anchor) {
      const prevPi = upperBound(vdList, targetDay - 1);
      if (prevPi >= 0) spanDays = Math.max(1, targetDay - vdList[prevPi]);
      const cpm = inst.change_pct_map || {};
      const cpT = cpm[targetIso] !== null && cpm[targetIso] !== undefined ? Number(cpm[targetIso]) : null;
      if (cpT !== null) {
        const prevNav = prevPi >= 0 ? Number((inst.price_map || {})[fromDayNum(vdList[prevPi])]) : null;
        if (prevNav !== null && isFinite(prevNav)) {
          targetGain = sharesAtDay(tList, targetDay - 1) * prevNav * (cpT / 100);
        } else targetGain = targetDay >= tlStart ? gainAtFn(targetDay) : 0;
      } else {
        targetGain = targetDay >= tlStart ? gainAtFn(targetDay) : 0;
      }
      hasTarget = true;
    }

    const isNonDaily = inst.disclosure_freq === 'non_daily' || !!(inst.meta && inst.meta.disclosure_freq === 'non_daily');
    const mvTarget = mvAtFn(targetDay), mvPrevTarget = mvAtFn(targetDay - 1);
    if (isNonDaily && currency === 'CNY' && (mvEnd > 0.01 || mvTarget > 0.01)) nonDailyActiveCount++;

    posDailyInfo[iid + ':' + aid] = {
      val_date: vdIso, prev_val_date: prevValDay !== null ? fromDayNum(prevValDay) : null,
      gain: gainOnVd, has_target: hasTarget, target_gain: targetGain, span_days: spanDays,
      mv_target: mvTarget, mv_prev_target: mvPrevTarget,
      non_daily: isNonDaily, unit_income: unitKind === 'income',
    };

    positions.push({
      key: iid + ':' + aid, instrument_id: iid, account_id: aid, account_name: aid ? accName : '未指定账户',
      name: inst.name || '', asset_type: inst.asset_type || '', unit_kind: unitKind, currency: currency,
      manager_org: inst.manager_org || '', channel_org: inst.channel_org || '',
      share_code: inst.share_code || '', fund_code: inst.fund_code || '', reg_code: inst.reg_code || '',
      risk_level: inst.risk_level || '', term_text: inst.term_text || '',
      disclosure_freq: inst.disclosure_freq || '',
      shares: Math.round(shares * 1e6) / 1e6, avg_cost: r6(avgCost), cost_total: r2(costTotal),
      current_price: curPrice !== null ? r6(curPrice) : null, price_date: priceDateStr,
      has_real_price: hasRealPrice, price_is_cost_fallback: priceIsCostFallback, is_estimated_price: priceIsCostFallback,
      market_value: r2(mvEnd), in_transit: r2(inTransit), float_pnl: r2(floatPnl),
      float_pnl_pct: pnlPct !== null ? r4(pnlPct) : null, realized_pnl: r2(realizedPnl), dividend_income: r2(divIncome),
      total_pnl: r2(totalPnl), net_invested: r2(netInvestedAll), external_net_invested: r2(extNetInvestedAll),
      period_gain: r2(periodGain), period_external_flow: r2(periodExternalFlow), period_dietz_pct: dv !== null ? r4(dv * 100) : null,
      dietz_pct: dv !== null ? r4(dv * 100) : null, xirr_pct: xv !== null ? r4(xv * 100) : null,
      period_xirr_pct: px !== null ? r4(px * 100) : null,
      has_oversell_anomaly: !!st.oversellAnomaly,
      latest_gain: (hasRealPrice || balanceBased) ? r2(gainOnVd) : null, latest_gain_date: vdIso,
      reconcile_diff: r6(reconcileDiff), series: cumSeries,
    });

    if (priceIsCostFallback && currency === 'CNY' && positions[positions.length - 1].market_value > 0) {
      costFallbackCount++;
      costFallbackValue += positions[positions.length - 1].market_value;
    }
  }

  const cnyKeys = Array.from(groupWindowRows.keys()).filter((gk) => groupMeta.get(gk).currency === 'CNY');
  const exact = [];
  let prevCnyMv = 0;
  for (let dt = baseline; dt <= anchor; dt++) {
    let mSum = 0, cfSum = 0, cfExtSum = 0;
    for (const gk of cnyKeys) {
      if (dt === baseline) { mSum += groupBaseMv.get(gk) || 0; continue; }
      const r = groupWindowRows.get(gk)[dt - baseline - 1];
      if (r) { mSum += r.mv; cfSum += r.cf; cfExtSum += r.cf_ext; }
    }
    const g = dt === baseline ? 0 : mSum - prevCnyMv - cfSum;
    exact.push({ date: fromDayNum(dt), mv: mSum, cf: cfSum, cf_ext: cfExtSum, gain: g });
    prevCnyMv = mSum;
  }
  const comboSeries = [];
  let cumRawP = 0, prevCumRP = 0;
  for (const r of exact) {
    if (dparse(r.date) > baseline) {
      cumRawP += r.gain;
      const cumRP = r2(cumRawP);
      const gRP = r2(cumRP - prevCumRP);
      prevCumRP = cumRP;
      comboSeries.push({ date: r.date, mv: r2(r.mv), gain: gRP, cum_gain: cumRP });
    }
  }

  const cnyPositions = positions.filter((p) => p.currency === 'CNY');
  const sumP = (field) => cnyPositions.reduce((a, p) => a + Number(p[field] || 0), 0);
  const totalMv = sumP('market_value'), totalInTransit = sumP('in_transit');
  const baseMvTotal = exact.length ? exact[0].mv : 0;
  const endMvCny = exact.length ? exact[exact.length - 1].mv : 0;
  const periodGainTotal = exact.reduce((a, r) => a + (dparse(r.date) > baseline ? r.gain : 0), 0);
  const netInvestedTotal = sumP('net_invested');
  const periodExtFlowTotal = sumP('period_external_flow');
  const extNetInvestedTotal = sumP('external_net_invested');

  const pxCfs = [];
  if (baseMvTotal > 0) pxCfs.push([fromDayNum(baseline), -baseMvTotal]);
  for (const r of exact) if (dparse(r.date) > baseline && r.cf_ext !== 0) pxCfs.push([r.date, -r.cf_ext]);
  if (endMvCny > 0) pxCfs.push([anchorIso, endMvCny]);
  const cx = xirr(pxCfs);
  const cdFlows = exact.filter((r) => dparse(r.date) > baseline && Math.abs(r.cf) > 1e-12)
    .map((r) => [Math.max(0, Math.min(periodDays, dparse(r.date) - baseline)), r.cf]);
  const cdietz = modifiedDietz(baseMvTotal, endMvCny, cdFlows, periodDays, false);

  const byAt = {}, byCh = {};
  for (const p of positions) {
    if (!(p.market_value > 0 || p.shares > 1e-6 || p.in_transit > 0 || Math.abs(p.period_gain) > 0.005)) continue;
    for (const [b, k] of [[byAt, p.asset_type], [byCh, p.channel_org || '未标渠道']]) {
      b[k] = b[k] || { key: k, market_value: 0, cost_total: 0, period_gain: 0, total_pnl: 0, count: 0 };
      b[k].market_value += p.market_value; b[k].cost_total += p.cost_total;
      b[k].period_gain += p.period_gain; b[k].total_pnl += p.total_pnl; b[k].count += 1;
    }
  }
  for (const b of [byAt, byCh]) {
    for (const k of Object.keys(b)) {
      for (const f of ['market_value', 'cost_total', 'period_gain', 'total_pnl']) b[k][f] = r2(b[k][f]);
    }
  }
  const otherMap = {};
  for (const p of positions) {
    if (p.currency === 'CNY') continue;
    otherMap[p.currency] = otherMap[p.currency] || { currency: p.currency, market_value: 0, total_pnl: 0 };
    otherMap[p.currency].market_value += p.market_value;
    otherMap[p.currency].total_pnl += p.total_pnl;
  }
  const otherCurrencies = Object.keys(otherMap).sort().map((k) => ({
    currency: k, market_value: r2(otherMap[k].market_value), total_pnl: r2(otherMap[k].total_pnl),
  }));

  return {
    anchor_date: anchorIso, start_date: startIso,
    totals: {
      confirmed_market_value: r2(totalMv), in_transit: r2(totalInTransit), total_assets: r2(totalMv + totalInTransit),
      cost_total: r2(sumP('cost_total')), float_pnl: r2(sumP('float_pnl')), realized_pnl: r2(sumP('realized_pnl')),
      dividend_income: r2(sumP('dividend_income')), total_pnl: r2(sumP('total_pnl')), net_invested: r2(netInvestedTotal),
      external_net_invested: r2(extNetInvestedTotal), period_external_flow: r2(periodExtFlowTotal),
      period_gain: r2(periodGainTotal),
      period_dietz_pct: cdietz !== null ? r4(cdietz * 100) : null,
      period_xirr_pct: cx !== null ? r4(cx * 100) : null,
      reconcile_diff: r6((totalMv - netInvestedTotal) - sumP('total_pnl')),
      holding_count: cnyPositions.filter((p) => p.market_value > 0 || p.in_transit > 0).length,
      other_currencies: otherCurrencies,
      cost_fallback_count: costFallbackCount,
      cost_fallback_value: r2(costFallbackValue),
    },
    positions, series: comboSeries,
    by_asset_type: Object.keys(byAt).map((k) => byAt[k]).sort((a, b) => b.market_value - a.market_value),
    by_channel: Object.keys(byCh).map((k) => byCh[k]).sort((a, b) => b.market_value - a.market_value),
    yesterday_summary: Object.assign(
      computeYesterdaySummary(positions, posDailyInfo, anchor, targetDay, nonDailyActiveCount),
      { estimate_note: '万份收益型按估值日前净本金×官方万份收益估算，净值型按最新净值差计算；实际结息与费率以管理人确认为准' },
    ),
  };
}

function computeYesterdaySummary(positions, posDailyInfo, anchor, targetDay, nonDailyCount) {
  const expectedIso = fromDayNum(anchor - 1);
  const targetIso = fromDayNum(targetDay);
  const items = [];
  positions.forEach((p) => {
    if ((p.currency || 'CNY') !== 'CNY') return;
    const info = posDailyInfo[p.key] || {};
    if (info.non_daily) return;
    const heldAroundTarget = Number(info.mv_target || 0) > 0.01 || Number(info.mv_prev_target || 0) > 0.01;
    if (!(Number(p.market_value || 0) > 0.01) && !heldAroundTarget) return;
    const vd = info.val_date;
    if (!vd) return;
    const up = !!info.has_target;
    const tg = up ? r2(info.target_gain || 0) : null;
    const item = {
      key: p.key, instrument_id: p.instrument_id, name: p.name, unit_kind: p.unit_kind, account_name: p.account_name,
      target_date: targetIso, val_date: vd, prev_val_date: info.prev_val_date || null,
      latest_gain: r2(info.gain || 0), target_gain: tg, span_days: Number(info.span_days || 1),
      is_updated_to_yesterday: up, has_target_data: up,
      market_value: r2(p.market_value || 0),
    };
    if (info.unit_income) item.yield_estimate_note = '按估值日前净本金×官方万份收益估算（is_estimated_income）';
    items.push(item);
  });
  items.sort((a, b) => {
    const ga = a.is_updated_to_yesterday ? 0 : 1, gb = b.is_updated_to_yesterday ? 0 : 1;
    if (ga !== gb) return ga - gb;
    if (a.val_date !== b.val_date) return a.val_date < b.val_date ? -1 : 1;
    return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0);
  });
  let settled = 0, totalLatest = 0, upCnt = 0;
  items.forEach((x) => {
    totalLatest += x.latest_gain;
    if (x.target_gain !== null) { settled += x.target_gain; upCnt += 1; }
  });
  const totalCount = items.length;
  return {
    expected_date: expectedIso,
    target_date: targetIso,
    yesterday_settled_gain: r2(settled),
    latest_gain_total: r2(totalLatest),
    updated_count: upCnt,
    stale_count: totalCount - upCnt,
    total_count: totalCount,
    waiting_disclosed_count: totalCount - upCnt,
    non_daily_count: nonDailyCount,
    is_yesterday_complete: totalCount > 0 && upCnt === totalCount,
    items,
  };
}

export function compareOp(value, op, threshold) {
  if (value === null || value === undefined || value === '' || !isFinite(Number(value))) return false;
  const th = (threshold === null || threshold === undefined || threshold === '') ? 0 : Number(threshold);
  if (!isFinite(th)) return false;
  const v = Number(value);
  if (op === 'gt') return v > th;
  if (op === 'gte') return v >= th;
  if (op === 'lt') return v < th;
  if (op === 'lte') return v <= th;
  if (op === 'eq') return Math.abs(v - th) < 1e-9;
  return false;
}

export function evaluateRules(data, pres, nowIso) {
  const nowLocal = () => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  };
  const nowStr = String(nowIso || data.now || nowLocal()).replace('T', ' ').slice(0, 19);
  const nowMs = Date.parse(nowStr.replace(' ', 'T') + 'Z');
  const mCache = {};
  (data.instruments || []).forEach((i) => {
    const m = computeInstrumentMetrics(i, pres.anchor_date);
    if (i.id !== undefined && i.id !== null) mCache[String(i.id)] = m;
    if (i.provider_key) mCache[String(i.provider_key)] = m;
  });
  const posByInst = {}, qByInst = {};
  (pres.positions || []).forEach((p) => {
    (posByInst[String(p.instrument_id)] = posByInst[String(p.instrument_id)] || []).push(p);
    if (p.db_id !== undefined && p.db_id !== null) (posByInst[String(p.db_id)] = posByInst[String(p.db_id)] || []).push(p);
  });
  (data.quotas || []).forEach((q) => { (qByInst[String(q.instrument_id)] = qByInst[String(q.instrument_id)] || []).push(q); });

  const out = [];
  (data.rules || []).forEach((r) => {
    if (r.enabled === false) return;
    const metric = r.metric, op = r.operator || 'gte', th = r.threshold;
    const targets = (data.instruments || []).filter((i) =>
      r.instrument_id === null || r.instrument_id === undefined || r.instrument_id === '' ||
      String(i.id) === String(r.instrument_id) ||
      (i.provider_key && String(i.provider_key) === String(r.instrument_id)) ||
      (i.db_id !== null && i.db_id !== undefined && String(i.db_id) === String(r.instrument_id)));
    if (metric === 'quota_status_ok' || metric === 'quota_amount_gte') {
      targets.forEach((inst) => {
        const qsRaw = [];
        [inst.id, inst.provider_key, inst.db_id].forEach((k) => {
          if (k === null || k === undefined || k === '') return;
          (qByInst[String(k)] || []).forEach((q) => { if (qsRaw.indexOf(q) < 0) qsRaw.push(q); });
        });
        const qs = qsRaw.filter((q) => !r.channel || q.channel === r.channel);
        const latestByCh = {};
        qs.slice().sort((a, b) => {
          const sa = String(a.captured_at), sb = String(b.captured_at);
          return sa < sb ? -1 : (sa > sb ? 1 : 0);
        }).forEach((q) => { latestByCh[q.channel] = q; });
        Object.keys(latestByCh).forEach((ch) => {
          const q = latestByCh[ch];
          const capMs = Date.parse(String(q.captured_at).replace(' ', 'T').slice(0, 19) + 'Z');
          if (!isFinite(capMs)) return;
          const ageMin = (nowMs - capMs) / 60000;
          if (ageMin > Number(q.ttl_minutes || 60)) return;
          let hit, val;
          if (metric === 'quota_status_ok') {
            const ok = q.status === 'ample' || q.status === 'available';
            val = ok ? 1 : 0; hit = ok;
          } else {
            if (q.quota_amount === null || q.quota_amount === undefined || q.quota_amount === '') return;
            val = Number(q.quota_amount);
            if (!isFinite(val)) return;
            hit = compareOp(val, op, th);
          }
          if (hit) out.push({
            rule_id: r.id, dedup_suffix: 'inst:' + inst.id + ':ch:' + ch, category: 'quota', severity: 'warning',
            title: '额度条件触发：' + String(inst.name || '').slice(0, 24),
            message: inst.name + ' 在渠道「' + ch + '」的额度快照显示 ' + q.status + '，快照金额=' + (q.quota_amount !== null && q.quota_amount !== undefined ? q.quota_amount : '未披露具体金额') + '，采集于 ' + String(q.captured_at).slice(0, 19).replace('T', ' ') + '（在有效期内）。',
            metric_value: val,
          });
        });
      });
      return;
    }
    if (metric === 'maturity_days') {
      targets.forEach((inst) => {
        const md = (inst.meta || {}).maturity_date;
        if (!md) return;
        const daysLeft = dparse(md) - dparse(pres.anchor_date);
        if (compareOp(daysLeft, op, th)) {
          out.push({
            rule_id: r.id, dedup_suffix: 'inst:' + inst.id + ':maturity', category: 'maturity', severity: 'info',
            title: '到期倒计时：' + String(inst.name || '').slice(0, 24),
            message: inst.name + ' 距记录到期日 ' + md + ' 还有 ' + daysLeft + ' 个自然日（以产品合同与实际开放期为准）。',
            metric_value: daysLeft,
          });
        }
      });
      return;
    }
    targets.forEach((inst) => {
      const m = mCache[String(inst.id)] || mCache[String(inst.provider_key)];
      if (!m) return;
      let val = null;
      if (['wanshou', 'yield7d_pct', 'wanshou_avg7_chg_pct', 'zero_days_7d', 'zero_days_month'].indexOf(metric) >= 0) val = m[metric];
      else if (metric === 'nav_stale_days') val = m.stale_days;
      else if (metric === 'nav_change_pct' || metric === 'drawdown_60d_pct') val = m[metric];
      else if (metric === 'holding_pnl_pct') {
        const ps = posByInst[String(inst.id)] || posByInst[String(inst.provider_key)] || [];
        const cp = ps.find((p) => p.float_pnl_pct !== null);
        val = cp ? cp.float_pnl_pct : null;
      }
      if (val !== undefined && val !== null && compareOp(val, op, th)) {
        out.push({
          rule_id: r.id, dedup_suffix: 'inst:' + inst.id + ':' + metric, category: metric === 'nav_stale_days' ? 'data_health' : 'price',
          severity: metric === 'nav_stale_days' ? 'info' : 'warning', title: '指标规则触发：' + String(inst.name || '').slice(0, 20),
          message: inst.name + ' 的 ' + metric + ' 当前值=' + Math.round(val * 10000) / 10000 + '，满足 ' + op + ' ' + th + '。数据归属日=' + (m.as_of || '无') + '（仅供客观观察，非买卖建议）。',
          metric_value: val,
        });
      }
    });
  });
  return out;
}

export function parsePasteText(text, defaultChannel) {
  text = String(text || '');
  const urls = (text.match(/https?:\/\/[^\s，。；、“”"')）<>]+/g) || []).slice(0, 5);
  const regCodes = [];
  let m;
  const regRe = /(?:^|[^A-Z0-9])([CZ]\d{13})(?!\d)/g, up = text.toUpperCase();
  while ((m = regRe.exec(up)) !== null) { if (regCodes.indexOf(m[1]) < 0) regCodes.push(m[1]); }

  const clean = text.replace(/[CZ]\d{13}/gi, ' ').replace(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}/g, ' ');
  let sixCodes = [];
  const re6 = /(?:^|[^\d])(\d{6})(?!\d)/g;
  while ((m = re6.exec(clean)) !== null) {
    const c6 = m[1];
    if (/^(000|001|002|003|004|005|006|007|008|009|010|011|012|013|014|015|016|017|018|019|050|070|110|160|163|165|166|519|960)/.test(c6)) sixCodes.push(c6);
    else if (clean.slice(Math.max(0, m.index - 8), m.index + 10).indexOf('基金') >= 0) sixCodes.push(c6);
  }
  sixCodes = Array.from(new Set(sixCodes)).slice(0, 6);

  const tokens = up.match(/(?:^|[^A-Z0-9])([A-Z0-9]{5,24})(?![A-Z0-9])/g) || [];
  const shareCands = [];
  tokens.forEach((tk) => {
    const c = tk.replace(/[^A-Z0-9]/g, '');
    if (/^(19|20)\d{6}$/.test(c) || /^[CZ]\d{13}$/.test(c)) return;
    const letters = (c.match(/[A-Z]/g) || []).length;
    if (letters >= 2 && /\d/.test(c) && shareCands.indexOf(c) < 0) shareCands.push(c);
  });
  const shareCandsSliced = shareCands.slice(0, 8);

  let confirmT = null;
  const mt = text.match(/T\s*\+\s*([12])/i);
  if (mt) confirmT = Number(mt[1]);
  let risk = '';
  const mr = up.match(/(?:^|[^A-Z0-9])R([1-5])(?![0-9])/);
  if (mr) risk = 'R' + mr[1];
  else {
    const rm = [['低风险', 'R1'], ['中低风险', 'R2'], ['中风险', 'R3'], ['中高风险', 'R4'], ['高风险', 'R5']];
    for (const [label, code] of rm) if (text.indexOf(label) >= 0) { risk = code; break; }
  }
  let termText = '';
  const mg = text.match(/(?:最短持有|持有期|封闭期|期限|周期)\s*[:：]?\s*(\d+)\s*(天|个月|月)/);
  if (mg) termText = (mg[2] === '天' ? Number(mg[1]) : Number(mg[1]) * 30) + '天';
  else if (/每日开放|天天开放|日申|按日开放/.test(text)) termText = '每日开放';

  let quotaSuggestion = null;
  if (/额度|售罄|限额|限购|剩余可购/.test(text)) {
    let qAmt = null;
    const am = text.match(/(?:额度|剩余|可购)[^\d]{0,8}(\d[\d,]*(?:\.\d+)?)\s*(万|元)/);
    if (am) qAmt = Number(am[1].replace(/,/g, '')) * (am[2] === '万' ? 10000 : 1);
    let qStatus = 'unknown';
    if (/已售罄|售罄|无额度|额度已用完/.test(text)) qStatus = 'sold_out';
    else if (/暂停申购|暂停购买|停止申购/.test(text)) qStatus = 'closed';
    else if (/限购|限额|额度紧张|仅剩/.test(text)) qStatus = 'limited';
    else if (/有额度|额度充足|可购买|正常申购/.test(text) || qAmt !== null) qStatus = 'available';
    quotaSuggestion = {
      channel: defaultChannel || '当前查看渠道（请核对）', status: qStatus, quota_amount: qAmt,
      raw_text: text.trim().slice(0, 300), note: '由粘贴文案自动提取，请确认渠道与数值后保存',
    };
  }
  return {
    urls, fund_codes: sixCodes, reg_codes: regCodes.slice(0, 5), share_code_candidates: shareCandsSliced,
    confirm_t: confirmT, risk_level: risk, term_text: termText, quota_suggestion: quotaSuggestion,
    detected_summary: [
      sixCodes.length ? '基金代码' : '', regCodes.length ? '登记编码' : '', shareCandsSliced.length ? '疑似份额代码' : '',
      confirmT ? 'T+' + confirmT : '', risk || '', quotaSuggestion ? '渠道额度信息' : '',
    ].filter(Boolean).join('、') || '未识别出标准代码，可手动添加或导入 CSV',
    requires_confirmation: true,
    hint: '解析结果作为候选提示，请与银行 App 持仓详情的份额代码核对后再确认。',
  };
}
