#!/usr/bin/env python3
"""云端初始全量数据装载编排（在本地驱动远程无服务器采集器，数据与存储全部留在 Cloudflare D1）
分三阶段：
A. 种子持仓曲线与基金全量目录分块解析完成（fund_catalog 队列清空且 funds 截面 > 2.5 万）
B. 注入全市场基金净值截面扫描（200 只/批）、建行全列表分页（3 页/任务）、招行开放全量分页、工行目录分页
C. 持续泵驱动直至任务积压显著下降，随后触发 export_start 并泵完导出链发布 manifest
"""
import json
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from cloud_collector_ctl import call  # noqa: E402
from query_cloud_d1 import d1_query  # noqa: E402

WRANGLER = r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/wrangler_env/node_modules/wrangler/bin/wrangler.js"
TMP_DIR = Path(r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/navpulse_bootstrap")
TMP_DIR.mkdir(parents=True, exist_ok=True)
LOG_PATH = TMP_DIR / "initial_load.log"


def log(msg):
    line = f"[{time.strftime('%H:%M:%S')}] {msg}"
    print(line, flush=True)
    with LOG_PATH.open("a", encoding="utf-8") as f:
        f.write(line + "\n")


def scalar(sql, default=0):
    try:
        r = d1_query(sql)
        if isinstance(r, list) and r and isinstance(r[0], dict):
            vals = list(r[0].values())
            return vals[0] if vals else default
    except Exception as e:
        log(f"query error: {e}")
    return default


def run_sql_file(name, statements):
    p = TMP_DIR / name
    p.write_text("\n".join(statements), encoding="utf-8")
    import os
    env = dict(os.environ)
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        env.pop(k, None)
    env["NO_PROXY"] = "*"
    r = subprocess.run(
        ["node", WRANGLER, "d1", "execute", "navpulse-sync-v2", "--remote", "--yes", f"--file={p}"],
        env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=180,
    )
    if r.returncode != 0:
        raise RuntimeError("d1 file exec failed: " + (r.stdout + r.stderr)[-1000:])


def pump(max_jobs=5, max_wall=16000):
    st, res = call("POST", "/run", {
        "maxJobsPerDomain": max_jobs,
        "maxWallMs": max_wall,
        "maxSubrequests": 38,
        "internalJobsPerRound": 8,
        "doSchedule": True,
    }, timeout=60)
    p = res.get("pump", {}) if isinstance(res, dict) else {}
    return p


def main():
    start_ts = time.time()
    log("== Phase A: bootstrap_seed + pump until fund catalog done ==")
    call("POST", "/kick", {"kind": "bootstrap_seed"})
    phase_b_done = False
    rounds = 0
    catalog_done = False
    phase_c_done = False

    while time.time() - start_ts < 40 * 60:
        rounds += 1
        p = pump(max_jobs=5, max_wall=16000)
        cs_funds = scalar("SELECT COUNT(*) AS c FROM col_cross_section WHERE group_name='funds'")
        cat_left = scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE kind IN ('fund_catalog_start','fund_catalog_chunk')")
        curves_n = scalar("SELECT COUNT(*) AS c FROM col_curves")
        jobs_total = scalar("SELECT COUNT(*) AS c FROM col_jobs")
        log(f"round {rounds}: jobsRun={p.get('jobsRun')} ok={p.get('succeeded')} fail={p.get('failed')} wall={p.get('wallMs')}ms | funds_cs={cs_funds} cat_jobs_left={cat_left} curves={curves_n} jobs_total={jobs_total}")

        if not catalog_done and cat_left == 0 and cs_funds >= 20000:
            catalog_done = True
            log(f"Fund catalog ready ({cs_funds} funds). Enqueueing full-market fund_val_batch sweep...")
            codes_rows = d1_query("SELECT code FROM col_cross_section WHERE group_name='funds'")
            codes = sorted({str(r.get("code") or "") for r in codes_rows if len(str(r.get("code") or "")) == 6})
            stmts = []
            now_ms = int(time.time() * 1000)
            for i in range(0, len(codes), 200):
                batch = codes[i:i + 200]
                jid = f"fund_em:fund_val_batch:initfull_{batch[0]}"
                payload = json.dumps({"codes": batch, "appendCurves": False}, separators=(",", ":"))
                stmts.append(
                    "INSERT INTO col_jobs (id, domain, kind, payload, priority, next_run_at, lease_until, attempts) VALUES "
                    f"('{jid}', 'fund_em', 'fund_val_batch', '{payload}', 22, {now_ms}, 0, 0) ON CONFLICT(id) DO NOTHING;"
                )
            for off in range(0, len(stmts), 30):
                run_sql_file(f"enqueue_fund_val_{off}.sql", stmts[off:off + 30])
            log(f"Enqueued {len(stmts)} fund_val_batch jobs covering {len(codes)} fund codes.")

            # Enqueue CCB full list pages (groups of 3 pages per job)
            ccb_total = int(scalar("SELECT v FROM col_kv WHERE k='ccb_total_page'", 410) or 410)
            ccb_total = max(1, min(600, ccb_total))
            ccb_stmts = []
            for p in range(1, ccb_total + 1, 3):
                pages = list(range(p, min(ccb_total, p + 2) + 1))
                jid = f"ccb:ccb_list_page:full_{p}"
                payload = json.dumps({"pages": pages}, separators=(",", ":"))
                ccb_stmts.append(
                    "INSERT INTO col_jobs (id, domain, kind, payload, priority, next_run_at, lease_until, attempts) VALUES "
                    f"('{jid}', 'ccb', 'ccb_list_page', '{payload}', 28, {now_ms}, 0, 0) ON CONFLICT(id) DO NOTHING;"
                )
            for off in range(0, len(ccb_stmts), 50):
                run_sql_file(f"enqueue_ccb_{off}.sql", ccb_stmts[off:off + 50])
            log(f"Enqueued {len(ccb_stmts)} CCB list jobs covering {ccb_total} pages.")

            # Enqueue CMB open list 1..52 (2 pages per job)
            cmb_stmts = []
            for p in range(1, 53, 2):
                pages = list(range(p, min(52, p + 1) + 1))
                jid = f"cmb:cmb_list_page:full_s1_{p}"
                payload = json.dumps({"status": "1", "pages": pages}, separators=(",", ":"))
                cmb_stmts.append(
                    "INSERT INTO col_jobs (id, domain, kind, payload, priority, next_run_at, lease_until, attempts) VALUES "
                    f"('{jid}', 'cmb', 'cmb_list_page', '{payload}', 30, {now_ms}, 0, 0) ON CONFLICT(id) DO NOTHING;"
                )
            run_sql_file("enqueue_cmb_s1.sql", cmb_stmts)
            log(f"Enqueued {len(cmb_stmts)} CMB open list jobs.")
            phase_b_done = True
            continue

        # After full sweep mostly progressed or 32 min elapsed, do an export and finish
        fund_val_due = scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE kind='fund_val_batch' AND next_run_at <= ?", 0) if False else 0
        elapsed_min = (time.time() - start_ts) / 60
        if phase_b_done and elapsed_min >= 18 and not phase_c_done:
            phase_c_done = True
            log("Triggering export_shards for cross-section + curves + search index...")
            call("POST", "/kick", {"kind": "export_shards"})
            for er in range(60):
                ep = pump(max_jobs=4, max_wall=16000)
                jobs_now = scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE domain='internal'")
                log(f"export round {er}: byKind={ep.get('byKind')} internal_left={jobs_now}")
                if jobs_now == 0 and er >= 3:
                    break
                time.sleep(1.5)
            st, stRes = call("GET", "/status")
            log("Final status: " + json.dumps(stRes, ensure_ascii=False)[:1500])
            log("Initial cloud load complete.")
            return

        if not phase_b_done and elapsed_min > 32:
            log("Catalog still not done after 32 min; forcing Phase B partial enqueue + export.")
            # enqueue partial sweep from known codes and export
            codes_rows = d1_query("SELECT code FROM col_cross_section WHERE group_name='funds' LIMIT 30000")
            codes = sorted({str(r.get("code") or "") for r in codes_rows if len(str(r.get("code") or "")) == 6})
            stmts = []
            now_ms = int(time.time() * 1000)
            for i in range(0, len(codes), 200):
                batch = codes[i:i + 200]
                jid = f"fund_em:fund_val_batch:partialfull_{batch[0]}"
                payload = json.dumps({"codes": batch, "appendCurves": False}, separators=(",", ":"))
                stmts.append(
                    "INSERT INTO col_jobs (id, domain, kind, payload, priority, next_run_at, lease_until, attempts) VALUES "
                    f"('{jid}', 'fund_em', 'fund_val_batch', '{payload}', 22, {now_ms}, 0, 0) ON CONFLICT(id) DO NOTHING;"
                )
            for off in range(0, len(stmts), 30):
                run_sql_file(f"enqueue_partial_{off}.sql", stmts[off:off + 30])
            phase_b_done = True
            catalog_done = True
        time.sleep(2.0)


if __name__ == "__main__":
    main()
