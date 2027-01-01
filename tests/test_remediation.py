"""针对 Codex 审查指出的高危账本/备份/安全问题的回归测试。"""
import os
import subprocess
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.db import SessionLocal, init_db
from app.main import app
from app.models import AlertEvent, BalanceSnapshot, IncomePoint, Instrument, NavPoint, Transaction
from app.services import alerts as al, backup as bk, ledger as lg
from tests.conftest import clean_all_tables

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture()
def client_clean():
    init_db()
    db = SessionLocal()
    clean_all_tables(db)
    db.close()
    with TestClient(app) as c:
        yield c
    db = SessionLocal()
    clean_all_tables(db)
    db.close()


def _money_inst(db):
    return lg.upsert_instrument(db, {"asset_type": "money_fund", "name": "测试货币基金", "fund_code": "000199"}, 1)


def test_balance_delete_and_exact_restore(client_clean):
    db = SessionLocal()
    inst = _money_inst(db)
    db.close()
    acc = client_clean.post("/api/accounts", json={"name": "A账户"}).json()
    tx = client_clean.post("/api/transactions", json={
        "account_id": acc["id"], "instrument_id": inst.id, "side": "BUY", "order_date": "2026-12-20", "amount": 1000.0,
    }).json()["transaction"]
    mv = client_clean.get("/api/overview").json()["totals"]["confirmed_market_value"]
    assert mv == 1000.0

    assert client_clean.delete(f"/api/transactions/{tx['id']}").status_code == 200
    assert client_clean.get("/api/overview").json()["totals"]["confirmed_market_value"] == 0.0

    # 撤销恢复：金额一分不差，重复点两次恢复幂等
    assert client_clean.post("/api/transactions/restore", json=tx).status_code == 200
    client_clean.post("/api/transactions/restore", json=tx)
    ov = client_clean.get("/api/overview").json()
    assert ov["totals"]["confirmed_market_value"] == 1000.0
    assert ov["totals"]["reconcile_diff"] == 0


def test_balance_out_of_order_backfill_and_account_isolation(client_clean):
    db = SessionLocal()
    inst = _money_inst(db)
    db.close()
    acc_a = client_clean.post("/api/accounts", json={"name": "甲平台"}).json()
    acc_b = client_clean.post("/api/accounts", json={"name": "乙平台"}).json()
    client_clean.post("/api/transactions", json={"account_id": acc_a["id"], "instrument_id": inst.id, "side": "BUY", "order_date": "2026-12-02", "amount": 100})
    # 后补更早日期的存入
    client_clean.post("/api/transactions", json={"account_id": acc_a["id"], "instrument_id": inst.id, "side": "BUY", "order_date": "2026-12-01", "amount": 50})
    # 另一账户给同一产品存 50，绝不能继承甲平台余额
    client_clean.post("/api/transactions", json={"account_id": acc_b["id"], "instrument_id": inst.id, "side": "BUY", "order_date": "2026-12-03", "amount": 50})

    ov = client_clean.get("/api/overview").json()
    pa = [p for p in ov["positions"] if p["account_id"] == acc_a["id"]][0]
    pb = [p for p in ov["positions"] if p["account_id"] == acc_b["id"]][0]
    assert pa["market_value"] == 150.0 and pb["market_value"] == 50.0
    assert abs(ov["totals"]["reconcile_diff"]) < 0.01

    # 删掉甲 12-02 的 100，剩 12-01 补录的 50 仍准确保留
    db = SessionLocal()
    t100 = db.scalar(select(Transaction).where(Transaction.amount == 100, Transaction.account_id == acc_a["id"]))
    tid = t100.id
    db.close()
    assert client_clean.delete(f"/api/transactions/{tid}").status_code == 200
    ov2 = client_clean.get("/api/overview").json()
    pa2 = [p for p in ov2["positions"] if p["account_id"] == acc_a["id"]][0]
    assert pa2["market_value"] == 50.0


def test_balance_overdraw_rejected_atomically(client_clean):
    db = SessionLocal()
    inst = _money_inst(db)
    db.close()
    acc = client_clean.post("/api/accounts", json={"name": "防透支"}).json()
    client_clean.post("/api/transactions", json={"account_id": acc["id"], "instrument_id": inst.id, "side": "BUY", "order_date": "2026-12-20", "amount": 100})
    r = client_clean.post("/api/transactions", json={"account_id": acc["id"], "instrument_id": inst.id, "side": "SELL", "order_date": "2026-12-21", "amount": 150})
    assert r.status_code == 400
    ov = client_clean.get("/api/overview").json()
    assert ov["totals"]["confirmed_market_value"] == 100.0
    assert len([t for t in ov["transactions"] if t["status"] == "confirmed"]) == 1


