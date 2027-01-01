#!/usr/bin/env python3
"""冷启动性能实测（移动 4x CPU + 10Mbps 限速）与深浅色/手机截图视觉走查"""
import json
import math
from pathlib import Path
from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:8888/"
EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
OUT = Path(r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/visual_perf_audit")
OUT.mkdir(parents=True, exist_ok=True)


def make_shards():
    rows = []
    for i in range(120):
        code = f"{70000 + i:06d}"
        rows.append([f"fund:{code}", code, f"稳健日日增利货币{i}号", "华夏基金" if i % 2 else "天弘基金", "income", "2026-12-31",
                     None, round(0.2 + (i % 25) * 0.03, 4), round(1.1 + (i % 20) * 0.08, 3), "R1", "open", "fund", None])
    for i in range(30):
        code = f"{21000 + i:05d}A"
        rows.append([f"icbc:21GS{2600+i}", f"21GS{2600+i}", f"工银天天鑫添益{i}号", "工银理财", "nav", "2026-12-31",
                     round(1.01 + i * 0.003, 4), None, None, "R2", "open", "icbc", None])
    rows.append(["fund:000001", "000001", "华夏成长混合", "华夏基金", "nav", "2026-12-31", 0.985, None, None, "R3", "open", "fund", None])
    rows.sort(key=lambda r: r[0])

    char_shards, cp_shards = {}, {}
    for idx, r in enumerate(rows):
        for ch in set(r[2]):
            if not ch.isascii() or not ch.isalnum():
                b = ord(ch) % 64
                char_shards.setdefault(str(b), {}).setdefault(ch, [])
                if idx not in char_shards[str(b)][ch]:
                    char_shards[str(b)][ch].append(idx)
        cp_shards.setdefault(r[1][:2].lower(), []).append(idx)

    # 给持仓产品构建 60 天曲线
    curve_bucket_map = {}
    def bucket_of(pk):
        h = 2166136261
        for ch in pk:
            h ^= ord(ch)
            h = (h * 16777619) & 0xffffffff
        return h % 256

    curves = {}
    pts = []
    for d in range(60):
        day = f"2026-{10 + (d // 30):02d}-{1 + (d % 28):02d}" if d < 30 else f"2026-11-{1 + (d % 28):02d}"
        pts.append({"date": f"2026-11-{d:02d}" if d < 28 else f"2026-12-{d-27:02d}", "unit_nav": round(1.05 + d * 0.0015, 5), "acc_nav": round(1.05 + d * 0.0015, 5), "change_pct": 0.15})
    # 标准 packedCurve: 读取 shardCodec 测试过的结构，这里直接用对象字段兼容查看 marketStore.unpackCurve
    files = {
        "aliases.json": {"WFDY1D1A01": "icbc:WFDY1D1A"},
        "cs/funds.0.json": [r for r in rows if r[0].startswith("fund:")],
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
        "schema": 2, "version": "visual-v1", "generated_at": "2027-01-01 20:00:00", "generated_tz": "Asia/Shanghai",
        "cross_section": {
            "funds": {"count": len(files["cs/funds.0.json"]), "hash": "fh1", "parts": ["cs/funds.0.json"], "as_of": "2026-12-31"},
            "icbc": {"count": len(files["cs/icbc.0.json"]), "hash": "ih1", "parts": ["cs/icbc.0.json"], "as_of": "2026-12-31"},
            "etfs": {"count": 1, "hash": "eh1", "parts": ["cs/etfs.0.json"], "as_of": "2026-12-31"},
        },
        "search_index": {"hash": "sh1", "count": len(rows), "block_size": 1000, "char_buckets": 64},
        "curve_buckets": {"count": 256, "hashes": {str(b): "cv1" for b in range(256)}},
        "aliases": {"hash": "ah1"},
        "sources_health": [{"provider": "fund", "status": "ok", "as_of": "2026-12-31", "count": 121, "checked_at": "2027-01-01"}],
        "stats": {"cross_section_total": len(rows), "curve_total": 0},
    }
    files["manifest.json"] = manifest
    return files


def route_shards_factory(files):
    def route_shards(route):
        u = route.request.url
        path = u.split("/shards/")[1].split("?")[0]
        obj = files.get(path)
        if obj is None:
            route.fulfill(status=404, content_type="application/json", body="{}")
        else:
            route.fulfill(status=200, content_type="application/json", body=json.dumps(obj, ensure_ascii=False))
    return route_shards


def main():
    files = make_shards()
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=EDGE, headless=True)
        # 1. 移动冷启动 4x CPU + 10Mbps 性能
        ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True, service_workers="block")
        page = ctx.new_page()
        ctx.route("https://navpulse-sync-web.pages.dev/shards/**", route_shards_factory(files))
        ctx.route("https://navpulse-sync-web.pages.dev/api/**", lambda r: r.fulfill(status=200, content_type="application/json", body='{"ok":true}'))
        cdp = ctx.new_cdp_session(page)
        cdp.send("Network.enable")
        cdp.send("Network.emulateNetworkConditions", {"offline": False, "latency": 80, "downloadThroughput": 10 * 1024 * 1024 / 8, "uploadThroughput": 2 * 1024 * 1024 / 8})
        cdp.send("Emulation.setCPUThrottlingRate", {"rate": 4})
        page.goto(BASE, wait_until="domcontentloaded", timeout=90000)
        page.wait_for_function("window.__NAV_APP__ && window.__NAV_APP__.state && window.__NAV_APP__.state.ready === true", timeout=90000)
        perf = page.evaluate("""() => {
          const nav = performance.getEntriesByType('navigation')[0] || {};
          const res = performance.getEntriesByType('resource');
          const jsCss = res.filter(r => /\\.(js|css)$/.test(new URL(r.name).pathname));
          return {
            domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd || 0),
            loadEventMs: Math.round(nav.loadEventEnd || 0),
            jsCssCount: jsCss.length,
            transferKB: Math.round(jsCss.reduce((s, r) => s + (r.transferSize || 0), 0) / 1024),
            echartsLoaded: res.some(r => r.name.toLowerCase().includes('echarts')),
            resources: jsCss.map(r => ({ name: r.name.split('/').pop(), kb: Math.round((r.transferSize || 0)/1024) })),
          };
        }""")
        perf["ready_wall_ms_throttled"] = None
        print("MOBILE 4xCPU/10Mbps COLD LOAD:", json.dumps(perf, ensure_ascii=False, indent=2))

        # 页面内构造演示持仓以便视觉走查（直接走 runtime API）
        page.evaluate("""async () => {
          const app = window.__NAV_APP__;
          await app.addCandidate({ provider_key: 'icbc:21GS2637', title: '工银天天鑫添益', unit_kind: 'nav', asset_type: 'bank_wealth', provider: 'icbc' }, { silent: true });
          app.openTxModal({ provider_key: 'icbc:21GS2637', title: '工银天天鑫添益', unit_kind: 'nav' });
          app.setTxDraft({ confirmedMode: 'confirmed', amount: '20000', nav: '1.1113', shares: '18000', note: '年终奖配置' });
          await app.submitTx();
          await app.addCandidate({ provider_key: 'fund:000001', title: '华夏成长混合', unit_kind: 'nav', asset_type: 'fund', provider: 'fund' }, { silent: true });
          app.openTxModal({ provider_key: 'fund:000001', title: '华夏成长混合', unit_kind: 'nav' });
          app.setTxDraft({ confirmedMode: 'confirmed', amount: '10000', nav: '0.985', shares: '10152', note: '' });
          await app.submitTx();
          app.closeModal(true);
          app.go('today');
          await app.loadAll({ silent: true });
        }""")
        page.wait_for_timeout(500)
        page.evaluate("() => window.__NAV_APP__.rt.toastMgr.clearAll()")
        page.wait_for_timeout(400)
        page.screenshot(path=str(OUT / "mobile_light_today.png"))

        # 手机选品页（建行 tab）
        page.evaluate("() => window.__NAV_APP__.go('picker')")
        page.wait_for_timeout(1200)
        page.screenshot(path=str(OUT / "mobile_light_picker.png"))
        ctx.close()

        # 2. 桌面浅/深色走查
        dctx = browser.new_context(viewport={"width": 1440, "height": 900}, service_workers="block")
        dp = dctx.new_page()
        dctx.route("https://navpulse-sync-web.pages.dev/shards/**", route_shards_factory(files))
        dctx.route("https://navpulse-sync-web.pages.dev/api/**", lambda r: r.fulfill(status=200, content_type="application/json", body='{"ok":true}'))
        dp.goto(BASE, wait_until="domcontentloaded")
        dp.wait_for_function("window.__NAV_APP__ && window.__NAV_APP__.state && window.__NAV_APP__.state.ready === true", timeout=60000)
        dp.evaluate("""async () => {
          const app = window.__NAV_APP__;
          await app.addCandidate({ provider_key: 'icbc:21GS2637', title: '工银天天鑫添益', unit_kind: 'nav', asset_type: 'bank_wealth', provider: 'icbc' });
          app.openTxModal({ provider_key: 'icbc:21GS2637', title: '工银天天鑫添益', unit_kind: 'nav' });
          app.setTxDraft({ confirmedMode: 'confirmed', amount: '20000', nav: '1.1113', shares: '18000', note: '' });
          await app.submitTx();
          app.closeModal(true);
          await app.addCandidate({ provider_key: 'fund:000001', title: '华夏成长混合', unit_kind: 'nav', asset_type: 'fund', provider: 'fund' });
          app.openTxModal({ provider_key: 'fund:000001', title: '华夏成长混合', unit_kind: 'nav' });
          app.setTxDraft({ confirmedMode: 'confirmed', amount: '10000', nav: '0.985', shares: '10152' });
          await app.submitTx();
          app.closeModal(true);
          app.go('today');
          await app.loadAll({ silent: true });
        }""")
        dp.wait_for_timeout(500)
        dp.evaluate("() => window.__NAV_APP__.rt.toastMgr.clearAll()")
        dp.wait_for_timeout(400)
        dp.screenshot(path=str(OUT / "desktop_light_today.png"))
        dp.evaluate("() => window.__NAV_APP__.setTheme('dark')")
        dp.wait_for_timeout(800)
        dp.screenshot(path=str(OUT / "desktop_dark_today.png"))
        overflow = dp.evaluate("() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, errors: window.__APP_ERRORS__ })")
        print("DESKTOP CHECK:", json.dumps(overflow, ensure_ascii=False))
        browser.close()


if __name__ == "__main__":
    main()
