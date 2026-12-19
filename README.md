# MediFlow AI — Real-Time Voice Receptionist

**Live Demo:** [https://mediflow-ai-ashen.vercel.app](https://mediflow-ai-ashen.vercel.app)

A clinically safe, real-time **Voice AI Clinic Receptionist** built with **Gemini Live API**, **Next.js (App Router)**, **FastAPI**, and **Neon Serverless Postgres** — deployed as a **single unified project on Vercel**.

## Architecture

```mermaid
flowchart LR
    B["Browser Mic / Speaker<br/>(Next.js UI)"] -- "1. POST /api/py/token" --> FA["FastAPI Backend<br/>(api/index.py on Vercel)"]
    FA -- "2. Mint Ephemeral Token" --> GA["Gemini Live API Auth"]
    B <-- "3. Low-Latency WebSocket<br/>(PCM Audio + Tool Calls)" --> GL["Gemini Live API<br/>(Native Speech-to-Speech)"]
    B -- "4. Live Tool Calls<br/>(/api/py/slots, /appointments, /calls)" --> FA
    FA -- "5. SQL Queries" --> DB["Neon Serverless Postgres"]
```

## Key Features
- **True Speech-to-Speech Voice Calls** — 16 kHz mic capture & 24 kHz native audio playback with instant barge-in (interruption) support.
- **Secure Ephemeral Tokens** — FastAPI mints short-lived Gemini Live tokens so `GEMINI_API_KEY` never reaches the browser.
- **Live Tool Calling During Calls** — Maya can list doctors, check open slots, book appointments, look up bookings, and cancel appointments directly in Neon Postgres mid-conversation.
- **Clinical Emergency Guardrail** — Detects red-flag symptoms (chest pain, stroke signs, trouble breathing, severe bleeding), halts routine booking, gives immediate ER guidance, and logs an emergency alert.
- **Auto-Migrating Neon Postgres** — Tables (`doctors`, `appointments`, `call_logs`) are created and seeded automatically on first API call.

## Environment Variables
| Variable | Description |
| :--- | :--- |
| `GEMINI_API_KEY` | Google AI Studio API key (server-side only) |
| `DATABASE_URL` | Neon Serverless Postgres connection string (auto-injected by Vercel Storage) |
| `GEMINI_LIVE_MODEL` | Optional override (default: `gemini-2.5-flash-native-audio-preview-12-2025`) |

## Project Structure
```text
mediflow-ai/
├── api/index.py          # FastAPI backend (token minting + Neon Postgres REST API)
├── src/
│   ├── app/
│   │   ├── layout.tsx    # App shell & typography
│   │   ├── globals.css   # Tailwind CSS v4 styles
│   │   └── page.tsx      # Voice Call Console, Transcript, Tool Feed & DB Tables
│   └── lib/
│       └── live-client.ts # Browser PCM audio engine & Gemini Live WebSocket client
├── requirements.txt      # Python dependencies for Vercel
├── package.json          # Next.js dependencies
└── vercel.json           # Routes /api/py/* to FastAPI
```

## Deploying on Vercel
1. Push this repo to GitHub and import it in [Vercel](https://vercel.com).
2. Add `GEMINI_API_KEY` in **Project Settings → Environment Variables**.
3. Open the **Storage** tab → **Browse Marketplace** → install **Neon** (Free plan) to auto-inject `DATABASE_URL`.
4. Redeploy — FastAPI docs are available at `/api/py/docs`.
