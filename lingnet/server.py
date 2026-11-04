"""独立服务：灵网单独一个进程常驻，宿主只在入口把 /api/lingnet（及兼容的 /api/device-agent）转过来。

宿主改代码、重启都不会打断灵网和它拉起的 AI。灵网自己不热重载：改了灵网代码后请求“空闲后重启”，
等在跑的轮次与本机对话结束再退出，由进程托管（launchd 等）拉起新进程。
"""

from __future__ import annotations

import os
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse

from lingnet import PREFIX, Lingnet, ServiceHost
from lingnet.node import LINGNET_VERSION

UI_FILE = Path(__file__).parent / "web" / "ui.html"
DEFAULT_PORT = 8790


class Service:
    def __init__(self, directory: Path, *, v1_alias: bool = True):
        self.restart_requested = threading.Event()
        self.on_idle_exit = lambda: None
        info = {"pid": os.getpid(), "started_at": time.time(), "restart_pending": self.restart_requested.is_set,
                "request_restart": self.restart_requested.set}
        self.lingnet = Lingnet(ServiceHost(directory), v1_alias=v1_alias, service=info)
        self.app = self.create_app()

    def create_app(self) -> FastAPI:
        outbox = self.lingnet.node.outbox

        @asynccontextmanager
        async def lifespan(_app: FastAPI):
            outbox.start()  # 上次没发完的消息开机就接着派发，不等页面打开
            yield
            await outbox.stop()

        app = FastAPI(title="LingNet", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
        for router in self.lingnet.routers():
            app.include_router(router)

        @app.get(f"{PREFIX}/health")
        def health():
            return {"ok": True, "version": LINGNET_VERSION}

        @app.get(f"{PREFIX}/ui")
        def ui():
            """应急页面：宿主前端不可用时直接打开，用管理口令登录。"""
            return FileResponse(UI_FILE, media_type="text/html; charset=utf-8", headers={"Cache-Control": "no-cache"})

        return app

    def watch_restart(self) -> None:
        while True:
            self.restart_requested.wait()
            if not self.lingnet.busy():
                self.on_idle_exit()
                return
            time.sleep(2)


def serve(directory: Path, *, host: str = "127.0.0.1", port: int = DEFAULT_PORT, v1_alias: bool = True) -> None:
    import uvicorn

    service = Service(directory, v1_alias=v1_alias)
    interrupted = service.lingnet.startup()
    server = uvicorn.Server(uvicorn.Config(service.app, host=host, port=port, log_level="info", access_log=False))

    def exit_now():
        server.should_exit = True

    service.on_idle_exit = exit_now
    threading.Thread(target=service.watch_restart, name="lingnet-restart", daemon=True).start()
    print(f"灵网 {service.lingnet.node.display_name()} 监听 http://{host}:{port}{PREFIX}，数据目录 {directory}"
          + (f"，收尾了 {interrupted} 个中断的轮次" if interrupted else ""), flush=True)
    server.run()
