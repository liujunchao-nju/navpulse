"""纯账本/组合/指标/规则计算（无数据库依赖），与前端 domain.js 同构保持数值一致。

核心口径：
- 余额型资产（货币/万份收益现金管理/定期/活期）市值由“确认流水 + 用户手工快照”按日按账户重放，
  不依赖预先落库的自动快照，因此增删改流水天然实时一致；
- 内部划转 is_transfer 只影响资本流（防止搬家虚增盈亏），不影响外部钱包现金流（用于 XIRR）；
- 所有持仓重放严格截断在 anchor_date 及以前；
- 展示用日收益采用分位差对齐，保证 sum(series.gain) 与区间收益分位一致。
"""
from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any

from .. import quant_core as qc

BALANCE_UNIT_KINDS = {"income", "balance"}


def dparse(v: str | date) -> date:
    if isinstance(v, date):
        return v
    return date.fromisoformat(str(v)[:10])


def is_balance_based(inst: dict) -> bool:
    uk = inst.get("unit_kind") or ""
    if uk in BALANCE_UNIT_KINDS:
        return True
    if uk in ("nav", "market"):
        return False
    return inst.get("asset_type") in ("money_fund", "fixed_deposit", "demand_deposit", "reverse_repo")


def latest_on_or_before(points: list[tuple[date, float]], day: date) -> tuple[date | None, float | None]:
    val_date, val = None, None
    for dt, v in points:
        if dt <= day:
            val_date, val = dt, v
        else:
            break
    return val_date, val


def replay_step(shares: float, cost: float, realized: float, div: float, t: dict) -> tuple[float, float, float, float]:
    """展示层容错重放：若遇历史超卖数据，按可用持仓上限卖出并继续，避免整页接口 500。

    写入端（ledger/api.js）在入库前已严格拒绝超卖，本容错仅保护只读展示。
    """
    side = t["side"]
    sh = float(t.get("shares") or 0.0)
    net = float(t.get("net_amount") or 0.0)
    if side == "BUY":
        return shares + sh, cost + net, realized, div
    if side == "SELL":
        actual_sh = sh if (sh - shares) <= 1e-6 else max(0.0, shares)
        if actual_sh >= shares - 1e-6:
            # 超卖按全部清仓处理
            pass
        avg = (cost / shares) if shares > 0 else 0.0
        # 若发生超卖截断，net 按实际可卖比例折算
        ratio = (actual_sh / sh) if sh > 0 else 0.0
        effective_net = net * ratio if actual_sh < sh - 1e-6 else net
        realized += effective_net - avg * actual_sh
        shares -= actual_sh
        cost -= avg * actual_sh
        if shares <= 1e-9:
            shares, cost = 0.0, 0.0
        return shares, cost, realized, div
    if side == "DIVIDEND":
        return shares, cost, realized, div + net
    raise ValueError(f"unsupported side {side}")


def tx_flow_for_gain(t: dict) -> float:
    """账户资本流（含内部划转本金净额），用于收益归属与市值恒等式。"""
    net = float(t.get("net_amount") or 0.0)
    if t["side"] == "BUY":
        return net
    if t["side"] in ("SELL", "DIVIDEND"):
        return -net
    return 0.0


def tx_flow_into_portfolio(t: dict) -> float:
    """外部钱包资本流（不含内部划转），正数=流入组合，负数=流出组合到投资者。"""
    if t.get("is_transfer"):
        return 0.0
    return tx_flow_for_gain(t)


def investor_cf(t: dict) -> float:
    """投资者视角现金流：负数=投资者掏钱申购，正数=赎回/分红流入投资者口袋。"""
    return -tx_flow_into_portfolio(t)


def sorted_confirmed_tx(txs: list[dict]) -> list[dict]:
    out = [t for t in txs if t.get("status", "confirmed") == "confirmed"]
    out.sort(key=lambda t: (dparse(t["confirm_date"]), str(t["id"])))
    return out


def balance_tx_amt(t: dict) -> float:
    v = t.get("amount")
    return float(v if v is not None else (t.get("net_amount") or 0.0))


