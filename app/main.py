from __future__ import annotations

import ipaddress
import socket
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta
from pathlib import Path
from urllib.parse import urlparse

import httpx
from bs4 import BeautifulSoup
from fastapi import Body, Depends, FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, PlainTextResponse, Response
from fastapi.staticfiles import StaticFiles
from sqlalchemy import select
from sqlalchemy.orm import Session

from . import __version__, schemas as sch
from .config import APP_ACCESS_TOKEN, CACHE_DIR, DEFAULT_TENANT_ID, FRONTEND_DIR
from .db import get_db, init_db
from .models import (
    Account, AlertEvent, AlertRule, BalanceSnapshot, FetchLog, IncomePoint,
    Instrument, MarketQuote, NavPoint, QuotaSnapshot, Transaction,
)
from .providers import bocwm_wealth as boc, eastmoney_fund as em, fund_holdings as fh
from .providers.http import ProviderError, to_float, request_text
from .providers import ccb_wealth as ccb
from .services import alerts as al, backup as bk, importer as imp, ledger as lg, scheduler as sched, sync as sy, smart_add as sa
from .services import calc_pure as cp

ALLOWED_SETTING_KEYS = {
    "notify_channel", "ntfy_url", "wework_webhook", "smtp_host", "smtp_port",
    "smtp_user", "smtp_pass", "smtp_to",
}


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    sched.start_scheduler()
    yield
    sched.stop_scheduler()


app = FastAPI(title="份额观测台 NavPulse", version=__version__, lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://127.0.0.1:8765", "http://localhost:8765"],
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
    allow_headers=["Content-Type", "Authorization", "X-Access-Token"],
)


@app.middleware("http")
async def guard_api(request: Request, call_next):
    if APP_ACCESS_TOKEN and request.url.path.startswith("/api") and request.url.path != "/api/health":
        token = ""
        auth = request.headers.get("Authorization", "")
        if auth.startswith("Bearer "):
            token = auth[7:].strip()
        token = token or request.headers.get("X-Access-Token", "")
        if token != APP_ACCESS_TOKEN:
            return JSONResponse(status_code=401, content={"detail": "需要访问令牌（Authorization: Bearer ...）"})
    return await call_next(request)


def _tenant() -> int:
    return DEFAULT_TENANT_ID


def _ensure_account(db: Session, name: str, channel_org: str = "默认渠道", account_type: str = "mixed") -> Account:
    obj = db.scalar(select(Account).where(Account.tenant_id == _tenant(), Account.name == name))
    if obj is None:
        obj = Account(tenant_id=_tenant(), name=name, channel_org=channel_org, account_type=account_type)
        db.add(obj)
        db.commit()
        db.refresh(obj)
    return obj


@app.get("/api/health")
def health():
    return {"ok": True, "mode": "live", "app": "NavPulse", "version": __version__, "time": datetime.now().isoformat(timespec="seconds")}


@app.get("/api/overview")
def overview(start: str | None = None, anchor: str | None = None, db: Session = Depends(get_db)):
    sd = date.fromisoformat(start[:10]) if start else None
    ad = date.fromisoformat(anchor[:10]) if anchor else None
    res = lg.compute_overview(db, start_date=sd, anchor_date=ad, tenant_id=_tenant())
    unread = len(db.scalars(select(AlertEvent).where(AlertEvent.tenant_id == _tenant(), AlertEvent.ack == False)).all())  # noqa: E712
    logs = db.scalars(select(FetchLog).where(FetchLog.tenant_id == _tenant()).order_by(FetchLog.created_at.desc()).limit(50)).all()
    providers_summary = []
    seen = set()
    for l in logs:
        if l.provider not in seen:
            seen.add(l.provider)
            providers_summary.append({"provider": l.provider, "status": l.status, "checked_at": l.created_at.isoformat(sep=" ", timespec="seconds"), "source_as_of": l.source_as_of, "message": l.message[:100]})
    res["unread_alerts"] = unread
    res["provider_summary"] = providers_summary
    return res


@app.get("/api/accounts")
def list_accounts(db: Session = Depends(get_db)):
    rows = db.scalars(select(Account).where(Account.tenant_id == _tenant()).order_by(Account.id)).all()
    return [{"id": a.id, "name": a.name, "channel_org": a.channel_org, "account_type": a.account_type, "note": a.note} for a in rows]


@app.post("/api/accounts")
def create_account(payload: sch.AccountIn, db: Session = Depends(get_db)):
    exists = db.scalar(select(Account).where(Account.tenant_id == _tenant(), Account.name == payload.name))
    if exists:
        return {"id": exists.id, "name": exists.name, "channel_org": exists.channel_org, "existed": True}
    a = Account(tenant_id=_tenant(), **payload.model_dump())
    db.add(a)
    db.commit()
    db.refresh(a)
    return {"id": a.id, "name": a.name, "channel_org": a.channel_org, "account_type": a.account_type, "existed": False}


@app.get("/api/instruments")
def list_instruments(watchlisted: bool | None = None, db: Session = Depends(get_db)):
    q = select(Instrument).where(Instrument.tenant_id == _tenant()).order_by(Instrument.watchlisted.desc(), Instrument.id.desc())
    if watchlisted is not None:
        q = q.where(Instrument.watchlisted == watchlisted)
    return [lg.instrument_to_dict(i) for i in db.scalars(q).all()]


