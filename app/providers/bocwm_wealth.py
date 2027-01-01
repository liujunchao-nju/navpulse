from __future__ import annotations

import json
import time
from pathlib import Path

from bs4 import BeautifulSoup

from ..config import CACHE_DIR
from .http import ProviderError, request_text, to_float

BASE = "https://www.bocwm.cn"
CATALOG_URL = f"{BASE}/html/1//198/201/index.html"
NAV_API_URL = f"{BASE}/webApi/cms/productNetWorth/getNetWorthByCode"
CATALOG_CACHE = CACHE_DIR / "bocwm_catalog.json"
CATALOG_HTML_CACHE = CACHE_DIR / "bocwm_catalog.html"


def parse_catalog_html(html: str) -> list[dict]:
    """从官方净值列表静态页解析全部份额条目（约 6k+ 条），一次抓取供本地检索缓存。"""
    soup = BeautifulSoup(html, "html.parser")
    seen: set[str] = set()
    items: list[dict] = []
    for a in soup.find_all("a", href=True):
        href = a["href"]
        if "/netWorth/" not in href or not href.endswith(".html"):
            continue
        parts = href.rstrip("/").split("/")
        ext_id = parts[-1].replace(".html", "")
        if not ext_id.isdigit() or ext_id in seen:
            continue
        title = (a.get("title") or a.get_text(" ", strip=True) or "").strip()
        if not title:
            continue
        name, code_hint = title, ""
        if "-" in title:
            head, tail = title.rsplit("-", 1)
            tail = tail.strip()
            # 份额代码一般含字母与数字（如 LXTT54A / QQ2696K），排除纯中文尾缀
            if 3 <= len(tail) <= 24 and any(c.isalpha() for c in tail) and all(c.isalnum() for c in tail):
                name, code_hint = head.strip(), tail
        seen.add(ext_id)
        items.append({
            "external_id": ext_id,
            "name": name,
            "share_code": code_hint,
            "full_title": title,
            "detail_url": f"{BASE}{href}",
            "manager_org": "中银理财有限责任公司",
        })
    return items


def fetch_catalog(force: bool = False) -> list[dict]:
    if not force and CATALOG_CACHE.exists() and (time.time() - CATALOG_CACHE.stat().st_mtime < 6 * 3600):
        return json.loads(CATALOG_CACHE.read_text(encoding="utf-8"))
    body, meta = request_text(
        "GET", CATALOG_URL, archive=True, archive_tag="bocwm_catalog",
        min_interval=2.0,
    )
    items = parse_catalog_html(body)
    if len(items) < 100:
        raise ProviderError(f"中银理财目录解析条目异常偏少（{len(items)}），保留旧缓存并判定页面结构变化")
    CATALOG_CACHE.write_text(json.dumps(items, ensure_ascii=False), encoding="utf-8")
    return items


def search_catalog(keyword: str, limit: int = 40) -> list[dict]:
    kw = (keyword or "").strip().lower()
    catalog = fetch_catalog(force=False)
    out = []
    for it in catalog:
        if not kw or kw in it["name"].lower() or kw in it["share_code"].lower() or kw in it["full_title"].lower():
            out.append(it)
            if len(out) >= limit:
                break
    return out


