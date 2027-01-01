"""Playwright 真实浏览器验收脚本（使用系统 Edge，免下载浏览器二进制）。

验收范围：
- 服务端 live 模式与纯静态 snapshot 模式两种形态；
- Vue 渲染告警 (__VUE_WARNS__)、未捕获异常、原生 alert 弹窗监听（出现即失败）；
- 深浅主题、中国/欧美涨跌配色、桌面宽屏/手机窄屏溢出、移动端底部抽屉弹窗与底部标签栏；
- 记一笔弹窗字段渐进披露、Escape 关闭、可撤销操作 Toast；
- 高频打断切换页面后的实测帧率与动效指标；
- prefers-reduced-motion 降级与公开静态模式下访客 localStorage 账本相互隔离。
"""
from __future__ import annotations

import json
import os
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "artifacts"
OUT.mkdir(exist_ok=True)
EDGE = os.environ.get("EDGE_PATH", r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe")
LIVE_URL = os.environ.get("LIVE_URL", "http://127.0.0.1:8765")
STATIC_URL = os.environ.get("STATIC_URL", "http://127.0.0.1:8790")


def attach_observers(page, bag, label):
    page.on("pageerror", lambda exc: bag["pageerrors"].append(f"[{label}] {exc}"))
    def on_console(msg):
        if msg.type == "error":
            # 忽略静态模式下探测 api/health 的预期 404
            txt = msg.text
            if "404" in txt and "api/health" in txt:
                return
            bag["console_errors"].append(f"[{label}] {txt[:300]}")
    page.on("console", on_console)
    page.on("dialog", lambda d: (bag["native_dialogs"].append(d.message), d.dismiss()))
    page.add_init_script("window.__VUE_WARNS__ = []; window.addEventListener('error', e => { window.__JS_ERRORS__ = window.__JS_ERRORS__ || []; window.__JS_ERRORS__.push(String(e.message)); });")


def vue_warns(page):
    return page.evaluate("window.__VUE_WARNS__ || []")


def js_errors(page):
    return page.evaluate("window.__JS_ERRORS__ || []")


def click_nav(page, label, mobile=False):
    sel = ".mobile-nav .nav-item" if mobile else ".sidebar .nav-item"
    page.locator(sel, has_text=label).first.click()


def main():
    bag = {"pageerrors": [], "console_errors": [], "native_dialogs": []}
    report = {"checks": {}, "fps": {}, "screenshots": []}
    checks = report["checks"]

    def ck(name, cond, detail=""):
        checks[name] = {"pass": bool(cond), "detail": detail}
        print(("PASS" if cond else "FAIL"), name, ("- " + str(detail)[:180] if detail else ""), flush=True)

    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=EDGE, headless=True, args=["--disable-gpu-sandbox", "--no-sandbox"])

        # ==================== A. 本机实时模式 ====================
        ctx = browser.new_context(viewport={"width": 1440, "height": 900}, locale="zh-CN")
        page = ctx.new_page()
        attach_observers(page, bag, "live")

        page.goto(LIVE_URL, wait_until="networkidle")
        page.wait_for_selector(".app-shell", timeout=15000)
        ck("live_api_mode", page.evaluate("NavApi.mode") == "live")
        ck("live_initial_vue_warnings", len(vue_warns(page)) == 0, vue_warns(page))

        # 载入演示账本（带撤销 toast 验证）
        page.locator("button", has_text="先看 30 秒演示账本").first.click()
        page.wait_for_timeout(1200)
        body_txt = page.locator("body").inner_text()
        ck("live_demo_loaded", "账目自动对平" in body_txt, "检查 KPI 对账徽章")
        ck("undo_toast_present", page.locator(".toast-item .toast-action", has_text="撤销").count() > 0)

        # 所有 6 个页面导航 + 截图
        page.screenshot(path=str(OUT / "live_overview_light.png"), full_page=False)
        report["screenshots"].append(str(OUT / "live_overview_light.png"))
        for key, label in [("ledger", "持仓账本"), ("products", "产品选品"), ("quota", "额度监控"), ("signals", "信号与提醒"), ("tools", "工具与数据"), ("overview", "总览")]:
            click_nav(page, label)
            page.wait_for_timeout(480)
            if key in ("ledger", "quota", "signals"):
                page.screenshot(path=str(OUT / f"live_{key}_light.png"), full_page=False)
                report["screenshots"].append(str(OUT / f"live_{key}_light.png"))
        ck("live_all_views_vue_warnings", len(vue_warns(page)) == 0, vue_warns(page))

        # 记一笔弹窗：渐进披露与 Esc 关闭
        page.locator(".topbar-actions button", has_text="记一笔").first.click()
        page.wait_for_selector(".modal-card", timeout=5000)
        page.wait_for_timeout(350)
        save_btn = page.locator(".modal-foot button", has_text="保存这一笔")
        ck("tx_submit_disabled_until_valid", save_btn.is_disabled())
        # 默认未选产品时只出现产品选择与基础字段，不出现确认净值框
        ck("tx_progressive_disclosure", page.locator(".modal-card input[placeholder*='1.0234']").count() == 0)
        page.screenshot(path=str(OUT / "live_modal_tx.png"), full_page=False)
        page.keyboard.press("Escape")
        page.wait_for_timeout(450)
        ck("modal_escape_closes", page.locator(".modal-mask").count() == 0)

        # 真实 UI 记一笔闭环：搜索选品→填金额→保存→弹窗真关闭且流水+1→删除→撤销恢复（Codex #49、#22）
        import urllib.request
        def api_json(path):
            with urllib.request.urlopen(LIVE_URL + path, timeout=10) as r:
                return json.loads(r.read().decode("utf-8"))
        insts_now = api_json("/api/instruments")
        if not any(i.get("fund_code") == "110022" for i in insts_now):
            page.evaluate("fetch('api/quick-add', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({q:'110022'})}).then(r=>r.json())")
            page.wait_for_timeout(4000)
        before_txs = len(api_json("/api/transactions?limit=2000"))
        page.locator(".topbar-actions button", has_text="记一笔").first.click()
        page.wait_for_selector(".modal-card")
        page.wait_for_timeout(300)
        tx_modal = page.locator(".modal-card")
        tx_modal.locator("input[placeholder*='输入基金代码、份额代码或名称']").fill("110022")
        page.wait_for_timeout(700)
        tx_modal.locator(".search-results-inline .search-row").first.click()
        page.wait_for_timeout(250)
        tx_modal.locator("input[list='channel-options']").fill("UI闭环测试平台")
        tx_modal.locator(".form-grid input[placeholder='0.00']").first.fill("3333")
        page.locator(".modal-foot button", has_text="保存这一笔").click()
        page.wait_for_timeout(1100)
        after_save_txs = len(api_json("/api/transactions?limit=2000"))
        ck("ui_tx_save_closes_modal_and_adds_row", page.locator(".modal-mask").count() == 0 and after_save_txs == before_txs + 1, f"before={before_txs} after={after_save_txs} modal_count={page.locator('.modal-mask').count()}")

        # UI 删除该流水并点撤销恢复
        click_nav(page, "持仓账本")
        page.wait_for_timeout(450)
        page.locator(".seg-btn", has_text="全部流水").click()
        page.wait_for_timeout(250)
        target_row = page.locator("table.data-table tbody tr", has_text="UI闭环测试平台").first
        if target_row.count() == 0:
            # 账户名可能是自动生成的渠道账户名，直接按金额文本找刚加的流水
            target_row = page.locator("table.data-table tbody tr", has_text="3,333").first
        target_row.locator("button", has_text="删除").first.click()
        page.wait_for_timeout(900)
        after_del_txs = len(api_json("/api/transactions?limit=2000"))
        undo_btn = page.locator(".toast-item .toast-action", has_text="撤销").last
        undo_visible = undo_btn.is_visible()
        if undo_visible:
            undo_btn.click()
            page.wait_for_timeout(1100)
        after_undo_txs = len(api_json("/api/transactions?limit=2000"))
        ck("ui_tx_delete_and_undo_restores", after_del_txs == before_txs and undo_visible and after_undo_txs == before_txs + 1, f"del={after_del_txs} undo={after_undo_txs} expected_after={before_txs+1}")
        # 清掉该测试流水保持后面干净（不撤销）
        tx_rows = api_json("/api/transactions?limit=2000")
        for t in tx_rows:
            if t.get("amount") == 3333:
                page.evaluate(f"fetch('api/transactions/{t['id']}', {{method:'DELETE'}})")
        page.wait_for_timeout(400)

        # 防窥开关真正遮住核心 KPI 金额（Codex #26）
        click_nav(page, "总览")
        page.wait_for_timeout(400)
        page.locator(".topbar-actions button[title*='隐藏金额']").first.click()
        page.wait_for_timeout(400)
        kpi_txt_hidden = page.locator(".kpi-card .kpi-value").first.inner_text()
        page.locator(".topbar-actions button[title*='显示金额']").first.click()
        page.wait_for_timeout(300)
        kpi_txt_shown = page.locator(".kpi-card .kpi-value").first.inner_text()
        ck("hide_amounts_masks_kpi", "••••" in kpi_txt_hidden and "••••" not in kpi_txt_shown, f"hidden={kpi_txt_hidden} shown={kpi_txt_shown}")

        # 深色主题截图 + 恢复浅色
        page.locator(".topbar-actions button[title*='主题']").click()
        page.wait_for_timeout(450)
        ck("dark_theme_applied", page.evaluate("document.documentElement.dataset.theme") == "dark")
        page.screenshot(path=str(OUT / "live_overview_dark.png"), full_page=False)
        report["screenshots"].append(str(OUT / "live_overview_dark.png"))
        page.locator(".topbar-actions button[title*='主题']").click()
        page.wait_for_timeout(300)

        # 快速连续切换视图（打断测试）同时实测帧率
        page.evaluate("window.__fpsHandlePromise = NavMotion.measureFrames(1800)")
        for label in ["产品选品", "总览", "额度监控", "持仓账本", "信号与提醒", "总览", "工具与数据", "总览"]:
            click_nav(page, label)
            page.wait_for_timeout(130)
        page.wait_for_timeout(900)
        # 直接重新干净测量一次无打断基准
        fps = page.evaluate("async () => await NavMotion.measureFrames(1600)")
        report["fps"]["live_clean_desktop"] = fps
        ck("fps_measured", fps.get("avg_fps", 0) > 30, fps)
        ck("vue_warnings_after_interrupts", len(vue_warns(page)) == 0, vue_warns(page))

        # 减少动态效果模式
        page.emulate_media(reduced_motion="reduce")
        rm_val = page.evaluate("() => { const el = document.createElement('div'); document.body.appendChild(el); NavMotion.animateNumber(el, 0, 123.45, {format: v => v.toFixed(2)}); return {text: el.textContent, reduced: (NavMotion.reducedMotion ? NavMotion.reducedMotion() : null)}; }")
        ck("reduced_motion_instant", rm_val["text"] == "123.45" and rm_val["reduced"] is True, rm_val)
        page.emulate_media(reduced_motion="no-preference")

        # 手机窄屏
        page.set_viewport_size({"width": 390, "height": 844})
        page.goto(LIVE_URL + "/#/overview", wait_until="networkidle")
        page.wait_for_selector(".app-shell")
        page.wait_for_timeout(500)
        overflow = page.evaluate("document.documentElement.scrollWidth - window.innerWidth")
        ck("mobile_no_horizontal_overflow", overflow <= 1, f"scrollWidth overflow={overflow}")
        ck("mobile_nav_visible", page.locator(".mobile-nav").is_visible() and not page.locator(".sidebar").is_visible())
        # 手机窄屏当前持仓渲染为卡片而不是横滑宽表格
        page.locator(".mobile-nav .nav-item", has_text="持仓账本").click()
        page.wait_for_timeout(400)
        if page.locator(".seg-btn", has_text="当前持仓").count():
            page.locator(".seg-btn", has_text="当前持仓").first.click()
            page.wait_for_timeout(300)
        mob_cards = page.locator(".mobile-pos-cards").count() and page.locator(".mobile-pos-cards").is_visible()
        ck("mobile_position_cards_not_squeezed_table", bool(mob_cards) and page.locator(".mobile-pos-cards .pos-mcard, .mobile-pos-cards > div").count() >= 1, f"mobile cards visible={mob_cards}")
        page.screenshot(path=str(OUT / "mobile_ledger_light.png"), full_page=False)
        report["screenshots"].append(str(OUT / "mobile_ledger_light.png"))

        page.locator(".topbar-actions button", has_text="记一笔").first.click()
        page.wait_for_selector(".modal-card")
        page.wait_for_timeout(380)
        modal_geo = page.evaluate("""() => {
          const m = document.querySelector('.modal-mask');
          const c = document.querySelector('.modal-card');
          const cs = getComputedStyle(m);
          const r = c.getBoundingClientRect();
          return { align: cs.alignItems, width: r.width, vw: window.innerWidth };
        }""")
        ck("mobile_modal_bottom_sheet", modal_geo["align"] in ("flex-end", "flow-end", "end") and modal_geo["width"] <= modal_geo["vw"] + 1, modal_geo)
        page.screenshot(path=str(OUT / "mobile_modal_tx.png"), full_page=False)
        report["screenshots"].append(str(OUT / "mobile_modal_tx.png"))
        page.keyboard.press("Escape")
        page.wait_for_timeout(400)

        ck("live_no_js_errors", len(bag["pageerrors"]) == 0 and len(js_errors(page)) == 0, bag["pageerrors"] + js_errors(page))
        ck("no_native_dialogs_live", len(bag["native_dialogs"]) == 0, bag["native_dialogs"])

        # 清理 live 演示数据，保证交给用户的本地库干净
        page.evaluate("fetch('api/demo/clear', {method:'POST'})")
        page.wait_for_timeout(400)
        ctx.close()

        # ==================== B. 纯静态公开门户模式 ====================
        sctx = browser.new_context(viewport={"width": 1440, "height": 900}, locale="zh-CN")
        sp = sctx.new_page()
        bag2_start = len(bag["pageerrors"])
        attach_observers(sp, bag, "static")
        sp.goto(STATIC_URL + "/?mode=snapshot", wait_until="networkidle")
        sp.wait_for_selector(".app-shell", timeout=15000)
        ck("static_mode_detected", sp.evaluate("NavApi.mode") == "snapshot")
        ck("static_initial_vue_warnings", len(vue_warns(sp)) == 0, vue_warns(sp))
        snap_cnt = sp.evaluate("NavApi.snapshot.instruments.length")
        ck("static_public_snapshot_loaded", snap_cnt >= 10, f"公开快照产品数 {snap_cnt}")

        # 用统一 API 在浏览器本地添加自选与记一笔，验证静态账本闭环与本地持久化
        static_res = sp.evaluate("""async () => {
          localStorage.removeItem('navpulse_local_v1');
          await NavApi.quickAdd('000198');
          await NavApi.quickAdd('LXTT54A');
          const insts = await NavApi.listInstruments();
          const inc = insts.find(i => i.unit_kind === 'income');
          const navInst = insts.find(i => i.unit_kind === 'nav');
          const ov0 = await NavApi.getOverview();
          // 记一笔净值型在途 + 一笔货基本金
          await NavApi.addTx({ instrument_id: navInst.provider_key, channel_org: '微众银行', side: 'BUY', order_date: '2026-12-28', amount: 10000 });
          await NavApi.addTx({ instrument_id: inc.provider_key, channel_org: '支付宝', side: 'BUY', order_date: '2026-12-20', amount: 20000 });
          await NavApi.addTx({ instrument_id: inc.provider_key, channel_org: '支付宝', side: 'DIVIDEND', order_date: '2026-12-21', amount: 25 });
          const ov = await NavApi.getOverview('2026-12-20', '2026-12-31');
          const rulesRes = await NavApi.evaluateRules();
          return {
            watchlist_count: (await NavApi.getOverview()).watchlist_metrics.length,
            confirmed_mv: ov.totals.confirmed_market_value,
            in_transit: ov.totals.in_transit,
            net_invested: ov.totals.net_invested,
            pnl: ov.totals.total_pnl,
            reconcile: ov.totals.reconcile_diff,
            rulesRes,
            has_lsjz_nav: navInst.metrics && navInst.metrics.as_of,
          };
        }""")
        ck("static_local_ledger_math", abs(static_res["confirmed_mv"] - 20025.0) < 0.05 and abs(static_res["in_transit"] - 10000) < 0.01 and abs(static_res["pnl"] - 25.0) < 0.05 and abs(static_res["reconcile"]) < 0.01, static_res)
        ck("static_watchlist_auto_metrics", static_res["watchlist_count"] >= 2 and bool(static_res["has_lsjz_nav"]), static_res)

        # 刷新页面后本地账本仍在；新开无痕上下文则完全看不到上一位访客账本
        sp.reload(wait_until="networkidle")
        sp.wait_for_selector(".app-shell")
        persisted = sp.evaluate("JSON.parse(localStorage.getItem('navpulse_local_v1')).transactions.length")
        ck("static_localstorage_persists", persisted == 3, f"持久化流水数 {persisted}（预期 3 笔）")

        # 静态页面内嵌选品搜索框无需打开弹窗即可实时出结果（Codex #31）
        click_nav(sp, "产品选品")
        sp.wait_for_timeout(500)
        hero_input = sp.locator("input[placeholder*='Ctrl+V']")
        hero_input.fill("110022")
        sp.wait_for_timeout(650)
        search_box_visible = sp.locator(".search-results-inline").first.is_visible()
        search_txt = sp.locator(".search-results-inline").first.inner_text() if search_box_visible else ""
        ck("static_hero_search_without_modal", search_box_visible and len(search_txt) > 4, search_txt[:80])
        hero_input.fill("")
        sp.wait_for_timeout(350)
        sp.screenshot(path=str(OUT / "static_products_portal.png"), full_page=False)
        report["screenshots"].append(str(OUT / "static_products_portal.png"))

        # 详情抽屉打开与 ECharts 渲染
        sp.locator("table.data-table tbody tr").first.click()
        sp.wait_for_selector(".drawer-panel canvas", timeout=8000)
        sp.wait_for_timeout(450)
        drawer_w = sp.evaluate("document.querySelector('.drawer-panel').getBoundingClientRect().width")
        ck("detail_drawer_chart_rendered", drawer_w > 350, f"抽屉宽度 {drawer_w}")
        sp.screenshot(path=str(OUT / "static_detail_drawer.png"), full_page=False)
        report["screenshots"].append(str(OUT / "static_detail_drawer.png"))
        sp.keyboard.press("Escape")
        sp.wait_for_timeout(400)

        # 新访客上下文隔离性
        sctx2 = browser.new_context(viewport={"width": 1280, "height": 800})
        sp2 = sctx2.new_page()
        attach_observers(sp2, bag, "static_guest2")
        sp2.goto(STATIC_URL + "/?mode=snapshot", wait_until="networkidle")
        sp2.wait_for_selector(".app-shell")
        other_tx_count = sp2.evaluate("JSON.parse(localStorage.getItem('navpulse_local_v1') || '{}')?.transactions?.length || 0")
        ck("static_visitor_isolation", other_tx_count == 0, f"第二访客可见流水数 {other_tx_count}")
        sctx2.close()

        ck("static_vue_warnings_clean", len(vue_warns(sp)) == 0, vue_warns(sp))
        ck("static_no_pageerrors", len(bag["pageerrors"]) - bag2_start == 0, bag["pageerrors"][bag2_start:])
        ck("no_native_dialogs_static", len(bag["native_dialogs"]) == 0)

        browser.close()

    failed = [k for k, v in checks.items() if not v["pass"]]
    report["summary"] = {"total": len(checks), "passed": len(checks) - len(failed), "failed": failed}
    (OUT / "e2e_report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\nSUMMARY:", json.dumps(report["summary"], ensure_ascii=False), flush=True)
    if failed or bag["native_dialogs"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