@app.post("/api/instruments")
def create_instrument(payload: sch.InstrumentIn, db: Session = Depends(get_db)):
    d = payload.model_dump()
    inst = lg.upsert_instrument(db, d, _tenant())
    return lg.instrument_to_dict(inst)


@app.patch("/api/instruments/{inst_id}")
def update_instrument(inst_id: int, payload: dict = Body(...), db: Session = Depends(get_db)):
    inst = db.scalar(select(Instrument).where(Instrument.id == inst_id, Instrument.tenant_id == _tenant()))
    if not inst:
        raise HTTPException(404, "资产不存在")
    for f in ("name", "channel_org", "term_text", "risk_level", "watchlisted", "confirm_t"):
        if f in payload and payload[f] is not None:
            setattr(inst, f, payload[f])
    meta = lg.safe_json(inst.meta_json)
    for mk in ("maturity_date", "note", "sub_account_label", "monitor_quota", "quota_threshold"):
        if mk in payload:
            meta[mk] = payload[mk]
    inst.meta_json = __import__("json").dumps(meta, ensure_ascii=False)
    db.commit()
    return lg.instrument_to_dict(inst)


@app.delete("/api/instruments/{inst_id}")
def delete_instrument(inst_id: int, force: bool = False, db: Session = Depends(get_db)):
    inst = db.scalar(select(Instrument).where(Instrument.id == inst_id, Instrument.tenant_id == _tenant()))
    if not inst:
        raise HTTPException(404, "资产不存在")
    tx_cnt = len(db.scalars(select(Transaction).where(Transaction.instrument_id == inst.id)).all())
    bal_cnt = len(db.scalars(select(BalanceSnapshot).where(BalanceSnapshot.instrument_id == inst.id)).all())
    if (tx_cnt or bal_cnt) and not force:
        raise HTTPException(409, f"该资产下还有 {tx_cnt} 笔流水、{bal_cnt} 条手工快照，请先导出备份或确认强制删除（force=true）")
    from sqlalchemy import delete as sql_delete
    for mdl in (Transaction, BalanceSnapshot, MarketQuote, QuotaSnapshot, NavPoint, IncomePoint):
        db.execute(sql_delete(mdl).where(mdl.instrument_id == inst.id))
    # 清理指向该资产规则的告警引用后再删规则
    rids = [r.id for r in db.scalars(select(AlertRule).where(AlertRule.instrument_id == inst.id)).all()]
    if rids:
        db.execute(sql_delete(AlertEvent).where(AlertEvent.rule_id.in_(rids)))
    db.execute(sql_delete(AlertRule).where(AlertRule.instrument_id == inst.id))
    db.execute(sql_delete(Instrument).where(Instrument.id == inst.id))
    db.commit()
    return {"ok": True}


@app.get("/api/instruments/{inst_id}/series")
def instrument_series(inst_id: int, days: int = 120, db: Session = Depends(get_db)):
    inst = db.scalar(select(Instrument).where(Instrument.id == inst_id, Instrument.tenant_id == _tenant()))
    if not inst:
        raise HTTPException(404, "资产不存在")
    days = min(max(days, 7), 1000)
    if inst.unit_kind == "income":
        rows = db.scalars(select(IncomePoint).where(IncomePoint.instrument_id == inst.id).order_by(IncomePoint.income_date.desc()).limit(days)).all()
        inc_map = {r.income_date.isoformat(): {"wanshou": r.wanshou, "yield7d_pct": r.yield7d_pct} for r in reversed(rows)}
        series = [{"date": k, **v} for k, v in sorted(inc_map.items())]
        m = cp.compute_instrument_metrics({"unit_kind": inst.unit_kind, "asset_type": inst.asset_type, "income_map": inc_map}, date.today())
        return {"instrument": lg.instrument_to_dict(inst), "series_kind": "income", "series": series, "metrics": m}
    if inst.unit_kind == "market":
        # 场内 ETF/股票行情存于 MarketQuote，详情走势图也应读取行情表（Codex #37）
        qs = db.scalars(select(MarketQuote).where(MarketQuote.instrument_id == inst.id, MarketQuote.kind == "market").order_by(MarketQuote.quote_time.desc()).limit(days)).all()
        pm_m = {q.quote_time.date().isoformat(): q.price for q in reversed(qs)}
        series_m = [{"date": k, "unit_nav": v, "acc_nav": v} for k, v in sorted(pm_m.items())]
        m_m = cp.compute_instrument_metrics({"unit_kind": "nav", "asset_type": inst.asset_type, "price_map": pm_m}, date.today())
        return {"instrument": lg.instrument_to_dict(inst), "series_kind": "nav", "series": series_m, "metrics": m_m}
    rows = db.scalars(select(NavPoint).where(NavPoint.instrument_id == inst.id).order_by(NavPoint.nav_date.desc()).limit(days)).all()
    pm = {r.nav_date.isoformat(): r.unit_nav for r in reversed(rows)}
    series = [{"date": r.nav_date.isoformat(), "unit_nav": r.unit_nav, "acc_nav": r.acc_nav, "change_pct": r.change_pct, "source": r.source} for r in reversed(rows)]
    quotes = db.scalars(select(MarketQuote).where(MarketQuote.instrument_id == inst.id).order_by(MarketQuote.quote_time.desc()).limit(100)).all()
    ests = [{"time": q.quote_time.isoformat(sep=" ", timespec="seconds"), "price": q.price, "change_pct": q.change_pct, "source": q.source} for q in quotes if q.kind == "estimate"][:10]
    m = cp.compute_instrument_metrics({"unit_kind": inst.unit_kind, "asset_type": inst.asset_type, "price_map": pm}, date.today())
    m["recent_estimates"] = ests
    return {"instrument": lg.instrument_to_dict(inst), "series_kind": "nav", "series": series, "metrics": m}


