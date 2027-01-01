from datetime import date, datetime, timedelta

import pytest
from fastapi.testclient import TestClient

from app.db import SessionLocal, init_db
from app.main import app
from app.models import Transaction
from app.services import ledger as lg


@pytest.fixture(scope="module")
def client():
    init_db()
    with TestClient(app) as c:
        yield c


@pytest.fixture()
def clean_db():
    from sqlalchemy import text
    db = SessionLocal()
    # 模型只声明 ForeignKey 未声明 ORM relationship，故按子表→父表顺序用 Core SQL 清理
    order = [
        "alert_events", "alert_rules", "fetch_logs", "market_quotes",
        "transactions", "balance_snapshots", "quota_snapshots", "nav_points", "income_points",
        "instruments", "accounts",
    ]
    for tbl in order:
        db.execute(text(f"DELETE FROM {tbl}"))
    db.commit()
    yield db
    db.close()


def _make_nav_inst(db, name="测试净值产品", pkey="manual:test_nav"):
    inst = lg.upsert_instrument(db, {
        "asset_type": "custom_nav", "name": name, "provider": "manual", "unit_kind": "nav",
        "confirm_t": 1, "channel_org": "测试银行",
    })
    lg.upsert_nav_rows(db, inst.id, [
        {"date": "2026-12-28", "unit_nav": 1.0000, "acc_nav": 1.0, "change_pct": 0.0},
        {"date": "2026-12-29", "unit_nav": 1.0100, "acc_nav": 1.01, "change_pct": 1.0},
        {"date": "2026-12-30", "unit_nav": 1.0200, "acc_nav": 1.02, "change_pct": 0.99},
        {"date": "2026-12-31", "unit_nav": 1.0300, "acc_nav": 1.03, "change_pct": 0.98},
    ], "test")
    return inst


def test_portfolio_reconciliation_invariant(client, clean_db):
    db = clean_db
    acc = client.post("/api/accounts", json={"name": "测试账户A", "channel_org": "测试银行"}).json()
    inst = _make_nav_inst(db)
    r1 = client.post("/api/transactions", json={
        "account_id": acc["id"], "instrument_id": inst.id, "side": "BUY",
        "order_date": "2026-12-28", "confirm_date": "2026-12-28", "amount": 10000.0, "nav": 1.0, "fee": 0.0,
    })
    assert r1.status_code == 200 and r1.json()["transaction"]["status"] == "confirmed"

    # 在 2026-12-30 部分卖出 2000 份 @1.02 -> 实收 2040
    r2 = client.post("/api/transactions", json={
        "account_id": acc["id"], "instrument_id": inst.id, "side": "SELL",
        "order_date": "2026-12-30", "confirm_date": "2026-12-30", "shares": 2000.0, "nav": 1.02,
    })
    assert r2.status_code == 200
    # 现金分红 50
    r3 = client.post("/api/transactions", json={
        "account_id": acc["id"], "instrument_id": inst.id, "side": "DIVIDEND",
        "order_date": "2026-12-30", "confirm_date": "2026-12-30", "amount": 50.0,
    })
    assert r3.status_code == 200

    ov = client.get("/api/overview", params={"start": "2026-12-28", "anchor": "2026-12-31"}).json()
    # 剩余 8000 份 * 1.03 = 8240
    assert abs(ov["totals"]["confirmed_market_value"] - 8240.0) < 0.01
    assert abs(ov["totals"]["reconcile_diff"]) < 0.01
    pos = ov["positions"][0]
    assert abs(pos["reconcile_diff"]) < 1e-6
    # 区间收益与逐日收益之和精确一致
    assert abs(sum(s["gain"] for s in ov["series"]) - ov["totals"]["period_gain"]) < 0.02
    assert ov["totals"]["dividend_income"] == 50.0


def test_money_fund_balance_auto_flow(client, clean_db):
    db = clean_db
    acc = client.post("/api/accounts", json={"name": "余额宝账户", "channel_org": "支付宝"}).json()
    inst = client.post("/api/instruments", json={"asset_type": "money_fund", "name": "测试货币基金", "fund_code": "000198"}).json()
    assert inst["unit_kind"] == "income"
    client.post("/api/transactions", json={"account_id": acc["id"], "instrument_id": inst["id"], "side": "BUY", "order_date": "2026-12-20", "amount": 20000})
    # 收益结转分红：金额 30 计入余额但不计入本金 flow
    client.post("/api/transactions", json={"account_id": acc["id"], "instrument_id": inst["id"], "side": "DIVIDEND", "order_date": "2026-12-21", "confirm_date": "2026-12-21", "amount": 30})
    ov = client.get("/api/overview", params={"start": "2026-12-20", "anchor": "2026-12-31"}).json()
    assert abs(ov["totals"]["confirmed_market_value"] - 20030.0) < 0.01
    # 本金净投入 20000，30 元被识别为收益而非新投入
    assert abs(ov["totals"]["net_invested"] - 20000.0) < 0.01
    assert abs(ov["totals"]["total_pnl"] - 30.0) < 0.01


