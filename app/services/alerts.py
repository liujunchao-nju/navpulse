from __future__ import annotations

import json
import os
import smtplib
from datetime import date, datetime, timedelta
from email.message import EmailMessage
from statistics import median

import httpx
from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import DEFAULT_TENANT_ID
from ..models import AlertEvent, AlertRule, AppSetting, FetchLog, Instrument, MarketQuote
from ..providers.http import ProviderError, request_text
from . import calc_pure as cp
from . import ledger as lg


def get_setting(db: Session, key: str, default: str = "") -> str:
    obj = db.get(AppSetting, key)
    return obj.value if obj is not None else (os.environ.get(key.upper(), default) or default)


def set_setting(db: Session, key: str, value: str) -> None:
    obj = db.get(AppSetting, key)
    if obj is None:
        obj = AppSetting(key=key, value=value)
        db.add(obj)
    else:
        obj.value = value
        obj.updated_at = datetime.now()
    db.commit()


def send_notification(db: Session, title: str, body: str, force_channel: str | None = None) -> tuple[bool, str]:
    """按用户配置的通道发送测试或提醒。不在日志中输出 SMTP 密码。"""
    channel = force_channel or get_setting(db, "notify_channel", "inapp")
    notes = []
    ok_any = False
    attempted = False

    if channel in ("ntfy", "both_ntfy_wework", "all"):
        ntfy_url = (get_setting(db, "ntfy_url") or os.environ.get("NTFY_URL") or "").strip()
        if ntfy_url:
            attempted = True
            try:
                import ipaddress, socket
                from urllib.parse import urlparse
                pu = urlparse(ntfy_url)
                if pu.scheme != "https" or not pu.hostname:
                    notes.append("ntfy 地址需为合法 https URL")
                else:
                    ips = socket.getaddrinfo(pu.hostname, 443, proto=socket.IPPROTO_TCP)
                    bad_ip = any(ipaddress.ip_address(i[4][0]).is_private or ipaddress.ip_address(i[4][0]).is_loopback or ipaddress.ip_address(i[4][0]).is_reserved for i in ips)
                    if bad_ip:
                        notes.append("ntfy 域名解析到非公网地址，已拒绝")
                    else:
                        r = httpx.post(ntfy_url, content=body.encode("utf-8"), headers={
                            "Title": "NavPulse Notification", "Priority": "default", "Tags": "chart_with_upwards_trend",
                        }, timeout=10.0, trust_env=False, follow_redirects=False)
                        if 200 <= r.status_code < 300:
                            ok_any = True
                            notes.append("ntfy 已送达")
                        else:
                            notes.append(f"ntfy HTTP {r.status_code}")
            except Exception as exc:
                notes.append(f"ntfy 发送失败：{str(exc)[:80]}")

    if channel in ("wework", "both_ntfy_wework", "all"):
        wework_url = (get_setting(db, "wework_webhook") or os.environ.get("WEWORK_WEBHOOK") or "").strip()
        if wework_url:
            attempted = True
            if not wework_url.startswith("https://qyapi.weixin.qq.com/"):
                notes.append("企业微信 webhook 域名非官方 qyapi.weixin.qq.com，已拦截")
            else:
                try:
                    content = f"**{title}**\n> {body}".replace("\n", "\n> ")
                    r = httpx.post(wework_url, json={"msgtype": "markdown", "markdown": {"content": content[:3800]}}, timeout=10.0, trust_env=False, follow_redirects=False)
                    j = r.json()
                    if r.status_code == 200 and j.get("errcode") == 0:
                        ok_any = True
                        notes.append("企业微信已送达")
                    else:
                        notes.append(f"企业微信返回 errcode={j.get('errcode')}")
                except Exception as exc:
                    notes.append(f"企业微信发送失败：{str(exc)[:80]}")

    if channel in ("email", "all"):
        host = get_setting(db, "smtp_host") or os.environ.get("SMTP_HOST", "")
        user = get_setting(db, "smtp_user") or os.environ.get("SMTP_USER", "")
        password = get_setting(db, "smtp_pass") or os.environ.get("SMTP_PASS", "")
        to_addr = get_setting(db, "smtp_to") or os.environ.get("SMTP_TO", "") or user
        if host and user and password and to_addr:
            attempted = True
            try:
                port = int(get_setting(db, "smtp_port") or os.environ.get("SMTP_PORT", "465"))
                msg = EmailMessage()
                msg["Subject"] = title
                msg["From"] = user
                msg["To"] = to_addr
                msg.set_content(body)
                if port == 465:
                    with smtplib.SMTP_SSL(host, port, timeout=12) as s:
                        s.login(user, password)
                        s.send_message(msg)
                else:
                    with smtplib.SMTP(host, port, timeout=12) as s:
                        s.starttls()
                        s.login(user, password)
                        s.send_message(msg)
                ok_any = True
                notes.append("邮件已发送")
            except Exception as exc:
                notes.append(f"邮件发送失败：{str(exc)[:80]}")

    if channel == "inapp":
        return True, "已写入站内消息中心"
    if not attempted:
        return False, "已选外部推送通道但缺少必要配置（地址/邮箱字段为空），未外发，仅保留站内消息"
    return ok_any, "；".join(notes) or "外部推送未完成"


