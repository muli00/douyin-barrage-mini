import asyncio
import ipaddress
import secrets
from typing import TYPE_CHECKING
from uuid import uuid4

from starlette.websockets import WebSocket, WebSocketDisconnect

from live_platforms import PLATFORMS

if TYPE_CHECKING:
    from engine import LiveEngine


class DesktopBridge:
    def __init__(self, token: str) -> None:
        if not token:
            raise ValueError("DESKTOP_BRIDGE_MODE 需要设置 DESKTOP_BRIDGE_TOKEN")
        self.token = token.encode()
        self.peer: WebSocket | None = None
        self.pending: dict[str, asyncio.Future] = {}
        self.connected = asyncio.Event()
        self._send_lock = asyncio.Lock()

    @staticmethod
    def _loopback(websocket: WebSocket) -> bool:
        try:
            return bool(websocket.client and ipaddress.ip_address(websocket.client.host).is_loopback)
        except ValueError:
            return False

    async def serve(self, ws: WebSocket, engine: "LiveEngine") -> None:
        token = ws.headers.get("x-desktop-bridge-token", "").encode()
        if (
            not self._loopback(ws)
            or ws.headers.get("origin") is not None
            or not secrets.compare_digest(token, self.token)
            or self.peer is not None
        ):
            await ws.close(code=1008)
            return

        self.peer = ws
        try:
            await ws.accept()
            self.connected.set()
            while True:
                try:
                    message = await ws.receive_json()
                except (ValueError, KeyError):
                    await ws.close(code=1003)
                    return
                if not isinstance(message, dict):
                    continue
                if message.get("type") == "result":
                    request_id = message.get("request_id")
                    future = self.pending.get(request_id) if isinstance(request_id, str) else None
                    if future and not future.done():
                        future.set_result(message)
                else:
                    await engine.handle_desktop_event(message)
        except WebSocketDisconnect:
            pass
        finally:
            self.connected.clear()
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(ConnectionError("桌面浏览器桥接已断开"))
            try:
                await engine.desktop_peer_lost()
            finally:
                self.peer = None

    async def call(self, command: str, *, timeout: float = 20, **payload) -> dict:
        if command in ("room_connect", "room_disconnect", "send_chat"):
            if payload.setdefault("platform", "douyin") not in PLATFORMS:
                raise ValueError("未知直播平台")
        try:
            await asyncio.wait_for(self.connected.wait(), timeout=4)
        except asyncio.TimeoutError as exc:
            raise ConnectionError("桌面浏览器尚未连接，请重启客户端后重试") from exc
        ws = self.peer
        if ws is None:
            raise ConnectionError("桌面浏览器桥接已断开")
        request_id = uuid4().hex
        future = asyncio.get_running_loop().create_future()
        self.pending[request_id] = future
        try:
            async with self._send_lock:
                if self.peer is not ws or not self.connected.is_set():
                    raise ConnectionError("桌面浏览器桥接已断开")
                await ws.send_json(dict(payload, type="command", command=command, request_id=request_id))
            result = await asyncio.wait_for(future, timeout=timeout)
            if result.get("ok") is not True:
                raise RuntimeError(str(result.get("error") or "桌面浏览器操作失败"))
            return result
        except asyncio.TimeoutError as exc:
            raise TimeoutError(f"桌面浏览器操作超时 ({command})") from exc
        finally:
            self.pending.pop(request_id, None)
            if future.done() and not future.cancelled():
                future.exception()
            else:
                future.cancel()
