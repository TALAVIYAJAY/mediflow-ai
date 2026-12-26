"use client";

import React, { useState } from "react";
import {
  Activity,
  BarChart3,
  BookOpen,
  Calendar,
  ExternalLink,
  FileCode2,
  LogOut,
  Menu,
  Mic,
  RefreshCw,
  ShieldAlert,
  Webhook,
  X,
} from "lucide-react";
import type { AuthUser } from "./AuthScreen";
import type { HealthStatus, NavView } from "./types";

interface AppShellProps {
  activeView: NavView;
  onSelectView: (view: NavView) => void;
  user: AuthUser;
  onLogout: () => void;
  onOpenMcp: () => void;
  health: HealthStatus;
  pendingHitlCount: number;
  loadingDb: boolean;
  onRefresh: () => void;
  children: React.ReactNode;
}

const NAV_ITEMS: Array<{
  id: NavView;
  label: string;
  shortLabel: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: "voice", label: "Voice Studio", shortLabel: "Voice", icon: Mic },
  { id: "appointments", label: "Appointments", shortLabel: "Bookings", icon: Calendar },
  { id: "hitl", label: "HITL Safety", shortLabel: "Safety", icon: ShieldAlert },
  { id: "knowledge", label: "Knowledge RAG", shortLabel: "RAG", icon: BookOpen },
  { id: "automations", label: "Automations", shortLabel: "n8n", icon: Webhook },
  { id: "analytics", label: "Analytics & Calls", shortLabel: "Calls", icon: BarChart3 },
  { id: "docs", label: "Docs & API", shortLabel: "Docs", icon: FileCode2 },
];

const VIEW_META: Record<NavView, { title: string; subtitle: string }> = {
  voice: {
    title: "Voice Studio",
    subtitle: "Real-time speech-to-speech with Gemini 4 Live & tool calling",
  },
  appointments: {
    title: "Appointments & Doctors",
    subtitle: "Live clinic bookings managed via voice and Neon Postgres",
  },
  hitl: {
    title: "HITL Safety Queue",
    subtitle: "Multi-agent escalations for emergency and low-confidence calls",
  },
  knowledge: {
    title: "Knowledge Base (Hybrid RAG)",
    subtitle: "BM25 + pgvector RRF search & PDF chunk ingestion",
  },
  automations: {
    title: "Automations & Webhooks",
    subtitle: "HMAC-SHA256 outbound events for n8n, Slack & CRM",
  },
  analytics: {
    title: "Analytics, Calls & Memory",
    subtitle: "Latency, cost tracking, LangGraph traces & returning patients",
  },
  docs: {
    title: "Docs, Swagger & MCP",
    subtitle: "Full API reference, MCP JSON-RPC 2.0, voice tools & n8n webhooks",
  },
};

