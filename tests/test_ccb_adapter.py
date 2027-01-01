import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.providers import ccb_wealth as ccb
from app.providers.http import ProviderError


@pytest.fixture(autouse=True)
def _offline_guard(monkeypatch):
    def _forbid_network(*args, **kwargs):
        raise AssertionError(f"离线测试禁止未打桩的真实网络请求：{args} {kwargs}")

    monkeypatch.setattr(ccb, "request_text", _forbid_network)


def _income_raw(**overrides):
    raw = {
        "IvsmPd_ECD": "2501XO042A0000000",
        "Fnd_Nm": "中邮理财邮鸿宝42号（代销）",
        "Txn_Mkt_ID": "0PWM",
        "Inst_Nm": "中邮理财",
        "FndCo_Agnc_Sale_InsID": "005",
        "Valt_Dt": "20261230",
        "Unit_Ast_NetVal": "1.000000",
        "Lot_AcNetVal": "1.000000",
        "CrFd_7_Day_AnulRtRet": "1.32",
        "Each_TenThsnd_Pft_Amt": "0.3681",
        "SubTp_ID": "07",
    }
    raw.update(overrides)
    return raw


def _nav_raw(**overrides):
    raw = {
        "IvsmPd_ECD": "JXFXZDCY30D070302",
        "Fnd_Nm": "建信理财福星固收类最低持有30天产品第2期",
        "Txn_Mkt_ID": "0JH",
        "Inst_Nm": "建信理财",
        "FndCo_Agnc_Sale_InsID": "005",
        "Valt_Dt": "20261230",
        "Unit_Ast_NetVal": "1.015941",
        "Lot_AcNetVal": "1.015941",
        "CrFd_7_Day_AnulRtRet": "",
        "Each_TenThsnd_Pft_Amt": "0.0000",
        "SubTp_ID": "03",
    }
    raw.update(overrides)
    return raw


def test_parse_list_payload_success_str_and_bool():
    for flag in ("true", True):
        r = ccb.parse_list_payload({
            "SUCCESS": flag, "TOTAL_REC": "8199", "TOTAL_PAGE": "820",
            "PROD_MARKET_LIST": [_income_raw(), _nav_raw()],
        })
        assert r["total"] == 8199 and r["total_page"] == 820
        assert len(r["items"]) == 2


def test_parse_list_payload_failure_raises():
    for bad in ({"SUCCESS": "false"}, {"SUCCESS": False}, {"SUCCESS": "TRUE_FALSE"}, {}):
        with pytest.raises(ProviderError):
            ccb.parse_list_payload(bad)


def test_parse_list_payload_skips_rows_without_code():
    r = ccb.parse_list_payload({
        "SUCCESS": "true", "TOTAL_REC": "2", "TOTAL_PAGE": "1",
        "PROD_MARKET_LIST": [_income_raw(), {"IvsmPd_ECD": "", "Fnd_Nm": "空代码"}, {"Fnd_Nm": "缺代码"}, None],
    })
    assert len(r["items"]) == 1
    assert r["items"][0]["product_code"] == "2501XO042A0000000"


def test_normalize_income_07_fields():
    it = ccb.normalize_ccb_item(_income_raw())
    assert it["product_code"] == "2501XO042A0000000"
    assert it["wanshou"] == 0.3681
    assert it["yield7d_pct"] == 1.32
    assert it["unit_nav"] == 1.0
    assert it["unit_kind"] == "income"
    assert it["sub_type"] == "07"
    assert it["is_closed"] is False
    assert it["nav_date"] == "2026-12-30"
    assert it["market_id"] == "0PWM" and it["agency_id"] == "005"
    assert it["detail_url"].endswith("detail.html?IvsmPd_ECD=2501XO042A0000000")


@pytest.mark.parametrize("sub_type,is_closed", [("03", False), ("04", True)])
def test_normalize_nav_ignores_placeholder_wanshou(sub_type, is_closed):
    it = ccb.normalize_ccb_item(_nav_raw(SubTp_ID=sub_type, Each_TenThsnd_Pft_Amt="0.0000", CrFd_7_Day_AnulRtRet="2.5"))
    assert it["wanshou"] is None
    assert it["yield7d_pct"] is None
    assert it["unit_kind"] == "nav"
    assert it["unit_nav"] == pytest.approx(1.015941)
    assert it["is_closed"] is is_closed


