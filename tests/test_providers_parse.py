from app.providers.eastmoney_fund import parse_lsjz_payload, parse_fund_val_last
from app.providers.bocwm_wealth import parse_nav_api_payload, parse_catalog_html
from app.providers.tencent_quote import parse_tencent_payload, normalize_secid
from app.providers.fund_holdings import parse_holdings_response


def test_lsjz_money_fund_sytype_separates_wanshou():
    payload = {
        "Data": {
            "SYType": "每万份收益",
            "LSJZList": [
                {"FSRQ": "2026-12-31", "DWJZ": "0.2056", "LJJZ": "0.7520", "JZZZL": "0.00"},
                {"FSRQ": "2026-12-30", "DWJZ": "0.2070", "LJJZ": "0.7510", "JZZZL": "0.00"},
            ],
        },
        "ErrCode": 0,
    }
    r = parse_lsjz_payload(payload)
    assert r["is_income"] is True
    assert r["nav_rows"] == []
    assert r["income_rows"][0]["date"] == "2026-12-30"
    assert r["income_rows"][-1] == {"date": "2026-12-31", "wanshou": 0.2056, "yield7d_pct": 0.7520}


def test_lsjz_normal_nav_not_mixed():
    payload = {
        "Data": {
            "SYType": "单位净值",
            "LSJZList": [{"FSRQ": "2026-12-31", "DWJZ": "3.1570", "LJJZ": "3.1570", "JZZZL": "0.19"}],
        }
    }
    r = parse_lsjz_payload(payload)
    assert r["is_income"] is False
    assert r["income_rows"] == []
    assert r["nav_rows"][0]["unit_nav"] == 3.157
    assert r["nav_rows"][0]["change_pct"] == 0.19


def test_fund_val_last_null_safe():
    rows = parse_fund_val_last({"data": [{"FCODE": "110022", "SHORTNAME": "易方达消费行业股票A", "NAV": 3.157, "PDATE": "2026-12-31", "GSZ": None, "GSZZL": None}]})
    assert rows[0]["nav"] == 3.157
    assert rows[0]["est_nav"] is None


def test_bocwm_cash_and_nav_parse():
    cash = {
        "productType": "03",
        "data": [
            {"productCode": "LXTT54A", "productType": "03", "shareNetWorth": None, "eachTenThousandProfit": "0.2782", "sevenDayAnnualization": "1.0162", "releaseDate": "2026-12-29", "registrationCode": "Z7001026001176"},
            {"productCode": "LXTT54A", "eachTenThousandProfit": "", "releaseDate": ""},
        ],
    }
    r = parse_nav_api_payload(cash)
    assert r["unit_kind"] == "income"
    assert r["income_rows"] == [{"date": "2026-12-29", "wanshou": 0.2782, "yield7d_pct": 1.0162}]
    assert r["registration_codes"] == ["Z7001026001176"]

    nav = {
        "productType": "04",
        "data": [{"productCode": "WFGPJAY7DCYQA", "productType": "04", "shareNetWorth": "1.015364", "cumulativeNetWorth": "1.015364", "eachTenThousandProfit": None, "releaseDate": "2026-12-29", "registrationCode": "Z7001025001158"}],
    }
    r2 = parse_nav_api_payload(nav)
    assert r2["unit_kind"] == "nav"
    assert r2["nav_rows"][0]["unit_nav"] == 1.015364
    assert r2["income_rows"] == []


def test_bocwm_catalog_html_parse():
    html = '''<ul>
      <li><a href="/html/1//netWorth/10383.html" title="中银理财-乐享天天54号-LXTT54A"><span>中银理财-乐享天天54号-LXTT54A</span></a></li>
      <li><a href="/html/1//netWorth/10567.html" title="中银理财全球配置-QQ2696K"><span>x</span></a></li>
    </ul>'''
    items = parse_catalog_html(html)
    assert len(items) == 2
    assert items[0]["share_code"] == "LXTT54A"
    assert items[0]["external_id"] == "10383"


def test_tencent_parser_indices():
    parts = [""] * 88
    parts[0], parts[1], parts[2] = "1", "贵州茅台", "600519"
    parts[3], parts[4], parts[5] = "1568.00", "1550.00", "1555.00"
    parts[30], parts[31], parts[32] = "20261231161459", "18.00", "1.16"
    raw = f'v_sh600519="{"~".join(parts)}";'
    rows = parse_tencent_payload(raw)
    assert len(rows) == 1
    assert rows[0]["name"] == "贵州茅台"
    assert rows[0]["price"] == 1568.0 and rows[0]["prev_close"] == 1550.0 and rows[0]["change_pct"] == 1.16
    assert rows[0]["secid"] == "sh600519"
    assert rows[0]["quote_time"].startswith("2026-12-31 16:14:59")


def test_normalize_secid():
    assert normalize_secid("510300") == "sh510300"
    assert normalize_secid("159915") == "sz159915"
    assert normalize_secid("204001") == "sh204001"
    assert normalize_secid("00700") == "hk00700"


def test_fund_holdings_parse():
    raw = 'var apidata={ content:"<div><h4>易方达 2026年3季度股票投资明细 截止至：<font>2026-09-30</font></h4><table><tr><th>序号</th></tr><tr><td>1</td><td>600519</td><td>贵州茅台</td><td></td><td></td><td></td><td>9.96%</td></tr><tr><td>2</td><td>000333</td><td>美的集团</td><td></td><td></td><td></td><td>9.48%</td></tr></table></div>", arryear:[2026]};'
    r = parse_holdings_response(raw)
    assert r["as_of"] == "2026-09-30"
    assert len(r["holdings"]) == 2
    assert r["holdings"][0]["secid"] == "sh600519"
    assert r["holdings"][0]["weight_pct"] == 9.96
