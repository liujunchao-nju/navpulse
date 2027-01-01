#!/usr/bin/env python3
"""把本地构建的银行全量覆盖分片与待回写 D1 分块上传到 Cloudflare KV（免费 1000 写/天额度内）"""
import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(r"D:/workbuddy/2027-01-01-11-16-05")
WRANGLER = r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/wrangler_env/node_modules/wrangler/bin/wrangler.js"
KV_NS = "8995787ef7c0425886c2855d2add96c6"
OUT = Path(r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/bank_collect/out")
ORIGIN = "https://navpulse-sync-web.pages.dev"


def run_bulk(file_path, label):
    env = dict(os.environ)
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        env.pop(k, None)
    env["NO_PROXY"] = "*"
    t0 = time.time()
    r = subprocess.run(
        ["node", WRANGLER, "kv", "bulk", "put", str(file_path), "--namespace-id=" + KV_NS, "--remote"],
        env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300,
    )
    out = (r.stdout or "") + ("\n" + r.stderr if r.stderr else "")
    print(f"[{label}] rc={r.returncode} elapsed={time.time()-t0:.1f}s\n{out[-1200:]}", flush=True)
    if r.returncode != 0:
        raise RuntimeError(f"kv bulk put failed for {label}: {out[-1200:]}")


def main():
    overlay = OUT / "overlay_kv_bulk.json"
    pending = OUT / "pending_kv_bulk.json"
    ov = json.loads(overlay.read_text(encoding="utf-8"))
    pd = json.loads(pending.read_text(encoding="utf-8"))
    total = len(ov) + len(pd)
    print(f"overlay keys={len(ov)} pending keys={len(pd)} total_kv_writes={total} (free limit 1000/day)")
    if total > 950:
        raise SystemExit(f"KV write budget exceeded risk: {total}")
    if "--dry" in sys.argv:
        print("dry run only")
        return
    run_bulk(overlay, "overlay")
    # 覆盖层上传后立即验证 manifest 在线可见
    op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    m = None
    for attempt in range(6):
        try:
            req = urllib.request.Request(ORIGIN + "/shards/manifest.json?t=" + str(int(time.time())), headers={"User-Agent": "Mozilla/5.0 Chrome/131.0", "Cache-Control": "no-cache"})
            with op.open(req, timeout=20) as r:
                m = json.loads(r.read().decode("utf-8"))
            src = r.headers.get("X-Shard-Source")
            print("manifest online:", m.get("version"), "source=", src, "ccb=", m["cross_section"]["ccb"]["count"], "icbc=", m["cross_section"]["icbc"]["count"])
            break
        except Exception as e:
            print("verify retry:", e)
            time.sleep(2)
    if not m:
        raise SystemExit("manifest overlay not visible online after upload")
    run_bulk(pending, "pending_import")
    print("KV overlay + pending D1 import chunks uploaded successfully.")


if __name__ == "__main__":
    main()
