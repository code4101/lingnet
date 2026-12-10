import socket
import sys
from threading import Thread
from pathlib import Path

import uvicorn
from lingnet.config import ConfigStore
from lingnet.server import Service


directory = Path(sys.argv[1])
service = Service(directory)
server = uvicorn.Server(uvicorn.Config(service.app, log_level="error"))

@service.app.get("/fixture-idle")
def idle():
    return {"idle": service.lingnet.node.execution.unfinished_workers() == 0}

def stop_on_stdin():
    sys.stdin.readline()
    server.should_exit = True

Thread(target=stop_on_stdin, daemon=True).start()
with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    print(f"{listener.getsockname()[1]} {ConfigStore(directory).admin_token()}", flush=True)
    server.run(sockets=[listener])
