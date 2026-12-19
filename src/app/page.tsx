"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Calendar,
  CheckCircle2,
  Clock,
  Database,
  ExternalLink,
  History,
  Loader2,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  RefreshCw,
  Stethoscope,
  Terminal,
  Trash2,
  Wrench,
} from "lucide-react";
import {
  GeminiLiveVoiceClient,
  type ToolActivity,
  type TranscriptEntry,
  type VoiceState,
} from "@/lib/live-client";

interface Doctor {
  id: number;
  name: string;
  specialty: string;
  available_days: string;
  slot_duration_min: number;
}

interface Appointment {
  id: number;
  patient_name: string;
  patient_phone: string;
  doctor_id: number;
  doctor_name: string;
  specialty: string;
  appointment_date: string;
  time_slot: string;
  reason: string;
  status: string;
}

interface CallLog {
  id: number;
  duration_sec: number;
  transcript: string;
  summary: string;
  is_emergency: boolean;
  appointment_id: number | null;
  created_at: string;
}

interface HealthStatus {
  status: string;
  backend?: string;
  live_model?: string;
  has_gemini_key?: boolean;
  has_database_url?: boolean;
}

export default function HomePage() {
  const clientRef = useRef<GeminiLiveVoiceClient | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);

  const [voiceState, setVoiceState] = useState<VoiceState>("idle");
  const [muted, setMuted] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [callSeconds, setCallSeconds] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [emergencyMsg, setEmergencyMsg] = useState<string | null>(null);

  const [transcripts, setTranscripts] = useState<TranscriptEntry[]>([]);
  const [tools, setTools] = useState<ToolActivity[]>([]);

  const [health, setHealth] = useState<HealthStatus>({ status: "checking" });
  const [activeTab, setActiveTab] = useState<"appointments" | "doctors" | "calls">("appointments");
  const [doctors, setDoctors] = useState<Doctor[]>([]);
  const [appointments, setAppointments] = useState<Appointment[]>([]);
  const [calls, setCalls] = useState<CallLog[]>([]);
  const [loadingDb, setLoadingDb] = useState(false);
  const [dbError, setDbError] = useState<string | null>(null);

  const loadClinicData = useCallback(async () => {
    setLoadingDb(true);
    setDbError(null);
    try {
      const [docRes, apptRes, callRes] = await Promise.all([
        fetch("/api/py/doctors"),
        fetch("/api/py/appointments"),
        fetch("/api/py/calls"),
      ]);
      const [docJson, apptJson, callJson] = await Promise.all([
        docRes.json(),
        apptRes.json(),
        callRes.json(),
      ]);

      if (!docRes.ok) throw new Error(docJson.detail || "Could not load doctors");
      if (!apptRes.ok) throw new Error(apptJson.detail || "Could not load appointments");
      if (!callRes.ok) throw new Error(callJson.detail || "Could not load call logs");

      setDoctors(docJson.doctors || []);
      setAppointments(apptJson.appointments || []);
      setCalls(callJson.calls || []);
    } catch (err) {
      setDbError(err instanceof Error ? err.message : "Database unavailable");
    } finally {
      setLoadingDb(false);
    }
  }, []);

  useEffect(() => {
    fetch("/api/py/health")
      .then((r) => r.json())
      .then((data) => setHealth(data))
      .catch(() => setHealth({ status: "offline" }));
    loadClinicData();
  }, [loadClinicData]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [transcripts]);

  useEffect(() => {
    if (voiceState !== "listening" && voiceState !== "speaking") return;
    const timer = setInterval(() => {
      setCallSeconds((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [voiceState]);

  useEffect(() => {
    return () => {
      clientRef.current?.disconnect();
    };
  }, []);

  const formatDuration = (sec: number) => {
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  };

  const handleStartCall = async () => {
    setErrorMsg(null);
    setEmergencyMsg(null);
    setTranscripts([]);
    setTools([]);
    setCallSeconds(0);
    setMuted(false);

    const client = new GeminiLiveVoiceClient({
      onStateChange: (state) => setVoiceState(state),
      onTranscript: (entry) => setTranscripts((prev) => [...prev, entry]),
      onToolActivity: (activity) =>
        setTools((prev) => {
          const exists = prev.findIndex((t) => t.id === activity.id);
          if (exists >= 0) {
            const copy = [...prev];
            copy[exists] = activity;
            return copy;
          }
          return [activity, ...prev];
        }),
      onAudioLevel: (lvl) => setAudioLevel(lvl),
      onEmergency: (summary) => setEmergencyMsg(summary),
      onAppointmentChanged: () => loadClinicData(),
      onError: (msg) => setErrorMsg(msg),
    });

    clientRef.current = client;
    await client.connect();
  };

  const handleEndCall = async () => {
    const client = clientRef.current;
    if (!client) return;

    const duration = client.getCallDurationSec();
    const transcript = client.getFormattedTranscript();
    const isEmergency = client.getEmergencyFlag();
    const appointmentId = client.getLastAppointmentId();

    client.disconnect();
    clientRef.current = null;
    setVoiceState("idle");

    if (duration > 0 || transcript.length > 0) {
      const summary = isEmergency
        ? "Emergency red-flag symptoms detected during call"
        : appointmentId
        ? `Voice booking completed (Appointment #${appointmentId})`
        : "General clinic inquiry";

      try {
        await fetch("/api/py/calls", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            duration_sec: duration,
            transcript,
            summary,
            is_emergency: isEmergency,
            appointment_id: appointmentId,
          }),
        });
        loadClinicData();
      } catch {
        // Non-blocking save error
      }
    }
  };

  const handleToggleMute = () => {
    const next = !muted;
    setMuted(next);
    clientRef.current?.setMuted(next);
  };

  const handleCancelAppointment = async (id: number) => {
    try {
      const res = await fetch(`/api/py/appointments/${id}`, { method: "DELETE" });
      if (res.ok) loadClinicData();
    } catch {
      // Ignore transient error
    }
  };

  const isCallActive =
    voiceState === "connecting" ||
    voiceState === "listening" ||
    voiceState === "speaking";

  const orbScale =
    voiceState === "listening"
      ? 1 + audioLevel * 0.25
      : voiceState === "speaking"
      ? 1.08
      : 1;

  const orbColors =
    emergencyMsg
      ? "from-rose-500 to-red-700 shadow-rose-500/40"
      : voiceState === "speaking"
      ? "from-cyan-400 to-blue-600 shadow-cyan-500/40"
      : voiceState === "listening"
      ? "from-emerald-400 to-teal-600 shadow-emerald-500/40"
      : voiceState === "connecting"
      ? "from-amber-400 to-orange-500 shadow-amber-500/30"
      : voiceState === "error"
      ? "from-rose-600 to-slate-800 shadow-rose-500/20"
      : "from-indigo-500 to-violet-700 shadow-indigo-500/30";

  const stateLabel =
    voiceState === "idle"
      ? "Ready to Call"
      : voiceState === "connecting"
      ? "Connecting to Gemini Live..."
      : voiceState === "listening"
      ? muted
        ? "Muted — Listening Paused"
        : "Listening..."
      : voiceState === "speaking"
      ? "Maya is Speaking..."
      : "Connection Error";

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      {/* Top Navbar */}
      <header className="border-b border-slate-800/80 bg-slate-950/90 backdrop-blur sticky top-0 z-20">
        <div className="max-w-6xl mx-auto px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-indigo-500 to-cyan-500 flex items-center justify-center shadow-lg shadow-indigo-500/20">
              <Activity className="w-5 h-5 text-white" />
            </div>
            <div>
              <h1 className="text-base font-bold tracking-tight text-white flex items-center gap-2">
                MediFlow AI
                <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
                  Live Voice Agent
                </span>
              </h1>
              <p className="text-xs text-slate-400">
                {health.live_model || "gemini-4-live"} (WebSocket) • FastAPI • Neon Postgres
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 text-xs">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-900 border border-slate-800 text-slate-300">
              <span
                className={`w-2 h-2 rounded-full ${
                  health.status === "healthy"
                    ? "bg-emerald-400 animate-pulse"
                    : "bg-rose-400"
                }`}
              />
              FastAPI: {health.status === "healthy" ? "Online" : health.status}
            </span>
            <span className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-900 border border-slate-800 text-slate-300">
              <Database className="w-3.5 h-3.5 text-cyan-400" />
              Neon: {health.has_database_url ? "Connected" : "Unset"}
            </span>
            <a
              href="/api/py/docs"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-300 border border-indigo-500/30 transition"
            >
              API Docs <ExternalLink className="w-3 h-3" />
            </a>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-6xl w-full mx-auto px-5 py-6 flex flex-col gap-6">
        {/* Emergency Clinical Banner */}
        {emergencyMsg && (
          <div className="p-4 rounded-2xl bg-rose-950/70 border border-rose-500/60 flex items-start gap-3 shadow-lg shadow-rose-900/20">
            <AlertTriangle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
            <div className="text-sm">
              <p className="font-semibold text-rose-200">
                Clinical Emergency Guardrail Triggered
              </p>
              <p className="text-rose-300/90 mt-0.5">{emergencyMsg}</p>
              <p className="text-xs text-rose-400 mt-1">
                Routine booking halted. Caller advised to call emergency services (108 / 112 / 911).
              </p>
            </div>
          </div>
        )}

        {/* Error Alert */}
        {errorMsg && (
          <div className="p-3.5 rounded-xl bg-amber-950/50 border border-amber-500/40 text-amber-200 text-xs flex items-center justify-between gap-3">
            <span>{errorMsg}</span>
            <button
              onClick={() => setErrorMsg(null)}
              className="text-amber-300 hover:text-white underline cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Main Voice Console Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Left: Interactive Voice Orb */}
          <section className="lg:col-span-5 rounded-3xl border border-slate-800 bg-gradient-to-b from-slate-900/90 to-slate-950 p-6 flex flex-col items-center justify-between gap-6">
            <div className="text-center">
              <h2 className="text-lg font-semibold text-white">
                Talk to Maya — AI Receptionist
              </h2>
              <p className="text-xs text-slate-400 mt-1">
                Real-time speech-to-speech with live database tool calling
              </p>
            </div>

            {/* Animated Orb */}
            <div className="relative flex items-center justify-center w-48 h-48 my-2">
              {isCallActive && (
                <div
                  className={`absolute inset-0 rounded-full bg-gradient-to-br ${orbColors} opacity-20 blur-2xl animate-orb-pulse`}
                />
              )}
              <div
                style={{ transform: `scale(${orbScale})` }}
                className={`relative w-36 h-36 rounded-full bg-gradient-to-br ${orbColors} shadow-2xl flex items-center justify-center transition-transform duration-150`}
              >
                {voiceState === "connecting" ? (
                  <Loader2 className="w-12 h-12 text-white animate-spin" />
                ) : voiceState === "speaking" ? (
                  <Activity className="w-12 h-12 text-white animate-pulse" />
                ) : isCallActive ? (
                  muted ? (
                    <MicOff className="w-12 h-12 text-white/90" />
                  ) : (
                    <Mic className="w-12 h-12 text-white" />
                  )
                ) : (
                  <Phone className="w-11 h-11 text-white" />
                )}
              </div>
            </div>

            {/* Status & Timer */}
            <div className="text-center space-y-1">
              <p className="text-sm font-medium text-white">{stateLabel}</p>
              <p className="text-xs font-mono text-slate-400">
                {formatDuration(callSeconds)}
              </p>
            </div>

            {/* Controls */}
            <div className="flex items-center gap-3 w-full justify-center">
              {!isCallActive ? (
                <button
                  onClick={handleStartCall}
                  className="inline-flex items-center gap-2 px-6 py-3 rounded-2xl bg-indigo-600 hover:bg-indigo-500 text-white font-semibold text-sm shadow-lg shadow-indigo-600/30 transition cursor-pointer"
                >
                  <Phone className="w-4 h-4" />
                  Start Voice Call
                </button>
              ) : (
                <>
                  <button
                    onClick={handleToggleMute}
                    className={`inline-flex items-center gap-2 px-4 py-3 rounded-2xl text-sm font-medium border transition cursor-pointer ${
                      muted
                        ? "bg-amber-500/20 border-amber-500/40 text-amber-200"
                        : "bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-100"
                    }`}
                  >
                    {muted ? (
                      <>
                        <MicOff className="w-4 h-4" /> Unmute
                      </>
                    ) : (
                      <>
                        <Mic className="w-4 h-4" /> Mute
                      </>
                    )}
                  </button>
                  <button
                    onClick={handleEndCall}
                    className="inline-flex items-center gap-2 px-6 py-3 rounded-2xl bg-rose-600 hover:bg-rose-500 text-white font-semibold text-sm shadow-lg shadow-rose-600/30 transition cursor-pointer"
                  >
                    <PhoneOff className="w-4 h-4" />
                    End Call
                  </button>
                </>
              )}
            </div>

            {/* Example Prompts */}
            <div className="w-full pt-4 border-t border-slate-800/80 space-y-2">
              <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500 text-center">
                Try saying during a call
              </p>
              <div className="flex flex-wrap justify-center gap-1.5 text-[11px]">
                {[
                  "Which doctors are available?",
                  "Book cardiology tomorrow at 10 AM",
                  "I have severe chest pain",
                ].map((sample) => (
                  <span
                    key={sample}
                    className="px-2.5 py-1 rounded-full bg-slate-900 border border-slate-800 text-slate-300"
                  >
                    “{sample}”
                  </span>
                ))}
              </div>
            </div>
          </section>

          {/* Right: Live Transcript + Live Tool Call Inspector */}
          <div className="lg:col-span-7 flex flex-col gap-5">
            {/* Live Transcript */}
            <section className="rounded-3xl border border-slate-800 bg-slate-900/60 p-5 flex flex-col h-72">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Terminal className="w-4 h-4 text-cyan-400" />
                  Live Conversation Transcript
                </h3>
                <span className="text-[11px] text-slate-500">
                  {transcripts.length} messages
                </span>
              </div>

              <div className="flex-1 overflow-y-auto space-y-2.5 pr-1">
                {transcripts.length === 0 ? (
                  <div className="h-full flex items-center justify-center text-xs text-slate-500 text-center px-6">
                    Click <strong className="text-slate-300 mx-1">Start Voice Call</strong> and speak naturally. Both your voice and Maya’s replies appear here in real time.
                  </div>
                ) : (
                  transcripts.map((t) => (
                    <div
                      key={t.id}
                      className={`text-xs rounded-xl px-3.5 py-2.5 leading-relaxed ${
                        t.role === "user"
                          ? "bg-indigo-600/20 border border-indigo-500/30 text-indigo-100 ml-8"
                          : t.role === "assistant"
                          ? "bg-slate-800/90 border border-slate-700/70 text-slate-100 mr-8"
                          : "bg-slate-950/60 border border-slate-800 text-slate-400 text-center"
                      }`}
                    >
                      <div className="flex items-center justify-between text-[10px] opacity-60 mb-1">
                        <span className="font-semibold uppercase">
                          {t.role === "user"
                            ? "Caller"
                            : t.role === "assistant"
                            ? "Maya (AI)"
                            : "System"}
                        </span>
                        <span>{t.timestamp}</span>
                      </div>
                      <p>{t.text}</p>
                    </div>
                  ))
                )}
                <div ref={transcriptEndRef} />
              </div>
            </section>

            {/* Real-Time Tool Calls */}
            <section className="rounded-3xl border border-slate-800 bg-slate-900/60 p-5 flex flex-col h-56">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Wrench className="w-4 h-4 text-emerald-400" />
                  Live FastAPI Tool Calls
                </h3>
                <span className="text-[11px] text-slate-500">
                  Real-time DB execution
                </span>
              </div>

              <div className="flex-1 overflow-y-auto space-y-2 pr-1">
                {tools.length === 0 ? (
                  <div className="h-full flex items-center justify-center text-xs text-slate-500">
                    When Maya checks slots or books an appointment, live tool calls appear here.
                  </div>
                ) : (
                  tools.map((tool) => (
                    <div
                      key={tool.id}
                      className="rounded-xl bg-slate-950/80 border border-slate-800 px-3 py-2 text-[11px] flex items-start justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 font-mono">
                          <span className="text-emerald-400 font-semibold">
                            {tool.name}
                          </span>
                          <span className="text-slate-500">{tool.timestamp}</span>
                        </div>
                        <p className="text-slate-400 font-mono truncate mt-0.5">
                          args: {JSON.stringify(tool.args)}
                        </p>
                      </div>
                      <span
                        className={`shrink-0 px-2 py-0.5 rounded-full text-[10px] font-medium ${
                          tool.status === "done"
                            ? "bg-emerald-500/15 text-emerald-300"
                            : tool.status === "running"
                            ? "bg-amber-500/15 text-amber-300"
                            : "bg-rose-500/15 text-rose-300"
                        }`}
                      >
                        {tool.status}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>
        </div>

        {/* Bottom: Live Neon Postgres Clinic Data */}
        <section className="rounded-3xl border border-slate-800 bg-slate-900/60 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div className="flex items-center gap-1.5 bg-slate-950 p-1 rounded-xl border border-slate-800">
              <button
                onClick={() => setActiveTab("appointments")}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                  activeTab === "appointments"
                    ? "bg-indigo-600 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Calendar className="w-3.5 h-3.5" />
                Appointments ({appointments.length})
              </button>
              <button
                onClick={() => setActiveTab("doctors")}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                  activeTab === "doctors"
                    ? "bg-indigo-600 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Stethoscope className="w-3.5 h-3.5" />
                Doctors ({doctors.length})
              </button>
              <button
                onClick={() => setActiveTab("calls")}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                  activeTab === "calls"
                    ? "bg-indigo-600 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <History className="w-3.5 h-3.5" />
                Call Logs ({calls.length})
              </button>
            </div>

            <button
              onClick={loadClinicData}
              disabled={loadingDb}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 border border-slate-700 transition cursor-pointer disabled:opacity-50"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${loadingDb ? "animate-spin" : ""}`}
              />
              Refresh DB
            </button>
          </div>

          {dbError ? (
            <div className="p-4 rounded-xl bg-rose-950/40 border border-rose-500/30 text-xs text-rose-300">
              {dbError}
            </div>
          ) : activeTab === "appointments" ? (
            appointments.length === 0 ? (
              <p className="text-xs text-slate-500 py-6 text-center">
                No appointments yet. Start a voice call and ask Maya to book one!
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="text-slate-400 border-b border-slate-800">
                    <tr>
                      <th className="py-2.5 pr-4">ID</th>
                      <th className="py-2.5 pr-4">Patient</th>
                      <th className="py-2.5 pr-4">Doctor</th>
                      <th className="py-2.5 pr-4">Date & Time</th>
                      <th className="py-2.5 pr-4">Reason</th>
                      <th className="py-2.5 pr-4">Status</th>
                      <th className="py-2.5 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {appointments.map((a) => (
                      <tr key={a.id} className="hover:bg-slate-800/30">
                        <td className="py-2.5 pr-4 font-mono text-slate-400">
                          #{a.id}
                        </td>
                        <td className="py-2.5 pr-4">
                          <div className="font-medium text-white">
                            {a.patient_name}
                          </div>
                          <div className="text-[11px] text-slate-500">
                            {a.patient_phone}
                          </div>
                        </td>
                        <td className="py-2.5 pr-4">
                          <div className="text-slate-200">{a.doctor_name}</div>
                          <div className="text-[11px] text-slate-500">
                            {a.specialty}
                          </div>
                        </td>
                        <td className="py-2.5 pr-4 font-mono text-slate-300">
                          {a.appointment_date} • {a.time_slot}
                        </td>
                        <td className="py-2.5 pr-4 text-slate-300">
                          {a.reason}
                        </td>
                        <td className="py-2.5 pr-4">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium ${
                              a.status === "CONFIRMED"
                                ? "bg-emerald-500/15 text-emerald-300"
                                : "bg-slate-700/60 text-slate-400"
                            }`}
                          >
                            {a.status === "CONFIRMED" && (
                              <CheckCircle2 className="w-3 h-3" />
                            )}
                            {a.status}
                          </span>
                        </td>
                        <td className="py-2.5 text-right">
                          {a.status === "CONFIRMED" && (
                            <button
                              onClick={() => handleCancelAppointment(a.id)}
                              className="inline-flex items-center gap-1 text-rose-400 hover:text-rose-300 text-[11px] cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" /> Cancel
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : activeTab === "doctors" ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {doctors.map((d) => (
                <div
                  key={d.id}
                  className="p-4 rounded-2xl bg-slate-950/70 border border-slate-800"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold text-white">
                      {d.name}
                    </span>
                    <span className="text-[10px] font-mono text-slate-500">
                      ID #{d.id}
                    </span>
                  </div>
                  <p className="text-xs text-indigo-300 mt-1">{d.specialty}</p>
                  <p className="text-[11px] text-slate-400 mt-2 flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 text-slate-500" />
                    {d.available_days} • {d.slot_duration_min} min slots
                  </p>
                </div>
              ))}
            </div>
          ) : calls.length === 0 ? (
            <p className="text-xs text-slate-500 py-6 text-center">
              No call logs recorded yet. Completed voice calls are saved automatically to Neon Postgres.
            </p>
          ) : (
            <div className="space-y-3">
              {calls.map((c) => (
                <div
                  key={c.id}
                  className={`p-4 rounded-2xl border ${
                    c.is_emergency
                      ? "bg-rose-950/30 border-rose-500/40"
                      : "bg-slate-950/70 border-slate-800"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-white flex items-center gap-2">
                      Call #{c.id} — {c.summary}
                      {c.is_emergency && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] bg-rose-500/20 text-rose-300">
                          EMERGENCY
                        </span>
                      )}
                    </span>
                    <span className="font-mono text-slate-400">
                      {formatDuration(c.duration_sec)}
                    </span>
                  </div>
                  {c.transcript && (
                    <pre className="mt-2 text-[11px] text-slate-400 whitespace-pre-wrap font-sans max-h-28 overflow-y-auto">
                      {c.transcript}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
