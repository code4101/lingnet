"""灵网：每台设备一个 AI 主体，设备之间互联协同的可嵌入组件。

宿主安装方式：实现 Host，创建 Lingnet，把 routers 挂进 FastAPI，启动时调用 startup()。
"""

from __future__ import annotations

from fastapi import APIRouter

from lingnet.api import admin_router, peer_router
from lingnet.chat import create_chats
from lingnet.host import Host, ServiceHost
from lingnet.node import Node
from lingnet.platform import Platform
from lingnet.store import busy_in

PREFIX = "/api/lingnet"
#: device-agent v1 的路径，旧实现（CodeYun 设备入口代理）按这个前缀访问。
V1_PREFIX = "/api/device-agent"


class Lingnet:
    def __init__(self, host: Host, platform: Platform | None = None, *, v1_alias: bool = True,
                 service: dict | None = None):
        self.node = Node(host, platform)
        self.chats = create_chats(self.node)
        self.v1_alias = v1_alias
        self.service = service

    def routers(self) -> list[APIRouter]:
        peers = peer_router(self.node)
        main = APIRouter(prefix=PREFIX, tags=["lingnet"])
        main.include_router(admin_router(self.node, self.chats, self.service), prefix="/admin")
        main.include_router(peers)
        routers = [main]
        if self.v1_alias:
            alias = APIRouter(prefix=V1_PREFIX, tags=["lingnet"])
            alias.include_router(peers)
            routers.append(alias)
        return routers

    def startup(self) -> int:
        """宿主启动时调用：收尾上次未完成的轮次。"""
        return self.node.reconcile()


    def busy(self) -> bool:
        """有在跑的接待轮次、文件传输或本机对话。"""
        return bool(self.node.running_turns()) or bool(self.node.messenger.active()) or any(not run.done for chat in self.chats.values() for run in chat.runs.values())


__all__ = ["Host", "Lingnet", "Node", "PREFIX", "ServiceHost", "V1_PREFIX", "busy_in"]
