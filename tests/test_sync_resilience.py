"""验证上游附属字段异常不会拖累权威净值入库，以及场内代码路由零歧义。"""
from app.services import smart_add as sa, sync as sy


def test_exchange_etf_and_repo_routing_pure():
    assert sa.is_exchange_etf_code("510300") is True
    assert sa.is_exchange_etf_code("159915") is True
    assert sa.is_exchange_etf_code("110022") is False
    assert sa.is_exchange_etf_code("000198") is False
    assert sa.is_repo_code("204001") is True
    assert sa.is_repo_code("131810") is True
    assert sa.is_repo_code("204001") != sa.is_exchange_etf_code("204001")


def test_tencent_kline_parse_indices():
    from app.providers.tencent_quote import parse_kline_payload
    payload = {"data": {"sh510300": {"qfqday": [["2026-12-30", "3.981", "4.032", "4.039", "3.977", "100"], ["2026-12-31", "4.023", "4.067", "4.074", "4.022", "200"]]}}}
    rows = parse_kline_payload(payload, "sh510300")
    assert rows[-1] == {"date": "2026-12-31", "close": 4.067}


def test_partial_gztime_never_breaks_official_nav(monkeypatch):
    from app.providers import eastmoney_fund as em

    # 模拟官方净值正常返回，但批量估值接口给出残缺的 GZTIME 且带合法 GSZ
    monkeypatch.setattr(em, "fetch_fund_latest_batch", lambda codes: ([{
        "fund_code": "110022", "name": "易方达消费行业股票A", "nav": 3.157, "nav_date": "2026-12-31",
        "est_nav": 3.162, "est_change_pct": 0.15, "est_time": "2026-12-",  # 残缺异常字符串
    }], {}))
    monkeypatch.setattr(em, "fetch_fund_lsjz", lambda code, page_size=20, page=1: {
        "sy_type": "单位净值", "is_income": False,
        "nav_rows": [{"date": "2026-12-31", "unit_nav": 3.157, "acc_nav": 3.157, "change_pct": 0.19}],
        "income_rows": [], "meta": {}, "total": 1,
    })
    # 关闭重仓穿透网络请求，专注估值异常容错测试
    from app.providers import fund_holdings as fh
    monkeypatch.setattr(fh, "compute_top10_estimate", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("mock no holdings")))

    from app.db import SessionLocal
    s = SessionLocal()
    try:
        r = sy.sync_funds_batch(s, ["110022"], pages=1, watch=True)
        assert r["succeeded"] == 1 and r["failed"] == 0, r
        first = r["results"][0]
        assert first["unit_kind"] == "nav" and first["as_of"] == "2026-12-31"
        s.close()
    finally:
        s.close()
