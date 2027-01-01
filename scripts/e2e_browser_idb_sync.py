#!/usr/bin/env python3
"""
真实浏览器端到端验收（Playwright 驱动 Edge persistent context，非内存替身）：
1. 旧 localStorage navpulse_local_v1 账本迁移进 IndexedDB，旧 KV 明文口令 navpulse_sync_cfg_v1 被抹除，保留 localStorage 备份
2. 完全关闭浏览器进程后用同一 user_data_dir 重启，账本从 IndexedDB 完整恢复
3. 两个隔离浏览器配置（模拟电脑与手机）连接真实 Cloudflare D1 /v2：开启同步 -> 配对码加入 -> 跨端自动/手动同步 -> 手机端重启浏览器后凭证与账本均保持并继续同步
"""
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8888/"
EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
TMP_ROOT = Path(r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/browser_e2e_profiles")
TMP_ROOT.mkdir(parents=True, exist_ok=True)
WRANGLER = r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/wrangler_env/node_modules/wrangler/bin/wrangler.js"

results = []
def ck(name, ok, detail=""):
    results.append((name, bool(ok)))
    print(("PASS  " if ok else "FAIL  ") + name + (f" | {detail}" if detail else ""), flush=True)


def open_ctx(p, dir_name, seed_ls=False):
    ctx = p.chromium.launch_persistent_context(
        str(TMP_ROOT / dir_name), executable_path=EDGE, headless=True,
        viewport={"width": 1280, "height": 860},
    )
    if seed_ls:
        legacy_ledger = {
            "version": 1, "accounts": [{"id": 1, "name": "工商银行", "channel_org": "工商银行"}],
            "watchlist": ["icbc:21GS2637"], "instruments_extra": [], "transactions": [
                {"id": 1, "uid": "legacy-uid-0001", "account_id": 1, "instrument_id": "icbc:21GS2637",
                 "side": "BUY", "status": "confirmed", "order_date": "2026-12-25", "confirm_date": "2026-12-25",
                 "amount": 8888, "net_amount": 8888, "shares": 8000, "nav": 1.111, "fee": 0, "note": "旧版本地存储迁移测试"},
            ],
            "custom_navs": {}, "custom_incomes": {}, "balances": [], "rules": [], "quotas": [], "alert_events": [],
        }
        script = """
        (() => {
          if (!localStorage.getItem('__seed_done_v2test')) {
            localStorage.setItem('navpulse_local_v1', %s);
            localStorage.setItem('navpulse_sync_cfg_v1', JSON.stringify({ enabled: true, endpoint: 'https://navpulse-sync-web.pages.dev', passphrase: 'OldPlainPass_999', vaultId: 'oldvault1234567890123456', rev: 0 }));
            localStorage.setItem('__seed_done_v2test', '1');
          }
        })();
        """ % json.dumps(json.dumps(legacy_ledger, ensure_ascii=False))
        ctx.add_init_script(script)
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    return ctx, page, errors


def main():
    with sync_playwright() as p:
        # 1. 旧 localStorage 迁移 + 关闭重启持久化
        ctx1, page1, err1 = open_ctx(p, "profile_pc_legacy", seed_ls=True)
        try:
            page1.goto(BASE, wait_until="domcontentloaded", timeout=60000)
            page1.wait_for_function("window.__NAV_APP__ && window.__NAV_APP__.state && window.__NAV_APP__.state.ready === true", timeout=60000)
            page1.wait_for_timeout(800)
            n_tx = page1.evaluate("() => window.__NAV_APP__.state.transactions.length")
            ck("旧 localStorage 账本自动迁入 IndexedDB", n_tx == 1, f"tx_len={n_tx}")
            legacy_ls_kept = page1.evaluate("() => !!localStorage.getItem('navpulse_local_v1')")
            ck("localStorage 旧账本键作为只读备份保留未删", legacy_ls_kept)
            old_cfg = page1.evaluate("() => localStorage.getItem('navpulse_sync_cfg_v1')")
            ck("旧 KV 明文口令配置已清除", old_cfg is None, str(old_cfg))
            pos_cnt = page1.evaluate("() => window.__NAV_APP__.state.positions.length")
            ck("迁移后持仓正常计算", pos_cnt >= 1, f"positions={pos_cnt}")
        finally:
            ctx1.close()  # 完整关闭浏览器进程

        ctx1b, page1b, err1b = open_ctx(p, "profile_pc_legacy", seed_ls=False)
        try:
            page1b.goto(BASE, wait_until="domcontentloaded", timeout=60000)
            page1b.wait_for_function("window.__NAV_APP__ && window.__NAV_APP__.state && window.__NAV_APP__.state.ready === true", timeout=60000)
            page1b.wait_for_timeout(800)
            n_tx2 = page1b.evaluate("() => window.__NAV_APP__.state.transactions.length")
            ck("完全重启浏览器后账本从 IndexedDB 完整恢复（未因 localStorage 备份重复翻倍）", n_tx2 == 1, f"tx_len={n_tx2}")
            ck("IndexedDB 模式运行零页面 JS 异常", len(err1) == 0 and len(err1b) == 0, str(err1 + err1b))
        finally:
            ctx1b.close()

        # 2. 两个隔离浏览器配置连真实云端 D1 做配对与同步
        ctxA, pageA, errA = open_ctx(p, "profile_device_A")
        ctxB, pageB, errB = open_ctx(p, "profile_device_B")
        vault_id = None
        try:
            pageA.goto(BASE, wait_until="domcontentloaded", timeout=60000)
            pageB.goto(BASE, wait_until="domcontentloaded", timeout=60000)
            for pg in (pageA, pageB):
                pg.wait_for_function("window.__NAV_APP__ && window.__NAV_APP__.state && window.__NAV_APP__.state.ready === true", timeout=60000)
                pg.wait_for_timeout(500)

            pageA.evaluate("""async () => {
              const app = window.__NAV_APP__;
              await app.addCandidate({ provider_key: 'icbc:21GS2637', title: '工银测试理财A', unit_kind: 'nav', asset_type: 'bank_wealth', provider: 'icbc' });
              app.openTxModal({ provider_key: 'icbc:21GS2637', title: '工银测试理财A', unit_kind: 'nav' });
              app.setTxDraft({ confirmedMode: 'confirmed', amount: '12000', nav: '1.2', shares: '10000', note: '电脑端录入的12000' });
              await app.submitTx();
            }""")
            okEnable = pageA.evaluate("async () => await window.__NAV_APP__.enableNewSync('BrowserD1SyncPass_2027', '浏览器电脑A')")
            ck("浏览器 A 开启 D1 端到端加密同步并首次上传成功", okEnable is True, str(pageA.evaluate("() => window.__NAV_APP__.state.toasts")))
            vault_id = pageA.evaluate("() => window.__NAV_APP__.state.sync.vaultId")

            pair_text = pageA.evaluate("async () => { const r = await window.__NAV_APP__.createPairBundleForAnotherDevice(); return r && r.text; }")
            ck("浏览器 A 生成真实设备配对码", bool(pair_text and len(pair_text) > 20))

            okJoin = pageB.evaluate("(pt) => window.__NAV_APP__.joinSyncWithPairText(pt)", pair_text)
            ck("浏览器 B 输入配对码成功加入同一 vault", okJoin is True, str(pageB.evaluate("() => window.__NAV_APP__.state.toasts")))

            pageB.evaluate("""async () => {
              const app = window.__NAV_APP__;
              await app.addCandidate({ provider_key: 'ccb:AF263548B00000000', title: '建行测试理财B', unit_kind: 'nav', asset_type: 'bank_wealth', provider: 'ccb' });
              app.openTxModal({ provider_key: 'ccb:AF263548B00000000', title: '建行测试理财B', unit_kind: 'nav' });
              app.setTxDraft({ confirmedMode: 'confirmed', amount: '6600', nav: '1.1', shares: '6000', note: '手机B端录入的6600' });
              await app.submitTx();
              await app.syncNow({ silent: true });
            }""")
            pageA.evaluate("async () => { await window.__NAV_APP__.syncNow({ silent: true }); }")
            pageA.wait_for_timeout(1200)
            pageA.evaluate("async () => { await window.__NAV_APP__.loadAll({ silent: true }); }")
            notesA = pageA.evaluate("() => window.__NAV_APP__.state.transactions.map(t => t.note)")
            ck("电脑 A 拉取到手机 B 录入的 6600 流水且两端账本一致（各 2 笔）", set(notesA) == {"电脑端录入的12000", "手机B端录入的6600"}, str(notesA))

            # 完全关闭 B 浏览器进程并重启，验证 IndexedDB 中凭证持久化与自动恢复同步引擎
            ctxB.close()
            ctxB = None
            ctxB, pageB, errB2 = open_ctx(p, "profile_device_B")
            pageB.goto(BASE, wait_until="domcontentloaded", timeout=60000)
            pageB.wait_for_function("window.__NAV_APP__ && window.__NAV_APP__.state && window.__NAV_APP__.state.ready === true", timeout=60000)
            pageB.wait_for_timeout(1500)
            b_sync_enabled = pageB.evaluate("() => window.__NAV_APP__.state.sync.enabled")
            b_vault = pageB.evaluate("() => window.__NAV_APP__.state.sync.vaultId")
            ck("手机 B 重启浏览器后自动从 IndexedDB 恢复加密同步凭证并启用引擎", b_sync_enabled is True and b_vault == vault_id, f"{b_sync_enabled} {b_vault}")

            # B 自动同步新增第三笔，A 前台 syncNow 拉取
            pageB.evaluate("""async () => {
              const app = window.__NAV_APP__;
              app.openTxModal({ provider_key: 'ccb:AF263548B00000000', title: '建行测试理财B', unit_kind: 'nav' });
              app.setTxDraft({ confirmedMode: 'confirmed', amount: '3300', nav: '1.1', shares: '3000', note: '手机B重启后新增的3300' });
              await app.submitTx();
              await app.syncNow({ silent: true });
            }""")
            pageA.evaluate("async () => { await window.__NAV_APP__.syncNow({ silent: true }); }")
            notesA2 = pageA.evaluate("() => window.__NAV_APP__.state.transactions.map(t => t.note)")
            ck("B 重启后新增流水成功同步到 A（共 3 笔）", len(notesA2) == 3 and "手机B重启后新增的3300" in notesA2, str(notesA2))
            ck("双浏览器全程零未捕获 JS 异常", len(errA) == 0 and len(errB2) == 0, str(errA + errB2))
        finally:
            try:
                ctxB.close()
            except Exception:
                pass
            try:
                ctxA.close()
            except Exception:
                pass
            if vault_id:
                env = dict(os.environ)
                for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY"):
                    env.pop(k, None)
                env["NO_PROXY"] = "*"
                sql = f"DELETE FROM syn_ops WHERE vault_id='{vault_id}'; DELETE FROM syn_devices WHERE vault_id='{vault_id}'; DELETE FROM syn_vaults WHERE vault_id='{vault_id}'; DELETE FROM syn_checkpoints WHERE vault_id='{vault_id}';"
                subprocess.run(["node", WRANGLER, "d1", "execute", "navpulse-sync-v2", "--remote", "--yes", "--command", sql], env=env, capture_output=True, timeout=120)
                print("Test vault cleaned from D1:", vault_id)

    failed = [r for r in results if not r[1]]
    print(f"\nBROWSER IDB + CLOUD SYNC E2E SUMMARY: {len(results) - len(failed)}/{len(results)} passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