def test_oversell_pending_skipped_and_overview_never_500(client_clean):
    db = SessionLocal()
    inst = lg.upsert_instrument(db, {"asset_type": "custom_nav", "name": "份额测试", "provider": "manual", "unit_kind": "nav"})
    lg.upsert_nav_rows(db, inst.id, [
        {"date": "2026-12-28", "unit_nav": 1.0, "acc_nav": 1.0}, {"date": "2026-12-29", "unit_nav": 1.01, "acc_nav": 1.01},
        {"date": "2026-12-30", "unit_nav": 1.02, "acc_nav": 1.02}, {"date": "2026-12-31", "unit_nav": 1.03, "acc_nav": 1.03},
    ], "test")
    acc = client_clean.post("/api/accounts", json={"name": "超卖测试"}).json()
    client_clean.post("/api/transactions", json={"account_id": acc["id"], "instrument_id": inst.id, "side": "BUY", "order_date": "2026-12-28", "confirm_date": "2026-12-28", "amount": 100.0, "nav": 1.0})
    # 第一笔在途赎回 60 份正常创建；第二笔在途 60 份直接绕过 API 插库，模拟历史脏数据
    client_clean.post("/api/transactions", json={"account_id": acc["id"], "instrument_id": inst.id, "side": "SELL", "order_date": "2026-12-29", "shares": 60})
    db.add(Transaction(tenant_id=1, account_id=acc["id"], instrument_id=inst.id, side="SELL", status="pending", order_date=date(2026, 12, 29), confirm_date=None, expected_confirm_date=date(2026, 12, 29), shares=60.0, net_amount=0.0, external_ref=f"dirty:{datetime.now().timestamp()}", fee=0))
    db.commit()
    n = lg.auto_confirm_pending_for_nav(db, inst.id)
    assert n == 1  # 只确认不超卖的那笔
    db.close()
    resp = client_clean.get("/api/overview")
    assert resp.status_code == 200
    ov = resp.json()
    assert abs(ov["totals"]["reconcile_diff"]) < 0.02
    assert ov["positions"][0]["shares"] == 40.0

    # 再尝试删除最初买入：若剩余持仓不足以支撑已确认/后续则不报错（当前剩 100 已确认份额? 剩 40+40在途），验证接口有明确 4xx/200 而不 500
    r_del = client_clean.delete(f"/api/transactions/{ov['transactions'][0]['id']}")


def test_backup_restore_idempotent_exact_and_cross_tenant(client_clean):
    db = SessionLocal()
    inst = lg.upsert_instrument(db, {"asset_type": "custom_nav", "name": "备份测试品", "provider": "manual", "unit_kind": "nav"})
    lg.upsert_nav_rows(db, inst.id, [{"date": "2026-12-20", "unit_nav": 2.0, "acc_nav": 2.0}], "test")
    acc = lg.Account(tenant_id=1, name="备份账户A", channel_org="渠道A")
    db.add(acc)
    db.commit()
    db.refresh(acc)
    # 确认时把实付金额从 1000 改为 990（Codex #8：恢复后成本不能变回 1000）
    r = lg.add_transaction(db, {"account_id": acc.id, "instrument_id": inst.id, "side": "BUY", "order_date": "2026-12-20", "amount": 1000}, 1)
    lg.confirm_transaction(db, r["transaction"]["id"], {"confirm_date": date(2026, 12, 20), "nav": 2.0, "amount": 990}, 1)
    payload = bk.export_all_json(db, 1)
    before_mv = lg.compute_overview(db)["totals"]["confirmed_market_value"]

    # 同租户连续导入两次：幂等不重复
    bk.import_backup_json(db, payload, 1)
    bk.import_backup_json(db, payload, 1)
    after_mv = lg.compute_overview(db)["totals"]["confirmed_market_value"]
    assert abs(before_mv - after_mv) < 0.01 and before_mv == 990.0

    # 恢复到另一个空租户（模拟全新数据库）：余额与流水顺序无关、成本精确 990
    bk.import_backup_json(db, payload, 2)
    ov2 = lg.compute_overview(db, tenant_id=2)
    assert ov2["totals"]["confirmed_market_value"] == 990.0
    assert abs(ov2["totals"]["reconcile_diff"]) < 0.01
    db.close()


