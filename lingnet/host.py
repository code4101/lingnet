"""宿主抽象：灵网安装到哪个系统里，由宿主提供数据目录、管理员鉴权和默认配置。

两种装法：
- 嵌入：宿主实现 Host，把路由挂进自己的 FastAPI（宿主重启时灵网一起重启）。
- 独立服务（推荐）：python -m lingnet serve 单独常驻，宿主只在入口把 /api/lingnet 转过来；
  宿主信息写在数据目录的 host.json，由 ServiceHost 读取。宿主改代码、重启都不会打断灵网。
"""

from __future__ import annotations

import json
from abc import ABC, abstractmethod
from pathlib import Path
from typing import Any, Callable


class Host(ABC):
    """安装灵网的宿主系统（如 CodeHub、CodeYun）必须实现的接口。"""

    #: 宿主名称，出现在通知和请求方标识里。
    name: str = "host"

    @abstractmethod
    def data_dir(self) -> Path:
        """宿主的数据目录，灵网数据放在其下 lingnet/（节点配置、令牌、对端名录、会话库），应在源码之外。"""

    def lingnet_dir(self) -> Path:
        return Path(self.data_dir()) / "lingnet"

    @abstractmethod
    def admin_dependency(self) -> Callable[..., Any]:
        """FastAPI 依赖：谁能打开配置页、改配置、以本机名义联系其他设备。"""

    def node_defaults(self) -> dict[str, Any]:
        """首次启动时的节点默认配置（展示名、本机上下文、工作目录、对外地址等）。"""
        return {}

    def node_id(self) -> str | None:
        """宿主已有的设备身份；返回值作为节点 ID（manifest 的 device_id），None 时由灵网生成。"""
        return None

    def verify_peer_token(self, token: str) -> bool:
        """宿主自有的设备凭据也可访问节点接口（兼容按 device-agent v1 带设备 token 的旧调用方）。"""
        return False

    def list_resources(self) -> list[dict[str, Any]] | None:
        """宿主统一管理的模型资源（服务商地址、模型、Key），供其他设备首次配置时取用。

        返回不含 Key 的条目（至少有 id、label）；None 表示本宿主不提供资源。
        """
        return None

    def get_resource(self, resource_id: str) -> dict[str, Any] | None:
        """单个资源，含明文 api_key；只经令牌鉴权的节点接口返回给对端。不存在时返回 None。

        宿主拒绝给出 Key（如资源已停用、须用户同意）时抛 LingnetError，接口以 403 带原因返回。
        list_resources 里这类条目带 disabled: true，且不给模型清单，不参与路由。"""
        return None

    def save_resource(self, resource_id: str, fields: dict[str, Any]) -> dict[str, Any] | None:
        """新建（resource_id 为空串）或修改一条资源。fields 只含要改的键：label、base_url、kind、models、default_model、
        api_key（明文，空串或缺省=不改）、disabled（停用/启用，启用即用户本人同意）。
        新建时带 sibling（已有资源 id）表示给同一服务商再加一把 Key：label 是这把 Key 的名字，models 是它的模型清单。
        返回保存后的条目（不含 Key）；None 表示本宿主不提供资源。"""
        return None

    def list_apps(self) -> list[dict[str, Any]] | None:
        """宿主自己用 AI 的地方（业务），在灵网「应用」里统一看和改；None 表示没有。每项：
        id、label、group（分组名）、note（用途，一句话）、harnesses（可选的 harness：api / codex / claude-code）、
        harness、model（空串=跟 harness 本机默认）、resource（api 时是资源 id）、custom（是否改过默认）。"""
        return None

    def save_app(self, app_id: str, chosen: dict[str, str]) -> None:
        """改宿主业务用的 AI：chosen 含 harness、model、resource（已补全）；空 dict 即恢复默认。"""
        raise NotImplementedError

    def reorder_resources(self, ids: list[str]) -> bool:
        """按 ids 重排资源（宿主管理页也跟着变）；不提供资源时返回 False。"""
        return False

    def delete_resource(self, resource_id: str) -> bool:
        """删除资源；不提供资源或不存在时返回 False。"""
        return False


class ServiceHost(Host):
    """独立服务的宿主：信息来自 <灵网数据目录>/host.json。

    {"name": "CodeHub", "auth_url": "http://127.0.0.1:8000/api/...", "node_defaults": {...}, "node_id": 可选，沿用宿主设备 ID}
    auth_url 是宿主的管理员核验接口：灵网把请求带来的 Authorization 原样转过去，2xx 即放行。
    宿主不可用时，用本机管理口令（python -m lingnet admin-token）登录应急页面。
    """

    def __init__(self, directory: Path):
        from lingnet.auth import FailureLimiter, HostVerifier, admin_guard
        from lingnet.config import ConfigStore

        self.directory = Path(directory)
        self.info = read_host_info(self.directory)
        self.name = self.info.get("name") or "lingnet"
        self.limiter = FailureLimiter()
        self.verifier = HostVerifier(self.info["auth_url"]) if self.info.get("auth_url") else None
        store = ConfigStore(self.directory)
        self._guard = admin_guard(store.admin_token, self.verifier, self.limiter)

    def data_dir(self) -> Path:
        return self.directory.parent

    def lingnet_dir(self) -> Path:
        return self.directory

    def admin_dependency(self):
        return self._guard

    def node_defaults(self) -> dict[str, Any]:
        return dict(self.info.get("node_defaults") or {})

    def node_id(self) -> str | None:
        return self.info.get("node_id") or None


def read_host_info(directory: Path) -> dict[str, Any]:
    try:
        info = json.loads((Path(directory) / "host.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return info if isinstance(info, dict) else {}