def compute_instrument_metrics(inst: dict, anchor: date) -> dict:
    out: dict[str, Any] = {"as_of": None, "stale_days": None}
    inc = inst.get("income_map") or {}
    pm = inst.get("price_map") or {}
    is_inc = is_balance_based(inst) and bool(inc)

    if is_inc:
        dates = sorted(dparse(k) for k, v in inc.items() if v.get("wanshou") is not None)
        series = [(dt, float(inc[dt.isoformat()]["wanshou"])) for dt in dates]
        out["as_of"] = dates[-1].isoformat() if dates else None
        out["stale_days"] = (anchor - dates[-1]).days if dates else None
        out["wanshou"] = series[-1][1] if series else None
        last_inc = inc[dates[-1].isoformat()] if dates else {}
        out["yield7d_pct"] = last_inc.get("yield7d_pct")
        last7 = [v for _, v in series[-7:]]
        prev7 = [v for _, v in series[-14:-7]]
        out["avg7_wanshou"] = round(sum(last7) / len(last7), 6) if last7 else None
        out["avg14_wanshou"] = round(sum(v for _, v in series[-14:]) / min(14, len(series)), 6) if series else None
        if len(last7) == 7 and sum(last7) / 7 != 0:
            out["calc_yield7d_compound_pct"] = round(qc.wanshou_to_7d_annualized_pct(last7), 6)
            if out["yield7d_pct"] is not None:
                out["yield7d_official_minus_calc_bp"] = round((out["yield7d_pct"] - out["calc_yield7d_compound_pct"]) * 100.0, 3)
        if len(last7) == 7 and len(prev7) == 7:
            p_avg = sum(prev7) / 7
            l_avg = sum(last7) / 7
            if p_avg > 0:
                out["wanshou_avg7_chg_pct"] = round((l_avg / p_avg - 1) * 100.0, 4)
        z, neg = qc.month_zero_and_negative_days(series, anchor.strftime("%Y-%m"))
        out["zero_days_month"] = z
        out["negative_days_month"] = neg
        out["zero_days_7d"] = sum(1 for _, v in series[-7:] if abs(v) < 1e-12) if series else 0
        return out

    points = sorted((dparse(k), float(v)) for k, v in pm.items() if v is not None)
    out["as_of"] = points[-1][0].isoformat() if points else None
    out["stale_days"] = (anchor - points[-1][0]).days if points else None
    out["unit_nav"] = points[-1][1] if points else None
    if len(points) >= 2 and points[-2][1] > 0:
        out["nav_change_pct"] = round((points[-1][1] / points[-2][1] - 1) * 100.0, 6)
    for label, ndays in (("7d", 7), ("30d", 30)):
        cutoff = anchor - timedelta(days=ndays)
        base = None
        for dt, v in points:
            if dt <= cutoff:
                base = (dt, v)
        if base is not None and points and points[-1][0] > base[0]:
            actual_days = (points[-1][0] - base[0]).days
            out[f"chg_{label}_pct"] = round((points[-1][1] / base[1] - 1) * 100.0, 4)
            ann = qc.simple_annualized_pct(base[1], points[-1][1], actual_days, 365)
            out[f"ann_{label}_simple_pct"] = round(ann, 4) if ann is not None else None
    last60 = points[-60:]
    out["drawdown_60d_pct"] = round(qc.max_drawdown_pct(last60), 4) if len(last60) >= 2 else 0.0
    return out


def _daily_timeline_for_group(inst: dict, t_list: list[dict], b_list: list[dict], timeline_start: date, anchor: date, balance_based: bool):
    flows_by_day: dict[date, float] = {}
    cf_ext_by_day: dict[date, float] = {}
    tx_by_day: dict[date, list[dict]] = {}
    for t in t_list:
        cd = dparse(t["confirm_date"])
        tx_by_day.setdefault(cd, []).append(t)
        flows_by_day[cd] = flows_by_day.get(cd, 0.0) + (tx_flow_for_gain(t) if not balance_based else 0.0)
        cf_ext_by_day[cd] = cf_ext_by_day.get(cd, 0.0) + (tx_flow_into_portfolio(t) if not balance_based else 0.0)

    manual_by_day: dict[date, dict] = {}
    b_flow_by_day: dict[date, float] = {}
    if balance_based:
        for b in sorted(b_list, key=lambda x: int(x.get("id") or 0)):
            bd = dparse(b["snapshot_date"])
            manual_by_day[bd] = b  # 同日多条取靠后/ID 最大一条
            b_flow_by_day[bd] = b_flow_by_day.get(bd, 0.0) + float(b.get("flow_amount") or 0.0)

    # 预构造价格序列（份额型）
    pm = {dparse(k): float(v) for k, v in (inst.get("price_map") or {}).items() if v is not None}
    if not balance_based:
        for t in t_list:
            cd = dparse(t["confirm_date"])
            if t.get("nav") and cd not in pm:
                pm[cd] = float(t["nav"])
    price_series = sorted(pm.items())

    # 初始状态放到 timeline_start 前一日
    sh, ct, rp, dv = 0.0, 0.0, 0.0, 0.0
    bal = 0.0
    pre_cur = timeline_start - timedelta(days=1)
    for t in tx_by_day.get(pre_cur, []):
        sh, ct, rp, dv = replay_step(sh, ct, rp, dv, t)
    if balance_based and manual_by_day.get(pre_cur) is not None:
        bal = float(manual_by_day[pre_cur]["balance"])

    income_map = inst.get("income_map") or {}
    is_income_uk = (inst.get("unit_kind") or "") == "income"
    records = []
    prev_mv = 0.0
    cur = timeline_start
    while cur <= anchor:
        day_txs = tx_by_day.get(cur, [])
        if balance_based:
            bal_before_tx = bal
            day_tx_bal_delta = 0.0
            day_tx_principal_cf = 0.0
            for t in day_txs:
                amt = balance_tx_amt(t)
                if t["side"] == "BUY":
                    day_tx_bal_delta += amt
                    day_tx_principal_cf += amt
                elif t["side"] == "SELL":
                    day_tx_bal_delta -= amt
                    day_tx_principal_cf -= amt
                elif t["side"] == "DIVIDEND":
                    day_tx_bal_delta += amt
            bal_after_tx = bal + day_tx_bal_delta
            m = manual_by_day.get(cur)
            if m is not None:
                bal = float(m["balance"])
                day_cf = day_tx_principal_cf + (bal - bal_after_tx)
            else:
                bal = bal_after_tx
                day_cf = day_tx_principal_cf
            day_cf_ext = day_cf
            mv = bal
            gain = mv - prev_mv - day_cf
        else:
            for t in day_txs:
                sh, ct, rp, dv = replay_step(sh, ct, rp, dv, t)
            _, pval = latest_on_or_before(price_series, cur)
            if pval is None:
                pval = (ct / sh) if sh > 0 else 0.0
            mv = sh * pval
            day_cf = sum(tx_flow_for_gain(t) for t in day_txs)
            day_cf_ext = sum(tx_flow_into_portfolio(t) for t in day_txs)
            gain = mv - prev_mv - day_cf
        records.append({"date": cur, "mv": mv, "cf": day_cf, "cf_ext": day_cf_ext, "gain": gain})
        prev_mv = mv
        cur += timedelta(days=1)
    return records