@app.get("/api/instruments/{inst_id}/top10")
def instrument_top10(inst_id: int, refresh: bool = False, db: Session = Depends(get_db)):
    inst = db.scalar(select(Instrument).where(Instrument.id == inst_id, Instrument.tenant_id == _tenant()))
    if not inst or not inst.fund_code:
        raise HTTPException(400, "该基金代码未关联 6 位基金代码")
    try:
        nav = db.scalar(select(NavPoint).where(NavPoint.instrument_id == inst.id).order_by(NavPoint.nav_date.desc()).limit(1))
        data = fh.compute_top10_estimate(inst.fund_code, nav.unit_nav if nav else None)
        return data
    except Exception as exc:
        raise HTTPException(400, str(exc))


@app.post("/api/transactions")
def create_tx(payload: sch.TransactionIn, db: Session = Depends(get_db)):
    try:
        return lg.add_transaction(db, payload.model_dump(), _tenant())
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.post("/api/navs/manual")
def manual_nav(payload: dict = Body(...), db: Session = Depends(get_db)):
    iid = payload.get("instrument_id")
    inst = db.scalar(select(Instrument).where(Instrument.id == int(iid), Instrument.tenant_id == _tenant())) if iid else None
    if not inst:
        raise HTTPException(404, "资产不存在")
    day = date.fromisoformat(str(payload.get("date"))[:10])
    if inst.unit_kind == "income":
        w = payload.get("wanshou")
        if w is None:
            raise HTTPException(400, "万份收益型产品请填写每万份收益（元）")
        lg.upsert_income_rows(db, inst.id, [{"date": day.isoformat(), "wanshou": float(w), "yield7d_pct": payload.get("yield7d_pct")}], "manual", _tenant())
    else:
        u = payload.get("unit_nav")
        if not u or float(u) <= 0:
            raise HTTPException(400, "净值型产品请填写大于 0 的单位净值")
        lg.upsert_nav_rows(db, inst.id, [{"date": day.isoformat(), "unit_nav": float(u), "acc_nav": payload.get("acc_nav") or float(u), "change_pct": payload.get("change_pct")}], "manual", _tenant())
    lg.auto_confirm_pending_for_nav(db, inst.id, _tenant())
    return {"ok": True, "instrument_id": inst.id, "date": day.isoformat()}


@app.get("/api/transactions")
def list_txs(status: str | None = None, limit: int = 500, db: Session = Depends(get_db)):
    q = select(Transaction).where(Transaction.tenant_id == _tenant())
    if status:
        q = q.where(Transaction.status == status)  # 先按状态过滤再 limit，避免较早的在途被截掉
    q = q.order_by(Transaction.id.desc()).limit(min(limit, 2000))
    rows = db.scalars(q).all()
    imap = {i.id: i.name for i in db.scalars(select(Instrument).where(Instrument.tenant_id == _tenant())).all()}
    amap = {a.id: a.name for a in db.scalars(select(Account).where(Account.tenant_id == _tenant())).all()}
    return [lg.tx_to_dict(t) | {"instrument_name": imap.get(t.instrument_id, ""), "account_name": amap.get(t.account_id, "")} for t in rows]


@app.post("/api/transactions/{tx_id}/confirm")
def confirm_tx(tx_id: int, payload: sch.ConfirmIn, db: Session = Depends(get_db)):
    try:
        return lg.tx_to_dict(lg.confirm_transaction(db, tx_id, payload.model_dump(), _tenant()))
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.post("/api/transactions/{tx_id}/cancel")
def cancel_tx(tx_id: int, db: Session = Depends(get_db)):
    tx = db.scalar(select(Transaction).where(Transaction.id == tx_id, Transaction.tenant_id == _tenant()))
    if not tx:
        raise HTTPException(404, "流水不存在")
    if tx.status != "pending":
        raise HTTPException(400, "只有待确认流水可取消；已确认流水请删除（系统会做超卖保护校验）")
    tx.status = "cancelled"
    db.commit()
    return lg.tx_to_dict(tx)


