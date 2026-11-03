"""灵网命令行：独立服务的运行与托管，以及在终端里查看对端、联系其他设备（与 AI 使用的 MCP 工具同一套实现）。

python -m lingnet --data-dir <灵网数据目录> serve [--port 8790]           # 前台运行独立服务
python -m lingnet --data-dir <灵网数据目录> service install|status|restart [--now]|logs|uninstall
python -m lingnet --data-dir <灵网数据目录> admin-token                  # 本机管理口令（应急页面登录用）
python -m lingnet --data-dir <灵网数据目录> feedback [--rating down] [--category ui-not-clean] [--ai codex] [--q 词]
                                                                         # 人工反馈样本，JSONL（Claude Code、Codex 同一格式）
python -m lingnet --data-dir <灵网数据目录> feedback --categories         # 反馈类别词表

python -m lingnet --data-dir <灵网数据目录> peers
python -m lingnet --data-dir <灵网数据目录> ask <设备> "指令" [--type ask] [--topic 话题] [--new] [--wait 900] [--json]
python -m lingnet --data-dir <灵网数据目录> turn <设备> <轮次 ID> [--wait [秒]]
python -m lingnet --data-dir <灵网数据目录> cancel <设备> <轮次 ID>          # 停掉派错或已过时的一轮

ask 按“本机会话 + 话题”自动接续对方的同一会话（本机会话取 CLAUDE_CODE_SESSION_ID 等，或 LINGNET_LOCAL_REF），
对方记得前文；并行的另一件事用 --topic 分开，--new 重开。输出首行是会话/轮次/耗时/用量，其后是对方 AI 的原话。
默认一直等到对方做完（对方只要还在输出就不会被截断）；--wait N 最多等 N 秒，--wait 0 只提交不等。
python -m lingnet --data-dir <灵网数据目录> check <设备>
python -m lingnet --data-dir <灵网数据目录> add-peer --url URL --token-env 变量名 [--name 名称]

python -m lingnet --data-dir <灵网数据目录> resources <设备>                       # 对端宿主管理的模型资源（不含 Key）
python -m lingnet --data-dir <灵网数据目录> render <设备> 模板 输出文件            # 填 {{resource:id.字段}}，输出 0600
python -m lingnet --data-dir <灵网数据目录> run <设备> --env 变量=id.字段 -- 命令  # 真值只进子进程环境

python -m lingnet --data-dir <灵网数据目录> combo list                            # AI 搭配：模型 × harness 的供应顺序
python -m lingnet --data-dir <灵网数据目录> combo run [模型] [--harness h] [--channel 供应] [-- harness 参数；API 时是要跑的命令]
                                                                             # 只给 harness 用它的默认模型；供应取格子里排第一的；API Key 供应用独立配置目录，不碰日常 ~/.claude、~/.codex
python -m lingnet --data-dir <灵网数据目录> combo try [模型] [--harness h] [--channel 供应]  # 真跑一句话，确认这一格能用
python -m lingnet --data-dir <灵网数据目录> combo sync-models [--channel 供应]  # 问各供应的模型列表接口，写回资源宿主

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
    ask.add_argument("--session", help="直接指定对方会话 id（一般不用，按话题自动接续）")
    ask.add_argument("--topic", default="", help="话题名：同一话题接续对方同一会话，不同话题各开一个")
    ask.add_argument("--new", action="store_true", help="不接续，开新会话")
    ask.add_argument("--wait", type=int, default=None, help="最多等多少秒，默认等到结束；0 为只提交不等")
    ask.add_argument("--json", action="store_true", help="输出完整 JSON")
    ask.add_argument("--runtime", help="仅本次指定对端运行时，如 codex、claude-code")
    ask.add_argument("--model", help="仅本次指定模型")
    turn = sub.add_parser("turn")
    turn.add_argument("peer")
    turn.add_argument("turn_id")
    turn.add_argument("--wait", type=int, nargs="?", const=-1, default=0,
                      help="等到结束（可给最多秒数）；不写只查一次")
    turn.add_argument("--json", action="store_true")
    cancel = sub.add_parser("cancel")
    cancel.add_argument("peer")
    cancel.add_argument("turn_id")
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
    feedback = sub.add_parser("feedback")
    feedback.add_argument("--categories", action="store_true", help="只列类别词表")
    for name in ("ai", "session-id", "category", "rating", "role", "q"):
        feedback.add_argument(f"--{name}", default="")
    sub.add_parser("resources").add_argument("peer")
    render = sub.add_parser("render")
    render.add_argument("peer")
    render.add_argument("template", type=Path)
    render.add_argument("output", type=Path)
    run = sub.add_parser("run")
    run.add_argument("peer")
    run.add_argument("--env", action="append", default=[], required=True)
    combo = sub.add_parser("combo")
    combo.add_argument("action", choices=["list", "run", "try", "sync-models"])
    combo.add_argument("combo", nargs="?", default="")
    combo.add_argument("--harness", default="")
    combo.add_argument("--channel", default="")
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
    if args.command == "feedback":
        from lingnet.feedback import Feedback

        samples = Feedback(Path(args.data_dir) / "feedback.db")
        if args.categories:
            return print(json.dumps(samples.categories(), ensure_ascii=False, indent=1))
        for line in samples.export(ai=args.ai, session_id=args.session_id, category=args.category, rating=args.rating,
                                   role=args.role, q=args.q):
            sys.stdout.write(line)
        return None

    store = ConfigStore(args.data_dir)
    if args.command == "combo":
        return combo_command(args, store, command)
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
                                     runtime=args.runtime, model=args.model, topic=args.topic, new=args.new)
            if not args.json:
                return print(render_turn(result, args.data_dir))
        elif args.command == "check":
            peer = check_peer(store, args.peer)
            result = {key: peer.get(key) for key in ("id", "name", "node_id", "status", "error", "manifest")}
        elif args.command == "turn":
            result = server.get_turn(args.peer, args.turn_id, None if args.wait == -1 else args.wait)
            if not args.json:
                return print(render_turn(result, args.data_dir))
        elif args.command == "cancel":
            result = server.cancel_turn(args.peer, args.turn_id)
        else:
            token = os.environ.get(args.token_env, "")
            peer = check_peer(store, store.add_peer(url=args.url, token=token, name=args.name)["id"])
            result = {key: peer.get(key) for key in ("id", "name", "url", "status", "error")}
    except (PeerError, LookupError, LingnetError) as exc:
        sys.exit(f"失败：{exc}")
    print(json.dumps(result, ensure_ascii=False, indent=2))


def combo_command(args, store: ConfigStore, extra: list[str]) -> None:
    from lingnet.combos import for_node
    from lingnet.host import ServiceHost
    from lingnet.platform import current_platform

    combos = for_node(Path(args.data_dir), current_platform(), ServiceHost(Path(args.data_dir)), store)
    try:
        if args.action == "list":
            view = combos.view()
            view.pop("options")
            return print(json.dumps(view, ensure_ascii=False, indent=2))
        if args.action == "sync-models":
            return print(json.dumps(combos.sync_models(args.channel), ensure_ascii=False, indent=2))
        if not (args.combo or args.harness):
            sys.exit("缺少模型或 --harness")
        if args.action == "try":
            return print(json.dumps(combos.try_combo(args.combo, args.harness, args.channel), ensure_ascii=False, indent=2))
        launch, env, _ = combos.launch(args.combo, args.harness, args.channel, extra)
        if not launch:
            sys.exit("API 没有自带程序：在 -- 后面写要跑的命令，它从 LINGNET_COMBO_BASE_URL / _API_KEY / _MODEL / _PROTOCOL 取配置")
    except (PeerError, LookupError, LingnetError) as exc:
        sys.exit(f"失败：{exc}")
    import subprocess

    sys.exit(subprocess.call(launch, env=env))


def compact(value: float) -> str:
    return f"{value / 1000:.1f}k" if value >= 1000 else str(int(value))


def render_turn(view: dict, data_dir: Path) -> str:
    """首行：设备、会话、轮次、状态、耗时、用量；其后是对方原话。没结束时给出继续等待的命令。"""
    head = [view.get("peer") or "", f"会话 {view.get('session_id')}", f"轮次 {view.get('turn_id')}", view.get("status") or ""]
    if view.get("seconds") is not None:
        head.append(f"{view['seconds']} 秒")
    usage = view.get("usage") or {}
    if usage:
        cached = usage.get("cache_read_input_tokens") or usage.get("cached_input_tokens") or 0
        total_in = (usage.get("input_tokens") or 0) + (usage.get("cache_read_input_tokens") or 0) + \
            (usage.get("cache_creation_input_tokens") or 0)
        head.append(f"输入 {compact(total_in)}（缓存 {compact(cached)}）输出 {compact(usage.get('output_tokens') or 0)}"
                    + (f" {usage['num_turns']} 步" if usage.get("num_turns") else ""))
    lines = ["[" + " · ".join(part for part in head if part) + "]"]
    if view.get("status") in ("pending", "running"):
        lines.append(f"仍在执行（{view.get('stage') or view['status']}）。接着等：python -m lingnet --data-dir {data_dir} "
                     f"turn {view.get('peer')} {view.get('turn_id')} --wait")
    else:
        lines.append(view.get("reply") or "")
    for key, label in (("findings", "发现"), ("actions_taken", "已执行"), ("not_verified", "未核实"),
                       ("suggested_next_steps", "建议下一步")):
        if view.get(key):
            lines.append(f"{label}：" + "；".join(str(item) for item in view[key]))
    return "\n".join(lines)


if __name__ == "__main__":
    main()
