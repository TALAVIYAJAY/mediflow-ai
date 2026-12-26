"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, Loader2 } from "lucide-react";
import {
  GeminiLiveVoiceClient,
  type ToolActivity,
  type TranscriptEntry,
  type VoiceState,
} from "@/lib/live-client";
import { AppShell } from "@/components/AppShell";
import { AuthScreen, type AuthUser } from "@/components/AuthScreen";
import { VoiceStudioView } from "@/components/VoiceStudioView";
import { AppointmentsView } from "@/components/AppointmentsView";
import { HitlView } from "@/components/HitlView";
import { KnowledgeView } from "@/components/KnowledgeView";
import { AutomationsView } from "@/components/AutomationsView";
import { AnalyticsView } from "@/components/AnalyticsView";
import { DocsView } from "@/components/DocsView";
import { McpModal } from "@/components/McpModal";
import type {
  Analytics,
  Appointment,
  CallLog,
  Doctor,
  HealthStatus,
  KnowledgeDoc,
  NavView,
  PatientMemory,
  WebhookEvent,
  WebhookSettings,
} from "@/components/types";

const MAX_DEMO_CALL_SECONDS = 180;

export default function HomePage() {
  const clientRef = useRef<GeminiLiveVoiceClient | null>(null);
  const endCallRef = useRef<() => void>(() => {});

  const [authChecking, setAuthChecking] = useState(true);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [activeView, setActiveView] = useState<NavView>("voice");
  const [mcpOpen, setMcpOpen] = useState(false);
  const [voiceState, setVoiceState] = useState<VoiceState>("idle");
  const [muted, setMuted] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [callSeconds, setCallSeconds] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [emergencyMsg, setEmergencyMsg] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [transcripts, setTranscripts] = useState<TranscriptEntry[]>([]);
  const [tools, setTools] = useState<ToolActivity[]>([]);

  const [health, setHealth] = useState<HealthStatus>({ status: "checking" });
  const [analytics, setAnalytics] = useState<Analytics | null>(null);
  const [doctors, setDoctors] = useState<Doctor[]>([]);
  const [appointments, setAppointments] = useState<Appointment[]>([]);
  const [calls, setCalls] = useState<CallLog[]>([]);
  const [kbDocs, setKbDocs] = useState<KnowledgeDoc[]>([]);
  const [memories, setMemories] = useState<PatientMemory[]>([]);
  const [whSettings, setWhSettings] = useState<WebhookSettings>({
    target_url: "",
    signing_secret: "",
    enabled: true,
  });
  const [whEvents, setWhEvents] = useState<WebhookEvent[]>([]);
  const [loadingDb, setLoadingDb] = useState(false);
  const [dbError, setDbError] = useState<string | null>(null);

  const flashNotice = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 4000);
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

    fetch("/api/py/auth/me")
      .then((r) => r.json())
      .then((data) => {
        if (data?.authenticated && data?.user) {
          setUser(data.user);
        }
      })
      .catch(() => {})
      .finally(() => setAuthChecking(false));
  }, []);

  useEffect(() => {
    if (user) {
      loadClinicData();
    }
  }, [user, loadClinicData]);

  const handleLogout = async () => {
    clientRef.current?.disconnect();
    clientRef.current = null;
    await fetch("/api/py/auth/logout", { method: "POST" }).catch(() => {});
    setUser(null);
    setAppointments([]);
    setCalls([]);
    setKbDocs([]);
    setMemories([]);
    setWhEvents([]);
    setTranscripts([]);
    setTools([]);
    setAnalytics(null);
    setVoiceState("idle");
  };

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
          flashNotice("Call analyzed by multi-agent pipeline & saved.");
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
          setErrorMsg("Demo call ended at 3 minutes to protect API quota.");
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
      onAutoEndCall: (reason) => {
        endCallRef.current();
        flashNotice(`Maya ended the call automatically (${reason}).`);
      },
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
      flashNotice(`Appointment #${id} cancelled.`);
      loadClinicData();
    }
  };

  const handleResolveCall = async (
    callId: number,
    status: "RESOLVED" | "ESCALATED"
  ) => {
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
    const res = await fetch(`/api/py/calls/${callId}/process`, {
      method: "POST",
    });
    if (res.ok) {
      flashNotice(`Re-ran 3-agent LangGraph pipeline for Call #${callId}.`);
      loadClinicData();
    }
  };

  const pendingHitlCount = calls.filter(
    (c) => c.review_status === "PENDING"
  ).length;

  if (authChecking) {
    return (
      <div className="min-h-screen bg-[#070b14] text-slate-400 flex items-center justify-center gap-2 text-xs">
        <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
        Loading MediFlow AI...
      </div>
    );
  }

  if (!user) {
    return <AuthScreen onAuthenticated={(u) => setUser(u)} />;
  }

  return (
    <AppShell
      activeView={activeView}
      onSelectView={setActiveView}
      user={user}
      onLogout={handleLogout}
      onOpenMcp={() => setMcpOpen(true)}
      health={health}
      pendingHitlCount={pendingHitlCount}
      loadingDb={loadingDb}
      onRefresh={loadClinicData}
    >
      {/* Inline Feedback Banners */}
      {notice && (
        <div className="mb-5 p-3 rounded-2xl bg-emerald-950/50 border border-emerald-500/35 text-emerald-200 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {errorMsg && (
        <div className="mb-5 p-3.5 rounded-2xl bg-amber-950/50 border border-amber-500/35 text-amber-200 text-xs flex items-center justify-between gap-3">
          <span>{errorMsg}</span>
          <button
            onClick={() => setErrorMsg(null)}
            className="underline hover:text-white cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {dbError && activeView !== "voice" && (
        <div className="mb-5 p-4 rounded-2xl bg-rose-950/40 border border-rose-500/30 text-xs text-rose-300">
          {dbError}
        </div>
      )}

      {activeView === "voice" && (
        <VoiceStudioView
          voiceState={voiceState}
          muted={muted}
          audioLevel={audioLevel}
          callSeconds={callSeconds}
          emergencyMsg={emergencyMsg}
          transcripts={transcripts}
          tools={tools}
          onStartCall={handleStartCall}
          onEndCall={handleEndCall}
          onToggleMute={handleToggleMute}
        />
      )}

      {activeView === "appointments" && (
        <AppointmentsView
          appointments={appointments}
          doctors={doctors}
          onCancelAppointment={handleCancelAppointment}
        />
      )}

      {activeView === "hitl" && (
        <HitlView calls={calls} onResolveCall={handleResolveCall} />
      )}

      {activeView === "knowledge" && (
        <KnowledgeView
          docs={kbDocs}
          onRefresh={loadClinicData}
          onNotice={flashNotice}
          onError={setErrorMsg}
        />
      )}

      {activeView === "automations" && (
        <AutomationsView
          settings={whSettings}
          events={whEvents}
          onChangeSettings={setWhSettings}
          onRefresh={loadClinicData}
          onNotice={flashNotice}
          onError={setErrorMsg}
        />
      )}

      {activeView === "analytics" && (
        <AnalyticsView
          analytics={analytics}
          calls={calls}
          memories={memories}
          onReprocessCall={handleReprocessCall}
        />
      )}

      {activeView === "docs" && <DocsView onOpenMcp={() => setMcpOpen(true)} />}

      <McpModal open={mcpOpen} onClose={() => setMcpOpen(false)} />
    </AppShell>
  );
}
