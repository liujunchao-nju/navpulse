"""生成免费静态托管发布包（dist_site/）。

- 子进程干净环境拉取公开观察池数据，绝不读取或打包用户本机 data/navpulse.db；
- 抓取失败的品种回退合并上次公开快照序列并标 fallback_from_previous（页面显示真实净值归属日）；
- 输出纯静态目录：index.html + css/js/vendor + data/snapshot.json + data/bocwm_catalog.json + .nojekyll。
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# 公开观察池（公开代码仅作功能演示，非投资推荐）
PUBLIC_BOCWM_CODES = [
    "LXTT54A",  # 中银现金管理（万份收益）实测代码
    "WFGPJAY7DCYQA", "WFGPJAY14DCYQA", "WFCZRK02A", "CYQESGYX14DA",
    "CYQWFXYJX30D06A", "CYQWFCZ90D02A", "CYQESGYX90DA",
]
PUBLIC_ETF_SECIDS = ["sh510300", "sh588000"]
PUBLIC_FUND_CODES = ["000198", "110022"]


def worker_run(out_dir: Path) -> int:
    """子进程入口：此处首次 import app，数据库 URL 已指向临时目录。"""
    sys.path.insert(0, str(ROOT))
    from app.db import init_db, SessionLocal
    from app.services import sync as sy

    init_db()
    session = SessionLocal()
    try:
        print("[snapshot] syncing public funds...", flush=True)
        r_fund = sy.sync_funds_batch(session, PUBLIC_FUND_CODES, pages=2, watch=True, tenant_id=1)
        print(f"[snapshot] funds ok={r_fund['succeeded']} fail={r_fund['failed']}", flush=True)
        print("[snapshot] syncing BOCWM public pool...", flush=True)
        r_boc = sy.sync_bocwm_batch(session, PUBLIC_BOCWM_CODES, pages=1, tenant_id=1)
        print(f"[snapshot] bocwm ok={r_boc['succeeded']} fail={r_boc['failed']}", flush=True)
        print("[snapshot] syncing ETF quotes...", flush=True)
        sy.sync_quotes_batch(session, PUBLIC_ETF_SECIDS, create_missing=True, asset_type="etf", tenant_id=1)
        repo_data = {}
        try:
            repo_data = sy.sync_repo_rates(session, tenant_id=1)
        except Exception as exc:
            print(f"[snapshot] repo rates warning: {exc}", flush=True)
        payload, catalog = sy.build_public_snapshot(session, include_catalog_limit=6275)
        payload["repo_rates"] = repo_data
        payload["sync_summary"] = {
            "funds": {"ok": r_fund["succeeded"], "fail": r_fund["failed"]},
            "bank_wealth": {"ok": r_boc["succeeded"], "fail": r_boc["failed"]},
        }
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "snapshot.json").write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        if catalog:
            (out_dir / "bocwm_catalog.json").write_text(json.dumps(catalog, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        return 0
    finally:
        session.close()


def merge_fallback(payload: dict, prev: dict | None) -> dict:
    if not prev:
        return payload
    cur_ok_keys = {it.get("provider_key") for it in payload.get("instruments", []) if it.get("series")}
    added = 0
    for it in prev.get("instruments", []):
        pk = it.get("provider_key")
        if pk and pk not in cur_ok_keys and it.get("series"):
            it["fallback_from_previous"] = True
            payload["instruments"].append(it)
            added += 1
    if added:
        payload["fallback_note"] = f"{added} 个品种本次抓取未成功，已回退保留上次公开快照（请以卡片上的净值归属日为准）"
    if (not payload.get("repo_rates") or not payload["repo_rates"].get("items")) and prev.get("repo_rates"):
        rr = prev["repo_rates"]
        rr["stale_cache"] = True
        payload["repo_rates"] = rr
    return payload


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
            cwd=str(ROOT), env=env, timeout=300,
        )
        if proc.returncode != 0 or not (out_json / "snapshot.json").exists():
            print("ERROR: snapshot worker failed", file=sys.stderr)
            return 2
        payload = json.loads((out_json / "snapshot.json").read_text(encoding="utf-8"))
        catalog_file = out_json / "bocwm_catalog.json"
        catalog_text = catalog_file.read_text(encoding="utf-8") if catalog_file.exists() else "[]"

    prev_file = ROOT / "frontend" / "data" / "snapshot.json"
    prev = None
    if prev_file.exists():
        try:
            prev = json.loads(prev_file.read_text(encoding="utf-8"))
        except Exception:
            prev = None
    payload = merge_fallback(payload, prev)

    dist = ROOT / "dist_site"
    if dist.exists():
        shutil.rmtree(dist)
    (dist / "data").mkdir(parents=True)
    for target in (ROOT / "frontend" / "data", dist / "data"):
        target.mkdir(parents=True, exist_ok=True)
        (target / "snapshot.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        (target / "bocwm_catalog.json").write_text(catalog_text, encoding="utf-8")

    shutil.copy2(ROOT / "frontend" / "index.html", dist / "index.html")
    shutil.copytree(ROOT / "frontend" / "css", dist / "css", dirs_exist_ok=True)
    shutil.copytree(ROOT / "frontend" / "js", dist / "js", dirs_exist_ok=True)
    (dist / ".nojekyll").write_text("", encoding="utf-8")

    print(json.dumps({
        "generated_at": payload["generated_at"],
        "instrument_count": len(payload["instruments"]),
        "catalog_count": len(json.loads(catalog_text)),
        "sync_summary": payload.get("sync_summary"),
        "dist": str(dist),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "--worker":
        sys.exit(worker_run(Path(sys.argv[2])))
    sys.exit(main())
