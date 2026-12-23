import asyncio
import base64
import json
import logging
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from typing import Any, Dict, Optional

import httpx
import numpy as np
import redis.asyncio as aioredis
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware

from config import settings
from models.loader import MultimodalCGIWBPWrapper
from pipeline.features import decode_jpeg_frame, extract_dwt_features, extract_visual_metadata
from state.session_store import SessionState, SessionStore

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
logger = logging.getLogger("ai-inference")

model_wrapper = MultimodalCGIWBPWrapper(model_dir=settings.model_dir)
session_store = SessionStore()
http_client: Optional[httpx.AsyncClient] = None
redis_client: Optional[aioredis.Redis] = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    global http_client, redis_client
    model_wrapper.load()
    http_client = httpx.AsyncClient(timeout=5.0)
    try:
        redis_client = aioredis.from_url(settings.redis_url, decode_responses=True)
        await redis_client.ping()
        logger.info("Terhubung ke Redis di %s", settings.redis_url)
    except Exception as exc:
        logger.warning("Redis tidak tersedia (%s), alert tetap dikirim via HTTP webhook.", exc)
        redis_client = None
    yield
    if http_client:
        await http_client.aclose()
    if redis_client:
        await redis_client.close()


app = FastAPI(title="AI Proctoring Inference Service (CG-IWBP 2 FPS)", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _process_frame_sync(
    frame_bytes: bytes,
    audio_window: Optional[np.ndarray],
    state: SessionState,
) -> Optional[Dict[str, Any]]:
    frame_bgr = decode_jpeg_frame(frame_bytes)
    if frame_bgr is None:
        return None

    gray, meta = extract_visual_metadata(frame_bgr, state.prev_gray)
    state.prev_gray = gray

    audio_dwt_45d = (
        extract_dwt_features(audio_window, target_sr=settings.audio_target_sr)
        if audio_window is not None
        else None
    )

    raw_prob, raw_label, probs = model_wrapper.predict(frame_bgr, audio_dwt_45d, meta)
    decision = state.smoother.update(raw_prob, raw_label)
    state.frames_processed += 1

    return {
        "raw_prob": round(raw_prob, 4),
        "raw_label": raw_label,
        "probs": probs,
        "meta": meta,
        "decision": decision,
    }


async def _dispatch_anomaly(
    session_id: str,
    violation_type: str,
    confidence: float,
    frame_bytes: bytes,
    meta: Dict[str, Any],
) -> None:
    payload = {
        "session_id": int(session_id) if session_id.isdigit() else session_id,
        "violation_type": violation_type,
        "confidence_score": confidence,
        "snapshot_base64": base64.b64encode(frame_bytes).decode("ascii"),
        "metadata": meta,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }

    if http_client is not None:
        try:
            await http_client.post(
                f"{settings.api_server_url.rstrip('/')}/api/v1/proctoring/internal/ai-event",
                json=payload,
                headers={"X-Internal-Secret": settings.internal_webhook_secret},
            )
        except Exception as exc:
            logger.error("Gagal kirim webhook ke api-server: %s", exc)

    if redis_client is not None:
        try:
            pub_payload = {k: v for k, v in payload.items() if k != "snapshot_base64"}
            await redis_client.publish("proctoring:alerts", json.dumps(pub_payload))
        except Exception as exc:
            logger.warning("Gagal publish ke Redis: %s", exc)


@app.get("/health")
@app.get("/ai/health")
async def health():
    return {
        "status": "ok",
        "model_backend": model_wrapper.backend,
        "fusion_weights": {"w_vis": model_wrapper.w_vis, "w_aud": model_wrapper.w_aud},
        "threshold": model_wrapper.threshold,
        "active_sessions": session_store.active_count(),
    }


@app.websocket("/ws/inference/{session_id}")
async def ws_inference(websocket: WebSocket, session_id: str):
    await websocket.accept()
    active_thr = model_wrapper.threshold if model_wrapper.backend != "fallback" else settings.anomaly_prob_threshold
    state = session_store.get_or_create(session_id, prob_threshold=active_thr)
    logger.info("WS Inference tersambung untuk session_id=%s (backend=%s)", session_id, model_wrapper.backend)
    stop_event = asyncio.Event()

    async def inference_worker():
        while not stop_event.is_set():
            await state.frame_event.wait()
            if stop_event.is_set():
                break
            frame_bytes, audio_window = state.pop_latest_payload()
            if not frame_bytes:
                continue

            result = await run_in_threadpool(_process_frame_sync, frame_bytes, audio_window, state)
            if result is None:
                continue

            decision = result["decision"]
            alert_sent = False
            if decision.is_anomaly and state.can_emit_alert():
                alert_sent = True
                asyncio.create_task(
                    _dispatch_anomaly(
                        session_id=session_id,
                        violation_type=decision.violation_type,
                        confidence=decision.smoothed_confidence,
                        frame_bytes=frame_bytes,
                        meta={**result["meta"], **result["probs"], "backend": model_wrapper.backend},
                    )
                )

            try:
                await websocket.send_json({
                    "status": "anomaly" if decision.is_anomaly else "normal",
                    "violation_type": decision.violation_type,
                    "confidence": decision.smoothed_confidence,
                    "p_vis": result["probs"]["p_vis"],
                    "p_aud": result["probs"]["p_aud"],
                    "model_backend": model_wrapper.backend,
                    "face_count": result["meta"]["face_count"],
                    "alert_dispatched": alert_sent,
                    "frames_processed": state.frames_processed,
                    "frames_dropped": state.frames_dropped,
                })
            except Exception:
                break

    worker_task = asyncio.create_task(inference_worker())
    try:
        while True:
            message = await websocket.receive()
            if message["type"] == "websocket.disconnect":
                break

            frame_bytes: Optional[bytes] = None
            pcm_bytes: Optional[bytes] = None

            if message.get("bytes") is not None:
                frame_bytes = message["bytes"]
            elif message.get("text") is not None:
                text = message["text"]
                try:
                    parsed = json.loads(text)
                    b64_img = parsed.get("frame", "")
                    if "," in b64_img:
                        b64_img = b64_img.split(",", 1)[1]
                    if b64_img:
                        frame_bytes = base64.b64decode(b64_img)
                    b64_aud = parsed.get("audio_pcm16")
                    if b64_aud:
                        pcm_bytes = base64.b64decode(b64_aud)
                except Exception:
                    if text.startswith("data:image"):
                        text = text.split(",", 1)[1]
                    frame_bytes = base64.b64decode(text)

            if frame_bytes:
                state.push_latest_frame(frame_bytes, pcm_bytes)
    except WebSocketDisconnect:
        pass
    finally:
        stop_event.set()
        state.frame_event.set()
        worker_task.cancel()
        session_store.remove(session_id)
        logger.info("WS Inference ditutup untuk session_id=%s", session_id)
