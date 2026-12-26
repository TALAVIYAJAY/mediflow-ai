"use client";

import React, { useState } from "react";
import { Send, Webhook } from "lucide-react";
import type { WebhookEvent, WebhookSettings } from "./types";

interface AutomationsViewProps {
  settings: WebhookSettings;
  events: WebhookEvent[];
  onChangeSettings: (next: WebhookSettings) => void;
  onRefresh: () => void;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}

export function AutomationsView({
  settings,
  events,
  onChangeSettings,
  onRefresh,
  onNotice,
  onError,
}: AutomationsViewProps) {
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch("/api/py/webhooks/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(settings),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || "Failed to save settings");
      if (json.settings) onChangeSettings(json.settings);
      onNotice("Webhook settings saved.");
    } catch (err) {
      onError(err instanceof Error ? err.message : "Could not save webhook");
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      const res = await fetch("/api/py/webhooks/test", { method: "POST" });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || "Webhook test failed");
      onNotice(
        json.event?.success
          ? `Delivered HTTP ${json.event.http_status} in ${json.event.latency_ms} ms`
          : `Failed: ${json.event?.error_message || "error"}`
      );
      onRefresh();
    } catch (err) {
      onError(err instanceof Error ? err.message : "Webhook test error");
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="space-y-6">
      <form
        onSubmit={handleSave}
        className="rounded-3xl border border-white/[0.08] bg-[#0d1424] p-6 space-y-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-white flex items-center gap-2">
              <Webhook className="w-4 h-4 text-indigo-400" />
              HMAC-SHA256 Webhook Dispatcher
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              Emits signed events on bookings, cancellations, emergencies &amp; processed calls.
              Import <code className="text-emerald-300">n8n/mediflow-workflow.json</code> into free local{" "}
              <code className="text-slate-300">npx n8n</code>.
            </p>
          </div>
          <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={settings.enabled}
              onChange={(e) =>
                onChangeSettings({ ...settings, enabled: e.target.checked })
              }
            />
            Enabled
          </label>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
          <input
            value={settings.target_url}
            onChange={(e) =>
              onChangeSettings({ ...settings, target_url: e.target.value })
            }
            placeholder="https://webhook.site/... or n8n / Slack webhook URL"
            className="md:col-span-6 px-3.5 py-2.5 rounded-xl bg-black/30 border border-white/[0.08] text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-400"
          />
          <input
            value={settings.signing_secret}
            onChange={(e) =>
              onChangeSettings({ ...settings, signing_secret: e.target.value })
            }
            placeholder="Signing secret"
            className="md:col-span-3 px-3.5 py-2.5 rounded-xl bg-black/30 border border-white/[0.08] text-xs font-mono text-white placeholder-slate-500 focus:outline-none focus:border-indigo-400"
          />
          <button
            type="submit"
            disabled={saving}
            className="md:col-span-1 px-3 py-2.5 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-medium cursor-pointer disabled:opacity-50"
          >
            {saving ? "..." : "Save"}
          </button>
          <button
            type="button"
            onClick={handleTest}
            disabled={testing}
            className="md:col-span-2 inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer disabled:opacity-50"
          >
            <Send className="w-3.5 h-3.5" />
            {testing ? "Sending..." : "Test Ping"}
          </button>
        </div>
      </form>

      {/* Delivery Logs */}
      <div className="rounded-3xl border border-white/[0.08] bg-[#0d1424] overflow-hidden">
        <div className="px-5 py-4 border-b border-white/[0.07]">
          <h3 className="text-sm font-semibold text-white">
            Delivery Audit Log ({events.length})
          </h3>
        </div>
        {events.length === 0 ? (
          <p className="text-xs text-slate-500 p-8 text-center">
            No webhook deliveries yet. Paste a free{" "}
            <a
              href="https://webhook.site"
              target="_blank"
              rel="noreferrer"
              className="text-indigo-400 underline"
            >
              webhook.site
            </a>{" "}
            URL above and click <strong>Test Ping</strong>.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-white/[0.02] text-slate-400 border-b border-white/[0.07]">
                <tr>
                  <th className="py-3 px-5">Event</th>
                  <th className="py-3 px-5">Status</th>
                  <th className="py-3 px-5">Latency</th>
                  <th className="py-3 px-5">Target</th>
                  <th className="py-3 px-5">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05]">
                {events.map((ev) => (
                  <tr key={ev.id}>
                    <td className="py-3 px-5 font-mono text-indigo-300">{ev.event_type}</td>
                    <td className="py-3 px-5">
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
                    <td className="py-3 px-5 font-mono text-slate-400">{ev.latency_ms} ms</td>
                    <td className="py-3 px-5 text-slate-400 truncate max-w-[220px]">
                      {ev.target_url}
                    </td>
                    <td className="py-3 px-5 text-slate-500 truncate max-w-[220px]">
                      {ev.error_message || "Signed HMAC-SHA256"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