def test_normalize_acc_nav_fallback_and_invalid_date():
    it = ccb.normalize_ccb_item(_nav_raw(Lot_AcNetVal="", Valt_Dt="20261340"))
    assert it["acc_nav"] == it["unit_nav"]
    assert it["nav_date"] == ""


def test_fetch_list_page_fixed_rec_in_page_and_ajax_headers(monkeypatch):
    calls = []

    def fake_req(method, url, **kwargs):
        calls.append((method, url, kwargs))
        return json.dumps({"SUCCESS": "true", "TOTAL_REC": "1", "TOTAL_PAGE": "1", "PROD_MARKET_LIST": [_income_raw()]}), {}

    monkeypatch.setattr(ccb, "request_text", fake_req)
    r = ccb.fetch_list_page(3, product_code=" 2501XO042A0000000 ")
    assert len(r["items"]) == 1
    _, url, kw = calls[0]
    assert url == ccb.TRAN_URL
    assert kw["params"]["REC_IN_PAGE"] == 20
    assert int(kw["params"]["PAGE_JUMP"]) == 3
    assert kw["params"]["IvsmPd_ECD"] == "2501XO042A0000000"
    assert kw["params"]["TXCODE"] == "NLC165"
    assert kw["headers"]["X-Requested-With"] == "XMLHttpRequest"
    assert kw["expect_json"] is True and kw["min_interval"] == 2.2 and kw["retries"] == 1

    ccb.fetch_list_page()
    assert "IvsmPd_ECD" not in calls[1][2]["params"]
    assert calls[1][2]["params"]["REC_IN_PAGE"] == 20


def test_find_by_code_exact_match_and_not_found(monkeypatch):
    monkeypatch.setattr(ccb, "fetch_list_page", lambda page_no=1, product_code="": {
        "total": 2, "total_page": 1,
        "items": [
            ccb.normalize_ccb_item(_income_raw(IvsmPd_ECD="BKBY00GS260904205")),
            ccb.normalize_ccb_item(_income_raw(IvsmPd_ECD="BKBY00GS260904205X")),
        ],
    })
    item = ccb.find_by_code("bkby00gs260904205")
    assert item["product_code"] == "BKBY00GS260904205"
    with pytest.raises(ProviderError, match="IvsmPd_ECD"):
        ccb.find_by_code("NO_SUCH_CODE")


def test_parse_history_txt_scaling_and_invalid_rows():
    payload = {
        "Index_Group": [
            {"Qtn_Dt": "20261229", "Exp_YldRto": "0.013100"},
            {"Qtn_Dt": "2026-12-30", "Exp_YldRto": "0.013200"},
            {"Qtn_Dt": "20261231", "Exp_YldRto": "0.013300"},
            {"Qtn_Dt": "20260230", "Exp_YldRto": "0.5"},
            {"Qtn_Dt": "bad-date", "Exp_YldRto": "0.5"},
            {"Qtn_Dt": "20270101", "Exp_YldRto": ""},
            {"Qtn_Dt": "20270101", "Exp_YldRto": "--"},
            {"Qtn_Dt": "20270101", "Exp_YldRto": "abc"},
        ]
    }
    r01 = ccb.parse_history_txt(payload, "01")
    assert r01 == {"2026-12-29": pytest.approx(1.31), "2026-12-30": pytest.approx(1.32), "2026-12-31": pytest.approx(1.33)}
    r01_json = ccb.parse_history_txt(json.dumps(payload), "01")
    assert list(r01_json.keys()) == ["2026-12-29", "2026-12-30", "2026-12-31"]
    assert ccb.parse_history_txt({"Index_Group": [{"Qtn_Dt": "20261230", "Exp_YldRto": "0.368100"}]}, "15") == {"2026-12-30": 0.3681}
    assert ccb.parse_history_txt({"Index_Group": [{"Qtn_Dt": "20261230", "Exp_YldRto": "1.016160"}]}, "09") == {"2026-12-30": 1.016160}
    assert ccb.parse_history_txt({"Index_Group": [{"Qtn_Dt": "20261230", "Exp_YldRto": "1.020000"}]}, "10") == {"2026-12-30": 1.02}


def test_parse_history_txt_invalid_json_raises():
    with pytest.raises(ProviderError):
        ccb.parse_history_txt("<html>not json</html>", "09")


