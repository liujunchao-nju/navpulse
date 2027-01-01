"""生成免费静态托管发布包（dist_site/）。

- 子进程干净环境拉取公开观察池数据，绝不读取或打包用户本机 data/navpulse.db；
- 覆盖：公募基金/货基、场内 ETF 与逆回购、中银理财、工商银行（工银及代销披露）、招商银行/多机构目录、建设银行在售精选池与建信代表产品；
- 抓取失败的品种回退合并上次公开快照序列并标 fallback_from_previous（页面显示真实净值归属日）；
- 输出纯静态目录：index.html + css/js/vendor + data/snapshot.json + data/bocwm_catalog.json + data/ccb_pool.json + .nojekyll。
"""
from __future__ import annotations

import json
import os
import re
import datetime
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# 公开观察池（公开代码仅作功能演示，非投资推荐）
PUBLIC_BOCWM_CODES = [
    "LXTT54A", "WFGPJAY7DCYQA", "WFGPJAY14DCYQA", "WFCZRK02A", "CYQESGYX14DA",
    "CYQWFXYJX30D06A", "CYQWFCZ90D02A", "CYQESGYX90DA",
]
PUBLIC_ICBC_CODES = [
    "20G2901B",  # 工银添利宝安享现金管理（万份收益 tableType=0）
    "DZZQ1901",  # 工银天天鑫添益短债（单位净值）
    "23G2000E",  # 工银天天鑫添益低波红利固收（单位净值）
    "18G0101J",  # 工银添利宝现金管理
    # 工行渠道常见在售代表（含代销招银、中银；公开代码仅作产品净值观察，不含任何个人持仓金额）
    # 工行渠道常见在售代表（含代销招银、中银；公开代码仅作产品净值观察，不含任何个人持仓金额）
    "21GS2637", "21GS2638", "120034GH", "132091N", "WFDY1D1A",
]
PUBLIC_CMB_CODES = [
    "7007",      # 招银朝招金 7007（万份收益）
    "107601A",   # 招银招睿金鼎（单位净值）
    "107388A",   # 招银招睿添利 180 天（单位净值）
]
PUBLIC_CCB_FALLBACK_CODES = [
    "JXFXZDCY30D070302",  # 建信福星最低持有 30 天（净值型）
    "2501XO042A0000000",  # 中邮邮鸿宝（建行渠道在售，万份收益型）
    # 家庭实盘补充（2027-01-01 用户姐姐持仓产品，全部为公开代码，不含份额/金额）
    "JXJXZDCY7D0529065",  # 建信理财嘉鑫（稳利）7天最低持有第65期（单位净值）
    "AF263548B00000000",  # 信银理财安盈象一个月持有期266号（单位净值）
    "JXRX3MGSL26051402",  # 睿鑫优选最低持有90天第2期/代销建信（单位净值）
    "BKBC00GS260915024",  # 贝淳固定收益类17期每日开放/代销贝莱德建信（单位净值）
]
PUBLIC_ETF_SECIDS = [
    "sh510300", "sh588000", "sh510500", "sh512100", "sh513100", "sh513500",
    "sh518880", "sh511010", "sh511260", "sh512880", "sh512690", "sh512170",
    "sh515030", "sh512480", "sz159915", "sz159949",
]
PUBLIC_FUND_CODES = ["000198", "110022"]


