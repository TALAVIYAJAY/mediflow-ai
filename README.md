# MediFlow AI — Real-Time Voice AI, RAG & Automation Platform

**Live Demo:** [https://mediflow-ai-ashen.vercel.app](https://mediflow-ai-ashen.vercel.app)

A production-grade, clinically safe **Voice AI Clinic Receptionist & Automation Platform** built with **Gemini 4 Live API**, **Next.js (App Router)**, **FastAPI**, **Neon Serverless Postgres (`pgvector`)**, **LangGraph**, and **n8n Webhooks** — deployed as a **single unified project on Vercel**.

## Architecture

```mermaid
flowchart LR
    B["Browser Mic / Speaker<br/>(AudioWorklet 16kHz PCM)"] -- "1. POST /api/py/token<br/>(Rate-Limited)" --> FA["FastAPI Backend<br/>(api/index.py on Vercel)"]
    FA -- "2. Mint Ephemeral Token" --> GA["Gemini Live API Auth"]
    B <-- "3. Direct WebSocket<br/>(Gemini 4 Live Audio)" --> GL["Gemini 4 Live"]
    B -- "4. Live Tool Calls<br/>(RAG + Scheduling)" --> FA
    FA -- "5. Vector Search + SQL" --> DB["Neon Postgres + pgvector"]
    FA -- "6. Post-Call Workflow" --> LG["LangGraph Pipeline<br/>(Extract -> Safety Router -> HITL / Follow-up)"]
    FA -- "7. HMAC-SHA256 Webhooks" --> N8N["n8n / Slack / Email / CRM"]
```

## Key Engineering Highlights
- **Real-Time Speech-to-Speech Voice (`gemini-4-live`)** — Dedicated off-thread `AudioWorklet` capturing 16 kHz PCM in ~64 ms chunks, 24 kHz jitter-buffered playback, and instant barge-in interruption handling.
- **Zero-Exposure Security** — FastAPI mints single-use ephemeral tokens (`uses: 1`, 2 min start window, 15 min expiry) with per-IP rate limiting and a 3-minute demo call cap. `GEMINI_API_KEY` never leaves the server.
- **Neon `pgvector` RAG Knowledge Base** — 16 clinic FAQ, cashless insurance, fee, parking, and lab/ECG prep documents searchable mid-call via `search_clinic_kb(query)` with cosine similarity (`<=>`). Add/delete/search docs live from the UI.
- **Post-Call `LangGraph` Multi-Node Workflow** — Automatically extracts structured `intent`, `urgency`, `summary`, and `confidence` when calls finish; routes emergency or low-confidence calls to a **Human-in-the-Loop (HITL) Queue** and drafts patient follow-up messages for routine bookings.
- **HMAC-Signed Outbound Webhooks + `n8n` Workflow** — Emits `X-MediFlow-Signature: sha256=...` events on `appointment.booked`, `appointment.cancelled`, `emergency.detected`, and `call.processed`, with full delivery audit logs (`webhook_events`). Includes ready-to-import [`n8n/mediflow-workflow.json`](n8n/mediflow-workflow.json).
- **Observability, Evals & CI/CD** — Real-time KPI strip (WS setup latency, calls, bookings, pending HITL, estimated cost), 10-scenario offline eval harness (`evals/run_evals.py`), `Dockerfile`, and GitHub Actions CI (`.github/workflows/ci.yml`).

## Project Structure
```text
mediflow-ai/
├── api/
│   ├── index.py          # FastAPI app (tokens, scheduling, RAG, HITL, webhooks, analytics)
│   ├── rag.py            # Embeddings (768-dim) + clinic FAQ seed corpus
│   ├── webhooks.py       # HMAC-SHA256 signer + outbound webhook dispatcher
│   └── workflow.py       # LangGraph post-call state graph
├── evals/run_evals.py    # 10-scenario automated offline evaluation harness
├── n8n/mediflow-workflow.json  # Ready-to-import n8n event router workflow
├── public/pcm-processor.js     # Off-thread AudioWorklet PCM processor
├── src/
│   ├── app/page.tsx      # Voice console, KPI strip, HITL, RAG, Webhooks & DB hub
│   └── lib/live-client.ts # Direct Gemini Live WebSocket + tool executor
├── .github/workflows/ci.yml    # GitHub Actions CI pipeline
├── Dockerfile            # Container build for Next.js frontend
├── requirements.txt      # Python dependencies for Vercel
└── vercel.json           # Routes /api/py/* to FastAPI
```

## Quick Start (Free n8n Demo)
1. Run `npx n8n` locally (100% free).
2. Import **`n8n/mediflow-workflow.json`**.
3. Copy the Webhook URL (or use a free [webhook.site](https://webhook.site) URL).
4. Paste it into the **Automations** tab in MediFlow AI → click **Save** → **Test Ping**.

## Run Offline Evals
```bash
python evals/run_evals.py
```

## Environment Variables
| Variable | Description |
| :--- | :--- |
| `GEMINI_API_KEY` | Google AI Studio API key (server-side only) |
| `DATABASE_URL` | Neon Serverless Postgres connection string (auto-injected by Vercel Storage) |
| `GEMINI_LIVE_MODEL` | Optional override (default: `gemini-4-live`) |
| `TOKEN_RATE_LIMIT_PER_HOUR` | Optional per-IP call token limit (default: `15`) |
