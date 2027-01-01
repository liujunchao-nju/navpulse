#!/usr/bin/env python3
"""
NavPulse v2 全面浏览器端到端验收（在本地静态服务 + Playwright 路由拦截测试分片下运行）
用法：先启动 python -m http.server 8888 --directory dist_site，再运行本脚本
"""
import json
import sys
import time
from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8888/"
EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"

checks = []
def ck(name, ok, detail=""):
    checks.append((name, bool(ok), detail))
    print(("PASS  " if ok else "FAIL  ") + name + (f" | {detail}" if detail else ""), flush=True)


def make_test_shards():
    # 构建简洁 v2 分片用于确定性 E2E：包含 000001（华夏成长混合）、099999（非白名单测试基金）
    rows = [
        ["fund:000001", "000001", "华夏成长混合", "华夏基金", "nav", "2026-12-31", 0.985, None, None, "R3", "open", "fund", None],
        ["fund:099999", "099999", "测试成长全市场基金A", "测试基金公司", "nav", "2026-12-31", 1.0000, None, None, "R2", "open", "fund", None],
        ["fund:000198", "000198", "天弘余额宝货币", "天弘基金", "income", "2026-12-31", None, 0.2056, 0.752, "R1", "open", "fund", None],
        ["icbc:21GS2637", "21GS2637", "工银天天鑫添益", "工银理财", "nav", "2026-12-30", 1.1113, None, None, "R2", "open", "icbc", None],
    ]
    rows.sort(key=lambda r: r[0])
    # 行块 0
    char_shards = {}
    cp_shards = {}
    for idx, r in enumerate(rows):
        for ch in set(r[2]):
            if not ch.isascii() or not ch.isalnum():
                b = ord(ch) % 64
                char_shards.setdefault(str(b), {}).setdefault(ch, [])
                if idx not in char_shards[str(b)][ch]:
                    char_shards[str(b)][ch].append(idx)
        p2 = r[1][:2].lower()
        cp_shards.setdefault(p2, []).append(idx)
    files = {
        "aliases.json": {"WFDY1D1A01": "icbc:WFDY1D1A"},
        "cs/funds.0.json": rows,
        "cs/icbc.0.json": [r for r in rows if r[0].startswith("icbc:")],
        "cs/etfs.0.json": [["tencent:sh510300", "510300", "沪深300ETF华泰柏瑞", "华泰柏瑞", "market", "2026-12-31", 4.067, None, None, "", "open", "tencent", None]],
        "search/rows/0.json": rows,
    }
    for k, v in char_shards.items():
        files[f"search/char/{k}.json"] = v
    for k, v in cp_shards.items():
        files[f"search/cp/{k}.json"] = v
    for b in range(256):
        files[f"curves/{b}.json"] = {}
    manifest = {
        "schema": 2, "version": "e2e-v1", "generated_at": "2027-01-01 20:00:00", "generated_tz": "Asia/Shanghai",
        "cross_section": {
            "funds": {"count": 3, "hash": "fh1", "parts": ["cs/funds.0.json"], "as_of": "2026-12-31"},
            "icbc": {"count": 1, "hash": "ih1", "parts": ["cs/icbc.0.json"], "as_of": "2026-12-30"},
            "etfs": {"count": 1, "hash": "eh1", "parts": ["cs/etfs.0.json"], "as_of": "2026-12-31"},
        },
        "search_index": {"hash": "sh1", "count": len(rows), "block_size": 1000, "char_buckets": 64},
        "curve_buckets": {"count": 256, "hashes": {str(b): "cv1" for b in range(256)}},
        "aliases": {"hash": "ah1"},
        "sources_health": [{"provider": "fund", "status": "ok", "as_of": "2026-12-31", "count": 3, "checked_at": "2027-01-01"}],
        "stats": {"cross_section_total": 4, "curve_total": 0},
    }
    files["manifest.json"] = manifest
    return files, manifest, rows


