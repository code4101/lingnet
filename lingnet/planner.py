"""AI 排程：队列里排了不少消息时，另起一个一次性 AI 分析这些任务，重排顺序、挑出能并行的另开会话去做。

- 排程 AI 跟当前会话同一个 harness、同一个模型，在同一个工作目录里只读运行（会话栏「自动」组里看得到它）。
- 它能读会话记录和代码，判断先后依赖、改的是不是同一块代码，最后输出一段 JSON：
  {"order": [留在队列里的 id，按新顺序], "parallel": [{"ids": [...], "task": "补全上下文、能独立看懂的任务"}],
   "reasons": {id: "一句理由"}, "summary": "一两句总结"}
- 应用：留下的按新顺序重排（只动仍在排队的）；并行的每组开一个新的网页会话去做，原消息移出队列。
- 排程跑的几分钟里用户可能又改了队列：已经发出、删掉的不再动，新加的留在原位。
- 两种用法：
  - 手动排程（右键「AI 排程」）：排 PLAN_MIN 条以上时排一次，排完就结束，队列照常往下发。
  - AI 调度（右键开关，按会话记住）：队列每变一次（发出一条、加了、删了、改了）就在后台重新排程，
    通常趁当前这一轮还在跑时就排好；这一轮结束时排程还没出结果，下一条就等它（引导的照发）。
"""

from __future__ import annotations

import json
import logging
import re
import threading
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lingnet.errors import LingnetError

if TYPE_CHECKING:
    from lingnet.node import Node

log = logging.getLogger(__name__)

#: 至少排了这么多条才值得排程（页面右键菜单也按这个显示）
PLAN_MIN = 5
#: AI 调度：排着这么多条以上才排（只剩一条没得排）
AUTO_MIN = 2
#: 读会话记录尾部多少字节找模型、工作目录
TAIL_BYTES = 512 << 10


def session_facts(path: Path | None) -> dict[str, str]:
    """从会话记录尾部取当前用的模型和工作目录（CC：assistant 消息的 model、记录的 cwd；Codex：turn_context）。"""
    facts = {"model": "", "cwd": ""}
    if not path:
        return facts
    try:
        size = path.stat().st_size
        with path.open("rb") as file:
            file.seek(max(0, size - TAIL_BYTES))
            lines = file.read().splitlines()
    except OSError:
        return facts
    for line in reversed(lines):
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if not isinstance(record, dict):
            continue
        payload = record.get("payload") if record.get("type") in ("turn_context", "session_meta") else None
        if payload:  # Codex
            facts["model"] = facts["model"] or str(payload.get("model") or "")
            facts["cwd"] = facts["cwd"] or str(payload.get("cwd") or "")
        else:  # CC
            message = record.get("message") if isinstance(record.get("message"), dict) else {}
            if record.get("type") == "assistant" and not record.get("isApiErrorMessage") and message.get("model") not in (None, "", "<synthetic>"):
                facts["model"] = facts["model"] or str(message["model"])
            facts["cwd"] = facts["cwd"] or str(record.get("cwd") or "")
        if facts["model"] and facts["cwd"]:
            break
    return facts


def parse_plan(text: str) -> dict[str, Any]:
    """取 AI 回复里最后一段 JSON（允许包在 ```json 里）。"""
    blocks = re.findall(r"```(?:json)?\s*(\{.*?\})\s*```", text, re.S)
    candidates = blocks or [text[text.find("{"):text.rfind("}") + 1]]
    for raw in reversed(candidates):
        try:
            plan = json.loads(raw)
        except ValueError:
            continue
        if isinstance(plan, dict):
            return plan
    raise LingnetError("排程 AI 没给出可用的 JSON 结果")


def plan_prompt(harness: str, session_id: str, cwd: str, transcript: Path | None, rows: list[dict[str, Any]]) -> str:
    items = "\n".join(
        f"- id={row['id']}：{row['text']}" + (f"（附件：{', '.join(a.get('name') or a.get('path', '') for a in row['attachments'])}）" if row["attachments"] else "")
        for row in rows)
    where = f"会话记录在 {transcript}，可以读最后一段了解这些消息在说什么。" if transcript else ""
    return f"""你是任务排程助手。{harness} 会话 {session_id}（工作目录 {cwd or '未知'}）里排着 {len(rows)} 条还没发出的消息，会按顺序一条条交给这个会话的 AI 去做。{where}
可以读代码判断每条要改哪些文件；不要修改任何文件，不要运行会改动东西的命令。

请做两件事：
1. 排顺序：被别的任务依赖的先做；改同一块代码、同一个页面的挨在一起；其余基本保持原顺序，不为排而排。
2. 挑并行：改动范围和其余排队任务、和会话最近正在做的事明显不重叠、几乎不会改同一批文件的，可以另开新会话同时做。拿不准就留在队列里。
   能并行的每组写一段 task：把消息需要的上下文补全（“这里”“这个”指哪个页面、哪个文件、哪个功能，截图附件照样带上），让一个没看过这段对话的 AI 能直接开工；不要改动原意。

排队的消息：
{items}

最后只输出一段 JSON（不要别的文字），格式：
{{"order": ["留在队列里的 id，按新顺序"], "parallel": [{{"ids": ["并行做的 id"], "task": "补全上下文后的任务"}}],
 "reasons": {{"id": "这条为什么排在这 / 为什么能并行，一句话"}}, "summary": "一两句总结怎么排的"}}"""


