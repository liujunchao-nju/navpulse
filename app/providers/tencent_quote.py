from __future__ import annotations

import re
from datetime import datetime

from .http import ProviderError, request_text, to_float

QUOTE_URL = "https://qt.gtimg.cn/q="
KLINE_URL = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get"


def parse_kline_payload(payload: dict, secid: str) -> list[dict]:
    """解析腾讯日 K 返回（qfqday 或 day）：[date, open, close, high, low, volume]，取收盘价 close。"""
    node = (payload.get("data") or {}).get(secid) or {}
    rows = node.get("qfqday") or node.get("day") or []
    out = []
    for r in rows:
        if len(r) < 3:
            continue
        c = to_float(r[2], allow_none=True)
        if c is not None and c > 0 and len(str(r[0])) == 10:
            out.append({"date": str(r[0]), "close": c})
    out.sort(key=lambda x: x["date"])
    return out


def fetch_kline_daily(secid: str, days: int = 120) -> list[dict]:
    body, _ = request_text(
        "GET", KLINE_URL,
        params={"param": f"{secid},day,,,{min(max(days, 20), 500)},qfq"},
        headers={"Referer": "https://gu.qq.com/"}, expect_json=True,
    )
    import json
    return parse_kline_payload(json.loads(body), secid)


def normalize_secid(raw: str) -> str:
    s = (raw or "").strip().lower().replace(" ", "")
    if re.match(r"^(sh|sz|bj)\d{6}$", s):
        return s
    if re.match(r"^hk\d{5}$", s):
        return s
    if re.match(r"^us[a-z.]+$", s):
        return "us" + s[2:].upper()
    if re.match(r"^\d{6}$", s):
        if s.startswith("20"):  # 沪市国债逆回购 204xxx
            return "sh" + s
        if s[0] in ("6", "5", "9"):
            return "sh" + s
        if s[0] in ("4", "8"):
            return "bj" + s
        return "sz" + s
    if re.match(r"^\d{5}$", s):
        return "hk" + s
    raise ValueError(f"无法识别的证券代码: {raw!r}（示例：510300、sh600519、204001、00700）")


def parse_tencent_payload(text: str) -> list[dict]:
    out = []
    for m in re.finditer(r'v_([A-Za-z0-9]+)="([^"]*)"', text):
        req_sym, val = m.group(1), m.group(2)
        parts = val.split("~")
        if len(parts) < 35:
            continue
        price = to_float(parts[3], allow_none=True)
        if price is None:
            continue
        ts_raw = parts[30] or ""
        quote_dt = None
        if re.match(r"^\d{14}$", ts_raw):
            try:
                quote_dt = datetime.strptime(ts_raw, "%Y%m%d%H%M%S").isoformat(sep=" ")
            except ValueError:
                quote_dt = None
        market_prefix = req_sym[:2].lower()
        pure_code = parts[2]
        secid = market_prefix + pure_code if market_prefix in ("sh", "sz", "bj", "hk") else req_sym
        out.append({
            "secid": secid,
            "code": pure_code,
            "name": parts[1],
            "price": price,
            "prev_close": to_float(parts[4], allow_none=True),
            "open": to_float(parts[5], allow_none=True),
            "change": to_float(parts[31], allow_none=True),
            "change_pct": to_float(parts[32], allow_none=True),
            "high": to_float(parts[33], allow_none=True),
            "low": to_float(parts[34], allow_none=True),
            "quote_time": quote_dt,
        })
    return out


def fetch_quotes(secids: list[str]) -> tuple[list[dict], dict]:
    normalized = []
    for s in secids:
        try:
            n = normalize_secid(s)
            if n not in normalized:
                normalized.append(n)
        except ValueError:
            continue
    all_rows: list[dict] = []
    last_meta: dict = {}
    for i in range(0, len(normalized), 50):
        chunk = normalized[i:i + 50]
        body, last_meta = request_text(
            "GET",
            QUOTE_URL + ",".join(chunk),
            headers={"Referer": "https://gu.qq.com/"},
            encoding="gb18030",
        )
        # qt.gtimg.cn 实际为 GBK/GB18030 编码；httpx 对无 charset 的 text/html 可能误判，按 latin1 回字节再解码更稳
        # request_text 已解码为 str；若中文出现替换符，重新直接取二进制兜底见下方修复
        all_rows.extend(parse_tencent_payload(body))
    if not all_rows and normalized:
        raise ProviderError("腾讯行情未解析到有效记录（代码可能不存在或停牌格式变化）")
    return all_rows, last_meta
