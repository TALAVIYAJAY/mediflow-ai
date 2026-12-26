"use client";

import React, { useEffect, useState } from "react";
import {
  Check,
  Code2,
  Copy,
  ExternalLink,
  Loader2,
  Play,
  PlugZap,
  X,
} from "lucide-react";

interface McpTool {
  name: string;
  description: string;
  inputSchema?: {
    type?: string;
    properties?: Record<string, { type?: string; description?: string; default?: unknown }>;
    required?: string[];
  };
}

interface McpManifest {
  protocol: string;
  protocolVersion: string;
  endpoint: string;
  tools: McpTool[];
}

interface McpModalProps {
  open: boolean;
  onClose: () => void;
}

export function McpModal({ open, onClose }: McpModalProps) {
  const [manifest, setManifest] = useState<McpManifest | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const [copied, setCopied] = useState(false);
  const [testingTool, setTestingTool] = useState<string | null>(null);
  const [testOutput, setTestOutput] = useState<{ tool: string; data: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setError(null);
    fetch("/api/py/mcp")
      .then((r) => r.json())
      .then((d) => setManifest(d))
      .catch(() => setError("Could not load MCP manifest."))
      .finally(() => setLoading(false));
  }, [open]);

  if (!open) return null;

  const copyManifest = () => {
    if (!manifest) return;
    navigator.clipboard.writeText(JSON.stringify(manifest, null, 2)).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const runLiveTest = async (toolName: string) => {
    setTestingTool(toolName);
    setTestOutput(null);
    try {
      const sampleArgs: Record<string, unknown> =
        toolName === "search_clinic_kb"
          ? { query: "Star Health cashless", top_k: 2 }
          : toolName === "check_available_slots"
          ? { doctor_id: 1, date: new Date().toISOString().split("T")[0] }
          : toolName === "recall_patient_memory"
          ? { patient_phone: "0000000000" }
          : {};

      const res = await fetch("/api/py/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: Date.now(),
          method: "tools/call",
          params: { name: toolName, arguments: sampleArgs },
        }),
      });
      const json = await res.json();
      setTestOutput({ tool: toolName, data: JSON.stringify(json, null, 2) });
    } catch {
      setTestOutput({ tool: toolName, data: '{"error": "Request failed"}' });
    } finally {
      setTestingTool(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        className="fixed inset-0 bg-black/70 backdrop-blur-sm"
        onClick={onClose}
      />

      <div className="relative w-full max-w-3xl max-h-[85vh] rounded-3xl border border-white/[0.1] bg-[#0c1220] shadow-2xl flex flex-col overflow-hidden z-10">
        {/* Header */}
        <div className="px-6 py-4 border-b border-white/[0.07] flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/15 text-emerald-400 flex items-center justify-center shrink-0">
              <PlugZap className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-white truncate">
                MCP Server Explorer
              </h2>
              <p className="text-xs text-slate-400 truncate">
                {manifest
                  ? `${manifest.protocol} • v${manifest.protocolVersion}`
                  : "Model Context Protocol JSON-RPC 2.0"}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => setShowRaw((v) => !v)}
              className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-xs text-slate-200 cursor-pointer"
            >
              <Code2 className="w-3.5 h-3.5" />
              {showRaw ? "Visual View" : "Raw JSON"}
            </button>
            <button
              onClick={copyManifest}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-xs text-slate-200 cursor-pointer"
            >
              {copied ? (
                <Check className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              <span className="hidden sm:inline">{copied ? "Copied" : "Copy"}</span>
            </button>
            <button
              onClick={onClose}
              className="p-1.5 rounded-xl text-slate-400 hover:text-white hover:bg-white/[0.08] cursor-pointer"
              aria-label="Close MCP modal"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {loading ? (
            <div className="py-16 flex items-center justify-center gap-2 text-xs text-slate-400">
              <Loader2 className="w-4 h-4 animate-spin text-emerald-400" />
              Loading MCP server tools...
            </div>
          ) : error ? (
            <div className="p-4 rounded-2xl bg-rose-950/40 border border-rose-500/30 text-xs text-rose-300">
              {error}
            </div>
          ) : manifest && showRaw ? (
            <pre className="p-4 rounded-2xl bg-black/40 border border-white/[0.08] text-xs font-mono text-emerald-200 overflow-x-auto leading-relaxed">
              {JSON.stringify(manifest, null, 2)}
            </pre>
          ) : manifest ? (
            <>
              {/* Endpoint Banner */}
              <div className="p-4 rounded-2xl bg-white/[0.03] border border-white/[0.07] flex flex-wrap items-center justify-between gap-3 text-xs">
                <div>
                  <span className="text-slate-400">JSON-RPC Endpoint: </span>
                  <code className="font-mono text-emerald-300">POST {manifest.endpoint}</code>
                </div>
                <a
                  href="/api/py/mcp"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-slate-400 hover:text-slate-200"
                >
                  Open raw JSON <ExternalLink className="w-3 h-3" />
                </a>
              </div>

              {/* Tool Cards */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {manifest.tools.map((tool) => {
                  const props = tool.inputSchema?.properties || {};
                  const propKeys = Object.keys(props);
                  const required = new Set(tool.inputSchema?.required || []);

                  return (
                    <div
                      key={tool.name}
                      className="rounded-2xl border border-white/[0.08] bg-[#0a0f1c] p-4 flex flex-col justify-between gap-3"
                    >
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <code className="text-xs font-mono font-semibold text-indigo-300">
                            {tool.name}()
                          </code>
                          <button
                            onClick={() => runLiveTest(tool.name)}
                            disabled={testingTool === tool.name}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 text-[10px] font-medium cursor-pointer disabled:opacity-50"
                          >
                            {testingTool === tool.name ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Play className="w-3 h-3" />
                            )}
                            Test
                          </button>
                        </div>
                        <p className="text-xs text-slate-400 leading-relaxed">
                          {tool.description}
                        </p>
                      </div>

                      {propKeys.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-2 border-t border-white/[0.05]">
                          {propKeys.map((pk) => (
                            <span
                              key={pk}
                              className="px-2 py-0.5 rounded-md bg-white/[0.04] text-[10px] font-mono text-slate-300"
                            >
                              {pk}
                              {required.has(pk) ? "*" : ""}:{" "}
                              <span className="text-slate-500">{props[pk]?.type || "any"}</span>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Live Test Output */}
              {testOutput && (
                <div className="rounded-2xl border border-emerald-500/30 bg-emerald-950/20 overflow-hidden">
                  <div className="px-4 py-2 border-b border-emerald-500/20 text-[11px] font-mono text-emerald-300">
                    Live Response: {testOutput.tool}()
                  </div>
                  <pre className="p-4 text-[11px] font-mono text-slate-200 overflow-x-auto max-h-48">
                    {testOutput.data}
                  </pre>
                </div>
              )}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