@app.delete("/api/transactions/{tx_id}")
def delete_tx(tx_id: int, db: Session = Depends(get_db)):
    try:
        lg.delete_transaction_checked(db, tx_id, _tenant())
        return {"ok": True}
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.post("/api/transactions/restore")
def restore_tx(body: dict = Body(...), db: Session = Depends(get_db)):
    """按原始落库字段精确恢复单条流水（撤销删除用），按 external_ref 幂等去重、不写余额副作用。"""
    try:
        return {"ok": True, "transaction": lg.restore_transaction_exact(db, body, _tenant())}
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.post("/api/balances")
def create_balance(payload: sch.BalanceSnapshotIn, db: Session = Depends(get_db)):
    try:
        b = lg.upsert_balance_snapshot(db, payload.model_dump(), _tenant())
        return {"id": b.id, "instrument_id": b.instrument_id, "snapshot_date": b.snapshot_date.isoformat(), "balance": b.balance, "flow_amount": b.flow_amount}
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.get("/api/quotas")
def list_quotas(instrument_id: int | None = None, db: Session = Depends(get_db)):
    q = select(QuotaSnapshot).where(QuotaSnapshot.tenant_id == _tenant()).order_by(QuotaSnapshot.captured_at.desc()).limit(500)
    rows = db.scalars(q).all()
    if instrument_id is not None:
        rows = [r for r in rows if r.instrument_id == instrument_id]
    imap = {i.id: i.name for i in db.scalars(select(Instrument).where(Instrument.tenant_id == _tenant())).all()}
    now = datetime.now()
    return [lg.quota_to_dict(r, now) | {"instrument_name": imap.get(r.instrument_id, ""), "db_instrument_id": r.instrument_id} for r in rows]


@app.post("/api/quotas")
def create_quota(payload: sch.QuotaSnapshotIn, db: Session = Depends(get_db)):
    try:
        q = lg.add_quota_snapshot(db, payload.model_dump(), _tenant())
        return lg.quota_to_dict(q)
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.delete("/api/quotas/{quota_id}")
def delete_quota(quota_id: int, db: Session = Depends(get_db)):
    from sqlalchemy import delete as sql_delete
    q = db.scalar(select(QuotaSnapshot).where(QuotaSnapshot.id == quota_id, QuotaSnapshot.tenant_id == _tenant()))
    if q:
        db.execute(sql_delete(QuotaSnapshot).where(QuotaSnapshot.id == q.id))
        db.commit()
    return {"ok": True}


@app.post("/api/collector/quota")
def collector_quota(payload: list[sch.QuotaSnapshotIn], request: Request, db: Session = Depends(get_db)):
    """本机只读采集器批量上传额度快照接口（受全局访问令牌或本地回环保护）。"""
    import os
    token_cfg = os.environ.get("NAVPULSE_COLLECTOR_TOKEN", "")
    client_host = request.client.host if request.client else ""
    is_loopback = client_host in ("127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1")
    if not is_loopback:
        if not token_cfg:
            raise HTTPException(403, "非本机来源调用采集上传接口必须先配置 NAVPULSE_COLLECTOR_TOKEN")
        if request.headers.get("X-Collector-Token") != token_cfg:
            raise HTTPException(401, "采集器令牌无效")
    if len(payload) > 100:
        raise HTTPException(400, "单次最多提交 100 条额度快照")
    saved, errs = 0, []
    for item in payload:
        try:
            lg.add_quota_snapshot(db, item.model_dump() | {"source": "collector"}, _tenant())
            saved += 1
        except Exception as exc:
            errs.append(str(exc)[:120])
    return {"ok": saved > 0 or not payload, "saved": saved, "errors": errs}


SAFE_QUOTA_DOMAINS = {"www.cmbchina.com", "cfweb.paas.cmbchina.com", "www.bocwm.cn", "www.icbc.com.cn", "sinfo.ccb.com"}


@app.post("/api/quota/probe-public")
def probe_public_quota(payload: dict = Body(...), db: Session = Depends(get_db)):
    """仅对严格白名单的官方公开产品页做单页只读探测；带 SSRF 内网地址校验，不登录、不绕验证。"""
    url = (payload.get("url") or "").strip()
    inst_id = payload.get("instrument_id")
    channel = payload.get("channel") or ""
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or host not in SAFE_QUOTA_DOMAINS:
        raise HTTPException(400, f"为保护内网安全，公开额度探测仅允许官方白名单域名：{sorted(SAFE_QUOTA_DOMAINS)}")
    try:
        infos = socket.getaddrinfo(host, 443, proto=socket.IPPROTO_TCP)
        for info in infos:
            ip = ipaddress.ip_address(info[4][0])
            if ip.is_private or ip.is_loopback or ip.is_reserved or ip.is_link_local:
                raise HTTPException(400, "目标域名解析到非公开地址，已拒绝")
    except socket.gaierror as exc:
        raise HTTPException(400, f"域名解析失败：{exc}")

    try:
        body, meta = request_text("GET", url, min_interval=2.0, retries=0, allow_redirects=False)
    except Exception as exc:
        return {"ok": False, "error": str(exc), "hint": "页面可能拦截非浏览器访问或需动态渲染；请直接在浏览器查看后一键打卡，或粘贴页面文字自动识别。"}
    soup = BeautifulSoup(body, "html.parser")
    text = re_sub_ws(soup.get_text(" ", strip=True))
    suggestion = imp.parse_paste_text(text[:20000], channel).get("quota_suggestion")
    # 同时尝试直接抓“剩余公开额度”字段值
    import re as _re
    m = _re.search(r'剩余公开额度\s*[:：]?\s*([\d,]+(?:\.\d+)?|--|-|充足)', text)
    if m and inst_id:
        raw_v = m.group(1)
        st = "sold_out" if raw_v in ("0", "0.00") else ("unknown" if raw_v in ("--", "-", "充足") else "available")
        qamt = None if raw_v in ("--", "-", "充足") else to_float(raw_v.replace(",", ""), True)
        suggestion = {
            "channel": channel or "招商银行公开页", "status": st, "quota_amount": qamt,
            "raw_text": f"公开页原文：剩余公开额度 {raw_v}", "note": "自动只读探测公开页字段",
        }
    if not suggestion:
        return {"ok": False, "page_chars": len(text), "hint": "页面未返回可直接解析的静态额度字段（动态页或被拦截）。不会编造额度；请用一键打卡或粘贴文字识别。"}
    saved = None
    if inst_id and payload.get("save", False):
        inst = db.scalar(select(Instrument).where(Instrument.id == int(inst_id), Instrument.tenant_id == _tenant()))
        if inst:
            allowed_status = suggestion["status"] if suggestion["status"] in ("ample", "available", "limited", "sold_out", "closed", "unknown") else "unknown"
            q = lg.add_quota_snapshot(db, {
                "instrument_id": inst.id, "channel": suggestion["channel"], "status": allowed_status,
                "quota_amount": suggestion["quota_amount"], "raw_text": suggestion["raw_text"],
                "source": "public_page", "ttl_minutes": int(payload.get("ttl_minutes") or 30),
                "note": suggestion["note"],
            }, _tenant())
            saved = lg.quota_to_dict(q)
    return {"ok": True, "suggestion": suggestion, "saved": saved, "url": url}


