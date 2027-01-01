/* NavPulse 纯计算引擎（浏览器 / Node 通用）。
 * 与后端 app/services/calc_pure.py 同构：静态托管模式下的个人账本只在浏览器 localStorage 中计算。
 * 日历运算一律用 UTC 整数天序号，避免时区/DST 偏移。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NavDomain = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var DAY_MS = 86400000;
  function dparse(s) {
    if (s instanceof Date) return Math.floor(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate()) / DAY_MS);
    var str = String(s).slice(0, 10);
    return Math.floor(Date.UTC(+str.slice(0, 4), +str.slice(5, 7) - 1, +str.slice(8, 10)) / DAY_MS);
  }
  function fromDayNum(n) {
    return new Date(n * DAY_MS).toISOString().slice(0, 10);
  }
  function todayIso() {
    var d = new Date();
    var m = String(d.getMonth() + 1).padStart(2, "0");
    var day = String(d.getDate()).padStart(2, "0");
    return d.getFullYear() + "-" + m + "-" + day;
  }
  function nowLocalIso() {
    var d = new Date();
    return todayIso() + "T" + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0") + ":" + String(d.getSeconds()).padStart(2, "0");
  }
  function r2(x) { return Math.round((x + (x >= 0 ? 1e-9 : -1e-9)) * 100) / 100; }
  function r4(x) { return Math.round((x + (x >= 0 ? 1e-9 : -1e-9)) * 10000) / 10000; }
  function r6(x) { return Math.round(x * 1000000) / 1000000; }

  /* ---------- 金融纯函数（与 Qoder quant_core.py 对齐） ---------- */
  function xirr(cashflows) {
    if (!cashflows || !cashflows.length) return null;
    var hasPos = false, hasNeg = false;
    cashflows.forEach(function (c) { if (c[1] > 0) hasPos = true; if (c[1] < 0) hasNeg = true; });
    if (!hasPos || !hasNeg) return null;
    var t0 = Math.min.apply(null, cashflows.map(function (c) { return dparse(c[0]); }));
    if (cashflows.every(function (c) { return dparse(c[0]) === t0; })) {
      var total = cashflows.reduce(function (a, c) { return a + c[1]; }, 0);
      var scale = cashflows.reduce(function (a, c) { return a + Math.abs(c[1]); }, 0);
      return Math.abs(total) <= 1e-12 * Math.max(scale, 1) ? 0.0 : null;
    }
    var terms = cashflows.map(function (c) { return [(dparse(c[0]) - t0) / 365.0, c[1]]; });
    function npv(rate) {
      var base = 1.0 + rate;
      if (base <= 0) return null;
      var lb = Math.log(base), total = 0;
      for (var i = 0; i < terms.length; i++) {
        total += terms[i][1] * Math.exp(-terms[i][0] * lb);
      }
      return (isFinite(total) ? total : null);
    }
    var nMain = 500, logLo = Math.log(1e-4), logHi = Math.log(11.0), bases = [];
    var i;
    for (i = 0; i < nMain; i++) bases.push(Math.exp(logLo + (logHi - logLo) * i / (nMain - 1)));
    var nNear = 200, logMid = Math.log(1.0);
    for (i = 0; i < nNear; i++) bases.push(Math.exp(logLo + (logMid - logLo) * i / (nNear - 1)));
    bases.push(1.0);
    bases.sort(function (a, b) { return a - b; });
    var uniq = [], prevB = null;
    bases.forEach(function (b) { if (prevB === null || Math.abs(b - prevB) > 1e-15) uniq.push(b); prevB = b; });

    var prevR = null, prevVal = null, brackets = [];
    for (i = 0; i < uniq.length; i++) {
      var r = uniq[i] - 1.0, val = npv(r);
      if (val === null) continue;
      if (val === 0.0) return r;
      if (prevVal !== null && prevR !== null && ((prevVal < 0 && val > 0) || (val < 0 && prevVal > 0))) {
        brackets.push([prevR, r, prevVal, val]);
      }
      prevR = r; prevVal = val;
    }
    for (var bi = 0; bi < brackets.length; bi++) {
      var lo = brackets[bi][0], hi = brackets[bi][1], flo = brackets[bi][2];
      for (var it = 0; it < 200; it++) {
        var mid = 0.5 * (lo + hi), fmid = npv(mid);
        if (fmid === null) break;
        if (fmid === 0.0 || (hi - lo) <= 1e-12 * Math.max(1.0, Math.abs(mid))) return mid;
        if ((fmid < 0) === (flo < 0)) { lo = mid; flo = fmid; } else { hi = mid; }
      }
    }
    return null;
  }

  function modifiedDietz(startValue, endValue, flows, periodDays, annualize) {
    if (periodDays <= 0) return null;
    var wSum = 0, fSum = 0;
    for (var i = 0; i < flows.length; i++) {
      var dc = Math.min(Math.max(flows[i][0], 0), periodDays);
      wSum += ((periodDays - dc) / periodDays) * flows[i][1];
      fSum += flows[i][1];
    }
    var denom = startValue + wSum;
    if (denom <= 0) return null;
    var r = (endValue - startValue - fSum) / denom;
    if (annualize) return r > -1 ? Math.pow(1 + r, 365.0 / periodDays) - 1 : -1.0;
    return r;
  }

  function wanshouTo7dPct(arr) {
    if (!arr || arr.length !== 7) throw new Error("七日年化需要恰好 7 天万份收益");
    var prod = 1;
    for (var i = 0; i < 7; i++) {
      var b = 1 + arr[i] / 10000.0;
      if (b <= 0) throw new Error("万份收益导致非正基数");
      prod *= b;
    }
    return (Math.pow(prod, 365.0 / 7) - 1) * 100;
  }

  function simpleAnnualizedPct(s, e, days, basis) {
    basis = basis || 365;
    if (s <= 0 || days <= 0 || basis <= 0) return null;
    return (e - s) / s / days * basis * 100;
  }

  function compoundAnnualizedPct(s, e, days, basis) {
    basis = basis || 365;
    if (s <= 0 || e <= 0 || days <= 0 || basis <= 0 || e / s <= 0) return null;
    return (Math.pow(e / s, basis / days) - 1) * 100;
  }

  function accruedInterest(principal, annualRatePct, days, basis, compound) {
    basis = basis || 360;
    if (days < 0 || principal < 0 || basis <= 0) throw new Error("利息参数不合法");
    var r = annualRatePct / 100;
    return compound ? principal * (Math.pow(1 + r / basis, days) - 1) : principal * r * days / basis;
  }

  function maxDrawdownPct(points) {
    var valid = points.filter(function (p) { return p[1] !== null && p[1] !== undefined && isFinite(p[1]) && p[1] > 0; });
    valid.sort(function (a, b) { return dparse(a[0]) - dparse(b[0]); });
    if (!valid.length) return 0.0;
    var peak = valid[0][1], mdd = 0;
    for (var i = 0; i < valid.length; i++) {
      var v = valid[i][1];
      if (v > peak) peak = v;
      else mdd = Math.min(mdd, (v - peak) / peak);
    }
    return mdd === 0 ? 0.0 : mdd * 100;
  }

  function monthZeroNeg(series, month) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("month 格式须为 YYYY-MM");
    var y = +month.slice(0, 4), m = +month.slice(5, 7), z = 0, neg = 0;
    series.forEach(function (p) {
      var pd = new Date(p[0] * DAY_MS);
      if (pd.getUTCFullYear() === y && (pd.getUTCMonth() + 1) === m) {
        if (Math.abs(p[1]) < 1e-12) z++;
        else if (p[1] < -1e-12) neg++;
      }
    });
    return [z, neg];
  }

  function isWeekendDayNum(n) {
    var wd = new Date(n * DAY_MS).getUTCDay();
    return wd === 0 || wd === 6;
  }

  function addTradingDays(startIso, n, holidaysObj) {
    var hol = holidaysObj || {};
    if (n === 0) return startIso.slice(0, 10);
    var cur = dparse(startIso), step = n > 0 ? 1 : -1, rem = Math.abs(n);
    while (rem > 0) {
      cur += step;
      if (!isWeekendDayNum(cur) && !hol[fromDayNum(cur)]) rem--;
    }
    return fromDayNum(cur);
  }

  /* ---------- 组合计算（对齐 calc_pure.py） ---------- */
  function isBalanceBased(inst) {
    var uk = inst.unit_kind || "";
    if (uk === "income" || uk === "balance") return true;
    if (uk === "nav" || uk === "market") return false;
    return ["money_fund", "fixed_deposit", "demand_deposit", "reverse_repo"].indexOf(inst.asset_type) >= 0;
  }

  function latestOnOrBefore(points, dayNum) {
    var vd = null, vv = null;
    for (var i = 0; i < points.length; i++) {
      if (points[i][0] <= dayNum) { vd = points[i][0]; vv = points[i][1]; }
      else break;
    }
    return [vd, vv];
  }

  function isEmptyVal(v) { return v === null || v === undefined || v === ""; }

  function resolveConfirmedFields(side, amount, shares, nav, fee) {
    fee = Number(fee || 0);
    if (!isFinite(fee)) throw new Error("手续费必须有限");
    if (side === "DIVIDEND") {
      if (isEmptyVal(amount)) throw new Error("分红必须填写大于 0 的分红金额");
      var da = Number(amount);
      if (!isFinite(da) || da <= 0) throw new Error("分红必须填写大于 0 的分红金额");
      return { shares: 0, net_amount: r2(da), nav: null };
    }
    if (isEmptyVal(nav)) throw new Error("确认净值必须大于 0");
    var navF = Number(nav);
    if (!isFinite(navF) || navF <= 0) throw new Error("确认净值必须大于 0");
    if (side === "BUY") {
      var sh;
      if (isEmptyVal(shares)) {
        if (isEmptyVal(amount)) throw new Error("申购确认需要金额+净值或份额+净值");
        var am = Number(amount);
        if (!isFinite(am) || am <= 0) throw new Error("申购金额必须大于 0");
        sh = r2(Math.max(0, am - fee) / navF);
      } else {
        sh = Number(shares);
        if (!isFinite(sh) || sh <= 0) throw new Error("确认份额必须大于 0");
      }
      var netB = !isEmptyVal(amount) ? r2(Number(amount)) : r2(sh * navF + fee);
      if (!isFinite(netB)) throw new Error("申购金额无效");
      return { shares: r4(sh), net_amount: Math.max(0, netB), nav: navF };
    }
    if (side === "SELL") {
      var shS;
      if (isEmptyVal(shares)) {
        if (isEmptyVal(amount)) throw new Error("赎回确认需要份额或有效金额与净值");
        var amS = Number(amount);
        if (!isFinite(amS) || amS <= 0) throw new Error("赎回金额必须大于 0");
        shS = r4(amS / navF);
      } else {
        shS = Number(shares);
        if (!isFinite(shS) || shS <= 0) throw new Error("赎回份额必须大于 0");
      }
      if (!isFinite(shS) || shS <= 0) throw new Error("赎回份额无效");
      var netS = Math.max(0, r2(shS * navF - fee));
      return { shares: r4(shS), net_amount: netS, nav: navF };
    }
    throw new Error("不支持的流水方向 " + side);
  }

  function checkNoOversell(existingConfirmedTxs, candidateTx) {
    if (!candidateTx) return { ok: true };
    var iid = String(candidateTx.instrument_id), aid = Number(candidateTx.account_id || 0);
    var list = (existingConfirmedTxs || []).filter(function (t) {
      return String(t.instrument_id) === iid && Number(t.account_id || 0) === aid && (t.status || "confirmed") === "confirmed";
    });
    if ((candidateTx.status || "confirmed") === "confirmed") list = list.concat([candidateTx]);
    list.sort(function (a, b) {
      var da = String(a.confirm_date || ""), db = String(b.confirm_date || "");
      if (da < db) return -1; if (da > db) return 1;
      var ia = String(a.id), ib = String(b.id);
      if (ia < ib) return -1; if (ia > ib) return 1;
      return 0;
    });
    var cur = 0;
    for (var i = 0; i < list.length; i++) {
      var t = list[i], sh = Number(t.shares || 0);
      if (t.side === "BUY") cur += sh;
      else if (t.side === "SELL") {
        if (sh - cur > 1e-6) {
          return { ok: false, message: "卖出份额超过当时可用持仓（当时可用 " + r4(Math.max(0, cur)) + " 份，拟卖出 " + sh + " 份）" };
        }
        cur -= sh;
        if (cur < 0 && cur > -1e-6) cur = 0;
      }
    }
    return { ok: true };
  }

  // 余额型唯一真源逐日重放：流水增减余额，人工快照同日校准差额计入资本流而不虚增收益；
  // 万份收益型（传 incomeMap 时）在无手工快照的日期自动按“期初余额×万份收益/10000”复利计息（T+1 起息）。
  function replayBalanceTimeline(txs, manualSnaps, startDayNum, endDayNum, incomeMap) {
    var startDay = typeof startDayNum === "string" ? dparse(startDayNum) : startDayNum;
    var endDay = typeof endDayNum === "string" ? dparse(endDayNum) : endDayNum;
    var conf = (txs || []).filter(function (t) {
      return (t.status || "confirmed") === "confirmed" && t.confirm_date && isFinite(dparse(t.confirm_date));
    });
    var snaps = (manualSnaps || []).filter(function (b) {
      return b.snapshot_date && isFinite(dparse(b.snapshot_date));
    });
    var allDays = conf.map(function (t) { return dparse(t.confirm_date); }).concat(snaps.map(function (b) { return dparse(b.snapshot_date); }));
    if (isFinite(startDay)) allDays.push(startDay);
    if (allDays.length) startDay = Math.min.apply(null, allDays);
    if (!isFinite(endDay)) endDay = startDay;

    var txByDay = {}, snapByDay = {};
    conf.forEach(function (t) {
      var d = dparse(t.confirm_date);
      if (d < startDay || d > endDay) return;
      (txByDay[d] = txByDay[d] || []).push(t);
    });
    snaps.forEach(function (b, idx) {
      var d = dparse(b.snapshot_date);
      if (d < startDay || d > endDay) return;
      (snapByDay[d] = snapByDay[d] || []).push({ b: b, ord: idx });
    });

    var records = [], bal = 0, prevMv = 0, netInvestedAll = 0, minBal = 0, divIncome = 0;
    for (var cur = startDay; cur <= endDay; cur++) {
      var balBeforeTx = bal;
      var dayTxBalDelta = 0, dayTxPrincipalCf = 0, list = txByDay[cur] || [];
      for (var i = 0; i < list.length; i++) {
        var t = list[i];
        var amt = t.amount !== undefined && t.amount !== null ? Number(t.amount) : (t.net_amount !== undefined && t.net_amount !== null ? Number(t.net_amount) : 0);
        if (!isFinite(amt)) amt = 0;
        if (t.side === "BUY") { dayTxBalDelta += amt; dayTxPrincipalCf += amt; }
        else if (t.side === "SELL") { dayTxBalDelta -= amt; dayTxPrincipalCf -= amt; }
        else if (t.side === "DIVIDEND") { dayTxBalDelta += amt; divIncome += amt; }
      }
      var balAfterTx = bal + dayTxBalDelta, dayCf = dayTxPrincipalCf, manualUsed = false;
      var ms = snapByDay[cur];
      if (ms && ms.length) {
        var best = ms[0];
        for (var mi = 1; mi < ms.length; mi++) {
          var curId = Number(ms[mi].b.id || 0), bestId = Number(best.b.id || 0);
          if (curId > bestId || (curId === bestId && ms[mi].ord > best.ord)) best = ms[mi];
        }
        var mbal = Number(best.b.balance);
        if (isFinite(mbal)) { bal = mbal; dayCf = dayTxPrincipalCf + (bal - balAfterTx); manualUsed = true; }
      }
      if (!manualUsed) bal = balAfterTx;
      var mv = bal, gain = mv - prevMv - dayCf;
      records.push({ date: cur, dateIso: fromDayNum(cur), bal: bal, mv: mv, cf: dayCf, cf_ext: dayCf, gain: gain });
      netInvestedAll += dayCf;
      if (mv < minBal) minBal = mv;
      prevMv = mv;
    }
    return { records: records, endBal: bal, netInvestedAll: netInvestedAll, minBal: minBal, divIncome: divIncome };
  }

  function replayStep(st, t) {
    var side = t.side, sh = Number(t.shares || 0), net = Number(t.net_amount || 0);
    if (side === "BUY") { st.shares += sh; st.cost += net; }
    else if (side === "SELL") {
      var effSh = sh, effNet = net;
      if (sh - st.shares > 1e-6) {
        st.oversellAnomaly = true;
        effSh = Math.max(0, st.shares);
        effNet = sh > 0 ? net * (effSh / sh) : 0;
      }
      var avg = st.shares > 0 ? st.cost / st.shares : 0;
      st.realized += effNet - avg * effSh;
      st.shares -= effSh; st.cost -= avg * effSh;
      if (st.shares <= 1e-9) { st.shares = 0; st.cost = 0; }
    } else if (side === "DIVIDEND") { st.div += net; }
    else throw new Error("不支持的流水方向 " + side);
    return st;
  }

  function txFlowForGain(t) {
    var net = Number(t.net_amount || 0);
    if (t.side === "BUY") return net;
    if (t.side === "SELL" || t.side === "DIVIDEND") return -net;
    return 0;
  }
  function txFlowIntoPortfolio(t) {
    if (t.is_transfer) return 0;
    return txFlowForGain(t);
  }

  function sortedConfirmedTx(txs) {
    return txs.filter(function (t) { return (t.status || "confirmed") === "confirmed" && t.confirm_date; })
      .sort(function (a, b) {
        var da = dparse(a.confirm_date), db = dparse(b.confirm_date);
        if (da !== db) return da - db;
        var ia = String(a.id), ib = String(b.id);
        return ia < ib ? -1 : (ia > ib ? 1 : 0);
      });
  }

  function computeInstrumentMetrics(inst, anchorIso) {
    var anchor = dparse(anchorIso), out = { as_of: null, stale_days: null };
    var inc = inst.income_map || {}, pm = inst.price_map || {};
    var isInc = isBalanceBased(inst) && Object.keys(inc).length > 0;
    var i, keys;

    if (isInc) {
      var dayNums = Object.keys(inc).filter(function (k) { return inc[k] && inc[k].wanshou !== null && inc[k].wanshou !== undefined; })
        .map(function (k) { return dparse(k); }).sort(function (a, b) { return a - b; });
      keys = {};
      Object.keys(inc).forEach(function (k) { keys[dparse(k)] = inc[k]; });
      out.as_of = dayNums.length ? fromDayNum(dayNums[dayNums.length - 1]) : null;
      out.stale_days = dayNums.length ? (anchor - dayNums[dayNums.length - 1]) : null;
      out.wanshou = dayNums.length ? keys[dayNums[dayNums.length - 1]].wanshou : null;
      out.yield7d_pct = dayNums.length ? (keys[dayNums[dayNums.length - 1]].yield7d_pct ?? null) : null;
      var series = dayNums.map(function (dn) { return [dn, keys[dn].wanshou]; });
      var last7 = series.slice(-7).map(function (p) { return p[1]; });
      var prev7 = series.slice(-14, -7).map(function (p) { return p[1]; });
      out.avg7_wanshou = last7.length ? r6(last7.reduce(function (a, b) { return a + b; }, 0) / last7.length) : null;
      out.avg14_wanshou = series.length ? r6(series.slice(-14).reduce(function (a, p) { return a + p[1]; }, 0) / Math.min(14, series.length)) : null;
      if (last7.length === 7) {
        out.calc_yield7d_compound_pct = r6(wanshouTo7dPct(last7));
        if (out.yield7d_pct !== null) out.yield7d_official_minus_calc_bp = r4((out.yield7d_pct - out.calc_yield7d_compound_pct) * 100);
      }
      if (last7.length === 7 && prev7.length === 7) {
        var pa = prev7.reduce(function (a, b) { return a + b; }, 0) / 7;
        var la = last7.reduce(function (a, b) { return a + b; }, 0) / 7;
        if (pa > 0) out.wanshou_avg7_chg_pct = r4((la / pa - 1) * 100);
      }
      var zneg = monthZeroNeg(series, String(anchorIso).slice(0, 7));
      out.zero_days_month = zneg[0]; out.negative_days_month = zneg[1];
      var last7s = series.slice(-7);
      out.zero_days_7d = last7s.length ? last7s.filter(function (p) { return Math.abs(p[1]) < 1e-12; }).length : 0;
      return out;
    }

    var pkeys = Object.keys(pm).filter(function (k) { return pm[k] !== null && pm[k] !== undefined; })
      .map(function (k) { return dparse(k); }).sort(function (a, b) { return a - b; });
    var pmBy = {};
    Object.keys(pm).forEach(function (k) { pmBy[dparse(k)] = pm[k]; });
    var pts = pkeys.map(function (dn) { return [dn, pmBy[dn]]; });
    out.as_of = pts.length ? fromDayNum(pts[pts.length - 1][0]) : null;
    out.stale_days = pts.length ? anchor - pts[pts.length - 1][0] : null;
    out.unit_nav = pts.length ? pts[pts.length - 1][1] : null;
    if (pts.length >= 2 && pts[pts.length - 2][1] > 0) {
      out.nav_change_pct = r6((pts[pts.length - 1][1] / pts[pts.length - 2][1] - 1) * 100);
    }
    [["7d", 7], ["30d", 30]].forEach(function (pair) {
      var cutoff = anchor - pair[1], base = null;
      for (var j = 0; j < pts.length; j++) if (pts[j][0] <= cutoff) base = pts[j];
      if (base && pts.length && pts[pts.length - 1][0] > base[0]) {
        var actualDays = pts[pts.length - 1][0] - base[0];
        out["chg_" + pair[0] + "_pct"] = r4((pts[pts.length - 1][1] / base[1] - 1) * 100);
        var ann = simpleAnnualizedPct(base[1], pts[pts.length - 1][1], actualDays, 365);
        out["ann_" + pair[0] + "_simple_pct"] = ann !== null ? r4(ann) : null;
      }
    });
    out.drawdown_60d_pct = pts.length >= 2 ? r4(maxDrawdownPct(pts.slice(-60).map(function (p) { return [fromDayNum(p[0]), p[1]]; }))) : 0;
    return out;
  }

  function computePortfolio(data) {
    var anchorIso = data.anchor_date, startIso = data.start_date;
    var anchor = dparse(anchorIso), start = dparse(startIso);
    if (start > anchor) throw new Error("start_date 不能晚于 anchor_date");
    var baseline = start - 1, periodDays = anchor - baseline;
    var instruments = {};
    (data.instruments || []).forEach(function (i) { instruments[String(i.id)] = i; });
    var txsAll = data.transactions || [], balsAll = data.balances || [];
    var groupsMap = {};
    txsAll.forEach(function (t) {
      var iid = String(t.instrument_id);
      if (!instruments[iid] || t.status === "cancelled") return;
      var inWindowScope = t.status === "pending"
        ? (t.order_date && dparse(t.order_date) <= anchor)
        : (t.confirm_date && dparse(t.confirm_date) <= anchor);
      if (!inWindowScope) return;
      var aid = Number(t.account_id || 0);
      var gk = iid + "||" + aid;
      groupsMap[gk] = groupsMap[gk] || { iid: iid, aid: aid };
    });
    balsAll.forEach(function (b) {
      var iid = String(b.instrument_id);
      if (!instruments[iid]) return;
      var inst = instruments[iid];
      if (isBalanceBased(inst) && b.snapshot_date && dparse(b.snapshot_date) <= anchor) {
        var aid = Number(b.account_id || 0);
        groupsMap[iid + "||" + aid] = groupsMap[iid + "||" + aid] || { iid: iid, aid: aid };
      }
    });
    var groupKeys = Object.keys(groupsMap).sort(function (a, b) {
      var ga = groupsMap[a], gb = groupsMap[b];
      if (ga.iid < gb.iid) return -1; if (ga.iid > gb.iid) return 1; return ga.aid - gb.aid;
    });

    var positions = [], groupDaily = {}, groupMeta = {}, posDailyInfo = {};
    groupKeys.forEach(function (gk) {
      var iid = groupsMap[gk].iid, aid = groupsMap[gk].aid, inst = instruments[iid];
      var unitKind = inst.unit_kind || "nav", balanceBased = isBalanceBased(inst);
      var currency = inst.currency || "CNY";
      var rawTxs = txsAll.filter(function (t) { return String(t.instrument_id) === iid && Number(t.account_id || 0) === aid && t.status !== "cancelled"; });
      var tList = sortedConfirmedTx(rawTxs.filter(function (t) { return t.confirm_date && dparse(t.confirm_date) <= anchor; }));
      var bList = balsAll.filter(function (b) { return String(b.instrument_id) === iid && Number(b.account_id || 0) === aid && b.snapshot_date && dparse(b.snapshot_date) <= anchor; });

      var actDates = tList.map(function (t) { return dparse(t.confirm_date); })
        .concat(bList.map(function (b) { return dparse(b.snapshot_date); }));
      var firstDay = actDates.length ? Math.min.apply(null, actDates) : baseline;
      var tlStart = Math.min(firstDay, baseline);

      var pm = {}, priceSeries = [], byDate = {}, st = { shares: 0, cost: 0, realized: 0, div: 0 };
      var netInvestedAll = 0, extNetInvestedAll = 0, divIncome = 0, xirrAllCfs = [];
      if (balanceBased) {
        var rb = replayBalanceTimeline(tList, bList, tlStart, anchor, unitKind === "income" ? (inst.income_map || null) : null);
        rb.records.forEach(function (rec) {
          byDate[rec.date] = { date: rec.date, mv: rec.mv, cf: rec.cf, cf_ext: rec.cf_ext, gain: rec.gain, shares: rec.mv !== 0 ? 1 : 0 };
          netInvestedAll += rec.cf;
          extNetInvestedAll += rec.cf_ext;
          if (rec.cf_ext !== 0) xirrAllCfs.push([rec.dateIso, -rec.cf_ext]);
        });
        divIncome = rb.divIncome;
      } else {
        Object.keys(inst.price_map || {}).forEach(function (k) { if (inst.price_map[k] !== null && inst.price_map[k] !== undefined) pm[dparse(k)] = Number(inst.price_map[k]); });
        tList.forEach(function (t) { var cd = dparse(t.confirm_date); if (t.nav && !(cd in pm)) pm[cd] = Number(t.nav); });
        priceSeries = Object.keys(pm).map(Number).sort(function (a, b) { return a - b; }).map(function (k) { return [k, pm[k]]; });
        var flowsBy = {}, extBy = {}, txByDay = {};
        tList.forEach(function (t) {
          var cd = dparse(t.confirm_date);
          flowsBy[cd] = (flowsBy[cd] || 0) + txFlowForGain(t);
          extBy[cd] = (extBy[cd] || 0) + txFlowIntoPortfolio(t);
          (txByDay[cd] = txByDay[cd] || []).push(t);
        });
        var prevMv = 0;
        for (var cur = tlStart; cur <= anchor; cur++) {
          (txByDay[cur] || []).forEach(function (t) { replayStep(st, t); });
          var pval = latestOnOrBefore(priceSeries, cur)[1];
          if (pval === null || pval === undefined) pval = st.shares > 0 ? st.cost / st.shares : 0;
          var mv = st.shares * pval, dayCf = flowsBy[cur] || 0, dayCfExt = extBy[cur] || 0;
          byDate[cur] = { date: cur, mv: mv, cf: dayCf, cf_ext: dayCfExt, gain: mv - prevMv - dayCf, shares: st.shares };
          netInvestedAll += dayCf;
          extNetInvestedAll += dayCfExt;
          prevMv = mv;
        }
        tList.forEach(function (t) {
          var cf = -txFlowIntoPortfolio(t);
          if (!t.is_transfer && Math.abs(cf) > 1e-12) xirrAllCfs.push([t.confirm_date, cf]);
        });
      }
      groupDaily[gk] = byDate;
      groupMeta[gk] = { currency: currency, balanceBased: balanceBased };

      var anchorRec = byDate[anchor], baseRec = byDate[baseline];
      var baseMv = baseRec ? baseRec.mv : 0, mvEnd = anchorRec.mv;
      var window = [];
      for (var wd = baseline + 1; wd <= anchor; wd++) window.push(byDate[wd]);
      var periodGain = window.reduce(function (a, r) { return a + r.gain; }, 0);
      var periodExternalFlow = window.reduce(function (a, r) { return a + r.cf_ext; }, 0);

      var shares, costTotal, avgCost, realizedPnl, floatPnl, totalPnl, reconcileDiff, cfsForXirr = xirrAllCfs.slice();
      if (balanceBased) {
        shares = mvEnd !== 0 ? 1 : 0; costTotal = netInvestedAll; avgCost = 0; realizedPnl = 0;
        floatPnl = mvEnd - costTotal; totalPnl = floatPnl; reconcileDiff = 0;
      } else {
        divIncome = st.div;
        shares = st.shares; costTotal = st.cost; avgCost = shares > 0 ? costTotal / shares : 0;
        realizedPnl = st.realized;
        floatPnl = mvEnd - costTotal; totalPnl = floatPnl + realizedPnl + divIncome;
        reconcileDiff = (mvEnd - netInvestedAll) - totalPnl;
        if (Math.abs(reconcileDiff) < 1e-6) reconcileDiff = 0;
      }


      var xirrCfs = cfsForXirr.filter(function (c) { return Math.abs(c[1]) > 1e-12; });
      if (mvEnd > 0) xirrCfs.push([anchorIso, mvEnd]);
      var xv = xirr(xirrCfs);

      var pxCfs = [];
      if (baseMv > 0) pxCfs.push([fromDayNum(baseline), -baseMv]);
      window.forEach(function (r) { if (r.cf_ext !== 0) pxCfs.push([fromDayNum(r.date), -r.cf_ext]); });
      if (mvEnd > 0) pxCfs.push([anchorIso, mvEnd]);
      var px = xirr(pxCfs);

      var flowsForDietz = window.filter(function (r) { return Math.abs(r.cf) > 1e-12; })
        .map(function (r) { return [Math.max(0, Math.min(periodDays, r.date - baseline)), r.cf]; });
      var dv = modifiedDietz(baseMv, mvEnd, flowsForDietz, periodDays, false);
      var pnlPct = costTotal > 1e-9 ? floatPnl / costTotal * 100 : null;

      var curPrice = null, priceDateStr = null;
      if (!balanceBased) {
        var lp = latestOnOrBefore(priceSeries, anchor);
        curPrice = lp[1] !== null && lp[1] !== undefined ? lp[1] : (shares > 0 ? costTotal / shares : 0);
        priceDateStr = lp[0] !== null ? fromDayNum(lp[0]) : null;
      } else {
        var lbs = bList.map(function (b) { return dparse(b.snapshot_date); });
        priceDateStr = anchorRec ? fromDayNum(anchor) : null;
        if (lbs.length) priceDateStr = fromDayNum(Math.max.apply(null, lbs));
      }

      var cumRaw = 0, prevCumR = 0, cleanSeries = window.map(function (r) {
        cumRaw += r.gain;
        var cumR = r2(cumRaw);
        var gR = r2(cumR - prevCumR);
        prevCumR = cumR;
        return { date: fromDayNum(r.date), mv: r2(r.mv), gain: gR, cum_gain: cumR };
      });
      var inTransit = rawTxs.filter(function (t) { return t.status === "pending" && t.side === "BUY" && t.order_date && dparse(t.order_date) <= anchor; })
        .reduce(function (a, t) { return a + Number(t.amount || t.net_amount || 0); }, 0);
      var accName = "未指定账户";
      (data.accounts || []).forEach(function (a) { if (Number(a.id) === aid) accName = a.name; });

      var vdList = [];
      if (unitKind === "income" && inst.income_map) {
        Object.keys(inst.income_map).forEach(function (k) {
          var v = inst.income_map[k], dn = dparse(k);
          if (v && v.wanshou !== null && v.wanshou !== undefined && dn <= anchor) vdList.push(dn);
        });
      } else if (inst.price_map) {
        Object.keys(inst.price_map).forEach(function (k) {
          var v = inst.price_map[k], dn = dparse(k);
          if (v !== null && v !== undefined && dn <= anchor) vdList.push(dn);
        });
      }
      vdList = Array.from(new Set(vdList)).sort(function (a, b) { return a - b; });
      var valDay = vdList.length ? vdList[vdList.length - 1] : null;
      var prevValDay = vdList.length >= 2 ? vdList[vdList.length - 2] : null;
      var vdIso = valDay !== null ? fromDayNum(valDay) : priceDateStr;
      function netPrinBefore(dayNumX) {
        var s = 0;
        tList.forEach(function (t) {
          var cdT = dparse(t.confirm_date);
          if (cdT < dayNumX) {
            var amT = t.amount !== null && t.amount !== undefined ? Number(t.amount) : Number(t.net_amount || 0);
            if (t.side === "BUY") s += amT;
            else if (t.side === "SELL") s -= amT;
          }
        });
        return s > 0 ? s : 0;
      }
      var gainOnVd = 0;
      if (unitKind === "income" && valDay !== null) {
        var entryI = (inst.income_map || {})[fromDayNum(valDay)] || {};
        var wvI = entryI.wanshou;
        var basePrin = netPrinBefore(valDay);
        if (wvI !== null && wvI !== undefined && basePrin > 0) gainOnVd = Math.round(basePrin * Number(wvI) / 10000 * 1e6) / 1e6;
      } else {
        gainOnVd = (valDay !== null && byDate[valDay]) ? byDate[valDay].gain : 0;
      }
      // 严格昨日目标日：只认归属日恰等于 anchor-1 的数据，不把今天的收益混进昨日
      var targetDay = anchor - 1, hasTarget = false, targetGain = 0, spanDays = 1;
      if (unitKind === "income") {
        var tEntry = (inst.income_map || {})[fromDayNum(targetDay)] || {};
        if (tEntry.wanshou !== null && tEntry.wanshou !== undefined) {
          targetGain = Math.round(netPrinBefore(targetDay) * Number(tEntry.wanshou) / 10000 * 1e6) / 1e6;
          hasTarget = true;
        }
      } else if (inst.price_map && inst.price_map[fromDayNum(targetDay)] !== null && inst.price_map[fromDayNum(targetDay)] !== undefined) {
        var prevDays = Object.keys(inst.price_map).map(function (k) { return dparse(k); }).filter(function (dn) { return dn < targetDay && inst.price_map[fromDayNum(dn)] !== null && inst.price_map[fromDayNum(dn)] !== undefined; });
        if (prevDays.length) spanDays = Math.max(1, targetDay - Math.max.apply(null, prevDays));
        targetGain = byDate[targetDay] ? byDate[targetDay].gain : 0;
        hasTarget = true;
      }
      posDailyInfo[iid + ":" + aid] = {
        val_date: vdIso, prev_val_date: prevValDay !== null ? fromDayNum(prevValDay) : null,
        gain: gainOnVd, has_target: hasTarget, target_gain: targetGain, span_days: spanDays,
      };

      positions.push({
        key: iid + ":" + aid, instrument_id: iid, account_id: aid, account_name: aid ? accName : "未指定账户",
        name: inst.name || "", asset_type: inst.asset_type || "", unit_kind: unitKind, currency: currency,
        manager_org: inst.manager_org || "", channel_org: inst.channel_org || "",
        share_code: inst.share_code || "", fund_code: inst.fund_code || "", reg_code: inst.reg_code || "",
        risk_level: inst.risk_level || "", term_text: inst.term_text || "",
        shares: Math.round(shares * 1e6) / 1e6, avg_cost: r6(avgCost), cost_total: r2(costTotal),
        current_price: curPrice !== null ? r6(curPrice) : null, price_date: priceDateStr,
        market_value: r2(mvEnd), in_transit: r2(inTransit), float_pnl: r2(floatPnl),
        float_pnl_pct: pnlPct !== null ? r4(pnlPct) : null, realized_pnl: r2(realizedPnl), dividend_income: r2(divIncome),
        total_pnl: r2(totalPnl), net_invested: r2(netInvestedAll), external_net_invested: r2(extNetInvestedAll),
        period_gain: r2(periodGain), period_external_flow: r2(periodExternalFlow), period_dietz_pct: dv !== null ? r4(dv * 100) : null,
        dietz_pct: dv !== null ? r4(dv * 100) : null, xirr_pct: xv !== null ? r4(xv * 100) : null,
        period_xirr_pct: px !== null ? r4(px * 100) : null,
        has_oversell_anomaly: !!st.oversellAnomaly,
        latest_gain: r2(gainOnVd), latest_gain_date: vdIso,
        reconcile_diff: r6(reconcileDiff), series: cleanSeries,
      });
    });

    // 组合层只汇总 CNY 仓位，外币单列入 other_currencies
    var cnyKeys = groupKeys.filter(function (gk) { return groupMeta[gk].currency === "CNY"; });
    var exact = [], prevCnyMv = 0;
    for (var dt = baseline; dt <= anchor; dt++) {
      var mSum = 0, cfSum = 0, cfExtSum = 0;
      cnyKeys.forEach(function (gk) {
        var r = groupDaily[gk][dt];
        if (r) { mSum += r.mv; cfSum += r.cf; cfExtSum += r.cf_ext; }
      });
      var g = dt === baseline ? 0 : mSum - prevCnyMv - cfSum;
      exact.push({ date: fromDayNum(dt), mv: mSum, cf: cfSum, cf_ext: cfExtSum, gain: g });
      prevCnyMv = mSum;
    }
    var comboSeries = [], cumRawP = 0, prevCumRP = 0;
    exact.forEach(function (r) {
      if (dparse(r.date) > baseline) {
        cumRawP += r.gain;
        var cumRP = r2(cumRawP);
        var gRP = r2(cumRP - prevCumRP);
        prevCumRP = cumRP;
        comboSeries.push({ date: r.date, mv: r2(r.mv), gain: gRP, cum_gain: cumRP });
      }
    });

    var cnyPositions = positions.filter(function (p) { return p.currency === "CNY"; });
    function sumP(field) { return cnyPositions.reduce(function (a, p) { return a + Number(p[field] || 0); }, 0); }
    var totalMv = sumP("market_value"), totalInTransit = sumP("in_transit");
    var baseMvTotal = exact.length ? exact[0].mv : 0;
    var endMvCny = exact.length ? exact[exact.length - 1].mv : 0;
    var periodGainTotal = exact.filter(function (r) { return dparse(r.date) > baseline; }).reduce(function (a, r) { return a + r.gain; }, 0);
    var netInvestedTotal = sumP("net_invested");
    var periodExtFlowTotal = sumP("period_external_flow");
    var extNetInvestedTotal = sumP("external_net_invested");

    var pxCfs = [];
    if (baseMvTotal > 0) pxCfs.push([fromDayNum(baseline), -baseMvTotal]);
    exact.forEach(function (r) { if (dparse(r.date) > baseline && r.cf_ext !== 0) pxCfs.push([r.date, -r.cf_ext]); });
    if (endMvCny > 0) pxCfs.push([anchorIso, endMvCny]);
    var cx = xirr(pxCfs);
    var cdFlows = exact.filter(function (r) { return dparse(r.date) > baseline && Math.abs(r.cf) > 1e-12; })
      .map(function (r) { return [Math.max(0, Math.min(periodDays, dparse(r.date) - baseline)), r.cf]; });
    var cdietz = modifiedDietz(baseMvTotal, endMvCny, cdFlows, periodDays, false);

    var byAt = {}, byCh = {};
    positions.forEach(function (p) {
      if (!(p.market_value > 0 || p.shares > 1e-6 || p.in_transit > 0 || Math.abs(p.period_gain) > 0.005)) return;
      [[byAt, p.asset_type], [byCh, p.channel_org || "未标渠道"]].forEach(function (pair) {
        var b = pair[0], k = pair[1];
        b[k] = b[k] || { key: k, market_value: 0, cost_total: 0, period_gain: 0, total_pnl: 0, count: 0 };
        b[k].market_value += p.market_value; b[k].cost_total += p.cost_total;
        b[k].period_gain += p.period_gain; b[k].total_pnl += p.total_pnl; b[k].count += 1;
      });
    });
    [byAt, byCh].forEach(function (b) {
      Object.keys(b).forEach(function (k) {
        ["market_value", "cost_total", "period_gain", "total_pnl"].forEach(function (f) { b[k][f] = r2(b[k][f]); });
      });
    });
    var otherMap = {};
    positions.forEach(function (p) {
      if (p.currency === "CNY") return;
      otherMap[p.currency] = otherMap[p.currency] || { currency: p.currency, market_value: 0, total_pnl: 0 };
      otherMap[p.currency].market_value += p.market_value;
      otherMap[p.currency].total_pnl += p.total_pnl;
    });
    var otherCurrencies = Object.keys(otherMap).sort().map(function (k) {
      return { currency: k, market_value: r2(otherMap[k].market_value), total_pnl: r2(otherMap[k].total_pnl) };
    });

    return {
      anchor_date: anchorIso, start_date: startIso,
      totals: {
        confirmed_market_value: r2(totalMv), in_transit: r2(totalInTransit), total_assets: r2(totalMv + totalInTransit),
        cost_total: r2(sumP("cost_total")), float_pnl: r2(sumP("float_pnl")), realized_pnl: r2(sumP("realized_pnl")),
        dividend_income: r2(sumP("dividend_income")), total_pnl: r2(sumP("total_pnl")), net_invested: r2(netInvestedTotal),
        external_net_invested: r2(extNetInvestedTotal), period_external_flow: r2(periodExtFlowTotal),
        period_gain: r2(periodGainTotal),
        period_dietz_pct: cdietz !== null ? r4(cdietz * 100) : null,
        period_xirr_pct: cx !== null ? r4(cx * 100) : null,
        reconcile_diff: r6((totalMv - netInvestedTotal) - sumP("total_pnl")),
        holding_count: cnyPositions.filter(function (p) { return p.market_value > 0 || p.in_transit > 0; }).length,
        other_currencies: otherCurrencies,
      },
      positions: positions, series: comboSeries,
      by_asset_type: Object.keys(byAt).map(function (k) { return byAt[k]; }).sort(function (a, b) { return b.market_value - a.market_value; }),
      by_channel: Object.keys(byCh).map(function (k) { return byCh[k]; }).sort(function (a, b) { return b.market_value - a.market_value; }),
      yesterday_summary: Object.assign(computeYesterdaySummary(positions, posDailyInfo, anchor), {
        estimate_note: "万份收益型按估值日前净本金×官方万份收益估算，净值型按最新净值差计算；实际结息与费率以管理人确认为准",
      }),
    };
  }

  function computeYesterdaySummary(positions, posDailyInfo, anchor) {
    var expectedIso = fromDayNum(anchor - 1);
    var items = [];
    positions.forEach(function (p) {
      if ((p.currency || "CNY") !== "CNY" || Number(p.market_value || 0) <= 0.01) return;
      var info = posDailyInfo[p.key] || {};
      var vd = info.val_date;
      if (!vd) return;
      var g = Number(info.gain || 0);
      var up = !!info.has_target;
      var tg = up ? r2(info.target_gain || 0) : null;
      items.push({
        key: p.key, instrument_id: p.instrument_id, name: p.name, unit_kind: p.unit_kind, account_name: p.account_name,
        target_date: expectedIso, val_date: vd, prev_val_date: info.prev_val_date || null,
        latest_gain: r2(g), target_gain: tg, span_days: Number(info.span_days || 1),
        is_updated_to_yesterday: up, has_target_data: up,
        market_value: r2(p.market_value || 0),
      });
    });
    items.sort(function (a, b) {
      var ga = a.is_updated_to_yesterday ? 0 : 1, gb = b.is_updated_to_yesterday ? 0 : 1;
      if (ga !== gb) return ga - gb;
      if (a.val_date !== b.val_date) return a.val_date < b.val_date ? -1 : 1;
      return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0);
    });
    var settled = 0, totalLatest = 0, upCnt = 0;
    items.forEach(function (x) {
      totalLatest += x.latest_gain;
      if (x.target_gain !== null) { settled += x.target_gain; upCnt += 1; }
    });
    return {
      expected_date: expectedIso,
      target_date: expectedIso,
      yesterday_settled_gain: r2(settled),
      latest_gain_total: r2(totalLatest),
      updated_count: upCnt,
      stale_count: items.length - upCnt,
      total_count: items.length,
      items: items,
    };
  }

  function compareOp(value, op, threshold) {
    if (value === null || value === undefined || value === "" || !isFinite(Number(value))) return false;
    var th = (threshold === null || threshold === undefined || threshold === "") ? 0 : Number(threshold);
    if (!isFinite(th)) return false;
    var v = Number(value);
    if (op === "gt") return v > th;
    if (op === "gte") return v >= th;
    if (op === "lt") return v < th;
    if (op === "lte") return v <= th;
    if (op === "eq") return Math.abs(v - th) < 1e-9;
    return false;
  }

  function evaluateRules(data, pres, nowIso) {
    var nowStr = String(nowIso || data.now || nowLocalIso()).replace("T", " ").slice(0, 19);
    var nowMs = Date.parse(nowStr.replace(" ", "T") + "Z");
    var mCache = {};
    (data.instruments || []).forEach(function (i) { mCache[String(i.id)] = computeInstrumentMetrics(i, pres.anchor_date); });
    var posByInst = {}, qByInst = {};
    (pres.positions || []).forEach(function (p) {
      (posByInst[String(p.instrument_id)] = posByInst[String(p.instrument_id)] || []).push(p);
      if (p.db_id !== undefined && p.db_id !== null) (posByInst[String(p.db_id)] = posByInst[String(p.db_id)] || []).push(p);
    });
    (data.quotas || []).forEach(function (q) { (qByInst[String(q.instrument_id)] = qByInst[String(q.instrument_id)] || []).push(q); });

    var out = [];
    (data.rules || []).forEach(function (r) {
      if (r.enabled === false) return;
      var metric = r.metric, op = r.operator || "gte", th = r.threshold;
      var targets = (data.instruments || []).filter(function (i) {
        return r.instrument_id === null || r.instrument_id === undefined || r.instrument_id === "" ||
          String(i.id) === String(r.instrument_id) ||
          (i.provider_key && String(i.provider_key) === String(r.instrument_id)) ||
          (i.db_id !== null && i.db_id !== undefined && String(i.db_id) === String(r.instrument_id));
      });
      if (metric === "quota_status_ok" || metric === "quota_amount_gte") {
        targets.forEach(function (inst) {
          var qsRaw = [];
          [inst.id, inst.provider_key, inst.db_id].forEach(function (k) {
            if (k === null || k === undefined || k === "") return;
            (qByInst[String(k)] || []).forEach(function (q) { if (qsRaw.indexOf(q) < 0) qsRaw.push(q); });
          });
          var qs = qsRaw.filter(function (q) { return !r.channel || q.channel === r.channel; });
          var latestByCh = {};
          qs.slice().sort(function (a, b) {
            var sa = String(a.captured_at), sb = String(b.captured_at);
            return sa < sb ? -1 : (sa > sb ? 1 : 0);
          }).forEach(function (q) { latestByCh[q.channel] = q; });
          Object.keys(latestByCh).forEach(function (ch) {
            var q = latestByCh[ch];
            var capMs = Date.parse(String(q.captured_at).replace(" ", "T").slice(0, 19) + "Z");
            if (!isFinite(capMs)) return;
            var ageMin = (nowMs - capMs) / 60000;
            if (ageMin > Number(q.ttl_minutes || 60)) return;
            var hit, val;
            if (metric === "quota_status_ok") {
              var ok = q.status === "ample" || q.status === "available";
              val = ok ? 1 : 0;
              hit = ok;
            } else {
              if (q.quota_amount === null || q.quota_amount === undefined || q.quota_amount === "") return;
              val = Number(q.quota_amount);
              if (!isFinite(val)) return;
              hit = compareOp(val, op, th);
            }
            if (hit) out.push({
              rule_id: r.id, dedup_suffix: "inst:" + inst.id + ":ch:" + ch, category: "quota", severity: "warning",
              title: "额度条件触发：" + String(inst.name || "").slice(0, 24),
              message: inst.name + " 在渠道「" + ch + "」的额度快照显示 " + q.status + "，快照金额=" + (q.quota_amount !== null && q.quota_amount !== undefined ? q.quota_amount : "未披露具体金额") + "，采集于 " + String(q.captured_at).slice(0, 19).replace("T", " ") + "（在有效期内）。",
              metric_value: val,
            });
          });
        });
        return;
      }
      if (metric === "maturity_days") {
        targets.forEach(function (inst) {
          var md = (inst.meta || {}).maturity_date;
          if (!md) return;
          var daysLeft = dparse(md) - dparse(pres.anchor_date);
          if (compareOp(daysLeft, op, th)) {
            out.push({
              rule_id: r.id, dedup_suffix: "inst:" + inst.id + ":maturity", category: "maturity", severity: "info",
              title: "到期倒计时：" + String(inst.name || "").slice(0, 24),
              message: inst.name + " 距记录到期日 " + md + " 还有 " + daysLeft + " 个自然日（以产品合同与实际开放期为准）。",
              metric_value: daysLeft,
            });
          }
        });
        return;
      }
      targets.forEach(function (inst) {
        var m = mCache[String(inst.id)], val = null;
        if (["wanshou", "yield7d_pct", "wanshou_avg7_chg_pct", "zero_days_7d", "zero_days_month"].indexOf(metric) >= 0) val = m[metric];
        else if (metric === "nav_stale_days") val = m.stale_days;
        else if (metric === "nav_change_pct" || metric === "drawdown_60d_pct") val = m[metric];
        else if (metric === "holding_pnl_pct") {
          var ps = posByInst[String(inst.id)] || [];
          var cp = ps.find(function (p) { return p.float_pnl_pct !== null; });
          val = cp ? cp.float_pnl_pct : null;
        }
        if (val !== undefined && val !== null && compareOp(val, op, th)) {
          out.push({
            rule_id: r.id, dedup_suffix: "inst:" + inst.id + ":" + metric, category: metric === "nav_stale_days" ? "data_health" : "price",
            severity: metric === "nav_stale_days" ? "info" : "warning", title: "指标规则触发：" + String(inst.name || "").slice(0, 20),
            message: inst.name + " 的 " + metric + " 当前值=" + Math.round(val * 10000) / 10000 + "，满足 " + op + " " + th + "。数据归属日=" + (m.as_of || "无") + "（仅供客观观察，非买卖建议）。",
            metric_value: val,
          });
        }
      });
    });
    return out;
  }

  /* ---------- 浏览器端文案解析与计算工具箱（与 Python importer 对齐） ---------- */
  function parsePasteText(text, defaultChannel) {
    text = String(text || "");
    var urls = (text.match(/https?:\/\/[^\s，。；、“”"')）<>]+/g) || []).slice(0, 5);
    var regCodes = [];
    var m, regRe = /(?:^|[^A-Z0-9])([CZ]\d{13})(?!\d)/g, up = text.toUpperCase();
    while ((m = regRe.exec(up)) !== null) { if (regCodes.indexOf(m[1]) < 0) regCodes.push(m[1]); }

    var clean = text.replace(/[CZ]\d{13}/gi, " ").replace(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}/g, " ");
    var sixCodes = [], re6 = /(?:^|[^\d])(\d{6})(?!\d)/g;
    while ((m = re6.exec(clean)) !== null) {
      var c6 = m[1];
      if (/^(000|001|002|003|004|005|006|007|008|009|010|011|012|013|014|015|016|017|018|019|050|070|110|160|163|165|166|519|960)/.test(c6)) sixCodes.push(c6);
      else if (clean.slice(Math.max(0, m.index - 8), m.index + 10).indexOf("基金") >= 0) sixCodes.push(c6);
    }
    sixCodes = Array.from(new Set(sixCodes)).slice(0, 6);

    var tokens = up.match(/(?:^|[^A-Z0-9])([A-Z0-9]{5,24})(?![A-Z0-9])/g) || [];
    var shareCands = [];
    tokens.forEach(function (tk) {
      var c = tk.replace(/[^A-Z0-9]/g, "");
      if (/^(19|20)\d{6}$/.test(c) || /^[CZ]\d{13}$/.test(c)) return;
      var letters = (c.match(/[A-Z]/g) || []).length;
      if (letters >= 2 && /\d/.test(c) && shareCands.indexOf(c) < 0) shareCands.push(c);
    });
    shareCands = shareCands.slice(0, 8);

    var confirmT = null;
    var mt = text.match(/T\s*\+\s*([12])/i);
    if (mt) confirmT = Number(mt[1]);
    var risk = "", mr = up.match(/(?:^|[^A-Z0-9])R([1-5])(?![0-9])/);
    if (mr) risk = "R" + mr[1];
    else {
      var rm = [["低风险", "R1"], ["中低风险", "R2"], ["中风险", "R3"], ["中高风险", "R4"], ["高风险", "R5"]];
      for (var ri = 0; ri < rm.length; ri++) if (text.indexOf(rm[ri][0]) >= 0) { risk = rm[ri][1]; break; }
    }
    var termText = "";
    var mg = text.match(/(?:最短持有|持有期|封闭期|期限|周期)\s*[:：]?\s*(\d+)\s*(天|个月|月)/);
    if (mg) termText = (mg[2] === "天" ? Number(mg[1]) : Number(mg[1]) * 30) + "天";
    else if (/每日开放|天天开放|日申|按日开放/.test(text)) termText = "每日开放";

    var quotaSuggestion = null;
    if (/额度|售罄|限额|限购|剩余可购/.test(text)) {
      var qAmt = null, am = text.match(/(?:额度|剩余|可购)[^\d]{0,8}(\d[\d,]*(?:\.\d+)?)\s*(万|元)/);
      if (am) qAmt = Number(am[1].replace(/,/g, "")) * (am[2] === "万" ? 10000 : 1);
      var qStatus = "unknown";
      if (/已售罄|售罄|无额度|额度已用完/.test(text)) qStatus = "sold_out";
      else if (/暂停申购|暂停购买|停止申购/.test(text)) qStatus = "closed";
      else if (/限购|限额|额度紧张|仅剩/.test(text)) qStatus = "limited";
      else if (/有额度|额度充足|可购买|正常申购/.test(text) || qAmt !== null) qStatus = "available";
      quotaSuggestion = {
        channel: defaultChannel || "当前查看渠道（请核对）", status: qStatus, quota_amount: qAmt,
        raw_text: text.trim().slice(0, 300), note: "由粘贴文案自动提取，请确认渠道与数值后保存",
      };
    }
    return {
      urls: urls, fund_codes: sixCodes, reg_codes: regCodes.slice(0, 5), share_code_candidates: shareCands,
      confirm_t: confirmT, risk_level: risk, term_text: termText, quota_suggestion: quotaSuggestion,
      detected_summary: [
        sixCodes.length ? "基金代码" : "", regCodes.length ? "登记编码" : "", shareCands.length ? "疑似份额代码" : "",
        confirmT ? "T+" + confirmT : "", risk || "", quotaSuggestion ? "渠道额度信息" : "",
      ].filter(Boolean).join("、") || "未识别出标准代码，可手动添加或导入 CSV",
      requires_confirmation: true,
      hint: "解析结果作为候选提示，请与银行 App 持仓详情的份额代码核对后再确认。",
    };
  }

  return {
    dparse: dparse, fromDayNum: fromDayNum, todayIso: todayIso, nowLocalIso: nowLocalIso,
    xirr: xirr, modifiedDietz: modifiedDietz, wanshouTo7dPct: wanshouTo7dPct,
    simpleAnnualizedPct: simpleAnnualizedPct, compoundAnnualizedPct: compoundAnnualizedPct,
    accruedInterest: accruedInterest, maxDrawdownPct: maxDrawdownPct, monthZeroNeg: monthZeroNeg,
    addTradingDays: addTradingDays, isBalanceBased: isBalanceBased,
    resolveConfirmedFields: resolveConfirmedFields, checkNoOversell: checkNoOversell,
    replayBalanceTimeline: replayBalanceTimeline,
    computeInstrumentMetrics: computeInstrumentMetrics, computePortfolio: computePortfolio,
    evaluateRules: evaluateRules, parsePasteText: parsePasteText,
  };
});
