from __future__ import annotations

import sqlite3
from datetime import datetime, timedelta

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import DATA_DIR, DATABASE_URL, DEFAULT_TENANT_ID
from ..models import (
    Account, AlertRule, BalanceSnapshot, FetchLog, IncomePoint, Instrument,
    MarketQuote, NavPoint, QuotaSnapshot, Transaction,
)
from . import ledger as lg

BACKUP_DIR = DATA_DIR / "backups"


def export_all_json(db: Session, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    accs = db.scalars(select(Account).where(Account.tenant_id == tenant_id)).all()
    insts = db.scalars(select(Instrument).where(Instrument.tenant_id == tenant_id)).all()
    txs = db.scalars(select(Transaction).where(Transaction.tenant_id == tenant_id)).all()
    bals = db.scalars(select(BalanceSnapshot).where(BalanceSnapshot.tenant_id == tenant_id)).all()
    quotas = db.scalars(select(QuotaSnapshot).where(QuotaSnapshot.tenant_id == tenant_id)).all()
    rules = db.scalars(select(AlertRule).where(AlertRule.tenant_id == tenant_id)).all()
    nps = db.scalars(select(NavPoint).where(NavPoint.tenant_id == tenant_id).limit(50000)).all()
    ips = db.scalars(select(IncomePoint).where(IncomePoint.tenant_id == tenant_id).limit(50000)).all()

    acc_name = {a.id: a.name for a in accs}
    inst_key = {i.id: i.provider_key for i in insts}
    return {
        "app": "NavPulse", "schema_version": 2, "exported_at": datetime.now().isoformat(timespec="seconds"),
        "accounts": [{"name": a.name, "channel_org": a.channel_org, "account_type": a.account_type, "note": a.note} for a in accs],
        "instruments": [lg.instrument_to_dict(i) for i in insts],
        "transactions": [{
            "account_id": t.account_id, "account_name": acc_name.get(t.account_id, ""), "channel_org": next((a.channel_org for a in accs if a.id == t.account_id), ""),
            "instrument_key": inst_key.get(t.instrument_id, ""), "side": t.side, "status": t.status,
            "order_date": t.order_date.isoformat(), "confirm_date": t.confirm_date.isoformat() if t.confirm_date else None,
            "expected_confirm_date": t.expected_confirm_date.isoformat() if t.expected_confirm_date else None,
            "amount": t.amount, "shares": t.shares, "nav": t.nav, "fee": t.fee, "net_amount": t.net_amount,
            "note": t.note, "external_ref": t.external_ref, "is_transfer": bool(t.is_transfer),
        } for t in txs],
        "balances": [{
            "instrument_key": inst_key.get(b.instrument_id, ""), "account_name": acc_name.get(b.account_id or 0, ""),
            "snapshot_date": b.snapshot_date.isoformat(), "balance": b.balance, "flow_amount": b.flow_amount, "note": b.note,
        } for b in bals],
        "quotas": [{
            "instrument_key": inst_key.get(q.instrument_id, ""), "channel": q.channel, "status": q.status,
            "quota_amount": q.quota_amount, "raw_text": q.raw_text, "captured_at": q.captured_at.isoformat(),
            "ttl_minutes": q.ttl_minutes, "source": q.source, "note": q.note,
        } for q in quotas],
        "rules": [{
            "name": r.name, "enabled": r.enabled, "metric": r.metric, "operator": r.operator,
            "threshold": r.threshold, "instrument_key": inst_key.get(r.instrument_id) if r.instrument_id else None,
            "channel": r.channel, "cooldown_minutes": r.cooldown_minutes, "note": r.note,
        } for r in rules],
        "nav_points": [{"instrument_key": inst_key.get(n.instrument_id, ""), "date": n.nav_date.isoformat(), "unit_nav": n.unit_nav, "acc_nav": n.acc_nav, "change_pct": n.change_pct, "source": n.source} for n in nps if n.instrument_id in inst_key],
        "income_points": [{"instrument_key": inst_key.get(i.instrument_id, ""), "date": i.income_date.isoformat(), "wanshou": i.wanshou, "yield7d_pct": i.yield7d_pct, "source": i.source} for i in ips if i.instrument_id in inst_key],
    }


def import_backup_json(db: Session, payload: dict, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    """精确幂等恢复：流水使用落库原字段（不重算、不写余额副作用），按 external_ref 去重，任一失败整体回滚。"""
    if not isinstance(payload, dict) or payload.get("app") != "NavPulse":
        raise ValueError("不是有效的 NavPulse 备份文件（缺少 app=NavPulse 标识）")

    try:
        acc_map: dict[str, int] = {}
        for a in payload.get("accounts") or []:
            obj = db.scalar(select(Account).where(Account.tenant_id == tenant_id, Account.name == a["name"]))
            if obj is None:
                obj = Account(tenant_id=tenant_id, name=a["name"], channel_org=a.get("channel_org") or "", account_type=a.get("account_type") or "mixed", note=a.get("note") or "")
                db.add(obj)
                db.flush()
            acc_map[a["name"]] = obj.id

        inst_map: dict[str, int] = {}
        for i in payload.get("instruments") or []:
            d = dict(i)
            meta = d.pop("meta", {}) or {}
            d.pop("id", None)
            d.pop("asset_label", None)
            d["meta"] = meta
            obj = lg.upsert_instrument(db, d, tenant_id, preserve_existing_kind=True)
            inst_map[i["provider_key"]] = obj.id

        counts = {"transactions": 0, "balances": 0, "quotas": 0, "rules": 0, "nav_points": 0, "income_points": 0}

        # 先恢复行情净值序列，使历史状态可计算
        for n in payload.get("nav_points") or []:
            iid = inst_map.get(n["instrument_key"])
            if iid:
                lg.upsert_nav_rows(db, iid, [{"date": n["date"], "unit_nav": n["unit_nav"], "acc_nav": n["acc_nav"], "change_pct": n["change_pct"]}], n.get("source") or "backup", tenant_id)
                counts["nav_points"] += 1
        for inc in payload.get("income_points") or []:
            iid = inst_map.get(inc["instrument_key"])
            if iid:
                lg.upsert_income_rows(db, iid, [{"date": inc["date"], "wanshou": inc["wanshou"], "yield7d_pct": inc["yield7d_pct"]}], inc.get("source") or "backup", tenant_id)
                counts["income_points"] += 1

        # 先恢复手工余额快照，再精确恢复流水（单数据源：流水不再触发余额写入，彻底无重复加钱/取款顺序报错）
        for b in payload.get("balances") or []:
            iid = inst_map.get(b["instrument_key"])
            if iid:
                acc_id = acc_map.get(b.get("account_name") or "", 0) if b.get("account_name") else 0
                lg.upsert_balance_snapshot(db, {
                    "instrument_id": iid, "account_id": acc_id, "snapshot_date": b["snapshot_date"],
                    "balance": b["balance"], "flow_amount": b.get("flow_amount") or 0.0, "note": b.get("note") or "",
                }, tenant_id)
                counts["balances"] += 1

        for t in payload.get("transactions") or []:
            iid = inst_map.get(t["instrument_key"])
            if not iid:
                continue
            acc_id = acc_map.get(t.get("account_name") or "", 0)
            if not acc_id:
                ch = t.get("channel_org") or t.get("account_name") or "备份恢复账户"
                existing_acc = db.scalar(select(Account).where(Account.tenant_id == tenant_id, Account.channel_org == ch).order_by(Account.id))
                if existing_acc:
                    acc_id = existing_acc.id
                else:
                    acc_obj = Account(tenant_id=tenant_id, name=ch if ch not in [a["name"] for a in payload.get("accounts") or []] else f"{ch}·备份账户", channel_org=ch)
                    db.add(acc_obj)
                    db.flush()
                    acc_id = acc_obj.id
            before_cnt = db.query(Transaction).filter(Transaction.tenant_id == tenant_id, Transaction.external_ref == (t.get("external_ref") or "")).count() if t.get("external_ref") else 0
            lg.restore_transaction_exact(db, {
                "account_id": acc_id, "instrument_id": iid, "side": t["side"], "status": t.get("status") or "confirmed",
                "order_date": t["order_date"], "confirm_date": t.get("confirm_date"), "expected_confirm_date": t.get("expected_confirm_date"),
                "amount": t.get("amount"), "shares": t.get("shares"), "nav": t.get("nav"), "fee": t.get("fee"),
                "net_amount": t.get("net_amount"), "note": t.get("note") or "", "external_ref": t.get("external_ref") or "",
                "is_transfer": bool(t.get("is_transfer")),
            }, tenant_id)
            if not before_cnt and t.get("external_ref"):
                counts["transactions"] += 1

        for q in payload.get("quotas") or []:
            iid = inst_map.get(q["instrument_key"])
            if iid:
                lg.add_quota_snapshot(db, {
                    "instrument_id": iid, "channel": q["channel"], "status": q["status"],
                    "quota_amount": q.get("quota_amount"), "raw_text": q.get("raw_text") or "",
                    "captured_at": q.get("captured_at"), "ttl_minutes": q.get("ttl_minutes") or 60,
                    "source": q.get("source") or "import", "note": q.get("note") or "",
                }, tenant_id)
                counts["quotas"] += 1

        for r in payload.get("rules") or []:
            iid = inst_map.get(r["instrument_key"]) if r.get("instrument_key") else None
            # 按完整业务维度去重，不再只靠名称误删其他产品的同名规则（Codex #35）
            dup = db.scalar(select(AlertRule).where(
                AlertRule.tenant_id == tenant_id, AlertRule.name == r["name"], AlertRule.metric == r["metric"],
                AlertRule.channel == (r.get("channel") or ""), AlertRule.instrument_id == iid,
            ).limit(1))
            if dup:
                continue
            db.add(AlertRule(
                tenant_id=tenant_id, name=r["name"], enabled=bool(r.get("enabled", True)),
                metric=r["metric"], operator=r.get("operator") or "gte", threshold=r.get("threshold"),
                instrument_id=iid, channel=r.get("channel") or "", cooldown_minutes=r.get("cooldown_minutes") or 360, note=r.get("note") or "",
            ))
            counts["rules"] += 1
        db.commit()
        return {"ok": True, "imported": counts}
    except Exception as exc:
        db.rollback()
        raise ValueError(f"备份恢复已整体回滚，未留下半截数据：{str(exc)[:180]}")


def create_sqlite_backup() -> str:
    if not DATABASE_URL.startswith("sqlite"):
        return ""
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    src_path = DATABASE_URL.replace("sqlite:///", "")
    dst_path = BACKUP_DIR / f"navpulse_{datetime.now().strftime('%Y%m%d_%H%M%S')}.db"
    src = sqlite3.connect(src_path)
    dst = sqlite3.connect(str(dst_path))
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()
    files = sorted(BACKUP_DIR.glob("navpulse_*.db"), key=lambda p: p.name, reverse=True)
    for old in files[14:]:
        try:
            old.unlink()
        except OSError:
            pass
    return str(dst_path)


def prune_old_logs(db: Session, days: int = 90) -> int:
    cutoff = datetime.now() - timedelta(days=days)
    rows = db.scalars(select(FetchLog).where(FetchLog.created_at < cutoff)).all()
    for r in rows:
        db.delete(r)
    db.commit()
    return len(rows)