def _yesterday_summary(positions: list[dict], pos_daily_info: dict, anchor: date) -> dict:
    """昨日收益严格按目标昨日日期取数（净值归属日==昨日才计入昨日合计），最近一期收益另列供参考。"""
    expected_iso = (anchor - timedelta(days=1)).isoformat()
    items = []
    for p in positions:
        if p.get("currency", "CNY") != "CNY" or float(p.get("market_value") or 0.0) <= 0.01:
            continue
        info = pos_daily_info.get(p["key"], {})
        vd = info.get("val_date")
        if not vd:
            continue
        g = float(info.get("gain") or 0.0)
        up = bool(info.get("has_target"))
        tg = round(float(info.get("target_gain") or 0.0), 2) if up else None
        items.append({
            "key": p["key"], "instrument_id": p["instrument_id"], "name": p["name"],
            "unit_kind": p.get("unit_kind"), "account_name": p.get("account_name"),
            "target_date": expected_iso, "val_date": vd, "prev_val_date": info.get("prev_val_date"),
            "latest_gain": round(g, 2), "target_gain": tg, "span_days": int(info.get("span_days") or 1),
            "is_updated_to_yesterday": up, "has_target_data": up,
            "market_value": round(float(p.get("market_value") or 0.0), 2),
        })
    items.sort(key=lambda x: (0 if x["is_updated_to_yesterday"] else 1, x["val_date"], x["name"]), reverse=False)
    settled = sum(x["target_gain"] for x in items if x["target_gain"] is not None)
    total_latest = sum(x["latest_gain"] for x in items)
    up_cnt = sum(1 for x in items if x["is_updated_to_yesterday"])
    return {
        "expected_date": expected_iso,
        "target_date": expected_iso,
        "yesterday_settled_gain": round(settled, 2),
        "latest_gain_total": round(total_latest, 2),
        "updated_count": up_cnt,
        "stale_count": len(items) - up_cnt,
        "total_count": len(items),
        "items": items,
    }


