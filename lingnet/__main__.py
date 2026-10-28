"""灵网命令行：独立服务的运行与托管，以及在终端里查看对端、联系其他设备（与 AI 使用的 MCP 工具同一套实现）。

python -m lingnet --data-dir <灵网数据目录> serve [--port 8790]           # 前台运行独立服务
python -m lingnet --data-dir <灵网数据目录> service install|status|restart [--now]|logs|uninstall
python -m lingnet --data-dir <灵网数据目录> admin-token                  # 本机管理口令（应急页面登录用）

python -m lingnet --data-dir <灵网数据目录> peers
python -m lingnet --data-dir <灵网数据目录> ask <设备> "指令" [--type ask] [--session ID] [--wait 900]
python -m lingnet --data-dir <灵网数据目录> turn <设备> <轮次 ID>
python -m lingnet --data-dir <灵网数据目录> check <设备>
python -m lingnet --data-dir <灵网数据目录> add-peer --url URL --token-env 变量名 [--name 名称]

python -m lingnet --data-dir <灵网数据目录> resources <设备>                       # 对端宿主管理的模型资源（不含 Key）
python -m lingnet --data-dir <灵网数据目录> render <设备> 模板 输出文件            # 填 {{resource:id.字段}}，输出 0600
python -m lingnet --data-dir <灵网数据目录> run <设备> --env 变量=id.字段 -- 命令  # 真值只进子进程环境

数据目录也可用环境变量 LINGNET_DATA_DIR 指定。令牌只从环境变量读取，不出现在命令行参数里。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import uuid
from pathlib import Path

from lingnet.config import ConfigStore
from lingnet.daemon import Daemon
from lingnet.errors import LingnetError, PeerError
from lingnet.mcp import Server
from lingnet.peers import check_peer

DEFAULT_PORT = 8790  # 与 lingnet.server.DEFAULT_PORT 一致，避免命令行导入 uvicorn


def main() -> None:
    parser = argparse.ArgumentParser(prog="lingnet", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--data-dir", type=Path, default=os.environ.get("LINGNET_DATA_DIR"))
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("peers")
    ask = sub.add_parser("ask")
    ask.add_argument("peer")
    ask.add_argument("instruction")
    ask.add_argument("--type", default="ask", choices=("ask", "diagnose", "delegate", "repair"))
    ask.add_argument("--session")
    ask.add_argument("--wait", type=int, default=900)
    ask.add_argument("--runtime", help="仅本次指定对端运行时，如 codex、claude-code")
    ask.add_argument("--model", help="仅本次指定模型")
    turn = sub.add_parser("turn")
    turn.add_argument("peer")
    turn.add_argument("turn_id")
    sub.add_parser("check").add_argument("peer")
    add = sub.add_parser("add-peer")
    add.add_argument("--url", required=True)
    add.add_argument("--token-env", required=True)
    add.add_argument("--name", default="")
    serve = sub.add_parser("serve")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=DEFAULT_PORT)
    serve.add_argument("--no-v1-alias", action="store_true", help="不提供 /api/device-agent 兼容路径")
    service = sub.add_parser("service")
    service.add_argument("action", choices=("install", "uninstall", "status", "restart", "logs"))
    service.add_argument("--port", type=int, default=DEFAULT_PORT)
    service.add_argument("--now", action="store_true", help="restart 时立即重启，不等空闲")
    sub.add_parser("admin-token")
    sub.add_parser("resources").add_argument("peer")
    render = sub.add_parser("render")
    render.add_argument("peer")
    render.add_argument("template", type=Path)
    render.add_argument("output", type=Path)
    run = sub.add_parser("run")
    run.add_argument("peer")
    run.add_argument("--env", action="append", default=[], required=True)
    # run 的命令放在 -- 之后，原样交给子进程，不参与解析。
    argv = sys.argv[1:]
    command = argv[argv.index("--") + 1:] if "--" in argv else []
    args = parser.parse_args(argv[:argv.index("--")] if "--" in argv else argv)
    if not args.data_dir:
        sys.exit("请用 --data-dir 或 LINGNET_DATA_DIR 指定灵网数据目录")
    if args.command == "serve":
        from lingnet.server import serve as run_server
        return run_server(Path(args.data_dir).resolve(), host=args.host, port=args.port, v1_alias=not args.no_v1_alias)
    if args.command == "service":
        daemon = Daemon(args.data_dir, args.port)
        action = getattr(daemon, args.action)
        return action(now=args.now) if args.action == "restart" else action()
    if args.command == "admin-token":
        return print(ConfigStore(args.data_dir).admin_token())

    store = ConfigStore(args.data_dir)
    if args.command in ("resources", "render", "run"):
        from lingnet import resources

        try:
            peer = resources.client(store, args.peer)
            if args.command == "run":
                sys.exit(resources.run(peer, args.env, command))
            if args.command == "render":
                result = {"output": str(args.output), "filled": resources.render_file(peer, args.template, args.output)}
            else:
                result = resources.summary(peer.list_resources())
        except (PeerError, LookupError, LingnetError, OSError) as exc:
            sys.exit(f"失败：{exc}")
        return print(json.dumps(result, ensure_ascii=False, indent=2))
    server = Server(args.data_dir, {"trace_id": uuid.uuid4().hex, "hops": 0, "origin": store.node()["node_id"]})
    try:
        if args.command == "peers":
            result = server.list_peers()
        elif args.command == "ask":
            result = server.ask_peer(args.peer, args.instruction, args.type, args.session, args.wait,
                                     runtime=args.runtime, model=args.model)
        elif args.command == "check":
            peer = check_peer(store, args.peer)
            result = {key: peer.get(key) for key in ("id", "name", "node_id", "status", "error", "manifest")}
        elif args.command == "turn":
            result = server.get_turn(args.peer, args.turn_id)
        else:
            token = os.environ.get(args.token_env, "")
            peer = check_peer(store, store.add_peer(url=args.url, token=token, name=args.name)["id"])
            result = {key: peer.get(key) for key in ("id", "name", "url", "status", "error")}
    except (PeerError, LookupError, LingnetError) as exc:
        sys.exit(f"失败：{exc}")
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
