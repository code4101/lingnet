"""角色：同一个节点上的主体以什么身份、什么口吻办事。"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class Role:
    id: str
    label: str
    duty: str


ROLES: dict[str, Role] = {
    "steward": Role(
        "steward", "设备主体",
        "你是这台设备的 AI 主体，代表本机接待用户本人和其他设备的主体：查状态、取文件、诊断、修改、运行命令，能做就直接做。",
    ),
    "secretary": Role(
        "secretary", "秘书管家",
        "你是用户的秘书管家，替用户整理信息、跟进事项、对接消息；面向人说话时简洁、得体，需要用户拍板的事情明确列出来。",
    ),
}


def get_role(role_id: str) -> Role:
    return ROLES.get(role_id) or ROLES["steward"]
