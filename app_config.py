import json
import os
import tempfile
from pathlib import Path
from typing import Any, Dict

from dotenv import load_dotenv


def _env_bool(key: str, default: bool) -> bool:
    val = os.getenv(key)
    if val is None:
        return default
    return val.strip().lower() in ("1", "true", "yes")


def _env_float(key: str, default: float, min_val: float, max_val: float) -> float:
    val = os.getenv(key)
    if val is None or not val.strip():
        return default
    try:
        num = float(val.strip())
    except ValueError:
        return default
    return max(min_val, min(max_val, num))


def _env_choice(key: str, default: str, allowed: tuple[str, ...]) -> str:
    val = (os.getenv(key) or "").strip().lower()
    return val if val in allowed else default


def _parse_bool(val: Any, default: bool = False) -> bool:
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return bool(val)
    if isinstance(val, str):
        return val.strip().lower() in ("1", "true", "yes", "on")
    return default


DOCKER_CDP_URL = "http://host.docker.internal:9222"
DESKTOP_CDP_URL = "http://127.0.0.1:9222"

TTS_PROVIDERS = ("edge", "mimo", "openai_compat")
TTS_MODES = ("preset", "voicedesign", "voiceclone")
TTS_OUTPUT_FORMATS = ("wav", "mp3")


def mask_secret(secret: str) -> str:
    s = (secret or "").strip()
    if not s:
        return ""
    if len(s) <= 8:
        return "****"
    return f"{s[:3]}****{s[-4:]}"