def _make_history_fake(raw_item, series_by_ctrl, ready_by_ctrl=None, seen=None):
    ready_by_ctrl = ready_by_ctrl or {}

    def fake_req(method, url, params=None, headers=None, **kwargs):
        assert method == "GET"
        assert headers and headers.get("X-Requested-With") == "XMLHttpRequest"
        assert kwargs.get("min_interval") == 2.2
        params = params or {}
        if seen is not None:
            seen.append((url, dict(params)))
        txcode = params.get("TXCODE")
        if txcode == "NLC165":
            return json.dumps({"SUCCESS": "true", "TOTAL_REC": "1", "TOTAL_PAGE": "1", "PROD_MARKET_LIST": [raw_item]}), {}
        if txcode == "NLCZST":
            ctrl = params["Ctrl_Ind_Cgy"]
            return json.dumps({"result": ready_by_ctrl.get(ctrl, "y")}), {}
        if url.startswith(ccb.CCB_BASE + "/newsinfo/finance/") and url.endswith(".txt"):
            prefix = f"{ccb.CCB_BASE}/newsinfo/finance/{raw_item['IvsmPd_ECD']}{raw_item['Txn_Mkt_ID']}{raw_item['FndCo_Agnc_Sale_InsID']}40"
            assert url.startswith(prefix), f"非预期 txt URL: {url}"
            ctrl = url[len(prefix):-len(".txt")]
            return json.dumps({"Index_Group": series_by_ctrl.get(ctrl, [])}), {}
        raise AssertionError(f"未预期的请求: {url} {params}")

    return fake_req


def test_fetch_history_series_income_union_and_none_wanshou_dropped(monkeypatch):
    seen = []
    series = {
        "01": [
            {"Qtn_Dt": "20261229", "Exp_YldRto": "0.013000"},
            {"Qtn_Dt": "20261230", "Exp_YldRto": "0.013200"},
            {"Qtn_Dt": "20261231", "Exp_YldRto": "0.013500"},
        ],
        "15": [
            {"Qtn_Dt": "20261230", "Exp_YldRto": "0.368100"},
            {"Qtn_Dt": "20261231", "Exp_YldRto": "0.370000"},
        ],
    }
    monkeypatch.setattr(ccb, "request_text", _make_history_fake(_income_raw(), series, seen=seen))
    r = ccb.fetch_history_series("2501XO042A0000000", "0PWM", "005", "07")
    assert r["unit_kind"] == "income" and r["nav_rows"] == []
    assert r["income_rows"] == [
        {"date": "2026-12-30", "wanshou": 0.3681, "yield7d_pct": pytest.approx(1.32)},
        {"date": "2026-12-31", "wanshou": 0.37, "yield7d_pct": pytest.approx(1.35)},
    ]
    ctrls = [p["Ctrl_Ind_Cgy"] for u, p in seen if p.get("TXCODE") == "NLCZST"]
    assert ctrls == ["01", "15"]


def test_fetch_history_series_income_partial_failure_still_ok(monkeypatch):
    series = {"15": [{"Qtn_Dt": "20261230", "Exp_YldRto": "0.368100"}]}
    monkeypatch.setattr(ccb, "request_text", _make_history_fake(
        _income_raw(), series, ready_by_ctrl={"01": "n", "15": "y"}
    ))
    r = ccb.fetch_history_series("2501XO042A0000000", "0PWM", "005", "07")
    assert r["income_rows"] == [{"date": "2026-12-30", "wanshou": 0.3681, "yield7d_pct": None}]


def test_fetch_history_series_raises_when_all_empty(monkeypatch):
    monkeypatch.setattr(ccb, "request_text", _make_history_fake(
        _income_raw(), {}, ready_by_ctrl={"01": "n", "15": "n"}
    ))
    with pytest.raises(ProviderError):
        ccb.fetch_history_series("2501XO042A0000000", "0PWM", "005", "07")

    monkeypatch.setattr(ccb, "request_text", _make_history_fake(_nav_raw(), {}, ready_by_ctrl={"09": "n"}))
    with pytest.raises(ProviderError):
        ccb.fetch_history_series("JXFXZDCY30D070302", "0JH", "005", "03")