def re_sub_ws(s: str) -> str:
    import re
    return re.sub(r"\s+", " ", s)


@app.get("/api/rules")
def list_rules(db: Session = Depends(get_db)):
    rows = db.scalars(select(AlertRule).where(AlertRule.tenant_id == _tenant()).order_by(AlertRule.id)).all()
    imap = {i.id: i.name for i in db.scalars(select(Instrument).where(Instrument.tenant_id == _tenant())).all()}
    return [{
        "id": r.id, "name": r.name, "enabled": r.enabled, "scope": r.scope, "instrument_id": r.instrument_id,
        "instrument_name": imap.get(r.instrument_id) if r.instrument_id else "全部适用产品",
        "channel": r.channel, "metric": r.metric, "operator": r.operator, "threshold": r.threshold,
        "cooldown_minutes": r.cooldown_minutes, "note": r.note,
        "last_triggered_at": r.last_triggered_at.isoformat(sep=" ", timespec="seconds") if r.last_triggered_at else None,
    } for r in rows]


@app.post("/api/rules")
def create_rule(payload: sch.AlertRuleIn, db: Session = Depends(get_db)):
    r = AlertRule(tenant_id=_tenant(), **payload.model_dump())
    db.add(r)
    db.commit()
    db.refresh(r)
    return {"id": r.id, "name": r.name}


@app.patch("/api/rules/{rule_id}")
def update_rule(rule_id: int, payload: dict = Body(...), db: Session = Depends(get_db)):
    r = db.scalar(select(AlertRule).where(AlertRule.id == rule_id, AlertRule.tenant_id == _tenant()))
    if not r:
        raise HTTPException(404, "规则不存在")
    for f in ("enabled", "name", "threshold", "operator", "cooldown_minutes"):
        if f in payload:
            setattr(r, f, payload[f])
    db.commit()
    return {"ok": True}


@app.delete("/api/rules/{rule_id}")
def delete_rule(rule_id: int, db: Session = Depends(get_db)):
    r = db.scalar(select(AlertRule).where(AlertRule.id == rule_id, AlertRule.tenant_id == _tenant()))
    if r:
        db.delete(r)
        db.commit()
    return {"ok": True}


@app.post("/api/rules/evaluate")
def evaluate_rules_now(db: Session = Depends(get_db)):
    return al.run_rules_once(db, notify=True, tenant_id=_tenant())


@app.get("/api/alerts")
def list_alerts(limit: int = 100, db: Session = Depends(get_db)):
    rows = db.scalars(select(AlertEvent).where(AlertEvent.tenant_id == _tenant()).order_by(AlertEvent.triggered_at.desc()).limit(min(limit, 500))).all()
    return [{
        "id": e.id, "rule_id": e.rule_id, "severity": e.severity, "category": e.category, "title": e.title,
        "message": e.message, "triggered_at": e.triggered_at.isoformat(sep=" ", timespec="seconds"),
        "delivered": e.delivered, "delivery_note": e.delivery_note, "ack": e.ack,
    } for e in rows]


@app.post("/api/alerts/{event_id}/ack")
def ack_alert(event_id: int, db: Session = Depends(get_db)):
    e = db.scalar(select(AlertEvent).where(AlertEvent.id == event_id, AlertEvent.tenant_id == _tenant()))
    if e:
        e.ack = True
        db.commit()
    return {"ok": True}


@app.post("/api/alerts/ack-all")
def ack_all_alerts(db: Session = Depends(get_db)):
    for e in db.scalars(select(AlertEvent).where(AlertEvent.tenant_id == _tenant(), AlertEvent.ack == False)).all():  # noqa: E712
        e.ack = True
    db.commit()
    return {"ok": True}


