"use client";

import React, { useState } from "react";
import {
  BookText,
  Check,
  Copy,
  Cpu,
  Database,
  ExternalLink,
  KeyRound,
  Mic,
  PlugZap,
  Webhook,
} from "lucide-react";

const ENDPOINT_GROUPS = [
  {
    title: "Authentication (Multi-Tenant Isolation)",
    icon: KeyRound,
    color: "text-indigo-400",
    endpoints: [
      { method: "POST", path: "/api/py/auth/signup", desc: "Register account (scrypt hash + HttpOnly session cookie)" },
      { method: "POST", path: "/api/py/auth/login", desc: "Sign in & receive 7-day signed HMAC-SHA256 cookie" },
      { method: "POST", path: "/api/py/auth/logout", desc: "Clear session cookie" },
      { method: "GET", path: "/api/py/auth/me", desc: "Return current authenticated user" },
    ],
  },
  {
    title: "Live Voice AI (Gemini 4 Live WebSocket)",
    icon: Mic,
    color: "text-cyan-400",
    endpoints: [
      { method: "POST", path: "/api/py/token", desc: "Mint single-use ephemeral token (rate-limited per user)" },
      { method: "GET", path: "/api/py/health", desc: "Live model, pgvector, LangGraph & env status" },
    ],
  },
  {
    title: "Appointments, Doctors & Patient Memory",
    icon: Database,
    color: "text-emerald-400",
    endpoints: [
      { method: "GET", path: "/api/py/doctors", desc: "List clinic doctors & specialties" },
      { method: "GET", path: "/api/py/slots?doctor_id=1&date=YYYY-MM-DD", desc: "Check open slots scoped to user" },
      { method: "GET", path: "/api/py/appointments", desc: "List/search user appointments" },
      { method: "POST", path: "/api/py/appointments", desc: "Book slot (prevents double-booking, fires webhook)" },
      { method: "DELETE", path: "/api/py/appointments/{id}", desc: "Cancel booking & fire webhook" },
      { method: "GET", path: "/api/py/memory", desc: "List returning caller long-term memories" },
      { method: "POST", path: "/api/py/memory", desc: "Save/update preferred doctor & notes" },
    ],
  },
  {
    title: "Hybrid RAG (BM25 + pgvector + RRF)",
    icon: BookText,
    color: "text-amber-400",
    endpoints: [
      { method: "GET", path: "/api/py/knowledge", desc: "List shared starter FAQs + private user docs" },
      { method: "GET", path: "/api/py/knowledge/search?query=...&mode=hybrid", desc: "RRF reranked search (hybrid | vector | bm25)" },
      { method: "POST", path: "/api/py/knowledge/ingest", desc: "Upload PDF/TXT/MD or text (auto-chunked & embedded)" },
      { method: "DELETE", path: "/api/py/knowledge/{id}", desc: "Delete user-owned document" },
    ],
  },
  {
    title: "Multi-Agent LangGraph & HITL Safety",
    icon: Cpu,
    color: "text-violet-400",
    endpoints: [
      { method: "GET", path: "/api/py/calls", desc: "List call logs with 3-agent trace & cost" },
      { method: "POST", path: "/api/py/calls", desc: "Save call & run TriageAnalyst → Auditor → Router" },
      { method: "POST", path: "/api/py/calls/{id}/process", desc: "Re-run multi-agent LangGraph pipeline" },
      { method: "POST", path: "/api/py/calls/{id}/resolve", desc: "HITL action: RESOLVED or ESCALATED" },
      { method: "GET", path: "/api/py/analytics", desc: "Per-user latency, calls, HITL & cost KPIs" },
    ],
  },
  {
    title: "Webhooks, n8n & MCP Server",
    icon: Webhook,
    color: "text-rose-400",
    endpoints: [
      { method: "GET", path: "/api/py/webhooks/settings", desc: "Get user HMAC webhook config" },
      { method: "PUT", path: "/api/py/webhooks/settings", desc: "Update webhook URL & signing secret" },
      { method: "POST", path: "/api/py/webhooks/test", desc: "Send live signed test.ping event" },
      { method: "GET", path: "/api/py/webhooks/events", desc: "View webhook delivery audit log" },
      { method: "GET", path: "/api/py/mcp", desc: "MCP discovery metadata & tool schemas" },
      { method: "POST", path: "/api/py/mcp", desc: "JSON-RPC 2.0 (initialize, tools/list, tools/call)" },
    ],
  },
];

const MCP_SAMPLE = `{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "search_clinic_kb",
    "arguments": { "query": "Star Health cashless", "top_k": 3 }
  }
}`;

const HMAC_SAMPLE = `# Every outbound webhook includes:
X-MediFlow-Event: appointment.booked
X-MediFlow-Signature: sha256=<hmac_sha256_hex(raw_body, signing_secret)>`;