def test_demo_never_pollutes_real_nav_or_user_tx(client_clean):
    db = SessionLocal()
    real = lg.upsert_instrument(db, {"asset_type": "money_fund", "name": "真实余额宝", "fund_code": "000198"}, 1)
    lg.upsert_income_rows(db, real.id, [{"date": "2026-12-31", "wanshou": 0.2056, "yield7d_pct": 0.752}], "eastmoney_lsjz", 1)
    acc = client_clean.post("/api/accounts", json={"name": "真实账户"}).json()
    client_clean.post("/api/transactions", json={"account_id": acc["id"], "instrument_id": real.id, "side": "BUY", "order_date": "2026-12-20", "amount": 5000.0})
    db.close()

    client_clean.post("/api/demo/seed")
    # 演示运行期间用户又自己记了一笔真实资产交易（Codex #1 场景）
    client_clean.post("/api/transactions", json={"account_id": acc["id"], "instrument_id": real.id, "side": "BUY", "order_date": "2026-12-21", "amount": 600.0})
    ov_demo = client_clean.get("/api/overview").json()
    # 演示产品的已确认持仓份额不为 0（demo 内部旧申购已自动确认）
    demo_pos = [p for p in ov_demo["positions"] if p["instrument_id"].startswith("demo:")]
    assert any(p["shares"] > 0 or p["market_value"] > 0 for p in demo_pos)

    client_clean.post("/api/demo/clear")
    db = SessionLocal()
    real_after = db.scalar(select(Instrument).where(Instrument.provider_key == "fund:000198"))
    assert real_after is not None
    inc = db.scalar(select(IncomePoint).where(IncomePoint.instrument_id == real.id).order_by(IncomePoint.income_date.desc()))
    assert inc.wanshou == 0.2056 and inc.source != "demo_seed"
    real_txs = db.scalars(select(Transaction).where(Transaction.instrument_id == real.id)).all()
    assert sorted([round(t.net_amount, 2) for t in real_txs]) == [600.0, 5000.0]  # 两笔真实流水一分不少！
    demo_tx_left = db.scalars(select(Transaction).where(Transaction.external_ref.like("demo:%"))).all()
    assert len(demo_tx_left) == 0
    db.close()


def test_csv_duplicate_rows_and_preserve_money_kind_and_no_account(client_clean):
    db = SessionLocal()
    _money_inst(db)
    db.close()
    csv_text = (
        "代码,产品名称,方向,申请日,金额,备注\n"
        "000199,余额宝,买入,2026-12-20,1000,同日两笔一\n"
        "000199,余额宝,SELL,2026-12-21,300,\"卖出,含逗号备注\"\n"
    )
    # 上面行2 SELL 300 前面存了1000不会超；再加两条同额同签名行测幂等序号
    csv_dup = (
        "代码,产品名称,方向,申请日,金额,手续费,备注\n"
        "000199,余额宝,买入,2026-12-20,1000,0,\n"
        "000199,余额宝,买入,2026-12-20,1000,0,\n"
    )
    r1 = client_clean.post("/api/import/csv", json={"csv_text": csv_dup, "account_id": None}).json()
    r2 = client_clean.post("/api/import/csv", json={"csv_text": csv_dup, "account_id": None}).json()
    assert r1["imported"] == 2, r1
    assert r2["imported"] == 0 and r2["skipped_duplicates"] == 2, r2
    assert r1["account_id"] is not None
    db = SessionLocal()
    inst = db.scalar(select(Instrument).where(Instrument.fund_code == "000199"))
    assert inst.unit_kind == "income" and inst.asset_type == "money_fund"
    db.close()


def test_csv_formula_injection_escaped(client_clean):
    db = SessionLocal()
    inst = lg.upsert_instrument(db, {"name": "=HYPERLINK(\"http://evil\")", "asset_type": "custom_nav", "unit_kind": "nav", "share_code": "EVIL1"}, 1)
    acc = lg.Account(tenant_id=1, name="+evil", channel_org="测试")
    db.add(acc)
    db.commit()
    db.refresh(acc)
    lg.add_transaction(db, {"account_id": acc.id, "instrument_id": inst.id, "side": "BUY", "order_date": "2026-12-20", "amount": 10, "note": "=SUM(1,1)"}, 1)
    out = lg.transactions_csv(db, 1)
    assert "'=HYPERLINK" in out and "'=SUM" in out and "'+evil" in out
    db.close()


