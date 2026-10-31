import os
from contextlib import ExitStack
from pathlib import Path
import zipfile

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from lingnet import Lingnet, messaging
from lingnet.errors import PeerError
from lingnet.peers import PeerClient
from tests.test_lingnet import ADMIN, FakeHost, QuietPlatform

URLS = {"a": "http://a.test/api/lingnet", "b": "http://b.test/api/lingnet"}


@pytest.fixture
def pair(tmp_path, monkeypatch, request):
    """两个节点 a、b 互相连接；PeerClient 的请求按地址转给对应节点的 TestClient。"""
    monkeypatch.setattr(messaging, "CHUNK_SIZE", 1000)  # 小块，覆盖多块并行
    monkeypatch.setattr(messaging, "UPLOAD_CHUNK_SIZE", 700)
    nodes, clients = {}, {}
    # 测速会并发发出大量请求；复用每个节点的事件循环，避免 Windows
    # 为每个小块反复创建 Proactor/socketpair 并耗尽本机端口。
    stack = ExitStack()
    request.addfinalizer(stack.close)
    for name in URLS:
        (tmp_path / name).mkdir()
        instance = Lingnet(FakeHost(tmp_path / name), QuietPlatform())
        instance.node.save_config({"inbox_dir": str(tmp_path / name / "inbox"), "display_name": name.upper()})
        app = FastAPI()
        for router in instance.routers():
            app.include_router(router)
        nodes[name], clients[name] = instance.node, stack.enter_context(TestClient(app))
    for me, other in (("a", "b"), ("b", "a")):
        peer = nodes[me].config_store.add_peer(url=URLS[other], token=nodes[other].config()["token"], name=other.upper())
        nodes[me].config_store.update_peer(peer["id"], {"node_id": nodes[other].config()["node_id"]})

    def send(self, method, path, data, content_type, params, timeout):
        name = next(n for n, url in URLS.items() if self.url == url)
        response = clients[name].request(method, f"/api/lingnet{path}", content=data, params=params,
                                         headers={"Authorization": f"Bearer {self.token}", "Content-Type": content_type})
        if response.status_code >= 400:
            raise PeerError(f"HTTP {response.status_code}：{response.json().get('detail')}", status=response.status_code)
        return response.content

    monkeypatch.setattr(PeerClient, "_send", send)
    return nodes, clients


def key_of(nodes, me, other):
    return nodes[me].config_store.peer(other.upper())["node_id"]


def test_text_message_and_unread(pair):
    nodes, clients = pair
    sent = nodes["a"].messenger.send_text("B", "你好")
    assert sent["status"] == "sent" and sent["direction"] == "out"
    conv = clients["b"].get("/api/lingnet/admin/messages", headers=ADMIN).json()
    assert conv[0]["name"] == "A" and conv[0]["unread"] == 1
    key = conv[0]["key"]
    items = clients["b"].get(f"/api/lingnet/admin/messages/{key}", headers=ADMIN).json()
    assert [(m["direction"], m["text"], m["id"]) for m in items] == [("in", "你好", sent["id"])]
    assert nodes["b"].platform.notices[-1] == ("灵网 · A", "你好")
    clients["b"].post(f"/api/lingnet/admin/messages/{key}/read", headers=ADMIN)
    assert clients["b"].get("/api/lingnet/admin/messages", headers=ADMIN).json()[0]["unread"] == 0
    # 发送方重试同一 id 不会重复入库。
    nodes["b"].messenger.receive_text({"id": sent["id"], "sender": sent["sender"], "text": "你好"})
    assert len(nodes["b"].messenger.messages(key)) == 1


def test_send_file_in_parallel_chunks(pair, tmp_path):
    nodes, _ = pair
    source = tmp_path / "data.bin"
    content = bytes(range(256)) * 22  # 5632 字节，6 块
    source.write_bytes(content)
    sent = nodes["a"].messenger.send_file("B", str(source), text="附言", background=False)
    assert sent["status"] == "sent" and sent["done_bytes"] == len(content), sent["error"]
    received = nodes["b"].messenger.messages(key_of(nodes, "b", "a"))[-1]
    assert received["status"] == "received" and received["text"] == "附言" and received["done_bytes"] == len(content)
    assert open(received["file_path"], "rb").read() == content
    # 重名不覆盖。
    again = nodes["a"].messenger.send_file("B", str(source), background=False)
    assert again["status"] == "sent"
    assert nodes["b"].messenger.messages(key_of(nodes, "b", "a"))[-1]["file_path"].endswith("data (1).bin")


