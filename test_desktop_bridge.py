"""Test the desktop contract with a simulated Electron peer and local LLM."""
import asyncio
import contextlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx
from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus

from app_config import AppConfig, DESKTOP_CDP_URL, DOCKER_CDP_URL
from app_paths import AppPaths
from desktop_bridge import DesktopBridge
from engine import ensure_proto_compiled
from test_verify import build_mock_b64_frame


ROOT = Path(__file__).resolve().parent
TOKEN = "desktop-integration-test"
HEADER = {"X-Desktop-Bridge-Token": TOKEN}


class DesktopPathTests(unittest.TestCase):
    def test_resource_lookup_and_templates_preserve_existing_data(self):
        with tempfile.TemporaryDirectory() as scope:
            root = Path(scope)
            resources = root / "resources"
            data = root / "用户 settings"
            resources.mkdir()
            (resources / "pitch.txt").write_text("default pitch", encoding="utf-8")
            (resources / "knowledge.txt").write_text("default knowledge", encoding="utf-8")
            with patch.dict(os.environ, {"DOUYIN_DATA_DIR": str(data)}), patch.object(
                sys, "_MEIPASS", str(resources), create=True,
            ):
                paths = AppPaths.resolve()
            self.assertEqual(paths, AppPaths(resources, data.resolve()))
            paths.initialize()
            self.assertEqual((data / "knowledge.txt").read_text(encoding="utf-8"), "default knowledge")
            (data / "pitch.txt").write_text("my pitch", encoding="utf-8")
            paths.initialize()
            self.assertEqual((data / "pitch.txt").read_text(encoding="utf-8"), "my pitch")

    def test_frozen_defaults_by_platform_and_legacy_source_cwd(self):
        with tempfile.TemporaryDirectory() as scope:
            root = Path(scope)
            with patch.dict(os.environ, {"DOUYIN_DATA_DIR": "", "APPDATA": str(root / "Roaming")}), patch(
                "app_paths.Path.home", return_value=root,
            ):
                self.assertEqual(AppPaths.resolve().data, Path.cwd())
                with patch.object(sys, "frozen", True, create=True):
                    for platform, base in [
                        ("darwin", root / "Library" / "Application Support"),
                        ("win32", root / "Roaming"),
                        ("linux", root / ".local" / "share"),
                    ]:
                        with self.subTest(platform=platform), patch.object(sys, "platform", platform):
                            self.assertEqual(AppPaths.resolve().data, (base / "DouyinBarrageMini").resolve())

    def test_cdp_migration_only_applies_to_historical_default_on_desktop(self):
        with tempfile.TemporaryDirectory() as scope:
            root = Path(scope)
            config = root / "config.json"
            dotenv = root / ".env"
            with patch.dict(os.environ, clear=True):
                config.write_text(json.dumps({"cdp_url": DOCKER_CDP_URL, "bot_nickname": "助播"}), encoding="utf-8")
                self.assertEqual(AppConfig(str(config), dotenv_path=dotenv).get("cdp_url"), DOCKER_CDP_URL)
                migrated = AppConfig(str(config), desktop=True, dotenv_path=dotenv)
                self.assertEqual(migrated.get("cdp_url"), DESKTOP_CDP_URL)
                saved = json.loads(config.read_text(encoding="utf-8"))
                self.assertEqual((saved["cdp_url"], saved["bot_nickname"]), (DESKTOP_CDP_URL, "助播"))
                saved["cdp_url"] = "http://127.0.0.1:7331"
                config.write_text(json.dumps(saved), encoding="utf-8")
                self.assertEqual(AppConfig(str(config), desktop=True, dotenv_path=dotenv).get("cdp_url"),
                                 saved["cdp_url"])
                self.assertEqual(AppConfig(str(root / "fresh.json"), desktop=True, dotenv_path=dotenv).get("cdp_url"),
                                 DESKTOP_CDP_URL)

    def test_frozen_and_explicit_environment_skip_protoc(self):
        with patch("engine.subprocess.run") as subprocess_run, patch("engine.Path") as proto_path:
            with patch.object(sys, "frozen", True, create=True):
                ensure_proto_compiled()
            with patch.dict(os.environ, {"SKIP_PROTO_COMPILE": "1"}):
                ensure_proto_compiled()
        subprocess_run.assert_not_called()
        proto_path.assert_not_called()

    def test_bridge_requires_token_and_loopback_ip(self):
        with self.assertRaises(ValueError):
            DesktopBridge("")
        for host, expected in [("127.0.0.1", True), ("::1", True), ("192.0.2.1", False), ("testclient", False)]:
            with self.subTest(host=host):
                websocket = SimpleNamespace(client=SimpleNamespace(host=host))
                self.assertEqual(DesktopBridge._loopback(websocket), expected)


class DesktopSidecarTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        work = self.enterContext(tempfile.TemporaryDirectory(prefix="douyin-user-data-"))
        self.data = Path(work) / "user data"
        self.llm_prompts = []
        mock_llm = await asyncio.start_server(self.mock_llm_handler, "127.0.0.1", 0)
        self.addAsyncCleanup(self.close_server, mock_llm)
        llm_port = mock_llm.sockets[0].getsockname()[1]
        env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONUNBUFFERED="1", PYTHONIOENCODING="utf-8",
                   DOUYIN_DATA_DIR=str(self.data), DESKTOP_BRIDGE_MODE="1", DESKTOP_BRIDGE_TOKEN=TOKEN,
                   DOUYIN_WATCH_STDIN="1", SKIP_PROTO_COMPILE="1",
                   LLM_API_KEY="test-only", LLM_BASE_URL=f"http://127.0.0.1:{llm_port}/v1",
                   AI_ENABLED="1", DRY_RUN="0", VOICE_ENABLED="1", VOICE_PITCH_ENABLED="0",
                   WEB_HOST="127.0.0.1", WS_HOST="127.0.0.1", WEB_PORT="0", WS_PORT="0",
                   NO_PROXY="127.0.0.1,localhost")
        self.child = await asyncio.create_subprocess_exec(
            sys.executable, str(ROOT / "desktop_backend.py"), env=env, cwd=work,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
        )
        self.addAsyncCleanup(self.stop_child)
        self.ports = await asyncio.wait_for(self.read_ready(), 15)
        self.http = await self.enterAsyncContext(httpx.AsyncClient(
            base_url=f"http://127.0.0.1:{self.ports['web_port']}", timeout=6, trust_env=False,
        ))
        self.bridge_url = f"ws://127.0.0.1:{self.ports['web_port']}/ws/desktop-bridge"

    @staticmethod
    async def close_server(server):
        server.close()
        await server.wait_closed()

    async def stop_child(self):
        if self.child.returncode is None:
            self.child.stdin.write(b"shutdown\n")
            with contextlib.suppress(BrokenPipeError, ConnectionResetError):
                await self.child.stdin.drain()
            self.child.stdin.close()
            try:
                await asyncio.wait_for(self.child.wait(), 8)
            except TimeoutError:
                self.child.kill()
                await self.child.wait()
                self.fail("Sidecar did not stop when Electron closed its control pipe")
        self.assertEqual(self.child.returncode, 0)

    async def read_ready(self):
        output = []
        while raw := await self.child.stdout.readline():
            line = raw.decode("utf-8").strip()
            output.append(line)
            if line.startswith("DOUYIN_BACKEND_READY "):
                return json.loads(line.split(" ", 1)[1])
        self.fail(f"Sidecar stopped before readiness: {output}")

    async def mock_llm_handler(self, reader, writer):
        try:
            header = (await reader.readuntil(b"\r\n\r\n")).decode("ascii")
            headers = {name.lower(): value.strip() for name, value in
                       (line.split(":", 1) for line in header.splitlines()[1:] if ":" in line)}
            request = json.loads(await reader.readexactly(int(headers["content-length"])))
            prompt = request["messages"][-1]["content"]
            self.llm_prompts.append(prompt)
            if "商品页面提取信息" in prompt:
                content = {"product_title": "测试商品", "pitch_lines": ["柔软耐用"], "qa_entry": "材质：棉"}
            else:
                content = {"skip": False, "text_reply": "谢谢支持", "voice_reply": "欢迎进直播间"}
            response = json.dumps(
                {"choices": [{"message": {"role": "assistant", "content": json.dumps(content)}}]}
            ).encode()
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n" +
                         f"Content-Length: {len(response)}\r\n\r\n".encode() + response)
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    async def next_command(self, bridge, name):
        command = json.loads(await asyncio.wait_for(bridge.recv(), 5))
        self.assertEqual((command["type"], command["command"]), ("command", name))
        self.assertTrue(command["request_id"])
        return command

    @staticmethod
    async def result(bridge, command, **fields):
        await bridge.send(json.dumps({"type": "result", "request_id": command["request_id"], **fields}))

    async def wait_state(self, **fields):
        async with asyncio.timeout(5):
            while True:
                state = (await self.http.get("/api/state")).json()
                if all(state.get(key) == value for key, value in fields.items()):
                    return state
                await asyncio.sleep(0.02)

    async def test_dynamic_ports_static_resources_and_bridge_authentication(self):
        self.assertTrue(all(port > 0 for port in self.ports.values()))
        self.assertNotEqual(self.ports["web_port"], self.ports["ws_port"])
        health = (await self.http.get("/api/health")).json()
        self.assertEqual(health, {"ok": True, "desktop_bridge": True, **self.ports})
        self.assertIn("/static/app.js", (await self.http.get("/")).text)
        self.assertIn("douyinDesktop", (await self.http.get("/static/app.js")).text)
        for path in ("config.json", "pitch.txt", "knowledge.txt"):
            self.assertTrue((self.data / path).is_file(), path)
        self.assertEqual((await self.http.get("/api/state", headers={"Host": "external.example"})).status_code, 403)
        for headers, origin in [({}, None), ({"X-Desktop-Bridge-Token": "wrong"}, None),
                                (HEADER, "https://external.example")]:
            with self.subTest(headers=headers, origin=origin), self.assertRaises(InvalidStatus) as rejected:
                async with connect(self.bridge_url, additional_headers=headers, origin=origin):
                    self.fail("Unauthenticated bridge connected")
            self.assertEqual(rejected.exception.response.status_code, 403)
        async with connect(self.bridge_url, additional_headers=HEADER):
            with self.assertRaises(InvalidStatus):
                async with connect(self.bridge_url, additional_headers=HEADER):
                    self.fail("Duplicate bridge connection accepted")

    async def test_room_lifecycle_frames_chat_and_product_rpc(self):
        async with connect(self.bridge_url, additional_headers=HEADER) as bridge:
            url = "https://live.douyin.com/?anchor_id=1&live_web_rid=123"
            response = await self.http.post("/api/room/connect", json={"live_url": url})
            self.assertEqual(response.json()["state"]["room_status"], "connecting")
            room = await self.next_command(bridge, "room_connect")
            self.assertEqual(room["url"], "https://live.douyin.com/123")
            session = room["session_id"]
            await bridge.send(json.dumps({"type": "room_status", "status": "error", "session_id": "stale"}))
            await bridge.send(json.dumps({"type": "room_status", "status": "connected", "session_id": session}))
            await self.result(bridge, room, ok=True)
            await self.wait_state(room_status="connected")

            ws_url = f"ws://127.0.0.1:{self.ports['ws_port']}"
            async with connect(ws_url) as broadcast:
                await bridge.send(json.dumps({"type": "capture", "active": True, "session_id": session}))
                await bridge.send(json.dumps({"type": "frame", "payload": build_mock_b64_frame(), "session_id": session}))
                message = json.loads(await asyncio.wait_for(broadcast.recv(), 5))
                self.assertEqual(message["content"], "666 主播太强了")
            reply = await self.next_command(bridge, "send_chat")
            self.assertEqual(reply["session_id"], session)
            self.assertEqual(reply["text"], "谢谢支持")
            self.assertIn("textarea.webcast-chatroom___textarea", reply["input_selectors"])
            await self.result(bridge, reply, ok=True)
            state = await self.wait_state(desktop_capturing=True, qa_queue_size=1)
            self.assertTrue(any(event["kind"] == "chat" for event in state["recent_events"]))

            control = asyncio.create_task(self.http.post("/api/voice/control", json={
                "action": "send_text", "text": "导演发送一条",
            }))
            try:
                manual = await self.next_command(bridge, "send_chat")
                self.assertEqual(manual["text"], "导演发送一条")
                await self.result(bridge, manual, ok=False, error="请输入验证码")
                failed = await control
                self.assertEqual(failed.status_code, 400)
                self.assertEqual(failed.json()["detail"], "请输入验证码")
            finally:
                control.cancel()

            generated = asyncio.create_task(self.http.post("/api/script/generate", json={
                "product_url": "https://example.com/shirt", "extra_notes": "2号链接",
            }))
            try:
                extraction = await self.next_command(bridge, "extract_product")
                self.assertEqual(extraction["url"], "https://example.com/shirt")
                await self.result(bridge, extraction, ok=True, title="示例衬衫", text="纯棉")
                script = (await generated).json()
            finally:
                generated.cancel()
            self.assertEqual(script["product_title"], "测试商品", script)
            self.assertIn("页面标题：示例衬衫", self.llm_prompts[-1])
            self.assertIn("纯棉", self.llm_prompts[-1])

            disconnect = asyncio.create_task(self.http.post("/api/room/disconnect"))
            try:
                close = await self.next_command(bridge, "room_disconnect")
                self.assertEqual(close["session_id"], session)
                await self.result(bridge, close, ok=True)
                self.assertEqual((await disconnect).json()["state"]["room_status"], "idle")
            finally:
                disconnect.cancel()

    async def test_dual_rooms_kuaishou_ai_and_mode_collapse(self):
        from test_kuaishou import DOUYIN, KUAISHOU, ks_frame

        async with connect(self.bridge_url, additional_headers=HEADER) as bridge:
            response = await self.http.post("/api/config", json={"live_mode": "dual"})
            self.assertEqual(response.json()["config"]["live_mode"], "dual")
            sessions = {}
            for key, url in [("douyin", DOUYIN), ("kuaishou", KUAISHOU)]:
                response = await self.http.post("/api/room/connect", json={"live_url": "正在直播 " + url})
                self.assertEqual(response.json()["state"]["rooms"][key]["room_status"], "connecting")
                cmd = await self.next_command(bridge, "room_connect")
                self.assertEqual((cmd["platform"], cmd["url"], cmd["live_mode"]), (key, url, "dual"))
                sessions[key] = cmd["session_id"]
                await self.result(bridge, cmd, ok=True)
                await bridge.send(json.dumps({"type": "room_status", "platform": key,
                                              "session_id": sessions[key], "status": "connected"}))
            state = await self.wait_state(room_status="connected")
            self.assertEqual(state["rooms"]["douyin"]["room_status"], "connected")
            origin = {"platform": "kuaishou", "session_id": sessions["kuaishou"]}
            await bridge.send(json.dumps(dict(origin, type="capture", active=True)))
            await bridge.send(json.dumps(dict(origin, type="frame", payload=ks_frame())))
            reply = await self.next_command(bridge, "send_chat")
            self.assertEqual({k: reply[k] for k in origin}, origin)
            self.assertIn("comment-input", reply["input_selectors"][0])
            await self.result(bridge, reply, ok=True)
            manual = asyncio.create_task(self.http.post("/api/voice/control", json={
                "action": "send_text", "target": "douyin", "text": "手动发言",
            }))
            cmd = await self.next_command(bridge, "send_chat")
            self.assertEqual(cmd["session_id"], sessions["douyin"])
            await self.result(bridge, cmd, ok=True)
            self.assertEqual((await manual).status_code, 200)
            collapse = asyncio.create_task(self.http.post("/api/config", json={
                "live_mode": "single", "selected_platform": "douyin",
            }))
            close = await self.next_command(bridge, "room_disconnect")
            self.assertEqual({k: close[k] for k in origin}, origin)
            await self.result(bridge, close, ok=True)
            self.assertEqual((await collapse).json()["config"]["live_mode"], "single")
            state = await self.wait_state(selected_platform="douyin", room_status="connected")
            self.assertEqual(state["rooms"]["kuaishou"]["room_status"], "idle")

    async def test_disconnect_rejects_inflight_rpc_and_allows_new_peer(self):
        async with connect(self.bridge_url, additional_headers=HEADER) as bridge:
            await self.http.post("/api/room/connect", json={"live_url": "https://live.douyin.com/456"})
            room = await self.next_command(bridge, "room_connect")
            await bridge.send(json.dumps({"type": "room_status", "status": "connected",
                                          "session_id": room["session_id"]}))
            await self.result(bridge, room, ok=True)
            await self.wait_state(room_status="connected")
            send = asyncio.create_task(self.http.post("/api/voice/control", json={
                "action": "send_text", "text": "测试中断",
            }))
            try:
                await self.next_command(bridge, "send_chat")
                await bridge.close()
                self.assertEqual((await send).status_code, 400)
            finally:
                send.cancel()
        await self.wait_state(room_status="error", desktop_capturing=False)
        async with connect(self.bridge_url, additional_headers=HEADER):
            pass

    async def test_product_login_guidance_preserves_existing_scripts_without_llm(self):
        pitch = self.data / "pitch.txt"
        knowledge = self.data / "knowledge.txt"
        pitch.write_text("现有口播稿\n", encoding="utf-8")
        knowledge.write_text("现有知识库\n", encoding="utf-8")
        async with connect(self.bridge_url, additional_headers=HEADER) as bridge:
            generated = asyncio.create_task(self.http.post("/api/script/generate", json={
                "product_url": "https://detail.tmall.com/item.htm?id=123",
                "extra_notes": "1号链接",
            }))
            try:
                extraction = await self.next_command(bridge, "extract_product")
                await self.result(bridge, extraction, ok=True, needs_login=True, reason="login",
                                  current_url="https://login.taobao.com/",
                                  title="淘宝登录", text="扫码登录")
                response = await generated
            finally:
                generated.cancel()
        self.assertEqual(response.status_code, 200)
        result = response.json()
        self.assertIs(result["ok"], False)
        self.assertIs(result["needs_login"], True)
        self.assertIn("读取当前页写稿", result["detail"])
        self.assertEqual(self.llm_prompts, [])
        self.assertEqual(pitch.read_text(encoding="utf-8"), "现有口播稿\n")
        self.assertEqual(knowledge.read_text(encoding="utf-8"), "现有知识库\n")

    async def test_direct_product_excerpt_generates_and_saves_scripts_without_bridge(self):
        pitch = self.data / "pitch.txt"
        knowledge = self.data / "knowledge.txt"
        knowledge.write_text("现有知识库\n", encoding="utf-8")
        response = await self.http.post("/api/script/generate", json={
            "product_url": "https://item.jd.com/123.html",
            "extracted_title": "棉质衬衫",
            "extracted_text": "规格：S/M/L\n材质：纯棉",
            "extra_notes": "3号链接，直播活动价59元",
        })
        self.assertEqual(response.status_code, 200, response.text)
        result = response.json()
        self.assertIs(result["ok"], True)
        self.assertEqual(len(self.llm_prompts), 1)
        for excerpt in ("页面标题：棉质衬衫", "规格：S/M/L", "材质：纯棉", "3号链接，直播活动价59元"):
            self.assertIn(excerpt, self.llm_prompts[0])
        self.assertEqual(result["pitch_raw"], "# 商品口播讲解稿：测试商品\n柔软耐用")
        self.assertEqual(result["knowledge"], "现有知识库\n材质：棉")
        self.assertEqual(pitch.read_text(encoding="utf-8"), result["pitch_raw"] + "\n")
        self.assertEqual(knowledge.read_text(encoding="utf-8"), result["knowledge"] + "\n")


if __name__ == "__main__":
    unittest.main()
