"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  BookOpen,
  Calendar,
  CheckCircle2,
  Clock,
  Cpu,
  Database,
  DollarSign,
  ExternalLink,
  History,
  Loader2,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  Stethoscope,
  Terminal,
  Trash2,
  Webhook,
  Wrench,
  Zap,
} from "lucide-react";
import {
  GeminiLiveVoiceClient,
  type ToolActivity,
  type TranscriptEntry,
  type VoiceState,
} from "@/lib/live-client";

const MAX_DEMO_CALL_SECONDS = 180; // 3-minute safety cap for public demo quota protection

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
  intent?: string;
  urgency?: string;
  confidence?: number;
  needs_review?: boolean;
  review_status?: string;
  followup_message?: string;
  setup_latency_ms?: number;
  tool_calls_count?: number;
  est_cost_usd?: number;
  workflow_engine?: string;
  staff_note?: string;
  audit_notes?: string;
  agent_trace?: Array<{ agent: string; action: string }>;
  created_at: string;
}

interface PatientMemory {
  id: number;
  patient_phone: string;
  patient_name: string;
  preferred_doctor: string;
  preferences_note: string;
  last_summary: string;
  visit_count: number;
  updated_at: string;
}

interface KnowledgeDoc {
  id: number;
  title: string;
  category: string;
  content: string;
  similarity_score?: number;
  vector_score?: number;
  bm25_score?: number;
  rrf_score?: number;
}

interface WebhookSettings {
  target_url: string;
  signing_secret: string;
  enabled: boolean;
}

interface WebhookEvent {
  id: number;
  event_type: string;
  target_url: string;
  http_status: number;
  latency_ms: number;
  success: boolean;
  error_message: string;
  created_at: string;
}

interface Analytics {
  total_calls: number;
  emergency_calls: number;
  pending_hitl: number;
  avg_setup_latency_ms: number;
  total_est_cost_usd: number;
  total_tool_calls: number;
  confirmed_appointments: number;
  cancelled_appointments: number;
  kb_docs: number;
  total_webhooks: number;
  successful_webhooks: number;
  pgvector_enabled: boolean;
  langgraph_enabled: boolean;
}

interface HealthStatus {
  status: string;
  version?: string;
  live_model?: string;
  langgraph_enabled?: boolean;
  pgvector_enabled?: boolean;
  has_gemini_key?: boolean;
  has_database_url?: boolean;
}

type HubTab =
  | "appointments"
  | "hitl"
  | "knowledge"
  | "webhooks"
  | "memory"
  | "doctors"
  | "calls";

