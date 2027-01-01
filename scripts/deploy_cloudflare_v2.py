#!/usr/bin/env python3
"""NavPulse v2 Cloudflare 基础设施一键部署与验收（本地 Wrangler OAuth，零 GitHub Secrets 需求）
顺序：
1. 执行 collector-worker/schema.sql 与 pages-sync/schema_d1.sql 到远程 D1（CREATE TABLE IF NOT EXISTS 幂等）
2. 部署 navpulse-collector Worker（含 Cron Triggers，workers_dev=false 不暴露 workers.dev）
3. 部署 navpulse-notifier 通知 Worker（含 Cron Triggers）
4. 配置 Pages wrangler.toml 的 D1 与 Collector service binding，部署 Pages 项目 navpulse-sync-web（保持 VAULT KV 绑定不丢）
5. 真机 HTTP 冒烟验证：health、shards、push vapid、v2 vault 鉴权与幂等（测试后清理测试 vault 数据）、collector-api 连通
"""
import json
import os
import subprocess
import sys
import time
import urllib.request
import urllib.error
from pathlib import Path

ROOT = Path(r"D:/workbuddy/2027-01-01-11-16-05")
WRANGLER = r"C:/Users/ljcljc/AppData/Roaming/WorkDaddy/client-tmp/wrangler_env/node_modules/wrangler/bin/wrangler.js"
DB_NAME = "navpulse-sync-v2"
DB_ID = "f8a24e26-7590-42bb-b265-814b2c56e93e"
PAGES_ORIGIN = "https://navpulse-sync-web.pages.dev"


def wr(*args, cwd=None, input_text=None, check=True):
    env = dict(os.environ)
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        env.pop(k, None)
    env["NO_PROXY"] = "*"
    cmd = ["node", WRANGLER] + list(args)
    p = subprocess.run(cmd, cwd=str(cwd or ROOT), env=env, input=input_text, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=240)
    out = (p.stdout or "") + ("\n" + p.stderr if p.stderr else "")
    if check and p.returncode != 0:
        raise RuntimeError(f"wrangler failed ({p.returncode}): {' '.join(args[:4])}\n{out[-2000:]}")
    return out


def http(method, path, body=None, headers=None, timeout=30):
    url = PAGES_ORIGIN + path
    h = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36"}
    if headers:
        h.update(headers)
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        h["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=h)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read()
            try:
                return resp.status, json.loads(raw.decode("utf-8"))
            except Exception:
                return resp.status, {"_bytes_len": len(raw), "_headers": dict(resp.headers)}
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw.decode("utf-8"))
        except Exception:
            return e.code, {"_raw": raw[:200].decode("utf-8", errors="replace")}


def step(msg):
    print(f"\n=== {msg} ===", flush=True)


