"""全面自测脚本：覆盖 AppConfig、voice_refs、voice_speaker (Edge/MiMo/OpenAI-Compat)、FastAPI TTS 接口与 LiveEngine._voice_loop。"""

import asyncio
import base64
import json
import os
import struct
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from app_config import AppConfig
from engine import LiveEngine
from server import create_app
from voice_refs import (
    MAX_REF_AUDIO_BYTES,
    delete_reference,
    get_reference_bytes,
    get_reference_data_uri,
    list_references,
    save_reference,
)
from voice_speaker import (
    MIMO_VOICE_PRESETS,
    synthesize_speech,
    synthesize_tts_b64,
)


def make_valid_wav(payload_size: int = 32) -> bytes:
    """生成带合法 RIFF/WAVE 头的最小 WAV 字节流。"""
    data_chunk = b"data" + struct.pack("<I", payload_size) + (b"\x00" * payload_size)
    fmt_chunk = b"fmt " + struct.pack("<IHHIIHH", 16, 1, 1, 24000, 48000, 2, 16)
    riff_body = b"WAVE" + fmt_chunk + data_chunk
    return b"RIFF" + struct.pack("<I", len(riff_body)) + riff_body


def make_valid_mp3_id3(payload_size: int = 32) -> bytes:
    """生成带 ID3v2 头的 MP3 字节流。"""
    return b"ID3\x03\x00\x00\x00\x00\x00\x00" + (b"\x00" * payload_size)


def make_valid_mp3_sync(payload_size: int = 32) -> bytes:
    """生成带 MPEG-1 Layer3 帧同步头 (0xFF 0xFB) 的裸 MP3 字节流。"""
    return b"\xff\xfb\x90\x00" + (b"\x11" * payload_size)


class _FakeEdgeCommunicate:
    """Mock edge_tts.Communicate，避免单元测试依赖外网。"""

    last_init: Dict[str, Any] = {}
    audio_bytes: bytes = make_valid_mp3_id3(64)

    def __init__(self, text: str, voice: str = "", rate: str = "") -> None:
        self.__class__.last_init = {"text": text, "voice": voice, "rate": rate}

    async def stream(self):
        yield {"type": "audio", "data": self.__class__.audio_bytes[:32]}
        yield {"type": "WordBoundary", "data": b""}
        yield {"type": "audio", "data": self.__class__.audio_bytes[32:]}


class _RecordingAsyncClient:
    """用于拦截 httpx.AsyncClient.post 调用并返回预设响应或异常。"""

    def __init__(
        self,
        responses: Optional[List[Any]] = None,
        recorded: Optional[List[Dict[str, Any]]] = None,
    ) -> None:
        self._responses = list(responses or [])
        self._recorded = recorded if recorded is not None else []
        self.timeout_seen: Optional[float] = None

    def factory(self, *args: Any, **kwargs: Any):
        self.timeout_seen = kwargs.get("timeout")
        return self

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def post(
        self,
        url: str,
        headers: Optional[Dict[str, str]] = None,
        json: Optional[Dict[str, Any]] = None,
        **kwargs: Any,
    ) -> httpx.Response:
        self._recorded.append(
            {"url": url, "headers": dict(headers or {}), "json": json, "kwargs": kwargs}
        )
        if not self._responses:
            raise AssertionError(f"Unexpected HTTP POST to {url}")
        nxt = self._responses.pop(0)
        if isinstance(nxt, BaseException):
            raise nxt
        return nxt


class _FakeWSClient:
    """捕获 LiveEngine.broadcast_ui 发送的 JSON 消息。"""

    def __init__(self) -> None:
        self.messages: List[Dict[str, Any]] = []
        self.speak_event = asyncio.Event()

    async def send_text(self, text: str) -> None:
        msg = json.loads(text)
        self.messages.append(msg)
        if msg.get("type") == "speak":
            self.speak_event.set()


