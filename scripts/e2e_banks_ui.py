"""真实浏览器验收：昨日收益看板 + 建行/工行/招行换品对比台（实时模式 + GitHub Pages 静态模式）。"""
from __future__ import annotations

import json
import time
import urllib.request
from datetime import date, timedelta
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
ART = ROOT / "artifacts"
ART.mkdir(exist_ok=True)
EDGE = r"C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
LIVE = "http://127.0.0.1:8766"
STATIC = "http://127.0.0.1:8790"

opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

results = []


def ck(name, ok, detail=""):
    results.append({"name": name, "ok": bool(ok), "detail": detail})
    print(f"[{'PASS' if ok else 'FAIL'}] {name} {detail if not ok else ''}", flush=True)


def api(method, path, body=None, timeout=120):
    req = urllib.request.Request(LIVE + path, method=method,
                                 data=json.dumps(body).encode("utf-8") if body is not None else None,
                                 headers={"Content-Type": "application/json"})
    with opener.open(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def seed_live_positions():
    """通过真实上游接口拉取三家银行数据并记一笔持仓，供昨日收益看板计算。"""
    items_synced = []
    for src, code in [("icbc", "18G0101J"), ("icbc", "DZZQ1901"), ("cmb", "7007"), ("ccb", "JXFXZDCY30D070302")]:
        r = api("POST", "/api/sync/bank", {"source": src, "code": code, "pages": 1}, timeout=150)
        items_synced.append(r)
        print(f"  synced {src}:{code} as_of={r.get('as_of')} unit_kind={r.get('unit_kind')}", flush=True)

    today = date.today()
    for r in items_synced:
        iid = r["instrument_id"]
        uk = r["unit_kind"]
        if uk == "income":
            cd = (today - timedelta(days=4)).isoformat()
            body = {"instrument_id": iid, "channel_org": "测试渠道-" + r.get("provider", "bank"), "side": "BUY", "amount": 10000, "order_date": cd, "confirm_date": cd}
            resp = api("POST", "/api/transactions", body)
        else:
            ser = api("GET", f"/api/instruments/{iid}/series?days=30")["series"]
            ser = [s for s in ser if s.get("unit_nav")]
            if len(ser) >= 2:
                cd, nav0 = ser[-2]["date"], ser[-2]["unit_nav"]
            else:
                cd, nav0 = ser[-1]["date"], ser[-1]["unit_nav"]
            shares = round(10000.0 / nav0, 2)
            body = {"instrument_id": iid, "channel_org": "测试渠道-nav", "side": "BUY", "amount": 10000, "shares": shares, "nav": nav0, "order_date": cd, "confirm_date": cd}
            resp = api("POST", "/api/transactions", body)
        print("  tx created:", resp.get("mode", "ok"), resp.get("transaction", {}).get("id"))

    # 顺手触发 2 页有界后台目录刷新任务，验证进度状态机能启动并完成
    rr = api("POST", "/api/ccb/catalog/refresh", {"start_page": 25, "end_page": 26})
    for _ in range(15):
        time.sleep(1.5)
        st = api("GET", "/api/ccb/catalog/progress")
        if not st.get("running") and st.get("pages_done_this_run", 0) >= 1:
            ck("live_ccb_bounded_background_refresh", True)
            break
    else:
        ck("live_ccb_bounded_background_refresh", False, f"state={st}")


def test_live(page):
    page.goto(LIVE, wait_until="domcontentloaded", timeout=30000)
    page.wait_for_selector(".app-shell", timeout=20000)
    page.wait_for_selector(".yield-board", timeout=15000)
    ck("live_yield_board_visible", page.locator(".yield-board").is_visible())
    page.locator(".yield-board button", has_text="逐只看明细").click()
    page.wait_for_timeout(300)
    row_cnt = page.locator(".yield-detail-row").count()
    ck("live_yield_detail_rows", row_cnt >= 3, f"rows={row_cnt}")
    page.screenshot(path=str(ART / "banks_live_overview_yield.png"))

    # 深色主题验收昨日收益看板
    page.evaluate("document.documentElement.dataset.theme='dark'")
    page.wait_for_timeout(250)
    page.screenshot(path=str(ART / "banks_live_yield_dark.png"))
    page.evaluate("document.documentElement.dataset.theme='light'")

    # 选品页：工商银行对比 + 从对比列一键记一笔
    page.locator(".sidebar .nav-item", has_text="选品与对比").click()
    page.wait_for_timeout(800)
    page.locator(".picker-seg .seg-btn", has_text="工商银行").click()
    page.wait_for_timeout(800)
    icbc_cards = page.locator(".bank-mini-card").count()
    ck("live_icbc_pool_cards", icbc_cards >= 2, f"cards={icbc_cards}")
    # 选两只不同产品对比
    cards = page.locator(".bank-mini-card")
    cards.nth(0).locator("button", has_text="+ 对比").click()
    page.wait_for_timeout(150)
    cards.nth(1).locator("button", has_text="+ 对比").click()
    page.wait_for_timeout(350)
    ck("compare_tray_appears", page.locator(".compare-tray").is_visible() and "2/4" in page.locator(".compare-tray").inner_text())
    page.locator(".compare-tray button", has_text="并排对比").click()
    page.wait_for_selector(".compare-matrix", timeout=10000)
    th_cnt = page.locator(".compare-matrix thead th").count()
    ck("compare_modal_two_columns", th_cnt == 3, f"th={th_cnt}")
    page.screenshot(path=str(ART / "banks_compare_matrix.png"))
    # 对比列一键记一笔：自动关对比窗并打开预填好的记账弹窗
    page.locator(".compare-matrix button", has_text="记一笔买入").first.click()
    page.wait_for_timeout(600)
    ck("buy_from_compare_opens_tx_modal", page.locator(".modal-card .card-title").filter(has_text="记一笔").count() > 0)
    page.keyboard.press("Escape")
    page.wait_for_timeout(250)
    # 再按对比按钮可收回（取消勾选）
    page.locator(".bank-mini-card").nth(0).locator("button").filter(has_text="已加入").first.click()
    page.wait_for_timeout(300)

    # 建设银行目录面板筛选与分页
    page.locator(".picker-seg .seg-btn", has_text="建设银行在售").click()
    page.wait_for_timeout(600)
    n_ccb = page.locator(".ccb-pool-table tbody tr").count()
    ck("live_ccb_catalog_rows_rendered", n_ccb == 20, f"rows={n_ccb}")
    page.locator(".ccb-filter-bar input[type='checkbox']").check()
    page.wait_for_timeout(500)
    badges = page.locator(".ccb-pool-table tbody tr td .badge-blue").count()
    ck("live_ccb_only_income_filter", badges > 0 and badges == page.locator(".ccb-pool-table tbody tr").count(), f"income_badges={badges}")
    page.locator(".ccb-filter-bar input").first.fill("邮鸿宝")
    page.wait_for_timeout(600)
    body_text = page.locator(".ccb-pool-table").inner_text()
    ck("live_ccb_search_wanshou_value", "邮鸿宝" in body_text and "0.3681" in body_text, body_text[:120])
    page.screenshot(path=str(ART / "banks_ccb_pool_live.png"))

    # 手机窄屏验证
    page.set_viewport_size({"width": 390, "height": 844})
    page.wait_for_timeout(450)
    overflow = page.evaluate("document.documentElement.scrollWidth - window.innerWidth")
    ck("live_mobile_no_horizontal_overflow", overflow <= 1, f"overflow={overflow}")
    page.screenshot(path=str(ART / "banks_mobile_products_live.png"))


def test_static(page):
    page.goto(STATIC, wait_until="domcontentloaded", timeout=30000)
    page.wait_for_selector(".app-shell", timeout=20000)
    ck("static_portal_boots_with_public_notice", "免费公开门户" in page.locator("body").inner_text()[:1500])
    page.locator(".sidebar .nav-item", has_text="选品与对比").click()
    page.wait_for_timeout(900)

    # 工商银行 tab 数据真实显示
    page.locator(".picker-seg .seg-btn", has_text="工商银行").click()
    page.wait_for_timeout(400)
    icbc_txt = page.locator(".bank-card-grid").inner_text()
    ck("static_icbc_cards_real_wanshou", "万份收益" in icbc_txt and "添利宝" in icbc_txt, icbc_txt[:120])

    # 招商银行 tab
    page.locator(".picker-seg .seg-btn", has_text="招商银行").click()
    page.wait_for_timeout(400)
    cmb_txt = page.locator(".bank-card-grid").inner_text()
    ck("static_cmb_7007_real_yield", "0.3275" in cmb_txt and "1.22" in cmb_txt, cmb_txt[:160])

    # 建行目录池懒加载 + 万份收益筛选 + 对比弹窗
    page.locator(".picker-seg .seg-btn", has_text="建设银行在售").click()
    page.wait_for_timeout(700)
    ck("static_ccb_pool_rows", page.locator(".ccb-pool-table tbody tr").count() == 20)
    page.locator(".ccb-filter-bar input[type='checkbox']").check()
    page.wait_for_timeout(450)
    page.locator(".ccb-filter-bar input").first.fill("邮鸿宝")
    page.wait_for_timeout(500)
    rtxt = page.locator(".ccb-pool-table").inner_text()
    ck("static_ccb_find_youhongbao_03681", "0.3681" in rtxt, rtxt[:160])

    # 清空关键词后选两只对比
    page.locator(".ccb-filter-bar input").first.fill("")
    page.wait_for_timeout(500)
    page.locator(".ccb-pool-table tbody tr").nth(0).locator("button", has_text="+ 对比").click()
    page.locator(".ccb-pool-table tbody tr").nth(1).locator("button", has_text="+ 对比").click()
    page.wait_for_timeout(250)
    page.locator(".compare-tray button", has_text="并排对比").click()
    page.wait_for_selector(".compare-matrix", timeout=8000)
    ck("static_compare_modal_opens", page.locator(".compare-matrix").is_visible())
    page.screenshot(path=str(ART / "static_ccb_compare_modal.png"))
    page.keyboard.press("Escape")
    page.wait_for_timeout(200)

    page.set_viewport_size({"width": 390, "height": 844})
    page.wait_for_timeout(350)
    overflow = page.evaluate("document.documentElement.scrollWidth - window.innerWidth")
    ck("static_mobile_no_horizontal_overflow", overflow <= 1, f"overflow={overflow}")


with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=EDGE, headless=True, args=["--no-proxy-server"])
    warns_live, warns_static, errs = [], [], []

    seed_live_positions()

    ctx1 = browser.new_context(viewport={"width": 1440, "height": 960}, ignore_https_errors=True)
    pg1 = ctx1.new_page()
    pg1.on("pageerror", lambda e: errs.append("live:" + str(e)))
    pg1.on("console", lambda m: warns_live.append(m.text) if m.type == "error" else None)
    test_live(pg1)
    vue_w1 = pg1.evaluate("window.__VUE_WARNS__ || []")
    ck("live_zero_vue_warns", len(vue_w1) == 0, str(vue_w1[:3]))
    ck("live_zero_console_errors", len(warns_live) == 0, str(warns_live[:3]))

    ctx2 = browser.new_context(viewport={"width": 1440, "height": 960}, ignore_https_errors=True)
    pg2 = ctx2.new_page()
    pg2.on("pageerror", lambda e: errs.append("static:" + str(e)))
    pg2.on("console", lambda m: warns_static.append(m.text) if m.type == "error" else None)
    test_static(pg2)
    vue_w2 = pg2.evaluate("window.__VUE_WARNS__ || []")
    ck("static_zero_vue_warns", len(vue_w2) == 0, str(vue_w2[:3]))
    ck("zero_page_errors_both_modes", len(errs) == 0, str(errs[:3]))
    browser.close()

failed = [r for r in results if not r["ok"]]
print(f"\nBANK E2E SUMMARY: {len(results) - len(failed)}/{len(results)} passed")
(ART / "banks_e2e_results.json").write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
raise SystemExit(1 if failed else 0)
