from __future__ import annotations

import json
import re
from datetime import datetime

from .http import ProviderError, request_text, to_float

CCB_BASE = "https://sinfo.ccb.com"
TRAN_URL = f"{CCB_BASE}/tran/WCCMainPlatV5"
LIST_PAGE_URL = f"{CCB_BASE}/cn/finance/products/net_value/list.html"
DETAIL_PAGE_URL = f"{CCB_BASE}/cn/finance/products/net_value/detail.html"

AJAX_HEADERS = {
    "Accept": "application/json, text/javascript, */*; q=0.01",
    "X-Requested-With": "XMLHttpRequest",
    "Referer": LIST_PAGE_URL,
}

MIN_INTERVAL = 2.2
LIST_REC_IN_PAGE = 20


def _safe_float(value) -> float | None:
    try:
        return to_float(value, allow_none=True)
    except (ValueError, TypeError):
        return None


def _safe_int(value, default: int = 0) -> int:
    try:
        return int(str(value).strip())
    except (ValueError, TypeError):
        return default


def _to_iso_date(value) -> str:
    s = str(value or "").strip()
    if not s:
        return ""
    for fmt, size in (("%Y%m%d", 8), ("%Y-%m-%d", 10)):
        if len(s) == size:
            try:
                return datetime.strptime(s, fmt).strftime("%Y-%m-%d")
            except ValueError:
                continue
    return ""


def _detail_url(code: str) -> str:
    return f"{DETAIL_PAGE_URL}?IvsmPd_ECD={code}"


def _detail_headers(code: str) -> dict:
    headers = dict(AJAX_HEADERS)
    headers["Referer"] = _detail_url(code)
    return headers


def _parse_json_response(resp) -> dict:
    body = resp[0] if isinstance(resp, (tuple, list)) else resp
    if isinstance(body, dict):
        return body
    if isinstance(body, (str, bytes, bytearray)):
        try:
            data = json.loads(body)
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            raise ProviderError(f"建行接口返回非合法 JSON：{str(body)[:120]}") from exc
        if isinstance(data, dict):
            return data
        raise ProviderError("建行接口 JSON 顶层不是对象")
    raise ProviderError(f"建行接口返回类型异常：{type(body).__name__}")


def normalize_ccb_item(raw: dict) -> dict:
    raw = raw or {}
    code = str(raw.get("IvsmPd_ECD") or "").strip()
    sub_type = str(raw.get("SubTp_ID") or "").strip()
    unit_nav = _safe_float(raw.get("Unit_Ast_NetVal"))
    lot_acc = _safe_float(raw.get("Lot_AcNetVal"))
    is_income = sub_type == "07"
    return {
        "product_code": code,
        "name": str(raw.get("Fnd_Nm") or "").strip(),
        "manager_short": str(raw.get("Inst_Nm") or "").strip(),
        "market_id": str(raw.get("Txn_Mkt_ID") or "").strip(),
        "agency_id": str(raw.get("FndCo_Agnc_Sale_InsID") or "").strip(),
        "nav_date": _to_iso_date(raw.get("Valt_Dt")),
        "unit_nav": unit_nav,
        "acc_nav": lot_acc if lot_acc is not None else unit_nav,
        "yield7d_pct": _safe_float(raw.get("CrFd_7_Day_AnulRtRet")) if is_income else None,
        "wanshou": _safe_float(raw.get("Each_TenThsnd_Pft_Amt")) if is_income else None,
        "unit_kind": "income" if is_income else "nav",
        "sub_type": sub_type,
        "is_closed": sub_type == "04",
        "detail_url": _detail_url(code),
    }


def parse_list_payload(payload: dict) -> dict:
    if not isinstance(payload, dict) or str(payload.get("SUCCESS")).lower() != "true":
        raise ProviderError(f"建行产品列表接口返回失败：{str(payload)[:200]}")
    items = []
    for row in payload.get("PROD_MARKET_LIST") or []:
        if not isinstance(row, dict):
            continue
        if not str(row.get("IvsmPd_ECD") or "").strip():
            continue
        items.append(normalize_ccb_item(row))
    return {
        "total": _safe_int(payload.get("TOTAL_REC")),
        "total_page": _safe_int(payload.get("TOTAL_PAGE")),
        "items": items,
    }


def fetch_list_page(page_no: int = 1, product_code: str = "") -> dict:
    params = {
        "CCB_IBSVersion": "V5",
        "SERVLET_NAME": "WCCMainPlatV5",
        "TXCODE": "NLC165",
        "Rs_MtdCd": "1",
        "REC_IN_PAGE": LIST_REC_IN_PAGE,
        "PAGE_JUMP": max(1, int(page_no or 1)),
    }
    code = (product_code or "").strip()
    if code:
        params["IvsmPd_ECD"] = code
    resp = request_text(
        "GET",
        TRAN_URL,
        params=params,
        headers=AJAX_HEADERS,
        expect_json=True,
        min_interval=MIN_INTERVAL,
        retries=1,
    )
    return parse_list_payload(_parse_json_response(resp))


