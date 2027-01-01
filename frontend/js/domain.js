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

  function replayStep(st, t) {
    var side = t.side, sh = Number(t.shares || 0), net = Number(t.net_amount || 0);
    if (side === "BUY") { st.shares += sh; st.cost += net; }
    else if (side === "SELL") {
      if (sh - st.shares > 1e-6) throw new Error("卖出份额超过当前持仓");
      var avg = st.shares > 0 ? st.cost / st.shares : 0;
      st.realized += net - avg * sh;
      st.shares -= sh; st.cost -= avg * sh;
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
    return txs.filter(function (t) { return (t.status || "confirmed") === "confirmed"; })
      .sort(function (a, b) {
        var da = dparse(a.confirm_date), db = dparse(b.confirm_date);
        if (da !== db) return da - db;
        return String(a.id).localeCompare(String(b.id));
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

  function exactDailyTimeline(instrumentsMap, txsAll, balsAll, baselineNum, anchorNum, groups) {
    var dates = [];
    for (var dn = baselineNum; dn <= anchorNum; dn++) dates.push(dn);
    var mvMap = {}, cfMap = {};
    dates.forEach(function (d) { mvMap[d] = 0; cfMap[d] = 0; });

    Object.keys(groups).forEach(function (gkey) {
      var iid = groups[gkey].iid, aid = groups[gkey].aid;
      var inst = instrumentsMap[iid];
      var rawTxs = txsAll.filter(function (t) { return String(t.instrument_id) === iid && Number(t.account_id) === aid; });
      var tList = sortedConfirmedTx(rawTxs);
      var bList = balsAll.filter(function (b) { return String(b.instrument_id) === iid && Number(b.account_id || 0) === aid; });
      if (isBalanceBased(inst)) {
        var bals = bList.map(function (b) { return [dparse(b.snapshot_date), Number(b.balance)]; }).sort(function (a, b) { return a[0] - b[0]; });
        var flows = {};
        bList.forEach(function (b) { var k = dparse(b.snapshot_date); flows[k] = (flows[k] || 0) + Number(b.flow_amount || 0); });
        dates.forEach(function (dt) {
          var bal = 0;
          for (var i = 0; i < bals.length; i++) { if (bals[i][0] <= dt) bal = bals[i][1]; else break; }
          mvMap[dt] += bal;
          cfMap[dt] += (flows[dt] || 0);
        });
      } else {
        var pm = {};
        Object.keys(inst.price_map || {}).forEach(function (k) { if (inst.price_map[k] !== null) pm[dparse(k)] = Number(inst.price_map[k]); });
        tList.forEach(function (t) { var cd = dparse(t.confirm_date); if (t.nav && !(cd in pm)) pm[cd] = Number(t.nav); });
        var pser = Object.keys(pm).map(Number).sort(function (a, b) { return a - b; }).map(function (k) { return [k, pm[k]]; });
        var txByDay = {};
        tList.forEach(function (t) { var cd = dparse(t.confirm_date); (txByDay[cd] = txByDay[cd] || []).push(t); });
        var st = { shares: 0, cost: 0, realized: 0, div: 0 };
        // 与 Python _compute_exact_daily 一致：先重放到 baseline 日终的全部流水，之后逐日增量重放
        tList.forEach(function (t) { if (dparse(t.confirm_date) <= baselineNum) replayStep(st, t); });
        dates.forEach(function (dt) {
          if (dt > baselineNum) {
            (txByDay[dt] || []).forEach(function (t) { replayStep(st, t); });
          }
          var p = latestOnOrBefore(pser, dt)[1];
          if (p === null || p === undefined) p = st.shares > 0 ? st.cost / st.shares : 0;
          mvMap[dt] += st.shares * p;
          var f = 0;
          if (dt > baselineNum) (txByDay[dt] || []).forEach(function (t) { f += txFlowForGain(t); });
          cfMap[dt] += f;
        });
      }
    });
    var out = [], prevMv = 0;
    dates.forEach(function (dt) {
      var mv = mvMap[dt], cf = cfMap[dt];
      var gain = dt === baselineNum ? 0 : mv - prevMv - cf;
      out.push({ date: fromDayNum(dt), mv: mv, cf: cf, gain: gain });
      prevMv = mv;
    });
    return out;
  }

  function computePortfolio(data) {
    var anchorIso = data.anchor_date, startIso = data.start_date;
    var anchor = dparse(anchorIso), start = dparse(startIso);
    if (start > anchor) throw new Error("start_date 不能晚于 anchor_date");
    var baseline = start - 1, periodDays = anchor - baseline;
    var instruments = {};
    (data.instruments || []).forEach(function (i) { instruments[String(i.id)] = i; });
    var txsAll = data.transactions || [], balsAll = data.balances || [], quotasAll = data.quotas || [];
    var groupsMap = {};
    txsAll.forEach(function (t) {
      var iid = String(t.instrument_id);
      if (!instruments[iid] || t.status === "cancelled") return;
      var aid = Number(t.account_id || 0);
      var gk = iid + "||" + aid;
      groupsMap[gk] = groupsMap[gk] || { iid: iid, aid: aid };
    });
    balsAll.forEach(function (b) {
      var iid = String(b.instrument_id);
      if (!instruments[iid]) return;
      var inst = instruments[iid];
      if (isBalanceBased(inst)) {
        var aid = Number(b.account_id || 0);
        groupsMap[iid + "||" + aid] = groupsMap[iid + "||" + aid] || { iid: iid, aid: aid };
      }
    });
    var groupKeys = Object.keys(groupsMap).sort(function (a, b) {
      var ga = groupsMap[a], gb = groupsMap[b];
      if (ga.iid < gb.iid) return -1; if (ga.iid > gb.iid) return 1; return ga.aid - gb.aid;
    });

    var positions = [];
    groupKeys.forEach(function (gk) {
      var iid = groupsMap[gk].iid, aid = groupsMap[gk].aid, inst = instruments[iid];
      var unitKind = inst.unit_kind || "nav", balanceBased = isBalanceBased(inst);
      var rawTxs = txsAll.filter(function (t) { return String(t.instrument_id) === iid && Number(t.account_id) === aid && t.status !== "cancelled"; });
      var tList = sortedConfirmedTx(rawTxs);
      var bList = balsAll.filter(function (b) { return String(b.instrument_id) === iid && Number(b.account_id || 0) === aid; });
      var bFlowBy = {};
      bList.forEach(function (b) { var k = dparse(b.snapshot_date); bFlowBy[k] = (bFlowBy[k] || 0) + Number(b.flow_amount || 0); });

      var actDates = tList.map(function (t) { return dparse(t.confirm_date); }).concat(Object.keys(bFlowBy).map(Number));
      var firstDay = actDates.length ? Math.min.apply(null, actDates) : baseline;
      var tlStart = Math.min(firstDay, baseline);

      var pm = {}, priceSeries = [];
      if (!balanceBased) {
        Object.keys(inst.price_map || {}).forEach(function (k) { if (inst.price_map[k] !== null && inst.price_map[k] !== undefined) pm[dparse(k)] = Number(inst.price_map[k]); });
        tList.forEach(function (t) { var cd = dparse(t.confirm_date); if (t.nav && !(cd in pm)) pm[cd] = Number(t.nav); });
        priceSeries = Object.keys(pm).map(Number).sort(function (a, b) { return a - b; }).map(function (k) { return [k, pm[k]]; });
      } else {
        priceSeries = bList.map(function (b) { return [dparse(b.snapshot_date), Number(b.balance)]; }).sort(function (a, b) { return a - b; });
      }

      var flowsBy = {}, invCfBy = {};
      tList.forEach(function (t) {
        var cd = dparse(t.confirm_date);
        flowsBy[cd] = (flowsBy[cd] || 0) + txFlowForGain(t);
        invCfBy[cd] = (invCfBy[cd] || 0) + (-txFlowIntoPortfolio(t));
      });

      var st = { shares: 0, cost: 0, realized: 0, div: 0 }, txByDay = {};
      tList.forEach(function (t) { var cd = dparse(t.confirm_date); (txByDay[cd] = txByDay[cd] || []).push(t); });
      var byDate = {}, prevMv = 0;
      for (var cur = tlStart; cur <= anchor; cur++) {
        (txByDay[cur] || []).forEach(function (t) { replayStep(st, t); });
        var mv = 0, dayCf = 0, invCf = 0;
        if (balanceBased) {
          for (var bi = 0; bi < priceSeries.length; bi++) { if (priceSeries[bi][0] <= cur) mv = priceSeries[bi][1]; else break; }
          dayCf = bFlowBy[cur] || 0; invCf = -dayCf;
        } else {
          var pval = latestOnOrBefore(priceSeries, cur)[1];
          if (pval === null || pval === undefined) pval = st.shares > 0 ? st.cost / st.shares : 0;
          mv = st.shares * pval;
          dayCf = flowsBy[cur] || 0; invCf = invCfBy[cur] || 0;
        }
        byDate[cur] = { date: cur, mv: mv, cf: dayCf, inv_cf: invCf, gain: mv - prevMv - dayCf, shares: st.shares };
        prevMv = mv;
      }
      var anchorRec = byDate[anchor], baseRec = byDate[baseline];
      var baseMv = baseRec ? baseRec.mv : 0, mvEnd = anchorRec.mv;
      var window = [];
      for (var wd = baseline + 1; wd <= anchor; wd++) window.push(byDate[wd]);
      var periodGain = window.reduce(function (a, r) { return a + r.gain; }, 0);
      var netInvestedAll = Object.keys(byDate).map(Number).reduce(function (a, k) { return a + byDate[k].cf; }, 0);

      var shares, costTotal, avgCost, realizedPnl, divIncome, floatPnl, totalPnl, reconcileDiff, cfsForXirr;
      if (balanceBased) {
        shares = mvEnd !== 0 ? 1 : 0; costTotal = netInvestedAll; avgCost = 0; realizedPnl = 0; divIncome = 0;
        floatPnl = mvEnd - netInvestedAll; totalPnl = floatPnl; reconcileDiff = 0;
        cfsForXirr = Object.keys(bFlowBy).map(Number).sort(function (a, b) { return a - b; })
          .filter(function (cd) { return bFlowBy[cd] !== 0; }).map(function (cd) { return [fromDayNum(cd), -bFlowBy[cd]]; });
      } else {
        shares = st.shares; costTotal = st.cost; avgCost = shares > 0 ? costTotal / shares : 0;
        realizedPnl = st.realized; divIncome = st.div;
        floatPnl = mvEnd - costTotal; totalPnl = floatPnl + realizedPnl + divIncome;
        reconcileDiff = (mvEnd - netInvestedAll) - totalPnl;
        if (Math.abs(reconcileDiff) < 1e-6) reconcileDiff = 0;
        cfsForXirr = [];
        tList.forEach(function (t) {
          var cf = -txFlowIntoPortfolio(t);
          if (!t.is_transfer && Math.abs(cf) > 1e-12) cfsForXirr.push([t.confirm_date, cf]);
        });
      }

      var xirrCfs = cfsForXirr.filter(function (c) { return Math.abs(c[1]) > 1e-12; });
      if (mvEnd > 0) xirrCfs.push([anchorIso, mvEnd]);
      var xv = xirr(xirrCfs);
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
        var lbs = bList.map(function (b) { return dparse(b.snapshot_date); }).filter(function (d) { return d <= anchor; });
        priceDateStr = lbs.length ? fromDayNum(Math.max.apply(null, lbs)) : null;
      }

      var running = 0, cleanSeries = window.map(function (r) {
        running += r.gain;
        return { date: fromDayNum(r.date), mv: r2(r.mv), gain: r2(r.gain), cum_gain: r2(running) };
      });
      var inTransit = rawTxs.filter(function (t) { return t.status === "pending" && t.side === "BUY"; })
        .reduce(function (a, t) { return a + Number(t.amount || t.net_amount || 0); }, 0);
      var accName = "未指定账户";
      (data.accounts || []).forEach(function (a) { if (Number(a.id) === aid) accName = a.name; });

      positions.push({
        key: iid + ":" + aid, instrument_id: iid, account_id: aid, account_name: aid ? accName : "未指定账户",
        name: inst.name || "", asset_type: inst.asset_type || "", unit_kind: unitKind,
        manager_org: inst.manager_org || "", channel_org: inst.channel_org || "",
        share_code: inst.share_code || "", fund_code: inst.fund_code || "", reg_code: inst.reg_code || "",
        risk_level: inst.risk_level || "", term_text: inst.term_text || "",
        shares: Math.round(shares * 1e6) / 1e6, avg_cost: r6(avgCost), cost_total: r2(costTotal),
        current_price: curPrice !== null ? r6(curPrice) : null, price_date: priceDateStr,
        market_value: r2(mvEnd), in_transit: r2(inTransit), float_pnl: r2(floatPnl),
        float_pnl_pct: pnlPct !== null ? r4(pnlPct) : null, realized_pnl: r2(realizedPnl), dividend_income: r2(divIncome),
        total_pnl: r2(totalPnl), net_invested: r2(netInvestedAll), period_gain: r2(periodGain),
        dietz_pct: dv !== null ? r4(dv * 100) : null, xirr_pct: xv !== null ? r4(xv * 100) : null,
        reconcile_diff: r6(reconcileDiff), series: cleanSeries,
      });
    });

    var exact = exactDailyTimeline(instruments, txsAll, balsAll, baseline, anchor, groupsMap);
    var comboSeries = [], running = 0;
    exact.forEach(function (r) {
      if (dparse(r.date) > baseline) {
        running += r.gain;
        comboSeries.push({ date: r.date, mv: r2(r.mv), gain: r2(r.gain), cum_gain: r2(running) });
      }
    });

    function sumP(field) { return positions.reduce(function (a, p) { return a + Number(p[field] || 0); }, 0); }
    var totalMv = sumP("market_value"), totalInTransit = sumP("in_transit");
    var baseMvTotal = exact.length ? exact[0].mv : 0;
    var periodCfTotal = exact.filter(function (r) { return dparse(r.date) > baseline; }).reduce(function (a, r) { return a + r.cf; }, 0);
    var periodGainTotal = exact.filter(function (r) { return dparse(r.date) > baseline; }).reduce(function (a, r) { return a + r.gain; }, 0);
    var netInvestedTotal = sumP("net_invested");

    var allCfs = {};
    txsAll.forEach(function (t) {
      if ((t.status || "confirmed") !== "confirmed" || t.is_transfer) return;
      var inst = instruments[String(t.instrument_id)];
      if (inst && isBalanceBased(inst)) return;
      var cd = dparse(t.confirm_date);
      allCfs[cd] = (allCfs[cd] || 0) + (-txFlowIntoPortfolio(t));
    });
    balsAll.forEach(function (b) {
      var inst = instruments[String(b.instrument_id)];
      if (!inst || !isBalanceBased(inst)) return;
      var fl = Number(b.flow_amount || 0);
      if (fl) { var bd = dparse(b.snapshot_date); allCfs[bd] = (allCfs[bd] || 0) - fl; }
    });
    var cxCfs = Object.keys(allCfs).map(Number).sort(function (a, b) { return a - b; })
      .filter(function (k) { return Math.abs(allCfs[k]) > 1e-9; }).map(function (k) { return [fromDayNum(k), allCfs[k]]; });
    if (totalMv > 0) cxCfs.push([anchorIso, totalMv]);
    var cx = xirr(cxCfs);
    var cdFlows = exact.filter(function (r) { return dparse(r.date) > baseline && Math.abs(r.cf) > 1e-12; })
      .map(function (r) { return [Math.max(0, Math.min(periodDays, dparse(r.date) - baseline)), r.cf]; });
    var cdietz = modifiedDietz(baseMvTotal, totalMv, cdFlows, periodDays, false);

    var byAt = {}, byCh = {};
    positions.forEach(function (p) {
      if (p.market_value <= 0 && p.shares <= 0 && p.in_transit <= 0) return;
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

    return {
      anchor_date: anchorIso, start_date: startIso,
      totals: {
        confirmed_market_value: r2(totalMv), in_transit: r2(totalInTransit), total_assets: r2(totalMv + totalInTransit),
        cost_total: r2(sumP("cost_total")), float_pnl: r2(sumP("float_pnl")), realized_pnl: r2(sumP("realized_pnl")),
        dividend_income: r2(sumP("dividend_income")), total_pnl: r2(sumP("total_pnl")), net_invested: r2(netInvestedTotal),
        period_gain: r2(periodGainTotal),
        period_dietz_pct: cdietz !== null ? r4(cdietz * 100) : null,
        period_xirr_pct: cx !== null ? r4(cx * 100) : null,
        reconcile_diff: r6((totalMv - netInvestedTotal) - sumP("total_pnl")),
        holding_count: positions.filter(function (p) { return p.market_value > 0 || p.in_transit > 0; }).length,
      },
      positions: positions, series: comboSeries,
      by_asset_type: Object.keys(byAt).map(function (k) { return byAt[k]; }).sort(function (a, b) { return b.market_value - a.market_value; }),
      by_channel: Object.keys(byCh).map(function (k) { return byCh[k]; }).sort(function (a, b) { return b.market_value - a.market_value; }),
    };
  }

  function compareOp(value, op, threshold) {
    if (value === null || value === undefined) return false;
    var th = Number(threshold || 0);
    if (op === "gt") return value > th;
    if (op === "gte") return value >= th;
    if (op === "lt") return value < th;
    if (op === "lte") return value <= th;
    if (op === "eq") return Math.abs(value - th) < 1e-9;
    return false;
  }

  function evaluateRules(data, pres, nowIso) {
    var nowStr = (nowIso || nowLocalIso()).replace("T", " ").slice(0, 19);
    var nowMs = Date.parse(nowStr.replace(" ", "T") + "Z");
    var instMap = {};
    (data.instruments || []).forEach(function (i) { instMap[String(i.id)] = i; });
    var mCache = {};
    (data.instruments || []).forEach(function (i) { mCache[String(i.id)] = computeInstrumentMetrics(i, pres.anchor_date); });
    var posByInst = {}, qByInst = {};
    (pres.positions || []).forEach(function (p) { (posByInst[String(p.instrument_id)] = posByInst[String(p.instrument_id)] || []).push(p); });
    (data.quotas || []).forEach(function (q) { (qByInst[String(q.instrument_id)] = qByInst[String(q.instrument_id)] || []).push(q); });

    var out = [];
    (data.rules || []).forEach(function (r) {
      if (r.enabled === false) return;
      var metric = r.metric, op = r.operator || "gte", th = r.threshold;
      var targets = (data.instruments || []).filter(function (i) {
        return r.instrument_id === null || r.instrument_id === undefined || r.instrument_id === "" || String(i.id) === String(r.instrument_id);
      });
      if (metric === "quota_status_ok" || metric === "quota_amount_gte") {
        targets.forEach(function (inst) {
          var qs = (qByInst[String(inst.id)] || []).filter(function (q) { return !r.channel || q.channel === r.channel; });
          var latestByCh = {};
          qs.slice().sort(function (a, b) { return String(a.captured_at).localeCompare(String(b.captured_at)); })
            .forEach(function (q) { latestByCh[q.channel] = q; });
          Object.keys(latestByCh).forEach(function (ch) {
            var q = latestByCh[ch];
            var capMs = Date.parse(String(q.captured_at).replace(" ", "T").slice(0, 19) + "Z");
            var ageMin = (nowMs - capMs) / 60000;
            if (ageMin > Number(q.ttl_minutes || 60)) return;
            var hit, val;
            if (metric === "quota_status_ok") {
              var ok = q.status === "ample" || q.status === "available";
              val = ok ? 1 : 0;
              hit = (op === "eq" && val === ((th === null || th === undefined || th >= 0.5) ? 1 : 0)) || ((op === "gte" || op === "gt") && ok);
            } else {
              val = Number(q.quota_amount || 0); hit = compareOp(val, op, th);
            }
            if (hit) out.push({
              rule_id: r.id, dedup_suffix: "inst:" + inst.id + ":ch:" + ch, category: "quota", severity: "warning",
              title: "额度条件触发：" + inst.name.slice(0, 24),
              message: inst.name + " 在渠道「" + ch + "」的额度快照显示 " + q.status + "，快照金额=" + (q.quota_amount !== null ? q.quota_amount : "未披露具体金额") + "，采集于 " + String(q.captured_at).slice(0, 19).replace("T", " ") + "（在有效期内）。",
              metric_value: val,
            });
          });
        });
        return;
      }
      targets.forEach(function (inst) {
        var m = mCache[String(inst.id)], val = null;
        if (["wanshou", "yield7d_pct", "wanshou_avg7_chg_pct", "zero_days_7d", "zero_days_month"].indexOf(metric) >= 0) val = m[metric];
        else if (metric === "nav_stale_days") val = m.stale_days;
        else if (metric === "nav_change_pct" || metric === "drawdown_60d_pct") val = m[metric];
        else if (metric === "holding_pnl_pct") {
          var ps = (posByInst[String(inst.id)] || []).find(function (p) { return p.float_pnl_pct !== null; });
          val = ps ? ps.float_pnl_pct : null;
        }
        if (val !== undefined && val !== null && compareOp(val, op, th)) {
          out.push({
            rule_id: r.id, dedup_suffix: "inst:" + inst.id + ":" + metric, category: metric === "nav_stale_days" ? "data_health" : "price",
            severity: metric === "nav_stale_days" ? "info" : "warning", title: "指标规则触发：" + inst.name.slice(0, 20),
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
    computeInstrumentMetrics: computeInstrumentMetrics, computePortfolio: computePortfolio,
    evaluateRules: evaluateRules, parsePasteText: parsePasteText,
  };
});