def compute_portfolio(data: dict) -> dict:
    anchor = dparse(data["anchor_date"])
    start = dparse(data["start_date"])
    if start > anchor:
        raise ValueError("start_date 不能晚于 anchor_date")
    baseline_day = start - timedelta(days=1)
    period_days = (anchor - baseline_day).days

    instruments = {str(i["id"]): i for i in data.get("instruments", [])}
    # 锚点截断：未来确认的交易不计入，pending 按 order_date <= anchor 判断
    txs_all = []
    for t in (data.get("transactions") or []):
        if t.get("status") == "cancelled":
            continue
        if t.get("status") == "confirmed":
            if not t.get("confirm_date") or dparse(t["confirm_date"]) > anchor:
                continue
        else:
            if t.get("order_date") and dparse(t["order_date"]) > anchor:
                continue
        txs_all.append(t)
    bals_all = [b for b in (data.get("balances") or []) if dparse(b["snapshot_date"]) <= anchor]

    groups: dict[tuple[str, int], list[dict]] = {}
    for t in txs_all:
        iid = str(t["instrument_id"])
        if iid not in instruments:
            continue
        aid = int(t["account_id"] or 0)
        groups.setdefault((iid, aid), []).append(t)
    for b in bals_all:
        iid = str(b["instrument_id"])
        if iid not in instruments:
            continue
        inst = instruments[iid]
        if is_balance_based(inst):
            aid = int(b.get("account_id") or 0)
            groups.setdefault((iid, aid), [])

    positions: list[dict] = []
    pos_daily_info: dict[str, dict] = {}
    for (iid, aid), raw_txs in sorted(groups.items(), key=lambda kv: (str(kv[0][0]), kv[0][1])):
        inst = instruments[iid]
        currency = inst.get("currency") or "CNY"
        unit_kind = inst.get("unit_kind") or "nav"
        balance_based = is_balance_based(inst)
        t_list = sorted_confirmed_tx(raw_txs)
        b_list = [b for b in bals_all if str(b["instrument_id"]) == iid and int(b.get("account_id") or 0) == aid]

        act_dates = [dparse(t["confirm_date"]) for t in t_list] + [dparse(b["snapshot_date"]) for b in b_list]
        first_day = min(act_dates) if act_dates else baseline_day
        timeline_start = min(first_day, baseline_day)

        daily_records = _daily_timeline_for_group(inst, t_list, b_list, timeline_start, anchor, balance_based)
        by_date = {r["date"]: r for r in daily_records}
        anchor_rec = by_date[anchor]
        base_rec = by_date.get(baseline_day)
        base_mv = base_rec["mv"] if base_rec else 0.0
        mv_end = anchor_rec["mv"]

        window = [r for r in daily_records if baseline_day < r["date"] <= anchor]
        period_gain = sum(r["gain"] for r in window)
        period_external_flow = sum(r["cf_ext"] for r in window)
        net_invested_all = sum(r["cf"] for r in daily_records)

        has_oversell = False
        if balance_based:
            shares = 1.0 if abs(mv_end) > 1e-12 else 0.0
            cost_total = net_invested_all
            avg_cost = 0.0
            realized_pnl = 0.0
            div_income = round(sum(balance_tx_amt(t) for t in t_list if t["side"] == "DIVIDEND"), 4)
            float_pnl = mv_end - cost_total
            total_pnl = float_pnl
            reconcile_diff = 0.0
            # 全周期投资者现金流：-cf_ext（正 cf_ext 为投入）
            cfs_for_xirr = [(r["date"], -r["cf_ext"]) for r in daily_records if abs(r["cf_ext"]) > 1e-12]
            period_xirr_cfs = []
            if base_mv > 0:
                period_xirr_cfs.append((baseline_day, -base_mv))
            for r in window:
                if abs(r["cf_ext"]) > 1e-12:
                    period_xirr_cfs.append((r["date"], -r["cf_ext"]))
            if mv_end > 0:
                period_xirr_cfs.append((anchor, mv_end))
        else:
            # 用 Qoder quant_core.replay_positions 复核终值（对合法账本严格精确）
            rp_in = [{
                "id": t["id"], "asset_id": iid, "side": t["side"], "status": t.get("status", "confirmed"),
                "confirm_date": dparse(t["confirm_date"]), "shares": float(t.get("shares") or 0.0),
                "net_amount": float(t.get("net_amount") or 0.0),
            } for t in t_list]
            try:
                rp_map = qc.replay_positions(rp_in)
                rp = rp_map.get(iid, {"shares": 0.0, "cost_total": 0.0, "avg_cost": 0.0, "realized_pnl": 0.0, "dividend_income": 0.0})
            except ValueError:
                # 历史异常超卖数据兜底用容错重放终态
                st_sh = anchor_rec and daily_records[-1]
                sh_end = 0.0
                c_end = 0.0
                rp_end = 0.0
                dv_end = 0.0
                for t in t_list:
                    sh_end, c_end, rp_end, dv_end = replay_step(sh_end, c_end, rp_end, dv_end, t)
                rp = {"shares": sh_end, "cost_total": c_end, "avg_cost": (c_end / sh_end if sh_end > 0 else 0.0), "realized_pnl": rp_end, "dividend_income": dv_end}
                has_oversell = True
            shares, cost_total, avg_cost = rp["shares"], rp["cost_total"], rp["avg_cost"]
            realized_pnl, div_income = rp["realized_pnl"], rp["dividend_income"]
            float_pnl = mv_end - cost_total
            total_pnl = float_pnl + realized_pnl + div_income
            reconcile_diff = (mv_end - net_invested_all) - total_pnl
            if abs(reconcile_diff) < 1e-6:
                reconcile_diff = 0.0
            cfs_for_xirr = [(dparse(t["confirm_date"]), investor_cf(t)) for t in t_list if not t.get("is_transfer") and abs(investor_cf(t)) > 1e-12]
            period_xirr_cfs = ([(baseline_day, -base_mv)] if base_mv > 0 else []) + [(r["date"], -r["cf_ext"]) for r in window if abs(r["cf_ext"]) > 1e-12] + ([(anchor, mv_end)] if mv_end > 0 else [])

        cfs_for_xirr_with_end = (cfs_for_xirr + [(anchor, mv_end)]) if mv_end > 0 else cfs_for_xirr

        xv = qc.xirr(cfs_for_xirr_with_end)
        xirr_pct = round(xv * 100.0, 4) if xv is not None else None
        pxv = qc.xirr(period_xirr_cfs)
        period_xirr_pct = round(pxv * 100.0, 4) if pxv is not None else None

        dietz_flows = [(max(0, min(period_days, (r["date"] - baseline_day).days)), r["cf"]) for r in window if abs(r["cf"]) > 1e-12]
        dietz_val = qc.modified_dietz(base_mv, mv_end, dietz_flows, period_days, annualize=False)
        dietz_pct = round(dietz_val * 100.0, 4) if dietz_val is not None else None
        pnl_pct = (float_pnl / cost_total * 100.0) if cost_total > 1e-9 else None

        # 当前价格与价格归属日
        cur_price: float | None = None
        price_date_str: str | None = None
        if not balance_based:
            # 直接从完整已知价格序列（含确认净值兜底点）获取当前估值价与归属日：
            pm_all = {dparse(k): float(v) for k, v in (inst.get("price_map") or {}).items() if v is not None}
            for t in t_list:
                cd = dparse(t["confirm_date"])
                if t.get("nav") and cd not in pm_all:
                    pm_all[cd] = float(t["nav"])
            pd_dt, pv = latest_on_or_before(sorted(pm_all.items()), anchor)
            cur_price = round(float(pv if pv is not None else (cost_total / shares if shares > 0 else 0.0)), 8)
            price_date_str = pd_dt.isoformat() if pd_dt else None
        else:
            latest_bd = max((dparse(b["snapshot_date"]) for b in b_list), default=None)
            price_date_str = (latest_bd.isoformat() if latest_bd else (t_list[-1]["confirm_date"] if t_list else None))

        # 分位差伸缩对齐每日展示收益
        running_raw = 0.0
        prev_cum_r = 0.0
        clean_series = []
        for r in window:
            running_raw += r["gain"]
            cum_r = round(running_raw, 2)
            g_r = round(cum_r - prev_cum_r, 2)
            prev_cum_r = cum_r
            clean_series.append({"date": r["date"].isoformat(), "mv": round(r["mv"], 2), "gain": g_r, "cum_gain": cum_r})

        pending_txs = [t for t in raw_txs if t.get("status") == "pending" and t.get("side") == "BUY" and dparse(t["order_date"]) <= anchor]
        in_transit = sum(float(t.get("amount") or t.get("net_amount") or 0.0) for t in pending_txs)

        acc_name = next((a.get("name") for a in data.get("accounts", []) if int(a["id"]) == aid), "未指定账户")
        # 最近一期真实估值数据日期与当日收益（用于昨日收益看板）
        if unit_kind == "income" and (inst.get("income_map") or {}):
            vd_list = sorted(dparse(k) for k, v in (inst.get("income_map") or {}).items() if v.get("wanshou") is not None and dparse(k) <= anchor)
        else:
            vd_list = sorted(dparse(k) for k, v in (inst.get("price_map") or {}).items() if v is not None and dparse(k) <= anchor)
        val_dt = vd_list[-1] if vd_list else None
        prev_val_dt = vd_list[-2] if len(vd_list) >= 2 else None
        vd_iso = val_dt.isoformat() if val_dt else price_date_str
        # 1) 最近一期已披露收益（单独展示，绝不混入昨日收益）
        if unit_kind == "income" and val_dt is not None:
            entry = (inst.get("income_map") or {}).get(val_dt.isoformat()) or {}
            wv = entry.get("wanshou")
            base_prin = sum(balance_tx_amt(t) for t in t_list if t["side"] == "BUY" and dparse(t["confirm_date"]) < val_dt) - \
                sum(balance_tx_amt(t) for t in t_list if t["side"] == "SELL" and dparse(t["confirm_date"]) < val_dt)
            base_prin = max(0.0, base_prin)
            gain_on_vd = round(base_prin * float(wv) / 10000.0, 6) if (wv is not None and base_prin > 0) else 0.0
        else:
            gain_on_vd = float(by_date[val_dt]["gain"]) if (val_dt is not None and val_dt in by_date) else 0.0

        # 2) 严格的“昨日目标日”收益：只有目标日确有官方净值/万份收益才计入，绝不拿今天的净值收益冒充昨日
        target_dt = anchor - timedelta(days=1)
        has_target = False
        target_gain = 0.0
        span_days = 1
        if unit_kind == "income":
            t_entry = (inst.get("income_map") or {}).get(target_dt.isoformat()) or {}
            twv = t_entry.get("wanshou")
            if twv is not None:
                t_base = sum(balance_tx_amt(t) for t in t_list if t["side"] == "BUY" and dparse(t["confirm_date"]) < target_dt) - \
                    sum(balance_tx_amt(t) for t in t_list if t["side"] == "SELL" and dparse(t["confirm_date"]) < target_dt)
                target_gain = round(max(0.0, t_base) * float(twv) / 10000.0, 6)
                has_target = True
        else:
            pm_raw = inst.get("price_map") or {}
            if pm_raw.get(target_dt.isoformat()) is not None:
                prev_cands = [dparse(k) for k, v in pm_raw.items() if v is not None and dparse(k) < target_dt]
                if prev_cands:
                    span_days = max(1, (target_dt - max(prev_cands)).days)
                target_gain = float(by_date[target_dt]["gain"]) if target_dt in by_date else 0.0
                has_target = True
        pos_daily_info[f"{iid}:{aid}"] = {
            "val_date": vd_iso, "prev_val_date": prev_val_dt.isoformat() if prev_val_dt else None,
            "gain": gain_on_vd, "has_target": has_target, "target_gain": target_gain, "span_days": span_days,
        }
        positions.append({
            "key": f"{iid}:{aid}", "instrument_id": iid, "account_id": aid,
            "account_name": acc_name if aid else "未指定账户",
            "name": inst.get("name", ""), "asset_type": inst.get("asset_type", ""), "unit_kind": unit_kind,
            "currency": currency,
            "manager_org": inst.get("manager_org", ""), "channel_org": inst.get("channel_org", ""),
            "share_code": inst.get("share_code", ""), "fund_code": inst.get("fund_code", ""), "reg_code": inst.get("reg_code", ""),
            "risk_level": inst.get("risk_level", ""), "term_text": inst.get("term_text", ""),
            "shares": round(shares, 6), "avg_cost": round(avg_cost, 6), "cost_total": round(cost_total, 2),
            "current_price": cur_price, "price_date": price_date_str,
            "market_value": round(mv_end, 2), "in_transit": round(in_transit, 2),
            "float_pnl": round(float_pnl, 2), "float_pnl_pct": round(pnl_pct, 4) if pnl_pct is not None else None,
            "realized_pnl": round(realized_pnl, 2), "dividend_income": round(div_income, 2), "total_pnl": round(total_pnl, 2),
            "net_invested": round(net_invested_all, 2),
            "external_net_invested": round(sum(r["cf_ext"] for r in daily_records), 2),
            "period_external_flow": round(period_external_flow, 2),
            "period_gain": round(period_gain, 2), "period_xirr_pct": period_xirr_pct,
            "dietz_pct": dietz_pct, "xirr_pct": xirr_pct,
            "reconcile_diff": round(reconcile_diff, 6), "series": clean_series,
            "has_oversell_anomaly": has_oversell,
            "latest_gain": round(gain_on_vd, 2), "latest_gain_date": vd_iso,
        })

    # CNY 汇总口径：非 CNY 持仓单列，不与人民币按 1:1 直接相加
    cny_ids = {p["instrument_id"] for p in positions if p["currency"] == "CNY"}
    cny_positions = [p for p in positions if p["currency"] == "CNY"]
    exact_daily = _compute_exact_daily(data, baseline_day, anchor, groups, instruments, only_ids=cny_ids)
    combo_series = []
    running_raw, prev_cum_r = 0.0, 0.0
    for rec in exact_daily:
        if baseline_day < rec["date"] <= anchor:
            running_raw += rec["gain"]
            cum_r = round(running_raw, 2)
            combo_series.append({"date": rec["date"].isoformat(), "mv": round(rec["mv"], 2), "gain": round(cum_r - prev_cum_r, 2), "cum_gain": cum_r})
            prev_cum_r = cum_r

    def ssum(field):
        return sum(p[field] for p in cny_positions)

    total_mv = ssum("market_value")
    total_in_transit = ssum("in_transit")
    net_invested_total = ssum("net_invested")
    period_external_total = sum(p["period_external_flow"] for p in cny_positions)
    period_gain_total = sum(r["gain"] for r in exact_daily if baseline_day < r["date"] <= anchor)
    base_mv_total = exact_daily[0]["mv"] if exact_daily else 0.0

    all_cfs: dict[date, float] = {}
    # 全周期组合 XIRR 采用非内部划转的外部投资者现金流：
    for t in txs_all:
        if t.get("status") != "confirmed" or t.get("is_transfer"):
            continue
        inst = instruments.get(str(t["instrument_id"]))
        if not inst or (inst.get("currency") or "CNY") != "CNY" or is_balance_based(inst):
            continue
        cd = dparse(t["confirm_date"])
        all_cfs[cd] = all_cfs.get(cd, 0.0) + investor_cf(t)
    for b in bals_all:
        inst = instruments.get(str(b["instrument_id"]))
        if not inst or (inst.get("currency") or "CNY") != "CNY" or not is_balance_based(inst):
            continue
        bd = dparse(b["snapshot_date"])
        fl = float(b.get("flow_amount") or 0.0)
        if fl:
            all_cfs[bd] = all_cfs.get(bd, 0.0) - fl
    combo_xirr_cfs = [(cd, v) for cd, v in sorted(all_cfs.items()) if abs(v) > 1e-9 and cd <= anchor]
    if total_mv > 0:
        combo_xirr_cfs.append((anchor, total_mv))
    combo_xirr = qc.xirr(combo_xirr_cfs)

    combo_dietz_flows = [(max(0, min(period_days, (r["date"] - baseline_day).days)), r["cf"]) for r in exact_daily if baseline_day < r["date"] <= anchor and abs(r["cf"]) > 1e-12]
    combo_dietz = qc.modified_dietz(base_mv_total, total_mv, combo_dietz_flows, period_days, annualize=False)

    # 组合区间 XIRR：期初市值视作期初资本 + 窗口内外部资本流 + 期末市值收回（与 JS 端逐组 cf_ext 汇总同口径）
    ext_by_day_cny: dict[date, float] = {}
    # 直接复用各 CNY 分组时间线里的 cf_ext（与 JS 端同口径）
    for (iid, aid) in groups.keys():
        inst = instruments[iid]
        if (inst.get("currency") or "CNY") != "CNY":
            continue
        t_list = sorted_confirmed_tx([t for t in txs_all if str(t["instrument_id"]) == iid and int(t.get("account_id") or 0) == aid])
        b_list = [b for b in bals_all if str(b["instrument_id"]) == iid and int(b.get("account_id") or 0) == aid]
        act = [dparse(t["confirm_date"]) for t in t_list] + [dparse(b["snapshot_date"]) for b in b_list]
        ts = min(min(act) if act else baseline_day, baseline_day)
        recs = _daily_timeline_for_group(inst, t_list, b_list, ts, anchor, is_balance_based(inst))
        for r in recs:
            if baseline_day < r["date"] <= anchor and abs(r["cf_ext"]) > 1e-12:
                ext_by_day_cny[r["date"]] = ext_by_day_cny.get(r["date"], 0.0) + r["cf_ext"]
    p_cfs = ([(baseline_day, -base_mv_total)] if base_mv_total > 0 else []) + [(dt, -v) for dt, v in sorted(ext_by_day_cny.items())] + ([(anchor, total_mv)] if total_mv > 0 else [])
    combo_pxirr = qc.xirr(p_cfs)

    other_ccy: dict[str, dict] = {}
    for p in positions:
        if p["currency"] != "CNY":
            e = other_ccy.setdefault(p["currency"], {"currency": p["currency"], "market_value": 0.0, "total_pnl": 0.0})
            e["market_value"] += p["market_value"]
            e["total_pnl"] += p["total_pnl"]
    for e in other_ccy.values():
        e["market_value"] = round(e["market_value"], 2)
        e["total_pnl"] = round(e["total_pnl"], 2)

    by_asset_type: dict[str, dict] = {}
    by_channel: dict[str, dict] = {}
    for p in positions:
        if not (p["market_value"] > 0 or p["shares"] > 1e-6 or p["in_transit"] > 0 or abs(p["period_gain"]) > 0.005):
            continue
        for bucket, k in ((by_asset_type, p["asset_type"]), (by_channel, p["channel_org"] or "未标渠道")):
            e = bucket.setdefault(k, {"key": k, "market_value": 0.0, "cost_total": 0.0, "period_gain": 0.0, "total_pnl": 0.0, "count": 0})
            e["market_value"] += p["market_value"]
            e["cost_total"] += p["cost_total"]
            e["period_gain"] += p["period_gain"]
            e["total_pnl"] += p["total_pnl"]
            e["count"] += 1
    for bucket in (by_asset_type, by_channel):
        for e in bucket.values():
            for k in ("market_value", "cost_total", "period_gain", "total_pnl"):
                e[k] = round(e[k], 2)

    return {
        "anchor_date": anchor.isoformat(),
        "start_date": start.isoformat(),
        "totals": {
            "confirmed_market_value": round(total_mv, 2),
            "in_transit": round(total_in_transit, 2),
            "total_assets": round(total_mv + total_in_transit, 2),
            "cost_total": round(ssum("cost_total"), 2),
            "float_pnl": round(ssum("float_pnl"), 2),
            "realized_pnl": round(ssum("realized_pnl"), 2),
            "dividend_income": round(ssum("dividend_income"), 2),
            "total_pnl": round(ssum("total_pnl"), 2),
            "net_invested": round(net_invested_total, 2),
            "period_external_flow": round(period_external_total, 2),
            "period_gain": round(period_gain_total, 2),
            "period_dietz_pct": round(combo_dietz * 100, 4) if combo_dietz is not None else None,
            "period_xirr_pct": round(combo_pxirr * 100, 4) if combo_pxirr is not None else None,
            "reconcile_diff": round((total_mv - net_invested_total) - ssum("total_pnl"), 6),
            "holding_count": sum(1 for p in cny_positions if p["market_value"] > 0 or p["in_transit"] > 0),
            "other_currencies": sorted(other_ccy.values(), key=lambda x: x["currency"]),
        },
        "positions": positions,
        "series": combo_series,
        "by_asset_type": sorted(by_asset_type.values(), key=lambda x: -x["market_value"]),
        "by_channel": sorted(by_channel.values(), key=lambda x: -x["market_value"]),
        "yesterday_summary": {**_yesterday_summary(positions, pos_daily_info, anchor),
                              "estimate_note": "万份收益型按估值日前净本金×官方万份收益估算，净值型按最新净值差计算；实际结息与费率以管理人确认为准"},
    }


