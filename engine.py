import asyncio
import collections
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Deque, Dict, List, Optional, Set
from urllib.parse import urlparse
from uuid import uuid4

from ai_assistant import AIAssistant
from app_config import AppConfig
from desktop_bridge import DesktopBridge
from decoder import decode_frame
from live_platforms import PLATFORMS, URL_KEYS, detect_platform, is_barrage_socket, normalize_live_url
from sender import BarrageSender, chat_selectors, inject_cookies_if_exists, normalize_cookies
from voice_refs import list_references
from voice_speaker import (
    MIMO_VOICE_PRESETS,
    VOICE_PRESETS,
    parse_pitch_text,
    synthesize_speech,
)
from ws_server import LocalWSServer


def ensure_proto_compiled() -> None:
    if getattr(sys, "frozen", False) or os.getenv("SKIP_PROTO_COMPILE") == "1":
        return
    root = Path(__file__).resolve().parent
    for platform in PLATFORMS:
        proto = root / "proto" / f"{platform}.proto"
        compiled = root / f"{platform}_pb2.py"
        # Git checkouts may timestamp the source after the precompiled module.
        if compiled.exists() and not shutil.which("protoc"):
            continue
        if not compiled.exists() or proto.stat().st_mtime > compiled.stat().st_mtime:
            subprocess.run(["protoc", "-I", "proto", "--python_out=.", f"proto/{proto.name}"],
                           cwd=root, check=True)


def resolve_cdp_ws_endpoint(cdp_http_url: str) -> str:
    """将域名解析为 IP 地址并获取 WebSocket 调试地址，满足 Chrome/Edge 仅允许 IP / localhost 的校验。"""
    parsed = urlparse(cdp_http_url.strip())
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or 9222
    host_ip = host if host == "localhost" else socket.gethostbyname(host)

    if parsed.scheme in ("ws", "wss"):
        return parsed._replace(netloc=f"{host_ip}:{port}").geturl()

    version_url = f"http://{host_ip}:{port}/json/version"
    req = urllib.request.Request(version_url, headers={"Host": f"127.0.0.1:{port}"})
    with urllib.request.urlopen(req, timeout=5) as resp:
        info = json.loads(resp.read().decode("utf-8"))

    ws_url = info["webSocketDebuggerUrl"]
    ws_parsed = urlparse(ws_url)
    return ws_parsed._replace(netloc=f"{host_ip}:{port}").geturl()


def format_interaction_event(msg: Dict[str, Any]) -> tuple[str, str, str]:
    """将解析后的互动字典转换为前端监控流友好的 (kind, title, detail)。"""
    mtype = msg.get("type", "system")
    nick = str(msg.get("nickname") or "匿名用户")
    if mtype == "chat":
        return ("chat", nick, str(msg.get("content") or ""))
    if mtype == "gift":
        gname = msg.get("gift_name") or "礼物"
        cnt = msg.get("count") or 1
        return ("gift", nick, f"送出 {gname} x{cnt}")
    if mtype == "like":
        cnt = msg.get("count") or 1
        total = msg.get("total") or 0
        return ("like", nick, f"点了 {cnt} 个赞（本场总赞 {total}）")
    if mtype == "follow":
        return ("follow", nick, "关注了主播")
    if mtype == "member":
        return ("member", nick, "进入了直播间")
    if mtype == "stats":
        online = msg.get("online_text") or msg.get("online_count") or 0
        return ("stats", "直播间热度", f"当前在线观众 {online}")
    return ("system", mtype, json.dumps(msg, ensure_ascii=False))


@dataclass
class Room:
    platform: str
    status: str = "idle"
    error: str = ""
    url: str = ""
    session: str = ""
    capturing: bool = False
    task: asyncio.Task | None = None
    sender: BarrageSender | None = None
    pending: set[asyncio.Task] = field(default_factory=set)

    def spawn(self, coroutine) -> None:
        task = asyncio.create_task(coroutine)
        self.pending.add(task)
        task.add_done_callback(self.pending.discard)

    def state(self) -> dict:
        return {"room_status": self.status, "room_error": self.error,
                "active_url": self.url, "desktop_capturing": self.capturing}


