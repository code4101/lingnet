import json

from lingnet import token_rate
from lingnet.token_rate import TokenRates


def test_rate_from_transcript_counts_new_messages_once(tmp_path, monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(token_rate.time, "time", lambda: clock[0])
    path = tmp_path / "s.jsonl"
    old = {"type": "assistant", "message": {"id": "m0", "usage": {"output_tokens": 9999}}}
    path.write_text(json.dumps(old) + "\n")
    rates = TokenRates()
    assert rates.from_transcript(("cc", "s"), path) == 0  # 第一次只记下末尾，历史不算
    # 10 秒后写完一条消息（分两行写，用量相同只算一次）+ 一条工具结果
    clock[0] += 10
    lines = [{"type": "assistant", "message": {"id": "m1", "usage": {"output_tokens": 300}}},
             {"type": "assistant", "message": {"id": "m1", "usage": {"output_tokens": 300}}},
             {"type": "user", "message": {"content": "output_tokens 不算"}}]
    with path.open("a") as file:
        file.write("".join(json.dumps(line) + "\n" for line in lines))
    assert rates.from_transcript(("cc", "s"), path) == 30.0
    # 一分钟窗口外的增量不再算
    clock[0] += 120
    rates.from_transcript(("cc", "s"), path)
    clock[0] += 10
    assert rates.from_transcript(("cc", "s"), path) == 0


def test_rate_from_total():
    rates = TokenRates()
    assert rates.from_total(("cc", "w"), 0) == 0
    rates.forget(set())
    assert ("cc", "w") not in rates._trackers
