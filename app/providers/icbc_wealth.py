"""工行门户（ICBC 理财产品信息披露平台）公开净值/万份收益适配器。

仅访问无登录公开接口（papi.icbc.com.cn），低频只读：
- http.py 已针对 icbc.com.cn 启用 SSL_OP_LEGACY_SERVER_CONNECT 旧版 TLS 兼容；
- 每次请求显式带 min_interval=3.0、retries=1 双层保险；
- 平台除工银理财（enroFrid=GY）外也披露部分代销理财子公司产品，需如实映射管理人。
"""
from __future__ import annotations

import json
import re
from datetime import date
from typing import Any

from .http import ProviderError, request_text, to_float

PAPI_BASE = "https://papi.icbc.com.cn"
WEB_BASE = "https://www.icbc.com.cn"

ICBC_HEADERS = {
    "Origin": "https://www.icbc.com.cn",
    "Referer": "https://www.icbc.com.cn/webpage/finance/disclosure/",
}

PRODUCT_LIST_PATH = "/finance/deposit/general/productList"
NAV_LIST_PATH = "/finance/deposit/consignment/getNetValueList"
GENERAL_NAV_PATH = "/finance/deposit/general/getNetValue"

# enroFrid 管理人代码 -> (全称, 简称)（来自官方 getLegalPersonList / getRegisterOrgInfoList）
MANAGER_MAP: dict[str, tuple[str, str]] = {
    "GY": ("工银理财有限责任公司", "工银理财"),
    "ZY1": ("招银理财有限责任公司", "招银理财"),
    "Y3": ("中银理财有限责任公司", "中银理财"),
    "Y05": ("兴银理财有限责任公司", "兴银理财"),
    "YZX": ("信银理财有限责任公司", "信银理财"),
    "PAWM": ("平安理财有限责任公司", "平安理财"),
    "Y88": ("交银理财有限责任公司", "交银理财"),
    "PWM": ("中邮理财有限责任公司", "中邮理财"),
    "EW": ("光大理财有限责任公司", "光大理财"),
    "GW": ("高盛工银理财有限责任公司", "高盛工银理财"),
    "Y04": ("苏银理财有限责任公司", "苏银理财"),
    "MS": ("民生理财有限责任公司", "民生理财"),
    "PY8": ("浦银理财有限责任公司", "浦银理财"),
}

# 工行份额代码典型形态：20G2901B / 26GS1253 / DZZQ1901，或 120034GH（6位数字+2尾字母）
_RE_ICBC_BODY = re.compile(r"\d{2}[A-Z]{1,2}\d{3,4}[A-Z]?")
_RE_ICBC_ALPHA = re.compile(r"[A-Z]{2,5}\d{4}[A-Z]?")
_RE_ICBC_TWIN_SUFFIX = re.compile(r"\d{4,6}[A-Z]{2}")


def _strip_code_variants(code: str) -> list[str]:
    """对 App 展示可能拼接尾号（如 WFDY1D1A01）生成保守的候选份额代码。"""
    c = re.sub(r"\s+", "", (code or "").upper())
    out: list[str] = []
    if len(c) >= 8 and c.isalnum():
        if re.search(r"[A-Z]0\d$", c):
            out.append(c[:-2])
        alpha_tail = re.sub(r"\d+$", "", c)
        if alpha_tail != c and len(alpha_tail) >= 5 and any(ch.isdigit() for ch in alpha_tail):
            out.append(alpha_tail)
    return list(dict.fromkeys(out))


def _safe_float(value: Any) -> float | None:
    try:
        return to_float(value, allow_none=True)
    except ValueError:
        return None


def _parse_pct(value: Any) -> float | None:
    """解析带可选百分号后缀的字符串（如 '1.416600%' -> 1.4166）。"""
    if value is None:
        return None
    s = str(value).strip()
    if not s:
        return None
    return _safe_float(s.rstrip("%").strip())


def _valid_iso_date(raw: Any) -> str | None:
    s = str(raw or "").strip()
    if len(s) >= 8 and s[:8].isdigit():
        s = f"{s[:4]}-{s[4:6]}-{s[6:8]}"
    else:
        s = s[:10]
    if len(s) != 10 or s[4] != "-" or s[7] != "-":
        return None
    try:
        date.fromisoformat(s)
    except ValueError:
        return None
    return s


