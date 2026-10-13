class LingnetError(RuntimeError):
    """可以直接展示给调用方的业务错误（参数不对、未开启、跳数超限等）。"""


class PeerError(RuntimeError):
    """联系其他设备失败（网络不通、令牌失效、对端报错）。"""

    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status
