#!/usr/bin/env python3
"""通过临时 Cloudflare 边缘探测函数直连建行/工行公开接口，采集建行全量 8,199 只与工行个人零售全量目录+最新净值。
全程不写 D1（D1 当日免费写配额已满），原始结果落盘本地供构建分片与 KV 覆盖层发布。"""
import concurrent.futures
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

PROBE = "https://navpulse-sync-web.pages.dev/_tmp_probe"
SECRETS_PATH = Path(r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/navpulse_v2_deploy_secrets.json")
ADMIN = json.loads(SECRETS_PATH.read_text(encoding="utf-8"))["admin_token"]
DATA_DIR = Path(r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/bank_collect")
DATA_DIR.mkdir(parents=True, exist_ok=True)
LOG_PATH = DATA_DIR / "collect.log"

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
ICBC_HEADERS = {"Content-Type": "application/json", "Origin": "https://www.icbc.com.cn", "Referer": "https://www.icbc.com.cn/webpage/finance/disclosure/", "User-Agent": UA}
CCB_HEADERS = {
    "Accept": "application/json, text/javascript, */*; q=0.01",
    "X-Requested-With": "XMLHttpRequest",
    "Referer": "https://sinfo.ccb.com/cn/finance/products/net_value/list.html",
    "User-Agent": UA,
}
MANAGER_MAP = {
    "GY": "工银理财", "ZY1": "招银理财", "Y3": "中银理财", "Y05": "兴银理财", "YZX": "信银理财",
    "PAWM": "平安理财", "Y88": "交银理财", "PWM": "中邮理财", "EW": "光大理财", "GW": "高盛工银理财",
    "Y04": "苏银理财", "MS": "民生理财", "PY8": "浦银理财",
}
RETAIL_TARGETS = {"2", "3", "5", "6"}

_log_lock = threading.Lock()


def log(msg):
    line = f"[{time.strftime('%H:%M:%S')}] {msg}"
    with _log_lock:
        print(line, flush=True)
        with LOG_PATH.open("a", encoding="utf-8") as f:
            f.write(line + "\n")


def probe(payload, timeout=70):
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(PROBE, data=body, method="POST", headers={
        "Content-Type": "application/json", "X-Admin-Token": ADMIN, "User-Agent": UA,
    })
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for attempt in range(3):
        try:
            with opener.open(req, timeout=timeout) as r:
                return json.loads(r.read().decode("utf-8"))
        except Exception as e:
            if attempt == 2:
                return {"error": str(e), "results": []}
            time.sleep(1.5 * (attempt + 1))


def atomic_write(path: Path, obj):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, path)


def parse_ccb_page(body):
    d = json.loads(body)
    if str(d.get("SUCCESS")).lower() != "true":
        raise ValueError("ccb not success")
    return {
        "total": int(d.get("TOTAL_REC") or 0),
        "totalPage": int(d.get("TOTAL_PAGE") or 0),
        "rows": d.get("PROD_MARKET_LIST") or [],
    }


def collect_ccb():
    pages_path = DATA_DIR / "ccb_pages.json"
    pages = {}
    if pages_path.exists():
        try:
            pages = json.loads(pages_path.read_text(encoding="utf-8"))
        except Exception:
            pages = {}
    log(f"CCB collect start: already have {len(pages)} pages")
    page = 1
    total_pages = 410
    total_rec = 0
    t0 = time.time()
    while page <= total_pages:
        todo = [p for p in range(page, min(total_pages, page + 3) + 1) if str(p) not in pages]
        if not todo:
            page += 4
            continue
        reqs = []
        for p in todo:
            url = f"https://sinfo.ccb.com/tran/WCCMainPlatV5?CCB_IBSVersion=V5&SERVLET_NAME=WCCMainPlatV5&TXCODE=NLC165&Rs_MtdCd=1&REC_IN_PAGE=20&PAGE_JUMP={p}"
            reqs.append({"url": url, "method": "GET", "headers": CCB_HEADERS, "maxLen": 120000, "timeoutMs": 18000})
        res = probe({"requestList": reqs, "parallel": False, "delayMs": 2300, "maxMs": 50000}, timeout=80)
        # 批次间同样保持 >=2.3s 间隔，避免批次边界请求过密触发建行节流
        time.sleep(2.3)
        results = res.get("results") or []
        any_ok = False
        for item in results:
            idx = item.get("idx", -1)
            p = todo[idx] if 0 <= idx < len(todo) else None
            if p is None:
                continue
            st = item.get("status")
            body = item.get("body") or ""
            if st == 200 and body:
                try:
                    parsed = parse_ccb_page(body)
                    pages[str(p)] = parsed
                    total_rec = max(total_rec, parsed["total"])
                    if parsed["totalPage"]:
                        total_pages = parsed["totalPage"]
                    any_ok = True
                    continue
                except Exception as e:
                    log(f"CCB page {p} parse error: {e}; body head={body[:80]!r}")
            log(f"CCB page {p} fetch failed status={st} err={item.get('error')} body={body[:60]!r}")
            if st in (403, 412, 429):
                time.sleep(12)
        if any_ok:
            atomic_write(pages_path, pages)
        else:
            time.sleep(10)
        done = len([k for k in pages if int(k) <= total_pages])
        if done % 20 < 5 or done >= total_pages:
            elapsed = time.time() - t0
            log(f"CCB pages {done}/{total_pages} total_rec={total_rec} rows_so_far={sum(len(v.get('rows') or []) for v in pages.values())} elapsed={elapsed:.0f}s")
        if len([p for p in range(1, total_pages + 1) if str(p) not in pages]) == 0:
            break
        # advance to first missing page
        missing = [p for p in range(1, total_pages + 1) if str(p) not in pages]
        page = missing[0] if missing else total_pages + 1
    atomic_write(pages_path, pages)
    log(f"CCB collect DONE: pages={len(pages)} total_rec={total_rec}")
    return pages


def collect_icbc_catalog():
    cat_path = DATA_DIR / "icbc_catalog.json"
    catalog = {}
    if cat_path.exists():
        try:
            catalog = json.loads(cat_path.read_text(encoding="utf-8"))
        except Exception:
            catalog = {}
    log(f"ICBC catalog start: already {len(catalog)} codes")
    total_pages = 129
    t0 = time.time()
    pages_done = set()
    # 先探测第一页拿到实际 pages/total
    def make_req(p):
        return {
            "url": "https://papi.icbc.com.cn/finance/deposit/general/productList", "method": "POST", "headers": ICBC_HEADERS,
            "body": {"saleTarget": "2,3,5,6", "prodIdOrName": "", "zoneNo": "0000", "pageIndex": p, "pageSize": 50, "enroFrid": ""},
            "maxLen": 120000, "timeoutMs": 10000,
        }

    def ingest(body):
        d = json.loads(body)
        if d.get("code") != 0:
            raise ValueError("icbc code !=0")
        data = d.get("data") or {}
        cnt = 0
        for r in (data.get("list") or []):
            pid = str(r.get("prodId") or "").strip()
            st = str(r.get("saleTarget") or "").strip()
            if not pid or st not in RETAIL_TARGETS:
                continue
            old = catalog.get(pid)
            if old is None:
                enro = str(r.get("enroFrid") or "").strip()
                catalog[pid] = {
                    "code": pid,
                    "name": str(r.get("prodName") or r.get("sysTitle") or pid).strip() or pid,
                    "enroFrid": enro,
                    "mgr": MANAGER_MAP.get(enro) or (f"机构代码{enro}" if enro else "工银理财"),
                    "saleTarget": st,
                    "pubDate": str(r.get("pubDate") or "")[:10],
                }
                cnt += 1
        return cnt

    first = probe({"requestList": [make_req(1)], "parallel": True}, timeout=40)
    items0 = first.get("results") or []
    if items0 and items0[0].get("status") == 200:
        try:
            d0 = json.loads(items0[0]["body"])
            total_pages = int((d0.get("data") or {}).get("pages") or total_pages)
            log(f"ICBC catalog reported pages={total_pages} total={(d0.get('data') or {}).get('total')}")
            ingest(items0[0]["body"])
            pages_done.add(1)
        except Exception as e:
            log(f"ICBC catalog page1 parse error: {e}")

    # 其余页以 6 页并行批 × 3 Python 线程抓取
    remaining = [p for p in range(2, total_pages + 1)]
    batches = [remaining[i:i + 6] for i in range(0, len(remaining), 6)]
    lock = threading.Lock()

    def worker(batch):
        reqs = [make_req(p) for p in batch]
        res = probe({"requestList": reqs, "parallel": True}, timeout=60)
        results = res.get("results") or []
        for item in results:
            idx = item.get("idx", -1)
            if not (0 <= idx < len(batch)):
                continue
            p = batch[idx]
            st = item.get("status")
            body = item.get("body") or ""
            if st == 200 and body:
                try:
                    with lock:
                        ingest(body)
                        pages_done.add(p)
                except Exception as e:
                    log(f"ICBC catalog page {p} parse err: {e}")
            elif st in (403, 412, 429):
                time.sleep(5)

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as ex:
        list(ex.map(worker, batches))
    # 补缺
    missing_pages = [p for p in range(1, total_pages + 1) if p not in pages_done]
    for p in missing_pages:
        res = probe({"requestList": [make_req(p)], "parallel": True}, timeout=40)
        for item in res.get("results") or []:
            if item.get("status") == 200:
                try:
                    ingest(item["body"]); pages_done.add(p)
                except Exception:
                    pass
    atomic_write(cat_path, catalog)
    log(f"ICBC catalog DONE: unique retail codes={len(catalog)} pages_done={len(pages_done)}/{total_pages} elapsed={time.time()-t0:.0f}s")
    return catalog


def collect_icbc_quotes(catalog):
    q_path = DATA_DIR / "icbc_quotes.jsonl"
    done = {}
    if q_path.exists():
        for line in q_path.read_text(encoding="utf-8").splitlines():
            try:
                o = json.loads(line)
                if o.get("code"):
                    done[o["code"]] = o
            except Exception:
                pass
    codes = sorted(catalog.keys())
    todo = [c for c in codes if c not in done or not done[c].get("ok")]
    log(f"ICBC quotes start: catalog={len(codes)} already_done={len(codes)-len(todo)} todo={len(todo)}")
    lock = threading.Lock()
    stop_backoff = {"until": 0.0}
    write_lock = threading.Lock()
    qf = q_path.open("a", encoding="utf-8")

    def save_records(records):
        with write_lock:
            for o in records:
                qf.write(json.dumps(o, ensure_ascii=False) + "\n")
            qf.flush()
            try:
                os.fsync(qf.fileno())
            except Exception:
                pass

    def probe_batch(batch):
        reqs = [{
            "url": "https://papi.icbc.com.cn/finance/deposit/consignment/getNetValueList",
            "method": "POST", "headers": ICBC_HEADERS,
            "body": {"prodId": code, "pageIndex": 1, "pageSize": 1},
            "maxLen": 4000, "timeoutMs": 9500,
        } for code in batch]
        res = probe({"requestList": reqs, "parallel": True}, timeout=45)
        results = res.get("results") or []
        recs = []
        blocked = False
        by_idx = {}
        for item in results:
            idx = item.get("idx", -1)
            if 0 <= idx < len(batch):
                by_idx[idx] = item
        for idx, code in enumerate(batch):
            item = by_idx.get(idx)
            if not item:
                recs.append({"code": code, "ok": False, "err": "missing_result"})
                continue
            st = item.get("status")
            body = item.get("body") or ""
            if st == 200 and body:
                try:
                    d = json.loads(body)
                    if d.get("code") != 0:
                        recs.append({"code": code, "ok": False, "err": "api_code_" + str(d.get("code"))})
                        continue
                    data = d.get("data") or {}
                    rows = data.get("list") or []
                    row = rows[0] if rows else None
                    if not row:
                        recs.append({"code": code, "ok": True, "empty": True})
                        continue
                    recs.append({
                        "code": code, "ok": True,
                        "prodName": row.get("prodName") or "",
                        "workDate": str(row.get("workDate") or "")[:10],
                        "value": row.get("value"),
                        "totValue": row.get("totValue"),
                        "tableType": str(row.get("tableType") or ""),
                        "prodType": str(row.get("prodType") or ""),
                    })
                except Exception as e:
                    recs.append({"code": code, "ok": False, "err": "parse:" + str(e)[:80]})
            else:
                recs.append({"code": code, "ok": False, "status": st, "err": item.get("error") or ("http_" + str(st))})
                if st in (403, 412, 429):
                    blocked = True
        if blocked:
            stop_backoff["until"] = max(stop_backoff["until"], time.time() + 12)
        save_records(recs)
        return recs

    round_no = 0
    pending = todo
    t0 = time.time()
    while pending and round_no < 4:
        round_no += 1
        batch_size = 6
        batches = [pending[i:i + batch_size] for i in range(0, len(pending), batch_size)]
        log(f"ICBC quotes round {round_no}: {len(pending)} codes in {len(batches)} batches")
        stats = {"ok": 0, "fail": 0, "empty": 0}
        last_log = [time.time()]
        cursor = [0]
        cur_lock = threading.Lock()

        def worker():
            while True:
                with cur_lock:
                    idx = cursor[0]
                    if idx >= len(batches):
                        return
                    cursor[0] += 1
                    batch = batches[idx]
                now = time.time()
                if now < stop_backoff["until"]:
                    time.sleep(min(10, stop_backoff["until"] - now))
                try:
                    recs = probe_batch(batch)
                except Exception as e:
                    recs = [{"code": c, "ok": False, "err": str(e)} for c in batch]
                    with write_lock:
                        for o in recs:
                            qf.write(json.dumps(o, ensure_ascii=False) + "\n")
                        qf.flush()
                with lock:
                    for o in recs:
                        if o.get("ok"):
                            if o.get("empty"):
                                stats["empty"] += 1
                            else:
                                stats["ok"] += 1
                            done[o["code"]] = o
                        else:
                            stats["fail"] += 1
                    if time.time() - last_log[0] >= 15:
                        last_log[0] = time.time()
                        log(f"ICBC quotes progress: total_done={len(done)}/{len(codes)} round_ok={stats['ok']} empty={stats['empty']} fail={stats['fail']} done_list={len([k for k in done if done[k].get('ok')])} elapsed={time.time()-t0:.0f}s")

        threads = [threading.Thread(target=worker) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        pending = [c for c in codes if not (c in done and done[c].get("ok"))]
        log(f"ICBC quotes round {round_no} end: ok={len(codes)-len(pending)}/{len(codes)} remaining={len(pending)} stats={stats}")

    qf.close()
    atomic_write(DATA_DIR / "icbc_quotes.json", done)
    log(f"ICBC quotes DONE: ok={len([k for k in done if done[k].get('ok')])} total={len(codes)} elapsed={time.time()-t0:.0f}s")


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "all"
    if mode in ("ccb", "all"):
        collect_ccb()
    if mode in ("icbc", "all"):
        catalog = collect_icbc_catalog()
        collect_icbc_quotes(catalog)


if __name__ == "__main__":
    main()
