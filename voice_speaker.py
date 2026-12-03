import asyncio
import base64
import os
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Union

import edge_tts
import httpx

from voice_refs import get_reference_data_uri

VOICE_PRESETS = [
    {"id": "zh-CN-XiaoxiaoNeural", "label": "晓晓（普通话·亲切带货女声·推荐）"},
    {"id": "zh-CN-XiaoyiNeural", "label": "晓伊（普通话·活泼甜美女声）"},
    {"id": "zh-CN-YunxiNeural", "label": "云希（普通话·阳光活力男声）"},
    {"id": "zh-HK-HiuMaanNeural", "label": "晓曼（地道粤语·亲切女声）"},
    {"id": "zh-HK-WanLungNeural", "label": "云龙（地道粤语·自然男声）"},
    {"id": "zh-CN-liaoning-XiaobeiNeural", "label": "小北（东北话·热情幽默女声）"},
]

MIMO_VOICE_PRESETS = [
    {"id": "mimo_default", "label": "默认自动 (冰糖/Mia)"},
    {"id": "冰糖", "label": "冰糖 (女·中文默认)"},
    {"id": "茉莉", "label": "茉莉 (女)"},
    {"id": "苏打", "label": "苏打 (男)"},
    {"id": "白桦", "label": "白桦 (男)"},
    {"id": "Mia", "label": "Mia (女·英文)"},
    {"id": "Chloe", "label": "Chloe (女·英文)"},
    {"id": "Milo", "label": "Milo (男·英文)"},
    {"id": "Dean", "label": "Dean (男·英文)"},
]

_MIMO_DEFAULT_MODELS = {
    "preset": "mimo-v2.5-tts",
    "voicedesign": "mimo-v2.5-tts-voicedesign",
    "voiceclone": "mimo-v2.5-tts-voiceclone",
}

_DATA_URI_PREFIX_RE = re.compile(r"^data:[^;,]+;base64,", re.IGNORECASE)


def _strip_data_uri_prefix(raw_b64: str) -> str:
    s = str(raw_b64 or "").strip()
    s = _DATA_URI_PREFIX_RE.sub("", s)
    return re.sub(r"\s+", "", s)


def _safe_float(value: Any, default: float, min_val: float, max_val: float) -> float:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return default
    return max(min_val, min(max_val, num))


def _format_to_mime(fmt: str) -> str:
    return "audio/wav" if fmt == "wav" else "audio/mpeg"


async def synthesize_tts_b64(
    text: str, voice: str = "zh-CN-XiaoxiaoNeural", rate: str = "+8%"
) -> str:
    """在内存中流式合成 MP3 并返回 Base64 字符串（跨平台前端直接播放，零临时文件）。"""
    communicate = edge_tts.Communicate(text=text, voice=voice, rate=rate)
    buf = bytearray()
    async for chunk in communicate.stream():
        if chunk.get("type") == "audio" and chunk.get("data"):
            buf.extend(chunk["data"])
    if not buf:
        raise RuntimeError("TTS 未返回有效音频流")
    return base64.b64encode(bytes(buf)).decode("ascii")


async def _synthesize_edge(text: str, config: Dict[str, Any]) -> Dict[str, Any]:
    voice = str(config.get("tts_voice") or "zh-CN-XiaoxiaoNeural").strip()
    rate = str(config.get("tts_rate") or "+8%").strip()
    audio_b64 = await synthesize_tts_b64(text, voice=voice, rate=rate)
    return {
        "audio_b64": audio_b64,
        "audio_mime": "audio/mpeg",
        "provider": "edge",
        "mode": "edge",
        "model": "edge-tts",
        "fallback_used": False,
        "error": "",
    }


