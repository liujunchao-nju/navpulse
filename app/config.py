from __future__ import annotations

import os
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("NAVPULSE_DATA_DIR", str(ROOT_DIR / "data")))
CACHE_DIR = DATA_DIR / "cache"
RAW_DIR = DATA_DIR / "raw"
FRONTEND_DIR = ROOT_DIR / "frontend"

DATA_DIR.mkdir(parents=True, exist_ok=True)
CACHE_DIR.mkdir(parents=True, exist_ok=True)
RAW_DIR.mkdir(parents=True, exist_ok=True)

DATABASE_URL = os.environ.get("NAVPULSE_DATABASE_URL", f"sqlite:///{(DATA_DIR / 'navpulse.db').as_posix()}")
DEFAULT_TENANT_ID = int(os.environ.get("NAVPULSE_TENANT_ID", "1"))
APP_ACCESS_TOKEN = os.environ.get("NAVPULSE_ACCESS_TOKEN", "")  # 非空时所有 /api 请求需带 Bearer token
ENABLE_SCHEDULER = os.environ.get("NAVPULSE_ENABLE_SCHEDULER", "1") == "1"
TZ_NAME = "Asia/Shanghai"

# 上游礼貌限速（秒）：单域名两次请求最小间隔
DOMAIN_MIN_INTERVAL = {
    "www.bocwm.cn": 1.2,
    "api.fund.eastmoney.com": 0.6,
    "fund.eastmoney.com": 0.6,
    "fundcomapi.tiantianfunds.com": 0.5,
    "fundsuggest.eastmoney.com": 0.6,
    "qt.gtimg.cn": 0.4,
    # 工行披露网关对频率敏感，强制 >=3 秒串行间隔，带浏览器 Referer
    "papi.icbc.com.cn": 3.0,
    "www.icbc.com.cn": 2.5,
    "www.icbc-ltd.com": 2.5,
    # 招行公开查询平台
    "cfweb.paas.cmbchina.com": 1.0,
    "finprod.paas.cmbchina.com": 1.0,
    # 建行公开净值网关（传统 Tran 网关，严格限速）
    "sinfo.ccb.com": 2.2,
    "finance1.ccb.com": 2.2,
    "www.ccb.com": 2.2,
}

# 示例观察池（公开代码，非推荐；快照脚本和一键演示账本默认使用，可在 UI 自行增删）
DEFAULT_FUND_CODES = ["000198", "110022"]
DEFAULT_SECIDS = ["sh510300", "sh588000", "sh600519"]
DEFAULT_REPO_SECIDS = [
    "sh204001", "sh204002", "sh204003", "sh204004", "sh204007", "sh204014",
    "sz131810", "sz131811", "sz131800",
]
