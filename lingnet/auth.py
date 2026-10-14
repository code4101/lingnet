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
    """把请求带来的宿主登录令牌交给宿主核验（宿主接口返回 2xx 即为管理员），成功结果缓存一会儿。"""

    def __init__(self, url: str, ttl: float = 60):
        self.url, self.ttl = url, ttl
        self._cache: dict[str, float] = {}
        self._lock = threading.Lock()

    def verify(self, authorization: str) -> bool:
        if not self.url or not bearer(authorization):
            return False
        key = hashlib.sha256(authorization.encode()).hexdigest()
        now = time.monotonic()
        with self._lock:
            if self._cache.get(key, 0) > now:
                return True
        request = urllib.request.Request(self.url, headers={"Authorization": authorization})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # 宿主在本机，不走代理
        try:
            with opener.open(request, timeout=5) as response:
                ok = 200 <= response.status < 300
        except (urllib.error.URLError, OSError, ValueError):
            ok = False
        if ok:
            with self._lock:
                self._cache = {k: v for k, v in self._cache.items() if v > now}
                self._cache[key] = now + self.ttl
        return ok


def admin_guard(admin_token, verifier: HostVerifier | None, limiter: FailureLimiter):
    """管理接口的依赖：本机管理口令（lna_…）或宿主核验通过的登录令牌。"""

    def guard(request: Request):
        source = client_key(request)
        limiter.check(source)
        authorization = request.headers.get("authorization", "")
        token = bearer(authorization)
        if token.startswith("lna_") and hmac.compare_digest(token.encode(), admin_token().encode()):
            return
        if verifier and verifier.verify(authorization):
            return
        limiter.record(source)
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "需要宿主管理员登录或灵网管理口令",
                            headers={"WWW-Authenticate": "Bearer"})

    return guard
