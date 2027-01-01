"""基金市场目录/排行与招行全平台目录的纯解析/合并单测（不联网）。"""
from app.providers import fund_market as fm
from app.services import cmb_catalog as cmc


def test_parse_fund_catalog_js_basic():
    src = '\ufeffvar r = [["000001","HXCZHH","华夏成长混合","混合型-灵活","HUAXIA"],["000001","DUP","重复行","x","y"],["110022","YFDXF","易方达消费行业股票","股票型","YI"]];'
    out = fm.parse_fund_catalog_js(src)
    assert out == [["000001", "华夏成长混合", "混合型-灵活"], ["110022", "易方达消费行业股票", "股票型"]]


def test_parse_rank_text_nav_board():
    row = "016028,兴华安悦纯债C,XHAYCZC,2026-12-31,1.2161,1.304,-0.02,0.02,0.29,19.02,19.66,21.8,19.27,27.25,21.8,32.2,2022-10-19,1,32.201528,,0.00%,,,,"
    text = 'var rankData = {datas:["%s"],allRecords: 5002,pageIndex:1}' % row
    r = fm.parse_rank_text(text, "zq")
    assert r["total"] == 5002 and r["board_label"] == "债券型"
    it = r["items"][0]
    assert it["code"] == "016028" and it["unit_nav"] == 1.2161 and it["r_day"] == -0.02
    assert it["r_1w"] == 0.02 and it["r_1m"] == 0.29 and it["r_3m"] == 19.02 and it["r_1y"] == 21.8
    assert it["r_since"] == 32.2 and it["since_date"] == "2022-10-19"


def test_parse_rank_text_money_board():
    row = "004121,兴银现金添利A,XYXJTLA,2026-12-31,0.3163,1.253,0.02,0.11,0.32,0.67,1.38,2.99,5.09,1.38,24.51,2016-12-30,1,1.253,1.3075,1.2621,1.2615,,0.00%,,货币型-普通货币,9.44"
    r = fm.parse_rank_text('var rankData = {datas:["%s"],allRecords: 900}', row if False else "hb", "hb") if False else fm.parse_rank_text('var rankData = {datas:["%s"],allRecords: 900}' % row, "hb")
    it = r["items"][0]
    assert it["wanshou"] == 0.3163 and it["yield7d_pct"] == 1.253 and it["since_date"] == "2016-12-30"


def test_cmb_normalize_and_merge():
    raw = {"code": "100062A", "shortName": "招银理财颐养丰润2A", "name": "招银理财颐养丰润六个月封闭2号增强型固定收益类理财计划",
           "orgName": "招银理财", "risk": "R2", "prdsts": 2, "dnvval": 1.0169, "buynfq": 100, "manageRate": 0.15, "saacod": "D07"}
    it = cmc.normalize_item(raw)
    assert it["c"] == "100062A" and it["m"] == "招银理财" and it["st"] == 2 and it["nav"] == 1.0169
    cache = cmc.merge_items({"items": [it]}, [dict(it, nav=1.02)])
    assert len(cache["items"]) == 1 and cache["items"][0]["nav"] == 1.02
    pool = cmc.build_public_pool(cache, max_items=10)
    assert pool["items"][0]["c"] == "100062A" and pool["meta"]["cached_count"] == 1
    assert pool["meta"]["managers"][0]["m"] == "招银理财"


def test_cmb_normalize_missing_code_returns_none():
    assert cmc.normalize_item({}) is None
