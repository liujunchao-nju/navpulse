"""招行公开理财平台（cfweb / finprod）净值与产品目录适配器。

仅访问无登录公开查询接口，使用公开前端 umi.js 内置的 SM4 签名头：
- 不处理任何登录态、账户信息或验证码；
- 每次请求 min_interval=1.2 秒、retries=1，低频只读；
- 现金管理类严格区分真实万份收益（rhtAmt>0）与未披露占位 0（rhtAmt==0），绝不制造假挂 0。
"""
from __future__ import annotations

import base64
import json
import re
import time
from datetime import date
from typing import Any

from .http import ProviderError, request_text, to_float
from .sm4 import sm4_ecb_encrypt_b64

CF_HOST = "cfweb.paas.cmbchina.com"
FINPROD_HOST = "finprod.paas.cmbchina.com"
CF_BASE = f"https://{CF_HOST}/api"
FINPROD_BASE = f"https://{FINPROD_HOST}/api"

CF_APP_ID = "LB50.22_CFWebUI"
# 密钥派生自公开前端 umi.js：AUTH_SN Base64 解码得 16 字符 "5qwBGju73JAXid4D"，
# 首字符替换为 CFWEB_C2[0]='9'、末字符替换为 CFWEB_C2[1]='8'，得到 16 字节密钥。
CF_AUTH_SN = "NXF3QkdqdTczSkFYaWQ0RA=="
CFWEB_C2 = "98"
_CF_DECODED_SN = base64.b64decode(CF_AUTH_SN).decode("utf-8")
CF_KEY_RAW = f"{CFWEB_C2[0]}{_CF_DECODED_SN[1:-1]}{CFWEB_C2[1]}"
assert len(CF_KEY_RAW) == 16, "招行 cfweb SM4 密钥必须为 16 字节"

FINPROD_APP_ID = "FinProd"
FINPROD_AUTH_SN = "WEJJTEVXTjJoMURKQUNpRg=="
FINPROD_KEY_RAW = base64.b64decode(FINPROD_AUTH_SN).decode("utf-8")
assert len(FINPROD_KEY_RAW) == 16, "finprod SM4 密钥必须为 16 字节"

CMB_BUSINESS_ID = "LB502215022898"

_RE_CMB_CODE = re.compile(r"\d{4,6}[A-Z]?")
# 6 位纯数字场内 ETF/基金/逆回购常见前缀（避免与交易所代码混淆）
_EXCHANGE_6D_PREFIXES = ("50", "51", "52", "56", "58", "15", "204", "131")

NO_INCOME_DISCLOSED_NOTE = "招行公开页未披露该产品万份收益（页面显示 --），已按单位净值 1.0 提供估值锚"


def _safe_float(value: Any) -> float | None:
    try:
        return to_float(value, allow_none=True)
    except ValueError:
        return None


def _fmt_yyyymmdd(raw: Any) -> str | None:
    s = str(raw or "").strip()
    if len(s) != 8 or not s.isdigit():
        return None
    iso = f"{s[:4]}-{s[4:6]}-{s[6:8]}"
    try:
        date.fromisoformat(iso)
    except ValueError:
        return None
    return iso


def cmb_signed_headers(
    app_id: str,
    key_raw: str,
    ts_ms: str | None = None,
    origin_host: str = CF_HOST,
    business_id: str = CMB_BUSINESS_ID,
) -> dict:
    """生成公开前端同款的 SM4 ECB 签名请求头（纯函数，固定 ts_ms 时输出确定）。"""
    ts = str(ts_ms) if ts_ms is not None else str(int(time.time() * 1000))
    host = origin_host.replace("https://", "").replace("http://", "").rstrip("/")
    return {
        "appId": app_id,
        "timespan": ts,
        "signature": sm4_ecb_encrypt_b64(f"{app_id}|{ts}", key_raw),
        "X-B3-BusinessId": business_id,
        "Origin": f"https://{host}",
        "Referer": f"https://{host}/",
    }


