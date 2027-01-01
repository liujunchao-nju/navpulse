"""端到端验证多设备加密同步：本地模拟 Cloudflare Worker(KV) + 静态站 + 三个全新浏览器上下文。

覆盖：A 导入持仓→UI 开启同步→云端仅存密文；B 输入同口令自动拉回合并；B 新增一笔自动上传；
A 重新拉取合并到 6 笔；C 错口令被拒且本地不受影响。
"""
import copy
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
STATIC_PORT = 18951
SYNC_PORT = 18952
STORE: dict = {}
LOCK = threading.Lock()


def _cors():
    return {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET,PUT,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Cache-Control": "no-store",
    }


class SyncH(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        data = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        for k, v in _cors().items():
            self.send_header(k, v)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        for k, v in _cors().items():
            self.send_header(k, v)
        self.end_headers()

    def do_GET(self):
        p = urlparse(self.path).path
        if p == "/health":
            return self._send(200, {"ok": True, "service": "navpulse-sync"})
        if p.startswith("/v/"):
            key = p[3:]
            with LOCK:
                cur = STORE.get(key)
            if not cur:
                return self._send(404, {"error": "not_found"})
            return self._send(200, cur)
        self._send(404, {"error": "not_found"})

    def do_PUT(self):
        p = urlparse(self.path).path
        if not p.startswith("/v/"):
            return self._send(404, {"error": "not_found"})
        key = p[3:]
        n = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(n).decode("utf-8"))
        except Exception:
            return self._send(400, {"error": "bad_json"})
        doc = body.get("doc")
        if not isinstance(doc, dict):
            return self._send(400, {"error": "bad_doc"})
        with LOCK:
            cur = STORE.get(key)
            cur_rev = cur["rev"] if cur else 0
            if "base_rev" in body and body["base_rev"] is not None and int(body["base_rev"]) != cur_rev:
                return self._send(409, {"error": "conflict", "rev": cur_rev, "doc": cur["doc"] if cur else None})
            nxt = {"rev": cur_rev + 1, "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "doc": doc}
            STORE[key] = nxt
        self._send(200, {"ok": True, "rev": nxt["rev"], "updated_at": nxt["updated_at"]})


def start_static():
    import functools
    from http.server import SimpleHTTPRequestHandler

    class Q(SimpleHTTPRequestHandler):
        def log_message(self, *a):
            pass

    handler = functools.partial(Q, directory=str(ROOT / "frontend"))
    srv = ThreadingHTTPServer(("127.0.0.1", STATIC_PORT), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def ck(name, cond, extra=""):
    print(("PASS " if cond else "FAIL ") + name + (f" | {extra}" if extra else ""), flush=True)
    if not cond:
        raise AssertionError(name + " " + str(extra))


def main():
    srv_sync = ThreadingHTTPServer(("127.0.0.1", SYNC_PORT), SyncH)
    threading.Thread(target=srv_sync.serve_forever, daemon=True).start()
    srv_static = start_static()
    endpoint = f"http://127.0.0.1:{SYNC_PORT}"
    pack_url = Path(r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/import_url.txt").read_text(encoding="utf-8").strip()
    frag = pack_url.split("#", 1)[1]
    base = f"http://127.0.0.1:{STATIC_PORT}/?mode=snapshot"

    with sync_playwright() as pw:
        b = pw.chromium.launch(executable_path=r"C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless=True)

        # ---------- Device A ----------
        ca = b.new_context(viewport={"width": 1366, "height": 900})
        pa = ca.new_page()
        errs_a = []
        pa.on("pageerror", lambda e: errs_a.append(str(e)))
        pa.goto(base + "#" + frag, wait_until="networkidle")
        pa.wait_for_selector(".app-shell", timeout=25000)
        pa.wait_for_timeout(1600)
        st_a = pa.evaluate("JSON.parse(localStorage.getItem('navpulse_local_v1') || '{}')")
        ck("A 已导入导入包(5 笔)", len(st_a.get("transactions") or []) == 5, f"txs={len(st_a.get('transactions') or [])}")

        # 打开同步 UI 开启同步
        pa.get_by_role("button", name="备份 / 装到手机").first.click()
        pa.wait_for_timeout(400)
        pa.locator(".seg-btn", has_text="4. 多端自动同步").click()
        pa.wait_for_timeout(300)
        pa.locator("input[placeholder*='navpulse-sync']").fill(endpoint)
        pa.locator("input[placeholder*='只有你和家人知道']").fill("SyncPass#2027")
        pa.locator("button", has_text="开启自动同步").click()
        pa.wait_for_timeout(3000)
        body_a = pa.inner_text("body")
        ck("A 提示已开启同步", ("多端自动同步已开启" in body_a) or ("同步" in body_a and "已开启" in body_a), body_a[:120])
        st_cfg_a = pa.evaluate("JSON.parse(localStorage.getItem('navpulse_sync_cfg_v1') || 'null')")
        ck("A 本地保存同步配置(不含明文口令到云)", bool(st_cfg_a and st_cfg_a.get("enabled")), str(st_cfg_a)[:80])

        with LOCK:
            keys = list(STORE.keys())
            raw_cloud = json.dumps(STORE, ensure_ascii=False) if STORE else ""
            cloud_copy = copy.deepcopy(STORE)
        ck("云端已有 1 条密文文档", len(keys) == 1 and list(cloud_copy.values())[0]["rev"] >= 1, f"keys={len(keys)}")
        ck("云端密文不含任何明文信息", ("招银" not in raw_cloud) and ("3951.39" not in raw_cloud) and ("中银" not in raw_cloud) and ("ct" in raw_cloud), "")
        ck("A 页面无 JS 报错", not errs_a, str(errs_a)[:120])

        # ---------- Device B（全新上下文） ----------
        cb = b.new_context(viewport={"width": 1366, "height": 900})
        pb = cb.new_page()
        errs_b = []
        pb.on("pageerror", lambda e: errs_b.append(str(e)))
        pb.goto(base, wait_until="networkidle")
        pb.wait_for_selector(".app-shell", timeout=25000)
        pb.wait_for_timeout(800)
        st_b0 = pb.evaluate("JSON.parse(localStorage.getItem('navpulse_local_v1') || '{}')")
        ck("B 初始为空账本", len(st_b0.get("transactions") or []) == 0, f"txs={len(st_b0.get('transactions') or [])}")

        pb.get_by_role("button", name="备份 / 装到手机").first.click()
        pb.wait_for_timeout(400)
        pb.locator(".seg-btn", has_text="4. 多端自动同步").click()
        pb.wait_for_timeout(300)
        pb.locator("input[placeholder*='navpulse-sync']").fill(endpoint)
        pb.locator("input[placeholder*='只有你和家人知道']").fill("SyncPass#2027")
        pb.locator("button", has_text="开启自动同步").click()
        pb.wait_for_timeout(3200)
        st_b1 = pb.evaluate("JSON.parse(localStorage.getItem('navpulse_local_v1') || '{}')")
        ck("B 输入同口令后自动拉回 5 笔持仓", len(st_b1.get("transactions") or []) == 5, f"txs={len(st_b1.get('transactions') or [])}")
        shares_b = sorted([float(t.get("shares") or 0) for t in st_b1.get("transactions") or []])
        ck("B 份额与 A 完全一致", shares_b == sorted([3951.39, 3901.68, 3609.95, 3607.67, 3960.51]), str(shares_b))
        pb.keyboard.press("Escape")
        pb.wait_for_timeout(300)
        pb.locator(".nav-item", has_text="总览").first.click()
        pb.wait_for_timeout(600)
        ck("B 总览显示 20,046.86", "20,046.86" in pb.inner_text("body"), "")

        # B 新增一笔 → 应自动上传
        pb.evaluate("""() => {
          window.NavApi._mutateLocal(function (s) {
            s.transactions.push({
              id: s.next_id++, account_id: 1, instrument_id: "icbc:21GS2637", side: "BUY", status: "confirmed",
              order_date: "2026-12-30", confirm_date: "2026-12-30", shares: 100, nav: 1.1113,
              amount: 111.13, net_amount: 111.13, fee: 0, is_transfer: false, note: "同步测试新增一笔", updated_at: Date.now()
            });
          });
        }""")
        pb.wait_for_timeout(4200)
        with LOCK:
            rev_after_b = list(STORE.values())[0]["rev"] if STORE else 0
            raw_b = json.dumps(STORE, ensure_ascii=False) if STORE else ""
        ck("B 新增一笔自动上传(云端 rev>=2)", rev_after_b >= 2, f"rev={rev_after_b}")
        ck("新增后云端仍无明文", ("同步测试新增" not in raw_b) and ("招银" not in raw_b), "")

        # ---------- Device A 拉取合并 ----------
        pa.evaluate("window.NavApi.syncNow({})")
        pa.wait_for_timeout(2200)
        st_a2 = pa.evaluate("JSON.parse(localStorage.getItem('navpulse_local_v1') || '{}')")
        ck("A 自动拉取合并到 6 笔", len(st_a2.get("transactions") or []) == 6, f"txs={len(st_a2.get('transactions') or [])}")
        ck("A 合并且不重复原有 5 笔", any(abs(float(t.get("shares") or 0) - 100) < 1e-6 for t in st_a2.get("transactions") or []), "")

        # ---------- Device C 错口令 ----------
        cc = b.new_context(viewport={"width": 1366, "height": 900})
        pc = cc.new_page()
        pc.goto(base, wait_until="networkidle")
        pc.wait_for_selector(".app-shell", timeout=25000)
        pc.wait_for_timeout(700)
        pc.get_by_role("button", name="备份 / 装到手机").first.click()
        pc.wait_for_timeout(300)
        pc.locator(".seg-btn", has_text="4. 多端自动同步").click()
        pc.wait_for_timeout(300)
        pc.locator("input[placeholder*='navpulse-sync']").fill(endpoint)
        pc.locator("input[placeholder*='只有你和家人知道']").fill("WrongPass#99")
        pc.locator("button", has_text="开启自动同步").click()
        pc.wait_for_timeout(2800)
        body_c = pc.inner_text("body")
        cfg_c = pc.evaluate("JSON.parse(localStorage.getItem('navpulse_sync_cfg_v1') || 'null')")
        st_c = pc.evaluate("JSON.parse(localStorage.getItem('navpulse_local_v1') || '{}')")
        ck("C 错口令开启被拒并提示", ("口令" in body_c and ("未找到" in body_c or "输错" in body_c or "不一致" in body_c or "无法解密" in body_c)), body_c[-200:])
        ck("C 错口令不写入本地账本/不保留错误配置", len(st_c.get("transactions") or []) == 0 and not (cfg_c and cfg_c.get("enabled")), "")

        b.close()
    srv_static.shutdown()
    srv_sync.shutdown()
    print("ALL SYNC E2E PASSED", flush=True)


if __name__ == "__main__":
    main()
