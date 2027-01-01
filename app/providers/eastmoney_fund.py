from __future__ import annotations

import json
import re
from pathlib import Path

from ..config import CACHE_DIR
from .http import ProviderError, request_text, to_float

LSJZ_URL = "https://api.fund.eastmoney.com/f10/lsjz"
FUND_VAL_LAST_URL = "https://fundcomapi.tiantianfunds.com/mm/newCore/FundValuationLast"
SEARCH_URL = "https://fundsuggest.eastmoney.com/FundSearch/api/FundSearchAPI.ashx"
FUND_CODE_JS_URL = "https://fund.eastmoney.com/js/fundcode_search.js"

FUND_FIELDS = "FCODE,SHORTNAME,GSZZL,GZTIME,GSZ,NAV,PDATE"


def parse_lsjz_payload(payload: dict) -> dict:
    """纯函数解析 lsjz：按 SYType 区分万份收益与单位净值，严禁混列。"""
    data = payload.get("Data") if isinstance(payload, dict) else None
    if not isinstance(data, dict):
        raise ProviderError(f"lsjz 返回缺少 Data（ErrCode={payload.get('ErrCode')}）")
    rows = data.get("LSJZList") or []
    sy_type = str(data.get("SYType") or "")
    is_income = sy_type == "每万份收益"
    nav_rows: list[dict] = []
    income_rows: list[dict] = []
    for r in rows:
        d = (r.get("FSRQ") or "")[:10]
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", d):
            continue
        if is_income:
            w = to_float(r.get("DWJZ"), allow_none=True)
            y7 = to_float(r.get("LJJZ"), allow_none=True)
            if w is not None:
                income_rows.append({"date": d, "wanshou": w, "yield7d_pct": y7})
        else:
            u = to_float(r.get("DWJZ"), allow_none=True)
            if u is None or u <= 0:
                continue
            nav_rows.append({
                "date": d,
                "unit_nav": u,
                "acc_nav": to_float(r.get("LJJZ"), allow_none=True) or u,
                "change_pct": to_float(r.get("JZZZL"), allow_none=True),
            })
    nav_rows.sort(key=lambda x: x["date"])
    income_rows.sort(key=lambda x: x["date"])
    return {
        "sy_type": sy_type,
        "is_income": is_income,
        "nav_rows": nav_rows,
        "income_rows": income_rows,
    }


def fetch_fund_lsjz(fund_code: str, page_size: int = 20, page: int = 1) -> dict:
    fund_code = fund_code.strip().zfill(6)
    body, meta = request_text(
        "GET",
        LSJZ_URL,
        params={"fundCode": fund_code, "pageIndex": page, "pageSize": min(max(page_size, 1), 50)},
        headers={"Referer": "https://fundf10.eastmoney.com/"},
        expect_json=True,
    )
    payload = json.loads(body)
    if payload.get("ErrCode") != 0:
        raise ProviderError(f"lsjz ErrCode={payload.get('ErrCode')}（检查 Referer 或代码 {fund_code}）")
    parsed = parse_lsjz_payload(payload)
    parsed["meta"] = meta
    parsed["total"] = payload.get("TotalCount", 0)
    return parsed


def parse_fund_val_last(payload: dict) -> list[dict]:
    items = payload.get("data") or []
    out = []
    for it in items:
        code = str(it.get("FCODE") or "").strip().zfill(6)
        if len(code) != 6 or not code.isdigit():
            continue
        out.append({
            "fund_code": code,
            "name": str(it.get("SHORTNAME") or code),
            "nav": to_float(it.get("NAV"), allow_none=True),
            "nav_date": (str(it.get("PDATE"))[:10] if it.get("PDATE") else None),
            "est_nav": to_float(it.get("GSZ"), allow_none=True),
            "est_change_pct": to_float(it.get("GSZZL"), allow_none=True),
            "est_time": (str(it.get("GZTIME")) if it.get("GZTIME") else None),
        })
    return out


def fetch_fund_latest_batch(codes: list[str]) -> tuple[list[dict], dict]:
    cleaned = sorted({c.strip().zfill(6) for c in codes if c and c.strip().isdigit()})
    result: list[dict] = []
    last_meta: dict = {}
    for i in range(0, len(cleaned), 50):
        chunk = cleaned[i:i + 50]
        body, last_meta = request_text(
            "GET",
            FUND_VAL_LAST_URL,
            params={"FCODES": ",".join(chunk), "FIELDS": FUND_FIELDS},
            expect_json=True,
        )
        payload = json.loads(body)
        if not payload.get("success"):
            raise ProviderError(f"FundValuationLast 返回 success=false（{payload.get('firstError')}）")
        result.extend(parse_fund_val_last(payload))
    return result, last_meta


def _load_fund_code_js(force: bool = False) -> list:
    cache = CACHE_DIR / "fundcode_search.json"
    if not force and cache.exists():
        import time
        if time.time() - cache.stat().st_mtime < 86400:
            return json.loads(cache.read_text(encoding="utf-8"))
    body, _ = request_text("GET", FUND_CODE_JS_URL, headers={"Referer": "https://fund.eastmoney.com/"}, archive=False)
    m = re.search(r"var\s+r\s*=\s*(\[.*\])\s*;?", body, re.S)
    if not m:
        raise ProviderError("fundcode_search.js 格式变化，未找到 var r 数组")
    arr = json.loads(m.group(1))
    cache.write_text(json.dumps(arr, ensure_ascii=False), encoding="utf-8")
    return arr


def search_funds(keyword: str, limit: int = 20) -> list[dict]:
    kw = keyword.strip()
    if not kw:
        return []
    # 优先全量本地文件过滤（一次缓存 24h，避免联想接口频控），失败再走联想接口
    try:
        arr = _load_fund_code_js()
        out = []
        kw_up = kw.upper()
        for row in arr:
            # 常见结构 [code, pinyin, name, type, ...]
            code, py, name, ftype = str(row[0]), str(row[1] if len(row) > 1 else ""), str(row[2]), str(row[3] if len(row) > 3 else "")
            if kw in code or kw.lower() in name.lower() or kw_up in py.upper():
                out.append({"fund_code": code, "name": name, "fund_type": ftype, "is_money_hint": ("货币" in ftype or "货币" in name)})
                if len(out) >= limit:
                    break
        return out
    except Exception:
        body, _ = request_text("GET", SEARCH_URL, params={"m": 1, "key": kw}, headers={"Referer": "https://fund.eastmoney.com/"}, expect_json=True)
        payload = json.loads(body)
        out = []
        for d in payload.get("Datas") or []:
            code = str(d.get("CODE") or "").zfill(6)
            name = str(d.get("NAME") or "")
            ftype = str(d.get("FundBaseType") or d.get("FundType") or "")
            out.append({"fund_code": code, "name": name, "fund_type": ftype, "is_money_hint": "货币" in ftype})
            if len(out) >= limit:
                break
        return out