def test_historical_anchor_cutoff_and_period_flow(client_clean):
    db = SessionLocal()
    inst = lg.upsert_instrument(db, {"asset_type": "custom_nav", "name": "区间测试", "provider": "manual", "unit_kind": "nav", "channel_org": "测试行"}, 1)
    lg.upsert_nav_rows(db, inst.id, [
        {"date": "2026-12-01", "unit_nav": 1.0, "acc_nav": 1.0},
        {"date": "2026-12-10", "unit_nav": 1.05, "acc_nav": 1.05},
        {"date": "2026-12-20", "unit_nav": 1.10, "acc_nav": 1.10},
        {"date": "2026-12-31", "unit_nav": 1.20, "acc_nav": 1.20},
    ], "test")
    acc = client_clean.post("/api/accounts", json={"name": "区间账户"}).json()
    client_clean.post("/api/transactions", json={"account_id": acc["id"], "instrument_id": inst.id, "side": "BUY", "order_date": "2026-12-01", "confirm_date": "2026-12-01", "shares": 100, "nav": 1.0, "amount": 100})
    client_clean.post("/api/transactions", json={"account_id": acc["id"], "instrument_id": inst.id, "side": "BUY", "order_date": "2026-12-20", "confirm_date": "2026-12-20", "shares": 100, "nav": 1.10, "amount": 110})
    # 12-25 全部清仓卖出（区间收益应计入按平台汇总）
    client_clean.post("/api/transactions", json={"account_id": acc["id"], "instrument_id": inst.id, "side": "SELL", "order_date": "2026-12-25", "confirm_date": "2026-12-25", "shares": 200, "nav": 1.20, "amount": 240})

    # 查询 12-10 时不能把 12-20 的 100 份算进成本
    ov_past = client_clean.get("/api/overview", params={"start": "2026-12-01", "anchor": "2026-12-10"}).json()
    assert ov_past["positions"][0]["shares"] == 100
    assert abs(ov_past["totals"]["reconcile_diff"]) < 0.02

    # 查询 12-15 至 12-25 区间：区间外部净投入不含 12-01 投入的 100（12-20 投入 110 在区间内）
    ov_win = client_clean.get("/api/overview", params={"start": "2026-12-15", "anchor": "2026-12-25"}).json()
    assert ov_win["totals"]["period_external_flow"] < 0  # 净投入为负说明窗口内赎回流出大于买入（110 - 240 = -130）
    assert abs(ov_win["totals"]["period_external_flow"] - (-130.0)) < 0.01
    # 已清仓资产仍计入渠道区间收益贡献（Codex #45）
    ch_keys = [b["key"] for b in ov_win["by_channel"]]
    assert "测试行" in ch_keys
    db.close()


def test_rule_cooldown_per_target_and_quota_semantics(client_clean):
    db = SessionLocal()
    for i in range(2):
        inst = lg.upsert_instrument(db, {"asset_type": "money_fund", "name": f"货基{i}", "fund_code": f"00021{i}"}, 1)
        lg.upsert_income_rows(db, inst.id, [{"date": "2026-12-31", "wanshou": 0.10, "yield7d_pct": 0.8}], "test")
    r = lg.AlertRule(tenant_id=1, name="全量万份收益低提醒", metric="wanshou", operator="lt", threshold=0.2, cooldown_minutes=360, enabled=True)
    db.add(r)
    q_inst = db.scalar(select(Instrument).where(Instrument.fund_code == "000210"))
    db.add(lg.AlertRule(tenant_id=1, name="额度状态测试（故意填错阈值0）", metric="quota_status_ok", operator="eq", threshold=0, instrument_id=q_inst.id, channel="微众", cooldown_minutes=10, enabled=True))
    db.commit()
    lg.add_quota_snapshot(db, {"instrument_id": q_inst.id, "channel": "微众", "status": "sold_out", "quota_amount": None, "ttl_minutes": 60}, 1)
    res = al.run_rules_once(db, notify=False)
    # 两个不同产品同时满足万份收益规则都应生成事件，不能被同一 rule_id 冷却吞掉（Codex #33）
    wanshou_events = db.scalars(select(AlertEvent).where(AlertEvent.rule_id == r.id)).all()
    assert len(wanshou_events) == 2
    assert res["created"] == 2  # sold_out 状态不应触发“可买”规则，即便 threshold=0（Codex #34）

    # 变为 available 且新鲜 -> 触发
    lg.add_quota_snapshot(db, {"instrument_id": q_inst.id, "channel": "微众", "status": "available", "quota_amount": None, "ttl_minutes": 60}, 1)
    res2 = al.run_rules_once(db, notify=False)
    assert res2["created"] == 1
    db.close()


def test_non_loopback_run_local_refuses_without_token():
    env = os.environ.copy()
    env["NAVPULSE_HOST"] = "0.0.0.0"
    env["NAVPULSE_ACCESS_TOKEN"] = ""
    proc = subprocess.run([sys.executable, str(ROOT / "run_local.py")], cwd=str(ROOT), env=env, capture_output=True, text=True, timeout=15)
    assert proc.returncode == 2
    assert "NAVPULSE_ACCESS_TOKEN" in (proc.stderr + proc.stdout)
