"""验证工行渠道代销份额代码解析与管理人归属（不访问外网）。"""
from app.providers import icbc_wealth as icbc
from app.services import ledger as lg, sync as sy
from app.db import SessionLocal
from sqlalchemy import delete as sql_delete


def _fake_row(prod_id, sale_target="7", enro="ZY1", name="测试产品"):
    return {
        "prodId": prod_id, "saleTarget": sale_target, "prodName": name, "sysName": name,
        "enroFrid": {"ZXY": "招银理财有限责任公司"}.get(enro, {"ZY1": "招银理财有限责任公司", "Y3": "中银理财有限责任公司"}.get(enro, enro)),
        "pubDate": "2026-12-30", "modelType": "1",
    }


def _mock_catalog(monkeypatch):
    catalog = {
        "120034GH": [_fake_row("120034GH", "7", "ZY1", "招银理财招睿添金日开4号固定收益类理财计划")],
        "132091N": [_fake_like := {"prodId": "132091N", "saleTarget": "7", "prodName": "招银理财招睿添利日开16号固定收益类理财计划", "enroFrid": "ZY1"}],
        "21GS2637": [{"prodId": "21GS2637", "saleTarget": "2", "prodName": "工银理财·天天鑫添益固定收益类开放式理财产品", "enroFrid": "GY"}],
        "WFDY1D1A": [{"prodId": "WFDY1D'1A".replace("'", ""), "saleTarget": "7", "prodId": "WFDY1D1A", "prodName": "中银理财-稳富固收增强全球多元策略日开01", "enroFrid": "Y3"}],
    }
    def fake_q(kw, st, ps):
        return icbc.parse_product_list_payload({"code": 0, "data": {"total": len(catalog.get(kw, [])), "list": catalog.get(kw, []), "pageIndex": 1, "pages": 1}}, keyword=kw)["items"]
    monkeypatch.setattr(icbc, "_query_list_once", fake_q)
    icbc._SEARCH_CACHE.clear()


def test_icbc_twin_letter_code_recognized():
    assert icbc.looks_like_icbc_share_code("120034GH") is True
    assert icbc.looks_like_icbc_share_code("107601A") is False  # 招行单尾字母不误判


def test_app_wrapped_suffix_resolves_canonical(monkeypatch):
    _mock_catalog(monkeypatch)
    res = icbc.search_products("WFDY1D1A01", limit=5)
    assert len(res) == 1
    assert res[0]["prod_id"] == "WFDY1D1A"
    assert res[0]["matched_from"] == "WFDY1D1A01"
    assert res[0]["manager_short"] == "中银理财"


def test_sync_icbc_product_sets_true_manager_and_aliases(monkeypatch):
    _mock_catalog(monkeypatch)
    def fake_nav(code, pages=1, manager_org="", name_hint=""):
        return {
            "requested_code": code, "product_code": code, "name": name_hint or code,
            "manager_org": manager_org or "工银理财有限责任公司", "reg_code": "",
            "unit_kind": "nav", "table_type": "1", "currency": "CNY",
            "nav_rows": [{"date": "2026-12-29", "unit_nav": 1.01, "acc_nav": 1.01},
                         {"date": "2026-12-30", "unit_nav": 1.0153, "acc_nav": 1.0153}],
            "income_rows": [], "detail_url": "", "meta": {},
        }
    monkeypatch.setattr(sy.icbc, "fetch_nav_series", fake_nav)

    # 自动把别名加入 meta 后，公开快照导出也带上 search_aliases
    from app.services.calc_pure import compute_instrument_metrics  # noqa: F401

    db = SessionLocal()
    try:
        # 清理测试残留（仅限专用测试份额代码）
        for sc in ("WFDY1D1A", "120034GH"):
            exist = db.query(lg.Instrument).filter(lg.Instrument.share_code == sc).all()
            for obj in exist:
                db.execute(sql_delete(lg.NavPoint).where(lg.NavPoint.instrument_id == obj.id))
                db.execute(sql_delete(lg.Transaction).where(lg.Transaction.instrument_id == obj.id))
                db.delete(obj)
        db.commit()

        r1 = sy.sync_icbc_product(db, "WFDY1D1A01", pages=1, watch=False)
        assert r1["product_code"] == "WFDY1D1A"
        assert r1["display_alias"] == "WFDY1D1A01"
        assert "中银理财" in r1["manager_org"]
        assert r1["name"].startswith("中银理财")

        r2 = sy.sync_icbc_product(db, "120034GH", pages=1, watch=False)
        assert "招银理财" in r2["manager_org"]
        assert r2["name"].startswith("招银理财")

        inst1 = db.query(lg.Instrument).filter(lg.Instrument.share_code == "WFDY1D1A").first()
        assert "WFDY1D1A01" in (lg.safe_json(inst1.meta_json).get("search_aliases") or [])
    finally:
        for sc in ("WFDY1D1A", "120034GH"):
            exist = db.query(lg.Instrument).filter(lg.Instrument.share_code == sc).all()
            for obj in exist:
                db.execute(sql_delete(lg.NavPoint).where(lg.NavPoint.instrument_id == obj.id))
                db.execute(sql_delete(lg.Transaction).where(lg.Transaction.instrument_id == obj.id))
                db.delete(obj)
        db.commit()
        db.close()
