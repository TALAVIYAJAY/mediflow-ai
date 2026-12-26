"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Loader2,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  Terminal,
  Wrench,
} from "lucide-react";
import type {
  ToolActivity,
  TranscriptEntry,
  VoiceState,
} from "@/lib/live-client";
import { formatDuration } from "./types";

interface VoiceStudioViewProps {
  voiceState: VoiceState;
  muted: boolean;
  audioLevel: number;
  callSeconds: number;
  emergencyMsg: string | null;
  transcripts: TranscriptEntry[];
  tools: ToolActivity[];
  onStartCall: () => void;
  onEndCall: () => void;
  onToggleMute: () => void;
}

export function VoiceStudioView({
  voiceState,
  muted,
  audioLevel,
  callSeconds,
  emergencyMsg,
  transcripts,
  tools,
  onStartCall,
  onEndCall,
  onToggleMute,
}: VoiceStudioViewProps) {
  const [panelTab, setPanelTab] = useState<"transcript" | "tools">("transcript");
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [transcripts]);

  const isCallActive =
    voiceState === "connecting" ||
    voiceState === "listening" ||
    voiceState === "speaking";

  const orbScale =
    voiceState === "listening"
      ? 1 + audioLevel * 0.24
      : voiceState === "speaking"
      ? 1.07
      : 1;

  const orbGradient = emergencyMsg
    ? "from-rose-500 via-red-600 to-rose-700 shadow-rose-500/40"
    : voiceState === "speaking"
    ? "from-cyan-400 via-sky-500 to-indigo-600 shadow-cyan-500/40"
    : voiceState === "listening"
    ? "from-emerald-400 via-teal-500 to-cyan-600 shadow-emerald-500/40"
    : voiceState === "connecting"
    ? "from-amber-400 via-orange-500 to-amber-600 shadow-amber-500/30"
    : "from-indigo-500 via-violet-500 to-blue-600 shadow-indigo-500/35";

  const statusText =
    voiceState === "idle"
      ? "Ready when you are"
      : voiceState === "connecting"
      ? "Connecting securely to Maya..."
      : voiceState === "listening"
      ? muted
        ? "Microphone muted"
        : "Listening to you..."
      : voiceState === "speaking"
      ? "Maya is speaking..."
      : "Connection issue";

  return (
    <div className="space-y-6">
      {emergencyMsg && (
        <div className="p-4 rounded-2xl bg-rose-950/60 border border-rose-500/50 flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
          <div className="text-sm">
            <p className="font-semibold text-rose-200">
              Emergency Safety Guardrail Activated
            </p>
            <p className="text-rose-300/90 mt-0.5">{emergencyMsg}</p>
            <p className="text-xs text-rose-400 mt-1">
              Booking halted. Escalated to HITL Queue and emitted emergency webhook.
            </p>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-stretch">
        {/* Hero Call Console */}
        <section className="xl:col-span-7 rounded-3xl border border-white/[0.08] bg-gradient-to-b from-[#10182a] via-[#0b1120] to-[#090e1a] p-6 sm:p-10 flex flex-col items-center justify-center text-center min-h-[430px] relative overflow-hidden">
          {/* Subtle Ambient Backdrop */}
          <div
            className={`pointer-events-none absolute -top-24 w-80 h-80 rounded-full bg-gradient-to-br ${orbGradient} opacity-15 blur-3xl`}
          />

          <span className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white/[0.05] border border-white/[0.08] text-xs font-medium text-slate-300 mb-8">
            <span
              className={`w-2 h-2 rounded-full ${
                isCallActive ? "bg-emerald-400 animate-pulse" : "bg-indigo-400"
              }`}
            />
            Maya • AI Clinical Receptionist
          </span>

          {/* Interactive Orb */}
          <div className="relative flex items-center justify-center w-48 h-48 sm:w-56 sm:h-56">
            {isCallActive && (
              <>
                <span
                  className={`absolute inset-4 rounded-full border border-white/20 animate-orb-ring`}
                />
                <span
                  className={`absolute inset-0 rounded-full bg-gradient-to-br ${orbGradient} opacity-20 blur-2xl animate-orb-breathe`}
                />
              </>
            )}
            <button
              onClick={isCallActive ? onEndCall : onStartCall}
              style={{ transform: `scale(${orbScale})` }}
              className={`relative w-32 h-32 sm:w-36 sm:h-36 rounded-full bg-gradient-to-br ${orbGradient} shadow-2xl flex items-center justify-center transition-transform duration-150 cursor-pointer ring-4 ring-white/10`}
              aria-label={isCallActive ? "End voice call" : "Start voice call"}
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
            </button>
          </div>

          <div className="mt-6 space-y-1">
            <h2 className="text-xl font-semibold text-white tracking-tight">
              {statusText}
            </h2>
            <p className="text-xs font-mono tabular-nums text-slate-400">
              {formatDuration(callSeconds)}
              {isCallActive && <span className="text-slate-600"> / 03:00</span>}
            </p>
          </div>

          {/* Primary Actions */}
          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            {!isCallActive ? (
              <button
                onClick={onStartCall}
                className="inline-flex items-center gap-2.5 px-7 py-3.5 rounded-2xl bg-indigo-500 hover:bg-indigo-400 text-white font-semibold text-sm shadow-lg shadow-indigo-500/25 transition cursor-pointer"
              >
                <Phone className="w-4 h-4" />
                Start Voice Call
              </button>
            ) : (
              <>
                <button
                  onClick={onToggleMute}
                  className={`inline-flex items-center gap-2 px-5 py-3 rounded-2xl text-sm font-medium border transition cursor-pointer ${
                    muted
                      ? "bg-amber-500/20 border-amber-500/40 text-amber-200"
                      : "bg-white/[0.06] hover:bg-white/[0.1] border-white/[0.1] text-slate-100"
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
                  onClick={onEndCall}
                  className="inline-flex items-center gap-2 px-6 py-3 rounded-2xl bg-rose-600 hover:bg-rose-500 text-white font-semibold text-sm shadow-lg shadow-rose-600/25 transition cursor-pointer"
                >
                  <PhoneOff className="w-4 h-4" />
                  End Call
                </button>
              </>
            )}
          </div>

          {/* Subtle Sample Prompts */}
          <div className="mt-9 flex flex-wrap justify-center gap-2 max-w-lg">
            {[
              "Do you accept Star Health?",
              "Book cardiology tomorrow 10 AM",
              "How to prep for an ECG?",
              "I have severe chest pain",
            ].map((prompt) => (
              <span
                key={prompt}
                className="px-3 py-1.5 rounded-full bg-white/[0.03] border border-white/[0.07] text-[11px] text-slate-400"
              >
                “{prompt}”
              </span>
            ))}
          </div>
        </section>

        {/* Clean Single Toggle Card: Transcript | Tool Calls */}
        <section className="xl:col-span-5 rounded-3xl border border-white/[0.08] bg-[#0d1424] flex flex-col min-h-[430px] max-h-[560px] overflow-hidden">
          <div className="p-3 border-b border-white/[0.07] flex items-center justify-between gap-2">
            <div className="grid grid-cols-2 gap-1 bg-black/25 p-1 rounded-xl w-full">
              <button
                onClick={() => setPanelTab("transcript")}
                className={`inline-flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-medium transition cursor-pointer ${
                  panelTab === "transcript"
                    ? "bg-white/[0.1] text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Terminal className="w-3.5 h-3.5" />
                Transcript ({transcripts.length})
              </button>
              <button
                onClick={() => setPanelTab("tools")}
                className={`inline-flex items-center justify-center gap-1.5 py-2 rounded-lg text-xs font-medium transition cursor-pointer ${
                  panelTab === "tools"
                    ? "bg-white/[0.1] text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Wrench className="w-3.5 h-3.5" />
                Tool Calls ({tools.length})
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-3">
            {panelTab === "transcript" ? (
              transcripts.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center text-center px-6 text-slate-500 text-xs gap-2">
                  <Terminal className="w-6 h-6 text-slate-700" />
                  <p>
                    Start a call to view real-time captions from both you and Maya.
                  </p>
                </div>
              ) : (
                <>
                  {transcripts.map((t) => (
                    <div
                      key={t.id}
                      className={`text-xs rounded-2xl px-3.5 py-2.5 leading-relaxed ${
                        t.role === "user"
                          ? "bg-indigo-500/20 border border-indigo-400/25 text-indigo-100 ml-6"
                          : t.role === "assistant"
                          ? "bg-white/[0.05] border border-white/[0.07] text-slate-100 mr-6"
                          : "text-center text-[11px] text-slate-400 py-1"
                      }`}
                    >
                      {t.role !== "system" && (
                        <div className="flex items-center justify-between text-[10px] text-slate-400 mb-1">
                          <span className="font-semibold uppercase tracking-wide">
                            {t.role === "user" ? "You" : "Maya"}
                          </span>
                          <span className="font-mono">{t.timestamp}</span>
                        </div>
                      )}
                      <p>{t.text}</p>
                    </div>
                  ))}
                  <div ref={endRef} />
                </>
              )
            ) : tools.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-center px-6 text-slate-500 text-xs gap-2">
                <Wrench className="w-6 h-6 text-slate-700" />
                <p>
                  Live database, RAG, and memory tool calls appear here mid-conversation.
                </p>
              </div>
            ) : (
              tools.map((tool) => (
                <div
                  key={tool.id}
                  className="rounded-2xl bg-black/30 border border-white/[0.07] p-3.5 text-xs space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-emerald-400">
                      {tool.name}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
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
                  <p className="text-[11px] font-mono text-slate-400 break-all">
                    {JSON.stringify(tool.args)}
                  </p>
                  <p className="text-[10px] text-slate-500">{tool.timestamp}</p>
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
