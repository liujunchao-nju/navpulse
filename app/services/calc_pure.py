"""纯账本/组合/指标/规则计算（无数据库依赖），与前端 domain.js 同构保持数值一致。"""
from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any

from .. import quant_core as qc

BALANCE_UNIT_KINDS = {"income", "balance"}
EPS = 1e-9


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
    side = t["side"]
    sh = float(t.get("shares") or 0.0)
    net = float(t.get("net_amount") or 0.0)
    if side == "BUY":
        return shares + sh, cost + net, realized, div
    if side == "SELL":
        if sh - shares > 1e-6:
            raise ValueError(f"SELL shares {sh} exceed current holding {shares}")
        avg = cost / shares if shares > 0 else 0.0
        realized += net - avg * sh
        shares -= sh
        cost -= avg * sh
        if shares <= 1e-9:
            shares, cost = 0.0, 0.0
        return shares, cost, realized, div
    if side == "DIVIDEND":
        return shares, cost, realized, div + net
    raise ValueError(f"unsupported side {side}")


def tx_flow_into_portfolio(t: dict) -> float:
    """外部钱包现金流（不含内部划转），用于投资者视角 XIRR。"""
    if t.get("is_transfer"):
        return 0.0
    return tx_flow_for_gain(t)


def tx_flow_for_gain(t: dict) -> float:
    """账户资本流（含划转本金净额），用于收益归属与市值恒等式，防止内部搬家被误算成盈亏。"""
    net = float(t.get("net_amount") or 0.0)
    if t["side"] == "BUY":
        return net
    if t["side"] in ("SELL", "DIVIDEND"):
        return -net
    return 0.0


def investor_cf(t: dict) -> float:
    """投资者视角现金流：正数=流入投资者口袋（赎回/分红），负数=从投资者口袋掏出（申购）。"""
    return -tx_flow_into_portfolio(t)


def sorted_confirmed_tx(txs: list[dict]) -> list[dict]:
    out = [t for t in txs if t.get("status", "confirmed") == "confirmed"]
    out.sort(key=lambda t: (dparse(t["confirm_date"]), str(t["id"])))
    return out


def position_state_at(txs_sorted: list[dict], day: date) -> tuple[float, float, float, float]:
    shares, cost, realized, div = 0.0, 0.0, 0.0, 0.0
    for t in txs_sorted:
        if dparse(t["confirm_date"]) <= day:
            shares, cost, realized, div = replay_step(shares, cost, realized, div, t)
        else:
            break
    return shares, cost, realized, div


def compute_instrument_metrics(inst: dict, anchor: date) -> dict:
    out: dict[str, Any] = {"as_of": None, "stale_days": None}
    inc = inst.get("income_map") or {}
    pm = inst.get("price_map") or {}
    unit_kind = inst.get("unit_kind") or "nav"
    is_inc = is_balance_based(inst) and bool(inc)

    if is_inc:
        dates = sorted(dparse(k) for k, v in inc.items() if v.get("wanshou") is not None)
        series = [(dt, float(inc[dt.isoformat()]["wanshou"])) for dt in dates]
        y7_dates = sorted(dparse(k) for k, v in inc.items() if v.get("yield7d_pct") is not None)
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
    # 最近 7 个自然日与 30 个自然日窗口（按实际可用起止日折算，标明口径）
    for label, ndays in (("7d", 7), ("30d", 30)):
        cutoff = anchor - timedelta(days=ndays)
        # 找 cutoff 或 cutoff 之前最近的一个点作为起点，避免把周末缺口拉长后还用固定天数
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


