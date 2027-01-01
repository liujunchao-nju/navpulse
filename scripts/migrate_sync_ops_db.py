#!/usr/bin/env python3
"""把旧采集库中的同步账本表迁移到独立 OPS_DB，避免采集写满免费配额拖垮同步。"""
import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from deploy_cloudflare_v2 import wr
from query_cloud_d1 import d1_query

OLD_DB = "navpulse-sync-v2"
NEW_DB = "navpulse-sync-ops"
ROOT = Path(__file__).resolve().parent.parent


def q_old(sql):
    return d1_query(sql)


def q_new(sql):
    env = dict(os.environ)
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        env.pop(k, None)
    env["NO_PROXY"] = "*"
    WR = r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/wrangler_env/node_modules/wrangler/bin/wrangler.js"
    p = subprocess.run(
        ["node", WR, "d1", "execute", NEW_DB, "--remote", "--json", "--command", sql],
        env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120,
    )
    if p.returncode != 0:
        raise RuntimeError("wrangler d1 new failed: " + (p.stdout + p.stderr)[-1500:])
    out = p.stdout
    start = out.find("[")
    data = json.loads(out[start:])
    blocks = data if isinstance(data, list) else []
    res = []
    for b in blocks:
        res.append({"meta_changes": (b.get("meta") or {}).get("changes"), "results": b.get("results", [])})
    return res if len(res) > 1 else (res[0]["results"] if res else [])


def lit(v):
    if v is None:
        return "NULL"
    if isinstance(v, (int, float)):
        return str(v)
    return "'" + str(v).replace("'", "''") + "'"


def main():
    print("1. apply schema to", NEW_DB)
    out = wr("d1", "execute", NEW_DB, "--remote", "--file", str(ROOT / "pages-sync" / "schema_d1.sql"))
    print("   schema applied:", "SUCCESS" in out or "Done" in out)

    tables = {
        "syn_vaults": ["vault_id", "created_at"],
        "syn_devices": ["vault_id", "device_id", "token_hash", "label", "revoked", "created_at"],
        "syn_checkpoints": ["vault_id", "upto_seq", "payload_enc", "updated_at"],
        "syn_ops": ["vault_id", "seq", "op_id", "device_id", "entity_type", "entity_id", "kind", "hlc", "payload_enc", "created_at"],
    }
    for table, cols in tables.items():
        rows = q_old(f"SELECT {', '.join(cols)} FROM {table}")
        existing = q_new(f"SELECT COUNT(*) AS n FROM {table}")
        cur = int(existing[0]["n"]) if existing else 0
        if cur >= len(rows):
            print(f"2. {table}: new={cur} >= old={len(rows)}, skip")
            continue
        for r in rows:
            vals = ", ".join(lit(r.get(c)) for c in cols)
            q_new(f"INSERT OR IGNORE INTO {table} ({', '.join(cols)}) VALUES ({vals})")
        after = q_new(f"SELECT COUNT(*) AS n FROM {table}")
        print(f"2. {table}: old={len(rows)} new={after[0]['n'] if after else 0}")


if __name__ == "__main__":
    main()
