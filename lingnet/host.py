"""宿主抽象：灵网安装到哪个系统里，由宿主提供数据目录、管理员鉴权和默认配置。"""

from __future__ import annotations

from abc import ABC, abstractmethod
from pathlib import Path
from typing import Any, Callable


class Host(ABC):
    """安装灵网的宿主系统（如 CodeHub、CodeYun）必须实现的接口。"""

    #: 宿主名称，出现在通知和请求方标识里。
    name: str = "host"

    @abstractmethod
    def data_dir(self) -> Path:
        """灵网的数据目录（节点配置、令牌、对端名录、会话库），应在源码之外。"""

    @abstractmethod
    def admin_dependency(self) -> Callable[..., Any]:
        """FastAPI 依赖：谁能打开配置页、改配置、以本机名义联系其他设备。"""

    def node_defaults(self) -> dict[str, Any]:
        """首次启动时的节点默认配置（展示名、本机上下文、工作目录、对外地址等）。"""
        return {}