def find_by_code(product_code: str) -> dict:
    code = (product_code or "").strip()
    if not code:
        raise ProviderError("缺少建行产品代码 IvsmPd_ECD")
    result = fetch_list_page(1, product_code=code)
    for item in result["items"]:
        if item["product_code"].upper() == code.upper():
            return item
    raise ProviderError(f"未找到产品 {code}，请核对建行产品代码 IvsmPd_ECD（16~20 位字母数字编码）")


def parse_history_txt(payload_or_text, ctrl: str) -> dict[str, float]:
    if isinstance(payload_or_text, (str, bytes, bytearray)):
        try:
            payload = json.loads(payload_or_text)
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            raise ProviderError(f"建行历史净值 .txt 非合法 JSON：{str(payload_or_text)[:120]}") from exc
    elif isinstance(payload_or_text, dict):
        payload = payload_or_text
    else:
        raise ProviderError(f"建行历史净值数据类型异常：{type(payload_or_text).__name__}")

    out: dict[str, float] = {}
    for row in payload.get("Index_Group") or []:
        if not isinstance(row, dict):
            continue
        d = _to_iso_date(row.get("Qtn_Dt"))
        if not d:
            continue
        val = _safe_float(row.get("Exp_YldRto"))
        if val is None:
            continue
        out[d] = val * 100 if ctrl == "01" else val
    return dict(sorted(out.items()))


def fetch_history_series(code: str, market_id: str, agency_id: str, sub_type: str = "") -> dict:
    code = (code or "").strip()
    if not code or not market_id or not agency_id:
        raise ProviderError(f"拉取建行历史净值缺少必要参数（code={code}, market_id={market_id}, agency_id={agency_id}）")

    def _fetch_ctrl(ctrl: str) -> dict[str, float]:
        params = {
            "CCB_IBSVersion": "V5",
            "SERVLET_NAME": "WCCMainPlatV5",
            "TXCODE": "NLCZST",
            "IvsmPd_ECD": code,
            "Txn_Mkt_ID": market_id,
            "FndCo_Agnc_Sale_InsID": agency_id,
            "PD_Grp_ECD": "40",
            "Ctrl_Ind_Cgy": ctrl,
        }
        headers = _detail_headers(code)
        resp = request_text(
            "GET",
            TRAN_URL,
            params=params,
            headers=headers,
            expect_json=True,
            min_interval=MIN_INTERVAL,
            retries=1,
        )
        ready = _parse_json_response(resp)
        if str(ready.get("result") or "").strip().lower() != "y":
            raise ProviderError(f"建行历史净值文件未就绪（{code}, ctrl={ctrl}）：{str(ready)[:120]}")
        txt_url = f"{CCB_BASE}/newsinfo/finance/{code}{market_id}{agency_id}40{ctrl}.txt"
        txt_resp = request_text(
            "GET",
            txt_url,
            headers=headers,
            expect_json=True,
            min_interval=MIN_INTERVAL,
            retries=1,
        )
        return parse_history_txt(_parse_json_response(txt_resp), ctrl)

    def _try_ctrl(ctrl: str) -> dict[str, float]:
        try:
            return _fetch_ctrl(ctrl)
        except ProviderError:
            return {}

    if sub_type == "07":
        w01 = _try_ctrl("01")
        w15 = _try_ctrl("15")
        dates = sorted(set(w01) | set(w15))
        income_rows = [
            {"date": d, "wanshou": w15[d], "yield7d_pct": w01.get(d)}
            for d in dates
            if w15.get(d) is not None
        ]
        if not income_rows:
            raise ProviderError(f"建行现金管理类产品 {code} 未获取到有效万份收益序列（01/15 均为空）")
        return {"unit_kind": "income", "income_rows": income_rows, "nav_rows": []}

    w09 = _try_ctrl("09")
    nav_rows = [
        {"date": d, "unit_nav": v, "acc_nav": v, "change_pct": None}
        for d, v in sorted(w09.items())
        if v is not None and v > 0
    ]
    if not nav_rows:
        raise ProviderError(f"建行净值型产品 {code} 未获取到有效单位净值序列（09 为空）")
    return {"unit_kind": "nav", "nav_rows": nav_rows, "income_rows": []}


def _coerce_hint_item(hint: dict, requested_code: str) -> dict:
    raw = dict(hint or {})

    def _pick(*keys):
        for k in keys:
            if k in raw and raw[k] is not None and raw[k] != "":
                return raw[k]
        return None

    mapped = {
        "IvsmPd_ECD": _pick("product_code", "IvsmPd_ECD") or requested_code,
        "Fnd_Nm": _pick("name", "Fnd_Nm"),
        "Inst_Nm": _pick("manager_short", "Inst_Nm"),
        "Txn_Mkt_ID": _pick("market_id", "Txn_Mkt_ID"),
        "FndCo_Agnc_Sale_InsID": _pick("agency_id", "FndCo_Agnc_Sale_InsID"),
        "SubTp_ID": _pick("sub_type", "SubTp_ID"),
        "Valt_Dt": _pick("nav_date", "Valt_Dt"),
        "Unit_Ast_NetVal": _pick("unit_nav", "Unit_Ast_NetVal"),
        "Lot_AcNetVal": _pick("acc_nav", "Lot_AcNetVal"),
        "CrFd_7_Day_AnulRtRet": _pick("yield7d_pct", "CrFd_7_Day_AnulRtRet"),
        "Each_TenThsnd_Pft_Amt": _pick("wanshou", "Each_TenThsnd_Pft_Amt"),
    }
    return normalize_ccb_item(mapped)


