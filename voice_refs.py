"""参考音频存储与校验模块（供小米 MiMo 零样本音色克隆使用）。"""

import base64
import binascii
import json
import re
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple, Union

DEFAULT_VOICE_REFS_DIR = Path("voice_refs")
# 原始音频上限 7 MB，确保 Base64 编码后 <= 10 MB（满足小米 MiMo 音色克隆接口限制）
MAX_REF_AUDIO_BYTES = 7 * 1024 * 1024
MAX_REF_AUDIO_B64_BYTES = 10 * 1024 * 1024

_REF_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
_DATA_URI_RE = re.compile(r"^data:([^;,]+);base64,(.*)$", re.DOTALL | re.IGNORECASE)

_ALLOWED_MIME_TO_CANONICAL = {
    "audio/wav": "audio/wav",
    "audio/x-wav": "audio/wav",
    "audio/wave": "audio/wav",
    "audio/vnd.wave": "audio/wav",
    "audio/mpeg": "audio/mpeg",
    "audio/mp3": "audio/mpeg",
    "audio/x-mpeg": "audio/mpeg",
}

_EXT_TO_CANONICAL_MIME = {
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
}

_CANONICAL_MIME_TO_EXT = {
    "audio/wav": ".wav",
    "audio/mpeg": ".mp3",
}


def _resolve_dir(base_dir: Optional[Union[Path, str]] = None) -> Path:
    return Path(base_dir) if base_dir is not None else DEFAULT_VOICE_REFS_DIR


def _meta_path(refs_dir: Path) -> Path:
    return refs_dir / "metadata.json"


def _validate_ref_id(ref_id: str) -> str:
    rid = str(ref_id or "").strip()
    if not _REF_ID_RE.match(rid):
        raise ValueError("非法的参考音频 ID")
    return rid


def _detect_audio_mime(raw: bytes) -> Optional[str]:
    """通过音频文件头魔数识别 WAV 或 MP3，防止伪造扩展名上传。"""
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WAVE":
        return "audio/wav"
    if len(raw) >= 3 and raw[:3] == b"ID3":
        return "audio/mpeg"
    # MPEG 帧同步位：11 个连续 1 (0xFF, 0xE0..0xFF)，且 MPEG 版本 != 01、Layer != 00
    if (
        len(raw) >= 2
        and raw[0] == 0xFF
        and (raw[1] & 0xE0) == 0xE0
        and (raw[1] & 0x18) != 0x08
        and (raw[1] & 0x06) != 0x00
    ):
        return "audio/mpeg"
    return None


def _load_metadata(refs_dir: Path) -> List[Dict[str, Any]]:
    mp = _meta_path(refs_dir)
    if not mp.exists():
        return []
    try:
        data = json.loads(mp.read_text(encoding="utf-8"))
        if isinstance(data, list):
            return [item for item in data if isinstance(item, dict) and item.get("id")]
    except Exception:
        pass
    return []


