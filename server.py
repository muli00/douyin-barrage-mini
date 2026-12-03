import json
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, Optional

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

from app_config import TTS_MODES, TTS_OUTPUT_FORMATS, TTS_PROVIDERS
from engine import LiveEngine
from voice_refs import (
    delete_reference,
    get_reference_bytes,
    list_references,
    save_reference,
)
from voice_speaker import synthesize_speech


def _build_preview_config(
    base_config: Dict[str, Any], override: Optional[Dict[str, Any]]
) -> Dict[str, Any]:
    """合并试听临时覆盖参数，不污染已保存配置，也不覆盖/泄露已保存的密钥。"""
    effective = dict(base_config)
    if not isinstance(override, dict):
        return effective

    for k, v in override.items():
        if not isinstance(k, str) or not k.startswith("tts_"):
            continue
        if k == "tts_api_key":
            s = str(v or "").strip()
            if s and "****" not in s:
                effective[k] = s
            continue
        if k == "tts_provider":
            val = str(v or "").strip().lower()
            if val in TTS_PROVIDERS:
                effective[k] = val
        elif k == "tts_mode":
            val = str(v or "").strip().lower()
            if val in TTS_MODES:
                effective[k] = val
        elif k == "tts_output_format":
            val = str(v or "").strip().lower()
            if val in TTS_OUTPUT_FORMATS:
                effective[k] = val
        elif k == "tts_speed":
            try:
                effective[k] = max(0.25, min(4.0, float(v)))
            except (TypeError, ValueError):
                pass
        elif k == "tts_timeout":
            try:
                effective[k] = max(3.0, min(120.0, float(v)))
            except (TypeError, ValueError):
                pass
        elif k in effective:
            effective[k] = v

    return effective