@app.get("/api/signals")
def signals(db: Session = Depends(get_db)):
    return al.build_signal_feed(db, _tenant())


@app.post("/api/sync/funds")
def sync_funds(body: dict = Body(...), db: Session = Depends(get_db)):
    codes = body.get("codes") or ([body["code"]] if body.get("code") else [])
    return sy.sync_funds_batch(db, codes, pages=int(body.get("pages") or 1), watch=bool(body.get("watch", True)), asset_type_hint=body.get("asset_type"), tenant_id=_tenant())


@app.post("/api/sync/quotes")
def sync_quotes(body: dict = Body(...), db: Session = Depends(get_db)):
    return sy.sync_quotes_batch(db, body.get("secids") or [], create_missing=bool(body.get("create_missing", True)), asset_type=body.get("asset_type"), tenant_id=_tenant())


@app.get("/api/market/repo-rates")
def repo_rates(refresh: bool = False, db: Session = Depends(get_db)):
    cache = CACHE_DIR / "repo_rates.json"
    if not refresh and cache.exists() and (datetime.now().timestamp() - cache.stat().st_mtime < 300):
        import json
        return json.loads(cache.read_text(encoding="utf-8"))
    try:
        return sy.sync_repo_rates(db, _tenant())
    except Exception as exc:
        raise HTTPException(400, str(exc))


@app.get("/api/search/funds")
def search_funds(q: str = Query(min_length=1, max_length=40), limit: int = 20):
    try:
        return em.search_funds(q, min(max(limit, 1), 50))
    except Exception as exc:
        raise HTTPException(400, str(exc))


@app.get("/api/search/bocwm")
def search_bocwm(q: str = Query(default="", max_length=60), limit: int = 30, refresh: bool = False, db: Session = Depends(get_db)):
    try:
        if refresh:
            boc.fetch_catalog(force=True)
        arr = boc.search_catalog(q, min(max(limit, 1), 100))
    except Exception as exc:
        raise HTTPException(400, f"中银产品目录暂不可用：{exc}")
    existing = {i.share_code.upper(): i for i in db.scalars(select(Instrument).where(Instrument.tenant_id == _tenant(), Instrument.provider == "bocwm")).all()}
    out = []
    for it in arr:
        ex = existing.get(it["share_code"].upper())
        out.append({**it, "db_id": ex.id if ex else None, "reg_code": ex.reg_code if ex else "", "watchlisted": ex.watchlisted if ex else False, "in_db": ex is not None})
    # 查询关键词若形如登记编码 Z/C+13位 且目录内找不到，给明确解释
    return {"items": out, "catalog_cached": boc.CATALOG_CACHE.exists(), "note": "仅含中银理财份额目录；其他理财子公司需在后续适配器或 CSV/手动档案中接入"}


@app.post("/api/sync/bocwm")
def sync_bocwm(body: dict = Body(...), db: Session = Depends(get_db)):
    codes = body.get("share_codes") or ([body["share_code"]] if body.get("share_code") else [])
    try:
        return sy.sync_bocwm_batch(db, codes, pages=int(body.get("pages") or 1), tenant_id=_tenant())
    except Exception as exc:
        raise HTTPException(400, str(exc))


@app.post("/api/sync/bocwm-catalog")
def sync_bocwm_catalog(body: dict = Body(default={}), db: Session = Depends(get_db)):
    try:
        arr = boc.fetch_catalog(force=bool(body.get("force", False)))
        return {"ok": True, "count": len(arr), "updated_at": datetime.now().isoformat(timespec="seconds")}
    except Exception as exc:
        raise HTTPException(400, str(exc))


@app.post("/api/sync/watchlist")
def sync_watchlist(db: Session = Depends(get_db)):
    res = sy.refresh_watchlist(db, _tenant())
    alerts_res = al.run_rules_once(db, notify=True, tenant_id=_tenant())
    return {"ok": True, "sync": res, "alerts": alerts_res}


@app.post("/api/sync/bank")
def sync_bank_one(body: dict = Body(...), db: Session = Depends(get_db)):
    """按银行来源（icbc/cmb/ccb/bocwm）同步单只产品净值或万份收益。"""
    source = (body.get("source") or "").strip().lower()
    code = (body.get("code") or "").strip()
    if not code:
        raise HTTPException(400, "缺少份额代码 code")
    pages = max(1, min(int(body.get("pages") or 1), 5))
    ch = body.get("channel_org") or ""
    try:
        if source == "icbc":
            return sy.sync_icbc_product(db, code, pages=pages, channel_org=ch or "工商银行", tenant_id=_tenant())
        if source == "cmb":
            return sy.sync_cmb_product(db, code, pages=pages, channel_org=ch or "招商银行", tenant_id=_tenant())
        if source == "ccb":
            return sy.sync_ccb_product(db, code, channel_org=ch or "建设银行", tenant_id=_tenant())
        if source == "bocwm":
            return sy.sync_bocwm_product(db, code, pages=pages, channel_org=ch, tenant_id=_tenant())
    except Exception as exc:
        db.rollback()
        raise HTTPException(400, str(exc))
    raise HTTPException(400, "不支持的银行来源（可选 icbc / cmb / ccb / bocwm）")


