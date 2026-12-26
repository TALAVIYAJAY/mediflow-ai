"use client";

import React, { useState } from "react";
import {
  Database,
  DollarSign,
  History,
  Phone,
  ShieldAlert,
  Zap,
} from "lucide-react";
import {
  formatDuration,
  type Analytics,
  type CallLog,
  type PatientMemory,
} from "./types";

interface AnalyticsViewProps {
  analytics: Analytics | null;
  calls: CallLog[];
  memories: PatientMemory[];
  onReprocessCall: (callId: number) => void;
}

export function AnalyticsView({
  analytics,
  calls,
  memories,
  onReprocessCall,
}: AnalyticsViewProps) {
  const [subTab, setSubTab] = useState<"calls" | "memory">("calls");

  return (
    <div className="space-y-6">
      {/* KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-3xl border border-white/[0.08] bg-[#0d1424] p-5">
          <div className="flex items-center justify-between text-cyan-400 mb-3">
            <Zap className="w-5 h-5" />
            <span className="text-[11px] text-slate-400">WS Setup</span>
          </div>
          <p className="text-2xl font-bold font-mono text-white">
            {analytics?.avg_setup_latency_ms
              ? `${analytics.avg_setup_latency_ms}ms`
              : "—"}
          </p>
        </div>
        <div className="rounded-3xl border border-white/[0.08] bg-[#0d1424] p-5">
          <div className="flex items-center justify-between text-indigo-400 mb-3">
            <Phone className="w-5 h-5" />
            <span className="text-[11px] text-slate-400">Calls / Booked</span>
          </div>
          <p className="text-2xl font-bold font-mono text-white">
            {analytics?.total_calls ?? 0}
            <span className="text-sm font-normal text-slate-500">
              {" "}
              / {analytics?.confirmed_appointments ?? 0}
            </span>
          </p>
        </div>
        <div className="rounded-3xl border border-white/[0.08] bg-[#0d1424] p-5">
          <div className="flex items-center justify-between text-rose-400 mb-3">
            <ShieldAlert className="w-5 h-5" />
            <span className="text-[11px] text-slate-400">Emergencies</span>
          </div>
          <p className="text-2xl font-bold font-mono text-white">
            {analytics?.emergency_calls ?? 0}
          </p>
        </div>
        <div className="rounded-3xl border border-white/[0.08] bg-[#0d1424] p-5">
          <div className="flex items-center justify-between text-emerald-400 mb-3">
            <DollarSign className="w-5 h-5" />
            <span className="text-[11px] text-slate-400">Est. Cost</span>
          </div>
          <p className="text-2xl font-bold font-mono text-white">
            ${(analytics?.total_est_cost_usd ?? 0).toFixed(3)}
          </p>
        </div>
      </div>

      {/* Sub Tabs */}
      <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-white/[0.04] border border-white/[0.08]">
        <button
          onClick={() => setSubTab("calls")}
          className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-medium transition cursor-pointer ${
            subTab === "calls"
              ? "bg-indigo-500 text-white"
              : "text-slate-400 hover:text-white"
          }`}
        >
          <History className="w-3.5 h-3.5" />
          Call Logs ({calls.length})
        </button>
        <button
          onClick={() => setSubTab("memory")}
          className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-medium transition cursor-pointer ${
            subTab === "memory"
              ? "bg-indigo-500 text-white"
              : "text-slate-400 hover:text-white"
          }`}
        >
          <Database className="w-3.5 h-3.5" />
          Patient Memory ({memories.length})
        </button>
      </div>

      {subTab === "calls" ? (
        calls.length === 0 ? (
          <div className="rounded-3xl border border-dashed border-white/[0.1] bg-[#0d1424]/60 p-12 text-center text-xs text-slate-500">
            No call logs yet. Completed voice calls are analyzed by the 3-agent LangGraph pipeline and saved automatically.
          </div>
        ) : (
          <div className="space-y-4">
            {calls.map((c) => (
              <div
                key={c.id}
                className={`rounded-3xl border p-5 space-y-3 ${
                  c.is_emergency
                    ? "bg-rose-950/30 border-rose-500/40"
                    : "bg-[#0d1424] border-white/[0.08]"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-white">Call #{c.id}</span>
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
                    <span>• ${(c.est_cost_usd ?? 0).toFixed(4)}</span>
                    <button
                      onClick={() => onReprocessCall(c.id)}
                      className="ml-1 px-2.5 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.1] text-slate-200 font-sans text-[10px] cursor-pointer"
                    >
                      Re-run
                    </button>
                  </div>
                </div>

                <p className="text-sm text-slate-200">{c.summary}</p>

                {Array.isArray(c.agent_trace) && c.agent_trace.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 text-[10px]">
                    {c.agent_trace.map((step, i) => (
                      <span
                        key={i}
                        className="px-2.5 py-0.5 rounded-full bg-white/[0.04] border border-white/[0.08] text-slate-300 font-mono"
                        title={step.action}
                      >
                        {i + 1}. {step.agent}
                      </span>
                    ))}
                  </div>
                )}

                {c.audit_notes && (
                  <p className="text-xs text-violet-300 bg-violet-950/30 border border-violet-500/20 rounded-xl px-3 py-2">
                    <strong>Auditor:</strong> {c.audit_notes}
                  </p>
                )}

                {c.followup_message && (
                  <p className="text-xs text-emerald-300 bg-emerald-950/30 border border-emerald-500/20 rounded-xl px-3 py-2">
                    <strong>Follow-up:</strong> {c.followup_message}
                  </p>
                )}
              </div>
            ))}
          </div>
        )
      ) : memories.length === 0 ? (
        <div className="rounded-3xl border border-dashed border-white/[0.1] bg-[#0d1424]/60 p-12 text-center text-xs text-slate-500">
          No patient memories saved yet. Maya automatically remembers returning callers when they share preferences.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {memories.map((m) => (
            <div
              key={m.id}
              className="rounded-3xl border border-white/[0.08] bg-[#0d1424] p-5 space-y-2 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-white">
                  {m.patient_name || "Unknown Caller"}
                </span>
                <span className="px-2 py-0.5 rounded-full text-[10px] bg-indigo-500/15 text-indigo-300">
                  {m.visit_count} visit(s)
                </span>
              </div>
              <p className="font-mono text-slate-400">{m.patient_phone}</p>
              {m.preferred_doctor && (
                <p className="text-cyan-300">Preferred: {m.preferred_doctor}</p>
              )}
              {m.preferences_note && (
                <p className="text-slate-300">{m.preferences_note}</p>
              )}
              {m.last_summary && (
                <p className="text-slate-500 pt-2 border-t border-white/[0.06]">
                  {m.last_summary}
                </p>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
