"""灵网命令行：在终端里查看对端、联系其他设备（与 AI 使用的 MCP 工具同一套实现）。

python -m lingnet --data-dir <灵网数据目录> peers
python -m lingnet --data-dir <灵网数据目录> ask <设备> "指令" [--type ask] [--session ID] [--wait 900]
python -m lingnet --data-dir <灵网数据目录> turn <设备> <轮次 ID>
python -m lingnet --data-dir <灵网数据目录> check <设备>
python -m lingnet --data-dir <灵网数据目录> add-peer --url URL --token-env 变量名 [--name 名称]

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
from lingnet.errors import LingnetError, PeerError
from lingnet.mcp import Server
from lingnet.peers import check_peer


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
    turn = sub.add_parser("turn")
    turn.add_argument("peer")
    turn.add_argument("turn_id")
    sub.add_parser("check").add_argument("peer")
    add = sub.add_parser("add-peer")
    add.add_argument("--url", required=True)
    add.add_argument("--token-env", required=True)
    add.add_argument("--name", default="")
    args = parser.parse_args()
    if not args.data_dir:
        sys.exit("请用 --data-dir 或 LINGNET_DATA_DIR 指定灵网数据目录")

    store = ConfigStore(args.data_dir)
    server = Server(args.data_dir, {"trace_id": uuid.uuid4().hex, "hops": 0, "origin": store.node()["node_id"]})
    try:
        if args.command == "peers":
            result = server.list_peers()
        elif args.command == "ask":
            result = server.ask_peer(args.peer, args.instruction, args.type, args.session, args.wait)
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
