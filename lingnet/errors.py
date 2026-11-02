class LingnetError(RuntimeError):
    """可以直接展示给调用方的业务错误（参数不对、未开启、跳数超限等）。"""


class NotDelivered(LingnetError):
    """往终端输入之前就失败了（找不到会话或窗口、没有权限等），文字肯定没进终端，可以放心重发。"""


class Uncertain(LingnetError):
    """上次提交在输入过程中出错，不知道文字进没进终端；要用户看过终端后明确选择重发。"""


class Conflict(LingnetError):
    """与当前状态冲突（会话运行中不能关闭、会话不在终端里等），接口返回 409。"""


class NotInTerminal(NotDelivered, Conflict):
    """会话不在终端里（已结束或是程序拉起的），没法往里打字；文字肯定没发出去。"""


class PeerError(RuntimeError):
    """联系其他设备失败（网络不通、令牌失效、对端报错）。"""

    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status
