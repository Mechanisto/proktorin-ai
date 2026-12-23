"use client";

import { useEffect, useRef, useState } from "react";
import { getAiWsUrl } from "@/lib/api";

export interface AIStatus {
  connected: boolean;
  status: "normal" | "anomaly" | "idle";
  violationType: string;
  confidence: number;
  pVis: number;
  pAud: number;
  modelBackend: string;
  faceCount: number;
  framesProcessed: number;
}

function encodeFloat32ToBase64Pcm16(samples: Float32Array): string {
  const int16 = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(int16.buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * 2 FPS Multimodal WebSocket Pipeline (CG-IWBP: ResNet-34 + Audio DWT):
 * Setiap 500 ms menangkap:
 *  - Frame webcam 320x240 JPEG (0.65)
 *  - Potongan audio mikrofon 0.5 detik (16 kHz PCM16)
 * lalu mengirim keduanya dalam satu payload JSON ke ai-inference-service.
 */
export function useProctorSocket(
  sessionId: number | null,
  videoRef: React.RefObject<HTMLVideoElement | null>,
  enabled: boolean,
  stream?: MediaStream | null
) {
  const [aiStatus, setAiStatus] = useState<AIStatus>({
    connected: false,
    status: "idle",
    violationType: "NORMAL",
    confidence: 0,
    pVis: 0,
    pAud: 0,
    modelBackend: "loading",
    faceCount: 1,
    framesProcessed: 0,
  });

  const wsRef = useRef<WebSocket | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioChunksRef = useRef<Float32Array[]>([]);

  // Kumpulkan sampel audio 16 kHz dari mikrofon peserta
  useEffect(() => {
    if (!enabled || !stream || stream.getAudioTracks().length === 0) return;

    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;

    const ctx = new AudioCtx({ sampleRate: 16000 });
    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(4096, 1, 1);

    processor.onaudioprocess = (e) => {
      const input = e.inputBuffer.getChannelData(0);
      audioChunksRef.current.push(new Float32Array(input));
      if (audioChunksRef.current.length > 8) {
        audioChunksRef.current.shift();
      }
    };

    source.connect(processor);
    processor.connect(ctx.destination);

    return () => {
      processor.disconnect();
      source.disconnect();
      ctx.close().catch(() => {});
      audioChunksRef.current = [];
    };
  }, [enabled, stream]);

  useEffect(() => {
    if (!enabled || !sessionId) return;

    if (!canvasRef.current) {
      const c = document.createElement("canvas");
      c.width = 320;
      c.height = 240;
      canvasRef.current = c;
    }

    const ws = new WebSocket(`${getAiWsUrl()}/ws/inference/${sessionId}`);
    wsRef.current = ws;

    ws.onopen = () => {
      setAiStatus((prev) => ({ ...prev, connected: true }));
    };

    ws.onmessage = (evt) => {
      try {
        const data = JSON.parse(evt.data);
        setAiStatus({
          connected: true,
          status: data.status === "anomaly" ? "anomaly" : "normal",
          violationType: data.violation_type || "NORMAL",
          confidence: Number(data.confidence || 0),
          pVis: Number(data.p_vis || 0),
          pAud: Number(data.p_aud || 0),
          modelBackend: data.model_backend || "fallback",
          faceCount: Number(data.face_count ?? 1),
          framesProcessed: Number(data.frames_processed || 0),
        });
      } catch {
        // ignore
      }
    };

    ws.onclose = () => {
      setAiStatus((prev) => ({ ...prev, connected: false }));
    };

    const intervalId = window.setInterval(() => {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (!video || !canvas || video.readyState < 2) return;
      if (ws.readyState !== WebSocket.OPEN) return;

      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, 320, 240);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.65);

      let audioPcm16: string | null = null;
      if (audioChunksRef.current.length > 0) {
        const chunks = audioChunksRef.current.splice(0);
        const totalLen = chunks.reduce((acc, a) => acc + a.length, 0);
        const merged = new Float32Array(totalLen);
        let offset = 0;
        for (const ch of chunks) {
          merged.set(ch, offset);
          offset += ch.length;
        }
        audioPcm16 = encodeFloat32ToBase64Pcm16(merged);
      }

      ws.send(JSON.stringify({ frame: dataUrl, audio_pcm16: audioPcm16 }));
    }, 500); // 2 FPS

    return () => {
      window.clearInterval(intervalId);
      ws.close();
      wsRef.current = null;
    };
  }, [enabled, sessionId, videoRef]);

  return aiStatus;
}
