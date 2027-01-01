from __future__ import annotations

import json
import re
import time

from bs4 import BeautifulSoup

from ..config import CACHE_DIR
from .http import ProviderError, request_text
from .tencent_quote import normalize_secid, fetch_quotes

HOLDINGS_URL = "https://fundf10.eastmoney.com/FundArchivesDatas.aspx"


def parse_holdings_response(raw_js: str) -> dict:
    """解析 FundArchivesDatas 返回的 apidata JS（含 HTML 字符串）。"""
    m = re.search(r'content:"(.*?)",\s*arryear', raw_js, re.S)
    content_html = m.group(1) if m else raw_js
    content_html = content_html.replace('\\"', '"').replace("\\/", "/").replace("\\n", "")
    quarter_label = ""
    qm = re.search(r"(\d{4}年\d季度[^<]*)", content_html)
    if qm:
        quarter_label = qm.group(1).strip()
    cutoff = ""
    cm = re.search(r"截止至：[^0-9]*(\d{4}-\d{2}-\d{2})", content_html)
    if cm:
        cutoff = cm.group(1)
    soup = BeautifulSoup(content_html, "html.parser")
    holdings = []
    for tr in soup.find_all("tr"):
        cells = [td.get_text(strip=True) for td in tr.find_all("td")]
        if len(cells) < 7 or not cells[0].isdigit():
            continue
        code = cells[1].strip()
        weight_str = cells[6].replace("%", "").strip()
        try:
            weight_pct = float(weight_str)
        except ValueError:
            continue
        secid = None
        try:
            secid = normalize_secid(code)
        except ValueError:
            secid = None
        holdings.append({"code": code, "name": cells[2], "weight_pct": weight_pct, "secid": secid})
        if len(holdings) >= 10:
            break
    if not holdings:
        raise ProviderError("未从基金持仓页解析到股票持仓（可能为新发无季报或非股票型基金）")
    return {
        "quarter_label": quarter_label or (f"{cutoff} 季报持仓" if cutoff else "季报持仓"),
        "as_of": cutoff,
        "holdings": holdings,
    }


def fetch_fund_top10(fund_code: str, force: bool = False) -> dict:
    cache = CACHE_DIR / f"holdings_{fund_code}.json"
    if not force and cache.exists() and (time.time() - cache.stat().st_mtime < 24 * 3600):
        return json.loads(cache.read_text(encoding="utf-8"))
    body, meta = request_text(
        "GET",
        HOLDINGS_URL,
        params={"type": "jjcc", "code": fund_code, "topline": 10, "year": "", "month": ""},
        headers={"Referer": f"https://fundf10.eastmoney.com/ccmx_{fund_code}.html"},
        min_interval=0.8,
    )
    parsed = parse_holdings_response(body)
    parsed["meta"] = meta
    cache.write_text(json.dumps(parsed, ensure_ascii=False), encoding="utf-8")
    return parsed


def compute_top10_estimate(fund_code: str, unit_nav: float | None) -> dict:
    """用前十大重仓股实时行情自算盘中涨跌贡献，显式给出覆盖率闸门。

    - conservative_change_pct：已定价股票的权重加权涨跌贡献之和（未覆盖部分保守按 0 计）；
    - scaled_change_pct：按已定价覆盖率等比外推（假设未覆盖部分与已定价部分同幅波动），仅供敏感性参照；
    - est_nav：基于最新官方单位净值 unit_nav 的估算值（若提供）。
    """
    info = fetch_fund_top10(fund_code)
    secids = [h["secid"] for h in info["holdings"] if h["secid"]]
    quotes, _ = fetch_quotes(secids) if secids else ([], {})
    qmap = {q["secid"]: q for q in quotes}
    total_weight = sum(h["weight_pct"] for h in info["holdings"])
    priced_weight = 0.0
    weighted_contrib = 0.0
    detail_rows = []
    for h in info["holdings"]:
        q = qmap.get(h["secid"] or "")
        chg = q["change_pct"] if q and q.get("change_pct") is not None else None
        contrib = (h["weight_pct"] / 100.0) * chg if chg is not None else None
        if contrib is not None:
            priced_weight += h["weight_pct"]
            weighted_contrib += contrib
        detail_rows.append({**h, "price": q["price"] if q else None, "change_pct": chg, "contrib_pp": round(contrib, 4) if contrib is not None else None})
    coverage = (priced_weight / total_weight * 100.0) if total_weight > 0 else 0.0
    scaled = (weighted_contrib / (priced_weight / 100.0)) if priced_weight > 0 else None
    return {
        "source": "own_top10_est",
        "fund_code": fund_code,
        "quarter_label": info["quarter_label"],
        "as_of": info["as_of"],
        "top10_total_weight_pct": round(total_weight, 2),
        "priced_coverage_pct": round(coverage, 2),
        "conservative_change_pct": round(weighted_contrib, 4),
        "scaled_change_pct": round(scaled, 4) if scaled is not None else None,
        "est_nav": round(unit_nav * (1 + weighted_contrib / 100.0), 6) if unit_nav else None,
        "quote_time": max((q.get("quote_time") or "" for q in quotes), default=None),
        "holdings": detail_rows,
    }