# 兼容部分调用方可能使用的内部命名
_signed_headers = cmb_signed_headers


def cmb_post(
    path: str,
    body: dict | None = None,
    params: dict | None = None,
    use_finprod: bool = False,
) -> dict:
    """发起签名 POST 请求并校验 SUC0000 业务状态码，失败抛 ProviderError。"""
    base = FINPROD_BASE if use_finprod else CF_BASE
    host = FINPROD_HOST if use_finprod else CF_HOST
    app_id = FINPROD_APP_ID if use_finprod else CF_APP_ID
    key_raw = FINPROD_KEY_RAW if use_finprod else CF_KEY_RAW
    url = f"{base}{path if path.startswith('/') else '/' + path}"

    headers = cmb_signed_headers(app_id, key_raw, origin_host=host)
    try:
        text, _meta = request_text(
            "POST",
            url,
            json_body=body,
            params=params,
            headers=headers,
            expect_json=True,
            min_interval=1.2,
            retries=1,
        )
        payload = json.loads(text)
    except ProviderError:
        raise
    except Exception as exc:
        raise ProviderError(f"招行接口 {path} 请求或解析失败：{exc}") from exc

    if not isinstance(payload, dict):
        raise ProviderError(f"招行接口 {path} 返回非 JSON 对象")
    ok = payload.get("returnCode") == "SUC0000" or payload.get("code") == "SUC0000"
    if not ok:
        msg = (
            payload.get("errorMsg")
            or payload.get("message")
            or payload.get("msg")
            or payload.get("returnCode")
            or payload.get("code")
            or "未知错误"
        )
        raise ProviderError(f"招行接口 {path} 返回失败：{str(msg)[:160]}")
    return payload


def _extract_rows(payload: dict, key_hint: str = "data") -> list:
    body = payload.get("body")
    if isinstance(body, list):
        return body
    if isinstance(body, dict):
        rows = body.get(key_hint)
        return rows if isinstance(rows, list) else []
    return []


def looks_like_cmb_share_code(s: str) -> bool:
    """判断字符串是否像招行/招银份额代码（如 107601A、7007、7008G）。

    说明：6 位纯数字排除常见场内 ETF/逆回购前缀（50/51/52/56/58/15/204/131）。
    像 110022 这类不在排除前缀内的 6 位纯数字场外基金码允许返回 True，
    仅作为兜底候选提示（后端 exact-match 精排），调用方不能仅凭本函数断定其为招行份额。
    """
    text = (s or "").strip().upper()
    if not _RE_CMB_CODE.fullmatch(text):
        return False
    if len(text) == 6 and text.isdigit() and text.startswith(_EXCHANGE_6D_PREFIXES):
        return False
    return True


def parse_filter_items(payload: dict) -> list[dict]:
    """纯函数：解析 getProductByFilterByPage 产品列表项，如实保留管理人全称（平台含 20+ 家理财子）。"""
    items: list[dict] = []
    for row in _extract_rows(payload):
        if not isinstance(row, dict):
            continue
        share_code = str(row.get("prdCode") or "").strip()
        if not share_code:
            continue
        full_name = str(row.get("prdName") or "").strip()
        brief = str(row.get("prdBrief") or "").strip()
        risk_raw = str(row.get("risk") or "").strip()
        m = re.search(r"R\d", risk_raw)
        risk_level = m.group(0) if m else risk_raw
        is_sa = str(row.get("isSA") or "") == "1"
        saa_code = str(row.get("saaCod") or "").strip()
        fun_code = str(row.get("funCod") or "").strip() or share_code
        if is_sa:
            detail_url = (
                f"https://{CF_HOST}/personal/saproductdetail"
                f"?type=prodvalue&saaCod={saa_code}&funCod={fun_code}"
            )
        else:
            detail_url = f"https://{CF_HOST}/personal/productdetail?code={share_code}&type=prodvalue"

        items.append({
            "share_code": share_code,
            "name": brief or full_name,
            "full_name": full_name,
            "reg_code": str(row.get("regCode") or "").strip(),
            "manager_org": str(row.get("comNam") or "").strip(),
            "manager_code": str(row.get("comCod") or "").strip(),
            "risk_level": risk_level,
            "risk_raw": risk_raw,
            "style": str(row.get("style") or "").strip(),
            "term_text": str(row.get("term") or "").strip(),
            "is_sa": is_sa,
            "saa_code": saa_code,
            "fun_code": fun_code,
            "type_code": str(row.get("typeCode") or "").strip(),
            "detail_url": detail_url,
        })
    return items