def run_rules_once(db: Session, notify: bool = True, now_dt: datetime | None = None,
                   tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    now_dt = now_dt or datetime.now()
    inp = lg.build_portfolio_input(db, tenant_id=tenant_id)
    inp["now"] = now_dt.isoformat(timespec="seconds")
    pres = cp.compute_portfolio(inp)
    candidates = cp.evaluate_rules(inp, pres)
    rules = {r.id: r for r in db.scalars(select(AlertRule).where(AlertRule.tenant_id == tenant_id)).all()}

    created = []
    suppressed = 0
    for c in candidates:
        r = rules.get(c["rule_id"])
        if r is None or not r.enabled:
            continue
        cooldown = r.cooldown_minutes or 360
        cutoff = now_dt - timedelta(minutes=cooldown)
        dedup_key = f"r{r.id}:{c['dedup_suffix']}"
        recent = db.scalar(select(AlertEvent).where(
            AlertEvent.tenant_id == tenant_id, AlertEvent.rule_id == r.id,
            AlertEvent.dedup_key == dedup_key,  # 按“规则×产品×渠道”去重，不误吞其他产品（Codex #33）
            AlertEvent.triggered_at >= cutoff,
        ).order_by(AlertEvent.triggered_at.desc()).limit(1))
        if recent is not None:
            suppressed += 1
            continue
        ev = AlertEvent(
            tenant_id=tenant_id, rule_id=r.id, severity=c["severity"], category=c["category"],
            title=c["title"], message=c["message"], dedup_key=dedup_key,
            triggered_at=now_dt, delivered=False,
        )
        db.add(ev)
        r.last_triggered_at = now_dt
        db.commit()
        db.refresh(ev)
        created.append(ev)

    delivered_count = 0
    if notify and created:
        batch_text = "\n".join(f"• {e.title}：{e.message}" for e in created[:5])
        if len(created) > 5:
            batch_text += f"\n…另有 {len(created) - 5} 条提醒已合并到站内消息中心，请避免通知轰炸。"
        ok, note = send_notification(db, f"份额观测台提醒（{len(created)} 条）", batch_text)
        for e in created:
            e.delivered = ok
            e.delivery_note = note[:250]
        db.commit()
        if ok:
            delivered_count = len(created)
    return {"created": len(created), "suppressed_by_cooldown": suppressed, "delivered": delivered_count}


def check_data_health_alerts(db: Session, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    """披露滞后与停更归因告警：区分交易日滞后与非每日披露产品，给出最近采集错误线索。"""
    today = date.today()
    insts = db.scalars(select(Instrument).where(
        Instrument.tenant_id == tenant_id, Instrument.watchlisted == True, Instrument.unit_kind == "nav",  # noqa: E712
    )).all()
    created = 0
    for inst in insts:
        latest = db.scalar(select(lg.NavPoint).where(
            lg.NavPoint.tenant_id == tenant_id, lg.NavPoint.instrument_id == inst.id,
        ).order_by(lg.NavPoint.nav_date.desc()).limit(1))
        if latest is None:
            continue
        # 估算最近一个交易日
        expected_d = today if today.weekday() < 5 else today - timedelta(days=today.weekday() - 4)
        lag_days = (expected_d - latest.nav_date).days
        # 周末两天自然日差不误报；超过 4 个自然日（约 2~3 个交易日）才提示
        if lag_days < 4:
            continue
        cutoff = datetime.now() - timedelta(hours=24)
        dup = db.scalar(select(AlertEvent).where(
            AlertEvent.tenant_id == tenant_id, AlertEvent.category == "data_health",
            AlertEvent.dedup_key == f"health:stale:{inst.id}", AlertEvent.triggered_at >= cutoff,
        ).limit(1))
        if dup:
            continue
        last_err = db.scalars(select(FetchLog).where(
            FetchLog.tenant_id == tenant_id, FetchLog.instrument_id == inst.id, FetchLog.status == "error",
        ).order_by(FetchLog.created_at.desc()).limit(1)).first()
        cause_hint = f"最近采集报错：{last_err.message[:120]}" if last_err else "近 24h 未见该源接口报错，更可能是机构尚未披露或属非日频披露产品（定开/封闭产品通常至少每周披露一次）"
        ev = AlertEvent(
            tenant_id=tenant_id, severity="info", category="data_health",
            title=f"净值更新滞后观察：{inst.name[:20]}",
            message=f"{inst.name} 库内最新净值归属日为 {latest.nav_date}（距最近交易日 {expected_d} 自然日差 {lag_days} 天）。归因线索：{cause_hint}。",
            dedup_key=f"health:stale:{inst.id}", triggered_at=datetime.now(),
        )
        db.add(ev)
        created += 1
    db.commit()
    return {"created": created}


def build_signal_feed(db: Session, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    """客观条件信号流与同类分布温度计：不做买卖推荐，展示样本量、中位数与四分位。"""
    today = date.today()
    insts = db.scalars(select(Instrument).where(Instrument.tenant_id == tenant_id)).all()
    cards = []
    group_vals: dict[str, list[float]] = {}
    group_label = {"fund": "场外基金样本", "money_fund": "货币基金样本", "bank_wealth": "银行理财样本", "etf": "场内ETF样本"}
    all_inc_yields = []

    for inst in insts:
        pm, inc = {}, {}
        if inst.unit_kind == "income":
            for r in db.scalars(select(lg.IncomePoint).where(
                lg.IncomePoint.tenant_id == tenant_id, lg.IncomePoint.instrument_id == inst.id,
            ).order_by(lg.IncomePoint.income_date.desc()).limit(30)).all():
                inc[r.income_date.isoformat()] = {"wanshou": r.wanshou, "yield7d_pct": r.yield7d_pct}
        else:
            for r in db.scalars(select(lg.NavPoint).where(
                lg.NavPoint.tenant_id == tenant_id, lg.NavPoint.instrument_id == inst.id,
            ).order_by(lg.NavPoint.nav_date.desc()).limit(70)).all():
                pm[r.nav_date.isoformat()] = r.unit_nav
        m = cp.compute_instrument_metrics({"unit_kind": inst.unit_kind, "asset_type": inst.asset_type, "price_map": pm, "income_map": inc}, today)
        y7 = m.get("yield7d_pct") if inst.unit_kind == "income" else m.get("ann_7d_simple_pct")
        if y7 is not None and m.get("stale_days") is not None and m["stale_days"] <= 7:
            group_vals.setdefault(inst.asset_type, []).append(y7)
            if inst.unit_kind == "income":
                all_inc_yields.append(y7)

        base_info = {"instrument_id": inst.id, "name": inst.name, "asset_type": inst.asset_type, "as_of": m.get("as_of")}

        def add(tag, text, tone="neutral"):
            cards.append({**base_info, "tag": tag, "text": text, "tone": tone, "metrics": {k: v for k, v in m.items() if v is not None}})

        chg = m.get("wanshou_avg7_chg_pct")
        if chg is not None and abs(chg) >= 8.0:
            add("万份收益动量变化", f"近 7 日平均万份收益较前 7 日平均值变动 {chg:+.2f}%（最新均值 {m.get('avg7_wanshou')} 元/万份）。反映短期收益动能变化，不代表未来持续。", "amber" if chg > 0 else "slate")
        diff_bp = m.get("yield7d_official_minus_calc_bp")
        if diff_bp is not None and abs(diff_bp) >= 10:
            add("口径交叉核对", f"管理人披露 7 日年化 {m.get('yield7d_pct')}% 与近 7 日万份收益复利折算 {m.get('calc_yield7d_compound_pct')}% 相差 {diff_bp:+.1f} bp。常见原因：四舍五入、区间起止口径或刚成立不足 7 日展示规则。", "blue")
        z7 = m.get("zero_days_7d")
        if z7 is not None and z7 >= 2:
            add("挂0观察", f"最近 {min(7, len(inc))} 个披露点中出现 {z7} 天万份收益≈0，本月累计 {m.get('zero_days_month', 0)} 天（数据截至 {m.get('as_of')}）。", "amber")
        dd = m.get("drawdown_60d_pct")
        if dd is not None and dd <= (-1.5 if inst.asset_type == "bank_wealth" else -8.0):
            add("区间回撤观察", f"近 60 个披露点最大回撤为 {dd:.2f}%（按披露净值序列测算），最新净值归属日 {m.get('as_of')}。", "slate")
        st = m.get("stale_days")
        if st is not None and st >= 5:
            add("披露新鲜度", f"最新披露净值日期为 {m.get('as_of')}，距今日 {st} 个自然日；若该产品为每日开放型，建议检查源健康度。", "amber")

    thermometers = []
    for at, vals in group_vals.items():
        if len(vals) < 5:
            continue  # 覆盖率/样本量闸门：样本不足不给分布结论
        sv = sorted(vals)
        thermometers.append({
            "asset_type": at, "label": group_label.get(at, at), "sample_n": len(vals),
            "median_pct": round(median(sv), 4),
            "p25_pct": round(sv[max(0, int(len(sv) * 0.25))], 4),
            "p75_pct": round(sv[min(len(sv) - 1, int(len(sv) * 0.75))], 4),
            "metric_basis": "万份收益型=管理人披露7日年化%；净值型=近7日区间简单年化（仅作样本温度，非产品推荐）",
        })

    # 估值源准确率对比（基估宝启发）：比对估算涨跌幅与实际官方日涨跌幅（同日存在官方净值时）
    accuracy = _estimate_accuracy(db, tenant_id)
    cards.sort(key=lambda c: {"amber": 0, "blue": 1, "slate": 2, "neutral": 3}.get(c["tone"], 4))
    return {"generated_at": datetime.now().isoformat(timespec="seconds"), "signals": cards, "thermometers": thermometers, "estimate_accuracy": accuracy}


def _estimate_accuracy(db: Session, tenant_id: int) -> list[dict]:
    # 统计最近有官方 NAV change_pct 的基金：找当日之前的 estimate 快照比较误差
    insts = db.scalars(select(Instrument).where(Instrument.tenant_id == tenant_id, Instrument.unit_kind == "nav")).all()
    buckets: dict[str, list[float]] = {}
    for inst in insts:
        nps = db.scalars(select(lg.NavPoint).where(
            lg.NavPoint.tenant_id == tenant_id, lg.NavPoint.instrument_id == inst.id,
            lg.NavPoint.change_pct.is_not(None),
        ).order_by(lg.NavPoint.nav_date.desc()).limit(20)).all()
        for n in nps:
            day_start = datetime.combine(n.nav_date, datetime.min.time())
            day_end = datetime.combine(n.nav_date, datetime.max.time())
            ests = db.scalars(select(MarketQuote).where(
                MarketQuote.tenant_id == tenant_id, MarketQuote.instrument_id == inst.id,
                MarketQuote.kind == "estimate", MarketQuote.quote_time >= day_start, MarketQuote.quote_time <= day_end,
            )).all()
            for e in ests:
                if e.change_pct is not None and n.change_pct is not None:
                    buckets.setdefault(e.source, []).append(abs(float(e.change_pct) - float(n.change_pct)))
    out = []
    for src, errs in buckets.items():
        out.append({"source": src, "samples": len(errs), "mae_pct_point": round(sum(errs) / len(errs), 4)})
    out.sort(key=lambda x: x["mae_pct_point"])
    return out