class AppConfig:
    """统一配置中心：读写 config.json，首次自动继承 .env，支持前端界面热修改保存。"""

    def __init__(
        self, config_path: str = "config.json", *, desktop: bool = False,
        dotenv_path: Path | None = None,
    ) -> None:
        load_dotenv(dotenv_path=dotenv_path, override=False)
        self.path = Path(config_path)
        self.data: Dict[str, Any] = self._build_defaults_from_env(desktop)
        if self.path.exists():
            try:
                saved = json.loads(self.path.read_text(encoding="utf-8"))
                if isinstance(saved, dict):
                    self.data.update(saved)
                    if self.data["live_mode"] not in ("single", "dual"):
                        self.data["live_mode"] = "single"
                    if desktop and saved.get("cdp_url") == DOCKER_CDP_URL:
                        self.data["cdp_url"] = DESKTOP_CDP_URL
                        self.save()
            except Exception as exc:
                print(f"[Config] 读取 {self.path} 失败，使用默认配置: {exc}")
        else:
            # 首次运行自动将 .env 初始化持久化到 config.json
            self.save()

    @staticmethod
    def _build_defaults_from_env(desktop: bool = False) -> Dict[str, Any]:
        return {
            "live_mode": _env_choice("LIVE_MODE", "single", ("single", "dual")),
            "kuaishou_live_url": os.getenv("KUAISHOU_LIVE_URL", "").strip(),
            "kuaishou_bot_nickname": os.getenv("KUAISHOU_BOT_NICKNAME", "").strip(),
            "live_url": os.getenv("LIVE_URL", "https://live.douyin.com/").strip(),
            "only_chat": _env_bool("ONLY_CHAT", True),
            "cdp_url": os.getenv("CDP_URL", DESKTOP_CDP_URL if desktop else DOCKER_CDP_URL).strip(),
            "headless": _env_bool("HEADLESS", True),
            "ai_enabled": _env_bool("AI_ENABLED", True),
            "text_reply_enabled": _env_bool("TEXT_REPLY_ENABLED", True),
            "dry_run": _env_bool("DRY_RUN", True),
            "voice_enabled": _env_bool("VOICE_ENABLED", True),
            "voice_pitch_enabled": _env_bool("VOICE_PITCH_ENABLED", False),
            "voice_qa_enabled": _env_bool("VOICE_QA_ENABLED", True),
            "tts_voice": os.getenv("TTS_VOICE", "zh-CN-XiaoxiaoNeural").strip(),
            "tts_rate": os.getenv("TTS_RATE", "+8%").strip(),
            "tts_provider": _env_choice("TTS_PROVIDER", "edge", TTS_PROVIDERS),
            "tts_api_base_url": os.getenv(
                "TTS_API_BASE_URL", "https://api.xiaomimimo.com/v1"
            ).strip(),
            "tts_api_key": os.getenv("TTS_API_KEY", "").strip(),
            "tts_mode": _env_choice("TTS_MODE", "preset", TTS_MODES),
            "tts_model": os.getenv("TTS_MODEL", "").strip(),
            "tts_api_voice": os.getenv("TTS_API_VOICE", "mimo_default").strip(),
            "tts_voice_prompt": os.getenv("TTS_VOICE_PROMPT", "").strip(),
            "tts_style_prompt": os.getenv("TTS_STYLE_PROMPT", "").strip(),
            "tts_ref_audio_id": os.getenv("TTS_REF_AUDIO_ID", "").strip(),
            "tts_output_format": _env_choice(
                "TTS_OUTPUT_FORMAT", "wav", TTS_OUTPUT_FORMATS
            ),
            "tts_speed": _env_float("TTS_SPEED", 1.0, 0.25, 4.0),
            "tts_fallback_edge": _env_bool("TTS_FALLBACK_EDGE", True),
            "tts_timeout": _env_float("TTS_TIMEOUT", 25.0, 3.0, 120.0),
            "llm_base_url": os.getenv("LLM_BASE_URL", "https://api.deepseek.com").strip(),
            "llm_api_key": os.getenv("LLM_API_KEY", "").strip(),
            "llm_model": os.getenv("LLM_MODEL", "deepseek-chat").strip(),
            "bot_nickname": os.getenv("BOT_NICKNAME", "").strip(),
            "reply_cooldown": float(os.getenv("REPLY_COOLDOWN", "12")),
            "banned_words": os.getenv(
                "BANNED_WORDS", "最便宜,全网第一,绝对,微信,加V,私信我"
            ).strip(),
        }

    def get(self, key: str, default: Any = None) -> Any:
        return self.data.get(key, default)

    def update(self, patch: Dict[str, Any]) -> None:
        for k, v in patch.items():
            if k in ("llm_api_key", "tts_api_key"):
                # 前端若留空或传回含 **** 的掩码，则保持原密钥不变
                s = str(v or "").strip()
                if not s or "****" in s:
                    continue
                self.data[k] = s
            elif k == "live_mode":
                if v in ("single", "dual"):
                    self.data[k] = v
            elif k == "reply_cooldown":
                try:
                    self.data[k] = max(1.0, float(v))
                except (TypeError, ValueError):
                    pass
            elif k == "tts_speed":
                try:
                    self.data[k] = max(0.25, min(4.0, float(v)))
                except (TypeError, ValueError):
                    pass
            elif k == "tts_timeout":
                try:
                    self.data[k] = max(3.0, min(120.0, float(v)))
                except (TypeError, ValueError):
                    pass
            elif k == "tts_provider":
                val = str(v or "").strip().lower()
                if val in TTS_PROVIDERS:
                    self.data[k] = val
            elif k == "tts_mode":
                val = str(v or "").strip().lower()
                if val in TTS_MODES:
                    self.data[k] = val
            elif k == "tts_output_format":
                val = str(v or "").strip().lower()
                if val in TTS_OUTPUT_FORMATS:
                    self.data[k] = val
            elif k == "tts_fallback_edge":
                self.data[k] = _parse_bool(v, True)
            elif k in self.data:
                self.data[k] = v
        self.save()

    def save(self) -> None:
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(
                dir=self.path.parent, encoding="utf-8", mode="w", delete=False,
            ) as handle:
                temporary = Path(handle.name)
                json.dump(self.data, handle, ensure_ascii=False, indent=2)
                handle.write("\n")
            os.replace(temporary, self.path)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)

    def to_public_dict(self) -> Dict[str, Any]:
        """返回给前端的安全字典（隐藏明文 API Key）。"""
        pub = dict(self.data)
        raw_key = str(pub.pop("llm_api_key", "") or "")
        pub["has_api_key"] = bool(raw_key)
        pub["llm_api_key_masked"] = mask_secret(raw_key)

        raw_tts_key = str(pub.pop("tts_api_key", "") or "")
        pub["has_tts_api_key"] = bool(raw_tts_key)
        pub["tts_api_key_masked"] = mask_secret(raw_tts_key)
        return pub