def create_app(engine: LiveEngine) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        await engine.start()
        yield
        await engine.stop()

    app = FastAPI(title="Douyin AI Live Studio", lifespan=lifespan)

    @app.get("/api/state")
    async def get_state() -> Dict[str, Any]:
        state = engine.build_state()
        state["recent_events"] = list(engine.recent_events)
        return state

    @app.post("/api/config")
    async def update_config(payload: Dict[str, Any]) -> Dict[str, Any]:
        pub = engine.update_config(payload)
        await engine.broadcast_ui(engine.build_state())
        return {"ok": True, "config": pub}

    @app.post("/api/room/connect")
    async def connect_room(payload: Dict[str, Any]) -> Dict[str, Any]:
        try:
            await engine.connect_room(payload.get("live_url"))
            return {"ok": True, "state": engine.build_state()}
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/room/disconnect")
    async def disconnect_room() -> Dict[str, Any]:
        await engine.disconnect_room()
        return {"ok": True, "state": engine.build_state()}

    @app.post("/api/script/generate")
    async def generate_script(payload: Dict[str, Any]) -> Dict[str, Any]:
        product_url = str(payload.get("product_url") or "").strip()
        extra_notes = str(payload.get("extra_notes") or "").strip()
        if not product_url and not extra_notes:
            raise HTTPException(
                status_code=400, detail="请至少填写商品链接或补充商品卖点说明"
            )
        try:
            result = await engine.extract_and_generate_script(product_url, extra_notes)
            return {"ok": True, **result}
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    @app.post("/api/script/save")
    async def save_script(payload: Dict[str, Any]) -> Dict[str, Any]:
        if "pitch_raw" in payload:
            engine.save_pitch_raw(str(payload["pitch_raw"]))
        if "knowledge" in payload and str(payload["knowledge"]).strip():
            engine.ai.save_knowledge(str(payload["knowledge"]))
        await engine.broadcast_ui(engine.build_state())
        return {"ok": True, "line_count": len(engine.load_pitch_lines())}

    @app.post("/api/voice/control")
    async def voice_control(payload: Dict[str, Any]) -> Dict[str, Any]:
        action = payload.get("action")
        if action == "start_pitch":
            engine.update_config({"voice_enabled": True, "voice_pitch_enabled": True})
        elif action == "pause_pitch":
            engine.update_config({"voice_pitch_enabled": False})
        elif action == "jump_pitch":
            idx = int(payload.get("index", 0))
            engine.jump_to_pitch(idx)
        elif action == "interject_voice":
            text = str(payload.get("text") or "").strip()
            if not text:
                raise HTTPException(status_code=400, detail="插播内容不能为空")
            hit = engine.ai.contains_banned_word(text)
            if hit:
                raise HTTPException(
                    status_code=400, detail=f"包含违禁词「{hit}」，已拦截"
                )
            engine.update_config({"voice_enabled": True, "voice_qa_enabled": True})
            await engine.enqueue_voice_qa("导播控场", "手动插播", text)
            await engine.push_event("voice_qa", "导播手动语音插播已入队", text)
        elif action == "send_text":
            text = str(payload.get("text") or "").strip()
            if not text:
                raise HTTPException(status_code=400, detail="发送内容不能为空")
            hit = engine.ai.contains_banned_word(text)
            if hit:
                raise HTTPException(
                    status_code=400, detail=f"包含违禁词「{hit}」，已拦截"
                )
            try:
                await engine.send_manual_text(text)
            except Exception as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc

        await engine.broadcast_ui(engine.build_state())
        return {"ok": True, "state": engine.build_state()}

    @app.get("/api/tts/references")
    async def get_tts_references() -> Dict[str, Any]:
        return {"ok": True, "references": list_references(engine.voice_refs_dir)}

    @app.post("/api/tts/references")
    async def upload_tts_reference(payload: Dict[str, Any]) -> Dict[str, Any]:
        try:
            ref = save_reference(
                name=str(payload.get("name") or ""),
                filename=str(payload.get("filename") or ""),
                mime=str(payload.get("mime") or ""),
                audio_b64=str(payload.get("audio_b64") or ""),
                base_dir=engine.voice_refs_dir,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        refs = list_references(engine.voice_refs_dir)
        await engine.broadcast_ui(engine.build_state())
        return {"ok": True, "reference": ref, "references": refs}

    @app.delete("/api/tts/references/{ref_id}")
    async def remove_tts_reference(ref_id: str) -> Dict[str, Any]:
        deleted = delete_reference(ref_id, base_dir=engine.voice_refs_dir)
        if not deleted:
            raise HTTPException(status_code=404, detail=f"未找到参考音频: {ref_id}")

        if engine.cfg.get("tts_ref_audio_id") == ref_id:
            engine.update_config({"tts_ref_audio_id": ""})

        refs = list_references(engine.voice_refs_dir)
        await engine.broadcast_ui(engine.build_state())
        return {"ok": True, "references": refs}

    @app.get("/api/tts/references/{ref_id}/audio")
    async def get_tts_reference_audio(ref_id: str) -> Response:
        try:
            raw_bytes, mime = get_reference_bytes(
                ref_id, base_dir=engine.voice_refs_dir
            )
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        return Response(content=raw_bytes, media_type=mime)

    @app.post("/api/tts/preview")
    async def preview_tts(payload: Dict[str, Any]) -> Dict[str, Any]:
        text = str(payload.get("text") or "").strip()
        override = payload.get("config_override")
        effective = _build_preview_config(engine.cfg.data, override)

        req_provider = str(effective.get("tts_provider") or "edge").strip().lower()
        req_mode = (
            str(effective.get("tts_mode") or "preset").strip().lower()
            if req_provider == "mimo"
            else req_provider
        )

        if not text:
            return {
                "ok": False,
                "error": "试听文本不能为空",
                "provider": req_provider,
                "mode": req_mode,
            }

        t0 = time.monotonic()
        try:
            res = await synthesize_speech(
                text,
                effective,
                allow_fallback=False,
                refs_dir=engine.voice_refs_dir,
            )
            elapsed_ms = int((time.monotonic() - t0) * 1000)
            return {
                "ok": True,
                "audio_b64": res["audio_b64"],
                "audio_mime": res["audio_mime"],
                "provider": res["provider"],
                "mode": res["mode"],
                "model": res["model"],
                "elapsed_ms": elapsed_ms,
            }
        except Exception as exc:
            return {
                "ok": False,
                "error": str(exc),
                "provider": req_provider,
                "mode": req_mode,
            }

    @app.websocket("/ws")
    async def ws_endpoint(ws: WebSocket) -> None:
        await ws.accept()
        engine.ui_clients.add(ws)
        init_payload = engine.build_state()
        init_payload["recent_events"] = list(engine.recent_events)
        await ws.send_text(json.dumps(init_payload, ensure_ascii=False))
        await engine.broadcast_ui(engine.build_state())

        try:
            while True:
                raw = await ws.receive_text()
                try:
                    data = json.loads(raw)
                    if data.get("event") == "audio_ended":
                        engine.notify_audio_ended()
                except Exception:
                    pass
        except WebSocketDisconnect:
            pass
        finally:
            engine.ui_clients.discard(ws)
            await engine.broadcast_ui(engine.build_state())

    web_dir = Path("web")
    if web_dir.exists():
        app.mount("/static", StaticFiles(directory=str(web_dir)), name="static")

    @app.get("/")
    async def serve_index() -> FileResponse:
        return FileResponse(web_dir / "index.html")

    return app
