"""工行（icbc_wealth）与招行（cmb_wealth）公开净值适配器离线单测。

默认全部离线运行：通过 autouse fixture 拦截底层 request_text，严禁真实网络请求。
仅当显式设置环境变量 NAVPULSE_LIVE_BANK_TEST=1 时，才会额外运行门控的 live_smoke 验收用例。
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.providers import cmb_wealth, icbc_wealth  # noqa: E402
from app.providers.http import ProviderError  # noqa: E402
from app.providers.sm4 import sm4_ecb_encrypt_b64  # noqa: E402


@pytest.fixture(autouse=True)
def _forbid_network(monkeypatch: pytest.MonkeyPatch):
    """离线测试保险丝：任何漏网的底层 HTTP 调用直接报错，绝不发出真实请求。"""
    if os.environ.get("NAVPULSE_LIVE_BANK_TEST") == "1":
        yield
        return

    def _blocked(*args, **kwargs):
        raise AssertionError(f"离线单测禁止发起真实网络请求: {args} {kwargs}")

    monkeypatch.setattr(icbc_wealth, "request_text", _blocked)
    monkeypatch.setattr(cmb_wealth, "request_text", _blocked)
    yield


# ---------------------------------------------------------------------------
# 工行 fixtures 与测试
# ---------------------------------------------------------------------------

def _icbc_product_row(prod_id: str, sale_target: str = "2", enro: str = "GY", name: str = "") -> dict:
    return {
        "prodId": prod_id,
        "pubDate": "2026-12-31",
        "sysTitle": f"{name or prod_id}净值公告",
        "prodName": name or f"工银理财·{prod_id}产品",
        "saleTarget": sale_target,
        "zoneNo": "0000",
        "modelType": "02",
        "enroFrid": enro,
        "prodTemplateCode": "1000000229",
    }


def _icbc_nav_page(rows: list[dict], code: int = 0, message: str = "成功") -> dict:
    return {
        "code": code,
        "message": message,
        "data": {"pageIndex": 1, "pageSize": 20, "pages": 1, "total": len(rows), "list": rows},
    }


def test_icbc_parse_product_list_exact_code_first_and_manager_map():
    payload = {
        "code": 0,
        "message": "成功",
        "data": {
            "pageIndex": 1,
            "pageSize": 20,
            "pages": 3,
            "total": 45,
            "list": [
                _icbc_product_row("DZZQ1902", enro="GY"),
                _icbc_product_row("ZY1ABC", sale_target="3", enro="ZY1", name="招银产品"),
                _icbc_product_row("DZZQ1901", enro="XX9", name="未知机构产品"),
            ],
        },
    }
    res = icbc_wealth.parse_product_list_payload(payload, keyword=" dzzq1901 ")
    assert res["total"] == 45
    assert res["page_index"] == 1
    assert res["pages"] == 3
    items = res["items"]
    assert items[0]["prod_id"] == "DZZQ1901"

    # 未知机构代码兜底且保留 enro_frid
    assert items[0]["manager_org"] == "机构代码XX9"
    assert items[0]["enro_frid"] == "XX9"

    by_code = {it["prod_id"]: it for it in items}
    assert by_code["DZZQ1902"]["manager_org"] == "工银理财有限责任公司"
    assert by_code["DZZQ1902"]["manager_short"] == "工银理财"
    assert by_code["ZY1ABC"]["manager_org"] == "招银理财有限责任公司"
    assert by_code["ZY1ABC"]["manager_short"] == "招银理财"
    assert by_code["ZY1ABC"]["sale_target"] == "3"
    assert by_code["DZZQ1902"]["detail_url"] == (
        "https://www.icbc.com.cn/webpage/finance/disclosure/detail/?prodId=DZZQ1902&saleTarget=2"
    )


def test_icbc_parse_product_list_default_manager_when_enro_empty():
    payload = {
        "code": 0,
        "data": {"list": [_icbc_product_row("23G2000E", enro="")], "total": 1, "pageIndex": 1, "pages": 1},
    }
    res = icbc_wealth.parse_product_list_payload(payload, default_manager="工银理财有限责任公司")
    assert res["items"][0]["manager_org"] == "工银理财有限责任公司"
    assert res["items"][0]["enro_frid"] == ""


def test_icbc_parse_product_list_bad_payload_raises():
    with pytest.raises(ProviderError):
        icbc_wealth.parse_product_list_payload({"code": 500, "data": {}})
    with pytest.raises(ProviderError):
        icbc_wealth.parse_product_list_payload({"code": 0, "data": None})


@pytest.mark.parametrize(
    "code",
    ["DZZQ1901", "20G2901B", "20G2901D", "18G0101J", "23G2000E", "26G2347B", "26GS1253", "21GS5630"],
)
def test_icbc_looks_like_share_code_positive(code: str):
    assert icbc_wealth.looks_like_icbc_share_code(code) is True


@pytest.mark.parametrize(
    "code",
    ["110022", "107601A", "7007", "LXTT54A", "Z7001620000021", "WFGPJAY7DCYQA", "7008G", ""],
)
def test_icbc_looks_like_share_code_negative(code: str):
    assert icbc_wealth.looks_like_icbc_share_code(code) is False


def test_icbc_search_products_empty_keyword_no_request(monkeypatch: pytest.MonkeyPatch):
    called = []
    monkeypatch.setattr(icbc_wealth, "request_text", lambda *a, **kw: called.append(1))
    assert icbc_wealth.search_products("   ") == []
    assert icbc_wealth.search_products("") == []
    assert called == []


def test_icbc_search_products_merges_dedupes_and_filters(monkeypatch: pytest.MonkeyPatch):
    calls: list[dict] = []

    def fake_request(method, text_url, **kwargs):
        calls.append({"method": method, "url": text_url, **kwargs})
        rows = [
            _icbc_product_row("23G2000E", sale_target="2", enro="GY"),
            _icbc_product_row("OTHER001", sale_target="2", enro="ZY1"),
            _icbc_product_row("23G2000E", sale_target="3", enro="GY"),
            _icbc_product_row("26G2347B", sale_target="3", enro="GY"),
        ]
        return json.dumps(_icbc_nav_page(rows)), {"http_status": 200}

    monkeypatch.setattr(icbc_wealth, "request_text", fake_request)
    icbc_wealth._SEARCH_CACHE.clear()
    out = icbc_wealth.search_products(" 26G2347B ", limit=10)
    # 单次合并 saleTarget=1..7 请求即可拿全，降低限流等待
    assert len(calls) == 1
    assert calls[0]["json_body"]["saleTarget"] == "1,2,3,4,5,6,7"
    assert all(c["min_interval"] == 3.0 and c["retries"] == 1 for c in calls)
    assert out[0]["prod_id"] == "26G2347B"
    # (23G2000E, "2") 与 (23G2000E, "3") 属不同份额 sale_target，均保留；完全同键才合并
    keys = [(it["prod_id"], it["sale_target"]) for it in out]
    assert len(keys) == len(set(keys)) == 4

    out_gy = icbc_wealth.search_products("23G2000E", limit=10, only_icbc_manager=True)
    assert out_gy and all(it["enro_frid"] == "GY" for it in out_gy)


def test_icbc_parse_nav_list_cash_income_and_pct():
    rows = [
        {"workDate": "2026-12-30", "value": "1.176600", "totValue": "1.416600%", "tableType": "0", "prodName": "添利宝"},
        {"workDate": "2026-12-28", "value": "0", "totValue": "", "tableType": "0", "prodName": "添利宝"},
        {"workDate": "2026-12-29", "value": "1.200000", "totValue": "bad", "tableType": "0", "prodName": "添利宝"},
        {"workDate": "2026-12-29", "value": "1.250000", "totValue": "1.5000%", "tableType": "0", "prodName": "添利宝"},
        {"workDate": "2026-02-30", "value": "1.1", "totValue": "1.4%", "tableType": "0"},
        {"workDate": "invalid", "value": "1.1", "totValue": "1.4%", "tableType": "0"},
        {"workDate": "2026-12-27", "value": "N/A", "totValue": "1.4%", "tableType": "0"},
    ]
    res = icbc_wealth.parse_nav_list_payload(_icbc_nav_page(rows))
    assert res["table_type"] == "0"
    assert res["unit_kind"] == "income"
    assert res["product_name"] == "添利宝"
    assert res["nav_rows"] == []
    inc = res["income_rows"]
    assert [r["date"] for r in inc] == ["2026-12-28", "2026-12-29", "2026-12-30"]
    assert inc[0]["wanshou"] == 0.0 and inc[0]["yield7d_pct"] is None
    assert inc[1]["wanshou"] == 1.25 and inc[1]["yield7d_pct"] == 1.5
    assert inc[2]["wanshou"] == 1.1766 and inc[2]["yield7d_pct"] == 1.4166


def test_icbc_parse_nav_list_nav_type():
    rows = [
        {"workDate": "2026-12-29", "value": "1.196500", "totValue": "1.196500", "tableType": "4", "prodName": "天天鑫添益"},
        {"workDate": "2026-12-25", "value": "1.190000", "totValue": "1.195000%", "tableType": "4"},
        {"workDate": "2026-12-26", "value": "1.191000", "totValue": "N/A", "tableType": "4"},
        {"workDate": "2026-12-24", "value": "0", "totValue": "0", "tableType": "4"},
    ]
    res = icbc_wealth.parse_nav_list_payload(_icbc_nav_page(rows))
    assert res["unit_kind"] == "nav"
    assert res["income_rows"] == []
    nav = res["nav_rows"]
    assert [r["date"] for r in nav] == ["2026-12-25", "2026-12-26", "2026-12-29"]
    assert nav[0]["acc_nav"] == 1.19  # totValue 含 % 时回退 unit_nav
    assert nav[1]["unit_nav"] == 1.191 and nav[1]["acc_nav"] == 1.191
    assert nav[2]["unit_nav"] == 1.1965 and nav[2]["change_pct"] is None


def test_icbc_parse_nav_list_fallback_name_and_errors():
    rows = [{"workDate": "2026-12-29", "value": "1.1", "totValue": "1.1", "tableType": "1", "prodName": "官方名"}]
    res = icbc_wealth.parse_nav_list_payload(_icbc_nav_page(rows), fallback_name="指定名称")
    assert res["product_name"] == "指定名称"

    with pytest.raises(ProviderError):
        icbc_wealth.parse_nav_list_payload(_icbc_nav_page(rows, code=401))
    with pytest.raises(ProviderError):
        icbc_wealth.parse_nav_list_payload({"code": 0, "data": None})


def test_icbc_fetch_nav_series_paginates_until_empty(monkeypatch: pytest.MonkeyPatch):
    pages_seen: list[dict] = []

    def fake_request(method, url, **kwargs):
        p = kwargs["json_body"]["pageIndex"]
        pages_seen.append(kwargs)
        if p == 1:
            rows = [
                {"workDate": "2026-12-30", "value": "1.0610", "totValue": "1.0610", "tableType": "4"},
                {"workDate": "2026-12-29", "value": "1.0600", "totValue": "1.0600", "tableType": "4"},
            ]
        elif p == 2:
            rows = [
                {"workDate": "2026-12-29", "value": "1.0600", "totValue": "1.0600", "tableType": "4"},
                {"workDate": "2026-12-26", "value": "1.0580", "totValue": "1.0580", "tableType": "4"},
            ]
        else:
            rows = []
        return json.dumps(_icbc_nav_page(rows)), {"http_status": 200, "page": p}

    monkeypatch.setattr(icbc_wealth, "request_text", fake_request)
    data = icbc_wealth.fetch_nav_series("23G2000E", pages=5)
    assert [k["json_body"]["pageIndex"] for k in pages_seen] == [1, 2, 3]
    assert [k["archive"] for k in pages_seen] == [True, False, False]
    assert all(k["min_interval"] == 3.0 and k["retries"] == 1 and k["archive_tag"] == "icbc_nav" for k in pages_seen)
    assert data["unit_kind"] == "nav"
    assert data["reg_code"] == ""
    assert data["manager_org"] == "工银理财有限责任公司"
    assert data["meta"] == {"http_status": 200, "page": 1}
    assert data["income_rows"] == []
    assert [r["date"] for r in data["nav_rows"]] == ["2026-12-26", "2026-12-29", "2026-12-30"]
    assert data["detail_url"] == "https://www.icbc.com.cn/webpage/finance/disclosure/detail/net-value/?prodId=23G2000E"


def test_icbc_fetch_nav_series_empty_raises(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(
        icbc_wealth, "request_text",
        lambda *a, **kw: (json.dumps(_icbc_nav_page([])), {}),
    )
    with pytest.raises(ProviderError, match="核对份额代码"):
        icbc_wealth.fetch_nav_series("BADCODE", pages=2)


# ---------------------------------------------------------------------------
# 招行签名、检索与代码识别测试
# ---------------------------------------------------------------------------

def _cmb_filter_row(
    prd_code: str = "107601A",
    is_sa: str = "1",
    saa_cod: str = "D07",
    risk: str = "R2(中低风险)",
) -> dict:
    return {
        "prdCode": prd_code,
        "prdBrief": f"{prd_code}简称",
        "prdName": f"{prd_code}完整产品名称",
        "typeCode": "010018",
        "style": "纯固收" if is_sa == "1" else "固收类",
        "term": "18个月",
        "risk": risk,
        "regCode": "Z7001620000021",
        "currency": "人民币",
        "isSA": is_sa,
        "saaCod": saa_cod,
        "funCod": prd_code,
        "comCod": "9Y1",
        "comNam": "招银理财有限责任公司",
    }


def _cmb_ok_body(data: list, total_page: int = 1) -> dict:
    return {"returnCode": "SUC0000", "body": {"totalRecord": len(data), "totalPage": total_page, "data": data}}


def test_cmb_signed_headers_deterministic_sm4():
    ts = "1700000000000"
    h = cmb_wealth.cmb_signed_headers(cmb_wealth.CF_APP_ID, cmb_wealth.CF_KEY_RAW, ts_ms=ts)
    expected_sig = sm4_ecb_encrypt_b64(f"LB50.22_CFWebUI|{ts}", cmb_wealth.CF_KEY_RAW)
    assert len(cmb_wealth.CF_KEY_RAW) == 16
    assert cmb_wealth.CF_KEY_RAW == "9qwBGju73JAXid48"
    assert len(cmb_wealth.FINPROD_KEY_RAW) == 16
    assert h["signature"] == expected_sig
    assert h["appId"] == "LB50.22_CFWebUI"
    assert h["timespan"] == ts
    assert h["X-B3-BusinessId"] == "LB502215022898"
    assert h["Origin"] == "https://cfweb.paas.cmbchina.com"
    assert h["Referer"] == "https://cfweb.paas.cmbchina.com/"

    hf = cmb_wealth._signed_headers("FinProd", cmb_wealth.FINPROD_KEY_RAW, ts_ms=ts, origin_host=cmb_wealth.FINPROD_HOST)
    assert hf["Origin"] == "https://finprod.paas.cmbchina.com"
    assert hf["Referer"] == "https://finprod.paas.cmbchina.com/"
    assert hf["signature"] == sm4_ecb_encrypt_b64(f"FinProd|{ts}", cmb_wealth.FINPROD_KEY_RAW)


def test_cmb_post_checks_return_code(monkeypatch: pytest.MonkeyPatch):
    captured = {}

    def fake_request(method, url, **kwargs):
        captured.update({"method": method, "url": url, **kwargs})
        return json.dumps({"code": "SUC0000", "data": {"list": []}}), {}

    monkeypatch.setattr(cmb_wealth, "request_text", fake_request)
    out = cmb_wealth.cmb_post("/prod/queryProdList", body={"pageNO": 1}, use_finprod=True)
    assert out["code"] == "SUC0000"
    assert captured["min_interval"] == 1.2 and captured["retries"] == 1
    assert captured["headers"]["appId"] == "FinProd"
    assert captured["url"] == "https://finprod.paas.cmbchina.com/api/prod/queryProdList"

    def fail_request(method, url, **kwargs):
        return json.dumps({"returnCode": "CFN0565", "errorMsg": "输入参数错误" + "x" * 300}), {}

    monkeypatch.setattr(cmb_wealth, "request_text", fail_request)
    with pytest.raises(ProviderError) as exc_info:
        cmb_wealth.cmb_post("/prod/queryProdList", body={})
    assert len(str(exc_info.value)) < 220
    assert "输入参数错误" in str(exc_info.value)


def test_cmb_parse_filter_items_fields_and_urls():
    rows = [
        _cmb_filter_row("7007", is_sa="1", saa_cod="Y07", risk="R1(低风险)"),
        {
            **_cmb_filter_row("LC001", is_sa="0", saa_cod="", risk="中风险"),
            "funCod": "",
            "prdBrief": "",
            "comCod": "9GY",
            "comNam": "工银理财有限责任公司",
        },
    ]
    items = cmb_wealth.parse_filter_items(_cmb_ok_body(rows))
    assert len(items) == 2

    sa = items[0]
    assert sa["risk_level"] == "R1" and sa["risk_raw"] == "R1(低风险)"
    assert sa["is_sa"] is True
    assert sa["saa_code"] == "Y07" and sa["fun_code"] == "7007"
    assert sa["reg_code"] == "Z7001620000021"
    assert sa["manager_org"] == "招银理财有限责任公司"
    assert sa["detail_url"] == (
        "https://cfweb.paas.cmbchina.com/personal/saproductdetail?type=prodvalue&saaCod=Y07&funCod=7007"
    )

    non_sa = items[1]
    assert non_sa["risk_level"] == "中风险"
    assert non_sa["is_sa"] is False
    assert non_sa["name"] == "LC001完整产品名称"
    assert non_sa["fun_code"] == "LC001"
    assert non_sa["manager_org"] == "工银理财有限责任公司"
    assert non_sa["manager_code"] == "9GY"
    assert non_sa["detail_url"] == (
        "https://cfweb.paas.cmbchina.com/personal/productdetail?code=LC001&type=prodvalue"
    )


def test_cmb_search_products_exact_first_and_empty(monkeypatch: pytest.MonkeyPatch):
    called = []
    monkeypatch.setattr(cmb_wealth, "cmb_post", lambda *a, **kw: called.append(kw))
    assert cmb_wealth.search_products("  ") == []
    assert called == []

    def fake_post(path, body=None, **kw):
        assert path == "/ProductInfo/getProductByFilterByPage"
        assert body["mainType"] == "02"
        assert 10 <= body["pageSize"] <= 50
        return _cmb_ok_body([
            {**_cmb_filter_row("107601B"), "prdBrief": "模糊结果"},
            {**_cmb_filter_row("107601A"), "prdBrief": "精确份额"},
        ])

    monkeypatch.setattr(cmb_wealth, "cmb_post", fake_post)
    out = cmb_wealth.search_products(" 107601A ", limit=1)
    assert len(out) == 1
    assert out[0]["share_code"] == "107601A" and out[0]["name"] == "精确份额"


@pytest.mark.parametrize("code", ["107601A", "107388A", "7007", "7008G", "108992A", "301025B", "110022"])
def test_cmb_looks_like_share_code_positive(code: str):
    # 注：110022 不在排除前缀内，允许为 True 仅作兜底候选提示（精确匹配在搜索排序层把关）
    assert cmb_wealth.looks_like_cmb_share_code(code) is True


@pytest.mark.parametrize("code", ["510300", "204001", "131810", "518880", "20G2901B", "DZZQ1901", "Z7001620000021", "123", ""])
def test_cmb_looks_like_share_code_negative(code: str):
    assert cmb_wealth.looks_like_cmb_share_code(code) is False


# ---------------------------------------------------------------------------
# 招行净值/收益解析测试
# ---------------------------------------------------------------------------

def _sa_row(date_str: str, znav: str = "1.0000000", rht_yld: str = "1.2200000", rht_amt: str = "0.3275000", **extra) -> dict:
    return {
        "znavDat": date_str,
        "znavVal": znav,
        "znavCtl": extra.pop("znavCtl", znav),
        "rhtYld": rht_yld,
        "rhtAmt": rht_amt,
        "zprf1mn": extra.pop("zprf1mn", "1.17%"),
        "zprf3mn": extra.pop("zprf3mn", None),
        "zprf1ye": extra.pop("zprf1ye", "-"),
        **extra,
    }


def test_cmb_parse_sa_7007_income():
    payload = _cmb_ok_body([
        _sa_row("20261230", rht_yld="1.2200000", rht_amt="0.3275000"),
        _sa_row("20261229", rht_yld="1.2000000", rht_amt="0.3200000"),
    ])
    res = cmb_wealth.parse_sa_value_payload(payload, style_hint="现金类")
    assert res["unit_kind"] == "income"
    assert res["income_disclosed"] is True
    assert res["nav_rows"] == []
    assert res["income_rows"][0] == {"date": "2026-12-29", "wanshou": 0.32, "yield7d_pct": 1.2}
    assert res["income_rows"][1] == {"date": "2026-12-30", "wanshou": 0.3275, "yield7d_pct": 1.22}


def test_cmb_parse_sa_7008g_placeholder_zero_never_fake_income():
    rows = [
        _sa_row("20261230", rht_yld="0.0000000", rht_amt="0.0000000"),
        _sa_row("20261229", rht_yld="0.0000000", rht_amt="0.0000000"),
        _sa_row("20261228", rht_yld="0.0000000", rht_amt="0.0000000"),
    ]
    res = cmb_wealth.parse_sa_value_payload(_cmb_ok_body(rows), style_hint="现金类")
    assert res["unit_kind"] == "nav"
    assert res["income_disclosed"] is False
    assert res["income_rows"] == []
    assert all(r["wanshou"] != 0 for r in res["income_rows"])
    assert len(res["nav_rows"]) == 3
    assert all(r["unit_nav"] == 1.0 and r["acc_nav"] == 1.0 for r in res["nav_rows"])
    assert res["income_placeholder_skipped"] == 3
    assert "--" in res["note"] and "未披露" in res["note"]


def test_cmb_parse_sa_partial_placeholder_only_positive_income():
    rows = [
        _sa_row("20261230", rht_amt="0.5000000"),
        _sa_row("20261229", rht_amt="0.0000000", rht_yld="0.0000000"),
        _sa_row("20261228", rht_amt="0.4500000"),
        _sa_row("20261227", rht_amt="0.0000000", rht_yld="0.0000000"),
    ]
    res = cmb_wealth.parse_sa_value_payload(_cmb_ok_body(rows), style_hint="现金类")
    assert res["unit_kind"] == "income"
    assert res["income_disclosed"] is True
    assert [r["date"] for r in res["income_rows"]] == ["2026-12-28", "2026-12-30"]
    assert all(r["wanshou"] > 0 for r in res["income_rows"])
    assert res["income_placeholder_skipped"] == 2


def test_cmb_parse_sa_nav_107601a_and_extra_metrics():
    rows = [
        _sa_row("20261223", znav="1.1949000", rht_yld="", rht_amt="", zprf1mn="0.85%", zprf3mn="1.20%", zprf1ye="-"),
        _sa_row("20261220", znav="1.1940000", rht_yld="", rht_amt="", zprf1mn="9.99%"),
        _sa_row("20261340", znav="9.9999"),  # 非法日期过滤
        _sa_row("20261219", znav="0", rht_yld="", rht_amt=""),  # 非正净值过滤
    ]
    res = cmb_wealth.parse_sa_value_payload(_cmb_ok_body(rows), style_hint="纯固收")
    assert res["unit_kind"] == "nav"
    assert res["income_disclosed"] is False
    assert res["income_rows"] == []
    assert len(res["nav_rows"]) == 2
    assert res["nav_rows"][-1]["date"] == "2026-12-23"
    assert res["nav_rows"][-1]["unit_nav"] == pytest.approx(1.1949)
    assert res["extra_metrics"] == {"zprf1mn": "0.85%", "zprf3mn": "1.20%"}


def test_cmb_parse_non_sa_value_payload():
    rows = [
        {"prdCode": "107601A ", "netValue": "1.070000", "znavSum": "1.075000", "valueDate": "20220110"},
        {"prdCode": "107601A ", "netValue": "1.062400", "znavSum": "1.0624000", "valueDate": "20211208"},
        {"prdCode": "107601A ", "netValue": "1.063000", "znavSum": "bad", "valueDate": "20211209"},
        {"prdCode": "107601A ", "netValue": "1.062400", "znavSum": "1.0624000", "valueDate": "20211208"},
        {"prdCode": "107601A ", "netValue": "", "valueDate": "20220111"},
    ]
    nav = cmb_wealth.parse_non_sa_value_payload(_cmb_ok_body(rows))
    assert [r["date"] for r in nav] == ["2021-12-08", "2021-12-09", "2022-01-10"]
    assert nav[1]["unit_nav"] == 1.063 and nav[1]["acc_nav"] == 1.063
    assert nav[2]["acc_nav"] == 1.075


# ---------------------------------------------------------------------------
# fetch_nav_series（monkeypatch cmb_post，不联网）
# ---------------------------------------------------------------------------

def test_cmb_fetch_nav_series_non_sa_fetches_last_pages(monkeypatch: pytest.MonkeyPatch):
    parse_item = cmb_wealth.parse_filter_items(_cmb_ok_body([{
        **_cmb_filter_row("109999A", is_sa="0", saa_cod=""),
        "comNam": "",
        "risk": "R2(中低风险)",
    }]))[0]
    assert parse_item["is_sa"] is False

    requested_pages: list[int] = []

    def fake_cmb_post(path, body=None, params=None, use_finprod=False):
        assert path == "/ProductValue/getProductValueByPage"
        pg = body["pageIndex"]
        requested_pages.append(pg)
        if pg == 1:
            return _cmb_ok_body([
                {"prdCode": "109999A", "netValue": "1.0000", "znavSum": "1.0000", "valueDate": "20210104"}
            ], total_page=5)
        if pg == 5:
            return _cmb_ok_body([
                {"prdCode": "109999A", "netValue": "1.2300", "znavSum": "1.2300", "valueDate": "20261230"}
            ], total_page=5)
        if pg == 4:
            return _cmb_ok_body([
                {"prdCode": "109999A", "netValue": "1.2200", "znavSum": "1.2200", "valueDate": "20261229"}
            ], total_page=5)
        raise AssertionError(f"不应请求第 {pg} 页")

    monkeypatch.setattr(cmb_wealth, "cmb_post", fake_cmb_post)
    data = cmb_wealth.fetch_nav_series("109999A", pages=2, item_hint=parse_item)

    # 先拉第 1 页读 totalPage=5，再拉第 5 页（以及倒数第 4 页）
    assert requested_pages[0] == 1
    assert 5 in requested_pages and 4 in requested_pages
    assert data["unit_kind"] == "nav"
    assert data["income_rows"] == []
    assert [r["date"] for r in data["nav_rows"]] == ["2021-01-04", "2026-12-29", "2026-12-30"]
    assert data["nav_rows"][-1]["unit_nav"] == 1.23
    assert data["manager_org"] == "招银理财有限责任公司"
    assert data["reg_code"] == "Z7001620000021"
    assert data["meta"]["is_sa"] is False
    assert data["meta"]["income_disclosed"] is False


def test_cmb_fetch_nav_series_sa_cash_and_placeholder_meta(monkeypatch: pytest.MonkeyPatch):
    cash_item = cmb_wealth.parse_filter_items(_cmb_ok_body([
        {**_cmb_filter_row("7007", is_sa="1", saa_cod="Y07"), "style": "现金类"}
    ]))[0]

    def fake_cmb_post(path, body=None, **kw):
        assert path == "/ProductValue/getSAValueByPage"
        assert body["saaCod"] == "Y07" and body["funCod"] == "7007"
        if body["pageIndex"] == 1:
            return _cmb_ok_body([
                _sa_row("20261230", rht_amt="0.3275000", rht_yld="1.2200000"),
                _sa_row("20261229", rht_amt="0.0000000", rht_yld="0.0000000"),
            ])
        return _cmb_ok_body([_sa_row("20261228", rht_amt="0.3100000", rht_yld="1.2000000")])

    monkeypatch.setattr(cmb_wealth, "cmb_post", fake_cmb_post)
    data = cmb_wealth.fetch_nav_series("7007", pages=2, item_hint=cash_item)
    assert data["unit_kind"] == "income"
    assert data["income_disclosed"] is True
    assert data["nav_rows"] == []
    assert [r["date"] for r in data["income_rows"]] == ["2026-12-28", "2026-12-30"]
    assert data["income_rows"][-1]["wanshou"] == 0.3275
    assert data["meta"]["income_placeholder_skipped"] == 1
    assert data["meta"]["saa_code"] == "Y07" and data["meta"]["fun_code"] == "7007"

    # 7008G 全占位 0：即使跨多页也绝不产生 wanshou=0 的 income_rows
    g_item = {**cash_item, "share_code": "7008G", "fun_code": "7008G"}

    def fake_zero_post(path, body=None, **kw):
        return _cmb_ok_body([
            _sa_row("20261230", rht_amt="0.0000000", rht_yld="0.0000000"),
            _sa_row("20261229", rht_amt="0.0000000", rht_yld="0.0000000"),
        ])

    monkeypatch.setattr(cmb_wealth, "cmb_post", fake_zero_post)
    g_data = cmb_wealth.fetch_nav_series("7008G", pages=2, item_hint=g_item)
    assert g_data["unit_kind"] == "nav"
    assert g_data["income_disclosed"] is False
    assert g_data["income_rows"] == []
    assert all(r["unit_nav"] == 1.0 for r in g_data["nav_rows"])
    assert g_data["meta"]["income_disclosed"] is False
    assert g_data["meta"]["income_placeholder_skipped"] == 2


def test_cmb_fetch_nav_series_not_found_and_sa_fallback(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(cmb_wealth, "search_products", lambda kw, limit=10: [])
    with pytest.raises(ProviderError, match="未在招行公开产品目录精确命中"):
        cmb_wealth.fetch_nav_series("999999Z")

    # SA 接口无数据时回退非 SA 接口
    sa_item = cmb_wealth.parse_filter_items(_cmb_ok_body([_cmb_filter_row("107601A")]))[0]
    paths: list[str] = []

    def fake_post(path, body=None, **kw):
        paths.append(path)
        if path == "/ProductValue/getSAValueByPage":
            return _cmb_ok_body([])
        return _cmb_ok_body([
            {"prdCode": "107601A", "netValue": "1.1949", "znavSum": "1.1949", "valueDate": "20261223"}
        ], total_page=1)

    monkeypatch.setattr(cmb_wealth, "cmb_post", fake_post)
    data = cmb_wealth.fetch_nav_series("107601A", pages=2, item_hint=sa_item)
    assert "/ProductValue/getSAValueByPage" in paths
    assert "/ProductValue/getProductValueByPage" in paths
    assert data["unit_kind"] == "nav"
    assert data["nav_rows"][-1]["unit_nav"] == pytest.approx(1.1949)


# ---------------------------------------------------------------------------
# finprod 开放状态解析
# ---------------------------------------------------------------------------

def test_cmb_parse_finprod_page_open_status():
    payload = {
        "code": "SUC0000",
        "data": {
            "pageNo": 1,
            "pageSize": 50,
            "totalSize": 1234,
            "list": [
                {"code": "100062A", "name": "长名称A", "shortName": "短名称A", "orgName": "招银理财", "risk": "R2", "prdsts": 1, "dnvval": 1.0169, "saacod": "D07"},
                {"code": "100062B", "name": "产品B", "shortName": "", "orgName": "工银理财", "risk": "R3", "prdsts": 2, "dnvval": 1.05, "saacod": None},
                {"code": "100062C", "name": "产品C", "shortName": "C", "orgName": "招银理财", "risk": "R2", "prdsts": 0, "dnvval": None, "saacod": None},
            ],
        },
    }
    res = cmb_wealth.parse_finprod_page(payload)
    assert res["total_size"] == 1234
    assert len(res["items"]) == 3
    assert res["items"][0]["open_status_text"] == "开放中"
    assert res["items"][0]["name"] == "短名称A"
    assert res["items"][0]["latest_nav"] == 1.0169
    assert res["items"][0]["saa_code"] == "D07"
    assert res["items"][1]["open_status_text"] == "未开放"
    assert res["items"][1]["name"] == "产品B"
    assert res["items"][2]["open_status_text"] == "不适用"


def test_cmb_fetch_finprod_open_status_page_fixed_size(monkeypatch: pytest.MonkeyPatch):
    seen = {}

    def fake_post(path, body=None, params=None, use_finprod=False):
        seen.update({"path": path, "body": body, "use_finprod": use_finprod})
        return {"code": "SUC0000", "data": {"totalSize": 0, "list": []}}

    monkeypatch.setattr(cmb_wealth, "cmb_post", fake_post)
    out = cmb_wealth.fetch_finprod_open_status_page(page_no=3)
    assert seen["path"] == "/prod/queryProdList"
    assert seen["use_finprod"] is True
    assert seen["body"]["pageSize"] == 50
    assert seen["body"]["pageNO"] == 3
    assert seen["body"]["keyWords"] == ""
    assert out == {"total_size": 0, "items": []}


@pytest.mark.skipif(
    os.environ.get("NAVPULSE_LIVE_BANK_TEST") != "1",
    reason="真实联网冒烟默认跳过；仅 NAVPULSE_LIVE_BANK_TEST=1 时手动开启",
)
def test_live_bank_smoke_gated():
    icbc_res = icbc_wealth.live_smoke()
    cmb_res = cmb_wealth.live_smoke()
    for code in ("23G2000E", "20G2901B"):
        assert icbc_res[code]["count"] > 0 and icbc_res[code]["latest_date"]
    for code in ("107601A", "7007"):
        assert cmb_res[code]["count"] > 0 and cmb_res[code]["latest_date"]