@app.post("/api/instruments/{inst_key:path}/refresh")
def refresh_instrument_endpoint(inst_key: str, db: Session = Depends(get_db)):
    try:
        return sy.refresh_single_instrument(db, inst_key, _tenant())
    except ValueError as exc:
        raise HTTPException(404, str(exc))
    except Exception as exc:
        db.rollback()
        raise HTTPException(400, str(exc))


@app.get("/api/compare")
def compare_instruments(keys: str = Query(..., min_length=1, max_length=500), db: Session = Depends(get_db)):
    ks = [k.strip() for k in keys.split(",") if k.strip()]
    return {"items": sy.build_compare_bundles(db, ks, _tenant())}


import threading as _threading

_BANK_POOL_SEED = {"running": False, "done": 0, "total": 0, "message": ""}
_BANK_POOL_LOCK = _threading.Lock()


@app.get("/api/public-bank-pool")
def public_bank_pool(db: Session = Depends(get_db)):
    insts = db.scalars(select(Instrument).where(
        Instrument.tenant_id == _tenant(), Instrument.asset_type == "bank_wealth",
        Instrument.provider.in_(["bocwm", "icbc", "cmb", "ccb"]),
    )).all()
    keys = [i.provider_key for i in insts if not (lg.safe_json(i.meta_json).get("demo_seed"))]
    return {"items": sy.build_compare_bundles(db, keys, _tenant()), "seed_state": dict(_BANK_POOL_SEED)}


@app.post("/api/public-bank-pool/seed")
def seed_public_bank_pool():
    import threading
    with _BANK_POOL_LOCK:
        if _BANK_POOL_SEED["running"]:
            return {"ok": True, "already_running": True, "state": dict(_BANK_POOL_SEED)}
        _BANK_POOL_SEED.update({"running": True, "done": 0, "total": 0, "message": "正在拉取精选银行池…"})

    def _run():
        from .db import SessionLocal as _SL
        s = _SL()
        try:
            icbc_codes = ["20G2901B", "DZZQ1901", "23G2000E", "18G0101J"]
            cmb_codes = ["7007", "107601A", "107388A"]
            boc_codes = ["LXTT54A", "WFGPJAY7DCYQA", "CYQESGYX14DA"]
            ccb_codes = ["JXFXZDCY30D070302", "2501XO042A0000000"]
            total = len(icbc_codes) + len(cmb_codes) + len(boc_codes) + len(ccb_codes)
            _BANK_POOL_SEED["total"] = total
            for fn, lst, label in [
                (lambda c: sy.sync_icbc_product(s, c, pages=1, watch=False, tenant_id=_tenant()), icbc_codes, "工行"),
                (lambda c: sy.sync_cmb_product(s, c, pages=1, watch=False, tenant_id=_tenant()), cmb_codes, "招行"),
                (lambda c: sy.sync_bocwm_product(s, c, pages=1, watch=False, tenant_id=_tenant()), boc_codes, "中银"),
                (lambda c: sy.sync_ccb_product(s, c, pages=1, watch=False, tenant_id=_tenant()), ccb_codes, "建行"),
            ]:
                for code in lst:
                    try:
                        fn(code)
                        _BANK_POOL_SEED["message"] = f"已同步{label} {code}"
                    except Exception as exc:
                        s.rollback()
                        _BANK_POOL_SEED["message"] = f"{code} 暂未成功：{str(exc)[:60]}"
                    _BANK_POOL_SEED["done"] += 1
        finally:
            s.close()
            _BANK_POOL_SEED["running"] = False

    threading.Thread(target=_run, daemon=True, name="np-seed-bank-pool").start()
    return {"ok": True, "started": True, "state": dict(_BANK_POOL_SEED)}


@app.get("/api/ccb/catalog")
def ccb_catalog_query(keyword: str = "", manager: str = "", only_income: bool = False, sort_by: str = "date",
                      limit: int = 40, offset: int = 0):
    from .services import ccb_catalog as cc
    items = cc.search_local_catalog(keyword, limit=limit, manager=manager, only_income=only_income, sort_by=sort_by, offset=offset)
    total = cc.count_filtered(keyword, manager, only_income)
    return {"items": items, "total_filtered": total, "state": cc.progress()}


@app.post("/api/ccb/catalog/refresh")
def ccb_catalog_refresh(body: dict = Body(default={})):
    from .services import ccb_catalog as cc
    sp = body.get("start_page")
    ep = body.get("end_page")
    return cc.start_background_refresh(int(sp) if sp else None, int(ep) if ep else None)


@app.get("/api/ccb/catalog/progress")
def ccb_catalog_progress():
    from .services import ccb_catalog as cc
    return cc.progress()


@app.post("/api/ccb/lookup-code")
def ccb_lookup_and_add(body: dict = Body(...), db: Session = Depends(get_db)):
    """按 17 位产品代码精确查询建行目录并同步历史净值（1 次列表请求 + 历史序列）。"""
    code = (body.get("code") or "").strip()
    if not code:
        raise HTTPException(400, "请输入建行产品代码")
    from .services import ccb_catalog as cc
    try:
        raw = ccb.find_by_code(code)
        # 顺手写入本地目录缓存
        cache = cc.merge_items(cc.load_cache(), [raw])
        cc._save_cache(cache)
        res = sy.sync_ccb_product(db, raw["product_code"], item_hint=raw, channel_org=body.get("channel_org") or "建设银行", tenant_id=_tenant())
        return {"ok": True, "result": res}
    except Exception as exc:
        db.rollback()
        raise HTTPException(400, str(exc))