class LiveEngine:
    """核心业务编排引擎：动态连接/切换直播间、弹幕解码、双通道 AI 答疑、商品提取生稿与前端跨平台语音推送。"""

    def __init__(
        self,
        config_path: str = "config.json",
        pitch_path: str = "pitch.txt",
        knowledge_path: str = "knowledge.txt",
        ws_port: int = 8888,
        voice_refs_dir: str = "voice_refs",
        *,
        ws_host: str = "0.0.0.0",
        data_dir: Path = Path("."),
        desktop: bool = False,
        desktop_bridge: DesktopBridge | None = None,
        dotenv_path: Path | None = None,
    ) -> None:
        self.cfg = AppConfig(config_path=config_path, desktop=desktop, dotenv_path=dotenv_path)
        self.data_dir = data_dir
        self.desktop_bridge = desktop_bridge
        self._transition = asyncio.Lock()
        self.rooms = {key: Room(key) for key in PLATFORMS}
        self.selected_platform = "douyin"
        self.pitch_path = Path(pitch_path)
        self.voice_refs_dir = Path(voice_refs_dir)
        self.ai = AIAssistant(knowledge_path=knowledge_path, config=self.cfg.data)
        self.barrage_ws = LocalWSServer(host=ws_host, port=ws_port)

        # 语音双轨队列与播报状态
        self.pitch_index: int = 0
        self.active_pitch_index: int = -1
        self.qa_queue: asyncio.Queue[Dict[str, str]] = asyncio.Queue(maxsize=40)
        self._voice_task: Optional[asyncio.Task] = None
        self._audio_ack = asyncio.Event()

        # 前端中控台 WebSocket 客户端集合与最近事件缓存
        self.ui_clients: Set[Any] = set()
        self.recent_events: Deque[Dict[str, Any]] = collections.deque(maxlen=80)

    def load_pitch_raw(self) -> str:
        if self.pitch_path.exists():
            return self.pitch_path.read_text(encoding="utf-8")
        return ""

    def load_pitch_lines(self) -> List[str]:
        return parse_pitch_text(self.load_pitch_raw())

    def save_pitch_raw(self, raw_text: str) -> List[str]:
        self.pitch_path.write_text(raw_text.strip() + "\n", encoding="utf-8")
        lines = self.load_pitch_lines()
        if self.pitch_index >= len(lines):
            self.pitch_index = 0
        return lines

    def build_state(self) -> Dict[str, Any]:
        lines = self.load_pitch_lines()
        return {
            "type": "state",
            **self.rooms[self.selected_platform].state(),
            "selected_platform": self.selected_platform,
            "rooms": {key: room.state() for key, room in self.rooms.items()},
            "config": self.cfg.to_public_dict(),
            "voices": VOICE_PRESETS,
            "mimo_voices": MIMO_VOICE_PRESETS,
            "tts_references": list_references(self.voice_refs_dir),
            "pitch_raw": self.load_pitch_raw(),
            "pitch_lines": lines,
            "pitch_index": self.pitch_index,
            "active_pitch_index": self.active_pitch_index,
            "qa_queue_size": self.qa_queue.qsize(),
            "knowledge": self.ai.load_knowledge(),
            "ui_clients": len(self.ui_clients),
        }

    async def broadcast_ui(self, payload: Dict[str, Any]) -> None:
        if not self.ui_clients:
            return
        text = json.dumps(payload, ensure_ascii=False)
        dead = []
        for ws in list(self.ui_clients):
            try:
                await ws.send_text(text)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.ui_clients.discard(ws)

    async def push_event(self, kind: str, title: str, detail: str = "", platform: str | None = None) -> None:
        ev = {
            "type": "event",
            "kind": kind,  # chat | text_reply | voice_qa | pitch | system | error
            "title": title,
            "detail": detail,
            "ts": time.strftime("%H:%M:%S"),
        }
        if platform:
            ev["platform"] = platform
        self.recent_events.append(ev)
        await self.broadcast_ui(ev)

    async def start(self) -> None:
        await self.barrage_ws.start()
        self._voice_task = asyncio.create_task(self._voice_loop())

    async def stop(self) -> None:
        await self.disconnect_room()
        if self._voice_task:
            self._voice_task.cancel()
            try:
                await self._voice_task
            except asyncio.CancelledError:
                pass
        await self.barrage_ws.stop()

    def update_config(self, patch: Dict[str, Any]) -> Dict[str, Any]:
        self.cfg.update(patch)
        self.ai.apply_config(self.cfg.data)
        return self.cfg.to_public_dict()

    async def enqueue_voice_qa(
        self, nickname: str, question: str, reply_text: str
    ) -> None:
        if self.qa_queue.full():
            try:
                self.qa_queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        await self.qa_queue.put(
            {"nickname": nickname, "question": question, "text": reply_text}
        )
        await self.broadcast_ui(self.build_state())

    async def configure(self, patch: dict) -> dict:
        """Serialize mode changes with room lifecycle operations."""
        async with self._transition:
            selected = patch.get("selected_platform", self.selected_platform)
            if not isinstance(selected, str) or selected not in PLATFORMS:
                raise ValueError("未知直播平台")
            if patch.get("live_mode") == "single" and self.cfg.get("live_mode") == "dual":
                for status in ("connected", "connecting"):
                    keep = next((r.platform for r in self.rooms.values() if r.status == status), None)
                    if keep:
                        if self.rooms[selected].status != status:
                            selected = keep
                        break
                for platform in PLATFORMS:
                    if platform != selected:
                        await self._release(platform)
            self.selected_platform = selected
            return self.update_config(patch)

    async def send_manual_text(self, text: str, target: str = "all") -> bool:
        if not isinstance(target, str) or (target != "all" and target not in PLATFORMS):
            raise ValueError("未知发送平台")
        rooms = [room for room in self.rooms.values()
                 if room.status == "connected" and target in ("all", room.platform)]
        if not rooms:
            raise RuntimeError("所选直播间尚未连接，无法发送公屏弹幕。")

        async def send(room: Room):
            if not await self._send_chat(room, text):
                raise RuntimeError("发送失败，请确认已登录")
            await self.push_event("text_reply", "导播手动公屏发言", text, room.platform)

        results = await asyncio.gather(*(send(room) for room in rooms), return_exceptions=True)
        errors = []
        for room, result in zip(rooms, results):
            if isinstance(result, Exception):
                await self.push_event("error", "手动公屏发送失败", str(result), room.platform)
                errors.append(f"{PLATFORMS[room.platform]}：{result}" if len(rooms) > 1 else str(result))
        if errors:
            raise RuntimeError("；".join(errors))
        return True

    def jump_to_pitch(self, index: int) -> None:
        lines = self.load_pitch_lines()
        if lines:
            self.pitch_index = max(0, min(index, len(lines) - 1))
            self.update_config({"voice_enabled": True, "voice_pitch_enabled": True})

    async def connect_room(self, raw_url: str | None = None, platform: str | None = None) -> None:
        async with self._transition:
            if platform is not None and (not isinstance(platform, str) or platform not in PLATFORMS):
                raise ValueError("未知直播平台")
            platform = platform or self.selected_platform
            target = normalize_live_url(raw_url or self.cfg.get(URL_KEYS[platform], ""))
            detected = detect_platform(target)
            parsed = urlparse(target)
            if not detected or not parsed.path.strip("/") or (
                self.desktop_bridge and parsed.scheme != "https"
            ) or (parsed.hostname == "live.kuaishou.com" and parsed.path.rstrip("/") == "/u"):
                raise ValueError("请填写具体的抖音或快手直播间 HTTPS 地址")
            # Validate before tearing down an existing live room.
            platform = detected
            if raw_url:
                self.update_config({URL_KEYS[platform]: target})
            for key in PLATFORMS:
                if key == platform or self.cfg.get("live_mode") == "single":
                    await self._release(key)
            self.selected_platform = platform
            room = Room(platform, status="connecting", url=target, session=uuid4().hex)
            self.rooms[platform] = room
            room.task = asyncio.create_task(
                self._navigate_desktop_room(room) if self.desktop_bridge else self._run_room_session(room)
            )
            await self.broadcast_ui(self.build_state())

    async def disconnect_room(self, platform: str | None = None) -> None:
        async with self._transition:
            if platform is not None and (not isinstance(platform, str) or platform not in PLATFORMS):
                raise ValueError("未知直播平台")
            for key in PLATFORMS:
                if platform is None or key == platform:
                    await self._release(key)
            await self.broadcast_ui(self.build_state())

    async def _release(self, platform: str, *, notify=True) -> None:
        room = self.rooms[platform]
        self.rooms[platform] = Room(platform)  # Invalidate even callbacks already queued by CDP.
        tasks = list(room.pending)
        if room.task:
            tasks.append(room.task)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        if notify and room.session and self.desktop_bridge and self.desktop_bridge.connected.is_set():
            try:
                await self.desktop_bridge.call("room_disconnect", timeout=5,
                                               platform=platform, session_id=room.session)
            except (ConnectionError, TimeoutError, RuntimeError) as exc:
                await self.push_event("error", "关闭桌面直播间失败", str(exc), platform)

    async def _navigate_desktop_room(self, room: Room) -> None:
        try:
            await self.desktop_bridge.call(
                "room_connect", timeout=65, session_id=room.session, url=room.url,
                platform=room.platform, live_mode=self.cfg.get("live_mode"),
                cookies=self._desktop_cookies() if room.platform == "douyin" else [],
            )
        except Exception as exc:
            if room.status != "error":
                await self.handle_desktop_event({
                    "type": "room_status", "session_id": room.session, "platform": room.platform,
                    "status": "error", "error": str(exc),
                })

    def _desktop_cookies(self) -> list[dict]:
        path = self.data_dir / "cookies.json"
        if not path.is_file():
            return []
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                raw = raw.get("cookies")
            if isinstance(raw, list):
                return [cookie for cookie in normalize_cookies(raw)
                        if cookie["domain"].lstrip(".").lower() in
                        {"douyin.com", "live.douyin.com", "www.douyin.com"}]
        except (OSError, ValueError, AttributeError) as exc:
            print(f"[Cookie] 无法读取导入文件: {exc}")
        return []

    async def desktop_peer_lost(self) -> None:
        async with self._transition:
            for key, room in self.rooms.items():
                if room.session:
                    await self._release(key, notify=False)
                    self.rooms[key].status = "error"
                    self.rooms[key].error = "桌面浏览器桥接已断开，请重新连接直播间"
                    await self.push_event("error", "桌面浏览器桥接已断开", "", key)
            await self.broadcast_ui(self.build_state())

    async def handle_desktop_event(self, message: dict) -> None:
        platform = message.get("platform", "douyin")
        room = self.rooms.get(platform) if isinstance(platform, str) else None
        if not room or not room.session or room.session != message.get("session_id"):
            return
        kind = message.get("type")
        if kind == "room_status":
            status = message.get("status")
            if status in ("idle", "connecting", "connected", "error"):
                room.status = status
                room.error = str(message.get("error", ""))[:1000] if status == "error" else ""
                if status in ("idle", "error"):
                    room.capturing = False
                await self.broadcast_ui(self.build_state())
                if status == "error":
                    await self.push_event("error", "连接直播间失败", room.error, platform)
        elif kind == "capture" and room.status in ("connecting", "connected"):
            await self._capture_changed(room, message.get("active") is True)
        elif kind == "frame" and room.capturing:
            payload = message.get("payload")
            if isinstance(payload, str) and len(payload) <= 4 * 1024 * 1024:
                await self._handle_barrage_frame(payload, room)

    async def _capture_changed(self, room: Room, active: bool) -> None:
        if self.rooms[room.platform] is not room or active == room.capturing:
            return
        room.capturing = active
        title = "已捕获弹幕 WSS 数据流" if active else "弹幕 WSS 数据流已关闭"
        await self.push_event("system", title, room.url, room.platform)
        await self.broadcast_ui(self.build_state())

    async def _send_chat(self, room: Room, text: str) -> bool:
        if self.rooms[room.platform] is not room or room.status != "connected":
            raise RuntimeError("当前直播间已断开")
        if self.desktop_bridge:
            inputs, buttons = chat_selectors(room.platform)
            await self.desktop_bridge.call(
                "send_chat", platform=room.platform, session_id=room.session, text=text, timeout=35,
                input_selectors=inputs, send_selectors=buttons,
            )
            return True
        return await room.sender.send(text) if room.sender else False

    async def _handle_barrage_frame(self, payload: str, room: Room) -> None:
        try:
            messages = decode_frame(payload, room.platform, only_chat=self.cfg.get("only_chat", True))
        except Exception as exc:
            print(f"[Decode Error] {room.platform}: {exc}")
            return
        for msg in messages:
            if self.rooms[room.platform] is not room or room.status not in ("connecting", "connected"):
                return
            await self.barrage_ws.broadcast(msg)
            await self.push_event(*format_interaction_event(msg), platform=room.platform)
            if msg["type"] == "chat" and self.ai.enabled and len(room.pending) < 16:
                room.spawn(self._handle_ai_reply(msg, room))

    async def _handle_ai_reply(self, msg: dict, room: Room) -> None:
        platform = room.platform
        if self.rooms[platform] is not room or room.status not in ("connecting", "connected"):
            return
        need_text = bool(self.cfg.get("text_reply_enabled", True))
        need_voice = bool(self.cfg.get("voice_enabled", True) and self.cfg.get("voice_qa_enabled", True))
        dual = await self.ai.generate_dual_reply(
            msg["nickname"], msg["content"], need_text=need_text, need_voice=need_voice, platform=platform,
        )
        if not dual or self.rooms[platform] is not room or room.status not in ("connecting", "connected"):
            return
        if need_voice and dual.get("voice_reply"):
            await self.enqueue_voice_qa(msg["nickname"], msg["content"], dual["voice_reply"])
            await self.push_event("voice_qa", f"语音答疑入队 @{msg['nickname']}", dual["voice_reply"], platform)
        if need_text and dual.get("text_reply"):
            if self.ai.dry_run:
                await self.push_event("text_reply", f"[演习不真发] 回复 @{msg['nickname']}", dual["text_reply"], platform)
                return
            try:
                ok = await self._send_chat(room, dual["text_reply"])
            except (ConnectionError, TimeoutError, RuntimeError) as exc:
                await self.push_event("error", f"公屏发送失败 @{msg['nickname']}", str(exc), platform)
                return
            tag = "公屏已回复" if ok else "公屏发送失败(请确认已登录)"
            await self.push_event("text_reply" if ok else "error", f"{tag} @{msg['nickname']}", dual["text_reply"], platform)

    async def _run_room_session(self, room: Room) -> None:
        platform = room.platform
        cdp_url = str(self.cfg.get("cdp_url", "") or "").strip()
        sockets: set[str] = set()
        closed = asyncio.Event()

        def socket_created(event):
            if is_barrage_socket(event.get("url", ""), platform):
                sockets.add(event["requestId"])
                room.spawn(self._capture_changed(room, True))

        def socket_closed(event):
            if event.get("requestId") in sockets:
                sockets.discard(event["requestId"])
                if not sockets:
                    room.spawn(self._capture_changed(room, False))

        def frame_received(event):
            resp = event.get("response", {})
            payload = resp.get("payloadData")
            if (event.get("requestId") in sockets and resp.get("opcode") == 2
                    and isinstance(payload, str) and self.rooms[platform] is room):
                room.spawn(self._handle_barrage_frame(payload, room))

        try:
            from playwright.async_api import async_playwright

            async with async_playwright() as p, AsyncExitStack() as cleanup:
                if cdp_url:
                    endpoint = await asyncio.to_thread(resolve_cdp_ws_endpoint, cdp_url)
                    browser = await p.chromium.connect_over_cdp(endpoint)
                    browser.on("disconnected", lambda *_: closed.set())
                    context = browser.contexts[0] if browser.contexts else await browser.new_context()
                    page = await context.new_page()
                    cleanup.push_async_callback(page.close)
                else:
                    profile = "chrome_profile" if platform == "douyin" else "kuaishou_chrome_profile"
                    context = await p.chromium.launch_persistent_context(
                        user_data_dir=self.data_dir / profile, headless=bool(self.cfg.get("headless", True)),
                        args=["--disable-blink-features=AutomationControlled", "--no-sandbox", "--disable-dev-shm-usage"],
                    )
                    cleanup.push_async_callback(context.close)
                    if platform == "douyin":
                        await inject_cookies_if_exists(context, cookie_path=str(self.data_dir / "cookies.json"))
                    page = context.pages[0] if context.pages else await context.new_page()
                page.on("close", lambda *_: closed.set())
                screenshot = "debug_send.png" if platform == "douyin" else "debug_send_kuaishou.png"
                room.sender = BarrageSender(page, self.data_dir / screenshot, platform)
                cdp = await context.new_cdp_session(page)
                await cdp.send("Network.enable")
                cdp.on("Network.webSocketCreated", socket_created)
                cdp.on("Network.webSocketFrameReceived", frame_received)
                cdp.on("Network.webSocketClosed", socket_closed)
                await page.goto(room.url, wait_until="domcontentloaded", timeout=60000)
                room.status = "connected"
                await self.broadcast_ui(self.build_state())
                await self.push_event("system", "直播间页面已打开，正在监听弹幕", room.url, platform)
                await closed.wait()
                room.status = "idle"
                await self.push_event("system", "直播间标签页或浏览器已关闭", "", platform)
        except Exception as exc:
            room.status = "error"
            room.error = str(exc)
            if cdp_url and any(part in room.error for part in ("9222", "urlopen", "Connect")):
                room.error = f"无法连接本机浏览器 ({cdp_url})，请先在宿主机运行 python3 launch_browser.py 打开浏览器窗口！"
            await self.push_event("error", "连接直播间失败", room.error, platform)
        finally:
            room.sender = None
            room.capturing = False
            if self.rooms[platform] is room:
                await self.broadcast_ui(self.build_state())

    async def extract_and_generate_script(
        self, product_url: str, extra_notes: str, *, extracted_title: str = "", extracted_text: str = ""
    ) -> Dict[str, Any]:
        """提取商品链接文本并调用大模型生成口播短句与知识库摘要。"""
        title, body = extracted_title, extracted_text
        excerpt_limit = 8000
        url = (product_url or "").strip()
        has_page = url.startswith(("http://", "https://"))
        if not body.strip() and has_page:
            if self.desktop_bridge:
                result = await self.desktop_bridge.call("extract_product", timeout=55, url=url)
                title, body = str(result.get("title") or ""), str(result.get("text") or "")
                if result.get("needs_login") is True or not body.strip():
                    reason = result.get("reason") or "no_product_content"
                    if reason == "no_product_content":
                        detail = "未读到商品正文，已打开内置「商品页」。请打开商品详情或展开规格/参数后点击顶部「✅ 读取当前页写稿」。"
                    elif reason == "page_unavailable":
                        detail = "商品页尚未加载完成，已打开内置「商品页」。看到商品详情后请点击顶部「✅ 读取当前页写稿」。"
                    else:
                        detail = "检测到商品页需要登录或安全验证，已打开内置「商品页」。完成后请点击顶部「✅ 读取当前页写稿」。登录会话会保存在应用内。"
                    return {"ok": False, "needs_login": True, "reason": reason, "detail": detail}
            else:
                title, body = await self._extract_product_playwright(url)
                excerpt_limit = 2500
        raw_text = ""
        if title or body or has_page:
            compact = "\n".join(line.strip() for line in body.splitlines() if line.strip())
            raw_text = f"页面标题：{title}\n页面可见文本摘录：{compact[:excerpt_limit]}"
        return await self.ai.generate_product_script(raw_text, extra_notes)

    async def _extract_product_playwright(self, url: str) -> tuple[str, str]:
        from playwright.async_api import async_playwright

        cdp_url = str(self.cfg.get("cdp_url", "") or "").strip()
        async with async_playwright() as p:
            if cdp_url:
                ws_ep = resolve_cdp_ws_endpoint(cdp_url)
                browser = await p.chromium.connect_over_cdp(ws_ep)
                ctx = (
                    browser.contexts[0]
                    if browser.contexts
                    else await browser.new_context()
                )
                temp_page = await ctx.new_page()
                try:
                    await temp_page.goto(
                        url, wait_until="domcontentloaded", timeout=45000
                    )
                    await asyncio.sleep(3.0)
                    title = await temp_page.title()
                    body = await temp_page.evaluate(
                        "() => document.body ? document.body.innerText : ''"
                    )
                finally:
                    await temp_page.close()
            else:
                browser = await p.chromium.launch(
                    headless=True, args=["--no-sandbox"]
                )
                try:
                    temp_page = await browser.new_page()
                    await temp_page.goto(
                        url, wait_until="domcontentloaded", timeout=45000
                    )
                    await asyncio.sleep(3.0)
                    title = await temp_page.title()
                    body = await temp_page.evaluate(
                        "() => document.body ? document.body.innerText : ''"
                    )
                finally:
                    await browser.close()

        return title, body

    async def _voice_loop(self) -> None:
        """前端跨平台统一发声双轨主循环：优先插播答疑，空闲按句循环讲品。"""
        while True:
            try:
                if not self.ui_clients or not bool(self.cfg.get("voice_enabled", True)):
                    self.active_pitch_index = -1
                    await asyncio.sleep(0.4)
                    continue

                kind = None
                speak_text = ""
                meta: Dict[str, Any] = {}

                # 1. 高优先级：弹幕或手动语音插播
                if bool(self.cfg.get("voice_qa_enabled", True)) and not self.qa_queue.empty():
                    qa = await self.qa_queue.get()
                    kind = "qa"
                    speak_text = qa["text"]
                    meta = {
                        "nickname": qa["nickname"],
                        "question": qa["question"],
                    }
                # 2. 低优先级：日常循环讲品短句
                elif bool(self.cfg.get("voice_pitch_enabled", False)):
                    lines = self.load_pitch_lines()
                    if lines:
                        if self.pitch_index >= len(lines):
                            self.pitch_index = 0
                        cur_idx = self.pitch_index
                        self.active_pitch_index = cur_idx
                        kind = "pitch"
                        speak_text = lines[cur_idx]
                        meta = {
                            "index": cur_idx,
                            "line_no": cur_idx + 1,
                            "total_lines": len(lines),
                        }
                        self.pitch_index = (cur_idx + 1) % len(lines)

                if not speak_text:
                    self.active_pitch_index = -1
                    await asyncio.sleep(0.35)
                    continue

                tts_res = await synthesize_speech(
                    speak_text,
                    self.cfg.data,
                    allow_fallback=True,
                    refs_dir=self.voice_refs_dir,
                )
                if tts_res.get("fallback_used"):
                    await self.push_event(
                        "error",
                        "API 语音合成失败，已自动回退免费 Edge 语音",
                        str(tts_res.get("error") or ""),
                    )

                self._audio_ack.clear()
                await self.broadcast_ui(
                    {
                        "type": "speak",
                        "kind": kind,
                        "text": speak_text,
                        "meta": meta,
                        "audio_b64": tts_res["audio_b64"],
                        "audio_mime": tts_res["audio_mime"],
                        "tts_provider": tts_res["provider"],
                        "active_pitch_index": self.active_pitch_index,
                        "pitch_index": self.pitch_index,
                        "qa_queue_size": self.qa_queue.qsize(),
                    }
                )

                timeout = max(8.0, len(speak_text) * 0.45 + 3.0)
                try:
                    await asyncio.wait_for(self._audio_ack.wait(), timeout=timeout)
                except asyncio.TimeoutError:
                    pass

                await asyncio.sleep(0.4)
            except asyncio.CancelledError:
                break
            except Exception as exc:
                print(f"[Voice Loop Error] {exc}")
                await self.push_event("error", "语音合成异常", str(exc))
                await asyncio.sleep(1.5)

    def notify_audio_ended(self) -> None:
        self._audio_ack.set()