async def _synthesize_mimo(
    text: str,
    config: Dict[str, Any],
    *,
    refs_dir: Optional[Union[Path, str]] = None,
) -> Dict[str, Any]:
    api_key = str(config.get("tts_api_key") or "").strip()
    if not api_key:
        raise ValueError("未配置 TTS API Key（Missing tts_api_key）")

    base_url = (
        str(config.get("tts_api_base_url") or "https://api.xiaomimimo.com/v1")
        .strip()
        .rstrip("/")
    )
    if not base_url:
        raise ValueError("未配置 TTS API Base URL（Missing tts_api_base_url）")

    mode = str(config.get("tts_mode") or "preset").strip().lower()
    if mode not in _MIMO_DEFAULT_MODELS:
        raise ValueError(f"不支持的小米 MiMo 合成模式: {mode}")

    model = str(config.get("tts_model") or "").strip() or _MIMO_DEFAULT_MODELS[mode]
    fmt = str(config.get("tts_output_format") or "wav").strip().lower()
    if fmt not in ("wav", "mp3"):
        fmt = "wav"
    audio_mime = _format_to_mime(fmt)

    style_prompt = str(config.get("tts_style_prompt") or "").strip()
    voice_prompt = str(config.get("tts_voice_prompt") or "").strip()
    api_voice = str(config.get("tts_api_voice") or "").strip() or "mimo_default"

    messages: List[Dict[str, str]] = []
    audio_cfg: Dict[str, Any] = {"format": fmt}

    if mode == "preset":
        audio_cfg["voice"] = api_voice
        if model == "mimo-v2-tts":
            assistant_text = text
            if style_prompt and not text.lstrip().startswith("<style>"):
                assistant_text = f"<style>{style_prompt}</style>{text}"
            messages.append({"role": "assistant", "content": assistant_text})
        else:
            if style_prompt:
                messages.append({"role": "user", "content": style_prompt})
            messages.append({"role": "assistant", "content": text})

    elif mode == "voicedesign":
        if not voice_prompt:
            raise ValueError(
                "提示词定制音色（voicedesign）模式下必须填写音色描述提示词（tts_voice_prompt is required）"
            )
        combined_prompt = (
            f"{voice_prompt}\n{style_prompt}" if style_prompt else voice_prompt
        )
        messages.append({"role": "user", "content": combined_prompt})
        messages.append({"role": "assistant", "content": text})

    elif mode == "voiceclone":
        ref_id = str(config.get("tts_ref_audio_id") or "").strip()
        if not ref_id:
            raise ValueError(
                "参考音频克隆（voiceclone）模式下必须先选择一段参考音频（tts_ref_audio_id is required）"
            )
        try:
            data_uri = get_reference_data_uri(ref_id, base_dir=refs_dir)
        except FileNotFoundError as exc:
            raise ValueError(f"参考音频不存在或已失效 ({ref_id}): {exc}") from exc

        if style_prompt:
            messages.append({"role": "user", "content": style_prompt})
        messages.append({"role": "assistant", "content": text})
        audio_cfg["voice"] = data_uri

    payload = {
        "model": model,
        "messages": messages,
        "audio": audio_cfg,
        "stream": False,
    }
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }
    url = f"{base_url}/chat/completions"
    timeout = _safe_float(config.get("tts_timeout", 25.0), 25.0, 3.0, 120.0)

    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            resp = await client.post(url, headers=headers, json=payload)
    except httpx.TimeoutException as exc:
        raise RuntimeError(f"MiMo TTS 请求超时 ({timeout:.1f}s)") from exc
    except httpx.HTTPError as exc:
        raise RuntimeError(f"MiMo TTS 网络请求异常: {exc}") from exc

    if resp.status_code >= 400:
        snippet = (resp.text or "").strip()[:300]
        raise RuntimeError(f"MiMo TTS API 错误 HTTP {resp.status_code}: {snippet}")

    try:
        data = resp.json()
    except ValueError as exc:
        snippet = (resp.text or "").strip()[:200]
        raise RuntimeError(f"MiMo TTS 响应不是有效 JSON: {snippet}") from exc

    try:
        choices = data["choices"]
        audio_obj = choices[0]["message"]["audio"]
        raw_b64 = audio_obj["data"]
    except (KeyError, IndexError, TypeError) as exc:
        raise RuntimeError(
            "MiMo TTS 响应格式异常，缺少 choices[0].message.audio.data"
        ) from exc

    clean_b64 = _strip_data_uri_prefix(raw_b64)
    if not clean_b64:
        raise RuntimeError("MiMo TTS 返回的音频 Base64 内容为空")

    return {
        "audio_b64": clean_b64,
        "audio_mime": audio_mime,
        "provider": "mimo",
        "mode": mode,
        "model": model,
        "fallback_used": False,
        "error": "",
    }


async def _synthesize_openai_compat(
    text: str, config: Dict[str, Any]
) -> Dict[str, Any]:
    api_key = str(config.get("tts_api_key") or "").strip()
    if not api_key:
        raise ValueError("未配置 TTS API Key（Missing tts_api_key）")

    base_url = str(config.get("tts_api_base_url") or "").strip().rstrip("/")
    if not base_url:
        raise ValueError("未配置 TTS API Base URL（Missing tts_api_base_url）")

    model = str(config.get("tts_model") or "").strip() or "gpt-4o-mini-tts"
    voice = str(config.get("tts_api_voice") or "").strip() or "alloy"
    fmt = str(config.get("tts_output_format") or "wav").strip().lower()
    if fmt not in ("wav", "mp3"):
        fmt = "wav"
    speed = _safe_float(config.get("tts_speed", 1.0), 1.0, 0.25, 4.0)

    voice_prompt = str(config.get("tts_voice_prompt") or "").strip()
    style_prompt = str(config.get("tts_style_prompt") or "").strip()
    prompt_parts = [p for p in (voice_prompt, style_prompt) if p]
    instructions = "\n".join(prompt_parts)

    payload: Dict[str, Any] = {
        "model": model,
        "input": text,
        "voice": voice,
        "response_format": fmt,
        "speed": speed,
    }
    if instructions:
        payload["instructions"] = instructions

    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }
    url = f"{base_url}/audio/speech"
    timeout = _safe_float(config.get("tts_timeout", 25.0), 25.0, 3.0, 120.0)

    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            resp = await client.post(url, headers=headers, json=payload)
    except httpx.TimeoutException as exc:
        raise RuntimeError(f"OpenAI 兼容 TTS 请求超时 ({timeout:.1f}s)") from exc
    except httpx.HTTPError as exc:
        raise RuntimeError(f"OpenAI 兼容 TTS 网络请求异常: {exc}") from exc

    if resp.status_code >= 400:
        snippet = (resp.text or "").strip()[:300]
        raise RuntimeError(
            f"OpenAI 兼容 TTS API 错误 HTTP {resp.status_code}: {snippet}"
        )

    raw_bytes = resp.content
    if not raw_bytes:
        raise RuntimeError("OpenAI 兼容 TTS 返回空音频内容")

    content_type = (resp.headers.get("content-type") or "").split(";")[0].strip().lower()
    if content_type.startswith("audio/"):
        audio_mime = "audio/mpeg" if content_type == "audio/mp3" else content_type
    else:
        audio_mime = _format_to_mime(fmt)

    return {
        "audio_b64": base64.b64encode(raw_bytes).decode("ascii"),
        "audio_mime": audio_mime,
        "provider": "openai_compat",
        "mode": "openai_compat",
        "model": model,
        "fallback_used": False,
        "error": "",
    }


