"""YouTube Live Translator — Yerel FastAPI + WebSocket Sunucusu (Port 8095)."""
from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager

import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

try:
    from .gpu_translator import StreamingSession, engine
except ImportError:
    from gpu_translator import StreamingSession, engine


@asynccontextmanager
async def lifespan(_app: FastAPI):
    engine.warmup_async()
    yield


app = FastAPI(title="YouTube Live Translator", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/health")
def health():
    return {"ok": True, **engine.status()}


@app.post("/api/warmup")
def warmup():
    engine.warmup_async()
    return {"ok": True, **engine.status()}


@app.websocket("/ws/translate")
async def ws_translate(ws: WebSocket, lang: str = "auto", target: str = "tr"):
    await ws.accept()
    source_lang = lang
    target_lang = target
    session = StreamingSession(engine)
    await ws.send_text(json.dumps({"type": "ready", **engine.status()}))

    try:
        while True:
            msg = await ws.receive()
            if msg.get("type") == "websocket.disconnect":
                break
            if "text" in msg and msg["text"]:
                try:
                    data = json.loads(msg["text"])
                    if data.get("type") == "config":
                        if data.get("lang"):
                            source_lang = str(data["lang"])
                        if data.get("target"):
                            target_lang = str(data["target"])
                except Exception:
                    pass
                continue

            raw = msg.get("bytes")
            if not raw:
                continue

            if not session.push_pcm16(raw):
                if session.should_clear_subtitle():
                    await ws.send_text(json.dumps({"type": "clear"}))
                continue

            res = await asyncio.to_thread(session.step, source_lang, target_lang)
            if res:
                await ws.send_text(json.dumps({"type": "subtitle", **res}, ensure_ascii=False))
            elif session.should_clear_subtitle():
                await ws.send_text(json.dumps({"type": "clear"}))
    except WebSocketDisconnect:
        pass


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8095, log_level="warning")
