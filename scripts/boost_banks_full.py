#!/usr/bin/env python3
"""建行/工行在售全量补齐编排：
1. 清空并重建工行个人零售目录（saleTarget 2/3/5/6，共约 6416 只，129 页）
2. 审计建行全量 410 页（每任务 3 页）
3. 为工行全部零售产品逐只回填最新净值/万份收益/在售状态（quoteOnly）
4. 补齐建行缺失报价产品（ccb_curve）并最终导出新分片
本地仅做 HTTP 编排与 D1 SQL 注入，所有实际请求与存储均留在 Cloudflare 免费资源内。
"""
import concurrent.futures
import json
import os
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from cloud_collector_ctl import call as _single_call  # noqa: E402
from query_cloud_d1 import d1_query  # noqa: E402

ROOT = Path(r"D:/workbuddy/2027-01-01-11-16-05")
WRANGLER = r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/wrangler_env/node_modules/wrangler/bin/wrangler.js"
ORIGIN = "https://navpulse-sync-web.pages.dev"
TMP_DIR = Path(r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/navpulse_bootstrap")
TMP_DIR.mkdir(parents=True, exist_ok=True)
LOG_PATH = TMP_DIR / "boost_banks_full.log"
SECRETS_PATH = Path(r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/navpulse_v2_deploy_secrets.json")
ADMIN = json.loads(SECRETS_PATH.read_text(encoding="utf-8"))["admin_token"]

_log_lock = threading.Lock()


def log(msg):
    line = f"[{time.strftime('%H:%M:%S')}] {msg}"
    with _log_lock:
        print(line, flush=True)
        with LOG_PATH.open("a", encoding="utf-8") as f:
            f.write(line + "\n")


def call(method, path, body=None, timeout=80):
    url = ORIGIN + "/collector-api/collector" + path
    h = {"User-Agent": "Mozilla/5.0 Chrome/131.0", "X-Admin-Token": ADMIN, "Content-Type": "application/json"}
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout) as r:
            txt = r.read().decode("utf-8", errors="replace")
            try:
                return r.status, json.loads(txt)
            except Exception:
                return r.status, {"raw": txt[:200]}
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        return e.code, {"error": raw[:200]}
    except Exception as e:
        return -1, {"error": str(e)}


def scalar(sql, default=0):
    try:
        r = d1_query(sql)
        if isinstance(r, list) and r and isinstance(r[0], dict):
            vals = list(r[0].values())
            return vals[0] if vals else default
    except Exception as e:
        log(f"query error: {e}")
    return default


def run_sql_file(name, stmts):
    p = TMP_DIR / name
    p.write_text("\n".join(stmts), encoding="utf-8")
    env = dict(os.environ)
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        env.pop(k, None)
    env["NO_PROXY"] = "*"
    r = subprocess.run(
        ["node", WRANGLER, "d1", "execute", "navpulse-sync-v2", "--remote", "--yes", f"--file={p}"],
        env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=240,
    )
    if r.returncode != 0:
        raise RuntimeError("d1 file exec failed: " + (r.stdout + r.stderr)[-800:])


def enqueue_jobs(jobs, prefix):
    now_ms = int(time.time() * 1000)
    stmts = []
    for (jid, domain, kind, payload, priority) in jobs:
        pj = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).replace("'", "''")
        js = jid.replace("'", "''")
        stmts.append(
            "INSERT INTO col_jobs (id, domain, kind, payload, priority, next_run_at, lease_until, attempts) VALUES "
            f"('{js}', '{domain}', '{kind}', '{pj}', {priority}, {now_ms}, 0, 0) ON CONFLICT(id) DO NOTHING;"
        )
    for i in range(0, len(stmts), 150):
        run_sql_file(f"{prefix}_{i}.sql", stmts[i:i + 150])


stop_event = threading.Event()
pump_stat = {"calls": 0, "ok": 0, "err": 0, "jobs": 0}
pump_lock = threading.Lock()


def pump_worker(worker_id, max_jobs_per_domain, max_wall_ms):
    while not stop_event.is_set():
        st, res = call("POST", "/run", {
            "doSchedule": False,
            "maxJobsPerDomain": max_jobs_per_domain,
            "maxWallMs": max_wall_ms,
            "maxSubrequests": 36,
            "internalJobsPerRound": 3,
        }, timeout=75)
        p = res.get("pump", {}) if isinstance(res, dict) else {}
        with pump_lock:
            pump_stat["calls"] += 1
            if st == 200 and p:
                pump_stat["ok"] += 1
                pump_stat["jobs"] += int(p.get("jobsRun") or 0)
            else:
                pump_stat["err"] += 1
                if pump_stat["err"] <= 8 or pump_stat["err"] % 20 == 0:
                    log(f"pump#{worker_id} error st={st} res={str(res)[:160]}")
        if st != 200 or not p:
            time.sleep(2.0)


