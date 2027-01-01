"""建设银行公开理财目录（8,000+ 只在售/披露产品）的本地缓存与后台分批刷新。

设计原则：
- 单次单页固定 REC_IN_PAGE=20（服务端实测上限），域名最小间隔由 http.py 限制为 2.2 秒；
- 全量扫描在后台守护线程串行执行、原子写缓存、断点续页，用户可边浏览已缓存部分边看进度；
- 已知产品代码（IvsmPd_ECD）走接口精确过滤秒查，无需全量扫描；
- 本地筛选（按名称/机构/万份收益）全部在本地内存做，毫秒级返回且不向银行重复发请求。
"""
from __future__ import annotations

import json
import threading
import time
from datetime import datetime
from pathlib import Path

from ..config import CACHE_DIR
from ..providers import ccb_wealth as ccb
from ..providers.http import ProviderError

CACHE_FILE = CACHE_DIR / "ccb_catalog.json"
_LOCK = threading.Lock()
_STATE = {
    "running": False, "start_page": 1, "next_page": 1, "target_end_page": 1,
    "pages_done_this_run": 0, "updated_at": "", "last_error": "", "started_at": "",
}


def load_cache() -> dict:
    if CACHE_FILE.exists():
        try:
            d = json.loads(CACHE_FILE.read_text(encoding="utf-8"))
            if isinstance(d, dict) and isinstance(d.get("items"), list):
                return d
        except Exception:
            pass
    return {"updated_at": "", "total_reported": 0, "pages_loaded": 0, "max_page_loaded": 0, "items": []}


