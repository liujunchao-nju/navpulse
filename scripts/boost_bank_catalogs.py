#!/usr/bin/env python3
"""补充注入工行全量目录页任务并泵驱动银行截面扩容与新一轮干净分片导出"""
import json
import subprocess
import time
from pathlib import Path

import sys
sys.path.insert(0, str(Path(__file__).parent))
from cloud_collector_ctl import call  # noqa: E402
from query_cloud_d1 import d1_query  # noqa: E402

WRANGLER = r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/wrangler_env/node_modules/wrangler/bin/wrangler.js"
TMP_DIR = Path(r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/navpulse_bootstrap")
TMP_DIR.mkdir(parents=True, exist_ok=True)
LOG = TMP_DIR / "boost_catalogs.log"


def log(m):
    s = f"[{time.strftime('%H:%M:%S')}] {m}"
    print(s, flush=True)
    with LOG.open("a", encoding="utf-8") as f:
        f.write(s + "\n")


def run_sql_file(name, stmts):
    p = TMP_DIR / name
    p.write_text("\n".join(stmts), encoding="utf-8")
    import os
    env = dict(os.environ)
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY"):
        env.pop(k, None)
    env["NO_PROXY"] = "*"
    subprocess.run(["node", WRANGLER, "d1", "execute", "navpulse-sync-v2", "--remote", "--yes", f"--file={p}"], env=env, check=True, capture_output=True, timeout=180)


def scalar(sql):
    r = d1_query(sql)
    if isinstance(r, list) and r and isinstance(r[0], dict):
        return list(r[0].values())[0]
    return 0


def main():
    now_ms = int(time.time() * 1000)
    stmts = []
    for p in range(1, 227):
        jid = f"icbc:icbc_list_page:boost_p{p}"
        payload = json.dumps({"page": p}, separators=(",", ":"))
        stmts.append(
            "INSERT INTO col_jobs (id, domain, kind, payload, priority, next_run_at, lease_until, attempts) VALUES "
            f"('{jid}', 'icbc', 'icbc_list_page', '{payload}', 24, {now_ms}, 0, 0) ON CONFLICT(id) DO NOTHING;"
        )
    run_sql_file("enqueue_icbc_boost.sql", stmts)
    log("Enqueued ICBC list pages 1..226")

    start = time.time()
    rnd = 0
    while time.time() - start < 13 * 60:
        rnd += 1
        st, res = call("POST", "/run", {"maxJobsPerDomain": 6, "maxWallMs": 16000, "maxSubrequests": 34, "internalJobsPerRound": 4}, timeout=60)
        p = res.get("pump", {}) if isinstance(res, dict) else {}
        icbc_n = scalar("SELECT COUNT(*) AS c FROM col_cross_section WHERE group_name='icbc'")
        ccb_n = scalar("SELECT COUNT(*) AS c FROM col_cross_section WHERE group_name='ccb'")
        cmb_n = scalar("SELECT COUNT(*) AS c FROM col_cross_section WHERE group_name='cmb'")
        left = scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE kind IN ('icbc_list_page','ccb_list_page','cmb_list_page')")
        log(f"round {rnd}: run={p.get('jobsRun')} ok={p.get('succeeded')} fail={p.get('failed')} | icbc={icbc_n} ccb={ccb_n} cmb={cmb_n} bank_list_jobs_left={left}")
        time.sleep(2)

    log("Triggering post-fix export_shards...")
    call("POST", "/kick", {"kind": "export_shards"})
    for er in range(40):
        st, res = call("POST", "/run", {"maxJobsPerDomain": 3, "maxWallMs": 16000, "maxSubrequests": 34, "internalJobsPerRound": 8}, timeout=60)
        p = res.get("pump", {}) if isinstance(res, dict) else {}
        internal_left = scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE domain='internal'")
        log(f"export pump {er}: byKind={p.get('byKind')} internal_left={internal_left}")
        if internal_left == 0 and er >= 3:
            break
        time.sleep(2)
    log("Boost + fresh export done.")


if __name__ == "__main__":
    main()