def main():
    log("== 准备阶段：清理旧任务与旧工行截面 ==")
    # 取消旧的银行目录任务（避免与全量重建重复）
    for sql in [
        "DELETE FROM col_jobs WHERE kind='icbc_list_page' OR kind='ccb_list_page' OR kind='icbc_quote' OR kind='ccb_curve';",
        "DELETE FROM col_cross_section WHERE group_name='icbc';",
        "DELETE FROM col_curves WHERE provider_key LIKE 'icbc:%' AND provider_key NOT IN ('icbc:120034GH','icbc:132091N','icbc:21GS2637','icbc:21GS2638','icbc:WFDY1D1A');",
    ]:
        try:
            d1_query(sql)
        except Exception as e:
            log(f"cleanup warn: {e}")
    log("old icbc rows deleted; enqueuing retail catalog + CCB audit...")

    # 注意：不删除已有持仓的工行/建行曲线与种子曲线；工行目录 6416 只 -> 129 页
    icbc_jobs = []
    for p in range(1, 130):
        icbc_jobs.append((f"icbc:icbc_list_page:r2_p{p}", "icbc", "icbc_list_page",
                          {"page": p, "saleTarget": "2,3,5,6", "retailOnly": True, "pageSize": 50, "recordPages": True}, 15))
    enqueue_jobs(icbc_jobs, "enq_icbc_retail")
    log(f"enqueued {len(icbc_jobs)} ICBC retail catalog jobs (6,416 products / 129 pages)")

    ccb_jobs = []
    for p in range(1, 411, 3):
        pages = [x for x in (p, p + 1, p + 2) if x <= 410]
        ccb_jobs.append((f"ccb:ccb_list_page:r2_p{p}", "ccb", "ccb_list_page", {"pages": pages, "knownTotalPage": 410}, 15))
    enqueue_jobs(ccb_jobs, "enq_ccb_audit")
    log(f"enqueued {len(ccb_jobs)} CCB full audit jobs (410 pages)")

    # 启动并发泵线程（贯穿全流程）
    threads = []
    for i in range(5):
        t = threading.Thread(target=pump_worker, args=(i, 10, 32000), daemon=True)
        t.start()
        threads.append(t)

    phase_b_started = False
    ccb_fix_started = False
    export_kick_ts = 0.0
    last_log = 0.0
    start = time.time()
    total_budget = 110 * 60

    while time.time() - start < total_budget:
        now = time.time()
        icbc_cat_left = scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE kind='icbc_list_page'")
        icbc_quote_left = scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE kind='icbc_quote'")
        ccb_left = scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE kind='ccb_list_page'")
        internal_left = scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE domain='internal'")

        if not phase_b_started and icbc_cat_left == 0:
            phase_b_started = True
            time.sleep(1.5)
            icbc_n = scalar("SELECT COUNT(*) AS c FROM col_cross_section WHERE group_name='icbc'")
            log(f"ICBC retail catalog finished: cross_section icbc={icbc_n}; enqueueing quote-only jobs for all...")
            rows = d1_query("SELECT code, provider_key FROM col_cross_section WHERE group_name='icbc' ORDER BY provider_key")
            codes = [str(r.get("code") or (str(r.get("provider_key") or "").split(":")[-1])) for r in (rows if isinstance(rows, list) else [])]
            codes = sorted({c for c in codes if c})
            qjobs = [(f"icbc:icbc_quote:init_{c}", "icbc", "icbc_quote", {"code": c, "quoteOnly": True, "pageSize": 1}, 20) for c in codes]
            enqueue_jobs(qjobs, "enq_icbc_quotes")
            log(f"enqueued {len(qjobs)} ICBC quote-only jobs")
            continue

        if phase_b_started and not ccb_fix_started and icbc_quote_left == 0 and ccb_left == 0:
            # 建行缺报价修复
            missing = d1_query("SELECT code FROM col_cross_section WHERE group_name='ccb' AND json_extract(item_json,'$[6]') IS NULL AND json_extract(item_json,'$[7]') IS NULL")
            m_codes = sorted({str(r.get("code") or "") for r in (missing if isinstance(missing, list) else []) if r.get("code")})
            log(f"CCB audit & ICBC quotes done; CCB missing-quote items={len(m_codes)}: {m_codes[:10]}")
            if m_codes:
                fjobs = [(f"ccb:ccb_curve:fix_{c}", "ccb", "ccb_curve", {"code": c, "full": True}, 18) for c in m_codes]
                enqueue_jobs(fjobs, "enq_ccb_fix")
            else:
                ccb_fix_started = True
                log("No CCB missing-quote products; proceeding to export")
                call("POST", "/kick", {"kind": "export_shards"})
                export_kick_ts = now

        if phase_b_started and not ccb_fix_started:
            # 等待补抓任务完成（若已入队）
            ccb_curve_left = scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE kind='ccb_curve' AND id LIKE 'ccb:ccb_curve:fix_%'")
            if ccb_curve_left == 0 and scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE id LIKE 'ccb:ccb_curve:fix_%'") == 0:
                icbc_still_quotes = scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE kind='icbc_quote'")
                if icbc_still_quotes == 0 and ccb_left == 0 and scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE id LIKE 'ccb:ccb_curve:fix_%'") == 0 and scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE kind='ccb_curve'") == 0:
                    # 确认是否曾经入队 fix 或 missing为空
                    ccb_fix_started = True
                    log("CCB fix phase complete; triggering export_shards")
                    call("POST", "/kick", {"kind": "export_shards"})
                    export_kick_ts = now

        if now - last_log >= 20:
            last_log = now
            icbc_n = scalar("SELECT COUNT(*) AS c FROM col_cross_section WHERE group_name='icbc'")
            icbc_q = scalar("SELECT COUNT(*) AS c FROM col_cross_section WHERE group_name='icbc' AND json_extract(item_json,'$[5]') IS NOT NULL AND json_extract(item_json,'$[5]') != ''")
            icbc_open = scalar("SELECT COUNT(*) AS c FROM col_cross_section WHERE group_name='icbc' AND json_extract(item_json,'$[10]')='open'")
            ccb_n = scalar("SELECT COUNT(*) AS c FROM col_cross_section WHERE group_name='ccb'")
            ccb_open = scalar("SELECT COUNT(*) AS c FROM col_cross_section WHERE group_name='ccb' AND json_extract(item_json,'$[10]')='open'")
            failed_jobs = scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE attempts > 0")
            log(f"progress: icbc_cat_left={icbc_cat_left} ccbt_left={ccb_left} quote_left={icbc_quote_left} | icbc n={icbc_n} quoted={icbc_q} open={icbc_open} | ccb n={ccb_n} open={ccb_open} | failed_jobs={failed_jobs} internal_left={internal_left} | pumps ok={pump_stat['ok']} err={pump_stat['err']} jobs={pump_stat['jobs']}")

        # 导出完成判定
        if export_kick_ts and internal_left == 0 and scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE domain='internal'") == 0 and scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE kind IN ('export_cs_group','export_curves_batch','rebuild_search','publish_manifest')") == 0:
            # 等 5s 确认 manifest 更新
            time.sleep(4)
            if scalar("SELECT COUNT(*) AS c FROM col_jobs WHERE domain='internal'") == 0:
                log("export chain complete; finishing.")
                break
        time.sleep(8)

    stop_event.set()
    for t in threads:
        t.join(timeout=3)
    # 汇总
    try:
        st, status = call("GET", "/status")
        log("final status: " + json.dumps(status, ensure_ascii=False)[:1200])
    except Exception as e:
        log(f"status err {e}")
    icbc_stats = d1_query("SELECT COUNT(*) AS n, SUM(CASE WHEN json_extract(item_json,'$[5]') NOT IN ('', NULL) THEN 1 ELSE 0 END) AS quoted, SUM(CASE WHEN json_extract(item_json,'$[10]')='open' THEN 1 ELSE 0 END) AS open, SUM(CASE WHEN json_extract(item_json,'$[4]')='income' THEN 1 ELSE 0 END) AS income FROM col_cross_section WHERE group_name='icbc'")
    ccb_stats = d1_query("SELECT COUNT(*) AS n, SUM(CASE WHEN json_extract(item_json,'$[5]') NOT IN ('', NULL) THEN 1 ELSE 0 END) AS quoted, SUM(CASE WHEN json_extract(item_json,'$[10]')='open' THEN 1 ELSE 0 END) AS open, SUM(CASE WHEN json_extract(item_json,'$[4]')='income' THEN 1 ELSE 0 END) AS income FROM col_cross_section WHERE group_name='ccb'")
    log("ICBC final stats: " + json.dumps(icbc_stats, ensure_ascii=False))
    log("CCB final stats: " + json.dumps(ccb_stats, ensure_ascii=False))
    log("boost_banks_full finished.")


if __name__ == "__main__":
    main()