def _compute_exact_daily(data: dict, baseline_day: date, anchor: date, groups: dict, instruments: dict, only_ids: set | None = None) -> list[dict]:
    day_count = (anchor - baseline_day).days
    dates = [baseline_day + timedelta(days=i) for i in range(day_count + 1)]
    mv_map = {dt: 0.0 for dt in dates}
    cf_map = {dt: 0.0 for dt in dates}
    raw_txs = data.get("transactions") or []
    raw_bals = [b for b in (data.get("balances") or []) if dparse(b["snapshot_date"]) <= anchor]

    for (iid, aid) in groups.keys():
        if only_ids is not None and iid not in only_ids:
            continue
        inst = instruments[iid]
        balance_based = is_balance_based(inst)
        t_list = sorted_confirmed_tx([t for t in raw_txs if str(t["instrument_id"]) == iid and int(t.get("account_id") or 0) == aid and t.get("status") == "confirmed" and t.get("confirm_date") and dparse(t["confirm_date"]) <= anchor])
        b_list = [b for b in raw_bals if str(b["instrument_id"]) == iid and int(b.get("account_id") or 0) == aid]
        act = [dparse(t["confirm_date"]) for t in t_list] + [dparse(b["snapshot_date"]) for b in b_list]
        ts = min(min(act) if act else baseline_day, baseline_day)
        recs = _daily_timeline_for_group(inst, t_list, b_list, ts, anchor, balance_based)
        for r in recs:
            if r["date"] in mv_map:
                mv_map[r["date"]] += r["mv"]
                cf_map[r["date"]] += (r["cf"] if r["date"] > baseline_day else 0.0)

    out = []
    prev_mv = 0.0
    for dt in dates:
        mv, cf = mv_map[dt], cf_map[dt]
        gain = 0.0 if dt == baseline_day else mv - prev_mv - cf
        out.append({"date": dt, "mv": mv, "cf": cf, "gain": gain})
        prev_mv = mv
    return out