def fetch_nav_series(product_code: str, item_hint: dict | None = None) -> dict:
    requested_code = (product_code or "").strip()
    item = None
    if item_hint:
        h_code = str(item_hint.get("product_code") or item_hint.get("IvsmPd_ECD") or "").strip()
        h_mkt = item_hint.get("market_id") or item_hint.get("Txn_Mkt_ID")
        h_ag = item_hint.get("agency_id") or item_hint.get("FndCo_Agnc_Sale_InsID")
        if h_code and h_mkt and h_ag:
            item = _coerce_hint_item(item_hint, requested_code)
    if item is None:
        if not requested_code:
            raise ProviderError("缺少建行产品代码 product_code")
        item = find_by_code(requested_code)

    code = item["product_code"] or requested_code
    unit_kind = item["unit_kind"]
    nav_rows: list[dict] = []
    income_rows: list[dict] = []
    meta_extra: dict = {}
    series_error: Exception | None = None

    try:
        hist = fetch_history_series(code, item["market_id"], item["agency_id"], item["sub_type"])
        unit_kind = hist["unit_kind"]
        nav_rows = hist.get("nav_rows") or []
        income_rows = hist.get("income_rows") or []
    except ProviderError as exc:
        series_error = exc

    has_rows = bool(income_rows) if unit_kind == "income" else bool(nav_rows)
    if not has_rows:
        d = item.get("nav_date") or ""
        if unit_kind == "income" and d and item.get("wanshou") is not None:
            income_rows = [{"date": d, "wanshou": item["wanshou"], "yield7d_pct": item.get("yield7d_pct")}]
            meta_extra["series_from_list_fallback"] = True
        elif unit_kind == "nav" and d and item.get("unit_nav") is not None and item["unit_nav"] > 0:
            u = item["unit_nav"]
            nav_rows = [{"date": d, "unit_nav": u, "acc_nav": item.get("acc_nav") or u, "change_pct": None}]
            meta_extra["series_from_list_fallback"] = True
        elif series_error is not None:
            raise ProviderError(f"{series_error}；且列表当前净值不可用，无法兜底") from series_error
        else:
            raise ProviderError(f"建行产品 {code} 历史与列表均无有效净值数据")

    nav_rows = sorted(nav_rows, key=lambda r: r["date"])
    income_rows = sorted(income_rows, key=lambda r: r["date"])

    name = item.get("name") or ""
    m_term = re.search(r"\d+\s*天", name) or re.search(r"\d+\s*个月", name)
    term_text = m_term.group(0).replace(" ", "") if m_term else ""
    currency = "USD" if "美元" in name else "CNY"

    meta = {
        "sub_type": item["sub_type"],
        "market_id": item["market_id"],
        "agency_id": item["agency_id"],
        "inst_nm": item["manager_short"],
        "is_closed": item["is_closed"],
    }
    meta.update(meta_extra)

    return {
        "requested_code": requested_code or code,
        "product_code": code,
        "name": name,
        "reg_code": "",
        "manager_org": item["manager_short"],
        "manager_short": item["manager_short"],
        "channel_org": "建设银行",
        "unit_kind": unit_kind,
        "currency": currency,
        "nav_rows": nav_rows if unit_kind == "nav" else [],
        "income_rows": income_rows if unit_kind == "income" else [],
        "term_text": term_text,
        "sub_type": item["sub_type"],
        "market_id": item["market_id"],
        "agency_id": item["agency_id"],
        "detail_url": item["detail_url"],
        "meta": meta,
    }


def looks_like_ccb_code(s: str, strict_length: bool = True) -> bool:
    if not isinstance(s, str):
        return False
    v = s.strip()
    if not re.fullmatch(r"[A-Z0-9]+", v):
        return False
    if not (any(c.isdigit() for c in v) and any("A" <= c <= "Z" for c in v)):
        return False
    if strict_length:
        return len(v) == 17
    return 15 <= len(v) <= 20


def fetch_full_catalog_sample(max_pages: int = 3) -> list[dict]:
    out: list[dict] = []
    pages = max(1, int(max_pages or 1))
    for p in range(1, pages + 1):
        res = fetch_list_page(p)
        items = res.get("items") or []
        out.extend(items)
        total_page = res.get("total_page") or 0
        if not items or (total_page and p >= total_page):
            break
    return out