export function AppShell({
  activeView,
  onSelectView,
  user,
  onLogout,
  onOpenMcp,
  health,
  pendingHitlCount,
  loadingDb,
  onRefresh,
  children,
}: AppShellProps) {
  const [drawerOpen, setDrawerOpen] = useState(false);

  const handleNav = (id: NavView) => {
    onSelectView(id);
    setDrawerOpen(false);
  };

  const renderSidebarContent = () => (
    <div className="flex flex-col h-full justify-between p-4">
      <div className="space-y-6">
        {/* Brand */}
        <div className="flex items-center justify-between px-2 pt-1">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-indigo-500 via-violet-500 to-cyan-400 flex items-center justify-center shadow-lg shadow-indigo-500/25">
              <Activity className="w-5 h-5 text-white" />
            </div>
            <div>
              <p className="text-sm font-bold text-white tracking-tight leading-none">
                MediFlow AI
              </p>
              <p className="text-[11px] text-slate-400 mt-1">
                Clinical Voice OS
              </p>
            </div>
          </div>
          <button
            onClick={() => setDrawerOpen(false)}
            className="lg:hidden p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/5 cursor-pointer"
            aria-label="Close menu"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Navigation */}
        <nav className="space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeView === item.id;
            const showBadge = item.id === "hitl" && pendingHitlCount > 0;
            return (
              <button
                key={item.id}
                onClick={() => handleNav(item.id)}
                className={`w-full flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition cursor-pointer ${
                  active
                    ? "bg-indigo-500/15 text-white border border-indigo-400/25 shadow-sm"
                    : "text-slate-400 hover:text-slate-100 hover:bg-white/[0.04] border border-transparent"
                }`}
              >
                <span className="flex items-center gap-3">
                  <Icon
                    className={`w-4 h-4 ${
                      active ? "text-indigo-400" : "text-slate-500"
                    }`}
                  />
                  {item.label}
                </span>
                {showBadge && (
                  <span className="px-1.5 py-0.5 text-[10px] font-bold rounded-full bg-rose-500 text-white">
                    {pendingHitlCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Sidebar Footer */}
      <div className="space-y-3 pt-4 border-t border-white/[0.07]">
        {/* User Profile & Logout */}
        <div className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl bg-white/[0.03] border border-white/[0.06]">
          <div className="min-w-0">
            <p className="text-xs font-semibold text-white truncate">
              {user.full_name || "Account"}
            </p>
            <p className="text-[10px] text-slate-400 truncate">{user.email}</p>
          </div>
          <button
            onClick={onLogout}
            title="Sign out"
            className="p-1.5 rounded-lg text-slate-400 hover:text-rose-300 hover:bg-rose-500/10 transition cursor-pointer shrink-0"
            aria-label="Sign out"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>

        <div className="px-3 py-2 rounded-xl bg-white/[0.02] border border-white/[0.05] space-y-1 text-[11px]">
          <div className="flex items-center justify-between">
            <span className="text-slate-400">API Status</span>
            <span className="inline-flex items-center gap-1.5 font-medium text-slate-200">
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  health.status === "healthy" ? "bg-emerald-400" : "bg-rose-400"
                }`}
              />
              {health.status === "healthy" ? "Online" : health.status}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-400">Voice Model</span>
            <span className="font-mono text-indigo-300 truncate max-w-[115px]">
              {health.live_model || "gemini-4-live"}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2 text-[11px]">
          <button
            onClick={() => {
              setDrawerOpen(false);
              onOpenMcp();
            }}
            className="flex items-center justify-center gap-1 py-2 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] text-emerald-300 border border-white/[0.06] transition cursor-pointer"
          >
            MCP
          </button>
          <a
            href="/api/py/docs"
            target="_blank"
            rel="noreferrer"
            className="flex items-center justify-center gap-1 py-2 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] text-indigo-300 border border-white/[0.06] transition"
          >
            Swagger <ExternalLink className="w-3 h-3" />
          </a>
        </div>
      </div>
    </div>
  );

  const meta = VIEW_META[activeView];

  return (
    <div className="min-h-screen flex bg-[#070b14] text-slate-100">
      {/* Desktop Fixed Sidebar */}
      <aside className="hidden lg:block w-60 shrink-0 border-r border-white/[0.07] bg-[#0a0f1c] sticky top-0 h-screen">
        {renderSidebarContent()}
      </aside>

      {/* Mobile Slide-Over Drawer */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => setDrawerOpen(false)}
          />
          <aside className="relative w-64 max-w-[80vw] h-full bg-[#0a0f1c] border-r border-white/[0.08] z-10 shadow-2xl">
            {renderSidebarContent()}
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Clean Minimal Top Bar */}
        <header className="sticky top-0 z-30 h-16 border-b border-white/[0.07] bg-[#070b14]/85 backdrop-blur-xl px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <button
              onClick={() => setDrawerOpen(true)}
              className="lg:hidden p-2 -ml-1 rounded-xl text-slate-300 hover:bg-white/[0.06] cursor-pointer"
              aria-label="Open navigation menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="min-w-0">
              <h1 className="text-base sm:text-lg font-semibold text-white tracking-tight truncate">
                {meta.title}
              </h1>
              <p className="hidden sm:block text-xs text-slate-400 truncate">
                {meta.subtitle}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={onRefresh}
              disabled={loadingDb}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/[0.05] hover:bg-white/[0.09] border border-white/[0.08] text-xs font-medium text-slate-200 transition cursor-pointer disabled:opacity-50"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${loadingDb ? "animate-spin" : ""}`}
              />
              <span className="hidden sm:inline">Refresh</span>
            </button>
          </div>
        </header>

        {/* Spacious Page Canvas */}
        <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-6 pb-24 lg:pb-10">
          {children}
        </main>
      </div>

      {/* Mobile Bottom Quick Nav */}
      <nav className="lg:hidden fixed bottom-0 inset-x-0 z-30 border-t border-white/[0.08] bg-[#0a0f1c]/95 backdrop-blur-xl px-2 py-1.5">
        <div className="grid grid-cols-5 gap-1">
          {NAV_ITEMS.filter((n) => n.id !== "analytics" && n.id !== "docs").map((item) => {
            const Icon = item.icon;
            const active = activeView === item.id;
            const showBadge = item.id === "hitl" && pendingHitlCount > 0;
            return (
              <button
                key={item.id}
                onClick={() => onSelectView(item.id)}
                className={`relative flex flex-col items-center justify-center gap-0.5 py-1.5 rounded-xl text-[10px] font-medium transition cursor-pointer ${
                  active ? "text-indigo-300 bg-indigo-500/15" : "text-slate-400"
                }`}
              >
                <Icon className="w-4 h-4" />
                <span>{item.shortLabel}</span>
                {showBadge && (
                  <span className="absolute top-1 right-3 w-2 h-2 rounded-full bg-rose-500" />
                )}
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