class Planner:
    def __init__(self, node: Node):
        self.node = node
        self.plans: dict[tuple[str, str], dict[str, Any]] = {}
        self._lock = threading.Lock()
        #: AI 调度：每个会话最近一次排程（结束时）的队列样子；队列和它不一样了就重排
        self.planned: dict[tuple[str, str], frozenset] = {}

    @staticmethod
    def _shape(rows: list[dict[str, Any]]) -> frozenset:
        return frozenset((row["id"], row["text"]) for row in rows if row["state"] == "pending" and not row["steer"])

    def auto_gate(self, ai: str, session_id: str, rows: list[dict[str, Any]]) -> bool:
        """发件箱每次检查会话时调：开了 AI 调度、队列变了就后台重新排程。返回 True 表示排程还没出结果，下一条先别发。
        rows 只是发件箱手上的快照，不拿来判断（见下）。"""
        settings = self.node.store.outbox_autoplan(ai, session_id)
        if settings is None or self.node.store.outbox_paused(ai, session_id):
            return False
        key = (ai, session_id)
        if (self.plans.get(key) or {}).get("state") == "running":
            return True
        # 现读队列：发件箱传来的是这次检查开头的快照，排程恰好在这期间结束的话，快照里还有已分出去并行的那几条
        shape = self._shape(self.node.store.list_outbox(ai, session_id))
        if len(shape) < AUTO_MIN or self.planned.get(key) == shape:
            return False
        try:
            self.start(ai, session_id, settings.get("model", ""), settings.get("resource", ""), settings.get("effort", ""), minimum=AUTO_MIN)
        except LingnetError:
            self.planned[key] = shape
            return False
        return True

    def set_auto(self, ai: str, session_id: str, on: bool, model: str = "", resource: str = "", effort: str = "") -> None:
        self.node.store.set_outbox_autoplan(ai, session_id, on, {"model": model, "resource": resource, "effort": effort})
        self.planned.pop((ai, session_id), None)
        self.node.outbox.wake()

    def view(self, ai: str, session_id: str) -> dict[str, Any] | None:
        return self.plans.get((ai, session_id))

    def dismiss(self, ai: str, session_id: str) -> None:
        with self._lock:
            if (self.plans.get((ai, session_id)) or {}).get("state") != "running":
                self.plans.pop((ai, session_id), None)

    def start(self, ai: str, session_id: str, model: str = "", resource: str = "", effort: str = "",
              minimum: int = PLAN_MIN) -> dict[str, Any]:
        from lingnet.outbox import EDITABLE
        key = (ai, session_id)
        rows = [row for row in self.node.store.list_outbox(ai, session_id) if row["state"] in EDITABLE]
        if len(rows) < minimum:
            raise LingnetError(f"排队不到 {minimum} 条，不用排程")
        with self._lock:
            if (self.plans.get(key) or {}).get("state") == "running":
                raise LingnetError("已经在排程了")
            self.plans[key] = {"state": "running", "started_at": time.time(), "count": len(rows)}
        transcript = self.node.sessions._transcript("codex" if ai == "codex" else "claude-code", session_id)
        facts = session_facts(Path(transcript) if transcript else None)
        settings = {"model": model or facts["model"], "resource": resource, "effort": effort, "cwd": facts["cwd"]}
        threading.Thread(target=self._run, args=(key, rows, transcript, settings), daemon=True, name="lingnet-planner").start()
        return self.plans[key]

    def _run(self, key: tuple[str, str], rows: list[dict[str, Any]], transcript: Any, settings: dict[str, str]) -> None:
        from lingnet.runtime.base import RunRequest
        from lingnet.runtime.claude_code import ClaudeCodeRuntime
        from lingnet.runtime.codex import CodexRuntime
        ai, session_id = key
        codex = ai == "codex"
        try:
            runtime = (CodexRuntime if codex else ClaudeCodeRuntime)(self.node.platform)
            if not runtime.executable():
                raise LingnetError(f"本机没有 {'Codex' if codex else 'Claude Code'}")
            # 跟当前会话同一个渠道和模型：网页会话页面传来所选供应；终端会话照它自己的配置，只指定模型
            channel = self.node.combos.session_channel("session-cx" if codex else "session-cc", settings["model"], "",
                                                       settings["resource"]) if settings["resource"] else None
            model = (channel or {}).get("model") or settings["model"]
            cwd = Path(settings["cwd"]) if settings["cwd"] and Path(settings["cwd"]).is_dir() else self.node.dir
            prompt = plan_prompt("Codex" if codex else "Claude Code", session_id, settings["cwd"], transcript, rows)
            result = runtime.run(RunRequest(prompt=prompt, system_prompt="", cwd=cwd, idle_timeout=600,
                                            permission_mode="default", model=model, channel=channel))
            plan = parse_plan(result.text)
            applied = self._apply(key, plan, settings)
            self._settled(key)
            self.plans[key] = {"state": "done", "finished_at": time.time(), "count": len(rows), **applied}
        except Exception as exc:  # noqa: BLE001 - 排程失败只影响这次排程，队列照旧
            log.exception("AI 排程失败")
            self._settled(key)
            self.plans[key] = {"state": "failed", "finished_at": time.time(), "error": str(exc)[:300]}
        self.node.outbox.wake()  # 排完立刻让发件箱接着发

    def _settled(self, key: tuple[str, str]) -> None:
        """记下排完时的队列（先于改状态记，免得 AI 调度在这空当又起一次）：只在它再变时重排；失败了也记，免得一直重试。"""
        self.planned[key] = self._shape(self.node.store.list_outbox(*key))

    def _apply(self, key: tuple[str, str], plan: dict[str, Any], settings: dict[str, str]) -> dict[str, Any]:
        """照排程结果改队列：并行的每组开新会话、移出队列；留下的按新顺序排。只动仍在排队的。"""
        from lingnet.outbox import EDITABLE
        ai, session_id = key
        current = {row["id"]: row for row in self.node.store.list_outbox(ai, session_id) if row["state"] in EDITABLE}
        reasons = {str(k): str(v)[:200] for k, v in (plan.get("reasons") or {}).items() if k in current}
        parallel = []
        for group in plan.get("parallel") or []:
            ids = [i for i in (group.get("ids") or []) if i in current]
            if not ids:
                continue
            task = str(group.get("task") or "").strip() or "\n\n".join(current[i]["text"] for i in ids)
            attachments = [a for i in ids for a in current[i]["attachments"] if a.get("path")]
            texts = [current[i]["text"][:80] for i in ids]
            run_id = self._spawn(ai, task, attachments, settings, session_id)
            for i in ids:
                self.node.store.remove_outbox(i)
                current.pop(i)
            parallel.append({"ids": ids, "run_id": run_id, "task": task[:300], "texts": texts})
        # 计划里没提到的（排程期间新加的等）保持原有相对位置，排在后面
        order = [i for i in dict.fromkeys(plan.get("order") or []) if i in current]
        order += [i for i in current if i not in order]
        if len(order) > 1:
            self.node.outbox.reorder(ai, session_id, order)
        return {"summary": str(plan.get("summary") or "")[:500], "reasons": reasons, "parallel": parallel}

    def _spawn(self, ai: str, task: str, attachments: list[dict[str, Any]], settings: dict[str, str], source: str) -> str:
        """开一个新会话去做并行的任务（同一 harness、模型、工作目录），返回这一轮的 run id。
        不是人手动建的，跟着源会话放：源会话在网页组的哪个分组就进哪个；源会话在终端、自动组，就归自动组（跑完进历史）。"""
        import asyncio
        chat = self.node.chats["codex" if ai == "codex" else "claude-code"]
        sessions = getattr(self.node, "sessions", None)
        folder = sessions.web_folder(chat.id, source) if sessions is not None else None
        loop = self.node.outbox._loop
        if loop is None:
            raise LingnetError("灵网还没启动完，开不了并行会话")

        async def start() -> str:
            try:
                run = chat.start_run(task, None, chat.default_mode, attachments, settings["model"], settings["effort"],
                                     settings["cwd"], settings["resource"])
            except Exception:  # noqa: BLE001 - 模型不在网页会话的可选列表里：用会话默认模型
                run = chat.start_run(task, None, chat.default_mode, attachments, "", settings["effort"],
                                     settings["cwd"], settings["resource"])
            # 会话 id 要等这一轮起来才有，到时按这两项登记（见 Run.emit）
            run.embedded = folder is None
            run.folder = folder or ""
            return run.id
        return asyncio.run_coroutine_threadsafe(start(), loop).result(timeout=60)