def test_fetch_history_series_nav_only_requests_09_sorted_and_positive(monkeypatch):
    seen = []
    series = {
        "09": [
            {"Qtn_Dt": "20261230", "Exp_YldRto": "1.016160"},
            {"Qtn_Dt": "20261229", "Exp_YldRto": "1.015900"},
            {"Qtn_Dt": "20261231", "Exp_YldRto": "0"},
            {"Qtn_Dt": "20270101", "Exp_YldRto": "-1"},
        ],
        "10": [{"Qtn_Dt": "20261230", "Exp_YldRto": "9.99"}],
    }
    monkeypatch.setattr(ccb, "request_text", _make_history_fake(_nav_raw(), series, seen=seen))
    r = ccb.fetch_history_series("JXFXZDCY30D070302", "0JH", "005", "03")
    assert r["unit_kind"] == "nav" and r["income_rows"] == []
    assert r["nav_rows"] == [
        {"date": "2026-12-29", "unit_nav": 1.0159, "acc_nav": 1.0159, "change_pct": None},
        {"date": "2026-12-30", "unit_nav": 1.01616, "acc_nav": 1.01616, "change_pct": None},
    ]
    ctrls = [p["Ctrl_Ind_Cgy"] for u, p in seen if p.get("TXCODE") == "NLCZST"]
    assert ctrls == ["09"]


def test_fetch_nav_series_income_latest_from_history_and_contract_keys(monkeypatch):
    series = {
        "01": [{"Qtn_Dt": "20261230", "Exp_YldRto": "0.013200"}, {"Qtn_Dt": "20261231", "Exp_YldRto": "0.013400"}],
        "15": [{"Qtn_Dt": "20261230", "Exp_YldRto": "0.368100"}, {"Qtn_Dt": "20261231", "Exp_YldRto": "0.375000"}],
    }
    monkeypatch.setattr(ccb, "request_text", _make_history_fake(_income_raw(), series))
    r = ccb.fetch_nav_series("2501XO042A0000000")
    assert r["requested_code"] == "2501XO042A0000000"
    assert r["product_code"] == "2501XO042A0000000"
    assert r["reg_code"] == ""
    assert r["manager_org"] == "中邮理财" and r["manager_short"] == "中邮理财"
    assert r["channel_org"] == "建设银行"
    assert r["unit_kind"] == "income"
    assert r["currency"] == "CNY"
    assert r["nav_rows"] == []
    assert r["income_rows"][-1]["date"] == "2026-12-31"
    assert r["income_rows"][-1]["wanshou"] == 0.375
    assert r["income_rows"][-1]["yield7d_pct"] == pytest.approx(1.34)
    assert r["meta"]["sub_type"] == "07" and r["meta"]["market_id"] == "0PWM"
    assert r["meta"]["agency_id"] == "005" and r["meta"]["is_closed"] is False


def test_fetch_nav_series_nav_and_usd_currency_and_term(monkeypatch):
    raw = _nav_raw(Fnd_Nm="建信理财美元固收90天产品", SubTp_ID="03")
    series = {"09": [{"Qtn_Dt": "20261231", "Exp_YldRto": "1.016160"}, {"Qtn_Dt": "20261230", "Exp_YldRto": "1.015900"}]}
    monkeypatch.setattr(ccb, "request_text", _make_history_fake(raw, series))
    r = ccb.fetch_nav_series("JXFXZDCY30D070302")
    assert r["unit_kind"] == "nav" and r["income_rows"] == []
    assert r["currency"] == "USD"
    assert r["term_text"] == "90天"
    assert [x["date"] for x in r["nav_rows"]] == ["2026-12-30", "2026-12-31"]
    assert r["nav_rows"][-1]["acc_nav"] == pytest.approx(1.016160)


def test_fetch_nav_series_item_hint_skips_list_lookup(monkeypatch):
    series = {"09": [{"Qtn_Dt": "20261230", "Exp_YldRto": "1.015941"}]}

    def fake_req(method, url, params=None, **kwargs):
        params = params or {}
        if params.get("TXCODE") == "NLC165":
            raise AssertionError("提供完整 item_hint 时不应再请求列表接口")
        if params.get("TXCODE") == "NLCZST":
            assert params["Txn_Mkt_ID"] == "0JH" and params["FndCo_Agnc_Sale_InsID"] == "005"
            return json.dumps({"result": "y"}), {}
        return json.dumps({"Index_Group": series["09"]}), {}

    monkeypatch.setattr(ccb, "request_text", fake_req)
    monkeypatch.setattr(ccb, "find_by_code", lambda code: (_ for _ in ()).throw(AssertionError("不应调用 find_by_code")))

    r = ccb.fetch_nav_series("JXFXZDCY30D070302", item_hint={
        "product_code": "JXFXZDCY30D070302",
        "market_id": "0JH", "agency_id": "005", "sub_type": "03", "name": "建信理财福星30天",
    })
    assert r["product_code"] == "JXFXZDCY30D070302"
    assert r["unit_kind"] == "nav" and len(r["nav_rows"]) == 1

    r2 = ccb.fetch_nav_series("JXFXZDCY30D070302", item_hint=_nav_raw())
    assert r2["name"] == _nav_raw()["Fnd_Nm"] and r2["market_id"] == "0JH"


