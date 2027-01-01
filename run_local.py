"""本地启动入口：python run_local.py 后访问 http://127.0.0.1:8765。

安全保护：监听非本机回环地址（如 0.0.0.0 局域网开放）时，必须设置 NAVPULSE_ACCESS_TOKEN，
否则拒绝启动，避免私人持仓与写接口裸露给局域网陌生人。
"""
from __future__ import annotations

import os
import sys

import uvicorn

LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def main() -> None:
    host = os.environ.get("NAVPULSE_HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", os.environ.get("NAVPULSE_PORT", "8765")))
    token = os.environ.get("NAVPULSE_ACCESS_TOKEN", "").strip()
    if host not in LOOPBACK_HOSTS and not token:
        print(
            f"[安全拦截] 监听地址 {host} 会向局域网/公网开放，但未设置 NAVPULSE_ACCESS_TOKEN。\n"
            "请先设置环境变量 NAVPULSE_ACCESS_TOKEN=你的强口令 后再启动；或保持默认 127.0.0.1 仅本机访问。",
            file=sys.stderr,
        )
        sys.exit(2)
    uvicorn.run("app.main:app", host=host, port=port, reload=False)


if __name__ == "__main__":
    main()
