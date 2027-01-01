"""本地启动入口：python run_local.py 后访问 http://127.0.0.1:8765"""
from __future__ import annotations

import os

import uvicorn

if __name__ == "__main__":
    host = os.environ.get("NAVPULSE_HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", os.environ.get("NAVPULSE_PORT", "8765")))
    uvicorn.run("app.main:app", host=host, port=port, reload=False)