def _manager_names(enro_frid: str, default_manager: str = "") -> tuple[str, str]:
    if enro_frid in MANAGER_MAP:
        return MANAGER_MAP[enro_frid]
    if enro_frid:
        fallback = f"机构代码{enro_frid}"
        return fallback, fallback
    if default_manager:
        short = default_manager.replace("有限责任公司", "") if default_manager.endswith("有限责任公司") else default_manager
        return default_manager, short
    return MANAGER_MAP["GY"]


def looks_like_icbc_share_code(s: str) -> bool:
    """判断字符串是否像工行份额/代销代码（排除纯 6 位基金码、Z 登记码等）。"""
    text = re.sub(r"\s+", "", (s or "").upper())
    if not text or re.fullmatch(r"Z\d{10,}", text):
        return False
    if _RE_ICBC_BODY.fullmatch(text) or _RE_ICBC_ALPHA.fullmatch(text) or _RE_ICBC_TWIN_SUFFIX.fullmatch(text):
        return True
    return False


def parse_product_list_payload(payload: dict, keyword: str = "", default_manager: str = "") -> dict:
    """纯函数：解析 productList 响应并规范化字段，精确代码匹配项排最前。"""
    if not isinstance(payload, dict) or payload.get("code") != 0 or not isinstance(payload.get("data"), dict):
        raise ProviderError(f"工行产品搜索接口返回异常：{str(payload)[:160]}")
    data = payload["data"]
    raw_list = data.get("list") or []
    items: list[dict] = []
    for row in raw_list:
        if not isinstance(row, dict):
            continue
        prod_id = str(row.get("prodId") or "").strip()
        if not prod_id:
            continue
        sale_target = str(row.get("saleTarget") or "").strip()
        enro = str(row.get("enroFrid") or "").strip()
        manager_org, manager_short = _manager_names(enro, default_manager)
        items.append({
            "prod_id": prod_id,
            "sale_target": sale_target,
            "prod_name": str(row.get("prodName") or "").strip(),
            "title": str(row.get("sysTitle") or "").strip(),
            "enro_frid": enro,
            "manager_org": manager_org,
            "manager_short": manager_short,
            "pub_date": str(row.get("pubDate") or "").strip(),
            "model_type": str(row.get("modelType") or "").strip(),
            "detail_url": f"{WEB_BASE}/webpage/finance/disclosure/detail/?prodId={prod_id}&saleTarget={sale_target}",
        })

    kw = (keyword or "").strip().upper()
    if kw:
        # Python sort 稳定排序：仅把精确代码命中提到最前，其余保持原返回顺序
        items.sort(key=lambda it: 0 if it["prod_id"].upper() == kw else 1)

    def _as_int(v: Any, fallback: int) -> int:
        try:
            return int(v)
        except (TypeError, ValueError):
            return fallback

    return {
        "total": _as_int(data.get("total"), len(items)),
        "page_index": _as_int(data.get("pageIndex"), 1),
        "pages": _as_int(data.get("pages"), 0),
        "items": items,
    }


def _post_papi(path: str, body: dict, archive: bool = False, archive_tag: str = "icbc_resp") -> tuple[dict, dict]:
    """统一发起 papi JSON POST，网络与解析异常统一包装为 ProviderError。"""
    try:
        text, meta = request_text(
            "POST",
            f"{PAPI_BASE}{path}",
            json_body=body,
            headers=ICBC_HEADERS,
            expect_json=True,
            min_interval=3.0,
            retries=1,
            archive=archive,
            archive_tag=archive_tag,
        )
        payload = json.loads(text)
    except ProviderError:
        raise
    except Exception as exc:
        raise ProviderError(f"工行接口 {path} 请求或 JSON 解析失败：{exc}") from exc
    if not isinstance(payload, dict):
        raise ProviderError(f"工行接口 {path} 返回非 JSON 对象")
    return payload, meta


_SEARCH_CACHE: dict[str, tuple[float, list[dict]]] = {}


def _query_list_once(kw: str, sale_target: str, page_size: int) -> list[dict]:
    payload, _ = _post_papi(
        PRODUCT_LIST_PATH,
        {
            "saleTarget": sale_target,
            "prodIdOrName": kw,
            "zoneNo": "0000",
            "pageIndex": 1,
            "pageSize": page_size,
            "enroFrid": "",
        },
    )
    return parse_product_list_payload(payload, keyword=kw)["items"]


