#!/usr/bin/env python3
"""通过已部署的 Pages /collector-api 安全触发和管理采集 Worker（带 X-Admin-Token）"""
import json
import sys
import time
import urllib.request
import urllib.error
from pathlib import Path

ORIGIN = "https://navpulse-sync-web.pages.dev"
SECRETS_PATH = Path(r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/navpulse_v2_deploy_secrets.json")


def admin_token():
    return json.loads(SECRETS_PATH.read_text(encoding="utf-8"))["admin_token"]


def call(method, subpath, body=None, timeout=90):
    url = ORIGIN + "/collector-api/collector" + subpath
    h = {
        "User-Agent": "Mozilla/5.0",
        "X-Admin-Token": admin_token(),
        "Content-Type": "application/json",
    }
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"raw": raw[:300]}
    except Exception as e:
        return -1, {"error": str(e)}


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "status"
    if cmd == "kick":
        body = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {"kind": "bootstrap_seed"}
        print(call("POST", "/kick", body))
    elif cmd == "run":
        body = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
        st, res = call("POST", "/run", body, timeout=100)
        p = res.get("pump", {}) if isinstance(res, dict) else {}
        brief = {k: p.get(k) for k in ("jobsRun", "succeeded", "failed", "retried", "circuitDeferred", "wallMs", "approxCpuMs", "byKind", "sched")} if p else res
        print(st, json.dumps(brief, ensure_ascii=False)[:1500])
    elif cmd == "status":
        st, res = call("GET", "/status")
        print(st, json.dumps(res, ensure_ascii=False)[:2000])
