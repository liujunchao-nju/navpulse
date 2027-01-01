from __future__ import annotations

import csv
import hashlib
import io
import json
from datetime import date, datetime, timedelta

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from ..config import DEFAULT_TENANT_ID
from .. import quant_core as qc
from ..models import (
    Account, AlertEvent, AlertRule, BalanceSnapshot, FetchLog, Holiday, IncomePoint,
    Instrument, MarketQuote, NavPoint, QuotaSnapshot, Transaction,
)
from ..providers.tencent_quote import normalize_secid
from . import calc_pure as cp

ASSET_LABELS = {
    "bank_wealth": "银行理财",
    "money_fund": "货币/货基底层",
    "fund": "场外基金",
    "etf": "场内 ETF",
    "stock": "股票",
    "reverse_repo": "国债逆回购",
    "fixed_deposit": "定期存款/封闭产品",
    "demand_deposit": "活期/现金",
    "custom_nav": "手动净值产品",
}


def d(val) -> date | None:
    if val is None or val == "":
        return None
    return val if isinstance(val, date) else date.fromisoformat(str(val)[:10])


def dt(val) -> datetime | None:
    if val is None or val == "":
        return None
    if isinstance(val, datetime):
        return val.replace(tzinfo=None)
    return datetime.fromisoformat(str(val).replace("Z", "").replace("T", " ")[:19])


def safe_json(s: str | None, default=None):
    try:
        return json.loads(s or "")
    except Exception:
        return {} if default is None else default


def make_provider_key(data: dict) -> str:
    if data.get("provider_key"):
        return str(data["provider_key"]).strip()
    fc = (data.get("fund_code") or "").strip()
    sc = (data.get("share_code") or "").strip()
    sec = (data.get("secid") or "").strip()
    prov = data.get("provider") or "manual"
    at = data.get("asset_type") or "fund"
    if fc:
        return f"fund:{fc.zfill(6)}"
    if sec or at in ("etf", "stock", "reverse_repo"):
        return f"tencent:{normalize_secid(sec or sc)}"
    if sc:
        return f"{prov}:{sc}"
    digest = hashlib.sha1(f"{at}|{data.get('name')}|{data.get('channel_org')}".encode("utf-8")).hexdigest()[:12]
    return f"manual:{digest}"


def instrument_to_dict(inst: Instrument) -> dict:
    return {
        "id": inst.id, "provider_key": inst.provider_key, "asset_type": inst.asset_type,
        "asset_label": ASSET_LABELS.get(inst.asset_type, inst.asset_type),
        "name": inst.name, "manager_org": inst.manager_org, "channel_org": inst.channel_org,
        "share_code": inst.share_code, "fund_code": inst.fund_code, "reg_code": inst.reg_code,
        "secid": inst.secid, "external_id": inst.external_id, "provider": inst.provider,
        "unit_kind": inst.unit_kind, "term_text": inst.term_text, "confirm_t": inst.confirm_t,
        "risk_level": inst.risk_level, "currency": inst.currency, "watchlisted": inst.watchlisted,
        "meta": safe_json(inst.meta_json), "updated_at": inst.updated_at.isoformat(sep=" ", timespec="seconds") if inst.updated_at else None,
    }


def upsert_instrument(db: Session, data: dict, tenant_id: int = DEFAULT_TENANT_ID) -> Instrument:
    clean = dict(data)
    at = clean.get("asset_type") or "fund"
    fc = (clean.get("fund_code") or "").strip().zfill(6) if (clean.get("fund_code") or "").strip().isdigit() else (clean.get("fund_code") or "").strip()
    if fc:
        clean["fund_code"] = fc
        if at not in ("money_fund", "fund"):
            at = "fund"
        clean["asset_type"] = at
        clean["unit_kind"] = "income" if at == "money_fund" else "nav"
        clean["provider"] = "eastmoney"
    elif at in ("etf", "stock", "reverse_repo") or clean.get("secid"):
        sec = normalize_secid(clean.get("secid") or clean.get("share_code"))
        clean["secid"] = sec
        clean["provider"] = "tencent"
        clean["unit_kind"] = "balance" if at == "reverse_repo" else "market"
        clean.setdefault("share_code", sec[2:])
        if not clean.get("share_code"):
            clean["share_code"] = sec[2:]
    else:
        uk = clean.get("unit_kind") or ("balance" if at in ("fixed_deposit", "demand_deposit") else "nav")
        clean["unit_kind"] = uk
    pkey = make_provider_key(clean)
    clean["provider_key"] = pkey

    existing = db.scalar(select(Instrument).where(Instrument.tenant_id == tenant_id, Instrument.provider_key == pkey))
    fields = [
        "asset_type", "name", "manager_org", "channel_org", "share_code", "fund_code", "reg_code",
        "secid", "external_id", "provider", "unit_kind", "term_text", "confirm_t", "risk_level", "currency",
    ]
    if existing:
        for f in fields:
            val = clean.get(f)
            if val is not None and val != "":
                setattr(existing, f, val)
        if clean.get("watchlisted") is True:
            existing.watchlisted = True
        meta = safe_json(existing.meta_json)
        meta.update(clean.get("meta") or {})
        existing.meta_json = json.dumps(meta, ensure_ascii=False)
        existing.updated_at = datetime.now()
        db.commit()
        db.refresh(existing)
        return existing

    inst = Instrument(
        tenant_id=tenant_id,
        provider_key=pkey,
        asset_type=at,
        name=clean.get("name") or clean.get("fund_code") or clean.get("share_code") or pkey,
        manager_org=clean.get("manager_org") or "",
        channel_org=clean.get("channel_org") or "",
        share_code=clean.get("share_code") or "",
        fund_code=clean.get("fund_code") or "",
        reg_code=clean.get("reg_code") or "",
        secid=clean.get("secid") or "",
        external_id=clean.get("external_id") or "",
        provider=clean.get("provider") or "manual",
        unit_kind=clean.get("unit_kind") or "nav",
        term_text=clean.get("term_text") or "",
        confirm_t=int(clean.get("confirm_t", 1)),
        risk_level=clean.get("risk_level") or "",
        currency=clean.get("currency") or "CNY",
        watchlisted=bool(clean.get("watchlisted", False)),
        meta_json=json.dumps(clean.get("meta") or {}, ensure_ascii=False),
    )
    db.add(inst)
    db.commit()
    db.refresh(inst)
    return inst