@app.get("/api/search/unified")
def search_unified(q: str = Query(min_length=1, max_length=500), limit: int = 10, db: Session = Depends(get_db)):
    return sa.unified_search(db, q, limit=min(max(limit, 4), 30), tenant_id=_tenant())


@app.post("/api/quick-add")
def quick_add_endpoint(body: dict = Body(...), db: Session = Depends(get_db)):
    q = str(body.get("q") or "").strip()
    if not q:
        raise HTTPException(400, "请输入或粘贴产品代码/名称/链接")
    return sa.quick_add(db, q, channel_org=str(body.get("channel_org") or ""), watchlisted=bool(body.get("watchlisted", True)), tenant_id=_tenant(),
                        preferred_provider_key=str(body.get("preferred_provider_key") or ""))


@app.post("/api/import/parse-text")
def parse_text_endpoint(payload: sch.PasteParseIn):
    return imp.parse_paste_text(payload.text, payload.channel)


@app.post("/api/import/csv")
def import_csv_endpoint(payload: sch.CsvImportIn, db: Session = Depends(get_db)):
    try:
        return imp.import_csv_transactions(db, payload.csv_text, payload.account_id, _tenant())
    except Exception as exc:
        raise HTTPException(400, str(exc))


@app.get("/api/import/csv-template")
def csv_template_endpoint():
    return PlainTextResponse(imp.csv_template(), media_type="text/csv; charset=utf-8")


@app.get("/api/export/transactions.csv")
def export_tx_csv(db: Session = Depends(get_db)):
    return Response(content=lg.transactions_csv(db, _tenant()), media_type="text/csv; charset=utf-8", headers={"Content-Disposition": "attachment; filename=transactions.csv"})


@app.get("/api/export/backup.json")
def export_backup(db: Session = Depends(get_db)):
    import json
    data = bk.export_all_json(db, _tenant())
    fname = f"navpulse-backup-{date.today().isoformat()}.json"
    return Response(content=json.dumps(data, ensure_ascii=False, indent=2), media_type="application/json", headers={"Content-Disposition": f'attachment; filename="{fname}"'})


@app.post("/api/import/backup")
def import_backup(body: dict = Body(...), db: Session = Depends(get_db)):
    try:
        payload = body.get("payload") if "payload" in body else body
        return bk.import_backup_json(db, payload, _tenant())
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.post("/api/demo/seed")
def demo_seed(db: Session = Depends(get_db)):
    res = lg.seed_demo(db, _tenant())
    # 演示持仓加两条客观观察规则，便于查看规则流效果
    if not db.scalar(select(AlertRule).where(AlertRule.tenant_id == _tenant(), AlertRule.name == "演示：万份收益偏低观察")):
        db.add(AlertRule(tenant_id=_tenant(), name="演示：万份收益偏低观察", metric="wanshou", operator="lt", threshold=0.21, cooldown_minutes=120, scope="instrument", note="演示规则（客观阈值示例）"))
        db.commit()
    al.run_rules_once(db, notify=False, tenant_id=_tenant())
    return res


@app.post("/api/demo/clear")
def demo_clear(db: Session = Depends(get_db)):
    return lg.clear_demo(db, _tenant())


@app.get("/api/settings")
def get_settings(db: Session = Depends(get_db)):
    out = {}
    for k in ALLOWED_SETTING_KEYS:
        val = al.get_setting(db, k, "inapp" if k == "notify_channel" else "")
        out[k] = "__SET__" if k == "smtp_pass" and val else val
    return out


@app.put("/api/settings")
def put_settings(payload: dict = Body(...), db: Session = Depends(get_db)):
    for k, v in payload.items():
        if k not in ALLOWED_SETTING_KEYS:
            continue
        if k == "smtp_pass" and v == "__SET__":
            continue
        al.set_setting(db, k, str(v or ""))
    return {"ok": True}


@app.post("/api/settings/test-notify")
def test_notify(db: Session = Depends(get_db)):
    ok, note = al.send_notification(db, "份额观测台 · 推送通道测试", f"这是一条测试通知。发送时间：{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}。收到即说明通道配置生效。")
    return {"ok": ok, "message": note}


@app.get("/api/fetch-logs")
def fetch_logs(limit: int = 60, db: Session = Depends(get_db)):
    rows = db.scalars(select(FetchLog).order_by(FetchLog.created_at.desc()).limit(min(limit, 200))).all()
    return [{
        "id": r.id, "provider": r.provider, "action": r.action, "instrument_id": r.instrument_id,
        "status": r.status, "latency_ms": r.latency_ms, "records_count": r.records_count,
        "source_as_of": r.source_as_of, "message": r.message, "created_at": r.created_at.isoformat(sep=" ", timespec="seconds"),
    } for r in rows]


# 前端静态文件挂载在 API 路由之后（html=True 支持根路径 index.html）
if FRONTEND_DIR.exists():
    app.mount("/", StaticFiles(directory=str(FRONTEND_DIR), html=True), name="frontend")