def compute_portfolio(data: dict) -> dict:
    anchor = dparse(data["anchor_date"])
    start = dparse(data["start_date"])
    if start > anchor:
        raise ValueError("start_date 不能晚于 anchor_date")
    baseline_day = start - timedelta(days=1)
    period_days = (anchor - baseline_day).days

    instruments = {str(i["id"]): i for i in data.get("instruments", [])}
    txs_all = data.get("transactions") or []
    bals_all = data.get("balances") or []
    quotas_all = data.get("quotas") or []

    groups: dict[tuple[str, int], list[dict]] = {}
    for t in txs_all:
        iid = str(t["instrument_id"])
        if iid not in instruments or t.get("status") == "cancelled":
            continue
        aid = int(t["account_id"])
        groups.setdefault((iid, aid), []).append(t)
    # balance-based 余额快照也建立分组（account_id 为空归到 0 未指定）
    for b in bals_all:
        iid = str(b["instrument_id"])
        if iid not in instruments:
            continue
        aid = int(b.get("account_id") or 0)
        inst = instruments[iid]
        if is_balance_based(inst):
            groups.setdefault((iid, aid), [])

    positions: list[dict] = []
    # 收集所有外部/内部确认流水事件用于时间线现金流
    for (iid, aid), raw_txs in sorted(groups.items(), key=lambda kv: (str(kv[0][0]), kv[0][1])):
        inst = instruments[iid]
        unit_kind = inst.get("unit_kind") or "nav"
        balance_based = is_balance_based(inst)
        t_list = sorted_confirmed_tx(raw_txs)
        b_list = [b for b in bals_all if str(b["instrument_id"]) == iid and int(b.get("account_id") or 0) == aid]
        b_by_day: dict[date, float] = {}
        for b in sorted(b_list, key=lambda x: dparse(x["snapshot_date"])):
            b_by_day[dparse(b["snapshot_date"])] = b_by_day.get(dparse(b["snapshot_date"]), 0.0) + float(b.get("flow_amount") or 0.0)

        activity_dates = [dparse(t["confirm_date"]) for t in t_list] + list(b_by_day.keys())
        first_day = min(activity_dates) if activity_dates else baseline_day
        timeline_start = min(first_day, baseline_day)
        total_span = max(1, (anchor - timeline_start).days)

        # 份额与每日估值序列
        if not balance_based:
            pm = {dparse(k): float(v) for k, v in (inst.get("price_map") or {}).items() if v is not None}
            # 若确认流水自带确认净值且当日官方序列缺失，用确认净值兜底估值（防止确认日市值为 0）
            for t in t_list:
                cd = dparse(t["confirm_date"])
                if t.get("nav") and cd not in pm:
                    pm[cd] = float(t["nav"])
            price_series = sorted(pm.items())
        else:
            bal_series = sorted((dparse(b["snapshot_date"]), float(b["balance"])) for b in b_list)
            price_series = []

        flows_by_day: dict[date, float] = {}
        cf_investor_by_day: dict[date, float] = {}
        for t in t_list:
            cd = dparse(t["confirm_date"])
            f = tx_flow_for_gain(t)
            flows_by_day[cd] = flows_by_day.get(cd, 0.0) + f
            cf_investor_by_day[cd] = cf_investor_by_day.get(cd, 0.0) + investor_cf(t)

        # 逐日重放全周期时间线
        daily_records: list[dict] = []
        sh, ct, rpnl, dinc = 0.0, 0.0, 0.0, 0.0
        prev_mv = 0.0
        # 将 t_list 按日索引加速
        tx_by_day: dict[date, list[dict]] = {}
        for t in t_list:
            tx_by_day.setdefault(dparse(t["confirm_date"]), []).append(t)

        cur = timeline_start
        while cur <= anchor:
            for t in tx_by_day.get(cur, []):
                sh, ct, rpnl, dinc = replay_step(sh, ct, rpnl, dinc, t)
            if balance_based:
                mv = 0.0
                for bd, bv in bal_series:
                    if bd <= cur:
                        mv = bv
                    else:
                        break
                day_cf = b_by_day.get(cur, 0.0)
                inv_cf = -day_cf
            else:
                _, pval = latest_on_or_before(price_series, cur)
                if pval is None:
                    # 极端情况下价格序列仍为空：退回持仓成本估值避免资产归零
                    pval = (ct / sh) if sh > 0 else 0.0
                mv = sh * pval
                day_cf = flows_by_day.get(cur, 0.0)
                inv_cf = cf_investor_by_day.get(cur, 0.0)
            gain = mv - prev_mv - day_cf
            daily_records.append({"date": cur, "mv": mv, "cf": day_cf, "inv_cf": inv_cf, "gain": gain, "shares": sh})
            prev_mv = mv
            cur += timedelta(days=1)

        by_date = {r["date"]: r for r in daily_records}
        anchor_rec = by_date[anchor]
        base_rec = by_date.get(baseline_day)
        base_mv = base_rec["mv"] if base_rec else 0.0
        mv_end = anchor_rec["mv"]

        window = [r for r in daily_records if baseline_day < r["date"] <= anchor]
        period_cf = sum(r["cf"] for r in window)
        period_gain = sum(r["gain"] for r in window)
        # 严格对账恒等式：区间收益 = 期末市值 - 期初市值 - 区间净投入现金流
        period_diff = period_gain - (mv_end - base_mv - period_cf)

        net_invested_all = sum(r["cf"] for r in daily_records)
        net_invested_window = period_cf

        # 份额与成本终值：Python 主端用 Qoder replay_positions 双重复核
        if balance_based:
            shares = 1.0 if mv_end != 0 else 0.0
            cost_total = net_invested_all
            avg_cost = 0.0
            realized_pnl = 0.0
            div_income = 0.0
            float_pnl = mv_end - net_invested_all
            total_pnl = float_pnl
            reconcile_diff = 0.0
            cfs_for_xirr = []
            for cd in sorted(b_by_day.keys()):
                flow = b_by_day.get(cd, 0.0)
                if flow:
                    cfs_for_xirr.append((cd, -flow))
        else:
            rp_in = [{
                "id": t["id"], "asset_id": iid, "side": t["side"], "status": t.get("status", "confirmed"),
                "confirm_date": dparse(t["confirm_date"]), "shares": float(t.get("shares") or 0.0),
                "net_amount": float(t.get("net_amount") or 0.0),
            } for t in t_list]
            rp_map = qc.replay_positions(rp_in)
            rp = rp_map.get(iid, {"shares": 0.0, "cost_total": 0.0, "avg_cost": 0.0, "realized_pnl": 0.0, "dividend_income": 0.0})
            shares, cost_total, avg_cost = rp["shares"], rp["cost_total"], rp["avg_cost"]
            realized_pnl, div_income = rp["realized_pnl"], rp["dividend_income"]
            float_pnl = mv_end - cost_total
            total_pnl = float_pnl + realized_pnl + div_income
            reconcile_diff = (mv_end - net_invested_all) - total_pnl
            cfs_for_xirr = [(dparse(t["confirm_date"]), investor_cf(t)) for t in t_list if not t.get("is_transfer") and investor_cf(t) != 0]

        if abs(reconcile_diff) < 1e-6:
            reconcile_diff = 0.0
        cur_price: float | None = None
        price_date_str: str | None = None
        if not balance_based:
            pd_dt, p_at_anchor = latest_on_or_before(price_series, anchor)
            if p_at_anchor is None:
                p_at_anchor = (cost_total / shares) if shares > 0 else 0.0
            cur_price = round(float(p_at_anchor), 8)
            price_date_str = pd_dt.isoformat() if pd_dt else None

        # XIRR 投资者视角现金流：加上期末估值流入（mv=0 时加 0 不影响求根）
        xirr_cfs = [(dt, cfv) for dt, cfv in cfs_for_xirr if abs(cfv) > 1e-12]
        if mv_end > 0:
            xirr_cfs.append((anchor, mv_end))
        xirr_val = qc.xirr(xirr_cfs)
        xirr_pct = round(xirr_val * 100.0, 4) if xirr_val is not None else None

        dietz_flows = [(max(0, min(period_days, (r["date"] - baseline_day).days)), r["cf"]) for r in window if abs(r["cf"]) > 1e-12]
        dietz_val = qc.modified_dietz(base_mv, mv_end, dietz_flows, period_days, annualize=False)
        dietz_pct = round(dietz_val * 100.0, 4) if dietz_val is not None else None

        pnl_pct = (float_pnl / cost_total * 100.0) if cost_total > 1e-9 else None
        if price_date_str is None and balance_based:
            latest_bd = max((dparse(b["snapshot_date"]) for b in b_list if dparse(b["snapshot_date"]) <= anchor), default=None)
            price_date_str = latest_bd.isoformat() if latest_bd else None

        # 收益序列（报告窗口）
        running = 0.0
        clean_series = []
        for r in window:
            running += r["gain"]
            clean_series.append({
                "date": r["date"].isoformat(),
                "mv": round(r["mv"], 2),
                "gain": round(r["gain"], 2),
                "cum_gain": round(running, 2),
            })

        pending_txs = [t for t in raw_txs if t.get("status") == "pending" and t.get("side") == "BUY"]
        in_transit = sum(float(t.get("amount") or t.get("net_amount") or 0.0) for t in pending_txs)

        acc_name = next((a.get("name") for a in data.get("accounts", []) if int(a["id"]) == aid), "未指定账户")
        positions.append({
            "key": f"{iid}:{aid}",
            "instrument_id": iid,
            "account_id": aid,
            "account_name": acc_name if aid else "未指定账户",
            "name": inst.get("name", ""),
            "asset_type": inst.get("asset_type", ""),
            "unit_kind": unit_kind,
            "manager_org": inst.get("manager_org", ""),
            "channel_org": inst.get("channel_org", ""),
            "share_code": inst.get("share_code", ""),
            "fund_code": inst.get("fund_code", ""),
            "reg_code": inst.get("reg_code", ""),
            "risk_level": inst.get("risk_level", ""),
            "term_text": inst.get("term_text", ""),
            "shares": round(shares, 6),
            "avg_cost": round(avg_cost, 6),
            "cost_total": round(cost_total, 2),
            "current_price": cur_price,
            "price_date": price_date_str,
            "market_value": round(mv_end, 2),
            "in_transit": round(in_transit, 2),
            "float_pnl": round(float_pnl, 2),
            "float_pnl_pct": round(pnl_pct, 4) if pnl_pct is not None else None,
            "realized_pnl": round(realized_pnl, 2),
            "dividend_income": round(div_income, 2),
            "total_pnl": round(total_pnl, 2),
            "net_invested": round(net_invested_all, 2),
            "period_gain": round(period_gain, 2),
            "dietz_pct": dietz_pct,
            "xirr_pct": xirr_pct,
            "reconcile_diff": round(reconcile_diff, 6),
            "series": clean_series,
        })

    # 汇总组合层：统一时间轴逐日精确重放组合市值与外部现金流（避免四舍五入累计误差）
    exact_daily = _compute_exact_daily(data, baseline_day, anchor, groups, instruments)
    combo_series = []
    running_gain = 0.0
    for rec in exact_daily:
        if baseline_day < rec["date"] <= anchor:
            running_gain += rec["gain"]
            combo_series.append({
                "date": rec["date"].isoformat(),
                "mv": round(rec["mv"], 2),
                "gain": round(rec["gain"], 2),
                "cum_gain": round(running_gain, 2),
            })

    total_mv = sum(p["market_value"] for p in positions)
    total_in_transit = sum(p["in_transit"] for p in positions)
    base_mv_total = exact_daily[0]["mv"] if exact_daily else 0.0  # exact_daily[0] 是 baseline_day
    period_cf_total = sum(r["cf"] for r in exact_daily if baseline_day < r["date"] <= anchor)
    period_gain_total = sum(r["gain"] for r in exact_daily if baseline_day < r["date"] <= anchor)
    net_invested_total = sum(p["net_invested"] for p in positions)

    # 组合层 XIRR：全部外部确认投资者现金流 + 期末市值
    all_cfs: dict[date, float] = {}
    for t in txs_all:
        if t.get("status", "confirmed") != "confirmed" or t.get("is_transfer"):
            continue
        iid_s = str(t["instrument_id"])
        inst = instruments.get(iid_s)
        if inst and is_balance_based(inst):
            continue
        cd = dparse(t["confirm_date"])
        all_cfs[cd] = all_cfs.get(cd, 0.0) + investor_cf(t)
    for b in bals_all:
        if not any(is_balance_based(inst) for inst in instruments.values() if str(inst["id"]) == str(b["instrument_id"])):
            continue
        bd = dparse(b["snapshot_date"])
        fl = float(b.get("flow_amount") or 0.0)
        if fl:
            all_cfs[bd] = all_cfs.get(bd, 0.0) - fl
    combo_xirr_cfs = [(cd, v) for cd, v in sorted(all_cfs.items()) if abs(v) > 1e-9]
    if total_mv > 0:
        combo_xirr_cfs.append((anchor, total_mv))
    combo_xirr = qc.xirr(combo_xirr_cfs)
    combo_dietz_flows = [(max(0, min(period_days, (r["date"] - baseline_day).days)), r["cf"]) for r in exact_daily if baseline_day < r["date"] <= anchor and abs(r["cf"]) > 1e-12]
    combo_dietz = qc.modified_dietz(base_mv_total, total_mv, combo_dietz_flows, period_days, annualize=False)

    # 按资产类型 / 渠道汇总
    by_asset_type: dict[str, dict] = {}
    by_channel: dict[str, dict] = {}
    for p in positions:
        if p["market_value"] <= 0 and p["shares"] <= 0 and p["in_transit"] <= 0:
            continue
        at = p["asset_type"]
        ch = p["channel_org"] or "未标渠道"
        for bucket, key, label in ((by_asset_type, at, at), (by_channel, ch, ch)):
            e = bucket.setdefault(key, {"key": label, "market_value": 0.0, "cost_total": 0.0, "period_gain": 0.0, "total_pnl": 0.0, "count": 0})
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
            "cost_total": round(sum(p["cost_total"] for p in positions), 2),
            "float_pnl": round(sum(p["float_pnl"] for p in positions), 2),
            "realized_pnl": round(sum(p["realized_pnl"] for p in positions), 2),
            "dividend_income": round(sum(p["dividend_income"] for p in positions), 2),
            "total_pnl": round(sum(p["total_pnl"] for p in positions), 2),
            "net_invested": round(net_invested_total, 2),
            "period_gain": round(period_gain_total, 2),
            "period_dietz_pct": round(combo_dietz * 100, 4) if combo_dietz is not None else None,
            "period_xirr_pct": round(combo_xirr * 100, 4) if combo_xirr is not None else None,
            "reconcile_diff": round((total_mv - net_invested_total) - sum(p["total_pnl"] for p in positions), 6),
            "holding_count": sum(1 for p in positions if p["market_value"] > 0 or p["in_transit"] > 0),
        },
        "positions": positions,
        "series": combo_series,
        "by_asset_type": sorted(by_asset_type.values(), key=lambda x: -x["market_value"]),
        "by_channel": sorted(by_channel.values(), key=lambda x: -x["market_value"]),
    }