def upsert_nav_rows(db: Session, instrument_id: int, rows: list[dict], source: str, tenant_id: int = DEFAULT_TENANT_ID) -> int:
    if not rows:
        return 0
    dates = [d(r["date"]) for r in rows]
    existing = {
        r.nav_date: r
        for r in db.scalars(select(NavPoint).where(
            NavPoint.tenant_id == tenant_id, NavPoint.instrument_id == instrument_id, NavPoint.nav_date.in_(dates)
        ))
    }
    n = 0
    for r in rows:
        nd = d(r["date"])
        u = float(r["unit_nav"])
        if u <= 0:
            continue
        obj = existing.get(nd)
        if obj is None:
            obj = NavPoint(tenant_id=tenant_id, instrument_id=instrument_id, nav_date=nd, unit_nav=u)
            db.add(obj)
        obj.unit_nav = u
        obj.acc_nav = r.get("acc_nav")
        obj.change_pct = r.get("change_pct")
        obj.source = source
        obj.updated_at = datetime.now()
        n += 1
    db.commit()
    return n


def upsert_income_rows(db: Session, instrument_id: int, rows: list[dict], source: str, tenant_id: int = DEFAULT_TENANT_ID) -> int:
    if not rows:
        return 0
    dates = [d(r["date"]) for r in rows]
    existing = {
        r.income_date: r
        for r in db.scalars(select(IncomePoint).where(
            IncomePoint.tenant_id == tenant_id, IncomePoint.income_date.in_(dates), IncomePoint.instrument_id == instrument_id
        ))
    }
    n = 0
    for r in rows:
        idate = d(r["date"])
        w = float(r["wanshou"])
        obj = existing.get(idate)
        if obj is None:
            obj = IncomePoint(tenant_id=tenant_id, instrument_id=instrument_id, income_date=idate, wanshou=w)
            db.add(obj)
        obj.wanshou = w
        obj.yield7d_pct = r.get("yield7d_pct")
        obj.source = source
        obj.updated_at = datetime.now()
        n += 1
    db.commit()
    return n


def holiday_set(db: Session) -> set[date]:
    return set(db.scalars(select(Holiday.holiday_date)))


def resolve_confirmed_fields(side: str, amount, shares, nav, fee: float) -> tuple[float, float, float | None]:
    """返回 (shares, net_amount, nav)。"""
    fee = float(fee or 0.0)
    if side == "DIVIDEND":
        if amount is None or amount <= 0:
            raise ValueError("现金分红必须填写大于 0 的分红金额")
        return 0.0, round(float(amount), 4), None
    nav_f = float(nav) if nav else None
    shares_f = float(shares) if shares else None
    amount_f = float(amount) if amount is not None else None
    if side == "BUY":
        if shares_f is None:
            if amount_f is None or nav_f is None:
                raise ValueError("申购确认需要金额+净值或确认份额+净值")
            shares_f = round(max(0.0, amount_f - fee) / nav_f, 2)
        if nav_f is None:
            raise ValueError("缺少确认净值")
        net = round(amount_f, 2) if amount_f is not None else round(shares_f * nav_f + fee, 2)
        return round(shares_f, 4), max(0.0, net), nav_f
    # SELL
    if shares_f is None and amount_f is not None and nav_f:
        shares_f = round(amount_f / nav_f, 4)
    if shares_f is None or nav_f is None:
        raise ValueError("赎回确认需要确认份额与确认净值")
    net = round(shares_f * nav_f - fee, 2)
    return round(shares_f, 4), max(0.0, net), nav_f


