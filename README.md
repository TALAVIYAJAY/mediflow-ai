# MediFlow AI — Real-Time Voice AI, Hybrid RAG, Multi-Agent & Automation Platform

**Live Demo:** [https://mediflow-ai-ashen.vercel.app](https://mediflow-ai-ashen.vercel.app)

A production-grade, clinically safe **Voice AI Clinic Receptionist & Automation Platform** built with **Gemini 4 Live API**, **Next.js (App Router)**, **FastAPI**, **Neon Serverless Postgres (`pgvector`)**, **Multi-Agent LangGraph**, **MCP JSON-RPC 2.0**, and **n8n Webhooks** — deployed as a **single unified project on Vercel**.

## Architecture

```mermaid
flowchart LR
    B["Browser Mic / Speaker<br/>(AudioWorklet 16kHz PCM)"] -- "1. POST /api/py/token<br/>(Rate-Limited)" --> FA["FastAPI Backend<br/>(api/index.py on Vercel)"]
    FA -- "2. Mint Ephemeral Token" --> GA["Gemini Live API Auth"]
    B <-- "3. Direct WebSocket<br/>(Gemini 4 Live Audio)" --> GL["Gemini 4 Live"]
    B -- "4. 9 Live Tool Calls<br/>(Hybrid RAG + Memory + Booking)" --> FA
    FA -- "5. Hybrid BM25 + pgvector<br/>+ Patient Memory" --> DB["Neon Postgres + pgvector"]
    FA -- "6. 3-Agent LangGraph<br/>(Analyst -> Auditor -> Escalation/Comms)" --> LG["Multi-Agent Pipeline"]
    FA -- "7. HMAC-SHA256 Webhooks" --> N8N["n8n / Slack / Email / CRM"]
    MCP["MCP Clients<br/>(Claude / Cursor)"] <-- "JSON-RPC 2.0<br/>POST /api/py/mcp" --> FA
```

## Complete AI Engineering Coverage (v2.1)
- **Real-Time Speech-to-Speech Voice (`gemini-4-live`)** — Off-thread `AudioWorklet` (16 kHz PCM, ~64 ms chunks), 24 kHz jitter-buffered playback, barge-in interruption.
- **Hybrid RAG (BM25 + `pgvector` + RRF Reranking)** — Combines dense cosine similarity with Okapi BM25 lexical search via Reciprocal Rank Fusion (`mode=hybrid|vector|bm25`).
- **PDF & Long-Document Chunking Pipeline** — Upload `.pdf` / `.txt` / `.md` or paste long docs via `POST /api/py/knowledge/ingest` with overlapping boundary-aware chunking.
- **Persistent Long-Term Patient Memory** — `patient_memory` table + live `recall_patient_memory` / `save_patient_memory` tools so returning callers are remembered across sessions.
- **3-Agent Collaborative `LangGraph` Pipeline** — `TriageAnalystAgent` → `ComplianceAuditorAgent` (independently catches missed red flags & low confidence) → `EscalationAgent` (HITL queue) OR `PatientCommsAgent` (draft follow-up).
- **Model Context Protocol (MCP) Server** — Standard JSON-RPC 2.0 endpoint at **`/api/py/mcp`** (`initialize`, `tools/list`, `tools/call`).
- **HMAC-Signed Outbound Webhooks + `n8n`** — `X-MediFlow-Signature: sha256=...` events + delivery audit logs + ready-to-import [`n8n/mediflow-workflow.json`](n8n/mediflow-workflow.json).
- **Observability, Evals & LLM-as-a-Judge** — KPI strip (WS setup latency, calls, bookings, HITL, est. cost), 16-scenario CI eval harness (`evals/run_evals.py`), optional **`--judge`** Gemini scoring mode, `Dockerfile`, and GitHub Actions CI.

## Run Evaluations
```bash
python evals/run_evals.py          # 16 deterministic offline checks ($0, CI-safe)
python evals/run_evals.py --judge  # Includes Gemini LLM-as-a-Judge scoring
```

## Environment Variables
| Variable | Description |
| :--- | :--- |
| `GEMINI_API_KEY` | Google AI Studio API key (server-side only) |
| `DATABASE_URL` | Neon Serverless Postgres URL (auto-injected by Vercel Storage) |
| `GEMINI_LIVE_MODEL` | Optional override (default: `gemini-4-live`) |
| `TOKEN_RATE_LIMIT_PER_HOUR` | Optional per-IP call token limit (default: `15`) |
