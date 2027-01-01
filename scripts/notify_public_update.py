"""公开净值披露变化提醒（可选零成本推送：配置 Secrets.SERVERCHAN_SENDKEY 后自动启用）。

隐私与合规边界：
- 只读取公开快照中公开产品的 `metrics.as_of`（净值归属日）变化，绝不包含任何个人持仓、份额或金额；
- 未配置 Server酱 SendKey 时直接跳过（退出码 0，不影响构建与部署）；
- 发送失败只打印告警并以 0 退出（continue-on-error 双保险），绝不把提醒故障拖垮整个发布流程。
"""
from __future__ import annotations

import json
import os
import sys
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def load_json(p: str | Path):
    p = Path(p)
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None


def detect_new_disclosures(cur: dict, prev: dict | None, watch_codes: list[str] | None = None) -> list[str]:
    if not prev:
        return []
    prev_map = {it.get("provider_key"): it for it in (prev.get("instruments") or [])}
    notes = []
    for it in cur.get("instruments") or []:
        pk = it.get("provider_key")
        code = it.get("share_code") or it.get("fund_code") or pk
        if watch_codes and code not in watch_codes and pk not in watch_codes:
            continue
        cur_asof = ((it.get("metrics") or {}).get("as_of")) or ""
        prev_asof = (((prev_map.get(pk) or {}).get("metrics") or {}).get("as_of")) or ""
        if cur_asof and prev_asof and cur_asof > prev_asof:
            notes.append(f"{(it.get('name') or code)[:24]}（代码 {code}）：净值归属日 {prev_asof} → {cur_asof}")
    return notes


def main() -> int:
    sendkey = (os.environ.get("SERVERCHAN_SENDKEY") or "").strip()
    cur = load_json(ROOT / "frontend" / "data" / "snapshot.json")
    prev_path = os.environ.get("PREV_SNAPSHOT_FILE") or (ROOT / "frontend" / "data" / "snapshot_prev.json")
    prev = load_json(prev_path)

    if not cur:
        print("[notify] snapshot.json missing, skip")
        return 0
    changes = detect_new_disclosures(cur, prev)
    print(f"[notify] detected {len(changes)} public disclosure updates")
    if not changes:
        return 0
    if not sendkey:
        print("[notify] SERVERCHAN_SENDKEY not configured; skip push (summary in step log):\n" + "\n".join(changes[:10]))
        return 0

    site_url = os.environ.get("PUBLIC_SITE_URL") or "https://liujunchao-nju.github.io/navpulse/"
    title = f"份额观测台：{len(changes)} 只产品净值已更新"
    desp_lines = [
        "以下公开产品已有新净值/万份收益披露（数据时点以页面为准）：",
        "",
        *[f"- {c}" for c in changes[:15]],
        "",
        f"[点这里打开份额观测台查看你的昨日收益]({site_url}?mode=snapshot)",
        "",
        "> 本提醒仅含公开披露日期变化，不涉及任何个人持仓信息。不构成投资建议。",
    ]
    try:
        url = f"https://sctapi.ftqq.com/{urllib.parse.quote(sendkey)}.send"
        data = urllib.parse.urlencode({"title": title, "desp": "\n".join(desp_lines)}).encode("utf-8")
        req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/x-www-form-urlencoded", "User-Agent": "NavPulse-Notify"})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=15) as resp:
            body = resp.read().decode("utf-8", errors="replace")
        print("[notify] Server酱 response:", body[:200])
    except Exception as exc:
        print(f"[notify] Server酱 push failed (non-fatal): {exc}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
