"""Serve real host authentication against an isolated database over loopback."""

import os
from pathlib import Path
import socket
import sys
import threading
from urllib.parse import urlsplit


kind, workspace, password = sys.argv[1:]
root = Path(workspace).resolve(strict=True)
sys.path.insert(0, os.getcwd())

os.environ["LINGNET_PREVIEW_IDENTITY"] = "1"
if kind == "codehub":
    os.environ["LINGNET_PRODUCTION_IDENTITY"] = "1"
if kind == "codeyun":
    os.environ.update(
        CODEYUN_ENV="test",
        CODEYUN_DATA_DIR=str(root),
        CODEYUN_DATABASE_URL=f"sqlite:///{root / 'accounts.db'}",
        CODEYUN_SECRET_KEY="isolated-lingnet-codeyun-test-secret",
        CODEYUN_BOOTSTRAP_ADMIN_USERNAME="previewadmin",
        CODEYUN_BOOTSTRAP_ADMIN_PASSWORD=password,
        CODEYUN_RUN_STARTUP_MIGRATIONS="0",
    )
    from fastapi import FastAPI
    from backend.api.routes.access import access, auth
    from backend.api.routes.admin import admin_feature_access
    from backend.core.access.bootstrap import ensure_bootstrap_admin
    from backend.core.runtime import lingnet_service
    from backend.db import init_db
    from backend.plugins.modules import lingnet

    app = FastAPI()
    app.include_router(auth.router, prefix="/api/auth")
    app.include_router(access.router, prefix="/api/access")
    app.include_router(admin_feature_access.router, prefix="/api/admin/feature-access")
    legacy_target = os.environ.get("LINGNET_FIXTURE_LEGACY_TARGET")
    if legacy_target:
        parsed = urlsplit(legacy_target)
        if parsed.scheme != "http" or not parsed.port or parsed.netloc != f"127.0.0.1:{parsed.port}" or (
            parsed.path or parsed.query or parsed.fragment
        ):
            raise ValueError("The legacy fixture must use an explicit loopback port")
        lingnet_service.BASE = legacy_target
        lingnet_service.ensure_runtime = lambda: {"mode": "fixture"}
    lingnet.register(app)
    init_db()
    ensure_bootstrap_admin()
    lifespan = "off"  # The unrelated CodeYun runtime proxy startup stays dormant.
elif kind == "codehub":
    projects = root / "projects"
    projects.mkdir(exist_ok=True)
    os.environ.update(
        CODEHUB_DATA_DIR=str(root),
        CODEHUB_PROJECTS_DIR=str(projects),
        CODEHUB_DATABASE_URL=f"sqlite:///{root / 'accounts.db'}",
        CODEHUB_SECRET_KEY="isolated-lingnet-codehub-test-secret",
        CODEHUB_BOOTSTRAP_ADMIN_USERNAME="previewadmin",
        CODEHUB_BACKGROUND_TASKS="0",
    )
    from backend.app import app

    if dist := os.environ.get("LINGNET_FIXTURE_CODEHUB_DIST"):
        from scripts.http_proxy import lingnet_target
        from scripts.serve import FrontendFiles, mount_lingnet

        legacy = lingnet_target(os.environ["LINGNET_FIXTURE_LEGACY_TARGET"])
        if not legacy:
            raise ValueError("An isolated legacy target is required for a CodeHub package")
        preview = lingnet_target(os.environ.get("LINGNET_FIXTURE_CODEHUB_PREVIEW", ""), legacy)
        mount_lingnet(app, legacy, preview_target=preview)
        app.mount("/", FrontendFiles(directory=Path(dist).resolve(strict=True), html=True), name="frontend")

    lifespan = "on"
else:
    raise ValueError("Unknown host test fixture")

import uvicorn

server = uvicorn.Server(uvicorn.Config(app, lifespan=lifespan, log_level="warning", access_log=False))


def stop_when_parent_closes():
    sys.stdin.buffer.read()
    server.should_exit = True


with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
    listener.bind(("127.0.0.1", 0))
    print(f"Isolated host listening on 127.0.0.1:{listener.getsockname()[1]}", flush=True)
    threading.Thread(target=stop_when_parent_closes, daemon=True).start()
    server.run(sockets=[listener])