async def synthesize_speech(
    text: str,
    config: Dict[str, Any],
    *,
    allow_fallback: bool = True,
    refs_dir: Optional[Union[Path, str]] = None,
) -> Dict[str, Any]:
    """统一语音合成入口：支持免费 Edge、小米 MiMo TTS（预设/提示词音色/克隆）与 OpenAI 兼容 TTS。"""
    clean_text = str(text or "").strip()
    if not clean_text:
        raise ValueError("合成文本不能为空")

    cfg = config or {}
    provider = str(cfg.get("tts_provider") or "edge").strip().lower()
    fallback_enabled = bool(cfg.get("tts_fallback_edge", True))

    if provider == "edge":
        return await _synthesize_edge(clean_text, cfg)

    try:
        if provider == "mimo":
            return await _synthesize_mimo(clean_text, cfg, refs_dir=refs_dir)
        if provider == "openai_compat":
            return await _synthesize_openai_compat(clean_text, cfg)
        raise ValueError(f"不支持的 TTS 提供方: {provider}")
    except Exception as exc:
        if allow_fallback and fallback_enabled:
            edge_res = await _synthesize_edge(clean_text, cfg)
            edge_res["fallback_used"] = True
            edge_res["error"] = str(exc)
            return edge_res
        raise


async def synthesize_to_file(
    text: str, out_file: Path, voice: str, rate: str = "+8%"
) -> None:
    """使用 edge-tts 合成 MP3 到本地文件（兼容本地文件播放模式）。"""
    out_file.parent.mkdir(parents=True, exist_ok=True)
    tmp_file = out_file.with_suffix(".mp3.tmp")
    communicate = edge_tts.Communicate(text=text, voice=voice, rate=rate)
    await communicate.save(str(tmp_file))
    tmp_file.replace(out_file)


def parse_pitch_text(raw: str) -> List[str]:
    lines: List[str] = []
    for line in raw.splitlines():
        s = line.strip()
        if s and not s.startswith("#"):
            lines.append(s)
    return lines


class VoiceSpeaker:
    """保留兼容的本地文件双轨 TTS 调度器（纯命令行模式下使用）。"""

    def __init__(
        self,
        pitch_path: str = "pitch.txt",
        audio_dir: str = "audio_out",
    ) -> None:
        self.enabled = os.getenv("VOICE_ENABLED", "false").lower() in (
            "1",
            "true",
            "yes",
        )
        self.pitch_enabled = os.getenv("VOICE_PITCH_ENABLED", "true").lower() in (
            "1",
            "true",
            "yes",
        )
        self.qa_enabled = os.getenv("VOICE_QA_ENABLED", "true").lower() in (
            "1",
            "true",
            "yes",
        )
        self.voice_name = os.getenv("TTS_VOICE", "zh-CN-XiaoxiaoNeural").strip()
        self.voice_rate = os.getenv("TTS_RATE", "+8%").strip()

        self.pitch_path = Path(pitch_path)
        self.audio_file = Path(audio_dir) / "current.mp3"
        self.qa_queue: asyncio.Queue[Dict[str, str]] = asyncio.Queue(maxsize=30)
        self.pitch_index: int = 0
        self._task: Optional[asyncio.Task] = None

    def load_pitch_lines(self) -> List[str]:
        if not self.pitch_path.exists():
            return []
        return parse_pitch_text(self.pitch_path.read_text(encoding="utf-8"))

    async def enqueue_qa(self, nickname: str, question: str, reply_text: str) -> None:
        if not (self.enabled and self.qa_enabled):
            return
        if self.qa_queue.full():
            try:
                self.qa_queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        await self.qa_queue.put(
            {"nickname": nickname, "question": question, "text": reply_text}
        )