def search_products(keyword: str, limit: int = 20, com_code: str = "") -> list[dict]:
    """检索公开产品库；若关键字像份额代码但首页未命中精确代码，自动向后翻最多 5 页兜底。"""
    kw = (keyword or "").strip()
    if not kw or limit <= 0:
        return []

    page_size = min(max(limit * 2, 10), 50)
    base_body = {
        "keyWord": kw,
        "prdCode": "",
        "comCod": com_code or "",
        "typeCode": "",
        "mainType": "02",
        "pageSize": page_size,
    }
    kw_upper = kw.upper()

    first_payload = cmb_post("/ProductInfo/getProductByFilterByPage", body={**base_body, "pageIndex": 1})
    body_info = first_payload.get("body") if isinstance(first_payload.get("body"), dict) else {}
    collected = parse_filter_items(first_payload)

    def _has_exact(rows: list[dict]) -> bool:
        return any(it["share_code"].upper() == kw_upper for it in rows)

    if not _has_exact(collected) and looks_like_cmb_share_code(kw):
        # 模糊搜索按上新时间排序，老牌份额（如 7007）可能排在几十上百条之后；
        # 兜底页统一用 pageSize=50 扩大单页覆盖，最多翻到第 6 页（前 300 条）。
        fallback_size = 50
        try:
            total_record = int(body_info.get("totalRecord") or 0)
        except (TypeError, ValueError):
            total_record = 0
        total_pages = (total_record + fallback_size - 1) // fallback_size if total_record else 1

        # 若首页 pageSize 小于 50，先以 pageSize=50 重取第 1 页确保页码边界一致
        first_items_50 = collected
        if page_size != fallback_size and total_record > page_size:
            p1_payload = cmb_post(
                "/ProductInfo/getProductByFilterByPage",
                body={**base_body, "pageIndex": 1, "pageSize": fallback_size},
            )
            first_items_50 = parse_filter_items(p1_payload)
            collected.extend(first_items_50)

        if not _has_exact(first_items_50):
            for page_idx in range(2, min(total_pages, 6) + 1):
                payload = cmb_post(
                    "/ProductInfo/getProductByFilterByPage",
                    body={**base_body, "pageIndex": page_idx, "pageSize": fallback_size},
                )
                page_items = parse_filter_items(payload)
                collected.extend(page_items)
                if _has_exact(page_items):
                    break

    dedup: dict[tuple[str, str], dict] = {}
    for it in collected:
        if com_code and it["manager_code"] != com_code:
            continue
        dedup.setdefault((it["share_code"], it["manager_code"]), it)

    results = list(dedup.values())
    results.sort(key=lambda it: (0 if it["share_code"].upper() == kw_upper else 1))
    return results[:limit]