def test_send_directory_as_zip(pair, tmp_path):
    nodes, _ = pair
    folder = tmp_path / "folder"
    (folder / "sub").mkdir(parents=True)
    (folder / "a.txt").write_text("甲")
    (folder / "sub" / "b.txt").write_text("乙" * 3000)
    sent = nodes["a"].messenger.send_file("B", str(folder), background=False)
    assert sent["status"] == "sent" and sent["file_name"] == "folder.zip"
    received = nodes["b"].messenger.messages(key_of(nodes, "b", "a"))[-1]
    with zipfile.ZipFile(received["file_path"]) as archive:
        assert sorted(archive.namelist()) == ["folder/a.txt", "folder/sub/b.txt"]
        assert archive.read("folder/sub/b.txt").decode() == "乙" * 3000
    assert not list((nodes["a"].dir / "outbox").glob("*.zip"))  # 发完清掉临时包


def test_fetch_file_and_directory(pair, tmp_path):
    nodes, _ = pair
    remote = tmp_path / "remote.log"
    remote.write_text("日志" * 2000)
    fetched = nodes["a"].messenger.fetch_file("B", str(remote), background=False)
    assert fetched["status"] == "received" and fetched["read_at"], fetched["error"]
    assert open(fetched["file_path"], encoding="utf-8").read() == "日志" * 2000
    fetched = nodes["a"].messenger.fetch_file("B", str(tmp_path / "b"), background=False)  # b 节点自己的数据目录
    assert fetched["status"] == "received" and fetched["file_name"] == "b.zip"

    nodes["b"].save_config({"share_files": False})
    refused = nodes["a"].messenger.fetch_file("B", str(remote), background=False)
    assert refused["status"] == "failed" and "未允许" in refused["error"]
    missing = nodes["a"].messenger.fetch_file("B", "relative/path", background=False)
    assert missing["status"] == "failed"


def test_list_directory(pair, tmp_path):
    nodes, _ = pair
    client = nodes["a"].peer_client(nodes["a"].config_store.peer("B"))
    folder = tmp_path / "shared"
    (folder / "sub").mkdir(parents=True)
    (folder / "b.txt").write_text("乙")
    (folder / "A.txt").write_text("甲甲")
    (folder / ".hidden").write_text("")
    listed = client.request("GET", "/files/list", params={"path": str(folder)})
    assert [(e["name"], e["dir"], e["size"]) for e in listed["entries"]] == [("sub", True, None), ("A.txt", False, 6), ("b.txt", False, 3)]
    assert listed["total"] == 3
    assert client.request("GET", "/files/list", params={"path": str(folder), "limit": 1})["entries"][0]["name"] == "sub"
    with pytest.raises(PeerError, match="不是目录"):
        client.request("GET", "/files/list", params={"path": str(folder / "b.txt")})
    nodes["b"].save_config({"share_files": False})
    with pytest.raises(PeerError, match="未允许"):
        client.request("GET", "/files/list", params={"path": str(folder)})


def test_cancel_midway_cleans_up_receiver(pair, tmp_path, monkeypatch):
    nodes, _ = pair
    source = tmp_path / "big.bin"
    source.write_bytes(b"x" * 20_000)
    original = PeerClient.raw
    calls = []

    def raw(self, method, path, data=None, params=None, timeout=None):
        if method == "PUT":
            calls.append(path)
            for event in list(nodes["a"].messenger._cancels.values()):
                event.set()  # 第一块发出时用户点了取消
        return original(self, method, path, data, params, timeout)

    monkeypatch.setattr(PeerClient, "raw", raw)
    monkeypatch.setattr(messaging, "UPLOAD_PARALLEL", 1)
    sent = nodes["a"].messenger.send_file("B", str(source), background=False)
    assert sent["status"] == "cancelled" and len(calls) < 20
    received = nodes["b"].messenger.get(sent["id"])
    assert received["status"] == "cancelled"
    assert not list((nodes["b"].dir / "incoming").glob("*.part"))


