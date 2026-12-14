"""Offline live platform contract, using real protobuf frames and a simulated desktop peer."""
import asyncio
import base64
import gzip
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from websockets.asyncio.client import connect

import kuaishou_pb2 as ks
from app_config import AppConfig
from decoder import decode_frame, decode_raw_bytes
from engine import LiveEngine, detect_platform, normalize_live_url
from live_platforms import is_barrage_socket
from test_verify import build_mock_b64_frame


DOUYIN = "https://live.douyin.com/123"
KUAISHOU = "https://live.kuaishou.com/u/abc-456"


def ks_frame(compressed=True):
    user = ks.SimpleUserInfo(principalId="a123", userName="小李")
    push = ks.SCWebFeedPush(
        displayWatchingCount="1.2万+", displayLikeCount="3,456",
        commentFeeds=[ks.WebCommentFeed(user=user, content="怎么买？")],
        likeFeeds=[ks.WebLikeFeed(user=user)],
        giftFeeds=[ks.WebGiftFeed(user=user, giftId=42, comboCount=3,
                                 aiDataInfo=ks.AiDataInfo(giftName="玫瑰", unitPrice=7))],
        systemNoticeFeeds=[ks.WebSystemNoticeFeed(user=user, content=text)
                           for text in ("关注了主播", "进入了直播间", "请文明发言")],
    )
    payload = push.SerializeToString()
    frame = ks.SocketMessage(
        payloadType=ks.SC_FEED_PUSH,
        compressionType=ks.SocketMessage.GZIP if compressed else ks.SocketMessage.NONE,
        payload=gzip.compress(payload) if compressed else payload,
    )
    return base64.b64encode(frame.SerializeToString()).decode()


class DecodeTests(unittest.TestCase):
    def test_web_feed_push(self):
        for compressed in (True, False):
            events = decode_frame(ks_frame(compressed), "kuaishou")
            self.assertEqual(len(events), 6)
            data = {event["type"]: event for event in events}
            self.assertEqual(set(data), {"chat", "gift", "like", "follow", "member", "stats"})
            for event in events:
                self.assertEqual(event["platform"], "kuaishou")
                if event["type"] != "stats":
                    self.assertEqual((event["user_id"], event["nickname"]), ("a123", "小李"))
            self.assertEqual(data["chat"]["content"], "怎么买？")
            self.assertEqual(data["gift"]["gift_name"], "玫瑰")
            self.assertEqual(data["gift"]["count"], 3)
            self.assertEqual(data["like"]["total"], 3456)
            self.assertEqual(data["stats"]["online_count"], 12000)
            self.assertEqual(data["stats"]["online_text"], "1.2万+")
            self.assertEqual(decode_frame(ks_frame(compressed), "kuaishou", only_chat=True), [data["chat"]])
        self.assertEqual([m["type"] for m in decode_frame(build_mock_b64_frame(), only_chat=True)], ["chat"])

    def test_watching_list_and_unrelated_frames(self):
        watching = ks.SCWebLiveWatchingUsers(displayWatchingCount="17")
        frame = ks.SocketMessage(payloadType=340, payload=watching.SerializeToString())
        self.assertEqual(decode_raw_bytes(frame.SerializeToString(), "kuaishou")[0]["online_count"], 17)
        frame.payloadType = 101  # heartbeat
        self.assertEqual(decode_raw_bytes(frame.SerializeToString(), "kuaishou"), [])
        frame.payloadType = 310
        frame.compressionType = ks.SocketMessage.AES
        self.assertEqual(decode_raw_bytes(frame.SerializeToString(), "kuaishou"), [])

    def test_share_copy_and_domains(self):
        for raw, url, key in [
            ("直播:https://www.douyin.com/?live_web_rid=123", DOUYIN, "douyin"),
            ("来看看 " + DOUYIN + " 抖音", DOUYIN, "douyin"),
            ("看这里：https://live.douyin.com/?x=1&live_web_rid=123。", DOUYIN, "douyin"),
            ("https://v.douyin.com/xxA/ 复制", "https://v.douyin.com/xxA/", "douyin"),
            ("快手直播【" + KUAISHOU + "】", KUAISHOU, "kuaishou"),
            ("去看 v.kuaishou.com/ABC，点击进入", "https://v.kuaishou.com/ABC", "kuaishou"),
            ("live.kuaishou.com/u/abc-456", KUAISHOU, "kuaishou"),
        ]:
            with self.subTest(raw=raw):
                self.assertEqual(normalize_live_url(raw), url)
                self.assertEqual(detect_platform(raw), key)
        for invalid in ("https://live.kuaishou.com.evil.test/u/a", "https://user@live.douyin.com/1",
                        "https://notlive.douyin.com/123", "https://evil.com/live.kuaishou.com/u/a"):
            self.assertIsNone(detect_platform(invalid))

    def test_socket_matching(self):
        dy = "wss://webcast3-ws-web-lf.douyin.com/webcast/im/push/v2/"
        ks_urls = [
            "wss://live-ws-pg-group1.kuaishou.com/websocket",
            "wss://livejs-ws.kuaishou.cn/group2",
        ]
        self.assertTrue(is_barrage_socket(dy, "douyin"))
        self.assertFalse(is_barrage_socket(dy, "kuaishou"))
        for ks_url in ks_urls:
            self.assertTrue(is_barrage_socket(ks_url, "kuaishou"))
            self.assertFalse(is_barrage_socket(ks_url, "douyin"))
        self.assertFalse(is_barrage_socket("wss://live.kuaishou.com.invalid/websocket", "kuaishou"))
        self.assertFalse(is_barrage_socket("wss://evil-kuaishou.cn/websocket", "kuaishou"))


class RoomTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {}, clear=True))
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.config = self.root / "config.json"
        self.config.write_text(json.dumps({"bot_nickname": "老板", "live_url": DOUYIN,
                                           "ai_enabled": False}), encoding="utf-8")
        self.bridge = SimpleNamespace(call=AsyncMock(return_value={}), connected=asyncio.Event())
        self.bridge.connected.set()
        self.engine = LiveEngine(config_path=str(self.config), data_dir=self.root, desktop_bridge=self.bridge,
                                 ws_host="127.0.0.1", ws_port=0, dotenv_path=self.root / ".env")
        self.addAsyncCleanup(self.engine.stop)

    async def open_room(self, url):
        await self.engine.connect_room(url)
        key = detect_platform(url)
        room = self.engine.rooms[key]
        await room.task
        event = {"session_id": room.session, "platform": key}
        await self.engine.handle_desktop_event(dict(event, type="room_status", status="connected"))
        await self.engine.handle_desktop_event(dict(event, type="capture", active=True))
        return room

    def commands(self, name):
        return [c.kwargs for c in self.bridge.call.call_args_list if c.args[0] == name]

    async def test_single_disconnect_cancels_tasks_and_ignores_stale_frames(self):
        self.assertEqual(self.engine.cfg.get("live_mode"), "single")
        dy = await self.open_room(DOUYIN)
        dy.spawn(asyncio.sleep(60))
        pending = next(iter(dy.pending))
        with self.assertRaises(ValueError):
            await self.engine.connect_room("https://example.com/wrong")
        self.assertIs(self.engine.rooms["douyin"], dy)
        ks_room = await self.open_room(KUAISHOU)
        self.assertTrue(pending.cancelled())
        self.assertEqual(self.commands("room_disconnect")[0]["session_id"], dy.session)
        self.assertEqual(self.engine.rooms["douyin"].status, "idle")
        self.assertEqual(self.engine.build_state()["active_url"], KUAISHOU)
        self.assertEqual(self.engine.cfg.get("live_url"), DOUYIN)
        self.assertEqual(self.engine.cfg.get("kuaishou_live_url"), KUAISHOU)
        await self.engine.handle_desktop_event({"session_id": dy.session, "platform": "kuaishou",
                                                "type": "room_status", "status": "error"})
        self.assertEqual(ks_room.status, "connected")

    async def test_dual_mode_keep_selected_and_fallback(self):
        await self.engine.configure({"live_mode": "dual"})
        self.assertEqual(AppConfig(str(self.config)).get("live_mode"), "dual")
        dy = await self.open_room(DOUYIN)
        ks_room = await self.open_room(KUAISHOU)
        self.assertEqual([r.status for r in self.engine.rooms.values()], ["connected", "connected"])
        await self.engine.send_manual_text("大家好")
        await self.engine.send_manual_text("测试", "kuaishou")
        self.assertEqual([cmd["platform"] for cmd in self.commands("send_chat")],
                         ["douyin", "kuaishou", "kuaishou"])
        await self.engine.configure({"live_mode": "single", "selected_platform": "douyin"})
        self.assertIs(self.engine.rooms["douyin"], dy)
        self.assertEqual(self.commands("room_disconnect")[0]["session_id"], ks_room.session)
        await self.engine.configure({"live_mode": "dual"})
        await self.engine.configure({"live_mode": "single", "selected_platform": "kuaishou"})
        self.assertEqual(self.engine.selected_platform, "douyin")
        self.assertTrue(dy.capturing)
        await self.engine.configure({"live_mode": "incorrect"})
        self.assertEqual(self.engine.cfg.get("live_mode"), "single")
        with self.assertRaises(RuntimeError):
            await self.engine.send_manual_text("测试", "kuaishou")

    async def test_real_ws_and_ai_routing(self):
        await self.engine.configure({"live_mode": "dual", "ai_enabled": True, "dry_run": False})
        dy = await self.open_room(DOUYIN)
        other = await self.open_room(KUAISHOU)
        self.engine.ai.generate_dual_reply = AsyncMock(return_value={"text_reply": "你好", "voice_reply": "欢迎"})
        server = self.engine.barrage_ws
        await server.start()
        async with connect(f"ws://127.0.0.1:{server.port}") as client:
            for room, payload in [(dy, build_mock_b64_frame()), (other, ks_frame())]:
                await self.engine.handle_desktop_event(dict(type="frame", platform=room.platform,
                                                            session_id=room.session, payload=payload))
                msg = json.loads(await asyncio.wait_for(client.recv(), timeout=2))
                self.assertEqual((msg["platform"], msg["type"]), (room.platform, "chat"))
                await asyncio.gather(*room.pending)
                command = self.commands("send_chat")[-1]
                self.assertEqual((command["platform"], command["session_id"]), (room.platform, room.session))
                self.assertEqual("comment-input" in command["input_selectors"][0], room is other)
                self.assertEqual(self.engine.recent_events[-1]["platform"], room.platform)
        self.assertEqual(self.engine.qa_queue.qsize(), 2)
        await self.engine.desktop_peer_lost()
        self.assertTrue(all(room.status == "error" and not room.capturing for room in self.engine.rooms.values()))

    async def test_global_cooldown_and_per_room_self_filter(self):
        await self.engine.configure({"ai_enabled": True, "kuaishou_bot_nickname": "小李", "reply_cooldown": 45})
        ai = self.engine.ai
        ai.client = MagicMock()
        create = AsyncMock(return_value=MagicMock())
        create.return_value.choices[0].message.content = '{"text_reply":"好的"}'
        ai.client.chat.completions.create = create
        self.assertFalse(ai.should_consider("小李", "你好", "kuaishou"))
        self.assertTrue(ai.should_consider("小李", "你好", "douyin"))
        self.assertFalse(ai.should_consider("老板", "你好", "douyin"))
        self.assertTrue(ai.should_consider("老板", "你好", "kuaishou"))
        self.assertTrue(await ai.generate_dual_reply("路人", "你好", platform="kuaishou"))
        self.assertIsNone(await ai.generate_dual_reply("路人", "你好", platform="douyin"))
        create.assert_awaited_once()

    async def test_cdp_cancel_during_navigation_closes_only_owned_page(self):
        self.engine.desktop_bridge = None
        manager = MagicMock()
        playwright = manager.__aenter__.return_value
        browser = MagicMock()
        playwright.chromium.connect_over_cdp = AsyncMock(return_value=browser)
        context = MagicMock()
        browser.contexts = [context]
        page = MagicMock()
        context.new_page = AsyncMock(return_value=page)
        page.close = AsyncMock()
        context.new_cdp_session = AsyncMock(return_value=MagicMock(send=AsyncMock()))
        navigating = asyncio.Event()

        async def goto(*args, **kwargs):
            navigating.set()
            await asyncio.Event().wait()

        page.goto = goto
        # Desktop-only test installations intentionally omit Playwright.
        api = SimpleNamespace(async_playwright=lambda: manager)
        with patch.dict(sys.modules, {"playwright.async_api": api}), \
             patch("engine.resolve_cdp_ws_endpoint", return_value="ws://localhost:9222"):
            await self.engine.connect_room(DOUYIN)
            await asyncio.wait_for(navigating.wait(), timeout=2)
            await self.engine.connect_room(KUAISHOU)
            page.close.assert_awaited_once()
            browser.close.assert_not_called()
            await self.engine.disconnect_room()
