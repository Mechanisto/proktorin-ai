"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { getApiWsUrl, apiFetch } from "@/lib/api";
import { useAuthStore } from "@/store/authStore";
import { useProctorSocket } from "@/hooks/useProctorSocket";
import { useTabSwitch } from "@/hooks/useTabSwitch";
import { useFullscreen } from "@/hooks/useFullscreen";
import { useChunkedRecorder } from "@/hooks/useChunkedRecorder";
import ExamLock from "@/components/ExamLock";
import WebcamMonitor from "@/components/WebcamMonitor";
import { Clock, Maximize, MessageSquare, Send, ShieldAlert, PauseCircle } from "lucide-react";

export default function ExamRoomPage() {
  const { id } = useParams();
  const router = useRouter();
  const { user, hydrate } = useAuthStore();

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const studentWsRef = useRef<WebSocket | null>(null);

  const [stream, setStream] = useState<MediaStream | null>(null);
  const [sessionId, setSessionId] = useState<number | null>(null);
  const [exam, setExam] = useState<any>(null);
  const [questions, setQuestions] = useState<any[]>([]);
  const [currentIdx, setCurrentIdx] = useState(0);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [secondsLeft, setSecondsLeft] = useState(3600);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [isPaused, setIsPaused] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatMessages, setChatMessages] = useState<Array<{ sender: string; message: string }>>([]);
  const [chatInput, setChatInput] = useState("");

  const addWarning = useCallback((msg: string) => {
    setWarnings((prev) => [`[${new Date().toLocaleTimeString()}] ${msg}`, ...prev].slice(0, 6));
  }, []);

  useEffect(() => {
    hydrate();
    Promise.all([
      apiFetch(`/api/v1/exams/${id}`),
      apiFetch(`/api/v1/sessions/start/${id}`, { method: "POST" }),
    ]).then(([examData, sessData]) => {
      setExam(examData.exam);
      setQuestions(examData.questions || []);
      setSessionId(sessData.session_id);
      setAnswers(sessData.saved_answers || {});
      setSecondsLeft((examData.exam?.duration || 60) * 60);
    });

    let activeStream: MediaStream | null = null;
    navigator.mediaDevices
      .getUserMedia({ video: { width: 320, height: 240 }, audio: true })
      .then((s) => {
        activeStream = s;
        setStream(s);
        if (videoRef.current) videoRef.current.srcObject = s;
      })
      .catch(() => addWarning("Kamera tidak aktif!"));

    return () => activeStream?.getTracks().forEach((t) => t.stop());
  }, [id, hydrate, addWarning]);

  // WebSocket komunikasi dua arah dengan pengawas (Warn / Pause / Terminate / Chat)
  useEffect(() => {
    if (!sessionId) return;
    const ws = new WebSocket(`${getApiWsUrl()}/ws/student/${sessionId}?exam_id=${id}`);
    studentWsRef.current = ws;
    ws.onmessage = (evt) => {
      try {
        const data = JSON.parse(evt.data);
        if (data.type === "WARN") {
          addWarning(`PERINGATAN PENGAWAS: ${data.message}`);
        } else if (data.type === "PAUSE") {
          setIsPaused(true);
          addWarning("Ujian dijeda sementara oleh pengawas.");
        } else if (data.type === "RESUME") {
          setIsPaused(false);
          addWarning("Ujian dilanjutkan kembali oleh pengawas.");
        } else if (data.type === "TERMINATE") {
          alert(`Sesi ujian dihentikan oleh pengawas: ${data.message || ""}`);
          router.push(`/exam/${id}/submitted`);
        } else if (data.type === "CHAT") {
          setChatMessages((m) => [...m, { sender: data.sender || "Proctor", message: data.message }]);
          setChatOpen(true);
        }
      } catch {
        // ignore
      }
    };
    return () => ws.close();
  }, [sessionId, id, router, addWarning]);

  // Countdown timer
  useEffect(() => {
    if (isPaused) return;
    const t = window.setInterval(() => {
      setSecondsLeft((s) => (s > 0 ? s - 1 : 0));
    }, 1000);
    return () => window.clearInterval(t);
  }, [isPaused]);

  const aiStatus = useProctorSocket(sessionId, videoRef, Boolean(sessionId && !isPaused), stream);
  useTabSwitch(sessionId, Boolean(sessionId && !isPaused), (t) => addWarning(`Pelanggaran Browser: ${t}`));
  const { isFullscreen, enterFullscreen } = useFullscreen(
    sessionId,
    Boolean(sessionId && !isPaused),
    (t) => addWarning(`Pelanggaran Layar: ${t}`)
  );
  const uploadedChunks = useChunkedRecorder(sessionId, stream, Boolean(sessionId && stream && !isPaused));

  const selectOption = async (questionId: number, option: string) => {
    if (!sessionId || isPaused) return;
    setAnswers((prev) => ({ ...prev, [questionId]: option }));
    await apiFetch(`/api/v1/sessions/${sessionId}/answer`, {
      method: "POST",
      body: JSON.stringify({ question_id: questionId, selected_option: option }),
    }).catch(() => {});
  };

  const handleSubmit = async () => {
    if (!sessionId) return;
    if (!confirm("Kumpulkan jawaban dan akhiri ujian sekarang?")) return;
    await apiFetch(`/api/v1/sessions/${sessionId}/submit`, { method: "POST" });
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    router.push(`/exam/${id}/submitted?session=${sessionId}`);
  };

  const sendChat = () => {
    if (!chatInput.trim() || !studentWsRef.current) return;
    const text = chatInput.trim();
    studentWsRef.current.send(
      JSON.stringify({ type: "CHAT", sender: user?.name || "Student", message: text })
    );
    setChatMessages((m) => [...m, { sender: "Saya", message: text }]);
    setChatInput("");
  };

  const q = questions[currentIdx];
  const mins = Math.floor(secondsLeft / 60);
  const secs = secondsLeft % 60;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 select-none">
      <ExamLock sessionId={sessionId} enabled={Boolean(sessionId && !isPaused)} onViolation={(t) => addWarning(`Diblokir: ${t}`)} />

      {/* Top Bar Lockdown */}
      <header className="h-16 px-6 border-b border-slate-800 bg-slate-900 flex items-center justify-between sticky top-0 z-30">
        <div>
          <h1 className="font-semibold text-white text-sm sm:text-base">{exam?.title || "Ruang Ujian"}</h1>
          <p className="text-xs text-slate-400">Mode Lockdown Aktif • Sesi #{sessionId || "..."}</p>
        </div>
        <div className="flex items-center gap-3">
          {!isFullscreen && (
            <button
              onClick={enterFullscreen}
              className="px-3 py-1.5 rounded-lg bg-amber-500/20 text-amber-300 border border-amber-500/40 text-xs flex items-center gap-1.5"
            >
              <Maximize className="w-3.5 h-3.5" /> Masuk Fullscreen
            </button>
          )}
          <div className="px-3 py-1.5 rounded-lg bg-slate-800 font-mono text-sm flex items-center gap-1.5 text-emerald-400">
            <Clock className="w-4 h-4" />
            {String(mins).padStart(2, "0")}:{String(secs).padStart(2, "0")}
          </div>
          <button
            onClick={() => setChatOpen((o) => !o)}
            className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200"
            title="Chat Pengawas"
          >
            <MessageSquare className="w-4 h-4" />
          </button>
          <button
            onClick={handleSubmit}
            className="px-4 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold text-xs"
          >
            Kumpulkan
          </button>
        </div>
      </header>

      {isPaused && (
        <div className="fixed inset-0 z-50 bg-slate-950/90 flex flex-col items-center justify-center gap-3">
          <PauseCircle className="w-14 h-14 text-amber-400" />
          <h2 className="text-xl font-bold text-white">Ujian Dijeda oleh Pengawas</h2>
          <p className="text-sm text-slate-400">Harap tunggu instruksi pengawas melalui chat.</p>
        </div>
      )}

      <main className="max-w-6xl mx-auto p-6 grid lg:grid-cols-4 gap-6 pb-40">
        {/* Area Soal */}
        <div className="lg:col-span-3 space-y-5">
          {warnings.length > 0 && (
            <div className="p-3 rounded-xl border border-rose-500/30 bg-rose-950/20 text-xs text-rose-300 space-y-1">
              <div className="font-semibold flex items-center gap-1.5">
                <ShieldAlert className="w-4 h-4" /> Notifikasi Pengawasan Terbaru
              </div>
              {warnings.slice(0, 2).map((w, i) => (
                <p key={i}>{w}</p>
              ))}
            </div>
          )}

          {q ? (
            <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-5">
              <div className="flex justify-between text-xs text-slate-400">
                <span>Soal {currentIdx + 1} dari {questions.length}</span>
                <span>Bobot: {q.points} poin</span>
              </div>
              <p className="text-base font-medium text-white leading-relaxed">{q.prompt}</p>
              <div className="space-y-3">
                {Object.entries(q.options as Record<string, string>).map(([key, text]) => {
                  const selected = answers[q.id] === key;
                  return (
                    <button
                      key={key}
                      onClick={() => selectOption(q.id, key)}
                      className={`w-full text-left p-4 rounded-xl border transition text-sm flex items-start gap-3 ${
                        selected
                          ? "border-emerald-500 bg-emerald-500/15 text-white"
                          : "border-slate-800 bg-slate-950 hover:border-slate-700 text-slate-300"
                      }`}
                    >
                      <span className="font-bold text-emerald-400">{key}.</span>
                      <span>{text}</span>
                    </button>
                  );
                })}
              </div>
              <div className="flex justify-between pt-4 border-t border-slate-800">
                <button
                  disabled={currentIdx === 0}
                  onClick={() => setCurrentIdx((i) => Math.max(0, i - 1))}
                  className="px-4 py-2 rounded-lg bg-slate-800 text-xs disabled:opacity-40"
                >
                  Sebelumnya
                </button>
                <button
                  disabled={currentIdx === questions.length - 1}
                  onClick={() => setCurrentIdx((i) => Math.min(questions.length - 1, i + 1))}
                  className="px-4 py-2 rounded-lg bg-emerald-500 text-slate-950 font-semibold text-xs disabled:opacity-40"
                >
                  Berikutnya
                </button>
              </div>
            </div>
          ) : (
            <div className="p-8 rounded-2xl border border-slate-800 bg-slate-900 text-slate-400">
              Memuat soal ujian...
            </div>
          )}
        </div>

        {/* Sidebar Navigasi Nomor Soal */}
        <aside className="space-y-4">
          <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4 space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">Navigasi Soal</h3>
            <div className="grid grid-cols-5 gap-2">
              {questions.map((item, idx) => (
                <button
                  key={item.id}
                  onClick={() => setCurrentIdx(idx)}
                  className={`h-9 rounded-lg text-xs font-semibold ${
                    idx === currentIdx
                      ? "bg-emerald-500 text-slate-950"
                      : answers[item.id]
                      ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                      : "bg-slate-800 text-slate-300"
                  }`}
                >
                  {idx + 1}
                </button>
              ))}
            </div>
          </div>

          {chatOpen && (
            <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4 flex flex-col h-72">
              <h3 className="text-xs font-semibold text-white mb-2">Chat Pengawas</h3>
              <div className="flex-1 overflow-y-auto space-y-2 text-xs mb-2">
                {chatMessages.map((m, i) => (
                  <div key={i} className="p-2 rounded bg-slate-950 border border-slate-800">
                    <span className="font-semibold text-emerald-400">{m.sender}: </span>
                    <span className="text-slate-200">{m.message}</span>
                  </div>
                ))}
              </div>
              <div className="flex gap-1.5">
                <input
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && sendChat()}
                  placeholder="Tulis pesan..."
                  className="flex-1 px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-xs"
                />
                <button onClick={sendChat} className="p-1.5 rounded bg-emerald-500 text-slate-950">
                  <Send className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}
        </aside>
      </main>

      <WebcamMonitor videoRef={videoRef} aiStatus={aiStatus} uploadedChunks={uploadedChunks} />
    </div>
  );
}