def test_fetch_nav_series_fallback_to_list_values(monkeypatch):
    income_raw = _income_raw()
    monkeypatch.setattr(ccb, "request_text", _make_history_fake(
        income_raw, {}, ready_by_ctrl={"01": "n", "15": "n"}
    ))
    r = ccb.fetch_nav_series(income_raw["IvsmPd_ECD"])
    assert r["meta"].get("series_from_list_fallback") is True
    assert r["income_rows"] == [{"date": "2026-12-30", "wanshou": 0.3681, "yield7d_pct": 1.32}]

    nav_raw = _nav_raw()
    monkeypatch.setattr(ccb, "request_text", _make_history_fake(nav_raw, {}, ready_by_ctrl={"09": "n"}))
    r2 = ccb.fetch_nav_series(nav_raw["IvsmPd_ECD"])
    assert r2["meta"].get("series_from_list_fallback") is True
    assert r2["nav_rows"] == [{"date": "2026-12-30", "unit_nav": pytest.approx(1.015941), "acc_nav": pytest.approx(1.015941), "change_pct": None}]


def test_fetch_nav_series_raises_when_fallback_impossible(monkeypatch):
    bad = _nav_raw(Unit_Ast_NetVal="", Valt_Dt="")
    monkeypatch.setattr(ccb, "request_text", _make_history_fake(bad, {}, ready_by_ctrl={"09": "n"}))
    with pytest.raises(ProviderError):
        ccb.fetch_nav_series(bad["IvsmPd_ECD"])


def test_looks_like_ccb_code_positive_samples():
    positives = [
        "2501XO042A0000000",
        "GDEW10351D0000000",
        "JXFXZDCY30D070302",
        "JXHZRSJSGS072602A",
        "BKBY00GS260904205",
        "AF269516S00000000",
    ]
    for code in positives:
        assert len(code) == 17
        assert ccb.looks_like_ccb_code(code) is True
        assert ccb.looks_like_ccb_code(code, strict_length=False) is True


def test_looks_like_ccb_code_negative_samples():
    negatives = ["110022", "107601A", "20G2901B", "DZZQ1901", "Z7001620000021"]
    for code in negatives:
        assert ccb.looks_like_ccb_code(code) is False
        assert ccb.looks_like_ccb_code(code, strict_length=False) is False


def test_looks_like_ccb_code_strict_vs_loose_length_and_charset():
    sixteen = "A1234567890BCDEF"
    assert len(sixteen) == 16
    assert ccb.looks_like_ccb_code(sixteen, strict_length=True) is False
    assert ccb.looks_like_ccb_code(sixteen, strict_length=False) is True
    assert ccb.looks_like_ccb_code("abcdefghij1234567") is False
    assert ccb.looks_like_ccb_code("ABCDEFGHIJKLMNOPQ") is False
    assert ccb.looks_like_ccb_code("12345678901234567") is False
    assert ccb.looks_like_ccb_code("") is False
    assert ccb.looks_like_ccb_code(None) is False


def test_fetch_full_catalog_sample_pagination(monkeypatch):
    pages = []

    def fake_page(page_no=1, product_code=""):
        pages.append(page_no)
        return {"total": 3, "total_page": 5, "items": [ccb.normalize_ccb_item(_income_raw(IvsmPd_ECD=f"CODE{page_no}0000000000"))]}

    monkeypatch.setattr(ccb, "fetch_list_page", fake_page)
    items = ccb.fetch_full_catalog_sample(max_pages=3)
    assert pages == [1, 2, 3] and len(items) == 3

    pages.clear()
    monkeypatch.setattr(ccb, "fetch_list_page", lambda page_no=1, product_code="": {
        "total": 2, "total_page": 2, "items": [ccb.normalize_ccb_item(_income_raw(IvsmPd_ECD=f"C{page_no}"))] if page_no <= 2 else []
    })
    items2 = ccb.fetch_full_catalog_sample(max_pages=5)
    assert len(items2) == 2
