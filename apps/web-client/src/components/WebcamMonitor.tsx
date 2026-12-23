"use client";

import { AIStatus } from "@/hooks/useProctorSocket";
import { Camera, AlertTriangle, CheckCircle2 } from "lucide-react";

interface WebcamMonitorProps {
  videoRef: React.RefObject<HTMLVideoElement>;
  aiStatus: AIStatus;
  uploadedChunks: number;
}

export default function WebcamMonitor({ videoRef, aiStatus, uploadedChunks }: WebcamMonitorProps) {
  return (
    <div className="fixed bottom-4 right-4 z-50 w-72 rounded-xl overflow-hidden border border-slate-700 bg-slate-900 shadow-2xl">
      <div className="relative bg-black aspect-video">
        <video ref={videoRef} autoPlay muted playsInline className="w-full h-full object-cover" />
        <div className="absolute top-2 left-2 flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium bg-slate-950/80 text-white">
          <span
            className={`w-2 h-2 rounded-full ${
              aiStatus.connected ? "bg-emerald-400 animate-pulse" : "bg-amber-400"
            }`}
          />
          {aiStatus.connected ? `2 FPS (${aiStatus.modelBackend})` : "Menyambung AI..."}
        </div>
      </div>

      <div className="p-2.5 text-xs space-y-1">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-1 text-slate-400">
            <Camera className="w-3.5 h-3.5" /> Status AI
          </span>
          {aiStatus.status === "anomaly" ? (
            <span className="flex items-center gap-1 text-rose-400 font-semibold">
              <AlertTriangle className="w-3.5 h-3.5" /> {aiStatus.violationType}
            </span>
          ) : (
            <span className="flex items-center gap-1 text-emerald-400 font-medium">
              <CheckCircle2 className="w-3.5 h-3.5" /> Normal ({aiStatus.faceCount} wajah)
            </span>
          )}
        </div>
        <div className="flex justify-between text-[11px] text-slate-400">
          <span>P(Vis): {(aiStatus.pVis * 100).toFixed(0)}%</span>
          <span>P(Aud): {(aiStatus.pAud * 100).toFixed(0)}%</span>
          <span>Chunks: {uploadedChunks}</span>
        </div>
      </div>
    </div>
  );
}
