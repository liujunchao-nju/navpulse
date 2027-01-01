from __future__ import annotations

import gzip
import hashlib
import json
import os
import random
import threading
import time
from datetime import date, datetime
from pathlib import Path
from urllib.parse import urlparse

import ssl

import httpx

from ..config import DOMAIN_MIN_INTERVAL, RAW_DIR

# 工行等部分国有大行网关仍使用 TLS 旧版重协商，OpenSSL 3 默认禁用（Windows curl/浏览器可正常访问）
_LEGACY_TLS_SUFFIXES = ("icbc.com.cn", "icbc-ltd.com", "95588.com.cn", "ccb.com", "ccb.cn", "ccbwm.com")

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


class ProviderError(RuntimeError):
    """上游请求失败、反爬拦截、结构变更或响应口径异常。"""


class RateLimiter:
    """按域名串行最小间隔限速（线程安全）。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._next_ok: dict[str, float] = {}

    def wait(self, host: str, min_interval: float) -> None:
        with self._lock:
            now = time.monotonic()
            target = self._next_ok.get(host, 0.0)
            slot = max(now, target)
            sleep_s = slot - now
            self._next_ok[host] = slot + min_interval
        if sleep_s > 0:
            # 完整睡满预约间隔，严禁截断导致实际间隔小于 min_interval
            time.sleep(sleep_s)


_limiter = RateLimiter()


def _legacy_ssl_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    # SSL_OP_LEGACY_SERVER_CONNECT = 0x00000004（OpenSSL 3 允许服务端发起旧版重协商）
    ctx.options |= getattr(ssl, "SSL_OP_LEGACY_SERVER_CONNECT", 0x4)
    try:
        ctx.set_ciphers("DEFAULT:@SECLEVEL=1")
    except ssl.SSLError:
        pass
    return ctx


def _client(allow_redirects: bool = True, legacy_tls: bool = False) -> httpx.Client:
    # 默认直连境内数据源（trust_env=False），避免本机 Clash/海外节点触发 WAF 412；
    # 用户若部署在必须走代理的环境，可显式设置 NAVPULSE_PROXY_URL。
    proxy = os.environ.get("NAVPULSE_PROXY_URL") or None
    kwargs = {}
    if legacy_tls:
        kwargs["verify"] = _legacy_ssl_context()
    return httpx.Client(
        trust_env=False,
        proxy=proxy,
        timeout=httpx.Timeout(25.0, connect=12.0),
        headers={"User-Agent": UA, "Accept-Language": "zh-CN,zh;q=0.9"},
        follow_redirects=allow_redirects,
        max_redirects=5,
        **kwargs,
    )

_POOL_LOCK = threading.Lock()
_CLIENT_POOL: dict[tuple[bool, bool], httpx.Client] = {}


def _pooled_client(allow_redirects: bool = True, legacy_tls: bool = False) -> httpx.Client:
    key = (bool(allow_redirects), bool(legacy_tls))
    with _POOL_LOCK:
        c = _CLIENT_POOL.get(key)
        if c is None or c.is_closed:
            c = _client(allow_redirects=allow_redirects, legacy_tls=legacy_tls)
            _CLIENT_POOL[key] = c
        return c


def archive_raw(text: str, provider_tag: str) -> tuple[str, str]:
    """原始响应留档（gzip），返回 (sha256, 相对路径)。"""
    encoded = text.encode("utf-8")
    digest = hashlib.sha256(encoded).hexdigest()[:16]
    folder = RAW_DIR / date.today().isoformat()
    folder.mkdir(parents=True, exist_ok=True)
    fname = f"{provider_tag}_{datetime.now().strftime('%H%M%S')}_{digest}.txt.gz"
    fpath = folder / fname
    try:
        with gzip.open(fpath, "wb") as f:
            f.write(encoded)
        rel = str(fpath.relative_to(RAW_DIR.parent.parent)).replace("\\", "/")
    except OSError:
        rel = ""
    return digest, rel


def request_text(
    method: str,
    url: str,
    *,
    params: dict | None = None,
    data: dict | None = None,
    json_body: dict | None = None,
    headers: dict | None = None,
    expect_json: bool = False,
    archive: bool = False,
    archive_tag: str = "resp",
    min_interval: float | None = None,
    retries: int = 2,
    encoding: str | None = None,
    allow_redirects: bool = True,
) -> tuple[str, dict]:
    """统一限速、退避重试、留档与 WAF/HTML 异常识别。返回 (正文, 元信息)。"""
    host = urlparse(url).netloc.lower()
    interval = min_interval if min_interval is not None else DOMAIN_MIN_INTERVAL.get(host, 0.5)
    last_err: Exception | None = None

    legacy_tls = host.endswith(_LEGACY_TLS_SUFFIXES)
    client = _pooled_client(allow_redirects=allow_redirects, legacy_tls=legacy_tls)
    if True:
        for attempt in range(retries + 1):
            _limiter.wait(host, interval)
            t0 = time.perf_counter()
            try:
                resp = client.request(method.upper(), url, params=params, data=data, json=json_body, headers=headers)
                latency_ms = int((time.perf_counter() - t0) * 1000)
                status = resp.status_code
                if not allow_redirects and 300 <= status < 400:
                    raise ProviderError(f"{host} 返回重定向 HTTP {status}，安全策略禁止跟随跳转")
                if status in (401, 403, 412) or status >= 500 or status == 429:
                    # 412 等反爬拦截：尊重对方风控，不做绕过；只对 5xx/429 做有限退避
                    if status in (429,) or status >= 500:
                        last_err = ProviderError(f"{host} 返回 HTTP {status}")
                        if attempt < retries:
                            time.sleep((2 ** attempt) + random.uniform(0.2, 0.8))
                            continue
                    raise ProviderError(f"{host} 拒绝访问或反爬拦截 HTTP {status}（未做绕过处理）")
                if status >= 400:
                    raise ProviderError(f"{host} 请求失败 HTTP {status}")

                if encoding:
                    body = resp.content.decode(encoding, errors="replace")
                else:
                    # 对未显式声明 charset 的 text/plain 按 UTF-8 解码，避免 httpx 默认 ISO-8859-1 误解码中文
                    if "charset" not in ct_raw if (ct_raw := resp.headers.get("content-type", "").lower()) else True:
                        try:
                            body = resp.content.decode("utf-8")
                        except UnicodeDecodeError:
                            body = resp.content.decode("gb18030", errors="replace")
                    else:
                        body = resp.text
                ct = resp.headers.get("content-type", "").lower()
                stripped = body.lstrip()
                if expect_json:
                    looks_json = stripped.startswith("{") or stripped.startswith("[")
                    if not looks_json or ("html" in ct and stripped.startswith("<!doctype")):
                        preview = stripped[:120].replace("\n", " ")
                        raise ProviderError(f"{host} 期望 JSON 但返回非 JSON 内容（可能为验证页/错误页）：{preview}")

                digest = hashlib.sha256(body.encode("utf-8")).hexdigest()[:16]
                rel_path = ""
                if archive:
                    digest, rel_path = archive_raw(body, archive_tag)
                return body, {
                    "latency_ms": latency_ms,
                    "sha256": digest,
                    "archive_path": rel_path,
                    "http_status": status,
                    "final_url": str(resp.url),
                }
            except ProviderError as exc:
                last_err = exc
                msg = str(exc)
                # 内容结构非预期不重试轰炸；网络超时/断连重试
                if "期望 JSON 但返回非 JSON" in msg or "拒绝访问" in msg or "HTTP 4" in msg:
                    raise
            except (httpx.TimeoutException, httpx.TransportError) as exc:
                last_err = exc
            if attempt < retries:
                time.sleep((2 ** attempt) + random.uniform(0.3, 1.0))

    raise ProviderError(f"{host} 请求最终失败：{last_err}")


def to_float(v, allow_none: bool = True):
    if v is None or v == "" or v == "--" or v == "-":
        if allow_none:
            return None
        raise ValueError("数值为空")
    try:
        f = float(v)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"无法解析数值: {v!r}") from exc
    if f != f or f in (float("inf"), float("-inf")):
        raise ValueError(f"非有限数值: {v!r}")
    return f


def dump_json_compact(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