def _compute_exact_daily(data: dict, baseline_day: date, anchor: date, groups: dict, instruments: dict) -> list[dict]:
    day_count = (anchor - baseline_day).days
    dates = [baseline_day + timedelta(days=i) for i in range(day_count + 1)]
    mv_map = {dt: 0.0 for dt in dates}
    cf_map = {dt: 0.0 for dt in dates}

    for (iid, aid) in groups.keys():
        inst = instruments[iid]
        raw_txs = data.get("transactions") or []
        t_list = sorted_confirmed_tx([t for t in raw_txs if str(t["instrument_id"]) == iid and int(t["account_id"]) == aid])
        b_list = [b for b in (data.get("balances") or []) if str(b["instrument_id"]) == iid and int(b.get("account_id") or 0) == aid]
        if is_balance_based(inst):
            bals = sorted((dparse(b["snapshot_date"]), float(b["balance"])) for b in b_list)
            flows: dict[date, float] = {}
            for b in b_list:
                bd = dparse(b["snapshot_date"])
                flows[bd] = flows.get(bd, 0.0) + float(b.get("flow_amount") or 0.0)
            for dt in dates:
                bal = 0.0
                for bd, bv in bals:
                    if bd <= dt:
                        bal = bv
                    else:
                        break
                mv_map[dt] += bal
                cf_map[dt] += flows.get(dt, 0.0)
        else:
            pm = {dparse(k): float(v) for k, v in (inst.get("price_map") or {}).items() if v is not None}
            for t in t_list:
                cd = dparse(t["confirm_date"])
                if t.get("nav") and cd not in pm:
                    pm[cd] = float(t["nav"])
            pser = sorted(pm.items())
            tx_by_day: dict[date, list[dict]] = {}
            for t in t_list:
                tx_by_day.setdefault(dparse(t["confirm_date"]), []).append(t)
            sh, ct, rp, dv = 0.0, 0.0, 0.0, 0.0
            # 起点之前若有交易也需重放到 baseline_day 前一日
            pre = [t for t in t_list if dparse(t["confirm_date"]) <= baseline_day]
            for t in pre:
                sh, ct, rp, dv = replay_step(sh, ct, rp, dv, t)
            for dt in dates:
                if dt > baseline_day:
                    for t in tx_by_day.get(dt, []):
                        sh, ct, rp, dv = replay_step(sh, ct, rp, dv, t)
                _, pv = latest_on_or_before(pser, dt)
                if pv is None:
                    pv = (ct / sh) if sh > 0 else 0.0
                mv_map[dt] += sh * pv
                f = sum(tx_flow_for_gain(t) for t in tx_by_day.get(dt, [])) if dt > baseline_day else 0.0
                cf_map[dt] += f

    out = []
    prev_mv = 0.0
    for dt in dates:
        mv = mv_map[dt]
        cf = cf_map[dt]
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
    """返回触发的规则告警候选（冷却/持久化由上层处理）。文案只陈述客观事实与条件。"""
    now_str = data.get("now") or datetime.now().isoformat(sep=" ", timespec="seconds")
    now_dt = datetime.fromisoformat(now_str.replace("T", " ")[:19])
    anchor = dparse(portfolio_result["anchor_date"])
    inst_map = {i["id"]: i for i in data.get("instruments", [])}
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
        scope = r.get("scope") or "instrument"
        iid_filter = r.get("instrument_id")
        target_insts = [i for i in data.get("instruments", []) if iid_filter in (None, "", i["id"]) or (iid_filter is not None and str(i["id"]) == str(iid_filter))]

        if metric in ("quota_status_ok", "quota_amount_gte"):
            for inst in target_insts:
                qs = quota_by_inst.get(str(inst["id"]), [])
                if r.get("channel"):
                    qs = [q for q in qs if q["channel"] == r["channel"]]
                # 取每渠道最新一条
                latest_by_ch: dict[str, dict] = {}
                for q in sorted(qs, key=lambda x: x["captured_at"]):
                    latest_by_ch[q["channel"]] = q
                for ch, q in latest_by_ch.items():
                    cap = datetime.fromisoformat(str(q["captured_at"]).replace("T", " ")[:19])
                    age_min = (now_dt - cap).total_seconds() / 60.0
                    stale = age_min > float(q.get("ttl_minutes") or 60)
                    if stale:
                        continue  # 过期快照绝不触发“有额度”提醒
                    if metric == "quota_status_ok":
                        ok = q["status"] in ("ample", "available")
                        val = 1.0 if ok else 0.0
                        hit = (op == "eq" and val == (1.0 if (th is None or th >= 0.5) else 0.0)) or (op in ("gte", "gt") and ok)
                    else:
                        val = float(q["quota_amount"] or 0.0)
                        hit = compare_op(val, op, th)
                    if hit:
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
                unit = "天" if metric in ("nav_stale_days", "zero_days_7d", "zero_days_month") else ("% 或数值" if metric != "wanshou" else " 元/万份")
                as_of = m.get("as_of") or "无净值日期"
                triggered.append({
                    "rule_id": r["id"], "dedup_suffix": f"inst:{inst['id']}:{metric}",
                    "title": f"指标规则触发：{inst['name'][:20]}",
                    "message": f"{inst['name']} 的 {metric} 当前值={round(val, 4)}，满足 {op} {th}。数据归属/净值日期={as_of}（仅供客观观察，非买卖建议）。",
                    "severity": "warning" if metric not in ("nav_stale_days",) else "info",
                    "category": "data_health" if metric == "nav_stale_days" else ("income" if "yield" in metric or "wanshou" in metric or "zero" in metric else "price"),
                    "metric_value": val,
                })
    return triggered
