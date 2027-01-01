from __future__ import annotations

import threading
from datetime import datetime

from apscheduler.schedulers.background import BackgroundScheduler

from ..config import DEFAULT_TENANT_ID, ENABLE_SCHEDULER
from ..db import SessionLocal
from ..models import Instrument
from sqlalchemy import select

_scheduler: BackgroundScheduler | None = None
_locks = {
    "intraday": threading.Lock(),
    "nav_sync": threading.Lock(),
    "daily": threading.Lock(),
}


def job_intraday_estimates() -> None:
    """盘中轻量刷新：逆回购利率 + 持仓/自选场内行情 + 基金新版批量估值（1~2 个批量请求）。"""
    lock = _locks["intraday"]
    if not lock.acquire(blocking=False):
        return
    try:
        now = datetime.now()
        if now.weekday() >= 5:
            return
        from ..providers import eastmoney_fund as em
        from ..models import MarketQuote
        from . import sync as sy
        db = SessionLocal()
        try:
            try:
                sy.sync_repo_rates(db, tenant_id=DEFAULT_TENANT_ID)
            except Exception:
                pass
            insts = db.scalars(select(Instrument).where(Instrument.tenant_id == DEFAULT_TENANT_ID)).all()
            secids = [i.secid for i in insts if i.secid and i.provider == "tencent" and (i.watchlisted or i.unit_kind == "market")]
            if secids:
                sy.sync_quotes_batch(db, secids[:60], create_missing=False, tenant_id=DEFAULT_TENANT_ID)
            fcodes = [i.fund_code for i in insts if i.fund_code and i.unit_kind == "nav" and i.watchlisted]
            if fcodes:
                batch, _ = em.fetch_fund_latest_batch(fcodes[:100])
                bmap = {b["fund_code"]: b for b in batch}
                for inst in insts:
                    b = bmap.get(inst.fund_code or "")
                    if b and b.get("est_nav"):
                        db.add(MarketQuote(
                            tenant_id=DEFAULT_TENANT_ID, instrument_id=inst.id, quote_time=datetime.now(),
                            kind="estimate", price=float(b["est_nav"]), change_pct=b.get("est_change_pct"), source="tiantian_est",
                        ))
                db.commit()
        finally:
            db.close()
    finally:
        lock.release()


def job_nav_disclosure_sync() -> None:
    """披露巡检：低频同步自选与持仓净值/万份收益、自动确认、规则评估与滞后归因。"""
    lock = _locks["nav_sync"]
    if not lock.acquire(blocking=False):
        return
    try:
        from . import sync as sy, alerts as al
        db = SessionLocal()
        try:
            sy.refresh_watchlist(db, tenant_id=DEFAULT_TENANT_ID)
            al.run_rules_once(db, notify=True, tenant_id=DEFAULT_TENANT_ID)
            al.check_data_health_alerts(db, tenant_id=DEFAULT_TENANT_ID)
        finally:
            db.close()
    finally:
        lock.release()


def job_daily_maintenance() -> None:
    lock = _locks["daily"]
    if not lock.acquire(blocking=False):
        return
    try:
        from . import backup as bk
        db = SessionLocal()
        try:
            bk.create_sqlite_backup()
            bk.prune_old_logs(db, days=90)
        finally:
            db.close()
    finally:
        lock.release()


def start_scheduler() -> BackgroundScheduler | None:
    global _scheduler
    if not ENABLE_SCHEDULER:
        return None
    if _scheduler is not None and _scheduler.running:
        return _scheduler
    sc = BackgroundScheduler(timezone="Asia/Shanghai", job_defaults={"max_instances": 1, "coalesce": True, "misfire_grace_time": 600})
    sc.add_job(job_intraday_estimates, "cron", day_of_week="mon-fri", hour="9-15", minute="*/15", id="intraday", replace_existing=True)
    sc.add_job(job_nav_disclosure_sync, "cron", hour="8-23/2", minute=20, id="nav_sync", replace_existing=True)
    sc.add_job(job_daily_maintenance, "cron", hour=23, minute=40, id="daily_maint", replace_existing=True)
    sc.start()
    _scheduler = sc
    return sc


def stop_scheduler() -> None:
    global _scheduler
    if _scheduler is not None and _scheduler.running:
        _scheduler.shutdown(wait=False)
    _scheduler = None