def _save_cache(d: dict) -> None:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    tmp = CACHE_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(d, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(CACHE_FILE)


def merge_items(cache: dict, new_items: list[dict]) -> dict:
    by_code = {it["product_code"]: it for it in cache.get("items", []) if it.get("product_code")}
    for it in new_items:
        pc = it.get("product_code")
        if pc:
            # 新抓取的列表行直接替换同代码旧行（保持最新净值日期）
            by_code[pc] = it
    cache["items"] = list(by_code.values())
    cache["updated_at"] = datetime.now().isoformat(sep=" ", timespec="seconds")
    return cache


def search_local_catalog(keyword: str = "", limit: int = 30, manager: str = "", only_income: bool = False, sort_by: str = "date", offset: int = 0) -> list[dict]:
    kw = (keyword or "").strip().lower()
    mgr = (manager or "").strip()
    arr = []
    for it in load_cache().get("items", []):
        if mgr and mgr not in (it.get("manager_short") or ""):
            continue
        if only_income and it.get("unit_kind") != "income":
            continue
        if kw and kw not in (it.get("name") or "").lower() and kw not in (it.get("product_code") or "").lower() and kw not in (it.get("manager_short") or "").lower():
            continue
        arr.append(it)
    if sort_by == "wanshou":
        arr.sort(key=lambda x: (x.get("wanshou") is not None, x.get("wanshou") or 0.0), reverse=True)
    elif sort_by == "yield7d":
        arr.sort(key=lambda x: (x.get("yield7d_pct") is not None, x.get("yield7d_pct") or 0.0), reverse=True)
    elif sort_by == "unit_nav":
        arr.sort(key=lambda x: (x.get("unit_nav") is not None, x.get("unit_nav") or 0.0), reverse=True)
    else:
        arr.sort(key=lambda x: (x.get("nav_date") or "", x.get("name") or ""), reverse=True)
    off = max(0, int(offset or 0))
    return arr[off:off + max(1, min(int(limit or 30), 200))]


def count_filtered(keyword: str = "", manager: str = "", only_income: bool = False) -> int:
    kw = (keyword or "").strip().lower()
    mgr = (manager or "").strip()
    n = 0
    for it in load_cache().get("items", []):
        if mgr and mgr not in (it.get("manager_short") or ""):
            continue
        if only_income and it.get("unit_kind") != "income":
            continue
        if kw and kw not in (it.get("name") or "").lower() and kw not in (it.get("product_code") or "").lower() and kw not in (it.get("manager_short") or "").lower():
            continue
        n += 1
    return n


def managers_summary() -> list[dict]:
    cnt: dict[str, int] = {}
    for it in load_cache().get("items", []):
        m = it.get("manager_short") or "其他"
        cnt[m] = cnt.get(m, 0) + 1
    return [{"manager": k, "count": v} for k, v in sorted(cnt.items(), key=lambda kv: -kv[1])]


def _worker(start_page: int, end_page: int, resume_from_existing: bool) -> None:
    try:
        cache = load_cache()
        pages_hit = 0
        total_rep = cache.get("total_reported", 0)
        for pg in range(start_page, end_page + 1):
            try:
                page = ccb.fetch_list_page(pg)
                total_rep = page.get("total") or total_rep
                with _LOCK:
                    cache = merge_items(load_cache() if pg % 5 == 0 else cache, page.get("items") or [])
                    pages_hit += 1
                    if pg % 5 == 0 or pg == end_page:
                        cache["total_reported"] = total_rep
                        cache["max_page_loaded"] = max(int(cache.get("max_page_loaded") or 0), pg)
                        _save_cache(cache)
                    _STATE["next_page"] = pg + 1
                    _STATE["pages_done_this_run"] = pages_hit
                    _STATE["updated_at"] = cache["updated_at"]
            except Exception as exc:
                with _LOCK:
                    _STATE["last_error"] = f"第 {pg} 页失败已跳过：{str(exc)[:100]}"
                # 遇 WAF/HTML 拦截不疯狂重试，额外停顿后继续下一页
                time.sleep(5.0)
        with _LOCK:
            cache = load_cache()
            cache["total_reported"] = total_rep or cache.get("total_reported", 0)
            cache["max_page_loaded"] = max(int(cache.get("max_page_loaded") or 0), end_page)
            # 若已加载页数覆盖总页数则标记全量完成
            expected_pages = (int(cache["total_reported"]) + 19) // 20 if cache["total_reported"] else end_page
            cache["complete"] = int(cache["max_page_loaded"]) >= expected_pages
            _save_cache(cache)
    finally:
        with _LOCK:
            _STATE["running"] = False


def start_background_refresh(start_page: int | None = None, end_page: int | None = None) -> dict:
    with _LOCK:
        if _STATE["running"]:
            return {"ok": True, "already_running": True, **_STATE}
        cache = load_cache()
        sp = start_page if start_page is not None else (int(cache.get("max_page_loaded") or 0) + 1 if not cache.get("complete") and int(cache.get("max_page_loaded") or 0) < 410 else 1)
        sp = max(1, int(sp))
        ep = end_page if end_page is not None else min(max(sp, 410), max(sp + 39, 410))  # 默认尽量补到全量末尾
        ep = max(sp, min(int(ep), 500))
        _STATE.update({
            "running": True, "start_page": sp, "next_page": sp, "target_end_page": ep,
            "pages_done_this_run": 0, "last_error": "", "started_at": datetime.now().isoformat(sep=" ", timespec="seconds"),
        })
    t = threading.Thread(target=_worker, args=(sp, ep, True), daemon=True, name="ccb-catalog-refresh")
    t.start()
    return {"ok": True, **_STATE}


def progress() -> dict:
    with _LOCK:
        st = dict(_STATE)
    cache = load_cache()
    return {
        **st,
        "cached_count": len({it.get("product_code") for it in (cache.get("items") or []) if it.get("product_code")}),
        "total_reported": cache.get("total_reported") or 0,
        "max_page_loaded": cache.get("max_page_loaded") or 0,
        "complete": bool(cache.get("complete")),
        "cache_updated_at": cache.get("updated_at") or "",
        "managers": managers_summary()[:24],
    }


def build_public_pool(max_items: int = 1500, extra_codes: list[str] | None = None) -> list[dict]:
    """生成静态快照携带的建行选品池（紧凑字典，优先非封闭与有真实万份收益的产品）。"""
    cache = load_cache()
    items = list(cache.get("items") or [])
    # 优先：现金管理（有真实七日年化或万份收益）与非封闭净值型，附带少量封闭式参考
    non_closed = [x for x in items if not x.get("is_closed")]
    closed = [x for x in items if x.get("is_closed")]
    non_closed.sort(key=lambda x: (x.get("unit_kind") == "income", x.get("nav_date") or ""), reverse=True)
    closed.sort(key=lambda x: (x.get("nav_date") or ""), reverse=True)
    chosen = (non_closed[: int(max_items * 0.85)] + closed[: int(max_items * 0.15)])
    # 确保已指定附加代码在池内
    by_code = {x["product_code"]: x for x in chosen}
    for x in items:
        if extra_codes and x["product_code"] in extra_codes:
            by_code[x["product_code"]] = x
    out = []
    for x in list(by_code.values())[:max_items]:
        out.append({
            "c": x.get("product_code"), "n": x.get("name"), "m": x.get("manager_short"),
            "d": x.get("nav_date"), "u": x.get("unit_nav"), "w": x.get("wanshou"),
            "y": x.get("yield7d_pct"), "k": x.get("unit_kind"), "s": x.get("sub_type"),
        })
    return out