def search_products(keyword: str, limit: int = 20, only_icbc_manager: bool = False, use_cache: bool = True) -> list[dict]:
    """检索工行平台全部公开产品（含代销理财子）。

    - 单次 saleTarget='1,2,3,4,5,6,7' 合并查询提速；失败/空结果回退双组查询；
    - 对 App 拼接尾号（如 WFDY1D1A01）自动尝试候选份额代码（如 WFDY1D1A）；
    - 内存缓存 30 分钟，避免批量同步重复请求目录。
    """
    import time as _time
    kw = re.sub(r"\s+", "", (keyword or "").strip())
    if not kw or limit <= 0:
        return []
    ck = f"{kw.upper()}|{limit}|{only_icbc_manager}"
    if use_cache and ck in _SEARCH_CACHE:
        ts, cached = _SEARCH_CACHE[ck]
        if _time.time() - ts < 1800:
            return [dict(x) for x in cached]

    page_size = min(max(int(limit), 20), 50)
    merged = {}
    has_cn = any(0x4E00 <= ord(ch) <= 0x9FFF for ch in kw)
    strip_cands = [] if has_cn else _strip_code_variants(kw)
    # 像 WFDY1D1A01 这类 App 拼接尾号代码，优先查候选份额（一次请求即可命中，避免两次限速超时）
    if strip_cands and len(strip_cands[0]) < len(kw):
        try:
            cand = strip_cands[0]
            for it in _query_list_once(cand, "1,2,3,4,5,6,7", page_size):
                if cand.upper() in it["prod_id"].upper():
                    row = dict(it)
                    row["matched_from"] = kw
                    merged[(row["prod_id"], row["sale_target"])] = row
        except Exception:
            pass

    if not merged:
        try:
            items = _query_list_once(kw, "1,2,3,4,5,6,7", page_size)
            for it in items:
                merged.setdefault((it["prod_id"], it["sale_target"]), it)
        except Exception:
            merged = {}

    if not merged and not strip_cands:
        for sale_target in ("2", "1,3,4,5,6,7"):
            try:
                for it in _query_list_once(kw, sale_target, page_size):
                    merged.setdefault((it["prod_id"], it["sale_target"]), it)
            except Exception:
                continue

    results = list(merged.values())
    if only_icbc_manager:
        results = [it for it in results if it["enro_frid"] == "GY"]

    kw_upper = kw.upper()
    results.sort(
        key=lambda it: (
            0 if it["prod_id"].upper() == kw_upper else 1,
            0 if it["enro_frid"] == "GY" else 1,
        )
    )
    final = results[:limit]
    if use_cache:
        _SEARCH_CACHE[ck] = (_time.time(), final)
    return [dict(x) for x in final]


def parse_nav_list_payload(payload: dict, fallback_name: str = "") -> dict:
    """纯函数：解析 getNetValueList 单页响应。

    tableType == "0" 为现金管理类（value=每万份收益，totValue=7日年化%）；
    其余 tableType 为净值型（value=单位净值，totValue=累计净值）。
    """
    if not isinstance(payload, dict) or payload.get("code") != 0 or not isinstance(payload.get("data"), dict):
        raise ProviderError(f"工行净值接口返回异常：{str(payload)[:160]}")

    raw_rows = payload["data"].get("list") or payload["data"].get("rows") or []
    if not isinstance(raw_rows, list):
        raw_rows = []
    first = raw_rows[0] if raw_rows and isinstance(raw_rows[0], dict) else {}
    table_type = str(first.get("tableType") or "")
    product_name = fallback_name or str(first.get("prodName") or "")

    nav_map: dict[str, dict] = {}
    inc_map: dict[str, dict] = {}
    for row in raw_rows:
        if not isinstance(row, dict):
            continue
        d = _valid_iso_date(row.get("workDate"))
        if not d:
            continue
        val = _safe_float(row.get("value"))
        if table_type == "0":
            # 现金类 value 即便为 0 也如实保留，由上层挂 0 规则统计
            if val is None:
                continue
            inc_map[d] = {
                "date": d,
                "wanshou": val,
                "yield7d_pct": _parse_pct(row.get("totValue")),
            }
        else:
            if val is None or val <= 0:
                continue
            # totValue 意外含 % 或解析失败时回退 unit_nav
            acc = _safe_float(row.get("totValue"))
            nav_map[d] = {
                "date": d,
                "unit_nav": val,
                "acc_nav": acc if acc is not None else val,
                "change_pct": None,
            }

    nav_rows = [nav_map[k] for k in sorted(nav_map)]
    income_rows = [inc_map[k] for k in sorted(inc_map)]
    return {
        "table_type": table_type,
        "unit_kind": "income" if table_type == "0" else "nav",
        "product_name": product_name,
        "nav_rows": nav_rows,
        "income_rows": income_rows,
    }


