"""数据源扩展 UI 验收：招行全平台目录、基金分类排行、增强统一搜索（基金全目录 + 招行目录）。"""
import subprocess, time, functools
from datetime import datetime
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
PORT = 18971


def ck(name, cond, extra=""):
    print(("PASS " if cond else "FAIL ") + name + (f" | {extra}" if extra else ""), flush=True)
    if not cond:
        raise AssertionError(name + " " + str(extra))


class Q(SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


srv = ThreadingHTTPServer(("127.0.0.1", PORT), functools.partial(Q, directory=str(ROOT / "dist_site")))
import threading
threading.Thread(target=srv.serve_forever, daemon=True).start()

with sync_playwright() as pw:
    b = pw.chromium.launch(executable_path=r"C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless=True)
    p = b.new_context(viewport={"width": 1366, "height": 900}).new_page()
    errs = []
    p.on("pageerror", lambda e: errs.append(str(e)))
    t0 = time.time()
    p.goto(f"http://127.0.0.1:{PORT}/?mode=snapshot", wait_until="networkidle")
    p.wait_for_selector(".app-shell", timeout=25000)
    p.wait_for_timeout(1500)
    print("load sec:", round(time.time() - t0, 2), flush=True)

    # 1) 搜索全市场基金目录中不在快照里的基金（按名称）
    inp = p.locator("input[aria-label='快速添加产品']:visible").first
    inp.fill("")
    inp.type("华夏成长", delay=15)
    found = ""
    for _ in range(24):
        found = p.evaluate("""() => {
            const els = Array.from(document.querySelectorAll('.dropdown-menu, .search-row, div')).filter(el => {
                const t = el.innerText || '';
                return t.length < 400 && t.includes('华夏成长') && t.includes('天天基金');
            });
            return els.length ? els[0].innerText.replace(/\\n/g, ' | ').slice(0, 140) : '';
        }""")
        if found:
            break
        p.wait_for_timeout(500)
    ck("搜索全市场基金目录(华夏成长)", bool(found), found)

    # 2) 搜索招行全平台目录产品代码 100062A
    inp = p.locator("input[aria-label='快速添加产品']:visible").first
    inp.fill("")
    inp.type("100062A", delay=15)
    found2 = ""
    for _ in range(24):
        found2 = p.evaluate("""() => {
            const els = Array.from(document.querySelectorAll('.dropdown-menu, .search-row, div')).filter(el => {
                const t = el.innerText || '';
                return t.length < 400 && t.includes('100062A') && (t.includes('招银') || t.includes('招行'));
            });
            return els.length ? els[0].innerText.replace(/\\n/g, ' | ').slice(0, 140) : '';
        }""")
        if found2:
            break
        p.wait_for_timeout(500)
    ck("搜索招行全平台目录(100062A)", bool(found2), found2)

    # 关闭下拉（按 Escape）
    p.keyboard.press("Escape")
    p.wait_for_timeout(300)

    # 3) 进入产品选品 → 招行全平台面板
    p.locator(".nav-item", has_text="选品与对比").first.click()
    p.wait_for_timeout(800)
    p.locator(".seg-btn", has_text="招行全平台").click()
    p.wait_for_timeout(1200)
    txt = p.inner_text("body")
    ck("招行全平台面板展示产品数", ("已收录 2000" in txt) or ("2000 只" in txt) or ("招行公开查询平台" in txt), txt[txt.find("招行公开查询平台"):txt.find("招行公开查询平台")+80])
    # 筛选输入 100062A
    p.locator("input[placeholder*='按产品名称、代码或管理人筛选']").fill("100062A")
    p.wait_for_timeout(700)
    body = p.inner_text("body")
    ck("招行面板筛选 100062A 有结果", "100062A" in body and "招银理财" in body, "")
    # 点 +自选 添加
    btn = p.locator("button", has_text="+ 自选").first
    ck("招行面板第一条可见 + 自选按钮", btn.count() > 0 and btn.is_visible(), "")
    btn.click()
    p.wait_for_timeout(1600)
    toasts = p.evaluate("Array.from(document.querySelectorAll('.toast-item')).map(x=>x.innerText).join(' || ')")
    print("toast after add cmb:", toasts[:160], flush=True)

    # 4) 基金排行面板
    p.locator(".seg-btn", has_text="基金排行").click()
    p.wait_for_timeout(1400)
    bodyf = p.inner_text("body")
    ck("基金排行面板出现分类标签", "货币型" in bodyf and "债券型" in bodyf and "股票型" in bodyf, "")
    rows = p.locator("table.data-table tbody tr").count()
    ck("基金排行表格有数据行", rows >= 10, f"rows={rows}")
    # 切到货币型
    p.locator(".seg-btn", has_text="货币型").click()
    p.wait_for_timeout(800)
    bodyf2 = p.inner_text("body")
    ck("切到货币型列显示万份收益/七日年化", "万份收益" in bodyf2 and "七日年化" in bodyf2, "")
    # 点第一条 + 自选
    p.locator("button", has_text="+ 自选").first.click()
    p.wait_for_timeout(1400)
    toasts2 = p.evaluate("Array.from(document.querySelectorAll('.toast-item')).map(x=>x.innerText).join(' || ')")
    print("toast after add fund:", toasts2[:160], flush=True)

    ck("无 JS 报错", not errs, str(errs)[:200])
    b.close()
srv.shutdown()
print("EXPAND UI E2E PASSED", flush=True)