def pick_ccb_representatives(raw_pool: list[dict], limit: int = 14) -> tuple[list[str], dict[str, dict]]:
    """从建行目录池中自动挑选建信理财自家当前有披露的人民币代表产品，兼顾固定已验证代码。"""
    from app.providers import ccb_wealth as ccb

    norm_all = []
    for x in raw_pool:
        try:
            norm_all.append({
                "product_code": x["c"], "name": x["n"], "manager_short": x["m"], "nav_date": x["d"],
                "unit_nav": x["u"], "wanshou": x["w"], "yield7d_pct": x["y"], "unit_kind": x["k"], "sub_type": x["s"],
            })
        except Exception:
            continue
    by_code: dict[str, dict] = {it["product_code"]: it for it in norm_all}
    jx = [it for it in norm_all if it["manager_short"] == "建信理财" and "美元" not in (it["name"] or "")]
    jx_income = [it for it in jx if it["sub_type"] == "07" and it.get("wanshou") is not None]
    jx_nav = [
        it for it in jx
        if it["sub_type"] != "07" and it["sub_type"] != "04" and it.get("unit_nav")
        and "法人" not in (it["name"] or "") and "机构" not in (it["name"] or "")
    ]
    jx_income.sort(key=lambda x: x.get("nav_date") or "", reverse=True)
    jx_nav.sort(key=lambda x: x.get("nav_date") or "", reverse=True)

    codes: list[str] = list(PUBLIC_CCB_FALLBACK_CODES)
    for it in (jx_income[:3] + jx_nav[:3]):
        if it["product_code"] not in codes:
            codes.append(it["product_code"])
        if len(codes) >= limit:
            break
    # 转成 CCB provider 可识别的 hint（带 market_id/agency_id 若在池中带齐则更省一次请求，否则由 fetch_nav_series 自查）
    return codes[:limit], by_code