def add_transaction(db: Session, payload: dict, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    acc = None
    if payload.get("account_id"):
        acc = db.scalar(select(Account).where(Account.id == payload["account_id"], Account.tenant_id == tenant_id))
    elif payload.get("channel_org"):
        ch_name = str(payload["channel_org"]).strip()
        acc = db.scalar(select(Account).where(Account.tenant_id == tenant_id, Account.channel_org == ch_name).order_by(Account.id))
        if acc is None:
            acc_name = ch_name if not db.scalar(select(Account).where(Account.tenant_id == tenant_id, Account.name == ch_name)) else f"{ch_name}·我的账户"
            acc = Account(tenant_id=tenant_id, name=acc_name, channel_org=ch_name, account_type="mixed")
            db.add(acc)
            db.commit()
            db.refresh(acc)
    if acc is None:
        raise ValueError("请选择或输入存放平台（如 微众银行、招商银行、支付宝）")
    inst = db.scalar(select(Instrument).where(Instrument.id == payload["instrument_id"], Instrument.tenant_id == tenant_id))
    if not acc or not inst:
        raise ValueError("账户或资产不存在")
    side = payload["side"]
    ext_ref = (payload.get("external_ref") or "").strip()
    if ext_ref:
        dup = db.scalar(select(Transaction).where(Transaction.tenant_id == tenant_id, Transaction.external_ref == ext_ref))
        if dup:
            return {"transaction": tx_to_dict(dup), "deduplicated": True}

    order_date = d(payload["order_date"])
    is_transfer = bool(payload.get("is_transfer", False))
    fee = float(payload.get("fee") or 0.0)
    note = payload.get("note") or ""
    after_cutoff = bool(payload.get("after_cutoff", False))

    # 余额型资产：自动转译为带净本金流的 BalanceSnapshot，同时记录一笔确认流水作可读台账
    if cp.is_balance_based({"unit_kind": inst.unit_kind, "asset_type": inst.asset_type}):
        if is_transfer:
            raise ValueError("余额型资产内部划转请直接分别记录两条余额调整并注明来源/去向")
        amount = payload.get("amount")
        if amount is None or float(amount) <= 0:
            raise ValueError("余额型资产记录金额必须大于 0")
        amount = float(amount)
        target_date = d(payload.get("confirm_date")) or order_date
        _apply_balance_delta(db, inst.id, target_date, side, amount, acc.id, note, tenant_id)
        tx = Transaction(
            tenant_id=tenant_id, account_id=acc.id, instrument_id=inst.id, side=side,
            status="confirmed", order_date=order_date, confirm_date=target_date, expected_confirm_date=target_date,
            amount=round(amount, 2), shares=None, nav=None, fee=fee, net_amount=round(amount, 2),
            note=(f"[余额自动记账] {note}").strip(), external_ref=ext_ref, is_transfer=False,
        )
        db.add(tx)
        db.commit()
        db.refresh(tx)
        return {"transaction": tx_to_dict(tx), "deduplicated": False, "mode": "balance_snapshot"}

    exp_confirm = qc.add_trading_days(order_date, inst.confirm_t + (1 if after_cutoff else 0), holiday_set(db))
    confirm_date = d(payload.get("confirm_date"))
    conf_shares: float | None = None
    conf_net: float = 0.0
    conf_nav: float | None = None
    status = "pending"
    if side == "DIVIDEND":
        conf_shares, conf_net, _ = resolve_confirmed_fields(side, payload.get("amount"), None, None, fee)
        status = "confirmed"
        confirm_date = confirm_date or order_date
        exp_confirm = confirm_date
    elif payload.get("nav") is not None and (payload.get("shares") is not None or payload.get("amount") is not None):
        conf_shares, conf_net, conf_nav = resolve_confirmed_fields(
            side, payload.get("amount"), payload.get("shares"), payload.get("nav"), fee,
        )
        status = "confirmed"
        confirm_date = confirm_date or order_date
        exp_confirm = confirm_date
    if status == "pending":
        if side == "BUY":
            if payload.get("amount") is None or float(payload["amount"]) <= 0:
                raise ValueError("在途申购需填写预计申购金额 amount，或填齐确认份额与净值")
            conf_net = round(float(payload["amount"]), 2)
        elif payload.get("shares"):
            conf_shares = round(float(payload["shares"]), 4)

    tx = Transaction(
        tenant_id=tenant_id, account_id=acc.id, instrument_id=inst.id, side=side, status=status,
        order_date=order_date, confirm_date=confirm_date, expected_confirm_date=exp_confirm,
        amount=payload.get("amount"), shares=conf_shares, nav=conf_nav, fee=fee, net_amount=round(conf_net, 2),
        note=note, external_ref=ext_ref, is_transfer=is_transfer,
    )
    db.add(tx)
    db.commit()
    db.refresh(tx)
    return {"transaction": tx_to_dict(tx), "deduplicated": False, "mode": "share_tx"}


def _apply_balance_delta(db: Session, inst_id: int, day: date, side: str, amount: float, account_id: int, note: str, tenant_id: int) -> BalanceSnapshot:
    prev_before = db.scalars(select(BalanceSnapshot).where(
        BalanceSnapshot.tenant_id == tenant_id, BalanceSnapshot.instrument_id == inst_id,
        BalanceSnapshot.snapshot_date < day,
    ).order_by(BalanceSnapshot.snapshot_date.desc()).limit(1)).first()
    base_prev = prev_before.balance if prev_before else 0.0
    cur = db.scalar(select(BalanceSnapshot).where(
        BalanceSnapshot.tenant_id == tenant_id, BalanceSnapshot.instrument_id == inst_id, BalanceSnapshot.snapshot_date == day,
    ))
    if cur is None:
        cur = BalanceSnapshot(tenant_id=tenant_id, instrument_id=inst_id, snapshot_date=day, account_id=account_id, balance=base_prev, flow_amount=0.0)
        db.add(cur)
    signed_flow = amount if side == "BUY" else (-amount if side == "SELL" else 0.0)
    delta = amount if side in ("BUY", "DIVIDEND") else -amount
    new_balance = round(cur.balance + delta, 2)
    if new_balance < -0.01:
        raise ValueError(f"赎回/取出金额超过账面余额（当前约 {cur.balance:.2f} 元）")
    cur.balance = max(0.0, new_balance)
    cur.flow_amount = round(cur.flow_amount + signed_flow, 2)
    cur.account_id = account_id or cur.account_id
    if note:
        cur.note = (cur.note + " | " + note)[:255] if cur.note else note[:255]
    return cur


def confirm_transaction(db: Session, tx_id: int, payload: dict, tenant_id: int = DEFAULT_TENANT_ID) -> Transaction:
    tx = db.scalar(select(Transaction).where(Transaction.id == tx_id, Transaction.tenant_id == tenant_id))
    if not tx:
        raise ValueError("流水不存在")
    if tx.status == "cancelled":
        raise ValueError("已取消的流水不能确认，请重新录入")
    fee = payload.get("fee") if payload.get("fee") is not None else tx.fee
    sh, net, nav = resolve_confirmed_fields(
        tx.side,
        payload.get("amount") if payload.get("amount") is not None else tx.amount,
        payload.get("shares") if payload.get("shares") is not None else tx.shares,
        payload.get("nav") if payload.get("nav") is not None else tx.nav,
        fee,
    )
    tx.shares, tx.net_amount, tx.nav, tx.fee = sh, net, nav, float(fee or 0)
    tx.confirm_date = d(payload["confirm_date"])
    tx.status = "confirmed"
    tx.expected_confirm_date = tx.confirm_date
    db.commit()
    db.refresh(tx)
    return tx


def auto_confirm_pending_for_nav(db: Session, instrument_id: int, tenant_id: int = DEFAULT_TENANT_ID) -> int:
    """净值公布后，对预计确认日已到且有对应净值的在途流水做自动确认。"""
    pending = db.scalars(select(Transaction).where(
        Transaction.tenant_id == tenant_id, Transaction.instrument_id == instrument_id,
        Transaction.status == "pending", Transaction.side.in_(["BUY", "SELL"]),
    ).order_by(Transaction.order_date.asc(), Transaction.id.asc())).all()
    if not pending:
        return 0
    navs = db.scalars(select(NavPoint).where(NavPoint.tenant_id == tenant_id, NavPoint.instrument_id == instrument_id)).all()
    nav_map = {n.nav_date: n for n in navs}
    sorted_dates = sorted(nav_map.keys())
    changed = 0
    for tx in pending:
        target_d = tx.expected_confirm_date
        chosen = nav_map.get(target_d)
        if chosen is None:
            later = [nd for nd in sorted_dates if nd >= target_d]
            chosen = nav_map[later[0]] if later else None
        if chosen is None:
            continue
        try:
            sh, net, nav = resolve_confirmed_fields(tx.side, tx.amount, tx.shares, chosen.unit_nav, tx.fee)
            tx.shares, tx.net_amount, tx.nav = sh, net, nav
            tx.confirm_date = chosen.nav_date
            tx.status = "confirmed"
            tx.note = (tx.note + " | 净值公布后自动确认").strip(" |")
            changed += 1
        except ValueError:
            continue
    if changed:
        db.commit()
    return changed


def upsert_balance_snapshot(db: Session, payload: dict, tenant_id: int = DEFAULT_TENANT_ID) -> BalanceSnapshot:
    inst = db.scalar(select(Instrument).where(Instrument.id == payload["instrument_id"], Instrument.tenant_id == tenant_id))
    if not inst:
        raise ValueError("资产不存在")
    day = d(payload["snapshot_date"])
    obj = db.scalar(select(BalanceSnapshot).where(
        BalanceSnapshot.tenant_id == tenant_id, BalanceSnapshot.instrument_id == inst.id, BalanceSnapshot.snapshot_date == day,
    ))
    if obj is None:
        obj = BalanceSnapshot(tenant_id=tenant_id, instrument_id=inst.id, snapshot_date=day)
        db.add(obj)
    obj.balance = round(float(payload["balance"]), 2)
    obj.flow_amount = float(payload.get("flow_amount") or 0.0)
    obj.account_id = payload.get("account_id") or obj.account_id
    obj.note = payload.get("note") or obj.note
    db.commit()
    db.refresh(obj)
    return obj


def add_quota_snapshot(db: Session, payload: dict, tenant_id: int = DEFAULT_TENANT_ID) -> QuotaSnapshot:
    inst = db.scalar(select(Instrument).where(Instrument.id == payload["instrument_id"], Instrument.tenant_id == tenant_id))
    if not inst:
        raise ValueError("资产不存在")
    obj = QuotaSnapshot(
        tenant_id=tenant_id, instrument_id=inst.id, channel=payload["channel"].strip(),
        status=payload["status"], quota_amount=payload.get("quota_amount"),
        raw_text=payload.get("raw_text") or "", threshold_amount=payload.get("threshold_amount"),
        captured_at=dt(payload.get("captured_at")) or datetime.now(),
        source=payload.get("source") or "manual", ttl_minutes=int(payload.get("ttl_minutes") or 60),
        note=payload.get("note") or "",
    )
    db.add(obj)
    db.commit()
    db.refresh(obj)
    return obj


def quota_to_dict(q: QuotaSnapshot, now: datetime | None = None) -> dict:
    now = now or datetime.now()
    age_min = (now - q.captured_at).total_seconds() / 60.0
    stale = age_min > q.ttl_minutes
    status_label = {
        "ample": "额度充足", "available": "有额度", "limited": "额度紧张/限额",
        "sold_out": "已售罄", "closed": "未开放/暂停", "unknown": "未知",
    }.get(q.status, q.status)
    return {
        "id": q.id, "instrument_id": q.instrument_id, "channel": q.channel, "status": q.status,
        "status_label": status_label if not stale else f"{status_label}（已过期）",
        "fresh_status_label": status_label,
        "quota_amount": q.quota_amount, "raw_text": q.raw_text, "threshold_amount": q.threshold_amount,
        "captured_at": q.captured_at.isoformat(sep=" ", timespec="seconds"), "age_minutes": round(age_min, 1),
        "source": q.source, "ttl_minutes": q.ttl_minutes, "stale": stale, "note": q.note,
    }


def tx_to_dict(tx: Transaction) -> dict:
    return {
        "id": tx.id, "account_id": tx.account_id, "instrument_id": tx.instrument_id, "side": tx.side,
        "status": tx.status, "order_date": tx.order_date.isoformat(), "confirm_date": tx.confirm_date.isoformat() if tx.confirm_date else None,
        "expected_confirm_date": tx.expected_confirm_date.isoformat() if tx.expected_confirm_date else None,
        "amount": tx.amount, "shares": tx.shares, "nav": tx.nav, "fee": tx.fee, "net_amount": tx.net_amount,
        "note": tx.note, "external_ref": tx.external_ref, "is_transfer": bool(tx.is_transfer),
        "created_at": tx.created_at.isoformat(sep=" ", timespec="seconds") if tx.created_at else None,
    }


def build_portfolio_input(
    db: Session,
    anchor_date: date | None = None,
    start_date: date | None = None,
    tenant_id: int = DEFAULT_TENANT_ID,
    limit_points: int = 500,
) -> dict:
    anchor_date = anchor_date or date.today()
    start_date = start_date or (anchor_date - timedelta(days=29))
    accounts = db.scalars(select(Account).where(Account.tenant_id == tenant_id).order_by(Account.id)).all()
    instruments = db.scalars(select(Instrument).where(Instrument.tenant_id == tenant_id).order_by(Instrument.id)).all()

    inst_payloads = []
    dbid_to_key: dict[int, str] = {inst.id: inst.provider_key for inst in instruments}
    for inst in instruments:
        base = instrument_to_dict(inst)
        base["db_id"] = inst.id
        base["id"] = inst.provider_key  # 纯计算层以稳定 provider_key 为标识，跨重建不变
        pm: dict[str, float] = {}
        inc: dict[str, dict] = {}
        if inst.unit_kind == "market":
            qs = db.scalars(select(MarketQuote).where(
                MarketQuote.tenant_id == tenant_id, MarketQuote.instrument_id == inst.id,
            ).order_by(MarketQuote.quote_time.desc()).limit(limit_points * 4)).all()
            for q in qs:
                if q.kind != "market":
                    continue
                key = q.quote_time.date().isoformat()
                if key not in pm:
                    pm[key] = q.price
        if inst.unit_kind in ("nav",) or not inst.unit_kind:
            nps = db.scalars(select(NavPoint).where(
                NavPoint.tenant_id == tenant_id, NavPoint.instrument_id == inst.id,
            ).order_by(NavPoint.nav_date.desc()).limit(limit_points)).all()
            for n in nps:
                pm[n.nav_date.isoformat()] = n.unit_nav
        # 对净值型基金也补充当日收盘净值序列（用于净值工具展示）
        if not pm and inst.unit_kind != "income":
            nps = db.scalars(select(NavPoint).where(
                NavPoint.tenant_id == tenant_id, NavPoint.instrument_id == inst.id,
            ).order_by(NavPoint.nav_date.desc()).limit(limit_points)).all()
            for n in nps:
                pm[n.nav_date.isoformat()] = n.unit_nav
        ips = db.scalars(select(IncomePoint).where(
            IncomePoint.tenant_id == tenant_id, IncomePoint.instrument_id == inst.id,
        ).order_by(IncomePoint.income_date.desc()).limit(limit_points)).all()
        for ip in ips:
            inc[ip.income_date.isoformat()] = {"wanshou": ip.wanshou, "yield7d_pct": ip.yield7d_pct}
        base["price_map"] = pm
        base["income_map"] = inc
        # 最近估值快照（盘中估算，绝不用于确认市值）
        eq = db.scalars(select(MarketQuote).where(
            MarketQuote.tenant_id == tenant_id, MarketQuote.instrument_id == inst.id, MarketQuote.kind == "estimate",
        ).order_by(MarketQuote.quote_time.desc()).limit(6)).all()
        base["recent_estimates"] = [{
            "time": q.quote_time.isoformat(sep=" ", timespec="seconds"), "price": q.price,
            "change_pct": q.change_pct, "source": q.source,
        } for q in eq]
        mq = db.scalars(select(MarketQuote).where(
            MarketQuote.tenant_id == tenant_id, MarketQuote.instrument_id == inst.id, MarketQuote.kind == "market",
        ).order_by(MarketQuote.quote_time.desc()).limit(1)).first()
        base["latest_market_quote"] = {
            "time": mq.quote_time.isoformat(sep=" ", timespec="seconds"), "price": mq.price, "change_pct": mq.change_pct, "source": mq.source,
        } if mq else None
        inst_payloads.append(base)

    txs = db.scalars(select(Transaction).where(Transaction.tenant_id == tenant_id).order_by(Transaction.id)).all()
    bals = db.scalars(select(BalanceSnapshot).where(BalanceSnapshot.tenant_id == tenant_id).order_by(BalanceSnapshot.snapshot_date)).all()
    quotas = db.scalars(select(QuotaSnapshot).where(QuotaSnapshot.tenant_id == tenant_id).order_by(QuotaSnapshot.captured_at.desc()).limit(2000)).all()
    rules = db.scalars(select(AlertRule).where(AlertRule.tenant_id == tenant_id).order_by(AlertRule.id)).all()

    quota_dicts = []
    now_dt = datetime.now()
    for q in quotas:
        qd = quota_to_dict(q, now_dt)
        qd["captured_at"] = q.captured_at.isoformat()
        quota_dicts.append(qd)

    tx_dicts = []
    for t in txs:
        td = tx_to_dict(t)
        td["instrument_id"] = dbid_to_key.get(t.instrument_id, str(t.instrument_id))
        tx_dicts.append(td)
    bal_dicts = []
    for b in bals:
        bal_dicts.append({
            "instrument_id": dbid_to_key.get(b.instrument_id, str(b.instrument_id)), "account_id": b.account_id or 0,
            "snapshot_date": b.snapshot_date.isoformat(), "balance": b.balance,
            "flow_amount": b.flow_amount or 0.0, "note": b.note,
        })
    quota_pure = []
    for q in quotas:
        qd = quota_to_dict(q, now_dt)
        quota_pure.append({
            "id": q.id, "instrument_id": dbid_to_key.get(q.instrument_id, str(q.instrument_id)),
            "channel": q.channel, "status": q.status, "quota_amount": q.quota_amount,
            "captured_at": q.captured_at.isoformat(), "ttl_minutes": q.ttl_minutes,
        })

    return {
        "anchor_date": anchor_date.isoformat(),
        "start_date": start_date.isoformat(),
        "now": now_dt.isoformat(timespec="seconds"),
        "accounts": [{"id": a.id, "name": a.name, "channel_org": a.channel_org, "account_type": a.account_type} for a in accounts],
        "instruments": inst_payloads,
        "transactions": tx_dicts,
        "balances": bal_dicts,
        "quotas": quota_pure,
        "rules": [{
            "id": r.id, "name": r.name, "enabled": bool(r.enabled), "scope": r.scope,
            "instrument_id": dbid_to_key.get(r.instrument_id) if r.instrument_id else None, "channel": r.channel, "metric": r.metric,
            "operator": r.operator, "threshold": r.threshold,
            "cooldown_minutes": r.cooldown_minutes,
            "last_triggered_at": r.last_triggered_at.isoformat() if r.last_triggered_at else None,
        } for r in rules],
    }


def compute_overview(db: Session, start_date: date | None = None, anchor_date: date | None = None, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    inp = build_portfolio_input(db, anchor_date=anchor_date, start_date=start_date, tenant_id=tenant_id)
    res = cp.compute_portfolio(inp)
    metrics = {}
    anchor_d = d(res["anchor_date"])
    inst_by_id = {}
    for inst in inp["instruments"]:
        m = cp.compute_instrument_metrics(inst, anchor_d)
        m["recent_estimates"] = inst.get("recent_estimates") or []
        m["latest_market_quote"] = inst.get("latest_market_quote")
        metrics[inst["id"]] = m
        inst_by_id[inst["id"]] = inst
    for p in res["positions"]:
        m = metrics.get(p["instrument_id"], {})
        p["metrics"] = m
        inst = inst_by_id.get(p["instrument_id"], {})
        p["db_id"] = inst.get("db_id")
        p["provider"] = inst.get("provider")
        p["unit_kind"] = inst.get("unit_kind")
    # 自选产品与指标卡片（含无持仓自选）
    watched = []
    for inst in inp["instruments"]:
        if inst["watchlisted"]:
            w = {k: v for k, v in inst.items() if k not in ("price_map", "income_map")}
            w["metrics"] = metrics[inst["id"]]
            watched.append(w)
    res["watchlist_metrics"] = watched
    res["quotas_enriched"] = []
    now_dt = datetime.now()
    quota_rows = db.scalars(select(QuotaSnapshot).where(QuotaSnapshot.tenant_id == tenant_id).order_by(QuotaSnapshot.captured_at.desc()).limit(200)).all()
    db_name_map = {inst.id: inst.name for inst in db.scalars(select(Instrument).where(Instrument.tenant_id == tenant_id)).all()}
    dbid_to_key_map = {i["db_id"]: k for k, i in inst_by_id.items() if i.get("db_id") is not None}
    res["quotas_enriched"] = [quota_to_dict(q, now_dt) | {"instrument_name": db_name_map.get(q.instrument_id, f"#{q.instrument_id}"), "instrument_key": dbid_to_key_map.get(q.instrument_id, str(q.instrument_id)), "db_instrument_id": q.instrument_id} for q in quota_rows]
    res["accounts"] = inp["accounts"]
    res["transactions"] = [tx_to_dict(t) for t in db.scalars(select(Transaction).where(Transaction.tenant_id == tenant_id).order_by(Transaction.id.desc()).limit(500)).all()]
    inst_names = {i["id"]: i["name"] for i in inp["instruments"]}
    for t in res["transactions"]:
        t["instrument_name"] = inst_names.get(t["instrument_id"], "")
        t["account_name"] = next((a["name"] for a in inp["accounts"] if a["id"] == t["account_id"]), "")
    # 在途按状态分桶
    res["pending_count"] = sum(1 for t in res["transactions"] if t["status"] == "pending")
    return res


def transactions_csv(db: Session, tenant_id: int = DEFAULT_TENANT_ID) -> str:
    rows = db.scalars(select(Transaction).where(Transaction.tenant_id == tenant_id).order_by(Transaction.id)).all()
    inst_names = {i.id: i.name for i in db.scalars(select(Instrument).where(Instrument.tenant_id == tenant_id)).all()}
    acc_names = {a.id: a.name for a in db.scalars(select(Account).where(Account.tenant_id == tenant_id)).all()}
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["流水ID", "账户", "产品名称", "方向", "状态", "申请日", "预计确认日", "确认归属日", "金额", "份额", "净值", "手续费", "净额", "内部划转", "备注"])
    for t in rows:
        w.writerow([t.id, acc_names.get(t.account_id, ""), inst_names.get(t.instrument_id, ""), t.side, t.status, t.order_date, t.expected_confirm_date, t.confirm_date, t.amount, t.shares, t.nav, t.fee, t.net_amount, "是" if t.is_transfer else "否", t.note])
    return "﻿" + buf.getvalue()


def seed_demo(db: Session, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    """载入显式标记的演示账本（note 含 DEMO_SEED），可用 clear_demo 一键清除，绝不冒充用户真实持仓。"""
    names = [a.name for a in db.scalars(select(Account).where(Account.tenant_id == tenant_id)).all()]
    acc_specs = [
        ("演示·招行渠道", "招商银行", "bank_wealth"),
        ("演示·微众渠道", "微众银行", "bank_wealth"),
        ("演示·支付宝活期", "支付宝", "cash"),
        ("演示·证券账户", "券商", "broker"),
    ]
    accs = {}
    for n, ch, at in acc_specs:
        a = db.scalar(select(Account).where(Account.tenant_id == tenant_id, Account.name == n))
        if not a:
            a = Account(tenant_id=tenant_id, name=n, channel_org=ch, account_type=at, note="DEMO_SEED")
            db.add(a)
            db.commit()
            db.refresh(a)
        accs[n] = a

    fund_specs = [
        ("000198", "天弘余额宝货币", "money_fund", "income"),
        ("110022", "易方达消费行业股票A", "fund", "nav"),
    ]
    created_inst = {}
    for code, name, at, uk in fund_specs:
        inst = db.scalar(select(Instrument).where(Instrument.tenant_id == tenant_id, Instrument.provider_key == f"fund:{code}"))
        if not inst:
            inst = Instrument(
                tenant_id=tenant_id, provider_key=f"fund:{code}", asset_type=at, name=name,
                fund_code=code, share_code=code, provider="eastmoney", unit_kind=uk, watchlisted=True,
                meta_json='{"demo_seed": true}',
            )
            db.add(inst)
            db.commit()
            db.refresh(inst)
        created_inst[code] = inst

    # 构造历史净值（仅演示库明确标记，真实产品一旦同步真实数据会被按日期覆盖）
    for code, base_price, drift in (("110022", 3.0, 0.0012),):
        inst = created_inst[code]
        rows = []
        d0 = date.today() - timedelta(days=45)
        for i in range(35):
            dt_day = d0 + timedelta(days=i)
            if dt_day.weekday() >= 5:
                continue
            u = round(base_price * (1 + drift * i + (0.004 if i % 5 == 2 else -0.002 if i % 7 == 3 else 0)), 4)
            rows.append({"date": dt_day.isoformat(), "unit_nav": u, "acc_nav": u, "change_pct": 0.05})
        upsert_nav_rows(db, inst.id, rows, "demo_seed", tenant_id)
    w_rows = []
    d0 = date.today() - timedelta(days=20)
    for i in range(21):
        dt_day = d0 + timedelta(days=i)
        w_rows.append({"date": dt_day.isoformat(), "wanshou": round(0.20 + 0.02 * ((i % 5) - 2) * 0.3, 4) if i != 9 else 0.0, "yield7d_pct": 1.65})
    upsert_income_rows(db, created_inst["000198"].id, w_rows, "demo_seed", tenant_id)

    # 银行理财产品（明确 DEMO 代码前缀，不与真实中银代码冲突）
    boc_inst = db.scalar(select(Instrument).where(Instrument.tenant_id == tenant_id, Instrument.provider_key == "manual:demo_boc_wealth"))
    if not boc_inst:
        boc_inst = Instrument(
            tenant_id=tenant_id, provider_key="manual:demo_boc_wealth", asset_type="bank_wealth",
            name="演示·中银稳富30天持有（演示净值）", manager_org="演示管理人", channel_org="微众银行",
            share_code="DEMO30D", provider="manual", unit_kind="nav", term_text="最短持有30天", confirm_t=1,
            risk_level="R2", meta_json='{"demo_seed": true}',
        )
        db.add(boc_inst)
        db.commit()
        db.refresh(boc_inst)
    brows = []
    for i in range(40):
        dt_day = date.today() - timedelta(days=40 - i)
        if dt_day.weekday() >= 5:
            continue
        u = round(1.0100 + i * 0.00012 + (0.0003 if i % 9 == 0 else 0.0) - (0.0004 if i in (21, 22) else 0), 6)
        brows.append({"date": dt_day.isoformat(), "unit_nav": u, "acc_nav": u, "change_pct": 0.01})
    upsert_nav_rows(db, boc_inst.id, brows, "demo_seed", tenant_id)

    # 幂等：清掉旧演示流水后重建固定日期锚点（以最近交易日附近日期）
    old_ids = [t.id for t in db.scalars(select(Transaction).where(Transaction.tenant_id == tenant_id, Transaction.note.like("%DEMO_SEED%"))).all()]
    for tid in old_ids:
        db.delete(db.get(Transaction, tid))
    db.query(BalanceSnapshot).filter(BalanceSnapshot.tenant_id == tenant_id, BalanceSnapshot.note.like("%DEMO_SEED%")).delete(synchronize_session=False)
    db.commit()

    anchor = date.today() - timedelta(days=2)
    buy1_d = anchor - timedelta(days=30)
    txs = [
        {"account_id": accs["演示·招行渠道"].id, "instrument_id": created_inst["110022"].id, "side": "BUY", "order_date": buy1_d.isoformat(), "confirm_date": buy1_d.isoformat(), "amount": 10000.0, "fee": 15.0, "note": "DEMO_SEED 演示申购"},
        {"account_id": accs["演示·招行渠道"].id, "instrument_id": boc_inst.id, "side": "BUY", "order_date": (anchor - timedelta(days=25)).isoformat(), "confirm_date": (anchor - timedelta(days=24)).isoformat(), "amount": 50000.0, "nav": brows[0]["unit_nav"], "note": "DEMO_SEED 演示理财申购"},
        {"account_id": accs["演示·微众渠道"].id, "instrument_id": boc_inst.id, "side": "BUY", "order_date": anchor.isoformat(), "amount": 8000.0, "note": "DEMO_SEED 在途待确认示例"},
    ]
    for t in txs:
        add_transaction(db, t, tenant_id)
    # 活期本金快照 + 收益结转
    for days_ago, bal, flow in [(15, 20000, 20000), (5, 20020, 0), (1, 20035, 0)]:
        upsert_balance_snapshot(db, {
            "instrument_id": created_inst["000198"].id, "account_id": accs["演示·支付宝活期"].id,
            "snapshot_date": (date.today() - timedelta(days=days_ago)).isoformat(),
            "balance": bal, "flow_amount": flow, "note": "DEMO_SEED 演示活期快照",
        }, tenant_id)
    # 额度快照演示（部分新鲜、部分过期用于展示 stale）
    add_quota_snapshot(db, {
        "instrument_id": boc_inst.id, "channel": "微众银行", "status": "available",
        "quota_amount": None, "raw_text": "页面显示“今日有额度”（演示文本，未披露精确金额）",
        "source": "manual", "ttl_minutes": 120, "note": "DEMO_SEED",
    }, tenant_id)
    add_quota_snapshot(db, {
        "instrument_id": boc_inst.id, "channel": "招商银行", "status": "limited",
        "quota_amount": 5000.0, "raw_text": "剩余额度 5000 元（演示历史快照）",
        "source": "manual", "ttl_minutes": 30, "note": "DEMO_SEED 过期快照演示",
        "captured_at": (datetime.now() - timedelta(hours=5)).isoformat(),
    }, tenant_id)
    return {"ok": True, "message": "演示账本已载入（含 DEMO_SEED 标记，可一键清除）"}


def clear_demo(db: Session, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    from sqlalchemy import text
    from ..models import MarketQuote
    demo_rows = db.scalars(select(Instrument.id).where(Instrument.tenant_id == tenant_id)).all()
    all_rows = db.scalars(select(Instrument)).all()
    demo_ids = [i.id for i in all_rows if i.tenant_id == tenant_id and (safe_json(i.meta_json).get("demo_seed") or i.provider_key == "manual:demo_boc_wealth")]

    # 用 Core SQL 显式按子表→父表顺序执行，避免无 ORM relationship 时 UOW 重排删除顺序
    if demo_ids:
        placeholders = ",".join(f":i{i}" for i in range(len(demo_ids)))
        params = {f"i{idx}": v for idx, v in enumerate(demo_ids)}
        params["tid"] = tenant_id
        for tbl in ("transactions", "balance_snapshots", "quota_snapshots", "market_quotes", "nav_points", "income_points"):
            col = "instrument_id"
            db.execute(text(f"DELETE FROM {tbl} WHERE {col} IN ({placeholders})"), params)
        # 同时清掉带 DEMO_SEED 标记的余额/额度/提醒
        db.execute(text("DELETE FROM balance_snapshots WHERE note LIKE '%DEMO_SEED%'"), {})
        db.execute(text("DELETE FROM quota_snapshots WHERE note LIKE '%DEMO_SEED%'"), {})
        for t in db.scalars(select(Transaction).where(Transaction.tenant_id == tenant_id, Transaction.note.like("%DEMO_SEED%"))).all():
            db.execute(text("DELETE FROM transactions WHERE id = :id"), {"id": t.id})
        db.execute(text(f"DELETE FROM alert_rules WHERE instrument_id IN ({placeholders})"), params)
        db.execute(text(f"DELETE FROM instruments WHERE id IN ({placeholders})"), params)
    # 演示账户只有在已无任何流水与余额引用时才删除
    db.execute(text("""
        DELETE FROM accounts WHERE tenant_id = :tid AND note = 'DEMO_SEED'
        AND id NOT IN (SELECT account_id FROM transactions)
        AND id NOT IN (SELECT account_id FROM balance_snapshots WHERE account_id IS NOT NULL)
    """), {"tid": tenant_id})
    db.commit()
    db.expire_all()
    return {"ok": True, "message": "已清除全部 DEMO_SEED 演示数据"}