def fetch_nav_series(
    product_code: str,
    pages: int = 2,
    manager_org: str = "",
    name_hint: str = "",
) -> dict:
    """拉取工行份额最新净值或万份收益序列（pageIndex=1 为最新页，pageSize=20 降序翻页）。"""
    code = (product_code or "").strip()
    if not code:
        raise ProviderError("缺少工行份额代码 product_code")

    page_count = max(1, min(int(pages), 10))
    nav_map: dict[str, dict] = {}
    inc_map: dict[str, dict] = {}
    table_type = ""
    product_name = name_hint or ""
    first_meta: dict = {}

    active_nav_path = NAV_LIST_PATH
    for p in range(1, page_count + 1):
        payload, meta = _post_papi(
            active_nav_path,
            {"prodId": code, "pageIndex": p, "pageSize": 20},
            archive=(p == 1),
            archive_tag="icbc_nav",
        )
        if p == 1:
            first_meta = meta
        data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
        raw_list = data.get("list") or data.get("rows") or []
        if p == 1 and (not isinstance(raw_list, list) or not raw_list) and payload.get("code") == 0 and active_nav_path == NAV_LIST_PATH:
            # 工行自营/直营零售产品（enroFrid 为空）净值挂在 general/getNetValue
            try:
                fb_payload, fb_meta = _post_papi(
                    GENERAL_NAV_PATH,
                    {"prodId": code, "pageIndex": 1, "pageSize": 20},
                    archive=True,
                    archive_tag="icbc_nav_general",
                )
                fb_data = fb_payload.get("data") if isinstance(fb_payload.get("data"), dict) else {}
                fb_list = fb_data.get("list") or fb_data.get("rows") or []
                if isinstance(fb_list, list) and fb_list:
                    active_nav_path = GENERAL_NAV_PATH
                    payload, first_meta, data, raw_list = fb_payload, fb_meta, fb_data, fb_list
            except Exception:
                pass
        if not isinstance(raw_list, list) or not raw_list:
            # 某页返回空列表即停止向历史深处翻页
            if p == 1 and payload.get("code") != 0:
                parse_nav_list_payload(payload)
            break

        parsed = parse_nav_list_payload(payload, fallback_name=name_hint)
        if not table_type:
            table_type = parsed["table_type"]
        if not product_name and parsed["product_name"]:
            product_name = parsed["product_name"]
        for r in parsed["nav_rows"]:
            nav_map[r["date"]] = r
        for r in parsed["income_rows"]:
            inc_map[r["date"]] = r

    unit_kind = "income" if table_type == "0" else "nav"
    nav_rows = [nav_map[k] for k in sorted(nav_map)] if unit_kind == "nav" else []
    income_rows = [inc_map[k] for k in sorted(inc_map)] if unit_kind == "income" else []
    if not nav_rows and not income_rows:
        raise ProviderError(f"份额代码 {code} 未获取到净值/收益记录，请核对份额代码或是否为非公开净值产品")

    resolved_manager = (manager_org or "").strip() or MANAGER_MAP["GY"][0]
    return {
        "requested_code": product_code,
        "product_code": code,
        "name": product_name or code,
        "manager_org": resolved_manager,
        "reg_code": "",  # 该列表接口不返回 Z 码，绝不编造
        "unit_kind": unit_kind,
        "table_type": table_type,
        "currency": "CNY",
        "nav_rows": nav_rows,
        "income_rows": income_rows,
        "detail_url": f"{WEB_BASE}/webpage/finance/disclosure/detail/net-value/?prodId={code}",
        "meta": first_meta,
    }


def live_smoke() -> dict:
    """供主负责人手动联网验收（不在默认 pytest 流程中自动执行）。"""
    out: dict[str, Any] = {}
    for code in ("23G2000E", "20G2901B"):
        data = fetch_nav_series(code, pages=1)
        rows = data["income_rows"] if data["unit_kind"] == "income" else data["nav_rows"]
        out[code] = {
            "name": data["name"],
            "unit_kind": data["unit_kind"],
            "count": len(rows),
            "latest_date": rows[-1]["date"] if rows else None,
            "latest_row": rows[-1] if rows else None,
        }
    return out
