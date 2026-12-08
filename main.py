import json
import os
import socket
import sys
import threading

import uvicorn

from app_paths import AppPaths, desktop_mode
from desktop_bridge import DesktopBridge
from engine import LiveEngine, ensure_proto_compiled, normalize_live_url, resolve_cdp_ws_endpoint
from server import create_app

__all__ = [
    "ensure_proto_compiled",
    "normalize_live_url",
    "resolve_cdp_ws_endpoint",
]


class BackendServer(uvicorn.Server):
    async def startup(self, sockets=None) -> None:
        await super().startup(sockets=sockets)
        if self.started:
            state = self.config.app.state
            print(f"🎙️ AI 直播助播导播台 http://127.0.0.1:{state.web_port}", flush=True)
            print(f"📡 原始弹幕 WebSocket ws://127.0.0.1:{state.engine.barrage_ws.port}", flush=True)
            ready = {"web_port": state.web_port, "ws_port": state.engine.barrage_ws.port}
            print(f"DOUYIN_BACKEND_READY {json.dumps(ready)}", flush=True)


def main() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    ensure_proto_compiled()
    desktop = desktop_mode()
    paths = AppPaths.resolve()
    paths.initialize()
    default_host = "127.0.0.1" if desktop else "0.0.0.0"
    web_host = os.getenv("WEB_HOST", default_host)
    ws_host = os.getenv("WS_HOST", default_host)
    web_port = int(os.getenv("WEB_PORT", "0" if desktop else "8889"))
    ws_port = int(os.getenv("WS_PORT", "0" if desktop else "8888"))
    bridge = None
    if os.getenv("DESKTOP_BRIDGE_MODE") == "1":
        bridge = DesktopBridge(os.getenv("DESKTOP_BRIDGE_TOKEN", ""))

    engine = LiveEngine(
        config_path=str(paths.data / "config.json"),
        pitch_path=str(paths.data / "pitch.txt"),
        knowledge_path=str(paths.data / "knowledge.txt"),
        voice_refs_dir=str(paths.data / "voice_refs"),
        data_dir=paths.data,
        desktop=desktop,
        desktop_bridge=bridge,
        dotenv_path=paths.data / ".env" if desktop or os.getenv("DOUYIN_DATA_DIR") else None,
        ws_host=ws_host,
        ws_port=ws_port,
    )
    app = create_app(engine, web_dir=paths.resources / "web", desktop_host=web_host if desktop else None)
    config = uvicorn.Config(
        app, host=web_host, port=web_port, log_level="warning",
        loop="asyncio" if desktop else "auto", http="h11" if desktop else "auto",
        ws="websockets-sansio" if desktop else "auto", proxy_headers=not desktop,
        timeout_graceful_shutdown=4 if desktop else None,
    )
    server = BackendServer(config)
    parent_closed = threading.Event()
    if os.getenv("DOUYIN_WATCH_STDIN") == "1":
        def watch_parent() -> None:
            try:
                while sys.stdin.readline().strip() not in ("", "shutdown"):
                    pass
            finally:
                parent_closed.set()
                server.should_exit = True

        threading.Thread(target=watch_parent, daemon=True).start()

    # Hold the OS-assigned socket through startup, eliminating the probe/bind race.
    family, kind, proto, _, address = socket.getaddrinfo(
        web_host, web_port, type=socket.SOCK_STREAM,
    )[0]
    with socket.socket(family, kind, proto) as listener:
        if sys.platform == "win32":
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        else:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(address)
        listener.listen(config.backlog)
        app.state.web_port = listener.getsockname()[1]
        server.run(sockets=[listener])
    if not server.started and not parent_closed.is_set():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
