"use client";

import React from "react";
import { CheckCircle2, ShieldAlert } from "lucide-react";
import type { CallLog } from "./types";

interface HitlViewProps {
  calls: CallLog[];
  onResolveCall: (callId: number, status: "RESOLVED" | "ESCALATED") => void;
}

export function HitlView({ calls, onResolveCall }: HitlViewProps) {
  const hitlCalls = calls.filter(
    (c) => c.needs_review || c.review_status === "PENDING"
  );

  if (hitlCalls.length === 0) {
    return (
      <div className="rounded-3xl border border-dashed border-white/[0.1] bg-[#0d1424]/60 p-12 text-center">
        <CheckCircle2 className="w-8 h-8 text-emerald-500/70 mx-auto mb-3" />
        <p className="text-sm font-medium text-slate-200">
          All clear — zero pending safety reviews
        </p>
        <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
          When the Compliance Auditor Agent detects emergency symptoms or low confidence (&lt; 70%), the call is automatically routed here.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {hitlCalls.map((c) => (
        <div
          key={c.id}
          className={`rounded-3xl border p-5 space-y-3 ${
            c.urgency === "EMERGENCY"
              ? "bg-rose-950/35 border-rose-500/40"
              : "bg-amber-950/20 border-amber-500/30"
          }`}
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <ShieldAlert className="w-4 h-4 text-rose-400" />
              <span className="font-semibold text-white">Call #{c.id}</span>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-rose-500/20 text-rose-300">
                {c.urgency || "MEDIUM"}
              </span>
              <span className="text-slate-400 font-mono">
                conf {((c.confidence ?? 0) * 100).toFixed(0)}%
              </span>
              <span className="px-2 py-0.5 rounded-full text-[10px] bg-white/[0.06] text-slate-300">
                {c.review_status}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                onClick={() => onResolveCall(c.id, "RESOLVED")}
                className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer"
              >
                Mark Resolved
              </button>
              <button
                onClick={() => onResolveCall(c.id, "ESCALATED")}
                className="px-3.5 py-2 rounded-xl bg-rose-600/85 hover:bg-rose-600 text-white text-xs font-medium cursor-pointer"
              >
                Escalate to MD
              </button>
            </div>
          </div>

          <p className="text-sm text-slate-100">{c.summary}</p>
          {c.audit_notes && (
            <p className="text-xs text-violet-300 bg-violet-950/35 border border-violet-500/20 rounded-xl px-3 py-2">
              <strong>Auditor:</strong> {c.audit_notes}
            </p>
          )}
          {c.followup_message && (
            <p className="text-xs text-slate-300">{c.followup_message}</p>
          )}
        </div>
      ))}
    </div>
  );
}