def worker_run(out_dir: Path) -> int:
    """子进程入口：此处首次 import app，数据库 URL 已指向临时目录。"""
    sys.path.insert(0, str(ROOT))
    from app.db import init_db, SessionLocal
    from app.services import sync as sy, ccb_catalog as cc, cmb_catalog as cmc
    from app.providers import ccb_wealth as ccb, fund_market as fm

    init_db()
    out_dir.mkdir(parents=True, exist_ok=True)
    session = SessionLocal()
    try:
        print("[snapshot] fetching fund catalog & rank boards...", flush=True)
        fund_extra_codes: list[str] = []
        try:
            fund_catalog = fm.fetch_fund_catalog()
            (out_dir / "fund_catalog.json").write_text(json.dumps(fund_catalog, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
            print(f"[snapshot] fund_catalog count={len(fund_catalog)}", flush=True)
        except Exception as exc:
            print(f"[snapshot] fund_catalog warning: {str(exc)[:110]}", flush=True)
        try:
            fund_rank_doc = fm.build_rank_snapshot(pn=int(os.environ.get("NAVPULSE_FUND_RANK_PN", "60")))
            (out_dir / "fund_rank.json").write_text(json.dumps(fund_rank_doc, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
            pick_per = {"hb": 5, "zq": 5, "gp": 5, "hh": 5, "zs": 5, "qdii": 3}
            for b in fund_rank_doc.get("boards") or []:
                for row in (b.get("items") or [])[: pick_per.get(b.get("board"), 0)]:
                    fc = str(row.get("code") or "")
                    if re.fullmatch(r"\d{6}", fc):
                        fund_extra_codes.append(fc)
            print(f"[snapshot] fund_rank boards={len(fund_rank_doc.get('boards') or [])} extra_codes={len(set(fund_extra_codes))}", flush=True)
        except Exception as exc:
            print(f"[snapshot] fund_rank warning: {str(exc)[:110]}", flush=True)
        all_fund_codes = list(dict.fromkeys(list(PUBLIC_FUND_CODES) + fund_extra_codes))
        print(f"[snapshot] syncing public funds... codes={len(all_fund_codes)}", flush=True)
        r_fund = sy.sync_funds_batch(session, all_fund_codes, pages=2, watch=True, tenant_id=1)
        print(f"[snapshot] funds ok={r_fund['succeeded']} fail={r_fund['failed']}", flush=True)

        print("[snapshot] syncing BOCWM public pool...", flush=True)
        r_boc = sy.sync_bocwm_batch(session, PUBLIC_BOCWM_CODES, pages=1, tenant_id=1)
        print(f"[snapshot] bocwm ok={r_boc['succeeded']} fail={r_boc['failed']}", flush=True)

        print("[snapshot] syncing ICBC public pool...", flush=True)
        r_icbc = sy.sync_icbc_batch(session, PUBLIC_ICBC_CODES, pages=1, tenant_id=1, watch=True)
        print(f"[snapshot] icbc ok={r_icbc['succeeded']} fail={r_icbc['failed']}", flush=True)

        print("[snapshot] syncing CMB public pool...", flush=True)
        r_cmb = sy.sync_cmb_batch(session, PUBLIC_CMB_CODES, pages=1, tenant_id=1, watch=True)
        print(f"[snapshot] cmb ok={r_cmb['succeeded']} fail={r_cmb['failed']}", flush=True)

        # 建行在售目录精选池（前 24 页约 480 只，严格 20 条/页与 2.2s 限速；单页失败不中断）
        print("[snapshot] fetching CCB catalog pages for public pool...", flush=True)
        raw_pool = []
        total_rep = 0
        pages_n = int(os.environ.get("NAVPULSE_SNAPSHOT_CCB_PAGES", "40"))
        for pg in range(1, max(0, min(pages_n, 50)) + 1):
            try:
                p = ccb.fetch_list_page(pg)
                total_rep = p.get("total") or total_rep
                for it in p.get("items") or []:
                    raw_pool.append({
                        "c": it.get("product_code"), "n": it.get("name"), "m": it.get("manager_short"),
                        "d": it.get("nav_date"), "u": it.get("unit_nav"), "w": it.get("wanshou"),
                        "y": it.get("yield7d_pct"), "k": it.get("unit_kind"), "s": it.get("sub_type"),
                    })
            except Exception as exc:
                print(f"[snapshot] CCB page {pg} skipped: {str(exc)[:80]}", flush=True)
        import time as _time
        ccb_codes, ccb_hints = pick_ccb_representatives(raw_pool, limit=14) if raw_pool else (list(PUBLIC_CCB_FALLBACK_CODES), {})
        print(f"[snapshot] syncing CCB representative products ({len(ccb_codes)})...", flush=True)
        r_ccb_list = []
        for sc in ccb_codes:
            hint = ccb_hints.get(sc)
            try:
                r = sy.sync_ccb_product(session, sc, pages=1, item_hint=hint, tenant_id=1)
                # 若首次只拿到极少点（历史文件瞬时网络失败落入单点兜底），补拉一次完整历史
                if r.get("ok") and int(r.get("records") or 0) < 5:
                    _time.sleep(2.0)
                    r2 = sy.sync_ccb_product(session, sc, pages=1, item_hint=hint, tenant_id=1)
                    if int(r2.get("records") or 0) > int(r.get("records") or 0):
                        r = r2
                r_ccb_list.append(r)
            except Exception as exc:
                session.rollback()
                print(f"[snapshot] CCB {sc} failed: {str(exc)[:100]}", flush=True)
                r_ccb_list.append({"ok": False, "code": sc})
        r_ccb_ok = sum(1 for x in r_ccb_list if x.get("ok"))
        print(f"[snapshot] ccb ok={r_ccb_ok} fail={len(r_ccb_list) - r_ccb_ok}", flush=True)

        print("[snapshot] syncing ETF quotes...", flush=True)
        sy.sync_quotes_batch(session, PUBLIC_ETF_SECIDS, create_missing=True, asset_type="etf", tenant_id=1)
        repo_data = {}
        try:
            repo_data = sy.sync_repo_rates(session, tenant_id=1)
        except Exception as exc:
            print(f"[snapshot] repo rates warning: {exc}", flush=True)

        print("[snapshot] fetching CMB finprod catalog pool...", flush=True)
        try:
            cmb_pages = int(os.environ.get("NAVPULSE_CMB_PAGES", "40"))
            cmb_cache = cmc.fetch_pages(pages=cmb_pages)
            cmb_pool = cmc.build_public_pool(cmb_cache, max_items=2600)
            (out_dir / "cmb_pool.json").write_text(json.dumps(cmb_pool, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
            print(f"[snapshot] cmb_pool cached={cmb_pool['meta']['cached_count']} source_total={cmb_pool['meta']['source_total']}", flush=True)
        except Exception as exc:
            print(f"[snapshot] cmb catalog warning: {str(exc)[:110]}", flush=True)

        payload, catalog = sy.build_public_snapshot(session, include_catalog_limit=6275)
        payload["repo_rates"] = repo_data
        payload["sync_summary"] = {
            "funds": {"ok": r_fund["succeeded"], "fail": r_fund["failed"]},
            "bank_wealth_boc": {"ok": r_boc["succeeded"], "fail": r_boc["failed"]},
            "icbc": {"ok": r_icbc["succeeded"], "fail": r_icbc["failed"]},
            "cmb": {"ok": r_cmb["succeeded"], "fail": r_cmb["failed"]},
            "ccb": {"ok": r_ccb_ok, "fail": len(r_ccb_list) - r_ccb_ok},
        }
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "snapshot.json").write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        if catalog:
            (out_dir / "bocwm_catalog.json").write_text(json.dumps(catalog, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

        # 构造公开 CCB 精选池：优先非封闭与万份收益产品，并按产品代码去重（原始分页跨页有重码，去重后保证每产品唯一）
        non_closed = [x for x in raw_pool if x.get("s") != "04"]
        closed = [x for x in raw_pool if x.get("s") == "04"]
        non_closed.sort(key=lambda x: (x.get("k") == "income", x.get("d") or ""), reverse=True)
        pool_map: dict = {}
        for x in non_closed:
            if x.get("c"):
                pool_map.setdefault(x["c"], x)
            if len(pool_map) >= 900:
                break
        closed_added = 0
        for x in closed:
            c = x.get("c")
            if c and c not in pool_map:
                pool_map[c] = x
                closed_added += 1
                if closed_added >= 200:
                    break
        chosen_pool = list(pool_map.values())
        pool_doc = {"meta": {"updated_at": payload["generated_at"], "source_total": total_rep or len(raw_pool), "page_count": pages_n}, "items": chosen_pool}
        (out_dir / "ccb_pool.json").write_text(json.dumps(pool_doc, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        return 0
    finally:
        session.close()


def merge_fallback(payload: dict, prev: dict | None) -> dict:
    """只对当前公开观察池白名单品种做上次快照回退，已移出观察池的旧品种不复活。"""
    allowed_fallback_keys = (
        {f"fund:{c}" for c in PUBLIC_FUND_CODES}
        | {f"bocwm:{sc}" for sc in PUBLIC_BOCWM_CODES}
        | {f"icbc:{sc}" for sc in PUBLIC_ICBC_CODES}
        | {f"cmb:{sc}" for sc in PUBLIC_CMB_CODES}
        | {f"ccb:{sc}" for sc in PUBLIC_CCB_FALLBACK_CODES}
        | {it["provider_key"] for it in payload.get("instruments", []) if it.get("provider") in ("tencent", "ccb")}
    )
    current_map = {it["provider_key"]: it for it in payload.get("instruments", [])}
    payload["instruments"] = list(current_map.values())
    if prev:
        prev_map_full = {it.get("provider_key"): it for it in prev.get("instruments", []) if it.get("provider_key")}
        healed = 0
        for it in payload["instruments"]:
            pk = it.get("provider_key")
            ps = (prev_map_full.get(pk) or {}).get("series") or []
            cs = it.get("series") or []
            if len(ps) >= 10 and len(cs) < 5:
                merged_s = {x["date"]: x for x in ps}
                for x in cs:
                    merged_s[x["date"]] = x
                it["series"] = [merged_s[k] for k in sorted(merged_s)]
                it["fallback_series_merged_from_prev"] = True
                healed += 1
        if healed:
            print(f"[snapshot] healed {healed} short CCB/bank series from previous snapshot", flush=True)
    if prev:
        prev_map = {it.get("provider_key"): it for it in prev.get("instruments", []) if it.get("provider_key")}
        added = 0
        for pk in allowed_fallback_keys:
            cur = current_map.get(pk)
            if (cur is None or not cur.get("series")) and prev_map.get(pk, {}).get("series"):
                repl = dict(prev_map[pk])
                repl["fallback_from_previous"] = True
                if cur is not None and cur.get("name"):
                    repl["name"] = cur["name"]
                current_map[pk] = repl
                added += 1
        payload["instruments"] = list(current_map.values())
        if added:
            payload["fallback_note"] = f"{added} 个品种本次抓取未成功，已回退保留上次公开快照（请以卡片上的净值归属日为准）"
        if (not payload.get("repo_rates") or not payload["repo_rates"].get("items")) and prev.get("repo_rates"):
            rr = prev["repo_rates"]
            rr["stale_cache"] = True
            payload["repo_rates"] = rr
    return payload


def merge_ccb_pool_fallback(new_doc: dict, prev_doc: dict | None) -> dict:
    """目录抗缩水合并：新旧按产品代码取并集（新条目覆盖同代码旧条目），避免部分页失败导致目录大幅缩水。"""
    if not prev_doc or not prev_doc.get("items"):
        return new_doc
    merged: dict = {}
    for x in prev_doc["items"]:
        if isinstance(x, dict) and x.get("c"):
            merged[x["c"]] = x
    for x in (new_doc.get("items") or []):
        if isinstance(x, dict) and x.get("c"):
            merged[x["c"]] = x
    new_cnt = len(new_doc.get("items") or [])
    prev_cnt = len(prev_doc["items"])
    meta = dict(new_doc.get("meta") or prev_doc.get("meta") or {})
    if new_cnt < max(50, prev_cnt * 0.5):
        # 异常缩减保护：新数据量不足上次一半时以旧数据为主，并标注来源状态
        meta["partial_fetch_guard"] = True
        meta["previous_item_count"] = prev_cnt
        meta["current_fetched_count"] = new_cnt
    new_doc["items"] = list(merged.values())
    new_doc["meta"] = meta
    return new_doc


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="navpulse_pub_") as tmp:
        tmp_path = Path(tmp)
        out_json = tmp_path / "out"
        env = os.environ.copy()
        env["NAVPULSE_DATA_DIR"] = str(tmp_path / "data")
        env["NAVPULSE_DATABASE_URL"] = f"sqlite:///{(tmp_path / 'data' / 'pub.db').as_posix()}"
        env["NAVPULSE_ENABLE_SCHEDULER"] = "0"
        env["HTTP_PROXY"] = ""
        env["HTTPS_PROXY"] = ""
        env["PYTHONUTF8"] = "1"
        proc = subprocess.run(
            [sys.executable, str(Path(__file__).resolve()), "--worker", str(out_json)],
            cwd=str(ROOT), env=env, timeout=900,
        )
        if proc.returncode != 0 or not (out_json / "snapshot.json").exists():
            print("ERROR: snapshot worker failed", file=sys.stderr)
            return 2
        payload = json.loads((out_json / "snapshot.json").read_text(encoding="utf-8"))
        catalog_file = out_json / "bocwm_catalog.json"
        catalog_text = catalog_file.read_text(encoding="utf-8") if catalog_file.exists() else "[]"
        new_ccb_pool = json.loads((out_json / "ccb_pool.json").read_text(encoding="utf-8")) if (out_json / "ccb_pool.json").exists() else {"meta": {}, "items": []}

        def _read_extra(name: str, empty_text: str) -> str:
            f = out_json / name
            if f.exists() and f.read_text(encoding="utf-8").strip() not in ("", "null"):
                return f.read_text(encoding="utf-8")
            pf = ROOT / "frontend" / "data" / name
            if pf.exists():
                return pf.read_text(encoding="utf-8")
            return empty_text

        fund_catalog_text = _read_extra("fund_catalog.json", "[]")
        fund_rank_text = _read_extra("fund_rank.json", '{"boards":[],"errors":[]}')
        cmb_pool_text = _read_extra("cmb_pool.json", '{"meta":{},"items":[]}')
        # 排行若本轮抓取为空而旧版有数据，保留旧版
        try:
            if not (json.loads(fund_rank_text).get("boards")):
                pf = ROOT / "frontend" / "data" / "fund_rank.json"
                if pf.exists() and json.loads(pf.read_text(encoding="utf-8")).get("boards"):
                    fund_rank_text = pf.read_text(encoding="utf-8")
        except Exception:
            pass

    prev_file = Path(os.environ["PREV_SNAPSHOT_FILE"]) if os.environ.get("PREV_SNAPSHOT_FILE") else (ROOT / "frontend" / "data" / "snapshot.json")
    prev = None
    if prev_file.exists():
        try:
            prev = json.loads(prev_file.read_text(encoding="utf-8"))
        except Exception:
            prev = None
    payload = merge_fallback(payload, prev)
    for _it in payload.get("instruments", []):
        if _it.get("provider") == "icbc" and _it.get("share_code") == "WFDY1D1A":
            _it["search_aliases"] = sorted(set(list(_it.get("search_aliases") or []) + ["WFDY1D1A01"]))
            _it.setdefault("meta", {})["search_aliases"] = _it["search_aliases"]

    prev_pool_file = Path(os.environ["PREV_CCB_POOL_FILE"]) if os.environ.get("PREV_CCB_POOL_FILE") else (ROOT / "frontend" / "data" / "ccb_pool.json")
    prev_pool = json.loads(prev_pool_file.read_text(encoding="utf-8")) if prev_pool_file.exists() else None
    merged_pool = merge_ccb_pool_fallback(new_ccb_pool, prev_pool)

    dist = ROOT / "dist_site"
    if dist.exists():
        shutil.rmtree(dist)
    (dist / "data").mkdir(parents=True)
    for target in (ROOT / "frontend" / "data", dist / "data"):
        target.mkdir(parents=True, exist_ok=True)
        (target / "snapshot.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        (target / "bocwm_catalog.json").write_text(catalog_text, encoding="utf-8")
        (target / "ccb_pool.json").write_text(json.dumps(merged_pool, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        (target / "fund_catalog.json").write_text(fund_catalog_text, encoding="utf-8")
        (target / "fund_rank.json").write_text(fund_rank_text, encoding="utf-8")
        (target / "cmb_pool.json").write_text(cmb_pool_text, encoding="utf-8")

    shutil.copy2(ROOT / "frontend" / "index.html", dist / "index.html")
    if (ROOT / "frontend" / "manifest.webmanifest").exists():
        shutil.copy2(ROOT / "frontend" / "manifest.webmanifest", dist / "manifest.webmanifest")
    if (ROOT / "frontend" / "sw.js").exists():
        shutil.copy2(ROOT / "frontend" / "sw.js", dist / "sw.js")
    if (ROOT / "frontend" / "icons").exists():
        shutil.copytree(ROOT / "frontend" / "icons", dist / "icons", dirs_exist_ok=True)
    shutil.copytree(ROOT / "frontend" / "css", dist / "css", dirs_exist_ok=True)
    shutil.copytree(ROOT / "frontend" / "js", dist / "js", dirs_exist_ok=True)
    (dist / ".nojekyll").write_text("", encoding="utf-8")

    build_ver = (os.environ.get("GITHUB_SHA") or "local")[:10] + "-" + datetime.datetime.now().strftime("%Y%m%d%H%M%S")
    (dist / "version.json").write_text(json.dumps({"version": build_ver, "built_at": payload.get("generated_at")}, ensure_ascii=False), encoding="utf-8")

    print(json.dumps({
        "generated_at": payload["generated_at"],
        "instrument_count": len(payload["instruments"]),
        "ccb_pool_count": len(merged_pool.get("items") or []),
        "catalog_count": len(json.loads(catalog_text)),
        "sync_summary": payload.get("sync_summary"),
        "dist": str(dist),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "--worker":
        sys.exit(worker_run(Path(sys.argv[2])))
    sys.exit(main())
