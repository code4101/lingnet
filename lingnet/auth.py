"""鉴权：节点接口凭授权令牌，管理接口凭宿主登录态或本机管理口令；认证失败按来源限流。"""

from __future__ import annotations

import hashlib
import hmac
import threading
import time
import urllib.error
import urllib.request
from collections import deque

from fastapi import HTTPException, Request, status

LOOPBACK = ("127.0.0.1", "::1", "localhost")


def bearer(authorization: str) -> str:
    scheme, _, value = (authorization or "").partition(" ")
    return value.strip() if scheme.lower() == "bearer" else ""


def client_key(request: Request) -> str:
    """来源地址：经本机入口转发时取 X-Forwarded-For 的第一个，否则取直连地址。"""
    host = request.client.host if request.client else ""
    forwarded = request.headers.get("x-forwarded-for", "").split(",")[0].strip()
    return forwarded if forwarded and host in LOOPBACK else host or "unknown"


class FailureLimiter:
    """滑动窗口内认证失败过多就暂时拒绝：单个来源与全局各一个上限（全局兜底来源地址拿不准的情况）。"""

    def __init__(self, window: float = 300, per_source: int = 20, overall: int = 200):
        self.window, self.per_source, self.overall = window, per_source, overall
        self._failures: dict[str, deque[float]] = {}
        self._all: deque[float] = deque()
        self._lock = threading.Lock()

    def _trim(self, items: deque[float], now: float) -> deque[float]:
        while items and now - items[0] > self.window:
            items.popleft()
        return items

    def check(self, source: str) -> None:
        now = time.monotonic()
        with self._lock:
            mine = self._trim(self._failures.get(source, deque()), now)
            if len(mine) >= self.per_source or len(self._trim(self._all, now)) >= self.overall:
                raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "认证失败次数过多，请稍后再试")

    def record(self, source: str) -> None:
        now = time.monotonic()
        with self._lock:
            self._failures.setdefault(source, deque()).append(now)
            self._all.append(now)
            if len(self._failures) > 10_000:
                self._failures = {k: v for k, v in self._failures.items() if self._trim(v, now)}


class HostVerifier:
    """把请求带来的宿主登录令牌交给宿主核验（宿主接口返回 2xx 即为管理员）。

    结果三种：ok、denied（宿主明确拒绝，401/403）、unavailable（宿主重启中、超时或 5xx）。
    宿主连不上时，近期核验通过过的令牌照常放行，免得宿主热重载那几秒把在用的页面踢下线。
    """

    def __init__(self, url: str, ttl: float = 60, grace: float = 6 * 3600):
        self.url, self.ttl, self.grace = url, ttl, grace
        self._verified: dict[str, float] = {}  # 令牌摘要 → 最近一次核验通过的时刻
        self._lock = threading.Lock()

    @staticmethod
    def _key(authorization: str) -> str:
        return hashlib.sha256(authorization.encode()).hexdigest()

    def _verified_within(self, key: str, seconds: float) -> bool:
        with self._lock:
            return time.monotonic() - self._verified.get(key, float("-inf")) < seconds

    def cached(self, authorization: str) -> bool:
        return bool(self.url and bearer(authorization)) and self._verified_within(self._key(authorization), self.ttl)

    def verify(self, authorization: str) -> str:
        if not self.url or not bearer(authorization):
            return "denied"
        key = self._key(authorization)
        if self._verified_within(key, self.ttl):
            return "ok"
        request = urllib.request.Request(self.url, headers={"Authorization": authorization})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # 宿主在本机，不走代理
        try:
            with opener.open(request, timeout=5) as response:
                result = "ok" if 200 <= response.status < 300 else "unavailable"
        except urllib.error.HTTPError as error:
            result = "denied" if error.code in (401, 403) else "unavailable"
        except (urllib.error.URLError, OSError, ValueError):
            result = "unavailable"
        now = time.monotonic()
        with self._lock:
            if result == "ok":
                self._verified = {k: v for k, v in self._verified.items() if now - v < self.grace}
                self._verified[key] = now
            elif result == "denied":
                self._verified.pop(key, None)
        if result == "unavailable" and self._verified_within(key, self.grace):
            return "ok"
        return result


def admin_guard(admin_token, verifier: HostVerifier | None, limiter: FailureLimiter):
    """管理接口的依赖：本机管理口令（lna_…）或宿主核验通过的登录令牌。

    只有带了凭据却被否决才计入失败次数；没带凭据、宿主暂时连不上都不算（后者回 503，页面不会当成登录失效）。
    """

    def guard(request: Request):
        authorization = request.headers.get("authorization", "")
        token = bearer(authorization)
        if not token:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "需要宿主管理员登录或灵网管理口令",
                                headers={"WWW-Authenticate": "Bearer"})
        if verifier and verifier.cached(authorization):
            return
        source = client_key(request)
        limiter.check(source)
        if token.startswith("lna_") and hmac.compare_digest(token.encode(), admin_token().encode()):
            return
        result = verifier.verify(authorization) if verifier else "denied"
        if result == "ok":
            return
        if result == "unavailable":
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "宿主正在重启，暂时无法核验登录，请稍候重试")
        limiter.record(source)
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "需要宿主管理员登录或灵网管理口令",
                            headers={"WWW-Authenticate": "Bearer"})

    return guard