def _save_metadata(refs_dir: Path, items: List[Dict[str, Any]]) -> None:
    refs_dir.mkdir(parents=True, exist_ok=True)
    mp = _meta_path(refs_dir)
    tmp = refs_dir / "metadata.json.tmp"
    tmp.write_text(
        json.dumps(items, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    tmp.replace(mp)


def _audio_file_path(refs_dir: Path, ref_id: str, mime: str) -> Path:
    ext = _CANONICAL_MIME_TO_EXT.get(mime, ".wav")
    return refs_dir / f"{ref_id}{ext}"


def _sanitize_filename(filename: str, fallback_ext: str) -> str:
    raw_name = Path(str(filename or "").replace("\\", "/")).name.strip()
    if not raw_name:
        return f"reference{fallback_ext}"
    # 移除控制字符和危险符号
    cleaned = re.sub(r"[\x00-\x1f<>:\"/\\|?*]+", "_", raw_name).strip(" .")
    if not cleaned:
        return f"reference{fallback_ext}"
    return cleaned[:120]


def list_references(base_dir: Optional[Union[Path, str]] = None) -> List[Dict[str, Any]]:
    """列出所有已保存且磁盘文件存在的参考音频元数据。"""
    refs_dir = _resolve_dir(base_dir)
    items = _load_metadata(refs_dir)
    valid: List[Dict[str, Any]] = []
    for item in items:
        rid = str(item.get("id") or "")
        mime = str(item.get("mime") or "")
        if not _REF_ID_RE.match(rid) or mime not in _CANONICAL_MIME_TO_EXT:
            continue
        if _audio_file_path(refs_dir, rid, mime).is_file():
            valid.append(
                {
                    "id": rid,
                    "name": str(item.get("name") or rid),
                    "filename": str(item.get("filename") or f"{rid}{_CANONICAL_MIME_TO_EXT[mime]}"),
                    "mime": mime,
                    "size_bytes": int(item.get("size_bytes") or 0),
                    "created_at": str(item.get("created_at") or ""),
                }
            )
    return valid


def save_reference(
    name: str,
    filename: str,
    mime: str,
    audio_b64: str,
    base_dir: Optional[Union[Path, str]] = None,
) -> Dict[str, Any]:
    """校验并保存参考音频（仅支持 WAV / MP3，原始大小 <= 7 MB），返回元数据。"""
    refs_dir = _resolve_dir(base_dir)

    b64_input = str(audio_b64 or "").strip()
    if not b64_input:
        raise ValueError("音频内容不能为空")

    data_uri_mime = ""
    m = _DATA_URI_RE.match(b64_input)
    if m:
        data_uri_mime = m.group(1).strip().lower()
        b64_payload = m.group(2).strip()
    else:
        b64_payload = b64_input

    b64_compact = re.sub(r"\s+", "", b64_payload)
    if not b64_compact:
        raise ValueError("音频 Base64 内容为空")
    if len(b64_compact) > MAX_REF_AUDIO_B64_BYTES:
        raise ValueError("音频编码后体积超过 10 MB 上限，请上传不超过 7 MB 的 WAV/MP3 文件")

    try:
        raw = base64.b64decode(b64_compact, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError(f"无效的 Base64 音频数据: {exc}") from exc

    if not raw:
        raise ValueError("解码后的音频文件为空")
    if len(raw) > MAX_REF_AUDIO_BYTES:
        raise ValueError(
            f"参考音频大小 ({len(raw) / (1024 * 1024):.2f} MB) 超过 7 MB 限制"
        )

    detected_mime = _detect_audio_mime(raw)
    if not detected_mime:
        raise ValueError("不支持的音频格式或文件已损坏：仅支持有效的 WAV 或 MP3 音频")

    # 校验扩展名（如果提供）
    raw_filename = str(filename or "").strip()
    ext = Path(raw_filename.replace("\\", "/")).suffix.lower() if raw_filename else ""
    if ext:
        if ext not in _EXT_TO_CANONICAL_MIME:
            raise ValueError(f"仅支持 .wav 和 .mp3 文件，不支持扩展名: {ext}")
        if _EXT_TO_CANONICAL_MIME[ext] != detected_mime:
            raise ValueError(
                f"文件扩展名 ({ext}) 与实际音频内容 ({detected_mime}) 不匹配"
            )

    # 校验 MIME 类型（如果提供）
    declared_mime = (str(mime or "").split(";")[0].strip().lower()) or data_uri_mime
    if declared_mime and declared_mime != "application/octet-stream":
        canonical_declared = _ALLOWED_MIME_TO_CANONICAL.get(declared_mime)
        if not canonical_declared:
            raise ValueError(
                f"仅支持 audio/wav 或 audio/mpeg (audio/mp3)，不支持 MIME: {declared_mime}"
            )
        if canonical_declared != detected_mime:
            raise ValueError(
                f"声明的 MIME ({declared_mime}) 与实际音频内容 ({detected_mime}) 不匹配"
            )

    canonical_ext = _CANONICAL_MIME_TO_EXT[detected_mime]
    safe_filename = _sanitize_filename(raw_filename, canonical_ext)
    if not safe_filename.lower().endswith(canonical_ext):
        safe_filename = f"{Path(safe_filename).stem}{canonical_ext}"

    display_name = str(name or "").strip()[:80]
    if not display_name:
        display_name = Path(safe_filename).stem[:80] or "未命名音色"

    ref_id = uuid.uuid4().hex[:16]
    refs_dir.mkdir(parents=True, exist_ok=True)
    target_path = _audio_file_path(refs_dir, ref_id, detected_mime)
    tmp_audio = refs_dir / f"{ref_id}{canonical_ext}.tmp"
    tmp_audio.write_bytes(raw)
    tmp_audio.replace(target_path)

    entry: Dict[str, Any] = {
        "id": ref_id,
        "name": display_name,
        "filename": safe_filename,
        "mime": detected_mime,
        "size_bytes": len(raw),
        "created_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }

    items = list_references(refs_dir)
    items.append(entry)
    _save_metadata(refs_dir, items)
    return entry


def get_reference_bytes(
    ref_id: str, base_dir: Optional[Union[Path, str]] = None
) -> Tuple[bytes, str]:
    """读取参考音频原始字节与规范 MIME 类型，不存在时抛出 FileNotFoundError。"""
    refs_dir = _resolve_dir(base_dir)
    try:
        rid = _validate_ref_id(ref_id)
    except ValueError as exc:
        raise FileNotFoundError(str(exc)) from exc

    for item in list_references(refs_dir):
        if item["id"] == rid:
            mime = item["mime"]
            fp = _audio_file_path(refs_dir, rid, mime)
            if fp.is_file():
                return fp.read_bytes(), mime
            break
    raise FileNotFoundError(f"未找到参考音频: {rid}")


def get_reference_data_uri(
    ref_id: str, base_dir: Optional[Union[Path, str]] = None
) -> str:
    """读取参考音频并编码为小米 MiMo 要求的 Base64 Data URI。"""
    raw, mime = get_reference_bytes(ref_id, base_dir=base_dir)
    b64 = base64.b64encode(raw).decode("ascii")
    return f"data:{mime};base64,{b64}"


def delete_reference(
    ref_id: str, base_dir: Optional[Union[Path, str]] = None
) -> bool:
    """删除指定参考音频及元数据，存在并删除返回 True，不存在返回 False。"""
    refs_dir = _resolve_dir(base_dir)
    try:
        rid = _validate_ref_id(ref_id)
    except ValueError:
        return False

    items = _load_metadata(refs_dir)
    kept: List[Dict[str, Any]] = []
    removed_item: Optional[Dict[str, Any]] = None
    for item in items:
        if item.get("id") == rid:
            removed_item = item
        else:
            kept.append(item)

    if removed_item is None:
        return False

    mime = str(removed_item.get("mime") or "")
    if mime in _CANONICAL_MIME_TO_EXT:
        fp = _audio_file_path(refs_dir, rid, mime)
        if fp.exists():
            fp.unlink(missing_ok=True)
    else:
        for ext in _CANONICAL_MIME_TO_EXT.values():
            (refs_dir / f"{rid}{ext}").unlink(missing_ok=True)

    _save_metadata(refs_dir, kept)
    return True