def parse_sa_value_payload(payload: dict, style_hint: str = "") -> dict:
    """纯函数：解析 getSAValueByPage 响应并判定现金收益口径或净值口径。

    防呆核心：rhtAmt==0 且单位净值恒为 1.0 的现金产品，是官网未披露万份收益的占位值（显示 --），
    绝不产出 wanshou=0 的 income_rows（避免假挂 0 告警），而是回退 unit_nav=1.0 面价值估值锚。
    """
    by_date: dict[str, dict] = {}
    for row in _extract_rows(payload):
        if not isinstance(row, dict):
            continue
        iso = _fmt_yyyymmdd(row.get("znavDat"))
        if not iso:
            continue
        unit_nav = _safe_float(row.get("znavVal"))
        acc_nav = _safe_float(row.get("znavCtl"))
        by_date[iso] = {
            "date": iso,
            "raw_date": str(row.get("znavDat") or "").strip(),
            "unit_nav": unit_nav,
            "acc_nav": acc_nav if acc_nav is not None else unit_nav,
            "rht_amt": _safe_float(row.get("rhtAmt")),
            "rht_yld": _safe_float(row.get("rhtYld")),
            "raw": row,
        }

    entries = [by_date[k] for k in sorted(by_date)]
    positive_inc = [e for e in entries if e["rht_amt"] is not None and e["rht_amt"] > 0]
    all_near_one = bool(entries) and all(
        e["unit_nav"] is not None and abs(e["unit_nav"] - 1.0) < 0.0001 for e in entries
    )
    zero_amt_cnt = sum(1 for e in entries if e["rht_amt"] is not None and e["rht_amt"] == 0)

    nav_rows: list[dict] = []
    income_rows: list[dict] = []
    income_disclosed = False
    note = ""

    if positive_inc and ("现金" in (style_hint or "") or all_near_one):
        unit_kind = "income"
        income_disclosed = True
        income_rows = [
            {"date": e["date"], "wanshou": e["rht_amt"], "yield7d_pct": e["rht_yld"]}
            for e in entries
            if e["rht_amt"] is not None and e["rht_amt"] > 0
        ]
        placeholder_skipped = zero_amt_cnt
    elif not positive_inc and all_near_one:
        unit_kind = "nav"
        nav_rows = [
            {"date": e["date"], "unit_nav": 1.0, "acc_nav": 1.0, "change_pct": None}
            for e in entries
        ]
        placeholder_skipped = zero_amt_cnt
        note = NO_INCOME_DISCLOSED_NOTE
    else:
        unit_kind = "nav"
        placeholder_skipped = 0
        for e in entries:
            u = e["unit_nav"]
            if u is None or u <= 0:
                continue
            acc = e["acc_nav"] if e["acc_nav"] is not None else u
            nav_rows.append({"date": e["date"], "unit_nav": u, "acc_nav": acc, "change_pct": None})

    extra_metrics: dict[str, str] = {}
    if entries:
        latest_raw = entries[-1]["raw"]
        for k in ("zprf1mn", "zprf3mn", "zprf1ye"):
            v = latest_raw.get(k)
            if v is not None and str(v).strip() not in ("", "-"):
                extra_metrics[k] = str(v).strip()

    return {
        "unit_kind": unit_kind,
        "nav_rows": nav_rows,
        "income_rows": income_rows,
        "income_disclosed": income_disclosed,
        "income_placeholder_skipped": placeholder_skipped,
        "extra_metrics": extra_metrics,
        "note": note,
    }


def parse_non_sa_value_payload(payload: dict) -> list[dict]:
    """纯函数：解析非 SA 接口 getProductValueByPage 的净值行，按日期去重升序。"""
    by_date: dict[str, dict] = {}
    for row in _extract_rows(payload):
        if not isinstance(row, dict):
            continue
        iso = _fmt_yyyymmdd(row.get("valueDate"))
        if not iso:
            continue
        u = _safe_float(row.get("netValue"))
        if u is None or u <= 0:
            continue
        acc = _safe_float(row.get("znavSum"))
        by_date[iso] = {
            "date": iso,
            "unit_nav": u,
            "acc_nav": acc if acc is not None else u,
            "change_pct": None,
        }
    return [by_date[k] for k in sorted(by_date)]


def _non_sa_rows_from_page(payload: dict) -> tuple[list, int]:
    body = payload.get("body") if isinstance(payload.get("body"), dict) else {}
    rows = body.get("data") if isinstance(body.get("data"), list) else []
    try:
        total_page = int(body.get("totalPage") or 0)
    except (TypeError, ValueError):
        total_page = 0
    return rows, total_page