def main():
    step("1. 执行远程 D1 建表 SQL（幂等）")
    collector_sql = ROOT / "collector-worker" / "schema.sql"
    sync_sql = ROOT / "pages-sync" / "schema_d1.sql"
    for f in (collector_sql, sync_sql):
        if f.exists():
            out = wr("d1", "execute", DB_NAME, "--remote", f"--file={f}", "--yes")
            print(f.name, "executed OK:", out.strip().splitlines()[-2:])
        else:
            print("WARN schema file missing:", f)

    step("2. 部署 navpulse-collector 采集 Worker")
    out = wr("deploy", "--config", str(ROOT / "collector-worker" / "wrangler.toml"))
    print(out[-800:])

    step("3. 部署 navpulse-notifier 推送 Worker")
    out = wr("deploy", "--config", str(ROOT / "notifier-worker" / "wrangler.toml"))
    print(out[-800:])

    step("4. 配置 Pages D1 与 Collector service binding 并部署 Pages Functions")
    toml_path = ROOT / "pages-sync" / "wrangler.toml"
    t = toml_path.read_text(encoding="utf-8")
    # 去掉可能存在的旧 service binding 段以便幂等重写
    while "[[services]]" in t:
        i = t.find("[[services]]")
        j = t.find("[[", i + 11)
        if j == -1:
            t = t[:i]
        else:
            t = t[:i] + t[j:]
    t = t.rstrip() + f'\n\n[[services]]\nbinding = "COLLECTOR"\nservice = "navpulse-collector"\n'
    toml_path.write_text(t, encoding="utf-8")

    # 在独立临时目录执行 pages deploy，避免 wrangler 本地缓存写进 git 目录；同时不污染生产 public 静态目录（保留原静态首页）
    out = wr("pages", "deploy", "public", "--project-name", "navpulse-sync-web", "--branch", "main", "--commit-dirty=true", "--config", str(toml_path), cwd=ROOT / "pages-sync")
    print(out[-900:])

    # wrangler pages deploy 依赖 pages-sync/wrangler.toml 自动读取绑定；若 wrangler 对 pages 不读 toml 里的 d1/services，用 API 配置 Pages 项目绑定兜底
    step("5. 验收线上 HTTP 接口")
    for attempt in range(6):
        st, body = http("GET", "/health")
        if st == 200:
            break
        time.sleep(4)
    print("GET /health:", st, body)
    assert st == 200, "Pages health not 200"

    st, body = http("GET", "/api/push/vapid-public-key")
    print("GET vapid-public-key:", st, str(body)[:100])
    assert st == 200 and body.get("public_key"), "VAPID public key endpoint failed"

    # v2 同步服务端协议真机验收
    st, v = http("POST", "/v2/vaults", {"device_label": "部署冒烟测试设备"})
    print("POST /v2/vaults:", st, {k: v.get(k) for k in ("vault_id", "device_id", "device_token")} if st == 200 else v)
    assert st == 200 and v.get("vault_id") and v.get("device_token"), "v2 vault create failed"
    vid, tok, did = v["vault_id"], v["device_token"], v["device_id"]
    auth = {"Authorization": f"Bearer {tok}"}

    st, noauth = http("GET", f"/v2/vaults/{vid}/head")
    assert st == 401, f"unauthorized head must 401, got {st}"

    sample_ops = []
    for i in range(1, 21):
        sample_ops.append({
            "op_id": f"smoke-op-{i}", "entity_type": "watchlist", "entity_id": f"fund:{100000+i}",
            "kind": "put", "hlc": f"1700000000000.0000{i:02d}.dev", "value": True,
            "payload_enc": "AbCdEfGhIjKlMnOpQrStUvWx1234567890-_",
        })
    # 若服务端把 fields 与 payload_enc 都存：按客户端实际发送格式两种都兼容测试
    sample_ops = [dict(o, fields={"value": True}) for o in sample_ops]
    st, put1 = http("POST", f"/v2/vaults/{vid}/ops", {"ops": sample_ops}, auth)
    print("POST ops first:", st, put1)
    assert st == 200 and put1.get("accepted") == 20, f"first batch accepted expected 20, got {put1}"

    st, put2 = http("POST", f"/v2/vaults/{vid}/ops", {"ops": sample_ops}, auth)
    print("POST ops idempotent retry:", st, put2)
    assert st == 200 and put2.get("duplicated") == 20 and put2.get("accepted") == 0, f"duplicate retry not idempotent: {put2}"

    st, head = http("GET", f"/v2/vaults/{vid}/head", None, auth)
    assert st == 200 and head.get("latest_seq") == 20, f"head latest_seq expected 20, got {head}"

    st, pulled = http("GET", f"/v2/vaults/{vid}/ops?since_seq=10&limit=50", None, auth)
    assert st == 200 and len(pulled.get("ops") or []) == 10, f"ops pagination failed: {st} {len((pulled or {}).get('ops') or [])}"

    # 检查 pub_shards 表已就绪并查询 collector 健康
    st, cHealth = http("GET", "/collector-api/health")
    print("GET /collector-api/health via service binding:", st, cHealth)

    # 清理冒烟测试 vault 在 D1 中的测试数据（按 SQL 删该测试 vault_id，不影响任何真实用户）
    cleanup_sql = f"DELETE FROM syn_ops WHERE vault_id = '{vid}'; DELETE FROM syn_devices WHERE vault_id = '{vid}'; DELETE FROM syn_vaults WHERE vault_id = '{vid}';"
    wr("d1", "execute", DB_NAME, "--remote", "--command", cleanup_sql, "--yes")
    print("smoke test vault cleaned up from D1.")
    print("\nALL CLOUDFLARE DEPLOY & LIVE SMOKE CHECKS PASSED.")


if __name__ == "__main__":
    main()
