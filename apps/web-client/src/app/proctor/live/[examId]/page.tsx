"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import Navbar from "@/components/Navbar";
import AlertFeed, { LiveAlertItem } from "@/components/AlertFeed";
import { getApiWsUrl, apiFetch } from "@/lib/api";
import { useAuthStore } from "@/store/authStore";
import { AlertOctagon, Pause, Play, XOctagon, MessageSquare, FileSearch } from "lucide-react";

export default function ProctorLivePage() {
  const { examId } = useParams();
  const { hydrate } = useAuthStore();
  const [sessions, setSessions] = useState<any[]>([]);
  const [alerts, setAlerts] = useState<LiveAlertItem[]>([]);
  const [highRiskOnly, setHighRiskOnly] = useState(false);

  const loadSessions = useCallback(() => {
    apiFetch<any[]>(`/api/v1/sessions/exam/${examId}/live`)
      .then(setSessions)
      .catch(() => {});
  }, [examId]);

  useEffect(() => {
    hydrate();
    loadSessions();
    const poll = window.setInterval(loadSessions, 8000);

    const ws = new WebSocket(`${getApiWsUrl()}/ws/proctor/${examId}`);
    ws.onmessage = (evt) => {
      try {
        const data = JSON.parse(evt.data);
        if (data.event === "VIOLATION_ALERT") {
          setAlerts((prev) => [data, ...prev].slice(0, 50));
          loadSessions();
        } else if (data.event === "SESSION_STARTED" || data.event === "SESSION_SUBMITTED") {
          loadSessions();
        } else if (data.event === "STUDENT_CHAT") {
          alert(`Chat dari ${data.sender} (Sesi #${data.session_id}): ${data.message}`);
        }
      } catch {
        // ignore
      }
    };

    return () => {
      window.clearInterval(poll);
      ws.close();
    };
  }, [examId, hydrate, loadSessions]);

  const sendAction = async (sessionId: number, action: string) => {
    let message = "";
    if (action === "WARN" || action === "CHAT") {
      const input = prompt(`Masukkan pesan ${action} untuk peserta Sesi #${sessionId}:`);
      if (!input) return;
      message = input;
    } else if (action === "TERMINATE") {
      if (!confirm(`Yakin hentikan paksa sesi #${sessionId}?`)) return;
      message = "Sesi dihentikan oleh pengawas karena pelanggaran berat.";
    }
    await apiFetch(`/api/v1/sessions/${sessionId}/action`, {
      method: "POST",
      body: JSON.stringify({ action, message }),
    });
    loadSessions();
  };

  const filtered = highRiskOnly ? sessions.filter((s) => s.integrity_score < 75) : sessions;

  return (
    <div className="min-h-screen">
      <Navbar />
      <main className="max-w-7xl mx-auto p-6 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-white">Live Monitoring Grid — Ujian #{examId}</h1>
            <p className="text-xs text-slate-400">
              Terhubung real-time via WebSocket • {sessions.length} peserta terdaftar
            </p>
          </div>
          <label className="flex items-center gap-2 text-xs bg-slate-900 border border-slate-800 px-3 py-2 rounded-lg cursor-pointer">
            <input
              type="checkbox"
              checked={highRiskOnly}
              onChange={(e) => setHighRiskOnly(e.target.checked)}
              className="accent-rose-500"
            />
            Filter High Risk (Integritas &lt; 75)
          </label>
        </div>

        <div className="grid lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 grid sm:grid-cols-2 gap-4 content-start">
            {filtered.length === 0 ? (
              <div className="sm:col-span-2 p-10 rounded-xl border border-slate-800 bg-slate-900 text-center text-sm text-slate-400">
                Belum ada peserta aktif di ujian ini.
              </div>
            ) : (
              filtered.map((s) => {
                const riskColor =
                  s.integrity_score < 60
                    ? "border-rose-500/60"
                    : s.integrity_score < 80
                    ? "border-amber-500/50"
                    : "border-slate-800";
                return (
                  <div key={s.id} className={`rounded-xl border ${riskColor} bg-slate-900 p-4 space-y-3`}>
                    <div className="flex items-center justify-between">
                      <div>
                        <h3 className="font-semibold text-sm text-white">{s.student_name}</h3>
                        <p className="text-[11px] text-slate-400">Sesi #{s.id} • {s.status}</p>
                      </div>
                      <div className="text-right">
                        <span
                          className={`text-sm font-bold ${
                            s.integrity_score < 70 ? "text-rose-400" : "text-emerald-400"
                          }`}
                        >
                          {s.integrity_score}
                        </span>
                        <p className="text-[10px] text-slate-400">Integritas</p>
                      </div>
                    </div>

                    <div className="h-32 rounded-lg bg-slate-950 border border-slate-800 overflow-hidden flex items-center justify-center">
                      {s.latest_snapshot ? (
                        <img src={s.latest_snapshot} alt="Snapshot" className="w-full h-full object-cover" />
                      ) : (
                        <span className="text-xs text-slate-500">Belum ada snapshot anomali</span>
                      )}
                    </div>

                    <div className="flex items-center justify-between text-[11px] text-slate-400">
                      <span>Pelanggaran: <strong className="text-white">{s.violation_count}</strong></span>
                      <span>Terakhir: {s.latest_violation || "-"}</span>
                    </div>

                    <div className="grid grid-cols-5 gap-1.5 pt-2 border-t border-slate-800">
                      <button
                        onClick={() => sendAction(s.id, "WARN")}
                        className="py-1.5 rounded bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 flex items-center justify-center"
                        title="Warn"
                      >
                        <AlertOctagon className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => sendAction(s.id, s.status === "paused" ? "RESUME" : "PAUSE")}
                        className="py-1.5 rounded bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 flex items-center justify-center"
                        title={s.status === "paused" ? "Resume" : "Pause"}
                      >
                        {s.status === "paused" ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
                      </button>
                      <button
                        onClick={() => sendAction(s.id, "TERMINATE")}
                        className="py-1.5 rounded bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 flex items-center justify-center"
                        title="Terminate"
                      >
                        <XOctagon className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => sendAction(s.id, "CHAT")}
                        className="py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center"
                        title="Chat"
                      >
                        <MessageSquare className="w-3.5 h-3.5" />
                      </button>
                      <Link
                        href={`/proctor/review/${s.id}`}
                        className="py-1.5 rounded bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 flex items-center justify-center"
                        title="Review Audit"
                      >
                        <FileSearch className="w-3.5 h-3.5" />
                      </Link>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <AlertFeed alerts={alerts} />
        </div>
      </main>
    </div>
  );
}