def fetch_nav_series(share_code: str, pages: int = 2, item_hint: dict | None = None) -> dict:
    """拉取招行渠道公开份额的最新净值/万份收益序列，返回键名严格对齐上层 sync 消费契约。"""
    code = (share_code or "").strip()
    if not code:
        raise ProviderError("缺少招行份额代码 share_code")

    item: dict | None = None
    if item_hint and str(item_hint.get("share_code") or "").strip().upper() == code.upper():
        item = item_hint
    if item is None:
        candidates = search_products(code, limit=10)
        item = next(
            (x for x in candidates if x["share_code"].upper() == code.upper()),
            None,
        )
    if item is None:
        raise ProviderError(
            f"份额代码 {code} 未在招行公开产品目录精确命中，请核对是否为招行渠道专属代码或改用 CSV 导入"
        )

    style_hint = item.get("style") or ""
    unit_kind = "nav"
    nav_rows: list[dict] = []
    income_rows: list[dict] = []
    income_disclosed = False
    skipped_cnt = 0
    extra_metrics: dict[str, str] = {}
    used_sa = False

    if item.get("is_sa") or item.get("saa_code"):
        page_count = max(1, min(int(pages), 5))
        raw_sa_rows: list = []
        for p in range(1, page_count + 1):
            sa_payload = cmb_post(
                "/ProductValue/getSAValueByPage",
                body={
                    "saaCod": item.get("saa_code") or "",
                    "funCod": item.get("fun_code") or item["share_code"],
                    "pageIndex": p,
                    "pageSize": 20,
                },
            )
            rows = _extract_rows(sa_payload)
            raw_sa_rows.extend(rows)
            if not rows:
                break

        if raw_sa_rows:
            # 跨页合并原始行后统一判定 unit_kind，避免不同页口径分裂
            parsed = parse_sa_value_payload({"body": {"data": raw_sa_rows}}, style_hint=style_hint)
            if parsed["nav_rows"] or parsed["income_rows"]:
                used_sa = True
                unit_kind = parsed["unit_kind"]
                nav_rows = parsed["nav_rows"]
                income_rows = parsed["income_rows"]
                income_disclosed = parsed["income_disclosed"]
                skipped_cnt = parsed["income_placeholder_skipped"]
                extra_metrics = parsed["extra_metrics"]

    if not used_sa:
        # 非 SA 回退接口：不同产品分页排序可能正序或倒序，故同时拉首页、末页（及倒数第二页）合并升序
        page_req = max(1, min(int(pages), 10))
        prd_code = item.get("share_code") or code
        type_code = item.get("type_code") or ""
        first_payload = cmb_post(
            "/ProductValue/getProductValueByPage",
            body={"prdCode": prd_code, "typeCode": type_code, "pageIndex": 1, "pageSize": 20},
        )
        raw_non_sa, total_page_raw = _non_sa_rows_from_page(first_payload)
        all_non_sa = list(raw_non_sa)
        total_page = max(1, total_page_raw)

        target_pages: list[int] = []
        if total_page > 1:
            target_pages.append(total_page)
            if page_req >= 2 and total_page - 1 > 1:
                target_pages.append(total_page - 1)
        for pn in target_pages:
            p_payload = cmb_post(
                "/ProductValue/getProductValueByPage",
                body={"prdCode": prd_code, "typeCode": type_code, "pageIndex": pn, "pageSize": 20},
            )
            rows, _ = _non_sa_rows_from_page(p_payload)
            all_non_sa.extend(rows)

        nav_rows = parse_non_sa_value_payload({"body": {"data": all_non_sa}})
        income_rows = []
        unit_kind = "nav"
        income_disclosed = False

    if not nav_rows and not income_rows:
        raise ProviderError(f"份额代码 {code} 未获取到公开净值记录，请核对产品状态或改用 CSV 导入")

    return {
        "requested_code": share_code,
        "product_code": item["share_code"],
        "name": item["name"],
        "full_name": item["full_name"],
        "reg_code": item["reg_code"],
        "manager_org": item["manager_org"] or "招银理财有限责任公司",
        "risk_level": item["risk_level"],
        "term_text": item["term_text"],
        "unit_kind": unit_kind,
        "income_disclosed": bool(income_disclosed),
        "currency": "CNY",
        "nav_rows": nav_rows if unit_kind == "nav" else [],
        "income_rows": income_rows if unit_kind == "income" else [],
        "extra_metrics": extra_metrics,
        "detail_url": item["detail_url"],
        "meta": {
            "is_sa": item["is_sa"],
            "saa_code": item["saa_code"],
            "fun_code": item["fun_code"],
            "income_placeholder_skipped": skipped_cnt,
            "income_disclosed": income_disclosed,
        },
    }