def test_pending_auto_confirm_on_nav(client, clean_db):
    db = clean_db
    acc = client.post("/api/accounts", json={"name": "在途账户"}).json()
    inst = _make_nav_inst(db, "在途测试", "manual:pending_test")
    r = client.post("/api/transactions", json={"account_id": acc["id"], "instrument_id": inst.id, "side": "BUY", "order_date": "2026-12-28", "amount": 5150.0})
    tx = r.json()["transaction"]
    assert tx["status"] == "pending"
    assert tx["expected_confirm_date"] >= tx["order_date"]
    n = lg.auto_confirm_pending_for_nav(db, inst.id)
    assert n >= 1
    tx_after = db.get(Transaction, tx["id"])
    assert tx_after.status == "confirmed"
    assert tx_after.nav is not None and tx_after.shares > 0


def test_quota_stale_never_triggers_and_cooldown(client, clean_db):
    db = clean_db
    inst = _make_nav_inst(db, "额度测试品", "manual:quota_test")
    client.post("/api/quotas", json={
        "instrument_id": inst.id, "channel": "测试渠道", "status": "available",
        "quota_amount": 50000, "ttl_minutes": 30, "captured_at": (datetime.now() - timedelta(hours=5)).isoformat(),
    })
    r_rule = client.post("/api/rules", json={
        "name": "有额度提醒", "metric": "quota_status_ok", "operator": "eq", "threshold": 1,
        "instrument_id": inst.id, "channel": "测试渠道", "cooldown_minutes": 120,
    })
    assert r_rule.status_code == 200
    r1 = client.post("/api/rules/evaluate").json()
    assert r1["created"] == 0  # 过期快照不触发
    # 写入新鲜快照 -> 触发 1 次；冷却期内再次执行 -> 抑制
    client.post("/api/quotas", json={"instrument_id": inst.id, "channel": "测试渠道", "status": "available", "quota_amount": 80000, "ttl_minutes": 60})
    r2 = client.post("/api/rules/evaluate").json()
    assert r2["created"] == 1
    r3 = client.post("/api/rules/evaluate").json()
    assert r3["created"] == 0 and r3["suppressed_by_cooldown"] >= 1


def test_csv_idempotent_and_paste_parser(client, clean_db):
    acc = client.post("/api/accounts", json={"name": "导入账户"}).json()
    csv_text = (
        "代码,产品名称,资产类型,方向,申请日,确认日,金额,份额,净值,手续费,备注\n"
        "110022,易方达消费行业股票A,fund,申购,2026-12-20,2026-12-21,5000,1500,3.3,0,测试导入\n"
    )
    r1 = client.post("/api/import/csv", json={"csv_text": csv_text, "account_id": acc["id"]}).json()
    r2 = client.post("/api/import/csv", json={"csv_text": csv_text, "account_id": acc["id"]}).json()
    assert r1["imported"] == 1 and r1["errors"] == []
    assert r2["imported"] == 0 and r2["skipped_duplicates"] == 1

    sample = "【中银理财】产品代码 WFGPJAY7DCYQA，登记编码 Z7001025001158，风险等级 R2 中低风险，T+2 确认，最短持有7天。当前剩余额度 25,000.00 元，业绩基准 1.80%。"
    p = client.post("/api/import/parse-text", json={"text": sample, "channel": "微众银行"}).json()
    assert "Z7001025001158" in p["reg_codes"]
    assert "WFGPJAY7DCYQA" in p["share_code_candidates"]
    assert p["confirm_t"] == 2 and p["risk_level"] == "R2"
    assert p["quota_suggestion"]["quota_amount"] == 25000.0
    assert p["requires_confirmation"] is True


def test_ssrf_whitelist_blocks_internal(client):
    r = client.post("/api/quota/probe-public", json={"url": "https://127.0.0.1/admin"})
    assert r.status_code == 400
    r2 = client.post("/api/quota/probe-public", json={"url": "https://example.com/product"})
    assert r2.status_code == 400


def test_demo_seed_and_clear_isolated(client, clean_db):
    r = client.post("/api/demo/seed").json()
    assert r["ok"] is True
    ov = client.get("/api/overview").json()
    assert ov["totals"]["total_assets"] > 0
    rc = client.post("/api/demo/clear").json()
    assert rc["ok"] is True
    ov2 = client.get("/api/overview").json()
    assert ov2["totals"]["confirmed_market_value"] == 0.0