export default function HomePage() {
  const clientRef = useRef<GeminiLiveVoiceClient | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const endCallRef = useRef<() => void>(() => {});

  const [voiceState, setVoiceState] = useState<VoiceState>("idle");
  const [muted, setMuted] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [callSeconds, setCallSeconds] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [emergencyMsg, setEmergencyMsg] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const [transcripts, setTranscripts] = useState<TranscriptEntry[]>([]);
  const [tools, setTools] = useState<ToolActivity[]>([]);

  const [health, setHealth] = useState<HealthStatus>({ status: "checking" });
  const [analytics, setAnalytics] = useState<Analytics | null>(null);
  const [activeTab, setActiveTab] = useState<HubTab>("appointments");

  const [doctors, setDoctors] = useState<Doctor[]>([]);
  const [appointments, setAppointments] = useState<Appointment[]>([]);
  const [calls, setCalls] = useState<CallLog[]>([]);
  const [kbDocs, setKbDocs] = useState<KnowledgeDoc[]>([]);
  const [memories, setMemories] = useState<PatientMemory[]>([]);
  const [kbSearchQuery, setKbSearchQuery] = useState("");
  const [kbSearchMode, setKbSearchMode] = useState<"hybrid" | "vector" | "bm25">("hybrid");
  const [kbSearchResults, setKbSearchResults] = useState<KnowledgeDoc[] | null>(null);
  const [kbSearchMeta, setKbSearchMeta] = useState<string | null>(null);
  const [newDocTitle, setNewDocTitle] = useState("");
  const [newDocCategory, setNewDocCategory] = useState("Policies");
  const [newDocContent, setNewDocContent] = useState("");
  const [ingestFile, setIngestFile] = useState<File | null>(null);
  const [ingesting, setIngesting] = useState(false);

  const [whSettings, setWhSettings] = useState<WebhookSettings>({
    target_url: "",
    signing_secret: "",
    enabled: true,
  });
  const [whEvents, setWhEvents] = useState<WebhookEvent[]>([]);
  const [savingWh, setSavingWh] = useState(false);
  const [testingWh, setTestingWh] = useState(false);

  const [loadingDb, setLoadingDb] = useState(false);
  const [dbError, setDbError] = useState<string | null>(null);

  const flashNotice = (msg: string) => {
    setStatusNotice(msg);
    setTimeout(() => setStatusNotice(null), 4000);
  };

  const loadClinicData = useCallback(async () => {
    setLoadingDb(true);
    setDbError(null);
    try {
      const [docRes, apptRes, callRes, kbRes, whCfgRes, whEvtRes, anRes, memRes] =
        await Promise.all([
          fetch("/api/py/doctors"),
          fetch("/api/py/appointments"),
          fetch("/api/py/calls"),
          fetch("/api/py/knowledge"),
          fetch("/api/py/webhooks/settings"),
          fetch("/api/py/webhooks/events"),
          fetch("/api/py/analytics"),
          fetch("/api/py/memory"),
        ]);

      const [docJ, apptJ, callJ, kbJ, whCfgJ, whEvtJ, anJ, memJ] = await Promise.all([
        docRes.json(),
        apptRes.json(),
        callRes.json(),
        kbRes.json(),
        whCfgRes.json(),
        whEvtRes.json(),
        anRes.json(),
        memRes.json(),
      ]);

      if (!docRes.ok) throw new Error(docJ.detail || "Could not load doctors");
      if (!apptRes.ok) throw new Error(apptJ.detail || "Could not load appointments");

      setDoctors(docJ.doctors || []);
      setAppointments(apptJ.appointments || []);
      setCalls(callJ.calls || []);
      setKbDocs(kbJ.docs || []);
      setMemories(memJ.memories || []);
      if (whCfgJ.settings) setWhSettings(whCfgJ.settings);
      setWhEvents(whEvtJ.events || []);
      if (anRes.ok) setAnalytics(anJ);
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

  const handleEndCall = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;

    const duration = client.getCallDurationSec();
    const transcript = client.getFormattedTranscript();
    const isEmergency = client.getEmergencyFlag();
    const appointmentId = client.getLastAppointmentId();
    const setupLatencyMs = client.getSetupLatencyMs();
    const toolCallsCount = client.getToolCallsCount();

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
        const res = await fetch("/api/py/calls", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            duration_sec: duration,
            transcript,
            summary,
            is_emergency: isEmergency,
            appointment_id: appointmentId,
            setup_latency_ms: setupLatencyMs,
            tool_calls_count: toolCallsCount,
          }),
        });
        if (res.ok) {
          flashNotice("Call processed by LangGraph pipeline & saved to Neon Postgres.");
        }
        loadClinicData();
      } catch {
        // Non-blocking save error
      }
    }
  }, [loadClinicData]);

  useEffect(() => {
    endCallRef.current = handleEndCall;
  }, [handleEndCall]);

  useEffect(() => {
    if (voiceState !== "listening" && voiceState !== "speaking") return;
    const timer = setInterval(() => {
      setCallSeconds((prev) => {
        const next = prev + 1;
        if (next >= MAX_DEMO_CALL_SECONDS) {
          endCallRef.current();
          setErrorMsg("Demo call automatically ended after 3 minutes to protect API quota.");
        }
        return next;
      });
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

  const handleToggleMute = () => {
    const next = !muted;
    setMuted(next);
    clientRef.current?.setMuted(next);
  };

  const handleCancelAppointment = async (id: number) => {
    const res = await fetch(`/api/py/appointments/${id}`, { method: "DELETE" });
    if (res.ok) {
      flashNotice(`Appointment #${id} cancelled & webhook emitted.`);
      loadClinicData();
    }
  };

  const handleResolveCall = async (callId: number, status: "RESOLVED" | "ESCALATED") => {
    const res = await fetch(`/api/py/calls/${callId}/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        review_status: status,
        staff_note:
          status === "RESOLVED"
            ? "Reviewed and resolved by clinic staff."
            : "Escalated to on-call physician.",
      }),
    });
    if (res.ok) {
      flashNotice(`Call #${callId} marked ${status}.`);
      loadClinicData();
    }
  };

  const handleReprocessCall = async (callId: number) => {
    const res = await fetch(`/api/py/calls/${callId}/process`, { method: "POST" });
    if (res.ok) {
      flashNotice(`LangGraph pipeline re-ran for Call #${callId}.`);
      loadClinicData();
    }
  };

  const handleSearchKb = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!kbSearchQuery.trim()) return;
    const res = await fetch(
      `/api/py/knowledge/search?query=${encodeURIComponent(kbSearchQuery.trim())}&top_k=3&mode=${kbSearchMode}`
    );
    const json = await res.json();
    if (res.ok) {
      setKbSearchResults(json.results || []);
      setKbSearchMeta(`${json.engine} (${json.mode}) • ${json.latency_ms} ms`);
    }
  };

  const handleAddKbDoc = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newDocTitle.trim() || (!newDocContent.trim() && !ingestFile)) return;
    setIngesting(true);
    try {
      const form = new FormData();
      form.append("title", newDocTitle.trim());
      form.append("category", newDocCategory.trim() || "Uploaded Doc");
      if (ingestFile) {
        form.append("file", ingestFile);
      } else {
        form.append("text_content", newDocContent.trim());
      }
      const res = await fetch("/api/py/knowledge/ingest", { method: "POST", body: form });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || "Failed to ingest document");
      setNewDocTitle("");
      setNewDocContent("");
      setIngestFile(null);
      flashNotice(`Ingested ${json.chunks_created} chunk(s) into Neon pgvector.`);
      loadClinicData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Ingestion failed");
    } finally {
      setIngesting(false);
    }
  };

  const handleDeleteKbDoc = async (id: number) => {
    const res = await fetch(`/api/py/knowledge/${id}`, { method: "DELETE" });
    if (res.ok) {
      flashNotice("Knowledge document deleted.");
      loadClinicData();
    }
  };

  const handleSaveWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingWh(true);
    try {
      const res = await fetch("/api/py/webhooks/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(whSettings),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || "Failed to save webhook settings");
      if (json.settings) setWhSettings(json.settings);
      flashNotice("Webhook settings saved.");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not save webhook");
    } finally {
      setSavingWh(false);
    }
  };

  const handleTestWebhook = async () => {
    setTestingWh(true);
    try {
      const res = await fetch("/api/py/webhooks/test", { method: "POST" });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || "Webhook test failed");
      flashNotice(
        json.event?.success
          ? `Test webhook delivered (HTTP ${json.event.http_status} in ${json.event.latency_ms} ms)`
          : `Test webhook attempted (${json.event?.error_message || "failed"})`
      );
      loadClinicData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Webhook test error");
    } finally {
      setTestingWh(false);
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

  const orbColors = emergencyMsg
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

  const hitlCalls = calls.filter((c) => c.needs_review || c.review_status === "PENDING");
  const pendingHitlCount = calls.filter((c) => c.review_status === "PENDING").length;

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
                  v2.0 Voice + RAG + LangGraph
                </span>
              </h1>
              <p className="text-xs text-slate-400">
                {health.live_model || "gemini-4-live"} (WebSocket) • FastAPI • Neon pgvector • n8n Webhooks
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-900 border border-slate-800 text-slate-300">
              <span
                className={`w-2 h-2 rounded-full ${
                  health.status === "healthy" ? "bg-emerald-400 animate-pulse" : "bg-rose-400"
                }`}
              />
              API: {health.status === "healthy" ? "Online" : health.status}
            </span>
            <span className="hidden md:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-900 border border-slate-800 text-slate-300">
              <Database className="w-3.5 h-3.5 text-cyan-400" />
              {analytics?.pgvector_enabled ? "pgvector Ready" : "Neon DB"}
            </span>
            <span className="hidden md:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-900 border border-slate-800 text-slate-300">
              <Cpu className="w-3.5 h-3.5 text-violet-400" />
              {health.langgraph_enabled ? "Multi-Agent" : "Workflow"}
            </span>
            <a
              href="/api/py/mcp"
              target="_blank"
              rel="noreferrer"
              className="hidden sm:inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-slate-900 hover:bg-slate-800 text-emerald-300 border border-slate-800 transition"
            >
              MCP
            </a>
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

      <main className="flex-1 max-w-6xl w-full mx-auto px-5 py-6 flex flex-col gap-5">
        {/* Compact Observability KPI Strip */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-3.5 flex items-center gap-3">
            <div className="p-2 rounded-xl bg-cyan-500/10 text-cyan-400">
              <Zap className="w-4 h-4" />
            </div>
            <div>
              <p className="text-[11px] text-slate-400">Avg WS Setup</p>
              <p className="text-base font-bold font-mono text-white">
                {analytics?.avg_setup_latency_ms ? `${analytics.avg_setup_latency_ms} ms` : "—"}
              </p>
            </div>
          </div>
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-3.5 flex items-center gap-3">
            <div className="p-2 rounded-xl bg-indigo-500/10 text-indigo-400">
              <Phone className="w-4 h-4" />
            </div>
            <div>
              <p className="text-[11px] text-slate-400">Calls / Bookings</p>
              <p className="text-base font-bold font-mono text-white">
                {analytics?.total_calls ?? 0} / {analytics?.confirmed_appointments ?? 0}
              </p>
            </div>
          </div>
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-3.5 flex items-center gap-3">
            <div className="p-2 rounded-xl bg-rose-500/10 text-rose-400">
              <ShieldAlert className="w-4 h-4" />
            </div>
            <div>
              <p className="text-[11px] text-slate-400">HITL Pending</p>
              <p className="text-base font-bold font-mono text-white">
                {pendingHitlCount}{" "}
                <span className="text-[11px] font-normal text-slate-500">
                  ({analytics?.emergency_calls ?? 0} emerg)
                </span>
              </p>
            </div>
          </div>
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-3.5 flex items-center gap-3">
            <div className="p-2 rounded-xl bg-emerald-500/10 text-emerald-400">
              <DollarSign className="w-4 h-4" />
            </div>
            <div>
              <p className="text-[11px] text-slate-400">Est. Cost / KB Docs</p>
              <p className="text-base font-bold font-mono text-white">
                ${(analytics?.total_est_cost_usd ?? 0).toFixed(3)}{" "}
                <span className="text-[11px] font-normal text-slate-500">
                  ({analytics?.kb_docs ?? kbDocs.length} docs)
                </span>
              </p>
            </div>
          </div>
        </div>

        {/* Notifications */}
        {statusNotice && (
          <div className="p-3 rounded-xl bg-emerald-950/50 border border-emerald-500/40 text-emerald-200 text-xs flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{statusNotice}</span>
          </div>
        )}

        {emergencyMsg && (
          <div className="p-4 rounded-2xl bg-rose-950/70 border border-rose-500/60 flex items-start gap-3 shadow-lg shadow-rose-900/20">
            <AlertTriangle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
            <div className="text-sm">
              <p className="font-semibold text-rose-200">
                Clinical Emergency Guardrail Triggered
              </p>
              <p className="text-rose-300/90 mt-0.5">{emergencyMsg}</p>
              <p className="text-xs text-rose-400 mt-1">
                Routine booking halted. Caller routed to HITL Queue + emergency webhook event.
              </p>
            </div>
          </div>
        )}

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
          <section className="lg:col-span-5 rounded-3xl border border-slate-800 bg-gradient-to-b from-slate-900/90 to-slate-950 p-6 flex flex-col items-center justify-between gap-5">
            <div className="text-center">
              <h2 className="text-lg font-semibold text-white">
                Talk to Maya — AI Receptionist
              </h2>
              <p className="text-xs text-slate-400 mt-1">
                AudioWorklet 16 kHz PCM • Live RAG & Scheduling Tools
              </p>
            </div>

            <div className="relative flex items-center justify-center w-44 h-44">
              {isCallActive && (
                <div
                  className={`absolute inset-0 rounded-full bg-gradient-to-br ${orbColors} opacity-20 blur-2xl animate-orb-pulse`}
                />
              )}
              <div
                style={{ transform: `scale(${orbScale})` }}
                className={`relative w-32 h-32 rounded-full bg-gradient-to-br ${orbColors} shadow-2xl flex items-center justify-center transition-transform duration-150`}
              >
                {voiceState === "connecting" ? (
                  <Loader2 className="w-11 h-11 text-white animate-spin" />
                ) : voiceState === "speaking" ? (
                  <Activity className="w-11 h-11 text-white animate-pulse" />
                ) : isCallActive ? (
                  muted ? (
                    <MicOff className="w-11 h-11 text-white/90" />
                  ) : (
                    <Mic className="w-11 h-11 text-white" />
                  )
                ) : (
                  <Phone className="w-10 h-10 text-white" />
                )}
              </div>
            </div>

            <div className="text-center space-y-1">
              <p className="text-sm font-medium text-white">{stateLabel}</p>
              <p className="text-xs font-mono text-slate-400">
                {formatDuration(callSeconds)}
                {isCallActive && (
                  <span className="text-slate-600"> / 03:00 demo limit</span>
                )}
              </p>
            </div>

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

            <div className="w-full pt-4 border-t border-slate-800/80 space-y-2">
              <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500 text-center">
                Try saying during a call
              </p>
              <div className="flex flex-wrap justify-center gap-1.5 text-[11px]">
                {[
                  "Do you accept Star Health?",
                  "How to prep for an ECG?",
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

          {/* Right: Live Transcript + Tool Calls */}
          <div className="lg:col-span-7 flex flex-col gap-5">
            <section className="rounded-3xl border border-slate-800 bg-slate-900/60 p-5 flex flex-col h-64">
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
                    Click <strong className="text-slate-300 mx-1">Start Voice Call</strong> and speak naturally.
                    When the call ends, our <strong className="text-slate-300 mx-1">LangGraph</strong> pipeline automatically classifies urgency, drafts follow-up, and dispatches webhooks.
                  </div>
                ) : (
                  transcripts.map((t) => (
                    <div
                      key={t.id}
                      className={`text-xs rounded-xl px-3.5 py-2 leading-relaxed ${
                        t.role === "user"
                          ? "bg-indigo-600/20 border border-indigo-500/30 text-indigo-100 ml-8"
                          : t.role === "assistant"
                          ? "bg-slate-800/90 border border-slate-700/70 text-slate-100 mr-8"
                          : "bg-slate-950/60 border border-slate-800 text-slate-400 text-center"
                      }`}
                    >
                      <div className="flex items-center justify-between text-[10px] opacity-60 mb-0.5">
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

            <section className="rounded-3xl border border-slate-800 bg-slate-900/60 p-5 flex flex-col h-56">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Wrench className="w-4 h-4 text-emerald-400" />
                  Live FastAPI Tool Calls (RAG + Scheduling)
                </h3>
                <span className="text-[11px] text-slate-500">
                  {tools.length} calls
                </span>
              </div>
              <div className="flex-1 overflow-y-auto space-y-2 pr-1">
                {tools.length === 0 ? (
                  <div className="h-full flex items-center justify-center text-xs text-slate-500">
                    When Maya searches pgvector KB, checks slots, or books appointments, tool traces appear here.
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

        {/* Bottom: Operations, RAG, HITL & Automation Hub */}
        <section className="rounded-3xl border border-slate-800 bg-slate-900/60 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div className="flex flex-wrap items-center gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800">
              {[
                { id: "appointments", label: `Appointments (${appointments.length})`, icon: Calendar },
                { id: "hitl", label: `HITL Queue (${pendingHitlCount})`, icon: ShieldAlert },
                { id: "knowledge", label: `Knowledge RAG (${kbDocs.length})`, icon: BookOpen },
                { id: "memory", label: `Memory (${memories.length})`, icon: Database },
                { id: "webhooks", label: `Automations (${whEvents.length})`, icon: Webhook },
                { id: "calls", label: `Call Logs (${calls.length})`, icon: History },
                { id: "doctors", label: `Doctors (${doctors.length})`, icon: Stethoscope },
              ].map((tab) => {
                const Icon = tab.icon;
                const active = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    onClick={() => setActiveTab(tab.id as HubTab)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                      active
                        ? "bg-indigo-600 text-white"
                        : "text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    {tab.label}
                  </button>
                );
              })}
            </div>

            <button
              onClick={loadClinicData}
              disabled={loadingDb}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 border border-slate-700 transition cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingDb ? "animate-spin" : ""}`} />
              Refresh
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
                        <td className="py-2.5 pr-4 font-mono text-slate-400">#{a.id}</td>
                        <td className="py-2.5 pr-4">
                          <div className="font-medium text-white">{a.patient_name}</div>
                          <div className="text-[11px] text-slate-500">{a.patient_phone}</div>
                        </td>
                        <td className="py-2.5 pr-4">
                          <div className="text-slate-200">{a.doctor_name}</div>
                          <div className="text-[11px] text-slate-500">{a.specialty}</div>
                        </td>
                        <td className="py-2.5 pr-4 font-mono text-slate-300">
                          {a.appointment_date} • {a.time_slot}
                        </td>
                        <td className="py-2.5 pr-4 text-slate-300">{a.reason}</td>
                        <td className="py-2.5 pr-4">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium ${
                              a.status === "CONFIRMED"
                                ? "bg-emerald-500/15 text-emerald-300"
                                : "bg-slate-700/60 text-slate-400"
                            }`}
                          >
                            {a.status === "CONFIRMED" && <CheckCircle2 className="w-3 h-3" />}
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
          ) : activeTab === "hitl" ? (
            hitlCalls.length === 0 ? (
              <p className="text-xs text-slate-500 py-6 text-center">
                No calls flagged for Human-in-the-Loop review. Emergency or low-confidence calls appear here automatically from the LangGraph router.
              </p>
            ) : (
              <div className="space-y-3">
                {hitlCalls.map((c) => (
                  <div
                    key={c.id}
                    className={`p-4 rounded-2xl border ${
                      c.urgency === "EMERGENCY"
                        ? "bg-rose-950/40 border-rose-500/50"
                        : "bg-amber-950/20 border-amber-500/30"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-white">Call #{c.id}</span>
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-rose-500/20 text-rose-300">
                          {c.urgency || "MEDIUM"}
                        </span>
                        <span className="text-slate-400">
                          conf: {((c.confidence ?? 0) * 100).toFixed(0)}%
                        </span>
                        <span className="px-2 py-0.5 rounded-full text-[10px] bg-slate-800 text-slate-300">
                          {c.review_status}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => handleResolveCall(c.id, "RESOLVED")}
                          className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-medium cursor-pointer"
                        >
                          Mark Resolved
                        </button>
                        <button
                          onClick={() => handleResolveCall(c.id, "ESCALATED")}
                          className="px-2.5 py-1 rounded-lg bg-rose-600/80 hover:bg-rose-600 text-white text-[11px] font-medium cursor-pointer"
                        >
                          Escalate to MD
                        </button>
                      </div>
                    </div>
                    <p className="text-xs text-slate-200 mt-2">{c.summary}</p>
                    {c.audit_notes && (
                    <p className="mt-2 text-[11px] text-violet-300/90 bg-violet-950/30 border border-violet-500/20 rounded-lg px-2.5 py-1.5">
                      <strong>Compliance Auditor:</strong> {c.audit_notes}
                    </p>
                  )}
                  {Array.isArray(c.agent_trace) && c.agent_trace.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5 text-[10px]">
                      {c.agent_trace.map((step, i) => (
                        <span
                          key={i}
                          className="px-2 py-0.5 rounded-full bg-slate-900 border border-slate-700 text-slate-300 font-mono"
                          title={step.action}
                        >
                          {i + 1}. {step.agent}
                        </span>
                      ))}
                    </div>
                  )}
                  {c.followup_message && (
                      <p className="text-[11px] text-slate-400 mt-1">{c.followup_message}</p>
                    )}
                  </div>
                ))}
              </div>
            )
          ) : activeTab === "knowledge" ? (
            <div className="space-y-5">
              {/* Semantic Search Tester (Hybrid BM25 + Vector + RRF) */}
              <form onSubmit={handleSearchKb} className="flex flex-wrap gap-2">
                <div className="relative flex-1 min-w-[220px]">
                  <Search className="w-4 h-4 text-slate-500 absolute left-3 top-2.5" />
                  <input
                    value={kbSearchQuery}
                    onChange={(e) => setKbSearchQuery(e.target.value)}
                    placeholder="Test Hybrid BM25 + pgvector RRF search (e.g. Star Health cashless, ECG prep)..."
                    className="w-full pl-9 pr-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <select
                  value={kbSearchMode}
                  onChange={(e) => setKbSearchMode(e.target.value as "hybrid" | "vector" | "bm25")}
                  className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                >
                  <option value="hybrid">Hybrid (RRF)</option>
                  <option value="vector">Dense Vector</option>
                  <option value="bm25">BM25 Lexical</option>
                </select>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer"
                >
                  Search
                </button>
                {kbSearchResults && (
                  <button
                    type="button"
                    onClick={() => {
                      setKbSearchResults(null);
                      setKbSearchMeta(null);
                    }}
                    className="px-3 py-2 rounded-xl bg-slate-800 text-slate-300 text-xs cursor-pointer"
                  >
                    Clear
                  </button>
                )}
              </form>

              {kbSearchResults && (
                <div className="rounded-2xl border border-indigo-500/30 bg-indigo-950/20 p-4 space-y-2.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-semibold text-indigo-300">
                      Top {kbSearchResults.length} Matches
                    </span>
                    <span className="font-mono text-slate-400">{kbSearchMeta}</span>
                  </div>
                  {kbSearchResults.map((doc) => (
                    <div key={doc.id} className="p-3 rounded-xl bg-slate-950/80 border border-slate-800 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-white">{doc.title}</span>
                        <span className="font-mono text-[10px] text-emerald-400">
                          vec:{doc.vector_score?.toFixed(3)} • bm25:{doc.bm25_score?.toFixed(2)} • rrf:{doc.rrf_score?.toFixed(4)}
                        </span>
                      </div>
                      <p className="text-slate-400 mt-1">{doc.content}</p>
                    </div>
                  ))}
                </div>
              )}

              {/* Chunk & Ingest PDF / Text Document */}
              <form
                onSubmit={handleAddKbDoc}
                className="rounded-2xl border border-slate-800 bg-slate-950/60 p-4 space-y-2.5"
              >
                <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5">
                  <input
                    value={newDocTitle}
                    onChange={(e) => setNewDocTitle(e.target.value)}
                    placeholder="Document title (e.g. Clinic Policy Manual)"
                    className="md:col-span-4 px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                  <input
                    value={newDocCategory}
                    onChange={(e) => setNewDocCategory(e.target.value)}
                    placeholder="Category"
                    className="md:col-span-2 px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                  <input
                    value={newDocContent}
                    onChange={(e) => setNewDocContent(e.target.value)}
                    placeholder="Paste long text (auto-chunked with overlap) OR attach PDF/TXT below..."
                    className="md:col-span-6 px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <input
                    type="file"
                    accept=".pdf,.txt,.md"
                    onChange={(e) => setIngestFile(e.target.files?.[0] || null)}
                    className="text-[11px] text-slate-400 file:mr-3 file:py-1 file:px-3 file:rounded-lg file:border-0 file:bg-slate-800 file:text-slate-200 file:text-[11px] file:cursor-pointer"
                  />
                  <button
                    type="submit"
                    disabled={ingesting}
                    className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer disabled:opacity-50"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    {ingesting ? "Chunking..." : "Chunk, Embed & Ingest"}
                  </button>
                </div>
              </form>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 max-h-72 overflow-y-auto pr-1">
                {kbDocs.map((doc) => (
                  <div key={doc.id} className="p-3.5 rounded-2xl bg-slate-950/70 border border-slate-800 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-300 font-medium">
                          {doc.category}
                        </span>
                        <h4 className="font-semibold text-white mt-1">{doc.title}</h4>
                      </div>
                      <button
                        onClick={() => handleDeleteKbDoc(doc.id)}
                        className="text-slate-500 hover:text-rose-400 cursor-pointer"
                        title="Delete doc"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <p className="text-slate-400 mt-1.5 leading-relaxed">{doc.content}</p>
                  </div>
                ))}
              </div>
            </div>
          ) : activeTab === "memory" ? (
            memories.length === 0 ? (
              <p className="text-xs text-slate-500 py-6 text-center">
                No persistent patient memories saved yet. During a call, Maya can call{" "}
                <code className="text-indigo-300">save_patient_memory</code> &amp;{" "}
                <code className="text-indigo-300">recall_patient_memory</code> by phone number.
              </p>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {memories.map((m) => (
                  <div key={m.id} className="p-4 rounded-2xl bg-slate-950/70 border border-slate-800 text-xs space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-white">
                        {m.patient_name || "Unknown Caller"} ({m.patient_phone})
                      </span>
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-300">
                        {m.visit_count} visit(s)
                      </span>
                    </div>
                    {m.preferred_doctor && (
                      <p className="text-cyan-300">Preferred: {m.preferred_doctor}</p>
                    )}
                    {m.preferences_note && (
                      <p className="text-slate-300">Notes: {m.preferences_note}</p>
                    )}
                    {m.last_summary && (
                      <p className="text-slate-500">Last call: {m.last_summary}</p>
                    )}
                  </div>
                ))}
              </div>
            )
          ) : activeTab === "webhooks" ? (
            <div className="space-y-5">
              <form onSubmit={handleSaveWebhook} className="rounded-2xl border border-slate-800 bg-slate-950/70 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="text-xs font-semibold text-white">
                      Outbound HMAC-SHA256 Webhook Dispatcher (n8n / Slack / webhook.site)
                    </h4>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      Fires signed events on <code className="text-indigo-300">appointment.booked</code>,{" "}
                      <code className="text-indigo-300">appointment.cancelled</code>,{" "}
                      <code className="text-rose-300">emergency.detected</code> &{" "}
                      <code className="text-indigo-300">call.processed</code>. Import{" "}
                      <code className="text-emerald-300">n8n/mediflow-workflow.json</code> into free local n8n.
                    </p>
                  </div>
                  <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={whSettings.enabled}
                      onChange={(e) =>
                        setWhSettings((s) => ({ ...s, enabled: e.target.checked }))
                      }
                      className="rounded"
                    />
                    Enabled
                  </label>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5">
                  <input
                    value={whSettings.target_url}
                    onChange={(e) =>
                      setWhSettings((s) => ({ ...s, target_url: e.target.value }))
                    }
                    placeholder="https://webhook.site/... or your n8n / Slack webhook URL"
                    className="md:col-span-6 px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                  <input
                    value={whSettings.signing_secret}
                    onChange={(e) =>
                      setWhSettings((s) => ({ ...s, signing_secret: e.target.value }))
                    }
                    placeholder="HMAC signing secret"
                    className="md:col-span-3 px-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-xs font-mono text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                  />
                  <button
                    type="submit"
                    disabled={savingWh}
                    className="md:col-span-1 px-3 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium cursor-pointer disabled:opacity-50"
                  >
                    {savingWh ? "..." : "Save"}
                  </button>
                  <button
                    type="button"
                    onClick={handleTestWebhook}
                    disabled={testingWh}
                    className="md:col-span-2 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer disabled:opacity-50"
                  >
                    <Send className="w-3.5 h-3.5" />
                    {testingWh ? "Sending..." : "Test Ping"}
                  </button>
                </div>
              </form>

              {whEvents.length === 0 ? (
                <p className="text-xs text-slate-500 py-4 text-center">
                  No webhook deliveries yet. Paste a free{" "}
                  <a
                    href="https://webhook.site"
                    target="_blank"
                    rel="noreferrer"
                    className="text-indigo-400 underline"
                  >
                    webhook.site
                  </a>{" "}
                  URL above and click <strong>Test Ping</strong>!
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="text-slate-400 border-b border-slate-800">
                      <tr>
                        <th className="py-2 pr-4">Event</th>
                        <th className="py-2 pr-4">Status</th>
                        <th className="py-2 pr-4">Latency</th>
                        <th className="py-2 pr-4">Target</th>
                        <th className="py-2">Error / Info</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {whEvents.map((ev) => (
                        <tr key={ev.id}>
                          <td className="py-2 pr-4 font-mono text-indigo-300">{ev.event_type}</td>
                          <td className="py-2 pr-4">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
                                ev.success
                                  ? "bg-emerald-500/15 text-emerald-300"
                                  : "bg-rose-500/15 text-rose-300"
                              }`}
                            >
                              {ev.success ? `OK (${ev.http_status})` : `FAIL (${ev.http_status || "ERR"})`}
                            </span>
                          </td>
                          <td className="py-2 pr-4 font-mono text-slate-400">{ev.latency_ms} ms</td>
                          <td className="py-2 pr-4 text-slate-400 truncate max-w-[200px]">
                            {ev.target_url}
                          </td>
                          <td className="py-2 text-slate-500 truncate max-w-[220px]">
                            {ev.error_message || "Signed HMAC-SHA256"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : activeTab === "doctors" ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {doctors.map((d) => (
                <div
                  key={d.id}
                  className="p-4 rounded-2xl bg-slate-950/70 border border-slate-800"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold text-white">{d.name}</span>
                    <span className="text-[10px] font-mono text-slate-500">ID #{d.id}</span>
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
              No call logs recorded yet. Completed voice calls are analyzed by LangGraph and saved automatically.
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
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-white">
                        Call #{c.id} — {c.summary}
                      </span>
                      {c.intent && (
                        <span className="px-2 py-0.5 rounded-full text-[10px] bg-indigo-500/15 text-indigo-300">
                          {c.intent}
                        </span>
                      )}
                      {c.urgency && (
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
                            c.urgency === "EMERGENCY"
                              ? "bg-rose-500/20 text-rose-300"
                              : c.urgency === "HIGH" || c.urgency === "MEDIUM"
                              ? "bg-amber-500/20 text-amber-300"
                              : "bg-emerald-500/15 text-emerald-300"
                          }`}
                        >
                          {c.urgency}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 font-mono text-[11px] text-slate-400">
                      <span>{formatDuration(c.duration_sec)}</span>
                      {c.setup_latency_ms ? <span>• {c.setup_latency_ms}ms</span> : null}
                      <span>• ${(c.est_cost_usd ?? 0).toFixed(4)}</span>
                      <button
                        onClick={() => handleReprocessCall(c.id)}
                        className="ml-1 px-2 py-0.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-sans text-[10px] cursor-pointer"
                      >
                        Re-run LangGraph
                      </button>
                    </div>
                  </div>
                  {c.audit_notes && (
                    <p className="mt-2 text-[11px] text-violet-300/90 bg-violet-950/30 border border-violet-500/20 rounded-lg px-2.5 py-1.5">
                      <strong>Compliance Auditor:</strong> {c.audit_notes}
                    </p>
                  )}
                  {Array.isArray(c.agent_trace) && c.agent_trace.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5 text-[10px]">
                      {c.agent_trace.map((step, i) => (
                        <span
                          key={i}
                          className="px-2 py-0.5 rounded-full bg-slate-900 border border-slate-700 text-slate-300 font-mono"
                          title={step.action}
                        >
                          {i + 1}. {step.agent}
                        </span>
                      ))}
                    </div>
                  )}
                  {c.followup_message && (
                    <p className="mt-2 text-[11px] text-emerald-300/90 bg-emerald-950/30 border border-emerald-500/20 rounded-lg px-2.5 py-1.5">
                      <strong>Draft Follow-up:</strong> {c.followup_message}
                    </p>
                  )}
                  {c.transcript && (
                    <pre className="mt-2 text-[11px] text-slate-400 whitespace-pre-wrap font-sans max-h-24 overflow-y-auto">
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
