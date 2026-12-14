import base64
import gzip
import re
from typing import Any, Dict, List

from live_platforms import PLATFORMS


def is_gzip(data: bytes) -> bool:
    """通过 gzip 魔数 (0x1f 0x8b) 判断数据是否经过 gzip 压缩。"""
    return len(data) >= 2 and data[0] == 0x1F and data[1] == 0x8B


def decode_frame(payload_b64: str, platform: str = "douyin", only_chat: bool = False) -> List[Dict[str, Any]]:
    """输入 CDP 返回的 Base64 字符串，输出清洗后的统一消息字典列表。"""
    raw_bytes = base64.b64decode(payload_b64)
    return decode_raw_bytes(raw_bytes, platform, only_chat)


def decode_raw_bytes(raw_bytes: bytes, platform: str = "douyin", only_chat: bool = False) -> List[Dict[str, Any]]:
    """输入原始 WebSocket 二进制帧字节流，输出清洗后的消息列表。"""
    if platform not in PLATFORMS:
        raise ValueError("未知直播平台")
    messages = _decode_kuaishou(raw_bytes) if platform == "kuaishou" else _decode_douyin(raw_bytes)
    return [dict(message, platform=platform) for message in messages
            if not only_chat or message["type"] == "chat"]


def _decode_douyin(raw_bytes: bytes) -> list[dict]:
    import douyin_pb2

    frame = douyin_pb2.PushFrame()
    frame.ParseFromString(raw_bytes)
    if not frame.payload:
        return []

    payload = (
        gzip.decompress(frame.payload)
        if is_gzip(frame.payload)
        else frame.payload
    )

    response = douyin_pb2.Response()
    response.ParseFromString(payload)

    results: List[Dict[str, Any]] = []
    for msg in response.messagesList:
        parsed = _parse_message(msg.method, msg.payload)
        if parsed:
            results.append(parsed)
    return results


def _parse_message(method: str, payload: bytes) -> Dict[str, Any] | None:
    """根据消息 method 反序列化并归一化为统一 JSON 结构。"""
    import douyin_pb2

    if method == "WebcastChatMessage":
        m = douyin_pb2.ChatMessage()
        m.ParseFromString(payload)
        return {
            "type": "chat",
            "user_id": m.user.id,
            "nickname": m.user.nickName,
            "content": m.content,
        }

    if method == "WebcastGiftMessage":
        m = douyin_pb2.GiftMessage()
        m.ParseFromString(payload)
        return {
            "type": "gift",
            "user_id": m.user.id,
            "nickname": m.user.nickName,
            "gift_id": m.giftId,
            "gift_name": m.gift.name,
            "count": m.comboCount,
            "diamond": m.gift.diamondCount,
        }

    if method == "WebcastLikeMessage":
        m = douyin_pb2.LikeMessage()
        m.ParseFromString(payload)
        return {
            "type": "like",
            "user_id": m.user.id,
            "nickname": m.user.nickName,
            "count": m.count,
            "total": m.total,
        }

    if method == "WebcastMemberMessage":
        m = douyin_pb2.MemberMessage()
        m.ParseFromString(payload)
        return {
            "type": "member",
            "user_id": m.user.id,
            "nickname": m.user.nickName,
        }

    if method == "WebcastSocialMessage":
        m = douyin_pb2.SocialMessage()
        m.ParseFromString(payload)
        return {
            "type": "follow",
            "user_id": m.user.id,
            "nickname": m.user.nickName,
        }

    if method == "WebcastRoomStatsMessage":
        m = douyin_pb2.RoomStatsMessage()
        m.ParseFromString(payload)
        return {
            "type": "stats",
            "online_text": m.displayMiddle or m.displayShort,
            "online_count": m.displayValue,
        }

    return None


def _display_count(text: str) -> int:
    match = re.search(r"([0-9]+(?:\.[0-9]+)?)(万|亿)?", text.replace(",", ""))
    if not match:
        return 0
    scale = {"万": 10000, "亿": 100000000}.get(match[2], 1)
    return int(float(match[1]) * scale)


def _decode_kuaishou(raw_bytes: bytes) -> list[dict]:
    import kuaishou_pb2 as ks

    frame = ks.SocketMessage.FromString(raw_bytes)
    if frame.payloadType not in (ks.SC_FEED_PUSH, ks.SC_LIVE_WATCHING_LIST) or not frame.payload:
        return []
    if frame.compressionType not in (0, ks.SocketMessage.NONE, ks.SocketMessage.GZIP):
        return []
    payload = gzip.decompress(frame.payload) if is_gzip(frame.payload) else frame.payload
    results = []

    def add(kind, feed, **values):
        results.append(dict(type=kind, user_id=feed.user.principalId,
                            nickname=feed.user.userName, **values))

    if frame.payloadType == ks.SC_FEED_PUSH:
        push = ks.SCWebFeedPush.FromString(payload)
        for feed in push.commentFeeds:
            if feed.content and feed.showType != 2:
                add("chat", feed, content=feed.content)
        for feed in push.giftFeeds:
            add("gift", feed, gift_id=feed.giftId,
                gift_name=feed.aiDataInfo.giftName or f"礼物 #{feed.giftId}",
                count=feed.comboCount or feed.batchSize or 1, diamond=feed.aiDataInfo.unitPrice)
        for feed in push.likeFeeds:
            add("like", feed, count=1, total=_display_count(push.displayLikeCount))
        # Web Live has no dedicated follow/enter arrays. Only infer from notices,
        # never from regular comments, shares or snapshots of the viewer list.
        for notice in push.systemNoticeFeeds:
            if re.search(r"关注了(?:主播|你|本直播间)|成为了?粉丝", notice.content):
                add("follow", notice)
            elif re.search(r"(?:进入|来到|加入|来了)了?(?:本|你的)?直播间|来了[！!。]?$", notice.content):
                add("member", notice)
    else:
        push = ks.SCWebLiveWatchingUsers.FromString(payload)
    if push.displayWatchingCount:
        results.append(dict(type="stats", online_text=push.displayWatchingCount,
                            online_count=_display_count(push.displayWatchingCount)))
    return results