def parse_nav_api_payload(payload: dict) -> dict:
    """解析 getNetWorthByCode 响应：按行区分现金管理（每万份收益）与非现金（份额净值）。"""
    data = payload.get("data") or []
    top_ptype = str(payload.get("productType") or "")
    nav_rows: list[dict] = []
    income_rows: list[dict] = []
    reg_codes: set[str] = set()
    codes: set[str] = set()
    currency = "CNY"

    for r in data:
        if not isinstance(r, dict):
            continue
        d = str(r.get("releaseDate") or "")[:10]
        if len(d) != 10 or d[4] != "-" or d[7] != "-":
            continue
        rc = str(r.get("registrationCode") or "").strip()
        if rc:
            reg_codes.add(rc)
        pc = str(r.get("productCode") or "").strip()
        if pc:
            codes.add(pc)
        if r.get("currency"):
            currency = str(r["currency"])

        w = to_float(r.get("eachTenThousandProfit"), allow_none=True)
        ptype = str(r.get("productType") or top_ptype)
        if w is not None or ptype == "03":
            if w is not None:
                income_rows.append({
                    "date": d,
                    "wanshou": w,
                    "yield7d_pct": to_float(r.get("sevenDayAnnualization"), allow_none=True),
                })
        else:
            u = to_float(r.get("shareNetWorth"), allow_none=True)
            if u is not None and u > 0:
                nav_rows.append({
                    "date": d,
                    "unit_nav": u,
                    "acc_nav": to_float(r.get("cumulativeNetWorth"), allow_none=True) or u,
                    "change_pct": None,
                })

    # 同一日期去重（以靠后记录为准），按日期升序
    nav_map = {x["date"]: x for x in nav_rows}
    inc_map = {x["date"]: x for x in income_rows}
    nav_rows = [nav_map[k] for k in sorted(nav_map)]
    income_rows = [inc_map[k] for k in sorted(inc_map)]
    unit_kind = "income" if len(income_rows) > len(nav_rows) and income_rows else "nav"
    return {
        "product_codes": sorted(codes),
        "registration_codes": sorted(reg_codes),
        "currency": currency,
        "unit_kind": unit_kind,
        "product_type": top_ptype,
        "nav_rows": nav_rows,
        "income_rows": income_rows,
    }


def fetch_nav_series(product_code: str, pages: int = 1, detail_url: str | None = None) -> dict:
    product_code = (product_code or "").strip()
    if not product_code:
        raise ProviderError("缺少份额代码 productCode")
    all_nav: dict[str, dict] = {}
    all_inc: dict[str, dict] = {}
    meta_merged: dict = {}
    product_codes: set[str] = set()
    reg_codes: set[str] = set()
    product_type = ""
    currency = "CNY"

    for p in range(1, max(1, min(pages, 20)) + 1):
        body, meta = request_text(
            "GET",
            NAV_API_URL,
            params={"productCode": product_code, "pageNo": p},
            headers={"Referer": detail_url or f"{BASE}/html/1/198/201/index.html"},
            expect_json=True,
            archive=(p == 1),
            archive_tag="bocwm_nav",
        )
        payload = json.loads(body)
        if payload.get("result") is False and payload.get("code") not in (200, "200"):
            raise ProviderError(f"中银理财净值接口返回失败：{str(payload)[:200]}")
        parsed = parse_nav_api_payload(payload)
        meta_merged = meta
        product_codes.update(parsed["product_codes"])
        reg_codes.update(parsed["registration_codes"])
        product_type = product_type or parsed["product_type"]
        currency = parsed["currency"]
        for r in parsed["nav_rows"]:
            all_nav[r["date"]] = r
        for r in parsed["income_rows"]:
            all_inc[r["date"]] = r
        if not parsed["nav_rows"] and not parsed["income_rows"]:
            break

    nav_rows = [all_nav[k] for k in sorted(all_nav)]
    income_rows = [all_inc[k] for k in sorted(all_inc)]
    if not nav_rows and not income_rows:
        raise ProviderError(f"份额代码 {product_code} 未获取到净值记录（请核对份额代码，部分渠道专享份额不在管理人官网披露）")

    unit_kind = "income" if income_rows and (len(income_rows) >= len(nav_rows)) else "nav"
    canonical_code = sorted(product_codes)[0] if product_codes else product_code
    reg_code = sorted(reg_codes)[0] if len(reg_codes) == 1 else (sorted(reg_codes)[-1] if reg_codes else "")
    return {
        "requested_code": product_code,
        "product_code": canonical_code,
        "reg_code": reg_code,
        "reg_codes_multi": len(reg_codes) > 1,  # 若多个登记编码则需人工核对份额
        "unit_kind": unit_kind,
        "currency": currency,
        "product_type": product_type,
        "nav_rows": nav_rows if unit_kind == "nav" else [],
        "income_rows": income_rows if unit_kind == "income" else [],
        "meta": meta_merged,
    }