def parse_finprod_page(payload: dict) -> dict:
    """纯函数：解析 finprod /prod/queryProdList 响应（data.list + data.totalSize）。"""
    container: dict = {}
    for key in ("data", "body"):
        if isinstance(payload.get(key), dict):
            container = payload[key]
            break
    else:
        container = payload

    rows = None
    for key in ("list", "data", "records"):
        if isinstance(container.get(key), list):
            rows = container[key]
            break
    if rows is None and isinstance(payload.get("data"), list):
        rows = payload["data"]
    if rows is None:
        rows = []

    raw_total = container.get("totalSize")
    if raw_total is None:
        raw_total = container.get("totalRecord", container.get("total", len(rows)))
    try:
        total_size = int(raw_total)
    except (TypeError, ValueError):
        total_size = len(rows)

    items: list[dict] = []
    for it in rows:
        if not isinstance(it, dict):
            continue
        prdsts = it.get("prdsts")
        if prdsts == 1 or prdsts == "1":
            status_text = "开放中"
        elif prdsts == 2 or prdsts == "2":
            status_text = "未开放"
        else:
            status_text = "不适用"
        items.append({
            "code": it.get("code"),
            "name": it.get("shortName") or it.get("name"),
            "org_name": it.get("orgName"),
            "risk": it.get("risk"),
            "prdsts": prdsts,
            "open_status_text": status_text,
            "latest_nav": it.get("dnvval"),
            "saa_code": it.get("saacod"),
        })

    return {"total_size": total_size, "items": items}


def query_finprod_page(page_no: int = 1, page_size: int = 50) -> dict:
    """拉取 finprod 全市场统一查询单页（pageSize 强制 <=50，keyWords 保持空串避免 CFN0565 参数错误）。"""
    safe_size = min(max(int(page_size), 1), 50)
    body = {
        "keyWords": "",
        "type": "PN",
        "isOwn": "A",
        "isPublic": "Z",
        "status": "0",
        "pageNO": max(1, int(page_no)),
        "pageSize": safe_size,
        "crossFinance": "Z",
        "riskLevel": "",
        "obligate": "",
    }
    return cmb_post("/prod/queryProdList", body=body, use_finprod=True)


def fetch_finprod_open_status_page(page_no: int = 1) -> dict:
    """获取招行全市场平台公开开放/未开放状态分页（固定 page_size=50）。"""
    payload = query_finprod_page(page_no=page_no, page_size=50)
    return parse_finprod_page(payload)


def live_smoke() -> dict:
    """供主负责人手动联网验收（不在默认 pytest 流程中自动执行）。"""
    out: dict[str, Any] = {}
    for code in ("107601A", "7007"):
        data = fetch_nav_series(code, pages=1)
        rows = data["income_rows"] if data["unit_kind"] == "income" else data["nav_rows"]
        out[code] = {
            "name": data["name"],
            "reg_code": data["reg_code"],
            "unit_kind": data["unit_kind"],
            "income_disclosed": data["income_disclosed"],
            "count": len(rows),
            "latest_date": rows[-1]["date"] if rows else None,
            "latest_row": rows[-1] if rows else None,
        }
    return out
