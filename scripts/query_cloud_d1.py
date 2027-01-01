#!/usr/bin/env python3
import json
import os
import subprocess
import sys

WRANGLER = r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/wrangler_env/node_modules/wrangler/bin/wrangler.js"


def d1_query(sql):
    env = dict(os.environ)
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        env.pop(k, None)
    env["NO_PROXY"] = "*"
    p = subprocess.run(
        ["node", WRANGLER, "d1", "execute", "navpulse-sync-v2", "--remote", "--json", "--command", sql],
        env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120,
    )
    if p.returncode != 0:
        raise RuntimeError("wrangler d1 failed: " + (p.stdout + p.stderr)[-1500:])
    out = p.stdout
    start = out.find("[")
    data = json.loads(out[start:])
    if not isinstance(data, list):
        return []
    res = []
    for block in data:
        res.append({"meta_changes": (block.get("meta") or {}).get("changes"), "results": block.get("results", [])})
    return res if len(res) > 1 else (res[0]["results"] if res else [])


if __name__ == "__main__":
    sql = sys.argv[1]
    print(json.dumps(d1_query(sql), ensure_ascii=False, indent=2)[:8000])
