"use client";

import React, { useState } from "react";
import { Plus, Search, Trash2, Upload } from "lucide-react";
import type { KnowledgeDoc } from "./types";

interface KnowledgeViewProps {
  docs: KnowledgeDoc[];
  onRefresh: () => void;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}

export function KnowledgeView({
  docs,
  onRefresh,
  onNotice,
  onError,
}: KnowledgeViewProps) {
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"hybrid" | "vector" | "bm25">("hybrid");
  const [results, setResults] = useState<KnowledgeDoc[] | null>(null);
  const [meta, setMeta] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState("Policies");
  const [content, setContent] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [ingesting, setIngesting] = useState(false);

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!query.trim()) return;
    const res = await fetch(
      `/api/py/knowledge/search?query=${encodeURIComponent(query.trim())}&top_k=3&mode=${mode}`
    );
    const json = await res.json();
    if (res.ok) {
      setResults(json.results || []);
      setMeta(`${json.engine} (${json.mode}) • ${json.latency_ms} ms`);
    }
  };

  const handleIngest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || (!content.trim() && !file)) return;
    setIngesting(true);
    try {
      const form = new FormData();
      form.append("title", title.trim());
      form.append("category", category.trim() || "Uploaded Doc");
      if (file) form.append("file", file);
      else form.append("text_content", content.trim());
      const res = await fetch("/api/py/knowledge/ingest", { method: "POST", body: form });
      const json = await res.json();
      if (!res.ok) throw new Error(json.detail || "Failed to ingest document");
      setTitle("");
      setContent("");
      setFile(null);
      onNotice(`Ingested ${json.chunks_created} chunk(s) into Neon pgvector.`);
      onRefresh();
    } catch (err) {
      onError(err instanceof Error ? err.message : "Ingestion failed");
    } finally {
      setIngesting(false);
    }
  };

  const handleDelete = async (id: number) => {
    const res = await fetch(`/api/py/knowledge/${id}`, { method: "DELETE" });
    if (res.ok) {
      onNotice("Knowledge document deleted.");
      onRefresh();
    }
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Search Tester Card */}
        <form
          onSubmit={handleSearch}
          className="rounded-3xl border border-white/[0.08] bg-[#0d1424] p-5 space-y-3"
        >
          <h2 className="text-sm font-semibold text-white">
            Hybrid Search Tester (BM25 + pgvector RRF)
          </h2>
          <div className="flex flex-col sm:flex-row gap-2">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-500 absolute left-3 top-2.5" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="e.g. Star Health cashless, ECG prep..."
                className="w-full pl-9 pr-3 py-2 rounded-xl bg-black/30 border border-white/[0.08] text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-400"
              />
            </div>
            <select
              value={mode}
              onChange={(e) => setMode(e.target.value as "hybrid" | "vector" | "bm25")}
              className="px-3 py-2 rounded-xl bg-black/30 border border-white/[0.08] text-xs text-slate-200 focus:outline-none focus:border-indigo-400"
            >
              <option value="hybrid">Hybrid RRF</option>
              <option value="vector">Dense Vector</option>
              <option value="bm25">BM25 Lexical</option>
            </select>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="submit"
              className="px-4 py-2 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-medium cursor-pointer"
            >
              Run Search
            </button>
            {results && (
              <button
                type="button"
                onClick={() => {
                  setResults(null);
                  setMeta(null);
                }}
                className="px-3 py-2 rounded-xl bg-white/[0.06] text-slate-300 text-xs cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>
        </form>

        {/* PDF / Text Ingestion Card */}
        <form
          onSubmit={handleIngest}
          className="rounded-3xl border border-white/[0.08] bg-[#0d1424] p-5 space-y-3"
        >
          <h2 className="text-sm font-semibold text-white flex items-center gap-2">
            <Upload className="w-4 h-4 text-emerald-400" />
            Chunk &amp; Ingest PDF / Text
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Document title"
              className="sm:col-span-2 px-3 py-2 rounded-xl bg-black/30 border border-white/[0.08] text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-400"
            />
            <input
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder="Category"
              className="px-3 py-2 rounded-xl bg-black/30 border border-white/[0.08] text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-400"
            />
          </div>
          <input
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder="Paste policy text (auto-chunked) or attach a PDF/TXT file..."
            className="w-full px-3 py-2 rounded-xl bg-black/30 border border-white/[0.08] text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-400"
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <input
              type="file"
              accept=".pdf,.txt,.md"
              onChange={(e) => setFile(e.target.files?.[0] || null)}
              className="text-[11px] text-slate-400 max-w-full file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:bg-white/[0.08] file:text-slate-200 file:text-[11px] file:cursor-pointer"
            />
            <button
              type="submit"
              disabled={ingesting}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium cursor-pointer disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" />
              {ingesting ? "Ingesting..." : "Ingest"}
            </button>
          </div>
        </form>
      </div>

      {/* Search Results */}
      {results && (
        <div className="rounded-3xl border border-indigo-400/30 bg-indigo-950/20 p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-indigo-300">
              Top {results.length} Retrieved Matches
            </span>
            <span className="font-mono text-slate-400">{meta}</span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {results.map((doc) => (
              <div
                key={doc.id}
                className="p-4 rounded-2xl bg-[#0a0f1c] border border-white/[0.07] text-xs space-y-2"
              >
                <p className="font-semibold text-white">{doc.title}</p>
                <p className="font-mono text-[10px] text-emerald-400">
                  vec {doc.vector_score?.toFixed(3)} • bm25 {doc.bm25_score?.toFixed(2)} • rrf{" "}
                  {doc.rrf_score?.toFixed(4)}
                </p>
                <p className="text-slate-400 leading-relaxed">{doc.content}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Indexed Docs Grid */}
      <div className="space-y-3">
        <p className="text-xs font-medium text-slate-400">
          Indexed Clinic Knowledge ({docs.length} chunks)
        </p>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {docs.map((doc) => (
            <div
              key={doc.id}
              className="rounded-2xl border border-white/[0.07] bg-[#0d1424] p-4 flex flex-col justify-between gap-2 hover:border-white/[0.15] transition"
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-300 font-medium">
                    {doc.category}
                  </span>
                  <button
                    onClick={() => handleDelete(doc.id)}
                    className="text-slate-500 hover:text-rose-400 cursor-pointer"
                    aria-label="Delete document"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
                <h3 className="text-sm font-semibold text-white mt-2">{doc.title}</h3>
                <p className="text-xs text-slate-400 mt-1.5 leading-relaxed line-clamp-4">
                  {doc.content}
                </p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