def main():
    files, manifest, rows = make_test_shards()
    state = {"version": "e2e-v1"}
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=EDGE, headless=True)
        ctx = browser.new_context(viewport={"width": 1280, "height": 860}, service_workers="block")
        page = ctx.new_page()
        errors, req_shard_urls = [], []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("request", lambda r: req_shard_urls.append(r.url) if "/shards/" in r.url else None)

        def route_shards(route):
            u = route.request.url
            path = u.split("/shards/")[1].split("?")[0] if "/shards/" in u else ""
            if path == "manifest.json":
                m = json.loads(json.dumps(manifest))
                m["version"] = state["version"]
                if state["version"] != "e2e-v1":
                    m["cross_section"]["funds"]["hash"] = "fh2"
                    m["search_index"]["hash"] = "sh2"
                body = json.dumps(m, ensure_ascii=False)
            else:
                obj = files.get(path)
                if obj is None:
                    route.fulfill(status=404, content_type="application/json", body="{}")
                    return
                body = json.dumps(obj, ensure_ascii=False)
            route.fulfill(status=200, content_type="application/json", body=body)

        ctx.route("https://navpulse-sync-web.pages.dev/shards/**", route_shards)
        # 非 shards 的 sync API（subscribe-code 等）统一回 200 防止测试报错噪音
        ctx.route("https://navpulse-sync-web.pages.dev/api/**", lambda r: r.fulfill(status=200, content_type="application/json", body='{"ok":true}'))

        page.goto(BASE, wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("window.__NAV_APP__ && window.__NAV_APP__.state && window.__NAV_APP__.state.ready === true", timeout=60000)
        ck("v2 应用挂载且 runtime.ready=true（无启动死循环）", True)
        ck("首屏未加载 ECharts 大包（按需懒加载）", not any("echarts" in u.lower() and "/assets/" in u for u in req_shard_urls) and page.evaluate("() => performance.getEntriesByType('resource').filter(r => /echarts|assets/.test(r.name) && r.name.toLowerCase().includes('echarts')).length") == 0,
           str(page.evaluate("() => performance.getEntriesByType('resource').map(r => r.name.split('/').pop()).filter(n => n.toLowerCase().includes('echarts'))")))

        # 1. 桌面全局搜索 000001 -> 绝不加成 bocwm
        page.evaluate("() => window.__NAV_APP__.searchProducts('000001', { target: 'search' })")
        page.wait_for_function("window.__NAV_APP__.state.search.results.length > 0", timeout=15000)
        firstPk = page.evaluate("() => window.__NAV_APP__.state.search.results[0].provider_key")
        ck("搜索 000001 首条为 fund:000001 而非中银错配", firstPk == "fund:000001", str(firstPk))

        # 2. 搜索非白名单基金 099999 并买入，随后分片新净值发布 -> 自动更新市值
        page.evaluate("() => window.__NAV_APP__.searchProducts('099999', { target: 'search' })")
        page.wait_for_function("window.__NAV_APP__.state.search.results.some(x => x.provider_key === 'fund:099999')", timeout=15000)
        page.evaluate("""async () => {
          const app = window.__NAV_APP__;
          await app.addCandidate(app.state.search.results.find(x => x.provider_key === 'fund:099999'));
          app.openTxModal({ provider_key: 'fund:099999', title: '测试成长全市场基金A', unit_kind: 'nav' });
        }""")
        page.wait_for_timeout(300)
        # UI 真实点击“我已知确认净值”或直接调 setTxDraft 模拟输入
        page.evaluate("() => window.__NAV_APP__.setTxDraft({ confirmedMode: 'confirmed', nav: '1.0000', amount: '10000', shares: '10000' })")
        # 找 modal 里的保存按钮并真实点击
        save_btn = page.locator(".modal-card button", has_text="保存").last
        if save_btn.count() == 0:
            save_btn = page.locator("button", has_text="保存这一笔").last
        if save_btn.count() > 0:
            save_btn.click()
        else:
            page.evaluate("() => window.__NAV_APP__.submitTx()")
        page.wait_for_function("!window.__NAV_APP__.state.modal.type", timeout=10000)
        page.wait_for_timeout(400)
        pos1 = page.evaluate("() => { const p = window.__NAV_APP__.state.positions.find(x => x.instrument_id === 'fund:099999'); return p ? { mv: p.market_value, dt: p.data_tier, fp: p.price_is_cost_fallback, date: p.price_date } : null; }")
        ck("非白名单标的买入后按真实净值计市值（1.0 净值 10000 份 = 1万）", pos1 and abs(pos1["mv"] - 10000) < 0.05 and not pos1["fp"], str(pos1))

        # 更新 mock 分片：077777/099999 净值变为 1.05 归属 2027-01-01（放假前日期取 2026-12-31 保持昨日口径） -> 改为 2026-12-31 净值 1.05 或新日期？用 2026-12-31 改净值测最新市值更新即可（或日期设今天 2027-01-01 最新一期收益应更新）
        target = [r for r in files["cs/funds.0.json"] if r[0] == "fund:099999"][0]
        target[6] = 1.05
        target[5] = "2027-01-01"
        state["version"] = "e2e-v2"
        req_shard_urls.clear()
        page.evaluate("() => window.__NAV_APP__.refreshMarket({ silent: true })")
        page.wait_for_timeout(2500)
        pos2 = page.evaluate("() => { const p = window.__NAV_APP__.state.positions.find(x => x.instrument_id === 'fund:099999'); return p ? { mv: p.market_value, date: p.price_date } : null; }")
        ck("分片新净值发布后持仓市值自动更新（10000 -> 10500）无需刷新页面", pos2 and abs(pos2["mv"] - 10500) < 0.1, str(pos2))

        # 3. 删除->撤销恢复精确市值
        page.evaluate("() => { const app = window.__NAV_APP__; const tx = app.state.transactions.find(t => t.instrument_id === 'fund:099999'); app.deleteTx(tx.id); }")
        page.wait_for_timeout(400)
        mv_del = page.evaluate("() => { const p = window.__NAV_APP__.state.positions.find(x => x.instrument_id === 'fund:099999'); return p ? p.market_value : 0; }")
        page.evaluate("() => { const app = window.__NAV_APP__; const t = app.state.toasts[app.state.toasts.length - 1]; return app.runToastAction(t.id); }")
        page.wait_for_timeout(600)
        mv_undo = page.evaluate("() => { const p = window.__NAV_APP__.state.positions.find(x => x.instrument_id === 'fund:099999'); return p ? p.market_value : 0; }")
        ck("删除流水市值下降、点 Toast 撤销后精确恢复 10500", mv_del < 10 and abs(mv_undo - 10500) < 0.1, f"del={mv_del}, undo={mv_undo}")

        # 4. 记账弹窗“此刻没用的不出现”：买在途只出金额和手续费，切确认才出份额净值
        page.evaluate("() => window.__NAV_APP__.openTxModal({ provider_key: 'fund:000001', title: '华夏成长混合', unit_kind: 'nav' })")
        page.wait_for_timeout(350)
        fields_vis = page.evaluate("""() => {
          const inputs = Array.from(document.querySelectorAll('.modal-card input')).filter(e => e.offsetParent !== null);
          return inputs.map(e => e.getAttribute('placeholder') || e.className);
        }""")
        ck("买入在途弹窗可见且输入框精简（<=6 个可见输入含平台备注）", len(fields_vis) <= 6, str(fields_vis))
        page.keyboard.press("Escape")
        page.wait_for_timeout(300)

        # 5. 移动端 390px：全局搜索框可见、无横向溢出、底部 4 项完整标签
        mctx = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True, service_workers="block")
        mp = mctx.new_page()
        mctx.route("https://navpulse-sync-web.pages.dev/shards/**", route_shards)
        mctx.route("https://navpulse-sync-web.pages.dev/api/**", lambda r: r.fulfill(status=200, content_type="application/json", body='{"ok":true}'))
        mp.goto(BASE, wait_until="domcontentloaded", timeout=60000)
        mp.wait_for_function("window.__NAV_APP__ && window.__NAV_APP__.state && window.__NAV_APP__.state.ready === true", timeout=60000)
        mp.wait_for_timeout(600)
        mob = mp.evaluate("""() => {
          const inputs = Array.from(document.querySelectorAll('input')).filter(e => e.offsetParent !== null && (e.getAttribute('placeholder') || '').length > 0);
          const navBtns = Array.from(document.querySelectorAll('.mobile-nav .nav-item, nav button')).filter(e => e.offsetParent !== null).map(e => e.innerText.trim());
          return { visibleInputs: inputs.map(i => i.getAttribute('placeholder')), overflow: document.documentElement.scrollWidth > window.innerWidth + 1, navBtns };
        }""")
        ck("手机端存在可见的全局搜索输入框", any("代码" in (x or "") or "搜" in (x or "") or "名称" in (x or "") for x in mob["visibleInputs"]), str(mob["visibleInputs"]))
        ck("手机 390px 无页面级横向溢出", not mob["overflow"])
        ck("手机底部导航标签为完整词无截字（无“选品与对”）", not any(x in ("选品与对", "信号与提") for x in mob["navBtns"]), str(mob["navBtns"]))

        ck("浏览器运行期间零未捕获 JS 异常", len(errors) == 0, "; ".join(errors[:3]))

        mctx.close()
        ctx.close()
        browser.close()

    failed = [c for c in checks if not c[1]]
    print(f"\nE2E SUMMARY: {len(checks) - len(failed)}/{len(checks)} passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
