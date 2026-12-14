"""Shared platform identifiers, room link extraction and CDP socket matching."""
import re
from urllib.parse import parse_qs, urlparse

PLATFORMS = {"douyin": "抖音", "kuaishou": "快手"}
URL_KEYS = {"douyin": "live_url", "kuaishou": "kuaishou_live_url"}
# Stop at Chinese copy punctuation even when the share text has no spaces.
_LINK = re.compile(
    r"(?<![\w./@-])(?:https?://)?(?:(?:live|v)\.(?:douyin|kuaishou)|www\.douyin)\.com"
    r"(?::443)?(?=[/?#\s]|$)[^\s<>\"'，。！？；：、【】（）《》“”]+", re.I | re.ASCII,
)


def normalize_live_url(raw_url: str) -> str:
    raw = (raw_url or "").strip()
    match = _LINK.search(raw)
    if not match:
        return raw
    link = match.group().rstrip(".,!;:)]}")
    if "://" not in link:
        link = "https://" + link
    parsed = urlparse(link)
    if parsed.hostname in ("live.douyin.com", "www.douyin.com"):
        rid = parse_qs(parsed.query).get("live_web_rid", [""])[0]
        if re.fullmatch(r"[A-Za-z0-9_-]+", rid):
            return f"https://live.douyin.com/{rid}"
    return link


def detect_platform(raw_url: str) -> str | None:
    try:
        parsed = urlparse(normalize_live_url(raw_url))
        port = parsed.port
    except ValueError:
        return None
    if parsed.scheme not in ("https", "http") or parsed.username is not None or port not in (None, 443):
        return None
    for platform in PLATFORMS:
        if parsed.hostname in (f"live.{platform}.com", f"v.{platform}.com"):
            return platform
    return None


def is_barrage_socket(url: str, platform: str) -> bool:
    if platform == "douyin":
        return "webcast" in url and "push" in url
    parsed = urlparse(url)
    host = parsed.hostname or ""
    return (parsed.scheme in ("ws", "wss") and
            host.endswith((".kuaishou.com", ".kuaishou.cn", ".kwai.com", ".kwai.cn", ".ksapisrv.com", ".ksapisrv.cn")) and
            ("websocket" in parsed.path.lower() or "live" in host))
