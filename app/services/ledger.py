"""账本与资产主档服务（单数据源重放架构）。

- 份额型资产：市值与成本由已确认 Transaction 重放；
- 余额型资产（货币/现金管理/定期/活期）：市值与余额曲线同样由已确认 Transaction + 用户手工 BalanceSnapshot 重放，
  不重复写入自动余额表，从结构上杜绝“删流水不回滚余额、补历史流水快照错乱、备份恢复双写”。
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import uuid
from datetime import date, datetime, timedelta

from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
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
        "risk_level": inst.risk_level, "currency": inst.currency or "CNY", "watchlisted": inst.watchlisted,
        "meta": safe_json(inst.meta_json), "updated_at": inst.updated_at.isoformat(sep=" ", timespec="seconds") if inst.updated_at else None,
    }


def upsert_instrument(db: Session, data: dict, tenant_id: int = DEFAULT_TENANT_ID, preserve_existing_kind: bool = False) -> Instrument:
    """upsert 资产主档。preserve_existing_kind=True 时已有资产的 asset_type/unit_kind 不被弱信息覆盖。"""
    clean = dict(data)
    existing_by_key = db.scalar(select(Instrument).where(
        Instrument.tenant_id == tenant_id, Instrument.provider_key == make_provider_key(clean)
    )) if make_provider_key(clean) else None

    if existing_by_key and preserve_existing_kind:
        for f in ("name", "channel_org", "manager_org"):
            if clean.get(f) and not existing_by_key.name.startswith("DEMO"):
                if f == "name":
                    existing_by_key.name = clean[f]
                else:
                    setattr(existing_by_key, f, clean[f])
        if clean.get("watchlisted") is True:
            existing_by_key.watchlisted = True
        existing_by_key.updated_at = datetime.now()
        db.commit()
        db.refresh(existing_by_key)
        return existing_by_key

    at = clean.get("asset_type") or "fund"
    fc_raw = (clean.get("fund_code") or "").strip()
    fc = fc_raw.zfill(6) if fc_raw.isdigit() else fc_raw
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
        if not clean.get("share_code"):
            clean["share_code"] = sec[2:]
    else:
        uk = clean.get("unit_kind") or ("balance" if at in ("fixed_deposit", "demand_deposit") else "nav")
        clean["unit_kind"] = uk
    clean["provider_key"] = make_provider_key(clean)

    existing = db.scalar(select(Instrument).where(Instrument.tenant_id == tenant_id, Instrument.provider_key == clean["provider_key"]))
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
        tenant_id=tenant_id, provider_key=clean["provider_key"], asset_type=clean.get("asset_type") or at,
        name=clean.get("name") or clean.get("fund_code") or clean.get("share_code") or clean["provider_key"],
        manager_org=clean.get("manager_org") or "", channel_org=clean.get("channel_org") or "",
        share_code=clean.get("share_code") or "", fund_code=clean.get("fund_code") or "",
        reg_code=clean.get("reg_code") or "", secid=clean.get("secid") or "",
        external_id=clean.get("external_id") or "", provider=clean.get("provider") or "manual",
        unit_kind=clean.get("unit_kind") or "nav", term_text=clean.get("term_text") or "",
        confirm_t=int(clean.get("confirm_t", 1)), risk_level=clean.get("risk_level") or "",
        currency=clean.get("currency") or "CNY", watchlisted=bool(clean.get("watchlisted", False)),
        meta_json=json.dumps(clean.get("meta") or {}, ensure_ascii=False),
    )
    db.add(inst)
    try:
        db.commit()
        db.refresh(inst)
    except IntegrityError:
        db.rollback()
        inst = db.scalar(select(Instrument).where(Instrument.tenant_id == tenant_id, Instrument.provider_key == clean["provider_key"]))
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
            existing[nd] = obj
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
            existing[idate] = obj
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
    fee = float(fee or 0.0)
    if side == "DIVIDEND":
        if amount is None or float(amount) <= 0:
            raise ValueError("现金分红/收益金额必须大于 0")
        return 0.0, round(float(amount), 4), None
    nav_f = float(nav) if nav is not None and nav != "" else None
    if nav_f is None or nav_f <= 0:
        raise ValueError("确认净值必须大于 0")
    shares_f = float(shares) if shares is not None and shares != "" else None
    amount_f = float(amount) if amount is not None and amount != "" else None
    if side == "BUY":
        if shares_f is None:
            if amount_f is None or amount_f <= 0:
                raise ValueError("申购确认需要金额+净值或确认份额")
            shares_f = round(max(0.0, amount_f - fee) / nav_f, 2)
        if shares_f <= 0:
            raise ValueError("确认份额必须大于 0")
        net = round(amount_f, 2) if amount_f is not None else round(shares_f * nav_f + fee, 2)
        return round(shares_f, 4), max(0.0, net), nav_f
    if shares_f is None and amount_f is not None:
        shares_f = round(amount_f / nav_f, 4)
    if shares_f is None or shares_f <= 0:
        raise ValueError("赎回确认需要大于 0 的确认份额（或金额+净值）")
    net = round(shares_f * nav_f - fee, 2)
    return round(shares_f, 4), max(0.0, net), nav_f


def _existing_confirmed_dicts(db: Session, inst_id: int, account_id: int, tenant_id: int, exclude_tx_id: int | None = None) -> list[dict]:
    q = select(Transaction).where(
        Transaction.tenant_id == tenant_id, Transaction.instrument_id == inst_id,
        Transaction.account_id == account_id, Transaction.status == "confirmed",
    )
    rows = db.scalars(q).all()
    out = []
    for t in rows:
        if exclude_tx_id is not None and t.id == exclude_tx_id:
            continue
        out.append({
            "id": t.id, "confirm_date": t.confirm_date.isoformat() if t.confirm_date else t.order_date.isoformat(),
            "side": t.side, "shares": float(t.shares or 0.0), "net_amount": float(t.net_amount or 0.0),
            "amount": t.amount, "status": "confirmed",
        })
    return out


def assert_no_oversell(db: Session, inst_id: int, account_id: int, candidate: dict | None, tenant_id: int, exclude_tx_id: int | None = None) -> None:
    """在写入/确认前严格验证按日期重放不出现超卖（超卖交易直接拒绝，绝不污染账本）。"""
    txs = _existing_confirmed_dicts(db, inst_id, account_id, tenant_id, exclude_tx_id)
    if candidate is not None:
        c = dict(candidate)
        c["status"] = "confirmed"
        c["_is_new_candidate"] = True
        txs.append(c)
    # 同日新确认的流水排在该日已确认流水之后，顺序稳定
    txs.sort(key=lambda t: (d(t["confirm_date"]), (1, 0) if t.get("_is_new_candidate") else (0, t["id"])))
    sh = 0.0
    for t in txs:
        s = float(t.get("shares") or 0.0)
        if t["side"] == "BUY":
            sh += s
        elif t["side"] == "SELL":
            if s - sh > 1e-6:
                raise ValueError(f"在 {t['confirm_date']} 卖出 {s:.2f} 份超过当时可用持仓 {sh:.2f} 份。请核对份额或调整同日其他流水顺序。")
            sh = max(0.0, sh - s)


def assert_no_balance_overdraw(db: Session, inst_id: int, account_id: int, candidate: dict | None, tenant_id: int, exclude_tx_id: int | None = None) -> None:
    """验证余额型资产在任一历史日期都不会被取成负数。"""
    txs = _existing_confirmed_dicts(db, inst_id, account_id, tenant_id, exclude_tx_id)
    if candidate is not None:
        c = dict(candidate)
        c["status"] = "confirmed"
        c["_is_new"] = True
        txs.append(c)
    bals = db.scalars(select(BalanceSnapshot).where(
        BalanceSnapshot.tenant_id == tenant_id, BalanceSnapshot.instrument_id == inst_id, BalanceSnapshot.account_id == account_id,
    )).all()
    bmap: dict[date, BalanceSnapshot] = {}
    for b in sorted(bals, key=lambda x: x.id):
        bmap[b.snapshot_date] = b

    day_tx: dict[date, list[dict]] = {}
    for t in txs:
        cd = d(t["confirm_date"])
        day_tx.setdefault(cd, []).append(t)
    all_dates = sorted(set(list(day_tx.keys()) + list(bmap.keys())))
    if not all_dates:
        return
    cur = all_dates[0]
    end_d = max(all_dates)
    bal = 0.0
    while cur <= end_d:
        for t in day_tx.get(cur, []):
            amt = float(t.get("amount") if t.get("amount") is not None else (t.get("net_amount") or 0.0))
            if t["side"] == "BUY":
                bal += amt
            elif t["side"] == "SELL":
                bal -= amt
            elif t["side"] == "DIVIDEND":
                bal += amt
        if bal < -0.01:
            raise ValueError(f"在 {cur.isoformat()} 取出金额超过当时账面可用余额（差额 {abs(bal):.2f} 元），已拒绝本次操作。")
        if cur in bmap:
            bal = float(bmap[cur].balance)
        cur += timedelta(days=1)


def _resolve_account(db: Session, payload: dict, tenant_id: int) -> Account:
    acc = None
    if payload.get("account_id"):
        acc = db.scalar(select(Account).where(Account.id == int(payload["account_id"]), Account.tenant_id == tenant_id))
    if acc is not None:
        return acc
    ch_name = (payload.get("channel_org") or "").strip()
    if ch_name:
        acc = db.scalar(select(Account).where(Account.tenant_id == tenant_id, Account.channel_org == ch_name).order_by(Account.id))
        if acc is None:
            base_name = ch_name
            acc_name = base_name if not db.scalar(select(Account).where(Account.tenant_id == tenant_id, Account.name == base_name)) else f"{ch_name}·我的账户"
            acc = Account(tenant_id=tenant_id, name=acc_name, channel_org=ch_name, account_type="mixed")
            db.add(acc)
            db.commit()
            db.refresh(acc)
        return acc
    raise ValueError("请选择或输入存放平台（如 微众银行、招商银行、支付宝）")


def add_transaction(db: Session, payload: dict, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    acc = _resolve_account(db, payload, tenant_id)
    inst = db.scalar(select(Instrument).where(Instrument.id == int(payload["instrument_id"]), Instrument.tenant_id == tenant_id))
    if not inst:
        raise ValueError("资产不存在")

    side = payload["side"]
    ext_ref = (payload.get("external_ref") or "").strip() or f"tx:{uuid.uuid4().hex}"
    dup = db.scalar(select(Transaction).where(Transaction.tenant_id == tenant_id, Transaction.external_ref == ext_ref))
    if dup:
        return {"transaction": tx_to_dict(dup), "deduplicated": True}

    order_date = d(payload["order_date"])
    confirm_date = d(payload.get("confirm_date"))
    is_transfer = bool(payload.get("is_transfer", False))
    fee = float(payload.get("fee") or 0.0)
    note = payload.get("note") or ""
    after_cutoff = bool(payload.get("after_cutoff", False))
    exp_confirm = qc.add_trading_days(order_date, inst.confirm_t + (1 if after_cutoff else 0), holiday_set(db))

    inst_d = {"unit_kind": inst.unit_kind, "asset_type": inst.asset_type}
    if cp.is_balance_based(inst_d):
        if is_transfer:
            raise ValueError("余额型资产的跨账户搬家请用两笔普通转出/转入并备注说明")
        amount = payload.get("amount")
        if amount is None or float(amount) <= 0:
            raise ValueError("金额必须大于 0")
        amount = round(float(amount), 2)
        target_date = confirm_date or order_date
        cand = {"id": -1, "confirm_date": target_date.isoformat(), "side": side, "amount": amount, "net_amount": amount, "shares": 0.0}
        assert_no_balance_overdraw(db, inst.id, acc.id, cand, tenant_id)
        tx = Transaction(
            tenant_id=tenant_id, account_id=acc.id, instrument_id=inst.id, side=side, status="confirmed",
            order_date=order_date, confirm_date=target_date, expected_confirm_date=target_date,
            amount=amount, shares=None, nav=None, fee=0.0, net_amount=amount,
            note=note, external_ref=ext_ref, is_transfer=False,
        )
        db.add(tx)
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            ex = db.scalar(select(Transaction).where(Transaction.tenant_id == tenant_id, Transaction.external_ref == ext_ref))
            if ex:
                return {"transaction": tx_to_dict(ex), "deduplicated": True}
            raise
        db.refresh(tx)
        return {"transaction": tx_to_dict(tx), "deduplicated": False, "mode": "balance_tx"}

    conf_shares, conf_net, conf_nav = None, 0.0, None
    status = "pending"
    if side == "DIVIDEND":
        conf_shares, conf_net, _ = resolve_confirmed_fields(side, payload.get("amount"), None, None, fee)
        status = "confirmed"
        confirm_date = confirm_date or order_date
        exp_confirm = confirm_date
    elif payload.get("nav") is not None and (payload.get("shares") is not None or payload.get("amount") is not None):
        conf_shares, conf_net, conf_nav = resolve_confirmed_fields(side, payload.get("amount"), payload.get("shares"), payload.get("nav"), fee)
        status = "confirmed"
        confirm_date = confirm_date or order_date
        exp_confirm = confirm_date
    if status == "pending":
        if side == "BUY":
            if payload.get("amount") is None or float(payload["amount"]) <= 0:
                raise ValueError("在途申购需填写大于 0 的申购金额，或填齐确认净值与份额")
            conf_net = round(float(payload["amount"]), 2)
        elif payload.get("shares"):
            conf_shares = round(float(payload["shares"]), 4)
            # 在途赎回也提前校验不超出当前已确认可用份额（按预计确认日计入判断）
            cand_p = {"id": -1, "confirm_date": (confirm_date or exp_confirm).isoformat(), "side": "SELL", "shares": conf_shares, "net_amount": 0.0}
            # 允许同日在途多笔总额不超可用
            existing_pend = db.scalars(select(Transaction).where(
                Transaction.tenant_id == tenant_id, Transaction.instrument_id == inst.id,
                Transaction.account_id == acc.id, Transaction.status == "pending", Transaction.side == "SELL",
            )).all()
            # 以已确认持仓 + 在途赎回综合校验：确认时才严格，预校验只看已确认持仓是否足够支撑
            conf_rows = _existing_confirmed_dicts(db, inst.id, acc.id, tenant_id)
            conf_now = sum(float(x.get("shares") or 0) for x in conf_rows if x["side"] == "BUY") - sum(float(x.get("shares") or 0) for x in conf_rows if x["side"] == "SELL")
            pend_sum = sum(float(x.shares or 0) for x in existing_pend)
            if conf_shares + pend_sum - conf_now > 1e-6:
                raise ValueError(f"在途赎回份额合计（{conf_shares + pend_sum:.2f} 份）超过当前已确认可用份额（{conf_now:.2f} 份）")
    elif status == "confirmed" and side == "SELL":
        cand_c = {"id": -1, "confirm_date": confirm_date.isoformat(), "side": "SELL", "shares": conf_shares, "net_amount": conf_net}
        assert_no_oversell(db, inst.id, acc.id, cand_c, tenant_id)

    tx = Transaction(
        tenant_id=tenant_id, account_id=acc.id, instrument_id=inst.id, side=side, status=status,
        order_date=order_date, confirm_date=confirm_date, expected_confirm_date=exp_confirm,
        amount=payload.get("amount"), shares=conf_shares, nav=conf_nav, fee=fee, net_amount=round(conf_net, 2),
        note=note, external_ref=ext_ref, is_transfer=is_transfer,
    )
    db.add(tx)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        ex = db.scalar(select(Transaction).where(Transaction.tenant_id == tenant_id, Transaction.external_ref == ext_ref))
        if ex:
            return {"transaction": tx_to_dict(ex), "deduplicated": True}
        raise
    db.refresh(tx)
    return {"transaction": tx_to_dict(tx), "deduplicated": False, "mode": "share_tx"}


def confirm_transaction(db: Session, tx_id: int, payload: dict, tenant_id: int = DEFAULT_TENANT_ID) -> Transaction:
    tx = db.scalar(select(Transaction).where(Transaction.id == tx_id, Transaction.tenant_id == tenant_id))
    if not tx:
        raise ValueError("流水不存在")
    if tx.status == "cancelled":
        raise ValueError("已取消的流水不能确认，请重新录入")
    fee = float(payload.get("fee") if payload.get("fee") is not None else tx.fee)
    in_amount = payload.get("amount") if payload.get("amount") is not None else tx.amount
    sh, net, nav = resolve_confirmed_fields(
        tx.side, in_amount,
        payload.get("shares") if payload.get("shares") is not None else tx.shares,
        payload.get("nav") if payload.get("nav") is not None else tx.nav, fee,
    )
    new_cd = d(payload["confirm_date"])
    if tx.side == "SELL":
        cand = {"id": -1, "confirm_date": new_cd.isoformat(), "side": "SELL", "shares": sh, "net_amount": net}
        assert_no_oversell(db, tx.instrument_id, tx.account_id, cand, tenant_id, exclude_tx_id=tx.id)
    tx.shares, tx.net_amount, tx.nav, tx.fee = sh, net, nav, fee
    # 修正确认金额后同步 amount，保证备份导出恢复后按 amount+nav 重算结果完全一致
    if tx.side == "BUY":
        tx.amount = net
    tx.confirm_date = new_cd
    tx.status = "confirmed"
    tx.expected_confirm_date = new_cd
    db.commit()
    db.refresh(tx)
    return tx


def auto_confirm_pending_for_nav(db: Session, instrument_id: int, tenant_id: int = DEFAULT_TENANT_ID) -> int:
    """净值公布后自动确认在途；若某笔会因超卖失败则跳过并给出提示，绝不让其余流水和总览崩溃。"""
    inst = db.scalar(select(Instrument).where(Instrument.id == instrument_id, Instrument.tenant_id == tenant_id))
    if not inst:
        return 0
    pending = db.scalars(select(Transaction).where(
        Transaction.tenant_id == tenant_id, Transaction.instrument_id == instrument_id,
        Transaction.status == "pending", Transaction.side.in_(["BUY", "SELL"]),
    ).order_by(Transaction.expected_confirm_date.asc(), Transaction.order_date.asc(), Transaction.id.asc())).all()
    if not pending:
        return 0

    price_points: list[tuple[date, float]] = []
    if inst.unit_kind == "market":
        qs = db.scalars(select(MarketQuote).where(MarketQuote.instrument_id == inst.id, MarketQuote.kind == "market")).all()
        by_day = {}
        for q in sorted(qs, key=lambda x: x.quote_time):
            by_day[q.quote_time.date()] = q.price
        price_points = sorted(by_day.items())
    else:
        navs = db.scalars(select(NavPoint).where(NavPoint.tenant_id == tenant_id, NavPoint.instrument_id == instrument_id)).all()
        price_points = sorted((n.nav_date, n.unit_nav) for n in navs)
    price_map = dict(price_points)
    sorted_dates = [d0 for d0, _ in price_points]

    changed = 0
    skipped_oversell = 0
    for tx in pending:
        target_d = tx.expected_confirm_date
        chosen_d = target_d if target_d in price_map else next((nd for nd in sorted_dates if nd >= target_d), None)
        if chosen_d is None:
            continue
        nav_price = price_map[chosen_d]
        try:
            sh, net, nav = resolve_confirmed_fields(tx.side, tx.amount, tx.shares, nav_price, tx.fee)
            if tx.side == "SELL":
                cand = {"id": -1, "confirm_date": chosen_d.isoformat(), "side": "SELL", "shares": sh, "net_amount": net}
                assert_no_oversell(db, instrument_id, tx.account_id, cand, tenant_id, exclude_tx_id=tx.id)
            tx.shares, tx.net_amount, tx.nav = sh, net, nav
            if tx.side == "BUY":
                tx.amount = net
            tx.confirm_date = chosen_d
            tx.status = "confirmed"
            tx.note = (tx.note + " | 净值公布后自动确认").strip(" |")
            db.flush()  # 先 flush 让后续 assert_no_oversell 查询能看到已确认的本笔（同一事务内，最后统一 commit）
            changed += 1
        except ValueError:
            # 超卖在写 SQL 前已被内存重放校验拦截，直接跳过本条即可，不回滚此前已 flush 的有效确认
            skipped_oversell += 1
            key = f"oversell:{tx.id}:{date.today().isoformat()}"
            dup = db.scalar(select(AlertEvent).where(AlertEvent.tenant_id == tenant_id, AlertEvent.dedup_key == key).limit(1))
            if not dup:
                db.add(AlertEvent(
                    tenant_id=tenant_id, severity="warning", category="data_health",
                    title=f"在途赎回未能自动确认：份额超过当前可用",
                    message=f"产品 ID {instrument_id} 的一笔在途赎回在预计确认日 {chosen_d} 份额超过该账户当时可用持仓，系统已安全跳过自动确认（未污染账本）。请到「在途待确认」手动核对确认日期与份额。",
                    dedup_key=key, triggered_at=datetime.now(),
                ))
    if changed or skipped_oversell:
        db.commit()
    return changed


def delete_transaction_checked(db: Session, tx_id: int, tenant_id: int = DEFAULT_TENANT_ID) -> None:
    tx = db.scalar(select(Transaction).where(Transaction.id == tx_id, Transaction.tenant_id == tenant_id))
    if not tx:
        raise ValueError("流水不存在")
    if tx.status == "confirmed" and tx.side in ("BUY", "SELL"):
        # 模拟删除后剩余流水重放，若后续赎回因此超卖则拒绝删除（保护账本可计算性）
        remaining = _existing_confirmed_dicts(db, tx.instrument_id, tx.account_id, tenant_id, exclude_tx_id=tx.id)
        remaining.sort(key=lambda t: (d(t["confirm_date"]), t["id"]))
        sh = 0.0
        for r in remaining:
            if r["side"] == "BUY":
                sh += r["shares"]
            elif r["side"] == "SELL":
                sh -= r["shares"]
                if sh < -1e-6:
                    raise ValueError(f"删除这笔 {tx.side} 流水会导致 {r['confirm_date']} 的一笔赎回超卖（剩余 {sh:.2f} 份）。请先调整或删除后续相关赎回。")
    db.execute(delete(Transaction).where(Transaction.id == tx.id))
    db.commit()


def restore_transaction_exact(db: Session, item: dict, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    """精确按原始落库字段恢复一条流水（不重算、不写余额表），按 external_ref 幂等去重。"""
    ext_ref = (item.get("external_ref") or "").strip() or f"restore:{uuid.uuid4().hex}"
    ex = db.scalar(select(Transaction).where(Transaction.tenant_id == tenant_id, Transaction.external_ref == ext_ref))
    if ex:
        return tx_to_dict(ex)
    acc_id = item.get("account_id")
    if acc_id and not db.scalar(select(Account).where(Account.id == int(acc_id), Account.tenant_id == tenant_id)):
        acc_id = None
    if not acc_id:
        ch = item.get("channel_org") or item.get("account_name") or "恢复账户"
        acc = db.scalar(select(Account).where(Account.tenant_id == tenant_id, Account.channel_org == ch).order_by(Account.id)) or _resolve_account(db, {"channel_org": ch}, tenant_id)
        acc_id = acc.id
    inst_id = item.get("instrument_id")
    if not db.scalar(select(Instrument).where(Instrument.id == int(inst_id), Instrument.tenant_id == tenant_id)):
        raise ValueError(f"恢复流水失败：对应资产 {inst_id} 不存在，请先恢复资产档案")
    od = d(item["order_date"])
    cd = d(item.get("confirm_date"))
    exp_d = d(item.get("expected_confirm_date")) or cd or od
    status = item.get("status") or "confirmed"
    obj = Transaction(
        tenant_id=tenant_id, account_id=int(acc_id), instrument_id=int(inst_id), side=item["side"],
        status=status, order_date=od, confirm_date=cd, expected_confirm_date=exp_d,
        amount=item.get("amount"), shares=item.get("shares"), nav=item.get("nav"),
        fee=float(item.get("fee") or 0.0), net_amount=float(item.get("net_amount") or 0.0),
        note=item.get("note") or "", external_ref=ext_ref, is_transfer=bool(item.get("is_transfer", False)),
    )
    db.add(obj)
    try:
        db.commit()
        db.refresh(obj)
    except IntegrityError:
        db.rollback()
        obj = db.scalar(select(Transaction).where(Transaction.tenant_id == tenant_id, Transaction.external_ref == ext_ref))
    return tx_to_dict(obj)


def upsert_balance_snapshot(db: Session, payload: dict, tenant_id: int = DEFAULT_TENANT_ID) -> BalanceSnapshot:
    inst = db.scalar(select(Instrument).where(Instrument.id == int(payload["instrument_id"]), Instrument.tenant_id == tenant_id))
    if not inst:
        raise ValueError("资产不存在")
    day = d(payload["snapshot_date"])
    acc_id = int(payload.get("account_id") or 0)
    obj = db.scalar(select(BalanceSnapshot).where(
        BalanceSnapshot.tenant_id == tenant_id, BalanceSnapshot.instrument_id == inst.id,
        BalanceSnapshot.account_id == acc_id, BalanceSnapshot.snapshot_date == day,
    ))
    if obj is None:
        obj = BalanceSnapshot(tenant_id=tenant_id, instrument_id=inst.id, account_id=acc_id, snapshot_date=day)
        db.add(obj)
    obj.balance = round(float(payload["balance"]), 2)
    obj.flow_amount = float(payload.get("flow_amount") or 0.0)
    obj.note = payload.get("note") or obj.note
    db.commit()
    db.refresh(obj)
    return obj


def add_quota_snapshot(db: Session, payload: dict, tenant_id: int = DEFAULT_TENANT_ID) -> QuotaSnapshot:
    inst = db.scalar(select(Instrument).where(Instrument.id == int(payload["instrument_id"]), Instrument.tenant_id == tenant_id))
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
    db: Session, anchor_date: date | None = None, start_date: date | None = None,
    tenant_id: int = DEFAULT_TENANT_ID, limit_points: int = 500,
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
        base["id"] = inst.provider_key  # 纯计算层标识为稳定 provider_key
        pm: dict[str, float] = {}
        if inst.unit_kind == "market":
            qs = db.scalars(select(MarketQuote).where(
                MarketQuote.tenant_id == tenant_id, MarketQuote.instrument_id == inst.id, MarketQuote.kind == "market",
            ).order_by(MarketQuote.quote_time.desc()).limit(limit_points * 4)).all()
            for q in qs:
                pm.setdefault(q.quote_time.date().isoformat(), q.price)
        if not pm and inst.unit_kind != "income":
            nps = db.scalars(select(NavPoint).where(
                NavPoint.tenant_id == tenant_id, NavPoint.instrument_id == inst.id,
            ).order_by(NavPoint.nav_date.desc()).limit(limit_points)).all()
            for n in nps:
                pm[n.nav_date.isoformat()] = n.unit_nav
        inc: dict[str, dict] = {}
        ips = db.scalars(select(IncomePoint).where(
            IncomePoint.tenant_id == tenant_id, IncomePoint.instrument_id == inst.id,
        ).order_by(IncomePoint.income_date.desc()).limit(limit_points)).all()
        for ip in ips:
            inc[ip.income_date.isoformat()] = {"wanshou": ip.wanshou, "yield7d_pct": ip.yield7d_pct}
        base["price_map"] = pm
        base["income_map"] = inc
        eq = db.scalars(select(MarketQuote).where(
            MarketQuote.tenant_id == tenant_id, MarketQuote.instrument_id == inst.id, MarketQuote.kind == "estimate",
        ).order_by(MarketQuote.quote_time.desc()).limit(6)).all()
        base["recent_estimates"] = [{"time": q.quote_time.isoformat(sep=" ", timespec="seconds"), "price": q.price, "change_pct": q.change_pct, "source": q.source} for q in eq]
        mq = db.scalars(select(MarketQuote).where(
            MarketQuote.tenant_id == tenant_id, MarketQuote.instrument_id == inst.id, MarketQuote.kind == "market",
        ).order_by(MarketQuote.quote_time.desc()).limit(1)).first()
        base["latest_market_quote"] = {"time": mq.quote_time.isoformat(sep=" ", timespec="seconds"), "price": mq.price, "change_pct": mq.change_pct, "source": mq.source} if mq else None
        inst_payloads.append(base)

    txs = db.scalars(select(Transaction).where(Transaction.tenant_id == tenant_id).order_by(Transaction.id)).all()
    bals = db.scalars(select(BalanceSnapshot).where(BalanceSnapshot.tenant_id == tenant_id).order_by(BalanceSnapshot.snapshot_date)).all()
    quotas = db.scalars(select(QuotaSnapshot).where(QuotaSnapshot.tenant_id == tenant_id).order_by(QuotaSnapshot.captured_at.desc()).limit(2000)).all()
    rules = db.scalars(select(AlertRule).where(AlertRule.tenant_id == tenant_id).order_by(AlertRule.id)).all()
    now_dt = datetime.now()

    tx_dicts = []
    for t in txs:
        td = tx_to_dict(t)
        td["instrument_id"] = dbid_to_key.get(t.instrument_id, str(t.instrument_id))
        tx_dicts.append(td)

    return {
        "anchor_date": anchor_date.isoformat(), "start_date": start_date.isoformat(), "now": now_dt.isoformat(timespec="seconds"),
        "accounts": [{"id": a.id, "name": a.name, "channel_org": a.channel_org, "account_type": a.account_type} for a in accounts],
        "instruments": inst_payloads, "transactions": tx_dicts,
        "balances": [{
            "id": b.id, "instrument_id": dbid_to_key.get(b.instrument_id, str(b.instrument_id)), "account_id": int(b.account_id or 0),
            "snapshot_date": b.snapshot_date.isoformat(), "balance": b.balance, "flow_amount": b.flow_amount or 0.0, "note": b.note,
        } for b in bals],
        "quotas": [{
            "id": q.id, "instrument_id": dbid_to_key.get(q.instrument_id, str(q.instrument_id)), "channel": q.channel,
            "status": q.status, "quota_amount": q.quota_amount, "captured_at": q.captured_at.isoformat(), "ttl_minutes": q.ttl_minutes,
        } for q in quotas],
        "rules": [{
            "id": r.id, "name": r.name, "enabled": bool(r.enabled), "scope": r.scope,
            "instrument_id": dbid_to_key.get(r.instrument_id) if r.instrument_id else None, "channel": r.channel,
            "metric": r.metric, "operator": r.operator, "threshold": r.threshold, "cooldown_minutes": r.cooldown_minutes,
            "last_triggered_at": r.last_triggered_at.isoformat() if r.last_triggered_at else None,
        } for r in rules],
    }


def compute_overview(db: Session, start_date: date | None = None, anchor_date: date | None = None, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    inp = build_portfolio_input(db, anchor_date=anchor_date, start_date=start_date, tenant_id=tenant_id)
    res = cp.compute_portfolio(inp)
    anchor_d = d(res["anchor_date"])
    metrics = {}
    inst_by_key = {}
    for inst in inp["instruments"]:
        m = cp.compute_instrument_metrics(inst, anchor_d)
        m["recent_estimates"] = inst.get("recent_estimates") or []
        m["latest_market_quote"] = inst.get("latest_market_quote")
        metrics[inst["id"]] = m
        inst_by_key[inst["id"]] = inst
    for p in res["positions"]:
        p["metrics"] = metrics.get(p["instrument_id"], {})
        inst = inst_by_key.get(p["instrument_id"], {})
        p["db_id"] = inst.get("db_id")
        p["ref"] = inst.get("db_id")  # live 前端统一引用数字主键
        p["provider"] = inst.get("provider")
        p["unit_kind"] = inst.get("unit_kind")
        p["currency"] = inst.get("currency") or p.get("currency", "CNY")

    watched = []
    for inst in inp["instruments"]:
        if inst["watchlisted"]:
            w = {k: v for k, v in inst.items() if k not in ("price_map", "income_map")}
            w["metrics"] = metrics[inst["id"]]
            watched.append(w)
    res["watchlist_metrics"] = watched

    now_dt = datetime.now()
    quota_rows = db.scalars(select(QuotaSnapshot).where(QuotaSnapshot.tenant_id == tenant_id).order_by(QuotaSnapshot.captured_at.desc()).limit(200)).all()
    db_name_map = {i["db_id"]: i["name"] for i in inst_by_key.values() if i.get("db_id") is not None}
    dbid_to_key_map = {i["db_id"]: k for k, i in inst_by_key.items() if i.get("db_id") is not None}
    res["quotas_enriched"] = [
        quota_to_dict(q, now_dt) | {
            "instrument_name": db_name_map.get(q.instrument_id, f"#{q.instrument_id}"),
            "instrument_key": dbid_to_key_map.get(q.instrument_id, str(q.instrument_id)),
            "db_instrument_id": q.instrument_id,
        }
        for q in quota_rows
    ]

    # 流水名称映射用数字主键，避免 provider_key 串查不到名称（Codex #30）
    inst_names_by_id = {i["db_id"]: i["name"] for i in inp["instruments"] if i.get("db_id") is not None}
    acc_name_by_id = {a["id"]: a["name"] for a in inp["accounts"]}
    tx_rows = db.scalars(select(Transaction).where(Transaction.tenant_id == tenant_id).order_by(Transaction.id.desc()).limit(1000)).all()
    res["transactions"] = []
    for t in tx_rows:
        td = tx_to_dict(t)
        td["instrument_name"] = inst_names_by_id.get(t.instrument_id, "")
        td["account_name"] = acc_name_by_id.get(t.account_id, "")
        res["transactions"].append(td)

    res["pending_count"] = int(db.scalar(select(__import__("sqlalchemy").func.count(Transaction.id)).where(
        Transaction.tenant_id == tenant_id, Transaction.status == "pending",
    )) or 0)
    res["accounts"] = inp["accounts"]
    return res


def _csv_safe(v):
    if v is None:
        return ""
    if isinstance(v, str):
        s = v
        if s and (s[0] in ("=", "+", "@", "\t", "\r") or (s[0] == "-" and not _looks_number(s))):
            return "'" + s
        return s
    return v


def _looks_number(s: str) -> bool:
    try:
        float(s.replace(",", ""))
        return True
    except ValueError:
        return False


def transactions_csv(db: Session, tenant_id: int = DEFAULT_TENANT_ID) -> str:
    rows = db.scalars(select(Transaction).where(Transaction.tenant_id == tenant_id).order_by(Transaction.id)).all()
    inst_names = {i.id: i.name for i in db.scalars(select(Instrument).where(Instrument.tenant_id == tenant_id)).all()}
    acc_names = {a.id: a.name for a in db.scalars(select(Account).where(Account.tenant_id == tenant_id)).all()}
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["流水ID", "账户", "产品名称", "方向", "状态", "申请日", "预计确认日", "确认归属日", "金额", "份额", "净值", "手续费", "净额", "内部划转", "备注"])
    for t in rows:
        vals = [t.id, acc_names.get(t.account_id, ""), inst_names.get(t.instrument_id, ""), t.side, t.status, t.order_date, t.expected_confirm_date, t.confirm_date, t.amount, t.shares, t.nav, t.fee, t.net_amount, "是" if t.is_transfer else "否", t.note]
        w.writerow([_csv_safe(v) for v in vals])
    return "﻿" + buf.getvalue()


def seed_demo(db: Session, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    """载入完全独立的虚拟演示资产（DEMO:* provider_key），绝不复用或覆盖真实基金/理财的净值序列。"""
    # 先清掉旧演示，保证幂等
    clear_demo(db, tenant_id)

    acc_specs = [("演示·招行渠道", "招商银行"), ("演示·微众渠道", "微众银行"), ("演示·支付宝活期", "支付宝")]
    accs = {}
    for n, ch in acc_specs:
        a = Account(tenant_id=tenant_id, name=n, channel_org=ch, account_type="mixed", note="DEMO_SEED")
        db.add(a)
        db.commit()
        db.refresh(a)
        accs[n] = a

    nav_inst = Instrument(
        tenant_id=tenant_id, provider_key="demo:nav_fund", asset_type="fund", name="演示·蓝筹精选基金（虚拟）",
        manager_org="演示基金", channel_org="招商银行", share_code="DEMONAV", provider="manual", unit_kind="nav",
        term_text="每日开放", confirm_t=1, risk_level="R3", watchlisted=False, meta_json='{"demo_seed": true}',
    )
    inc_inst = Instrument(
        tenant_id=tenant_id, provider_key="demo:money_fund", asset_type="money_fund", name="演示·天天宝货币（虚拟）",
        manager_org="演示基金", channel_org="支付宝", share_code="DEMO01", provider="manual", unit_kind="income",
        term_text="每日开放", confirm_t=1, risk_level="R1", watchlisted=False, meta_json='{"demo_seed": true}',
    )
    boc_inst = Instrument(
        tenant_id=tenant_id, provider_key="demo:boc_wealth", asset_type="bank_wealth", name="演示·稳富30天持有（虚拟）",
        manager_org="演示理财", channel_org="微众银行", share_code="DEMO30D", provider="manual", unit_kind="nav",
        term_text="最短持有30天", confirm_t=1, risk_level="R2", watchlisted=False, meta_json='{"demo_seed": true}',
    )
    db.add_all([nav_inst, inc_inst, boc_inst])
    db.commit()
    for i in (nav_inst, inc_inst, boc_inst):
        db.refresh(i)

    # 独立演示净值序列（归属到虚拟资产 ID，绝不碰真实 fund:110022 的行情）
    nav_rows, brows = [], []
    start_d = date.today() - timedelta(days=50)
    for i in range(51):
        dt_day = start_d + timedelta(days=i)
        if dt_day.weekday() >= 5:
            continue
        u = round(1.0 * (1 + 0.0014 * i) + (0.003 if i % 7 == 2 else -0.002 if i % 11 == 5 else 0), 4)
        nav_rows.append({"date": dt_day.isoformat(), "unit_nav": u, "acc_nav": u, "change_pct": 0.12})
        ub = round(1.0100 + i * 0.00011 - (0.00035 if i in (24, 25) else 0), 6)
        brows.append({"date": dt_day.isoformat(), "unit_nav": ub, "acc_nav": ub, "change_pct": 0.01})
    upsert_nav_rows(db, nav_inst.id, nav_rows, "demo_seed", tenant_id)
    upsert_nav_rows(db, boc_inst.id, brows, "demo_seed", tenant_id)
    w_rows = []
    for i in range(25):
        dd = date.today() - timedelta(days=24 - i)
        w_rows.append({"date": dd.isoformat(), "wanshou": (0.12 if i % 6 == 1 else 0.24), "yield7d_pct": 1.58})
    upsert_income_rows(db, inc_inst.id, w_rows, "demo_seed", tenant_id)

    # 两笔较早确认申购（进入持仓）+ 一笔今日申购（保持真实的在途待确认）
    nav_map_old = {x["date"]: x["unit_nav"] for x in nav_rows}
    boc_map_old = {x["date"]: x["unit_nav"] for x in brows}
    # 选净值序列中靠第 4 个披露日作为较早确认日
    cd_old1 = sorted(nav_map_old.keys())[4]
    cd_old2 = sorted(boc_map_old.keys())[6]

    add_transaction(db, {"account_id": accs["演示·招行渠道"].id, "instrument_id": nav_inst.id, "side": "BUY", "order_date": cd_old1, "confirm_date": cd_old1, "amount": 10000.0, "nav": nav_map_old[cd_old1], "fee": 15.0, "note": "DEMO_SEED 演示申购", "external_ref": f"demo:seed:{uuid.uuid4().hex[:10]}a"}, tenant_id)
    add_transaction(db, {"account_id": accs["演示·招行渠道"].id, "instrument_id": boc_inst.id, "side": "BUY", "order_date": cd_old2, "confirm_date": cd_old2, "amount": 50000.0, "nav": boc_map_old[cd_old2], "fee": 0.0, "note": "DEMO_SEED 演示理财申购", "external_ref": f"demo:seed:{uuid.uuid4().hex[:10]}b"}, tenant_id)
    # 部分卖出 + 现金分红，让已实现盈亏和分红都有真实口径展示
    add_transaction(db, {"account_id": accs["演示·招行渠道"].id, "instrument_id": boc_inst.id, "side": "SELL", "order_date": cd_old2, "confirm_date": sorted(boc_map_old.keys())[-5], "shares": 10000.0, "nav": boc_map_old[sorted(boc_map_old.keys())[-5]], "fee": 0.0, "note": "DEMO_SEED 演示部分赎回", "external_ref": f"demo:seed:{uuid.uuid4().hex[:10]}s"}, tenant_id)
    # 在途今日申购
    add_transaction(db, {"account_id": accs["演示·微众渠道"].id, "instrument_id": boc_inst.id, "side": "BUY", "order_date": date.today().isoformat(), "amount": 8000.0, "note": "DEMO_SEED 今日新申购在途示例", "external_ref": f"demo:seed:{uuid.uuid4().hex[:10]}p"}, tenant_id)
    # 货币底层：纯流水本金存入 + 收益入账（单一数据源重放，不写自动余额快照）
    add_transaction(db, {"account_id": accs["演示·支付宝活期"].id, "instrument_id": inc_inst.id, "side": "BUY", "order_date": (date.today() - timedelta(days=20)).isoformat(), "amount": 20000.0, "note": "DEMO_SEED 活期本金存入"}, tenant_id)
    add_transaction(db, {"account_id": accs["演示·支付宝活期"].id, "instrument_id": inc_inst.id, "side": "DIVIDEND", "order_date": (date.today() - timedelta(days=2)).isoformat(), "amount": 35.6, "note": "DEMO_SEED 活期收益结转"}, tenant_id)

    add_quota_snapshot(db, {"instrument_id": boc_inst.id, "channel": "微众银行", "status": "available", "quota_amount": None, "raw_text": "页面显示“今日有额度”（演示文本，未披露精确金额）", "source": "manual", "ttl_minutes": 120, "note": "DEMO_SEED"}, tenant_id)
    add_quota_snapshot(db, {"instrument_id": boc_inst.id, "channel": "招商银行", "status": "limited", "quota_amount": 5000.0, "raw_text": "剩余额度 5000 元（演示历史快照）", "source": "manual", "ttl_minutes": 30, "note": "DEMO_SEED 过期快照", "captured_at": (datetime.now() - timedelta(hours=5)).isoformat()}, tenant_id)
    return {"ok": True, "message": "演示账本已载入（独立虚拟资产，随时可一键清除）"}


def clear_demo(db: Session, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    from sqlalchemy import text
    demo_ids = [i.id for i in db.scalars(select(Instrument).where(Instrument.tenant_id == tenant_id)).all() if safe_json(i.meta_json).get("demo_seed") or i.provider_key.startswith("demo:")]
    if demo_ids:
        placeholders = ",".join(f":i{idx}" for idx in range(len(demo_ids)))
        params = {f"i{idx}": v for idx, v in enumerate(demo_ids)}
        params["tid"] = tenant_id
        # 只删除演示标记的交易和余额快照，保护用户可能手工记到这些虚拟产品上的非演示流水
        db.execute(text(f"DELETE FROM transactions WHERE instrument_id IN ({placeholders}) AND (note LIKE '%DEMO_SEED%' OR external_ref LIKE 'demo:%')"), params)
        db.execute(text(f"DELETE FROM balance_snapshots WHERE instrument_id IN ({placeholders}) AND note LIKE '%DEMO_SEED%'"), params)
        # 仍被非演示流水引用的演示资产保留档案，其余完整清理
        used_inst_ids = [r[0] for r in db.execute(text(f"SELECT DISTINCT instrument_id FROM transactions WHERE instrument_id IN ({placeholders})"), params).all()]
        clean_ids = [i for i in demo_ids if i not in used_inst_ids]
        if clean_ids:
            ph2 = ",".join(f":c{k}" for k in range(len(clean_ids)))
            p2 = {f"c{k}": v for k, v in enumerate(clean_ids)}
            p2["tid"] = tenant_id
            for tbl in ("balance_snapshots", "quota_snapshots", "market_quotes", "nav_points", "income_points", "fetch_logs", "alert_rules"):
                db.execute(text(f"DELETE FROM {tbl} WHERE instrument_id IN ({ph2})"), p2)
            db.execute(text(f"DELETE FROM instruments WHERE id IN ({ph2})"), p2)
    # 清掉演示额度与演示规则
    db.execute(text("DELETE FROM quota_snapshots WHERE note LIKE '%DEMO_SEED%'"), {})
    db.execute(text("DELETE FROM alert_rules WHERE tenant_id = :tid AND name LIKE '演示：%'"), {"tid": tenant_id})
    # 演示账户仅在无任何流水与余额引用时删除
    db.execute(text("""
        DELETE FROM accounts WHERE tenant_id = :tid AND note = 'DEMO_SEED'
        AND id NOT IN (SELECT account_id FROM transactions)
        AND id NOT IN (SELECT account_id FROM balance_snapshots)
    """), {"tid": tenant_id})
    db.commit()
    db.expire_all()
    return {"ok": True, "message": "已清除演示数据，真实持仓与真实净值不受影响"}
