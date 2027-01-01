from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
ART = ROOT / "artifacts"
EDGE = r"C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
STATIC = "http://127.0.0.1:8790"
res = []

def ck(n, ok, d=""):
    res.append(ok)
    print(f"[{'PASS' if ok else 'FAIL'}] {n} {d if not ok else ''}", flush=True)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path=EDGE, headless=True, args=["--no-proxy-server"])
    ctx = b.new_context(viewport={"width": 1440, "height": 960}, ignore_https_errors=True)
    pg = ctx.new_page()
    errs, cerr = [], []
    pg.on("pageerror", lambda e: errs.append(str(e)))
    pg.on("console", lambda m: cerr.append(m.text) if m.type == "error" else None)
    pg.goto(STATIC + "/?mode=snapshot", wait_until="domcontentloaded", timeout=30000)
    pg.wait_for_selector(".app-shell", timeout=20000)
    ck("static_boot", "免费公开门户" in pg.locator("body").inner_text()[:1800])
    pg.locator(".sidebar .nav-item", has_text="选品与对比").click()
    pg.wait_for_timeout(900)
    pg.locator(".picker-seg .seg-btn", has_text="工商银行").click()
    pg.wait_for_timeout(400)
    t1 = pg.locator(".bank-card-grid").inner_text()
    ck("static_icbc_real_cards", "添利宝" in t1 and "万份收益" in t1, t1[:100])
    pg.screenshot(path=str(ART / "static_icbc_pool.png"))

    pg.locator(".picker-seg .seg-btn", has_text="招商银行").click()
    pg.wait_for_timeout(400)
    t2 = pg.locator(".bank-card-grid").inner_text()
    ck("static_cmb_7007_values", "0.3275" in t2 and "1.22" in t2, t2[:120])

    pg.locator(".picker-seg .seg-btn", has_text="建设银行在售").click()
    pg.wait_for_timeout(700)
    ck("static_ccb_20rows", pg.locator(".ccb-pool-table tbody tr").count() == 20)
    pg.locator(".ccb-filter-bar input[type='checkbox']").check()
    pg.wait_for_timeout(450)
    pg.locator(".ccb-filter-bar input").first.fill("邮鸿宝")
    pg.wait_for_timeout(500)
    rt = pg.locator(".ccb-pool-table").inner_text()
    ck("static_ccb_find_0.3681", "0.3681" in rt, rt[:150])
    pg.screenshot(path=str(ART / "static_ccb_filtered.png"))

    pg.locator(".ccb-filter-bar input").first.fill("")
    pg.wait_for_timeout(500)
    pg.locator(".ccb-pool-table tbody tr").nth(0).locator("button", has_text="+ 对比").click()
    pg.locator(".ccb-pool-table tbody tr").nth(1).locator("button", has_text="+ 对比").click()
    pg.wait_for_timeout(300)
    pg.locator(".compare-tray button", has_text="并排对比").click()
    pg.wait_for_selector(".compare-matrix", timeout=8000)
    ck("static_compare_matrix_open", pg.locator(".compare-matrix").is_visible())
    pg.screenshot(path=str(ART / "static_ccb_compare_matrix.png"))
    pg.keyboard.press("Escape")
    pg.wait_for_timeout(200)

    pg.set_viewport_size({"width": 390, "height": 844})
    pg.wait_for_timeout(400)
    ov = pg.evaluate("document.documentElement.scrollWidth - window.innerWidth")
    ck("static_mobile_no_overflow", ov <= 1, f"ov={ov}")
    pg.screenshot(path=str(ART / "static_mobile_ccb.png"))

    vw = pg.evaluate("window.__VUE_WARNS__ || []")
    ck("static_zero_vue_warns", len(vw) == 0, str(vw[:2]))
    ck("static_zero_errors", len(errs) == 0 and len(cerr) == 0, f"errs={errs[:2]} cerr={cerr[:2]}")
    b.close()

print(f"STATIC E2E: {sum(1 for x in res if x)}/{len(res)} passed")
raise SystemExit(0 if all(res) else 1)