def test_speedtest_and_reconcile(pair):
    nodes, clients = pair
    result = clients["a"].post(f"/api/lingnet/admin/messages/{key_of(nodes, 'a', 'b')}/speedtest", headers=ADMIN).json()
    assert result["rtt_ms"]["min"] >= 0 and result["download_mbps"]["parallel"] > 0 and result["upload_mbps"]["single"] > 0

    stuck = nodes["a"].store.create_message(peer_key="x", direction="out", kind="file", status="sending")
    assert nodes["a"].reconcile() == 1
    assert nodes["a"].messenger.get(stuck["id"])["status"] == "failed"
    assert nodes["a"].messenger.cancel(stuck["id"])["status"] == "failed"
    # 别的进程里活着的灵网正在传的不动；它退出后才收尾
    live = nodes["a"].store.create_message(peer_key="x", direction="out", kind="file", status="sending")
    nodes["a"].store.update_message(live["id"], owner=f"{os.getpid()}:other")
    assert nodes["a"].reconcile() == 0 and nodes["a"].messenger.get(live["id"])["status"] == "sending"
    nodes["a"].store.update_message(live["id"], owner="999999999:gone")
    assert nodes["a"].reconcile() == 1 and nodes["a"].messenger.get(live["id"])["status"] == "failed"


def test_manifest_capabilities_and_peer_auth(pair):
    nodes, clients = pair
    manifest = clients["b"].get("/api/lingnet/manifest", headers={"Authorization": f"Bearer {nodes['b'].config()['token']}"}).json()
    assert {"messages", "files", "cancel"} <= set(manifest["capabilities"])
    assert clients["b"].post("/api/lingnet/messages", json={"text": "hi"}).status_code == 401


def test_delete_to_trash_and_restore(pair, tmp_path):
    nodes, _ = pair
    nodes["b"].save_config({"remote_control": True})
    client = PeerClient(URLS["b"], nodes["b"].config()["token"])
    folder = tmp_path / "data" / "set"
    folder.mkdir(parents=True)
    (folder / "x.txt").write_text("hello")
    record = client.request("POST", "/files/delete", {"path": str(folder)})
    assert not folder.exists() and record["dir"] and record["size"] == 5
    assert (Path(record["stored"]) / "x.txt").read_text() == "hello"
    assert [x["id"] for x in client.request("GET", "/trash")["items"]] == [record["id"]]
    with pytest.raises(PeerError, match="不能删除"):
        client.request("POST", "/files/delete", {"path": record["stored"]})
    with pytest.raises(PeerError, match="404"):
        client.request("POST", "/files/delete", {"path": str(folder)})
    client.request("POST", f"/trash/{record['id']}/restore")
    assert (folder / "x.txt").read_text() == "hello" and client.request("GET", "/trash")["items"] == []
    nodes["b"].save_config({"remote_control": False})
    with pytest.raises(PeerError, match="未允许"):
        client.request("POST", "/files/delete", {"path": str(folder)})


def test_exec(pair, tmp_path):
    nodes, _ = pair
    client = PeerClient(URLS["b"], nodes["b"].config()["token"])
    with pytest.raises(PeerError, match="未允许"):  # off by default
        client.request("POST", "/exec", {"command": "echo hi"})
    nodes["b"].save_config({"remote_control": True})
    client = PeerClient(URLS["b"], nodes["b"].config()["token"])
    done = client.request("POST", "/exec", {"command": "echo hi; exit 3", "cwd": str(tmp_path)})
    assert done["exit_code"] == 3 and done["stdout"].strip() == "hi" and done["cwd"] == str(tmp_path)
    late = client.request("POST", "/exec", {"command": "sleep 5", "timeout": 1})
    assert late["timed_out"] and late["exit_code"] is None
    nodes["b"].save_config({"remote_control": False})
    with pytest.raises(PeerError, match="未允许"):
        client.request("POST", "/exec", {"command": "echo hi"})
