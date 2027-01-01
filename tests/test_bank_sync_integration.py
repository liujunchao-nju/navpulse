"""ICBC / CMB / CCB 同步、口径入库、通用刷新与建行本地目录筛选的离线集成测试。"""
import pytest
from sqlalchemy import delete

from app.db import SessionLocal
from app.models import Instrument, NavPoint, IncomePoint, Transaction, BalanceSnapshot, FetchLog
from app.services import sync as sy, smart_add as sa, ccb_catalog as cc


@pytest.fixture()
def db():
    s = SessionLocal()
    for m in (Transaction, BalanceSnapshot, NavPoint, IncomePoint, FetchLog, Instrument):
        s.execute(delete(m))
    s.commit()
    yield s
    for m in (Transaction, BalanceSnapshot, NavPoint, IncomePoint, FetchLog, Instrument):
        s.execute(delete(m))
    s.commit()
    s.close()


def _fake_icbc_nav(code, pages=1, manager_org="", name_hint=""):
    return {
        "product_code": code, "name": name_hint or "工银添利宝测试", "manager_org": manager_org or "工银理财有限责任公司",
        "reg_code": "", "unit_kind": "income", "table_type": "0", "currency": "CNY",
        "nav_rows": [], "income_rows": [
            {"date": "2026-12-29", "wanshou": 0.50, "yield7d_pct": 1.41},
            {"date": "2026-12-30", "wanshou": 0.51, "yield7d_pct": 1.42},
        ], "detail_url": f"https://www.icbc.com.cn/detail/?prodId={code}", "meta": {},
    }


def test_sync_icbc_income_and_refresh_routing(db, monkeypatch):
    monkeypatch.setattr(sy.icbc, "fetch_nav_series", _fake_icbc_nav)
    r = sy.sync_icbc_product(db, "20G2901B")
    assert r["ok"] and r["unit_kind"] == "income" and r["provider_key"] == "icbc:20G2901B"
    # 重复同步幂等，不重复写入
    sy.sync_icbc_product(db, "20G2901B")
    from sqlalchemy import select, func
    cnt = db.scalar(select(func.count(IncomePoint.id)).where(IncomePoint.instrument_id == r["instrument_id"]))
    assert cnt == 2
    rr = sy.refresh_single_instrument(db, r["instrument_id"])
    assert rr["provider"] == "icbc" and rr["result"]["ok"]


def test_sync_cmb_income_disclosed_flag_and_reg_code(db, monkeypatch):
    def fake_cmb(code, pages=1, item_hint=None):
        return {
            "product_code": code, "name": "朝招金7007", "full_name": "招银朝招金", "reg_code": "Z7001600000001",
            "manager_org": "招银理财有限责任公司", "risk_level": "R1", "term_text": "", "unit_kind": "income",
            "income_disclosed": True, "currency": "CNY", "nav_rows": [],
            "income_rows": [{"date": "2026-12-30", "wanshou": 0.3275, "yield7d_pct": 1.22}],
            "extra_metrics": {"zprf1mn": "1.17%"}, "detail_url": "https://cfweb.example/d", "meta": {},
        }
    monkeypatch.setattr(sy.cmb, "fetch_nav_series", fake_cmb)
    r = sy.sync_cmb_product(db, "7007")
    assert r["ok"] and r["reg_code"] == "Z7001600000001"
    bundles = sy.build_compare_bundles(db, [r["provider_key"]])
    assert len(bundles) == 1 and bundles[0]["reg_code"] == "Z7001600000001"
    assert bundles[0]["extra_metrics"]["zprf1mn"] == "1.17%"


def test_sync_ccb_nav_and_public_snapshot_inclusion(db, monkeypatch):
    def fake_ccb(code, item_hint=None):
        return {
            "product_code": code, "name": "建信福星30天", "reg_code": "", "manager_org": "建信理财", "manager_short": "建信理财",
            "channel_org": "建设银行", "unit_kind": "nav", "currency": "CNY", "term_text": "30天", "sub_type": "03",
            "nav_rows": [{"date": "2026-12-31", "unit_nav": 1.01616, "acc_nav": 1.01616}],
            "income_rows": [], "market_id": "0JH", "agency_id": "005",
            "detail_url": "https://sinfo.ccb.com/detail", "meta": {"market_id": "0JH", "agency_id": "005", "sub_type": "03"},
        }
    monkeypatch.setattr(sy.ccb, "fetch_nav_series", fake_ccb)
    r = sy.sync_ccb_product(db, "JXFXZDCY30D070302")
    assert r["ok"] and r["manager_org"] == "建信理财有限责任公司" and r["as_of"] == "2026-12-31"
    rr = sy.refresh_single_instrument(db, r["provider_key"])
    assert rr["provider"] == "ccb" and rr["result"]["ok"]
    payload, _ = sy.build_public_snapshot(db)
    assert any(i["provider_key"] == r["provider_key"] for i in payload["instruments"])
    # 公开快照绝不包含私人交易或账户余额
    assert "transactions" not in payload and "balances" not in payload


def test_quick_add_preferred_provider_key_routes_exact(db, monkeypatch):
    monkeypatch.setattr(sy.icbc, "fetch_nav_series", _fake_icbc_nav)
    r = sa.quick_add(db, "20G2901B", preferred_provider_key="icbc:20G2901B")
    assert r["ok"] and r["added"]["provider_key"] == "icbc:20G2901B"


def test_ccb_local_catalog_filter_and_merge(monkeypatch):
    import tempfile, shutil
    from pathlib import Path
    tmpdir = Path(tempfile.mkdtemp(prefix="ccb_cat_test_"))
    try:
        fake_file = tmpdir / "ccb_catalog.json"
        monkeypatch.setattr(cc, "CACHE_FILE", fake_file)
        sample = [
            {"product_code": "A1", "name": "建信龙宝现金", "manager_short": "建信理财", "nav_date": "2026-12-30", "wanshou": 0.45, "yield7d_pct": 1.5, "unit_kind": "income", "sub_type": "07", "is_closed": False},
            {"product_code": "B2", "name": "建信封闭365", "manager_short": "建信理财", "nav_date": "2026-12-30", "wanshou": None, "yield7d_pct": None, "unit_kind": "nav", "sub_type": "04", "is_closed": True},
            {"product_code": "C3", "name": "中邮邮鸿宝", "manager_short": "中邮理财", "nav_date": "2026-12-30", "wanshou": 0.36, "yield7d_pct": 1.32, "unit_kind": "income", "sub_type": "07", "is_closed": False},
        ]
        c = cc.merge_items(cc.load_cache(), sample)
        cc._save_cache(c)
        assert cc.count_filtered("龙宝") == 1
        assert cc.count_filtered(manager="建信理财", only_income=True) == 1
        arr = cc.search_local_catalog(only_income=True, sort_by="wanshou")
        assert arr[0]["product_code"] == "A1"
        pool = cc.build_public_pool(max_items=10)
        assert len(pool) == 3 and pool[0]["c"]
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)