class TestAppConfigTTS(unittest.TestCase):
    """验证 AppConfig 的 TTS 默认值、环境变量加载、密钥脱敏与更新校验。"""

    _TTS_ENV_KEYS = (
        "TTS_PROVIDER",
        "TTS_API_BASE_URL",
        "TTS_API_KEY",
        "TTS_MODE",
        "TTS_MODEL",
        "TTS_API_VOICE",
        "TTS_VOICE_PROMPT",
        "TTS_STYLE_PROMPT",
        "TTS_REF_AUDIO_ID",
        "TTS_OUTPUT_FORMAT",
        "TTS_SPEED",
        "TTS_FALLBACK_EDGE",
        "TTS_TIMEOUT",
        "LLM_API_KEY",
    )

    def setUp(self) -> None:
        self._saved_env = {k: os.environ.get(k) for k in self._TTS_ENV_KEYS}
        for k in self._TTS_ENV_KEYS:
            os.environ.pop(k, None)

    def tearDown(self) -> None:
        for k, v in self._saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def test_defaults_and_public_masking(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AppConfig(config_path=str(Path(tmpdir) / "config.json"))
            self.assertEqual(cfg.get("tts_provider"), "edge")
            self.assertEqual(cfg.get("tts_api_base_url"), "https://api.xiaomimimo.com/v1")
            self.assertEqual(cfg.get("tts_api_key"), "")
            self.assertEqual(cfg.get("tts_mode"), "preset")
            self.assertEqual(cfg.get("tts_model"), "")
            self.assertEqual(cfg.get("tts_api_voice"), "mimo_default")
            self.assertEqual(cfg.get("tts_voice_prompt"), "")
            self.assertEqual(cfg.get("tts_style_prompt"), "")
            self.assertEqual(cfg.get("tts_ref_audio_id"), "")
            self.assertEqual(cfg.get("tts_output_format"), "wav")
            self.assertEqual(cfg.get("tts_speed"), 1.0)
            self.assertTrue(cfg.get("tts_fallback_edge"))
            self.assertEqual(cfg.get("tts_timeout"), 25.0)
            # 既有配置项保留
            self.assertEqual(cfg.get("tts_voice"), "zh-CN-XiaoxiaoNeural")
            self.assertEqual(cfg.get("tts_rate"), "+8%")

            pub = cfg.to_public_dict()
            self.assertNotIn("tts_api_key", pub)
            self.assertNotIn("llm_api_key", pub)
            self.assertFalse(pub["has_tts_api_key"])
            self.assertEqual(pub["tts_api_key_masked"], "")

    def test_env_loading_clamping_and_validation(self) -> None:
        os.environ["TTS_PROVIDER"] = "mimo"
        os.environ["TTS_API_BASE_URL"] = "https://custom.example/v1"
        os.environ["TTS_API_KEY"] = "sk-mimo-secret-9876"
        os.environ["TTS_MODE"] = "voicedesign"
        os.environ["TTS_MODEL"] = "mimo-v2.5-tts-voicedesign"
        os.environ["TTS_API_VOICE"] = "冰糖"
        os.environ["TTS_VOICE_PROMPT"] = "温柔女声"
        os.environ["TTS_STYLE_PROMPT"] = "热情带笑意"
        os.environ["TTS_REF_AUDIO_ID"] = "ref123"
        os.environ["TTS_OUTPUT_FORMAT"] = "mp3"
        os.environ["TTS_SPEED"] = "9.9"  # 超上限，应钳制到 4.0
        os.environ["TTS_FALLBACK_EDGE"] = "false"
        os.environ["TTS_TIMEOUT"] = "1.0"  # 低于下限，应钳制到 3.0

        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AppConfig(config_path=str(Path(tmpdir) / "config.json"))
            self.assertEqual(cfg.get("tts_provider"), "mimo")
            self.assertEqual(cfg.get("tts_api_base_url"), "https://custom.example/v1")
            self.assertEqual(cfg.get("tts_mode"), "voicedesign")
            self.assertEqual(cfg.get("tts_output_format"), "mp3")
            self.assertEqual(cfg.get("tts_speed"), 4.0)
            self.assertFalse(cfg.get("tts_fallback_edge"))
            self.assertEqual(cfg.get("tts_timeout"), 3.0)

            pub = cfg.to_public_dict()
            self.assertNotIn("tts_api_key", pub)
            self.assertTrue(pub["has_tts_api_key"])
            self.assertEqual(pub["tts_api_key_masked"], "sk-****9876")

        # 非法枚举值应回退默认
        os.environ["TTS_PROVIDER"] = "unknown_provider"
        os.environ["TTS_MODE"] = "invalid_mode"
        os.environ["TTS_OUTPUT_FORMAT"] = "ogg"
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg2 = AppConfig(config_path=str(Path(tmpdir) / "config2.json"))
            self.assertEqual(cfg2.get("tts_provider"), "edge")
            self.assertEqual(cfg2.get("tts_mode"), "preset")
            self.assertEqual(cfg2.get("tts_output_format"), "wav")

    def test_update_key_protection_and_clamping(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = AppConfig(config_path=str(Path(tmpdir) / "config.json"))
            cfg.update({"tts_api_key": "sk-live-abcdef1234"})
            self.assertEqual(cfg.get("tts_api_key"), "sk-live-abcdef1234")
            self.assertEqual(cfg.to_public_dict()["tts_api_key_masked"], "sk-****1234")

            # 空字符串、纯空格或含 **** 的掩码不能覆盖原密钥
            cfg.update({"tts_api_key": ""})
            self.assertEqual(cfg.get("tts_api_key"), "sk-live-abcdef1234")
            cfg.update({"tts_api_key": "   "})
            self.assertEqual(cfg.get("tts_api_key"), "sk-live-abcdef1234")
            cfg.update({"tts_api_key": "sk-****1234"})
            self.assertEqual(cfg.get("tts_api_key"), "sk-live-abcdef1234")

            # 短密钥脱敏为 ****
            cfg.update({"tts_api_key": "shortkey"})
            self.assertEqual(cfg.to_public_dict()["tts_api_key_masked"], "****")

            # 数值钳制与非法枚举拦截
            cfg.update(
                {
                    "tts_speed": 0.05,
                    "tts_timeout": 999,
                    "tts_provider": "bogus",
                    "tts_mode": "bogus",
                    "tts_output_format": "flac",
                    "tts_fallback_edge": "false",
                }
            )
            self.assertEqual(cfg.get("tts_speed"), 0.25)
            self.assertEqual(cfg.get("tts_timeout"), 120.0)
            self.assertEqual(cfg.get("tts_provider"), "edge")
            self.assertEqual(cfg.get("tts_mode"), "preset")
            self.assertEqual(cfg.get("tts_output_format"), "wav")
            self.assertFalse(cfg.get("tts_fallback_edge"))


class TestVoiceRefs(unittest.TestCase):
    """验证 voice_refs 参考音频 CRUD、魔数校验、体积限制与路径穿越防护。"""

    def test_crud_wav_mp3_and_data_uri(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            refs_dir = Path(tmpdir) / "refs"
            wav_raw = make_valid_wav(48)
            mp3_id3 = make_valid_mp3_id3(48)
            mp3_sync = make_valid_mp3_sync(48)

            # 1. 纯 Base64 WAV 上传
            wav_b64 = base64.b64encode(wav_raw).decode("ascii")
            ref_wav = save_reference(
                name="主播WAV干声",
                filename="../unsafe/host.wav",
                mime="audio/wav",
                audio_b64=wav_b64,
                base_dir=refs_dir,
            )
            self.assertEqual(ref_wav["mime"], "audio/wav")
            self.assertEqual(ref_wav["filename"], "host.wav")
            self.assertEqual(ref_wav["size_bytes"], len(wav_raw))

            # 2. Data URI MP3 (ID3) 上传
            mp3_uri = "data:audio/mp3;base64," + base64.b64encode(mp3_id3).decode("ascii")
            ref_mp3 = save_reference(
                name="",
                filename="demo.mp3",
                mime="",
                audio_b64=mp3_uri,
                base_dir=refs_dir,
            )
            self.assertEqual(ref_mp3["mime"], "audio/mpeg")
            self.assertEqual(ref_mp3["name"], "demo")

            # 3. 裸帧同步 MP3 上传
            ref_sync = save_reference(
                name="裸帧MP3",
                filename="sync.mp3",
                mime="audio/mpeg",
                audio_b64=base64.b64encode(mp3_sync).decode("ascii"),
                base_dir=refs_dir,
            )
            self.assertEqual(ref_sync["mime"], "audio/mpeg")

            listed = list_references(refs_dir)
            self.assertEqual(len(listed), 3)

            # 读取原始字节与 Data URI
            got_bytes, got_mime = get_reference_bytes(ref_wav["id"], base_dir=refs_dir)
            self.assertEqual(got_bytes, wav_raw)
            self.assertEqual(got_mime, "audio/wav")

            data_uri = get_reference_data_uri(ref_wav["id"], base_dir=refs_dir)
            self.assertEqual(data_uri, f"data:audio/wav;base64,{wav_b64}")

            # 删除验证
            self.assertTrue(delete_reference(ref_wav["id"], base_dir=refs_dir))
            self.assertFalse(delete_reference(ref_wav["id"], base_dir=refs_dir))
            self.assertEqual(len(list_references(refs_dir)), 2)
            with self.assertRaises(FileNotFoundError):
                get_reference_bytes(ref_wav["id"], base_dir=refs_dir)

    def test_validation_rejections_and_path_traversal(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            refs_dir = Path(tmpdir) / "refs"
            wav_raw = make_valid_wav(16)

            # 伪造魔数（文本伪装 .wav）
            fake_b64 = base64.b64encode(b"NOT_A_WAV_FILE_CONTENT").decode("ascii")
            with self.assertRaises(ValueError):
                save_reference("fake", "fake.wav", "audio/wav", fake_b64, base_dir=refs_dir)

            # 扩展名与实际魔数不匹配
            wav_b64 = base64.b64encode(wav_raw).decode("ascii")
            with self.assertRaises(ValueError):
                save_reference("mismatch", "wrong.mp3", "audio/mpeg", wav_b64, base_dir=refs_dir)

            # 声明 MIME 与实际魔数不匹配
            with self.assertRaises(ValueError):
                save_reference("mismatch2", "ok.wav", "audio/mpeg", wav_b64, base_dir=refs_dir)

            # 损坏 Base64
            with self.assertRaises(ValueError):
                save_reference("bad", "bad.wav", "audio/wav", "!!!not-base64!!!", base_dir=refs_dir)

            # 超过 7 MB 原始大小限制
            oversized_wav = make_valid_wav(MAX_REF_AUDIO_BYTES + 1024)
            oversized_b64 = base64.b64encode(oversized_wav).decode("ascii")
            with self.assertRaises(ValueError):
                save_reference("big", "big.wav", "audio/wav", oversized_b64, base_dir=refs_dir)

            # 路径穿越 ID 拦截
            for bad_id in ("../etc/passwd", "..", "a/b", "ref.wav", "", "x" * 65):
                with self.assertRaises(FileNotFoundError):
                    get_reference_bytes(bad_id, base_dir=refs_dir)
                with self.assertRaises(FileNotFoundError):
                    get_reference_data_uri(bad_id, base_dir=refs_dir)
                self.assertFalse(delete_reference(bad_id, base_dir=refs_dir))


class TestSynthesizeSpeech(unittest.IsolatedAsyncioTestCase):
    """验证 Edge、MiMo 全模式、OpenAI 兼容接口、错误处理与自动回退逻辑。"""

    async def test_edge_and_legacy_helper(self) -> None:
        with patch("voice_speaker.edge_tts.Communicate", _FakeEdgeCommunicate):
            b64 = await synthesize_tts_b64("欢迎光临", voice="zh-CN-YunxiNeural", rate="+15%")
            self.assertEqual(base64.b64decode(b64), _FakeEdgeCommunicate.audio_bytes)
            self.assertEqual(_FakeEdgeCommunicate.last_init["voice"], "zh-CN-YunxiNeural")
            self.assertEqual(_FakeEdgeCommunicate.last_init["rate"], "+15%")

            res = await synthesize_speech(
                "测试免费语音",
                {"tts_provider": "edge", "tts_voice": "zh-CN-XiaoxiaoNeural", "tts_rate": "+8%"},
            )
            self.assertEqual(res["provider"], "edge")
            self.assertEqual(res["audio_mime"], "audio/mpeg")
            self.assertFalse(res["fallback_used"])
            self.assertEqual(base64.b64decode(res["audio_b64"]), _FakeEdgeCommunicate.audio_bytes)

    async def test_mimo_preset_and_data_uri_strip(self) -> None:
        expected_wav = make_valid_wav(24)
        expected_b64 = base64.b64encode(expected_wav).decode("ascii")
        recorded: List[Dict[str, Any]] = []
        mock_resp = httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "audio": {"data": f"data:audio/wav;base64,{expected_b64}"},
                        }
                    }
                ]
            },
        )
        client = _RecordingAsyncClient([mock_resp], recorded)

        cfg = {
            "tts_provider": "mimo",
            "tts_api_base_url": "https://api.xiaomimimo.com/v1/",
            "tts_api_key": "sk-mimo-test-key",
            "tts_mode": "preset",
            "tts_model": "",
            "tts_api_voice": "冰糖",
            "tts_style_prompt": "活泼开朗的直播间主播语气",
            "tts_output_format": "wav",
            "tts_timeout": 18.0,
        }
        with patch("voice_speaker.httpx.AsyncClient", side_effect=client.factory):
            res = await synthesize_speech("欢迎新进直播间的家人们！", cfg, allow_fallback=False)

        self.assertEqual(len(recorded), 1)
        req = recorded[0]
        self.assertEqual(req["url"], "https://api.xiaomimimo.com/v1/chat/completions")
        self.assertEqual(req["headers"]["Authorization"], "Bearer sk-mimo-test-key")
        self.assertEqual(req["headers"]["Content-Type"], "application/json")
        self.assertEqual(client.timeout_seen, 18.0)

        body = req["json"]
        self.assertEqual(body["model"], "mimo-v2.5-tts")
        self.assertFalse(body["stream"])
        self.assertEqual(body["audio"], {"format": "wav", "voice": "冰糖"})
        self.assertEqual(
            body["messages"],
            [
                {"role": "user", "content": "活泼开朗的直播间主播语气"},
                {"role": "assistant", "content": "欢迎新进直播间的家人们！"},
            ],
        )

        self.assertEqual(res["audio_b64"], expected_b64)
        self.assertEqual(base64.b64decode(res["audio_b64"]), expected_wav)
        self.assertEqual(res["audio_mime"], "audio/wav")
        self.assertEqual(res["provider"], "mimo")
        self.assertEqual(res["mode"], "preset")
        self.assertEqual(res["model"], "mimo-v2.5-tts")

    async def test_mimo_legacy_v2_style_tag_and_no_double_prefix(self) -> None:
        raw_mp3 = make_valid_mp3_id3(16)
        b64_mp3 = base64.b64encode(raw_mp3).decode("ascii")
        recorded: List[Dict[str, Any]] = []
        responses = [
            httpx.Response(200, json={"choices": [{"message": {"audio": {"data": b64_mp3}}}]}),
            httpx.Response(200, json={"choices": [{"message": {"audio": {"data": b64_mp3}}}]}),
        ]
        client = _RecordingAsyncClient(responses, recorded)

        cfg = {
            "tts_provider": "mimo",
            "tts_api_base_url": "https://api.xiaomimimo.com/v1",
            "tts_api_key": "sk-mimo-legacy",
            "tts_mode": "preset",
            "tts_model": "mimo-v2-tts",
            "tts_api_voice": "mimo_default",
            "tts_style_prompt": "粤语 开心",
            "tts_output_format": "mp3",
        }
        with patch("voice_speaker.httpx.AsyncClient", side_effect=client.factory):
            res1 = await synthesize_speech("多谢大家支持！", cfg, allow_fallback=False)
            res2 = await synthesize_speech(
                "<style>唱歌</style>啦啦啦", cfg, allow_fallback=False
            )

        self.assertEqual(res1["audio_mime"], "audio/mpeg")
        self.assertEqual(res2["model"], "mimo-v2-tts")
        # 第一次应自动加 <style> 前缀且不发 user message
        self.assertEqual(
            recorded[0]["json"]["messages"],
            [{"role": "assistant", "content": "<style>粤语 开心</style>多谢大家支持！"}],
        )
        # 第二次文本已有 <style>，不重复叠加
        self.assertEqual(
            recorded[1]["json"]["messages"],
            [{"role": "assistant", "content": "<style>唱歌</style>啦啦啦"}],
        )

    async def test_mimo_voicedesign_and_empty_prompt_fail_fast(self) -> None:
        wav_b64 = base64.b64encode(make_valid_wav(16)).decode("ascii")
        recorded: List[Dict[str, Any]] = []
        client = _RecordingAsyncClient(
            [httpx.Response(200, json={"choices": [{"message": {"audio": {"data": wav_b64}}}]})],
            recorded,
        )

        # 空 prompt 必须快速失败，不发起 HTTP 请求
        empty_cfg = {
            "tts_provider": "mimo",
            "tts_api_key": "sk-mimo",
            "tts_mode": "voicedesign",
            "tts_voice_prompt": "   ",
        }
        with patch("voice_speaker.httpx.AsyncClient", side_effect=client.factory):
            with self.assertRaises(ValueError):
                await synthesize_speech("测试文本", empty_cfg, allow_fallback=False)
        self.assertEqual(len(recorded), 0)

        # 正常 voicedesign：audio 中绝不能包含 voice 字段
        ok_cfg = {
            "tts_provider": "mimo",
            "tts_api_key": "sk-mimo",
            "tts_mode": "voicedesign",
            "tts_voice_prompt": "温柔有磁性的年轻女声",
            "tts_style_prompt": "带一点笑意",
            "tts_api_voice": "冰糖",  # 应被忽略
            "tts_output_format": "wav",
        }
        with patch("voice_speaker.httpx.AsyncClient", side_effect=client.factory):
            res = await synthesize_speech("谢谢榜一大哥！", ok_cfg, allow_fallback=False)

        self.assertEqual(len(recorded), 1)
        body = recorded[0]["json"]
        self.assertEqual(body["model"], "mimo-v2.5-tts-voicedesign")
        self.assertEqual(body["audio"], {"format": "wav"})
        self.assertNotIn("voice", body["audio"])
        self.assertEqual(body["messages"][0]["role"], "user")
        self.assertIn("温柔有磁性的年轻女声", body["messages"][0]["content"])
        self.assertIn("带一点笑意", body["messages"][0]["content"])
        self.assertEqual(body["messages"][1], {"role": "assistant", "content": "谢谢榜一大哥！"})
        self.assertEqual(res["mode"], "voicedesign")

    async def test_mimo_voiceclone_and_missing_ref_fail_fast(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            refs_dir = Path(tmpdir) / "refs"
            ref_wav = make_valid_wav(40)
            saved = save_reference(
                "克隆参考",
                "host.wav",
                "audio/wav",
                base64.b64encode(ref_wav).decode("ascii"),
                base_dir=refs_dir,
            )

            out_b64 = base64.b64encode(make_valid_wav(20)).decode("ascii")
            recorded: List[Dict[str, Any]] = []
            client = _RecordingAsyncClient(
                [httpx.Response(200, json={"choices": [{"message": {"audio": {"data": out_b64}}}]})],
                recorded,
            )

            # 缺失参考音频 ID 应快速失败
            missing_cfg = {
                "tts_provider": "mimo",
                "tts_api_key": "sk-mimo",
                "tts_mode": "voiceclone",
                "tts_ref_audio_id": "nonexistent_id",
            }
            with patch("voice_speaker.httpx.AsyncClient", side_effect=client.factory):
                with self.assertRaises(ValueError):
                    await synthesize_speech(
                        "测试克隆", missing_cfg, allow_fallback=False, refs_dir=refs_dir
                    )
            self.assertEqual(len(recorded), 0)

            # 正常克隆：audio.voice 必须是 data:audio/wav;base64,...
            ok_cfg = {
                "tts_provider": "mimo",
                "tts_api_key": "sk-mimo",
                "tts_mode": "voiceclone",
                "tts_ref_audio_id": saved["id"],
                "tts_style_prompt": "语气热情自然",
                "tts_output_format": "wav",
            }
            with patch("voice_speaker.httpx.AsyncClient", side_effect=client.factory):
                res = await synthesize_speech(
                    "今天直播间专属福利价！", ok_cfg, allow_fallback=False, refs_dir=refs_dir
                )

            self.assertEqual(len(recorded), 1)
            body = recorded[0]["json"]
            self.assertEqual(body["model"], "mimo-v2.5-tts-voiceclone")
            voice_uri = body["audio"]["voice"]
            self.assertTrue(voice_uri.startswith("data:audio/wav;base64,"))
            decoded_ref = base64.b64decode(voice_uri.split(",", 1)[1])
            self.assertEqual(decoded_ref, ref_wav)
            self.assertEqual(
                body["messages"],
                [
                    {"role": "user", "content": "语气热情自然"},
                    {"role": "assistant", "content": "今天直播间专属福利价！"},
                ],
            )
            self.assertEqual(res["mode"], "voiceclone")

    async def test_openai_compat_payload_and_binary_response(self) -> None:
        raw_mp3 = make_valid_mp3_sync(64)
        recorded: List[Dict[str, Any]] = []
        client = _RecordingAsyncClient(
            [httpx.Response(200, content=raw_mp3, headers={"content-type": "audio/mp3"})],
            recorded,
        )

        cfg = {
            "tts_provider": "openai_compat",
            "tts_api_base_url": "https://api.openai.com/v1/",
            "tts_api_key": "sk-openai-test",
            "tts_model": "",
            "tts_api_voice": "coral",
            "tts_output_format": "mp3",
            "tts_speed": 5.5,  # 应被钳制为 4.0
            "tts_style_prompt": "speak cheerfully",
        }
        with patch("voice_speaker.httpx.AsyncClient", side_effect=client.factory):
            res = await synthesize_speech("Hello live studio!", cfg, allow_fallback=False)

        self.assertEqual(len(recorded), 1)
        req = recorded[0]
        self.assertEqual(req["url"], "https://api.openai.com/v1/audio/speech")
        self.assertEqual(req["headers"]["Authorization"], "Bearer sk-openai-test")
        self.assertEqual(
            req["json"],
            {
                "model": "gpt-4o-mini-tts",
                "input": "Hello live studio!",
                "voice": "coral",
                "response_format": "mp3",
                "speed": 4.0,
                "instructions": "speak cheerfully",
            },
        )
        self.assertEqual(res["audio_mime"], "audio/mpeg")
        self.assertEqual(base64.b64decode(res["audio_b64"]), raw_mp3)
        self.assertEqual(res["provider"], "openai_compat")
        self.assertEqual(res["model"], "gpt-4o-mini-tts")

    async def test_http_error_timeout_and_edge_fallback(self) -> None:
        cfg_fb = {
            "tts_provider": "mimo",
            "tts_api_key": "sk-mimo",
            "tts_mode": "preset",
            "tts_fallback_edge": True,
        }
        # 1. HTTP 500 + allow_fallback=True -> 自动回退 Edge
        client_500 = _RecordingAsyncClient([httpx.Response(500, text="upstream boom")])
        with patch("voice_speaker.httpx.AsyncClient", side_effect=client_500.factory), patch(
            "voice_speaker.edge_tts.Communicate", _FakeEdgeCommunicate
        ):
            res = await synthesize_speech("回退测试", cfg_fb, allow_fallback=True)
        self.assertTrue(res["fallback_used"])
        self.assertEqual(res["provider"], "edge")
        self.assertEqual(res["audio_mime"], "audio/mpeg")
        self.assertIn("500", res["error"])

        # 2. Timeout + allow_fallback=True -> 自动回退 Edge
        client_timeout = _RecordingAsyncClient([httpx.ReadTimeout("timed out")])
        with patch("voice_speaker.httpx.AsyncClient", side_effect=client_timeout.factory), patch(
            "voice_speaker.edge_tts.Communicate", _FakeEdgeCommunicate
        ):
            res_to = await synthesize_speech("超时回退测试", cfg_fb, allow_fallback=True)
        self.assertTrue(res_to["fallback_used"])
        self.assertIn("超时", res_to["error"])

        # 3. allow_fallback=False -> 严格抛异常，不回退 Edge
        client_401 = _RecordingAsyncClient([httpx.Response(401, text="bad api key")])
        with patch("voice_speaker.httpx.AsyncClient", side_effect=client_401.factory):
            with self.assertRaises(RuntimeError) as ctx:
                await synthesize_speech("试听严格报错", cfg_fb, allow_fallback=False)
        self.assertIn("401", str(ctx.exception))

        # 4. tts_fallback_edge=False -> 即使 allow_fallback=True 也严格抛异常
        cfg_no_fb = dict(cfg_fb, tts_fallback_edge=False)
        client_502 = _RecordingAsyncClient([httpx.Response(502, text="bad gateway")])
        with patch("voice_speaker.httpx.AsyncClient", side_effect=client_502.factory):
            with self.assertRaises(RuntimeError) as ctx2:
                await synthesize_speech("关闭回退报错", cfg_no_fb, allow_fallback=True)
        self.assertIn("502", str(ctx2.exception))


class TestFastAPITTSEndpoints(unittest.TestCase):
    """验证 FastAPI REST 端点、参考音频联动清理与试听隔离。"""

    def test_full_api_flow(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            pitch_file = tmp / "pitch.txt"
            pitch_file.write_text("欢迎来到直播间\n", encoding="utf-8")
            kb_file = tmp / "knowledge.txt"
            kb_file.write_text("测试商品知识库\n", encoding="utf-8")

            eng = LiveEngine(
                config_path=str(tmp / "config.json"),
                pitch_path=str(pitch_file),
                knowledge_path=str(kb_file),
                ws_port=18911,
                voice_refs_dir=str(tmp / "voice_refs"),
            )
            app = create_app(eng)

            with TestClient(app) as client:
                # 1. GET /
                r_idx = client.get("/")
                self.assertEqual(r_idx.status_code, 200)
                self.assertIn("ttsEngineBadge", r_idx.text)
                self.assertIn("ttsPreviewPlayer", r_idx.text)

                # 2. GET /api/state
                r_state = client.get("/api/state")
                self.assertEqual(r_state.status_code, 200)
                st = r_state.json()
                self.assertEqual(st["mimo_voices"], MIMO_VOICE_PRESETS)
                self.assertEqual(st["tts_references"], [])
                self.assertNotIn("tts_api_key", st["config"])
                self.assertFalse(st["config"]["has_tts_api_key"])

                # 3. POST /api/config 保存密钥并验证脱敏 & 掩码/空值保护
                r_cfg = client.post(
                    "/api/config",
                    json={
                        "tts_api_key": "sk-saved-secret-7788",
                        "tts_speed": 1.25,
                    },
                )
                self.assertEqual(r_cfg.status_code, 200)
                pub_cfg = r_cfg.json()["config"]
                self.assertNotIn("tts_api_key", pub_cfg)
                self.assertTrue(pub_cfg["has_tts_api_key"])
                self.assertEqual(pub_cfg["tts_api_key_masked"], "sk-****7788")
                self.assertEqual(pub_cfg["tts_speed"], 1.25)

                # 发送掩码/空密钥不应覆盖已保存密钥
                r_cfg2 = client.post(
                    "/api/config",
                    json={"tts_api_key": "sk-****7788", "tts_style_prompt": "自然亲切"},
                )
                self.assertEqual(r_cfg2.status_code, 200)
                self.assertEqual(eng.cfg.get("tts_api_key"), "sk-saved-secret-7788")
                self.assertEqual(eng.cfg.get("tts_style_prompt"), "自然亲切")

                # 4. POST /api/tts/references (合法 WAV + 非法拦截)
                wav_raw = make_valid_wav(64)
                r_up = client.post(
                    "/api/tts/references",
                    json={
                        "name": "主播测试干声",
                        "filename": "sample.wav",
                        "mime": "audio/wav",
                        "audio_b64": base64.b64encode(wav_raw).decode("ascii"),
                    },
                )
                self.assertEqual(r_up.status_code, 200)
                up_data = r_up.json()
                self.assertTrue(up_data["ok"])
                ref_id = up_data["reference"]["id"]
                self.assertEqual(len(up_data["references"]), 1)

                # 非法内容应返回 HTTP 400
                r_bad = client.post(
                    "/api/tts/references",
                    json={
                        "name": "坏文件",
                        "filename": "bad.wav",
                        "mime": "audio/wav",
                        "audio_b64": base64.b64encode(b"not-audio").decode("ascii"),
                    },
                )
                self.assertEqual(r_bad.status_code, 400)

                # 5. GET /api/tts/references & /audio
                r_list = client.get("/api/tts/references")
                self.assertEqual(r_list.status_code, 200)
                self.assertEqual(len(r_list.json()["references"]), 1)

                r_audio = client.get(f"/api/tts/references/{ref_id}/audio")
                self.assertEqual(r_audio.status_code, 200)
                self.assertEqual(r_audio.headers["content-type"], "audio/wav")
                self.assertEqual(r_audio.content, wav_raw)

                self.assertEqual(client.get("/api/tts/references/missing_id/audio").status_code, 404)

                # 6. 选中该参考音频，再测试 DELETE 自动清空 tts_ref_audio_id
                client.post("/api/config", json={"tts_ref_audio_id": ref_id})
                self.assertEqual(eng.cfg.get("tts_ref_audio_id"), ref_id)

                r_del = client.delete(f"/api/tts/references/{ref_id}")
                self.assertEqual(r_del.status_code, 200)
                self.assertEqual(r_del.json()["references"], [])
                self.assertEqual(eng.cfg.get("tts_ref_audio_id"), "")
                self.assertEqual(client.get("/api/state").json()["config"]["tts_ref_audio_id"], "")
                self.assertEqual(client.delete(f"/api/tts/references/{ref_id}").status_code, 404)

                # 7. POST /api/tts/preview 成功（使用已保存密钥 + 不污染已保存配置）
                out_wav_b64 = base64.b64encode(make_valid_wav(32)).decode("ascii")
                recorded: List[Dict[str, Any]] = []
                mock_client = _RecordingAsyncClient(
                    [
                        httpx.Response(
                            200,
                            json={"choices": [{"message": {"audio": {"data": out_wav_b64}}}]},
                        ),
                        httpx.Response(
                            200,
                            json={"choices": [{"message": {"audio": {"data": out_wav_b64}}}]},
                        ),
                    ],
                    recorded,
                )
                with patch("voice_speaker.httpx.AsyncClient", side_effect=mock_client.factory):
                    # override 中未传 tts_api_key -> 自动沿用已保存密钥
                    r_prev = client.post(
                        "/api/tts/preview",
                        json={
                            "text": "试听小米音色",
                            "config_override": {
                                "tts_provider": "mimo",
                                "tts_mode": "preset",
                                "tts_api_voice": "茉莉",
                                "tts_output_format": "wav",
                            },
                        },
                    )
                    # override 中传入临时新密钥 -> 本次请求使用临时密钥，但不覆盖保存的密钥
                    r_prev_tmp = client.post(
                        "/api/tts/preview",
                        json={
                            "text": "临时密钥试听",
                            "config_override": {
                                "tts_provider": "mimo",
                                "tts_mode": "preset",
                                "tts_api_key": "sk-temp-override-9999",
                            },
                        },
                    )

                self.assertEqual(r_prev.status_code, 200)
                p1 = r_prev.json()
                self.assertTrue(p1["ok"])
                self.assertEqual(p1["audio_b64"], out_wav_b64)
                self.assertEqual(p1["audio_mime"], "audio/wav")
                self.assertEqual(p1["provider"], "mimo")
                self.assertEqual(p1["mode"], "preset")
                self.assertEqual(p1["model"], "mimo-v2.5-tts")
                self.assertIsInstance(p1["elapsed_ms"], int)

                self.assertEqual(recorded[0]["headers"]["Authorization"], "Bearer sk-saved-secret-7788")
                self.assertEqual(recorded[1]["headers"]["Authorization"], "Bearer sk-temp-override-9999")
                self.assertTrue(r_prev_tmp.json()["ok"])

                # 确认已保存配置和密钥均未被 config_override 污染
                self.assertEqual(eng.cfg.get("tts_provider"), "edge")
                self.assertEqual(eng.cfg.get("tts_api_voice"), "mimo_default")
                self.assertEqual(eng.cfg.get("tts_api_key"), "sk-saved-secret-7788")

                # 8. POST /api/tts/preview 失败场景 -> 返回 HTTP 200 + ok:false（不回退 Edge）
                r_fail = client.post(
                    "/api/tts/preview",
                    json={
                        "text": "缺少音色描述",
                        "config_override": {
                            "tts_provider": "mimo",
                            "tts_mode": "voicedesign",
                            "tts_voice_prompt": "",
                        },
                    },
                )
                self.assertEqual(r_fail.status_code, 200)
                f_data = r_fail.json()
                self.assertFalse(f_data["ok"])
                self.assertEqual(f_data["provider"], "mimo")
                self.assertEqual(f_data["mode"], "voicedesign")
                self.assertTrue(f_data["error"])

                # 空文本试听 -> HTTP 200 + ok:false
                r_empty = client.post("/api/tts/preview", json={"text": "   "})
                self.assertEqual(r_empty.status_code, 200)
                self.assertFalse(r_empty.json()["ok"])


class TestVoiceLoopWSPayload(unittest.IsolatedAsyncioTestCase):
    """验证 LiveEngine._voice_loop 广播的 WS speak 字段与异常回退事件。"""

    async def test_voice_loop_mimo_and_fallback_events(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            eng = LiveEngine(
                config_path=str(tmp / "config.json"),
                pitch_path=str(tmp / "pitch.txt"),
                knowledge_path=str(tmp / "knowledge.txt"),
                ws_port=18912,
                voice_refs_dir=str(tmp / "voice_refs"),
            )
            eng.update_config(
                {
                    "voice_enabled": True,
                    "voice_qa_enabled": True,
                    "voice_pitch_enabled": False,
                    "tts_provider": "mimo",
                    "tts_api_key": "sk-loop-test",
                    "tts_mode": "preset",
                    "tts_output_format": "wav",
                    "tts_fallback_edge": True,
                }
            )
            ws_client = _FakeWSClient()
            eng.ui_clients.add(ws_client)

            wav_b64 = base64.b64encode(make_valid_wav(32)).decode("ascii")
            mock_client = _RecordingAsyncClient(
                [
                    httpx.Response(
                        200,
                        json={"choices": [{"message": {"audio": {"data": wav_b64}}}]},
                    ),
                    httpx.Response(503, text="service unavailable"),
                ]
            )

            with patch("voice_speaker.httpx.AsyncClient", side_effect=mock_client.factory), patch(
                "voice_speaker.edge_tts.Communicate", _FakeEdgeCommunicate
            ):
                task = asyncio.create_task(eng._voice_loop())
                try:
                    # 第 1 条：MiMo 正常合成 WAV
                    await eng.enqueue_voice_qa("观众甲", "怎么买？", "点击下方一号链接即可下单！")
                    await asyncio.wait_for(ws_client.speak_event.wait(), timeout=3.0)

                    speak_msgs = [m for m in ws_client.messages if m.get("type") == "speak"]
                    self.assertEqual(len(speak_msgs), 1)
                    self.assertEqual(speak_msgs[0]["audio_mime"], "audio/wav")
                    self.assertEqual(speak_msgs[0]["tts_provider"], "mimo")
                    self.assertEqual(speak_msgs[0]["audio_b64"], wav_b64)
                    self.assertEqual(speak_msgs[0]["kind"], "qa")

                    ws_client.speak_event.clear()
                    eng.notify_audio_ended()

                    # 第 2 条：MiMo 返回 503 -> 自动回退 Edge + 推送 error 事件
                    await eng.enqueue_voice_qa("观众乙", "发货吗？", "今天下单明天安排发出！")
                    await asyncio.wait_for(ws_client.speak_event.wait(), timeout=3.0)

                    speak_msgs = [m for m in ws_client.messages if m.get("type") == "speak"]
                    self.assertEqual(len(speak_msgs), 2)
                    self.assertEqual(speak_msgs[1]["audio_mime"], "audio/mpeg")
                    self.assertEqual(speak_msgs[1]["tts_provider"], "edge")

                    err_events = [
                        m
                        for m in ws_client.messages
                        if m.get("type") == "event" and m.get("kind") == "error"
                    ]
                    self.assertTrue(
                        any("回退免费 Edge" in str(e.get("title", "")) for e in err_events),
                        f"Expected fallback error event, got: {err_events}",
                    )
                finally:
                    task.cancel()
                    try:
                        await task
                    except asyncio.CancelledError:
                        pass


if __name__ == "__main__":
    unittest.main(verbosity=2)
