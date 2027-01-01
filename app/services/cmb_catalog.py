"""招商银行公开产品查询平台（finprod）全量产品目录缓存与公开精选池构建。

- 数据源：招行 finprod.paas.cmbchina.com（公开前端同款签名头，无登录态），全平台约 10,668 只产品 / 214 页，
  覆盖招银理财及 20+ 家代销理财子公司产品。
- 字段：产品代码/简称/全称、管理人、风险等级、开放状态 prdsts、最新净值 dnvval、起购金额、管理费率等。
- 礼貌限速：由 http.py 对 finprod 域名统一 min_interval=1.0s；默认只抓前 40 页（约 2000 只）可由环境变量覆盖。
"""
from __future__ import annotations

import json
import os
import time
from datetime import datetime
from pathlib import Path
from typing import Any

from ..config import CACHE_DIR
from ..providers import cmb_wealth as cmb

CACHE_FILE = CACHE_DIR / "cmb_catalog.json"

DEFAULT_PAGES = 40
PAGE_SIZE = 50


def _num(v: Any) -> float | None:
    if v is None or v == "":
        return None
    try:
        f = float(v)
        return f if f == f else None
    except (TypeError, ValueError):
        return None


def normalize_item(raw: dict) -> dict | None:
    code = str(raw.get("code") or raw.get("ripcod") or "").strip()
    if not code:
        return None
    return {
        "c": code,
        "n": str(raw.get("shortName") or raw.get("name") or code).strip(),
        "name": str(raw.get("name") or raw.get("shortName") or code).strip(),
        "m": str(raw.get("orgName") or raw.get("ptyInf") or "其他理财机构").strip(),
        "r": str(raw.get("risk") or "").strip(),
        "st": raw.get("prdsts"),
        "nav": _num(raw.get("dnvval")),
        "buy": _num(raw.get("buynfq")),
        "fee": _num(raw.get("manageRate")),
        "aa": str(raw.get("saacod") or "").strip(),
    }


def load_cache() -> dict:
    if CACHE_FILE.exists():
        try:
            return json.loads(CACHE_FILE.read_text(encoding="utf-8"))
        except Exception:
            return {"items": []}
    return {"items": []}


def save_cache(doc: dict) -> None:
    CACHE_FILE.parent.mkdir(parents=True, exist_ok=True)
    CACHE_FILE.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")


def merge_items(cache: dict, new_items: list[dict]) -> dict:
    by_code: dict[str, dict] = {}
    for it in cache.get("items") or []:
        if isinstance(it, dict) and it.get("c"):
            by_code[it["c"]] = it
    for it in new_items:
        if isinstance(it, dict) and it.get("c"):
            by_code[it["c"]] = it
    out = dict(cache or {})
    out["items"] = list(by_code.values())
    out["updated_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    return out


def fetch_pages(pages: int = DEFAULT_PAGES, sleep_s: float = 0.0) -> dict:
    """抓取 finprod 前 pages 页并合并入本地缓存；单页失败不中断。"""
    pages = max(1, min(int(pages), 214))
    cache = load_cache()
    added: list[dict] = []
    failed = 0
    total_reported = 0
    for p in range(1, pages + 1):
        try:
            res = cmb.query_finprod_page(p, PAGE_SIZE)
            data_box = res.get("data") if isinstance(res, dict) and isinstance(res.get("data"), dict) else (res if isinstance(res, dict) else {})
            raw_list = data_box.get("list") or []
            total_reported = int(data_box.get("totalSize") or data_box.get("total") or total_reported or 0)
            for row in raw_list:
                it = normalize_item(row)
                if it:
                    added.append(it)
            if not raw_list:
                break
        except Exception:
            failed += 1
            continue
        if sleep_s:
            time.sleep(sleep_s)
    cache = merge_items(cache, added)
    cache["source_total"] = total_reported or cache.get("source_total") or 0
    cache["pages_loaded"] = min(pages, int(cache.get("pages_loaded") or 0) + pages)
    cache["last_run_failed_pages"] = failed
    save_cache(cache)
    return cache


def build_public_pool(cache: dict | None = None, max_items: int = 2600) -> dict:
    cache = cache or load_cache()
    items = []
    for it in (cache.get("items") or [])[:max_items]:
        if not it.get("c"):
            continue
        items.append({
            "c": it["c"], "n": it.get("n") or it.get("name") or it["c"], "m": it.get("m") or "其他",
            "r": it.get("r") or "", "st": it.get("st"), "nav": it.get("nav"), "buy": it.get("buy"),
            "fee": it.get("fee"), "name": it.get("name") or it.get("n") or "",
        })
    managers: dict[str, int] = {}
    for x in items:
        managers[x["m"]] = managers.get(x["m"], 0) + 1
    return {
        "meta": {
            "updated_at": cache.get("updated_at") or datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "cached_count": len(items),
            "source_total": cache.get("source_total") or len(items),
            "managers": sorted([{"m": k, "n": v} for k, v in managers.items()], key=lambda x: -x["n"])[:30],
        },
        "items": items,
    }
