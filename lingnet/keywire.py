"""页面与本机后端之间传 API Key 时加密（只用标准库，前端用 WebCrypto 对应实现）。

- 下行（看明文）：页面给一次性的 RSA 公钥（JWK 的 n、e），后端用 RSA-OAEP(SHA-256) 加密 Key 回传，只有页面能解。
- 上行（改 Key）：后端发一把会话密钥（同样 RSA-OAEP 加密给页面），页面用 HMAC-SHA256 计数器流加密新 Key 并附校验码。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets
import threading
import time
from typing import Any

_H = hashlib.sha256
_HLEN = 32


def _b64u_int(value: str) -> int:
    return int.from_bytes(base64.urlsafe_b64decode(value + "=" * (-len(value) % 4)), "big")


def _mgf1(seed: bytes, length: int) -> bytes:
    out = b"".join(_H(seed + i.to_bytes(4, "big")).digest() for i in range((length + _HLEN - 1) // _HLEN))
    return out[:length]


def _oaep_encrypt(n: int, e: int, message: bytes) -> bytes:
    k = (n.bit_length() + 7) // 8
    if len(message) > k - 2 * _HLEN - 2:
        raise ValueError("内容太长")
    db = _H(b"").digest() + b"\x00" * (k - len(message) - 2 * _HLEN - 2) + b"\x01" + message
    seed = os.urandom(_HLEN)
    masked_db = bytes(a ^ b for a, b in zip(db, _mgf1(seed, k - _HLEN - 1)))
    masked_seed = bytes(a ^ b for a, b in zip(seed, _mgf1(masked_db, _HLEN)))
    em = b"\x00" + masked_seed + masked_db
    return pow(int.from_bytes(em, "big"), e, n).to_bytes(k, "big")


def seal(public_key: dict[str, Any], plaintext: str) -> list[str]:
    """按页面的 RSA 公钥加密，过长时分段；返回 base64 段列表。"""
    n, e = _b64u_int(str(public_key["n"])), _b64u_int(str(public_key["e"]))
    if n.bit_length() < 2048:
        raise ValueError("公钥太短")
    data = plaintext.encode()
    step = (n.bit_length() + 7) // 8 - 2 * _HLEN - 2
    return [base64.b64encode(_oaep_encrypt(n, e, data[i:i + step])).decode() for i in range(0, max(len(data), 1), step)]


def _keystream(key: bytes, nonce: bytes, length: int) -> bytes:
    return b"".join(hmac.new(key, nonce + i.to_bytes(4, "big"), _H).digest()
                    for i in range((length + _HLEN - 1) // _HLEN))[:length]


class Sessions:
    """上行用的会话密钥，10 分钟有效、用一次即作废。"""

    TTL = 600

    def __init__(self) -> None:
        self._items: dict[str, tuple[float, bytes]] = {}
        self._lock = threading.Lock()

    def open(self, public_key: dict[str, Any]) -> dict[str, Any]:
        sid, key = secrets.token_urlsafe(12), os.urandom(32)
        with self._lock:
            now = time.time()
            self._items = {k: v for k, v in self._items.items() if v[0] > now}
            self._items[sid] = (now + self.TTL, key)
        n, e = _b64u_int(str(public_key["n"])), _b64u_int(str(public_key["e"]))
        return {"sid": sid, "key": base64.b64encode(_oaep_encrypt(n, e, key)).decode()}

    def open_box(self, box: dict[str, Any]) -> str:
        """box = {sid, nonce, data, tag}（base64）。校验不过或会话过期抛 ValueError。"""
        with self._lock:
            expires, key = self._items.pop(str(box.get("sid")), (0.0, b""))
        if expires < time.time():
            raise ValueError("加密会话已过期，请重试")
        nonce, data, tag = (base64.b64decode(str(box[k])) for k in ("nonce", "data", "tag"))
        if not hmac.compare_digest(hmac.new(key, b"tag" + nonce + data, _H).digest(), tag):
            raise ValueError("Key 校验失败")
        return bytes(a ^ b for a, b in zip(data, _keystream(key, nonce, len(data)))).decode()