const VOICE_TOOLS = [
  "search_clinic_kb",
  "list_doctors",
  "check_available_slots",
  "book_appointment",
  "get_appointments",
  "cancel_appointment",
  "recall_patient_memory",
  "save_patient_memory",
  "flag_emergency",
  "end_call",
];

const METHOD_STYLE: Record<string, string> = {
  GET: "bg-cyan-500/15 text-cyan-300 border-cyan-500/30",
  POST: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  PUT: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  DELETE: "bg-rose-500/15 text-rose-300 border-rose-500/30",
};

function CopyBlock({ code, label }: { code: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard.writeText(code).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };
  return (
    <div className="rounded-2xl bg-black/40 border border-white/[0.08] overflow-hidden">
      <div className="px-4 py-2 border-b border-white/[0.06] flex items-center justify-between text-[11px]">
        <span className="text-slate-400 font-medium">{label}</span>
        <button
          onClick={copy}
          className="inline-flex items-center gap-1 text-slate-300 hover:text-white cursor-pointer"
        >
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="p-4 text-xs font-mono text-slate-200 overflow-x-auto leading-relaxed">
        {code}
      </pre>
    </div>
  );
}

interface DocsViewProps {
  onOpenMcp: () => void;
}

export function DocsView({ onOpenMcp }: DocsViewProps) {
  return (
    <div className="space-y-6">
      {/* Top Swagger Launcher */}
      <div className="rounded-3xl border border-indigo-400/25 bg-gradient-to-r from-indigo-950/50 via-[#0d1424] to-[#0d1424] p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-white flex items-center gap-2">
            <PlugZap className="w-5 h-5 text-indigo-400" />
            Interactive OpenAPI / Swagger UI
          </h2>
          <p className="text-xs text-slate-300 mt-1">
            Explore and execute every FastAPI endpoint live, view full Pydantic request/response schemas, and inspect OpenAPI JSON.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 shrink-0">
          <a
            href="/api/py/docs"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-semibold transition"
          >
            Open Swagger UI <ExternalLink className="w-3.5 h-3.5" />
          </a>
          <button
            onClick={onOpenMcp}
            className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.09] text-emerald-300 text-xs font-semibold transition cursor-pointer"
          >
            MCP Explorer <PlugZap className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Live Voice Tools Summary */}
      <div className="rounded-3xl border border-white/[0.08] bg-[#0d1424] p-5 space-y-3">
        <h3 className="text-sm font-semibold text-white">
          Live Gemini 4 Voice Tools ({VOICE_TOOLS.length})
        </h3>
        <div className="flex flex-wrap gap-2">
          {VOICE_TOOLS.map((tool) => (
            <span
              key={tool}
              className="px-3 py-1.5 rounded-xl bg-black/30 border border-white/[0.07] font-mono text-[11px] text-emerald-300"
            >
              {tool}()
            </span>
          ))}
        </div>
      </div>

      {/* Code Samples: MCP + HMAC Webhooks */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <CopyBlock code={MCP_SAMPLE} label="MCP JSON-RPC 2.0 Call (POST /api/py/mcp)" />
        <CopyBlock code={HMAC_SAMPLE} label="Outbound Webhook Signature Verification" />
      </div>

      {/* Full Endpoint Reference */}
      <div className="space-y-4">
        {ENDPOINT_GROUPS.map((group) => {
          const Icon = group.icon;
          return (
            <div
              key={group.title}
              className="rounded-3xl border border-white/[0.08] bg-[#0d1424] overflow-hidden"
            >
              <div className="px-5 py-3.5 border-b border-white/[0.07] flex items-center gap-2.5">
                <Icon className={`w-4 h-4 ${group.color}`} />
                <h3 className="text-sm font-semibold text-white">{group.title}</h3>
              </div>
              <div className="divide-y divide-white/[0.05]">
                {group.endpoints.map((ep) => (
                  <div
                    key={`${ep.method}-${ep.path}`}
                    className="px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className={`shrink-0 px-2 py-0.5 rounded-md border font-mono text-[10px] font-semibold ${
                          METHOD_STYLE[ep.method] || "bg-slate-800 text-slate-300"
                        }`}
                      >
                        {ep.method}
                      </span>
                      <code className="font-mono text-slate-200 truncate">{ep.path}</code>
                    </div>
                    <span className="text-slate-400 sm:text-right">{ep.desc}</span>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>

      {/* Eval Harness & CI Notes */}
      <CopyBlock
        code={`# Offline CI-safe evaluation harness (16/16 checks, $0 cost)
python evals/run_evals.py

# With Gemini LLM-as-a-Judge clinical safety scoring (1-5)
python evals/run_evals.py --judge

# Free local n8n workflow demo
npx n8n   # then import n8n/mediflow-workflow.json`}
        label="CLI: Evaluations & Free Local n8n"
      />
    </div>
  );
}