def compare_op(value: float | None, operator: str, threshold: float | None) -> bool:
    if value is None:
        return False
    th = float(threshold or 0.0)
    if operator == "gt":
        return value > th
    if operator == "gte":
        return value >= th
    if operator == "lt":
        return value < th
    if operator == "lte":
        return value <= th
    if operator == "eq":
        return abs(value - th) < 1e-9
    return False


def evaluate_rules(data: dict, portfolio_result: dict) -> list[dict]:
    now_str = data.get("now") or datetime.now().isoformat(sep=" ", timespec="seconds")
    now_dt = datetime.fromisoformat(now_str.replace("T", " ")[:19])
    anchor = dparse(portfolio_result["anchor_date"])
    metrics_cache = {str(i["id"]): compute_instrument_metrics(i, anchor) for i in data.get("instruments", [])}
    pos_by_inst: dict[str, list[dict]] = {}
    for p in portfolio_result["positions"]:
        pos_by_inst.setdefault(str(p["instrument_id"]), []).append(p)
    quota_by_inst: dict[str, list[dict]] = {}
    for q in (data.get("quotas") or []):
        quota_by_inst.setdefault(str(q["instrument_id"]), []).append(q)

    triggered: list[dict] = []
    for r in (data.get("rules") or []):
        if not r.get("enabled", True):
            continue
        metric = r.get("metric")
        op = r.get("operator") or "gte"
        th = r.get("threshold")
        iid_filter = r.get("instrument_id")
        target_insts = [i for i in data.get("instruments", []) if iid_filter in (None, "", i["id"]) or (iid_filter is not None and str(i["id"]) == str(iid_filter))]

        if metric in ("quota_status_ok", "quota_amount_gte"):
            for inst in target_insts:
                qs = quota_by_inst.get(str(inst["id"]), [])
                if r.get("channel"):
                    qs = [q for q in qs if q["channel"] == r["channel"]]
                latest_by_ch: dict[str, dict] = {}
                for q in sorted(qs, key=lambda x: x["captured_at"]):
                    latest_by_ch[q["channel"]] = q
                for ch, q in latest_by_ch.items():
                    cap = datetime.fromisoformat(str(q["captured_at"]).replace("T", " ")[:19])
                    age_min = (now_dt - cap).total_seconds() / 60.0
                    if age_min > float(q.get("ttl_minutes") or 60):
                        continue  # 过期快照绝不触发
                    if metric == "quota_status_ok":
                        # 固定语义：有效期内出现可买状态即触发，不受阈值默认值干扰
                        if q["status"] not in ("ample", "available"):
                            continue
                        val = 1.0
                    else:
                        if q.get("quota_amount") is None:
                            continue  # 未披露具体金额不能当 0 比较
                        val = float(q["quota_amount"])
                        if not compare_op(val, op, th):
                            continue
                    trig_msg = (
                        f"{inst['name']} 在渠道「{ch}」的额度快照显示 {q['status']}，"
                        f"快照金额={q['quota_amount'] if q['quota_amount'] is not None else '未披露具体金额'}，"
                        f"采集于 {cap.strftime('%Y-%m-%d %H:%M:%S')}（未超过 {q.get('ttl_minutes', 60)} 分钟有效期）。"
                    )
                    triggered.append({
                        "rule_id": r["id"], "dedup_suffix": f"inst:{inst['id']}:ch:{ch}",
                        "title": f"额度条件触发：{inst['name'][:24]}", "message": trig_msg,
                        "severity": "warning", "category": "quota", "metric_value": val,
                    })
            continue

        if metric == "maturity_days":
            for inst in target_insts:
                md = (inst.get("meta") or {}).get("maturity_date")
                if not md:
                    continue
                days_left = (dparse(md) - anchor).days
                if compare_op(float(days_left), op, th):
                    triggered.append({
                        "rule_id": r["id"], "dedup_suffix": f"inst:{inst['id']}:maturity",
                        "title": f"到期倒计时：{inst['name'][:24]}",
                        "message": f"{inst['name']} 距记录到期日 {md} 还有 {days_left} 个自然日（以产品合同与实际开放期为准）。",
                        "severity": "info", "category": "maturity", "metric_value": days_left,
                    })
            continue

        for inst in target_insts:
            val = None
            m = metrics_cache[str(inst["id"])]
            if metric in ("wanshou", "yield7d_pct", "wanshou_avg7_chg_pct", "zero_days_7d", "zero_days_month"):
                val = m.get(metric)
            elif metric == "nav_stale_days":
                val = m.get("stale_days")
            elif metric in ("nav_change_pct", "drawdown_60d_pct"):
                val = m.get(metric)
            elif metric == "holding_pnl_pct":
                ps = pos_by_inst.get(str(inst["id"]), [])
                cp = next((p for p in ps if p["float_pnl_pct"] is not None), None)
                val = cp["float_pnl_pct"] if cp else None
            if val is not None and compare_op(val, op, th):
                as_of = m.get("as_of") or "无净值日期"
                triggered.append({
                    "rule_id": r["id"], "dedup_suffix": f"inst:{inst['id']}:{metric}",
                    "title": f"指标规则触发：{inst['name'][:20]}",
                    "message": f"{inst['name']} 的 {metric} 当前值={round(val, 4)}，满足 {op} {th}。数据归属/净值日期={as_of}（仅供客观观察，非买卖建议）。",
                    "severity": "warning" if metric != "nav_stale_days" else "info",
                    "category": "data_health" if metric == "nav_stale_days" else ("income" if any(s in metric for s in ("yield", "wanshou", "zero")) else "price"),
                    "metric_value": val,
                })
    return triggered
