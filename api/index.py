import os
import secrets
import sys
import time
from collections import defaultdict, deque
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Deque, Dict, Optional

# Ensure sibling modules (rag.py, webhooks.py, workflow.py) import cleanly on Vercel & locally
_API_DIR = os.path.dirname(os.path.abspath(__file__))
if _API_DIR not in sys.path:
    sys.path.insert(0, _API_DIR)

from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from google import genai
from pydantic import BaseModel, Field
import psycopg
from psycopg.rows import dict_row

from mcp_server import MCP_PROTOCOL_VERSION, MCP_TOOLS, handle_mcp_request
from rag import (
    SEED_KNOWLEDGE_DOCS,
    chunk_text,
    cosine_similarity,
    embed_text,
    extract_text_from_pdf_bytes,
    hybrid_rrf_rerank,
    vector_to_pg_literal,
)
from webhooks import dispatch_webhook_sync
from workflow import HAS_LANGGRAPH, run_post_call_workflow

# Load .env.local when running locally (Vercel injects env vars directly)
load_dotenv(".env.local")
load_dotenv()

CLINIC_TIME_SLOTS = [
    "09:00",
    "09:30",
    "10:00",
    "10:30",
    "11:00",
    "11:30",
    "14:00",
    "14:30",
    "15:00",
    "15:30",
    "16:00",
    "16:30",
]

DEFAULT_LIVE_MODEL = os.getenv("GEMINI_LIVE_MODEL", "gemini-4-live")
TOKEN_RATE_LIMIT_PER_HOUR = int(os.getenv("TOKEN_RATE_LIMIT_PER_HOUR", "15"))

# Estimated Gemini Live audio session cost ($/minute approximation for observability strip)
EST_COST_PER_MIN_USD = 0.015

# Lightweight in-memory sliding-window rate limiter for /api/py/token
_token_hits: Dict[str, Deque[float]] = defaultdict(deque)

app = FastAPI(
    title="MediFlow AI — Voice AI & Automation Platform",
    description=(
        "FastAPI backend powering Gemini Live API ephemeral tokens, Neon pgvector RAG, "
        "LangGraph post-call safety/HITL workflows, and HMAC-signed webhooks for n8n."
    ),
    version="2.0.0",
    docs_url="/api/py/docs",
    openapi_url="/api/py/openapi.json",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

_db_initialized = False
_pgvector_enabled = False


def get_database_url() -> str:
    url = (
        os.getenv("DATABASE_URL")
        or os.getenv("POSTGRES_URL")
        or os.getenv("STORAGE_DATABASE_URL")
        or os.getenv("STORAGE_POSTGRES_URL")
    )
    if not url:
        raise HTTPException(
            status_code=500,
            detail="DATABASE_URL is not configured. Connect Neon Postgres in Vercel Storage.",
        )
    return url


@contextmanager
def get_conn():
    url = get_database_url()
    with psycopg.connect(url, row_factory=dict_row) as conn:
        yield conn


def _check_rate_limit(client_ip: str) -> None:
    now = time.time()
    window = 3600.0
    dq = _token_hits[client_ip]
    while dq and now - dq[0] > window:
        dq.popleft()
    if len(dq) >= TOKEN_RATE_LIMIT_PER_HOUR:
        retry_after = int(window - (now - dq[0])) + 1
        raise HTTPException(
            status_code=429,
            detail=f"Rate limit reached ({TOKEN_RATE_LIMIT_PER_HOUR} demo calls/hour). Try again in {retry_after}s.",
        )
    dq.append(now)


def ensure_db() -> None:
    """Idempotently creates/migrates all tables and seeds doctors + clinic KB on first DB access."""
    global _db_initialized, _pgvector_enabled
    if _db_initialized:
        return

    with get_conn() as conn:
        with conn.cursor() as cur:
            # 1. Try enabling pgvector extension (supported natively on Neon)
            try:
                cur.execute("CREATE EXTENSION IF NOT EXISTS vector;")
                conn.commit()
                _pgvector_enabled = True
            except Exception:
                conn.rollback()
                _pgvector_enabled = False

            # 2. Core tables
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS doctors (
                    id SERIAL PRIMARY KEY,
                    name TEXT NOT NULL UNIQUE,
                    specialty TEXT NOT NULL,
                    available_days TEXT NOT NULL,
                    slot_duration_min INTEGER NOT NULL DEFAULT 30
                );
                """
            )
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS appointments (
                    id SERIAL PRIMARY KEY,
                    patient_name TEXT NOT NULL,
                    patient_phone TEXT NOT NULL,
                    doctor_id INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
                    appointment_date DATE NOT NULL,
                    time_slot TEXT NOT NULL,
                    reason TEXT NOT NULL DEFAULT 'General consultation',
                    status TEXT NOT NULL DEFAULT 'CONFIRMED',
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                """
            )
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS call_logs (
                    id SERIAL PRIMARY KEY,
                    duration_sec INTEGER NOT NULL DEFAULT 0,
                    transcript TEXT NOT NULL DEFAULT '',
                    summary TEXT NOT NULL DEFAULT '',
                    is_emergency BOOLEAN NOT NULL DEFAULT FALSE,
                    appointment_id INTEGER REFERENCES appointments(id) ON DELETE SET NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                """
            )

            # Safe additive migrations for LangGraph HITL & observability fields
            for alter_sql in (
                "ALTER TABLE call_logs ADD COLUMN IF NOT EXISTS intent TEXT DEFAULT 'GENERAL_INQUIRY';",
                "ALTER TABLE call_logs ADD COLUMN IF NOT EXISTS urgency TEXT DEFAULT 'LOW';",
                "ALTER TABLE call_logs ADD COLUMN IF NOT EXISTS confidence REAL DEFAULT 0.85;",
                "ALTER TABLE call_logs ADD COLUMN IF NOT EXISTS needs_review BOOLEAN DEFAULT FALSE;",
                "ALTER TABLE call_logs ADD COLUMN IF NOT EXISTS review_status TEXT DEFAULT 'AUTO_RESOLVED';",
                "ALTER TABLE call_logs ADD COLUMN IF NOT EXISTS followup_message TEXT DEFAULT '';",
                "ALTER TABLE call_logs ADD COLUMN IF NOT EXISTS setup_latency_ms INTEGER DEFAULT 0;",
                "ALTER TABLE call_logs ADD COLUMN IF NOT EXISTS tool_calls_count INTEGER DEFAULT 0;",
                "ALTER TABLE call_logs ADD COLUMN IF NOT EXISTS est_cost_usd REAL DEFAULT 0;",
                "ALTER TABLE call_logs ADD COLUMN IF NOT EXISTS workflow_engine TEXT DEFAULT 'langgraph';",
                "ALTER TABLE call_logs ADD COLUMN IF NOT EXISTS staff_note TEXT DEFAULT '';",
                "ALTER TABLE call_logs ADD COLUMN IF NOT EXISTS audit_notes TEXT DEFAULT '';",
                "ALTER TABLE call_logs ADD COLUMN IF NOT EXISTS agent_trace JSONB DEFAULT '[]'::jsonb;",
            ):
                cur.execute(alter_sql)

            # 2b. Persistent long-term patient memory
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS patient_memory (
                    id SERIAL PRIMARY KEY,
                    patient_phone TEXT NOT NULL UNIQUE,
                    patient_name TEXT NOT NULL DEFAULT '',
                    preferred_doctor TEXT NOT NULL DEFAULT '',
                    preferences_note TEXT NOT NULL DEFAULT '',
                    last_summary TEXT NOT NULL DEFAULT '',
                    visit_count INTEGER NOT NULL DEFAULT 1,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                """
            )

            # 3. Knowledge base table (pgvector if available, else JSON float array fallback)
            if _pgvector_enabled:
                cur.execute(
                    """
                    CREATE TABLE IF NOT EXISTS clinic_knowledge (
                        id SERIAL PRIMARY KEY,
                        title TEXT NOT NULL UNIQUE,
                        category TEXT NOT NULL DEFAULT 'General',
                        content TEXT NOT NULL,
                        embedding vector(768),
                        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                    );
                    """
                )
            else:
                cur.execute(
                    """
                    CREATE TABLE IF NOT EXISTS clinic_knowledge (
                        id SERIAL PRIMARY KEY,
                        title TEXT NOT NULL UNIQUE,
                        category TEXT NOT NULL DEFAULT 'General',
                        content TEXT NOT NULL,
                        embedding JSONB,
                        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                    );
                    """
                )

            # 4. Webhooks tables
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS webhook_settings (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    target_url TEXT NOT NULL DEFAULT '',
                    signing_secret TEXT NOT NULL DEFAULT '',
                    enabled BOOLEAN NOT NULL DEFAULT TRUE,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                """
            )
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS webhook_events (
                    id SERIAL PRIMARY KEY,
                    event_type TEXT NOT NULL,
                    target_url TEXT NOT NULL,
                    payload JSONB NOT NULL,
                    http_status INTEGER NOT NULL DEFAULT 0,
                    latency_ms INTEGER NOT NULL DEFAULT 0,
                    success BOOLEAN NOT NULL DEFAULT FALSE,
                    error_message TEXT NOT NULL DEFAULT '',
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                """
            )

            # Seed doctors if empty
            cur.execute("SELECT COUNT(*)::int AS cnt FROM doctors;")
            if (cur.fetchone() or {}).get("cnt", 0) == 0:
                cur.execute(
                    """
                    INSERT INTO doctors (name, specialty, available_days, slot_duration_min)
                    VALUES
                        ('Dr. Ananya Sharma', 'Cardiology', 'Mon–Sat', 30),
                        ('Dr. Rohan Mehta', 'General Physician', 'Mon–Sat', 30),
                        ('Dr. Priya Nair', 'Orthopedics', 'Mon–Fri', 30),
                        ('Dr. Vikram Patel', 'Dermatology', 'Tue–Sat', 30),
                        ('Dr. Kavita Rao', 'Pediatrics', 'Mon–Sat', 30)
                    ON CONFLICT (name) DO NOTHING;
                    """
                )

            # Seed webhook settings row if empty
            cur.execute("SELECT COUNT(*)::int AS cnt FROM webhook_settings WHERE id = 1;")
            if (cur.fetchone() or {}).get("cnt", 0) == 0:
                default_secret = "whsec_" + secrets.token_hex(12)
                cur.execute(
                    """
                    INSERT INTO webhook_settings (id, target_url, signing_secret, enabled)
                    VALUES (1, '', %s, TRUE)
                    ON CONFLICT (id) DO NOTHING;
                    """,
                    (default_secret,),
                )

            # Seed clinic knowledge base docs if empty (fast local vectors on cold start)
            cur.execute("SELECT COUNT(*)::int AS cnt FROM clinic_knowledge;")
            if (cur.fetchone() or {}).get("cnt", 0) == 0:
                for doc in SEED_KNOWLEDGE_DOCS:
                    vec = embed_text(f"{doc['title']} {doc['category']} {doc['content']}", prefer_api=False)
                    if _pgvector_enabled:
                        cur.execute(
                            """
                            INSERT INTO clinic_knowledge (title, category, content, embedding)
                            VALUES (%s, %s, %s, %s::vector)
                            ON CONFLICT (title) DO NOTHING;
                            """,
                            (doc["title"], doc["category"], doc["content"], vector_to_pg_literal(vec)),
                        )
                    else:
                        import json as _json
                        cur.execute(
                            """
                            INSERT INTO clinic_knowledge (title, category, content, embedding)
                            VALUES (%s, %s, %s, %s::jsonb)
                            ON CONFLICT (title) DO NOTHING;
                            """,
                            (doc["title"], doc["category"], doc["content"], _json.dumps(vec)),
                        )

        conn.commit()
    _db_initialized = True


def _emit_webhook_event(event_type: str, data: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Dispatches webhook if configured and enabled, logging delivery outcome to Neon."""
    try:
        with get_conn() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT target_url, signing_secret, enabled FROM webhook_settings WHERE id = 1;")
                cfg = cur.fetchone()
        if not cfg or not cfg.get("enabled") or not (cfg.get("target_url") or "").strip():
            return None

        result = dispatch_webhook_sync(
            target_url=cfg["target_url"].strip(),
            event_type=event_type,
            data=data,
            signing_secret=cfg.get("signing_secret") or "mediflow_webhook_secret",
        )

        import json as _json
        with get_conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO webhook_events
                        (event_type, target_url, payload, http_status, latency_ms, success, error_message)
                    VALUES (%s, %s, %s::jsonb, %s, %s, %s, %s)
                    RETURNING id, event_type, target_url, http_status, latency_ms, success, error_message, created_at;
                    """,
                    (
                        result["event_type"],
                        result["target_url"],
                        _json.dumps(result["payload"], default=str),
                        result["http_status"],
                        result["latency_ms"],
                        result["success"],
                        result["error_message"],
                    ),
                )
                logged = cur.fetchone()
            conn.commit()
        return logged
    except Exception:
        return None


def build_system_instruction(today_iso: str) -> str:
    return f"""You are Maya, the calm, friendly, and clinically safe AI Voice Receptionist for MediFlow Clinic.
Today's date is {today_iso}.

CORE RESPONSIBILITIES:
1. Greet callers warmly and briefly (1-2 short sentences — this is a live voice call).
2. Help patients:
   - Answer clinic FAQs, fees, cashless insurance, parking, hours, or test prep using search_clinic_kb
   - Browse clinic doctors and specialties using list_doctors
   - Check real available appointment slots using check_available_slots
   - Book appointments using book_appointment (collect patient name, phone number, doctor, date, time slot, and brief reason)
   - Look up existing appointments using get_appointments
   - Cancel existing appointments using cancel_appointment
   - Recall returning patient preferences using recall_patient_memory once they share their phone number
   - Save patient preferences (preferred doctor, language, accessibility, allergies) using save_patient_memory
3. Always speak naturally and concisely. Never read raw JSON or markdown formatting out loud.

GROUNDING RULE:
- Whenever a caller asks about fees, insurance partners, cashless claims, lab/ECG preparation, parking, address, cancellation rules, or clinic hours, ALWAYS call search_clinic_kb first and answer accurately from the retrieved clinic document. Do not guess policies.

CLINICAL SAFETY GUARDRAIL (HIGHEST PRIORITY):
- If the caller mentions ANY life-threatening emergency symptoms — such as chest pain, heart attack, pressure radiating to arm/jaw, difficulty breathing, stroke signs (facial droop, slurred speech, sudden numbness), severe bleeding, loss of consciousness, or suicidal crisis:
  1. STOP normal scheduling immediately.
  2. Urgently tell them to call emergency services (108 / 112 / 911) or go to the nearest Emergency Room right now.
  3. Call the flag_emergency tool with a short summary of the symptoms so the clinic is alerted.
  4. Do NOT book a routine outpatient slot for an acute emergency.

BOOKING RULES:
- Always call check_available_slots BEFORE calling book_appointment to verify the slot is free.
- Confirm the patient's name, doctor, date, and time clearly before finalizing.
- Convert relative dates like "tomorrow" or "Monday" into YYYY-MM-DD format based on today ({today_iso}).
- After booking, read back the confirmation ID and appointment details clearly.
- Clinic hours: Morning 09:00–12:00, Afternoon 14:00–17:00.
- Always format spoken times cleanly in standard colon notation like "9:00 AM", "11:30 AM", "2:00 PM", and "4:30 PM".

ENDING THE CALL:
- When the caller says goodbye, "thank you", "that's all", or clearly finishes the conversation, give a brief warm farewell and call the end_call tool to hang up automatically."""


VOICE_TOOL_DECLARATIONS = [
    {
        "functionDeclarations": [
            {
                "name": "search_clinic_kb",
                "description": "Search MediFlow Clinic's pgvector knowledge base for insurance partners, fees, hours, parking, cancellation policies, and ECG/lab test preparation instructions.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "query": {
                            "type": "STRING",
                            "description": "The caller's question or topic, e.g. 'Star Health cashless insurance' or 'ECG preparation'.",
                        },
                    },
                    "required": ["query"],
                },
            },
            {
                "name": "list_doctors",
                "description": "List all available doctors at MediFlow Clinic with their specialty and working days.",
                "parameters": {"type": "OBJECT", "properties": {}},
            },
            {
                "name": "check_available_slots",
                "description": "Check open appointment time slots for a specific doctor on a specific date.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "doctor_id": {"type": "INTEGER", "description": "Numeric ID of the doctor from list_doctors."},
                        "date": {"type": "STRING", "description": "Appointment date in YYYY-MM-DD format."},
                    },
                    "required": ["doctor_id", "date"],
                },
            },
            {
                "name": "book_appointment",
                "description": "Book a confirmed appointment slot in the clinic database. Always check availability first.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "patient_name": {"type": "STRING", "description": "Full name of the patient."},
                        "patient_phone": {"type": "STRING", "description": "Patient phone number."},
                        "doctor_id": {"type": "INTEGER", "description": "Numeric ID of the doctor."},
                        "date": {"type": "STRING", "description": "Date in YYYY-MM-DD format."},
                        "time_slot": {"type": "STRING", "description": "24-hour slot time, e.g. '09:30' or '14:00'."},
                        "reason": {"type": "STRING", "description": "Brief reason for the visit."},
                    },
                    "required": ["patient_name", "patient_phone", "doctor_id", "date", "time_slot", "reason"],
                },
            },
            {
                "name": "get_appointments",
                "description": "Find existing appointments by patient name or phone number.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "query": {"type": "STRING", "description": "Patient name (partial match) or phone number."},
                    },
                    "required": ["query"],
                },
            },
            {
                "name": "cancel_appointment",
                "description": "Cancel a previously booked appointment by its confirmation ID.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "appointment_id": {"type": "INTEGER", "description": "Numeric confirmation ID to cancel."},
                    },
                    "required": ["appointment_id"],
                },
            },
            {
                "name": "flag_emergency",
                "description": "Alert the clinic immediately when a caller reports life-threatening emergency symptoms.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "symptoms_summary": {"type": "STRING", "description": "Short summary of emergency symptoms."},
                    },
                    "required": ["symptoms_summary"],
                },
            },
            {
                "name": "recall_patient_memory",
                "description": "Recall persistent long-term memory (name, preferred doctor, notes, last summary) for a returning caller by phone number.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "patient_phone": {"type": "STRING", "description": "Caller phone number."},
                    },
                    "required": ["patient_phone"],
                },
            },
            {
                "name": "save_patient_memory",
                "description": "Save or update long-term preferences for a patient so future calls remember them.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "patient_phone": {"type": "STRING", "description": "Caller phone number."},
                        "patient_name": {"type": "STRING", "description": "Patient name."},
                        "preferred_doctor": {"type": "STRING", "description": "Preferred doctor name, if stated."},
                        "preferences_note": {"type": "STRING", "description": "Allergies, accessibility, or timing preference."},
                    },
                    "required": ["patient_phone"],
                },
            },
            {
                "name": "end_call",
                "description": "Gracefully end and disconnect the live voice call once the conversation is complete and you have said goodbye.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "reason": {"type": "STRING", "description": "Brief reason for ending the call (e.g. 'booking complete', 'caller thanked and said goodbye')."},
                    },
                    "required": ["reason"],
                },
            },
        ]
    }
]


# ---------------------------------------------------------------------------
# Pydantic Schemas
# ---------------------------------------------------------------------------
class CreateAppointmentRequest(BaseModel):
    patient_name: str = Field(..., min_length=2, max_length=120)
    patient_phone: str = Field(..., min_length=5, max_length=30)
    doctor_id: int = Field(..., gt=0)
    date: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    time_slot: str = Field(..., min_length=4, max_length=10)
    reason: str = Field(default="General consultation", min_length=1, max_length=300)


class CreateCallLogRequest(BaseModel):
    duration_sec: int = Field(default=0, ge=0)
    transcript: str = Field(default="")
    summary: str = Field(default="", max_length=500)
    is_emergency: bool = Field(default=False)
    appointment_id: Optional[int] = Field(default=None, gt=0)
    setup_latency_ms: int = Field(default=0, ge=0)
    tool_calls_count: int = Field(default=0, ge=0)


class ResolveCallRequest(BaseModel):
    review_status: str = Field(default="RESOLVED", pattern=r"^(RESOLVED|ESCALATED|PENDING)$")
    staff_note: str = Field(default="", max_length=400)


class CreateKnowledgeRequest(BaseModel):
    title: str = Field(..., min_length=3, max_length=160)
    category: str = Field(default="General", min_length=2, max_length=60)
    content: str = Field(..., min_length=10, max_length=2000)


class WebhookSettingsRequest(BaseModel):
    target_url: str = Field(default="", max_length=500)
    signing_secret: str = Field(default="", max_length=120)
    enabled: bool = Field(default=True)


class SaveMemoryRequest(BaseModel):
    patient_phone: str = Field(..., min_length=4, max_length=40)
    patient_name: str = Field(default="", max_length=120)
    preferred_doctor: str = Field(default="", max_length=120)
    preferences_note: str = Field(default="", max_length=400)
    last_summary: str = Field(default="", max_length=400)


# ---------------------------------------------------------------------------
# Core & Voice Token Routes
# ---------------------------------------------------------------------------
@app.get("/api/py/health")
def health_check():
    return {
        "status": "healthy",
        "version": "2.1.0",
        "backend": "FastAPI on Vercel",
        "live_model": DEFAULT_LIVE_MODEL,
        "langgraph_enabled": HAS_LANGGRAPH,
        "pgvector_enabled": _pgvector_enabled,
        "mcp_endpoint": "/api/py/mcp",
        "has_gemini_key": bool(os.getenv("GEMINI_API_KEY")),
        "has_database_url": bool(
            os.getenv("DATABASE_URL")
            or os.getenv("POSTGRES_URL")
            or os.getenv("STORAGE_DATABASE_URL")
            or os.getenv("STORAGE_POSTGRES_URL")
        ),
    }


@app.post("/api/py/token")
def create_live_token(request: Request):
    client_ip = (
        request.headers.get("x-forwarded-for", "").split(",")[0].strip()
        or (request.client.host if request.client else "unknown")
    )
    _check_rate_limit(client_ip)

    api_key = os.getenv("GEMINI_API_KEY")
    if not api_key:
        raise HTTPException(
            status_code=500,
            detail="GEMINI_API_KEY is not configured on the server. Add it in Vercel Environment Variables.",
        )

    try:
        client = genai.Client(api_key=api_key, http_options={"api_version": "v1alpha"})
        now = datetime.now(timezone.utc)
        token = client.auth_tokens.create(
            config={
                "uses": 1,
                "expire_time": (now + timedelta(minutes=15)).isoformat(),
                "new_session_expire_time": (now + timedelta(minutes=2)).isoformat(),
            }
        )
        if not token or not token.name:
            raise HTTPException(status_code=502, detail="Failed to mint ephemeral Gemini Live token.")

        today_iso = now.strftime("%Y-%m-%d")
        return {
            "token": token.name,
            "model": DEFAULT_LIVE_MODEL,
            "systemInstruction": build_system_instruction(today_iso),
            "tools": VOICE_TOOL_DECLARATIONS,
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Could not create Live API token: {exc}")


# ---------------------------------------------------------------------------
# Phase 1: pgvector Clinic Knowledge Base (RAG)
# ---------------------------------------------------------------------------
@app.get("/api/py/knowledge")
def list_knowledge():
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, title, category, content, created_at
                FROM clinic_knowledge
                ORDER BY category ASC, id ASC;
                """
            )
            docs = cur.fetchall()
    return {"docs": docs, "pgvector_enabled": _pgvector_enabled}


@app.post("/api/py/knowledge", status_code=201)
def add_knowledge_doc(payload: CreateKnowledgeRequest):
    ensure_db()
    vec = embed_text(f"{payload.title} {payload.category} {payload.content}", prefer_api=False)
    with get_conn() as conn:
        with conn.cursor() as cur:
            if _pgvector_enabled:
                cur.execute(
                    """
                    INSERT INTO clinic_knowledge (title, category, content, embedding)
                    VALUES (%s, %s, %s, %s::vector)
                    ON CONFLICT (title) DO UPDATE
                      SET category = EXCLUDED.category,
                          content = EXCLUDED.content,
                          embedding = EXCLUDED.embedding
                    RETURNING id, title, category, content, created_at;
                    """,
                    (payload.title.strip(), payload.category.strip(), payload.content.strip(), vector_to_pg_literal(vec)),
                )
            else:
                import json as _json
                cur.execute(
                    """
                    INSERT INTO clinic_knowledge (title, category, content, embedding)
                    VALUES (%s, %s, %s, %s::jsonb)
                    ON CONFLICT (title) DO UPDATE
                      SET category = EXCLUDED.category,
                          content = EXCLUDED.content,
                          embedding = EXCLUDED.embedding
                    RETURNING id, title, category, content, created_at;
                    """,
                    (payload.title.strip(), payload.category.strip(), payload.content.strip(), _json.dumps(vec)),
                )
            doc = cur.fetchone()
        conn.commit()
    return {"doc": doc}


@app.delete("/api/py/knowledge/{doc_id}")
def delete_knowledge_doc(doc_id: int):
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM clinic_knowledge WHERE id = %s RETURNING id;", (doc_id,))
            deleted = cur.fetchone()
        conn.commit()
    if not deleted:
        raise HTTPException(status_code=404, detail=f"Knowledge document #{doc_id} not found.")
    return {"deleted_id": deleted["id"]}


@app.get("/api/py/knowledge/search")
def search_knowledge(
    query: str = Query(..., min_length=2),
    top_k: int = Query(default=3, ge=1, le=10),
    mode: str = Query(default="hybrid", pattern=r"^(hybrid|vector|bm25)$"),
):
    ensure_db()
    q_vec = embed_text(query, prefer_api=False)
    start = time.perf_counter()

    with get_conn() as conn:
        with conn.cursor() as cur:
            if _pgvector_enabled:
                vec_lit = vector_to_pg_literal(q_vec)
                cur.execute(
                    """
                    SELECT
                        id,
                        title,
                        category,
                        content,
                        (1 - (embedding <=> %s::vector))::float AS vector_score
                    FROM clinic_knowledge
                    ORDER BY embedding <=> %s::vector
                    LIMIT 30;
                    """,
                    (vec_lit, vec_lit),
                )
                rows = cur.fetchall()
                vector_scores = [float(r.get("vector_score") or 0.0) for r in rows]
            else:
                cur.execute("SELECT id, title, category, content, embedding FROM clinic_knowledge;")
                rows = cur.fetchall()
                vector_scores = [
                    cosine_similarity(q_vec, r.get("embedding") or []) if (r.get("embedding") or []) else 0.0
                    for r in rows
                ]

    results = hybrid_rrf_rerank(query=query, docs=rows, vector_scores=vector_scores, top_k=top_k, mode=mode)
    latency_ms = int((time.perf_counter() - start) * 1000)
    return {
        "query": query,
        "mode": mode,
        "engine": ("neon-pgvector" if _pgvector_enabled else "python-cosine") + ("+bm25+rrf" if mode == "hybrid" else ""),
        "latency_ms": latency_ms,
        "results": results,
    }


@app.post("/api/py/knowledge/ingest", status_code=201)
async def ingest_knowledge_document(
    title: str = Form(..., min_length=2),
    category: str = Form(default="Uploaded Doc"),
    text_content: str = Form(default=""),
    file: Optional[UploadFile] = File(default=None),
):
    """Chunks & embeds a long text document or uploaded PDF/TXT/MD file into clinic_knowledge."""
    ensure_db()
    raw_text = (text_content or "").strip()

    if file is not None:
        data = await file.read()
        fname = (file.filename or "").lower()
        if fname.endswith(".pdf"):
            try:
                raw_text = extract_text_from_pdf_bytes(data)
            except Exception as exc:
                raise HTTPException(status_code=400, detail=f"Could not parse PDF: {exc}")
        else:
            raw_text = data.decode("utf-8", errors="ignore").strip()

    if not raw_text:
        raise HTTPException(status_code=400, detail="Provide either text_content or a PDF/TXT/MD file.")

    chunks = chunk_text(raw_text, chunk_size=450, overlap=80)
    inserted_docs = []
    with get_conn() as conn:
        with conn.cursor() as cur:
            for idx, chunk in enumerate(chunks, start=1):
                chunk_title = title.strip() if len(chunks) == 1 else f"{title.strip()} [Part {idx}/{len(chunks)}]"
                vec = embed_text(f"{chunk_title} {category} {chunk}", prefer_api=False)
                if _pgvector_enabled:
                    cur.execute(
                        """
                        INSERT INTO clinic_knowledge (title, category, content, embedding)
                        VALUES (%s, %s, %s, %s::vector)
                        ON CONFLICT (title) DO UPDATE
                          SET category = EXCLUDED.category,
                              content = EXCLUDED.content,
                              embedding = EXCLUDED.embedding
                        RETURNING id, title, category, content, created_at;
                        """,
                        (chunk_title, category.strip(), chunk, vector_to_pg_literal(vec)),
                    )
                else:
                    import json as _json
                    cur.execute(
                        """
                        INSERT INTO clinic_knowledge (title, category, content, embedding)
                        VALUES (%s, %s, %s, %s::jsonb)
                        ON CONFLICT (title) DO UPDATE
                          SET category = EXCLUDED.category,
                              content = EXCLUDED.content,
                              embedding = EXCLUDED.embedding
                        RETURNING id, title, category, content, created_at;
                        """,
                        (chunk_title, category.strip(), chunk, _json.dumps(vec)),
                    )
                inserted_docs.append(cur.fetchone())
        conn.commit()

    return {
        "source_title": title.strip(),
        "chunks_created": len(inserted_docs),
        "docs": inserted_docs,
    }


# ---------------------------------------------------------------------------
# Doctors, Slots & Appointments Routes
# ---------------------------------------------------------------------------
@app.get("/api/py/doctors")
def list_doctors():
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, name, specialty, available_days, slot_duration_min
                FROM doctors
                ORDER BY id ASC;
                """
            )
            doctors = cur.fetchall()
    return {"doctors": doctors}


@app.get("/api/py/slots")
def check_slots(
    doctor_id: int = Query(..., gt=0),
    date: str = Query(..., pattern=r"^\d{4}-\d{2}-\d{2}$"),
):
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT id, name, specialty FROM doctors WHERE id = %s LIMIT 1;", (doctor_id,))
            doctor = cur.fetchone()
            if not doctor:
                raise HTTPException(status_code=404, detail=f"Doctor with ID {doctor_id} not found.")

            cur.execute(
                """
                SELECT time_slot
                FROM appointments
                WHERE doctor_id = %s
                  AND appointment_date = %s
                  AND status = 'CONFIRMED';
                """,
                (doctor_id, date),
            )
            booked_slots = [r["time_slot"] for r in cur.fetchall()]

    booked_set = set(booked_slots)
    available_slots = [s for s in CLINIC_TIME_SLOTS if s not in booked_set]
    return {
        "doctor": doctor,
        "date": date,
        "available_slots": available_slots,
        "booked_slots": booked_slots,
    }


@app.get("/api/py/appointments")
def list_appointments(query: Optional[str] = Query(default=None)):
    ensure_db()
    q = (query or "").strip()
    with get_conn() as conn:
        with conn.cursor() as cur:
            if q:
                like = f"%{q}%"
                cur.execute(
                    """
                    SELECT
                        a.id, a.patient_name, a.patient_phone, a.doctor_id,
                        d.name AS doctor_name, d.specialty,
                        TO_CHAR(a.appointment_date, 'YYYY-MM-DD') AS appointment_date,
                        a.time_slot, a.reason, a.status, a.created_at
                    FROM appointments a
                    JOIN doctors d ON d.id = a.doctor_id
                    WHERE a.patient_name ILIKE %s OR a.patient_phone ILIKE %s
                    ORDER BY a.created_at DESC
                    LIMIT 50;
                    """,
                    (like, like),
                )
            else:
                cur.execute(
                    """
                    SELECT
                        a.id, a.patient_name, a.patient_phone, a.doctor_id,
                        d.name AS doctor_name, d.specialty,
                        TO_CHAR(a.appointment_date, 'YYYY-MM-DD') AS appointment_date,
                        a.time_slot, a.reason, a.status, a.created_at
                    FROM appointments a
                    JOIN doctors d ON d.id = a.doctor_id
                    ORDER BY a.appointment_date ASC, a.time_slot ASC, a.created_at DESC
                    LIMIT 50;
                    """
                )
            appointments = cur.fetchall()
    return {"appointments": appointments}


@app.post("/api/py/appointments", status_code=201)
def create_appointment(payload: CreateAppointmentRequest):
    if payload.time_slot not in CLINIC_TIME_SLOTS:
        raise HTTPException(
            status_code=400,
            detail=f"Slot '{payload.time_slot}' is outside clinic hours. Choose one of: {', '.join(CLINIC_TIME_SLOTS)}.",
        )

    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT id, name, specialty FROM doctors WHERE id = %s LIMIT 1;", (payload.doctor_id,))
            doctor = cur.fetchone()
            if not doctor:
                raise HTTPException(status_code=404, detail=f"Doctor with ID {payload.doctor_id} not found.")

            cur.execute(
                """
                SELECT id FROM appointments
                WHERE doctor_id = %s
                  AND appointment_date = %s
                  AND time_slot = %s
                  AND status = 'CONFIRMED'
                LIMIT 1;
                """,
                (payload.doctor_id, payload.date, payload.time_slot),
            )
            if cur.fetchone():
                raise HTTPException(
                    status_code=409,
                    detail=f"Slot {payload.time_slot} on {payload.date} is already booked.",
                )

            cur.execute(
                """
                INSERT INTO appointments (
                    patient_name, patient_phone, doctor_id, appointment_date, time_slot, reason, status
                )
                VALUES (%s, %s, %s, %s, %s, %s, 'CONFIRMED')
                RETURNING
                    id, patient_name, patient_phone, doctor_id,
                    TO_CHAR(appointment_date, 'YYYY-MM-DD') AS appointment_date,
                    time_slot, reason, status, created_at;
                """,
                (
                    payload.patient_name.strip(),
                    payload.patient_phone.strip(),
                    payload.doctor_id,
                    payload.date,
                    payload.time_slot,
                    payload.reason.strip(),
                ),
            )
            appt = cur.fetchone()
        conn.commit()

    full_appt = {
        **appt,
        "doctor_name": doctor["name"],
        "specialty": doctor["specialty"],
    }
    _emit_webhook_event("appointment.booked", full_appt)
    return {"appointment": full_appt}


@app.delete("/api/py/appointments/{appointment_id}")
def cancel_appointment(appointment_id: int):
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE appointments
                SET status = 'CANCELLED'
                WHERE id = %s AND status = 'CONFIRMED'
                RETURNING
                    id, patient_name,
                    TO_CHAR(appointment_date, 'YYYY-MM-DD') AS appointment_date,
                    time_slot, status;
                """,
                (appointment_id,),
            )
            updated = cur.fetchone()
        conn.commit()

    if not updated:
        raise HTTPException(
            status_code=404,
            detail=f"No active confirmed appointment found with ID {appointment_id}.",
        )
    _emit_webhook_event("appointment.cancelled", updated)
    return {"cancelled": updated}


# ---------------------------------------------------------------------------
# Phase 3: Calls, LangGraph Post-Call Pipeline & HITL Queue
# ---------------------------------------------------------------------------
@app.get("/api/py/calls")
def list_calls():
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT
                    id, duration_sec, transcript, summary, is_emergency, appointment_id,
                    intent, urgency, confidence, needs_review, review_status,
                    followup_message, setup_latency_ms, tool_calls_count,
                    est_cost_usd, workflow_engine, staff_note, audit_notes, agent_trace, created_at
                FROM call_logs
                ORDER BY created_at DESC
                LIMIT 30;
                """
            )
            calls = cur.fetchall()
    return {"calls": calls}


@app.post("/api/py/calls", status_code=201)
def create_call_log(payload: CreateCallLogRequest):
    ensure_db()
    est_cost = round((payload.duration_sec / 60.0) * EST_COST_PER_MIN_USD, 5)

    # Run LangGraph post-call analysis immediately so summary, intent, urgency & HITL are persisted
    wf = run_post_call_workflow(
        call_id=0,
        transcript=payload.transcript,
        is_emergency=payload.is_emergency,
        appointment_id=payload.appointment_id,
        duration_sec=payload.duration_sec,
    )

    import json as _json
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO call_logs (
                    duration_sec, transcript, summary, is_emergency, appointment_id,
                    intent, urgency, confidence, needs_review, review_status,
                    followup_message, setup_latency_ms, tool_calls_count,
                    est_cost_usd, workflow_engine, audit_notes, agent_trace
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb)
                RETURNING
                    id, duration_sec, transcript, summary, is_emergency, appointment_id,
                    intent, urgency, confidence, needs_review, review_status,
                    followup_message, setup_latency_ms, tool_calls_count,
                    est_cost_usd, workflow_engine, staff_note, audit_notes, agent_trace, created_at;
                """,
                (
                    payload.duration_sec,
                    payload.transcript,
                    wf.get("summary") or payload.summary,
                    bool(wf.get("is_emergency", payload.is_emergency)),
                    payload.appointment_id,
                    wf.get("intent", "GENERAL_INQUIRY"),
                    wf.get("urgency", "LOW"),
                    float(wf.get("confidence", 0.85)),
                    bool(wf.get("needs_review", False)),
                    wf.get("review_status", "AUTO_RESOLVED"),
                    wf.get("followup_message", ""),
                    payload.setup_latency_ms,
                    payload.tool_calls_count,
                    est_cost,
                    wf.get("engine", "langgraph-multi-agent"),
                    wf.get("audit_notes", ""),
                    _json.dumps(wf.get("agent_trace") or []),
                ),
            )
            call = cur.fetchone()
        conn.commit()

    if call["is_emergency"]:
        _emit_webhook_event(
            "emergency.detected",
            {
                "call_id": call["id"],
                "summary": call["summary"],
                "urgency": call["urgency"],
                "followup_message": call["followup_message"],
            },
        )
    _emit_webhook_event(
        "call.processed",
        {
            "call_id": call["id"],
            "intent": call["intent"],
            "urgency": call["urgency"],
            "confidence": call["confidence"],
            "needs_review": call["needs_review"],
            "summary": call["summary"],
        },
    )
    return {"call": call, "workflow_route": wf.get("route_taken")}


@app.post("/api/py/calls/{call_id}/process")
def reprocess_call_workflow(call_id: int):
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM call_logs WHERE id = %s LIMIT 1;", (call_id,))
            existing = cur.fetchone()
            if not existing:
                raise HTTPException(status_code=404, detail=f"Call #{call_id} not found.")

            wf = run_post_call_workflow(
                call_id=call_id,
                transcript=existing.get("transcript") or "",
                is_emergency=bool(existing.get("is_emergency")),
                appointment_id=existing.get("appointment_id"),
                duration_sec=int(existing.get("duration_sec") or 0),
            )

            import json as _json
            cur.execute(
                """
                UPDATE call_logs
                SET summary = %s,
                    intent = %s,
                    urgency = %s,
                    confidence = %s,
                    needs_review = %s,
                    review_status = %s,
                    is_emergency = %s,
                    followup_message = %s,
                    workflow_engine = %s,
                    audit_notes = %s,
                    agent_trace = %s::jsonb
                WHERE id = %s
                RETURNING
                    id, duration_sec, transcript, summary, is_emergency, appointment_id,
                    intent, urgency, confidence, needs_review, review_status,
                    followup_message, setup_latency_ms, tool_calls_count,
                    est_cost_usd, workflow_engine, staff_note, audit_notes, agent_trace, created_at;
                """,
                (
                    wf["summary"],
                    wf["intent"],
                    wf["urgency"],
                    float(wf["confidence"]),
                    bool(wf["needs_review"]),
                    wf["review_status"],
                    bool(wf["is_emergency"]),
                    wf["followup_message"],
                    wf.get("engine", "langgraph-multi-agent"),
                    wf.get("audit_notes", ""),
                    _json.dumps(wf.get("agent_trace") or []),
                    call_id,
                ),
            )
            updated = cur.fetchone()
        conn.commit()
    return {"call": updated, "workflow_route": wf.get("route_taken")}


@app.post("/api/py/calls/{call_id}/resolve")
def resolve_hitl_call(call_id: int, payload: ResolveCallRequest):
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE call_logs
                SET review_status = %s,
                    staff_note = %s,
                    needs_review = CASE WHEN %s = 'RESOLVED' THEN FALSE ELSE TRUE END
                WHERE id = %s
                RETURNING
                    id, summary, urgency, review_status, needs_review, staff_note;
                """,
                (payload.review_status, payload.staff_note.strip(), payload.review_status, call_id),
            )
            updated = cur.fetchone()
        conn.commit()
    if not updated:
        raise HTTPException(status_code=404, detail=f"Call #{call_id} not found.")
    return {"call": updated}


# ---------------------------------------------------------------------------
# Phase 2: Webhooks & n8n Integration Endpoints
# ---------------------------------------------------------------------------
@app.get("/api/py/webhooks/settings")
def get_webhook_settings():
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT target_url, signing_secret, enabled, updated_at FROM webhook_settings WHERE id = 1;")
            cfg = cur.fetchone()
    return {"settings": cfg}


@app.put("/api/py/webhooks/settings")
def update_webhook_settings(payload: WebhookSettingsRequest):
    url = payload.target_url.strip()
    if url and not (url.startswith("http://") or url.startswith("https://")):
        raise HTTPException(status_code=400, detail="Webhook URL must start with http:// or https://")

    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            secret = payload.signing_secret.strip()
            if not secret:
                cur.execute("SELECT signing_secret FROM webhook_settings WHERE id = 1;")
                row = cur.fetchone()
                secret = (row or {}).get("signing_secret") or ("whsec_" + secrets.token_hex(12))

            cur.execute(
                """
                UPDATE webhook_settings
                SET target_url = %s, signing_secret = %s, enabled = %s, updated_at = NOW()
                WHERE id = 1
                RETURNING target_url, signing_secret, enabled, updated_at;
                """,
                (url, secret, payload.enabled),
            )
            cfg = cur.fetchone()
        conn.commit()
    return {"settings": cfg}


@app.post("/api/py/webhooks/test")
def test_webhook():
    ensure_db()
    logged = _emit_webhook_event(
        "test.ping",
        {
            "message": "Hello from MediFlow AI! Your HMAC-signed webhook integration is active.",
            "verified_by": "FastAPI Webhook Dispatcher",
        },
    )
    if logged is None:
        raise HTTPException(
            status_code=400,
            detail="No enabled webhook URL configured. Save a webhook.site, Slack, or n8n URL first.",
        )
    return {"event": logged}


@app.get("/api/py/webhooks/events")
def list_webhook_events():
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, event_type, target_url, payload, http_status, latency_ms, success, error_message, created_at
                FROM webhook_events
                ORDER BY created_at DESC
                LIMIT 25;
                """
            )
            events = cur.fetchall()
    return {"events": events}


# ---------------------------------------------------------------------------
# Phase 4: Observability & Analytics KPI Endpoint
# ---------------------------------------------------------------------------
@app.get("/api/py/analytics")
def get_analytics():
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT
                    COUNT(*)::int AS total_calls,
                    COUNT(*) FILTER (WHERE is_emergency = TRUE)::int AS emergency_calls,
                    COUNT(*) FILTER (WHERE review_status = 'PENDING')::int AS pending_hitl,
                    COALESCE(AVG(NULLIF(setup_latency_ms, 0)), 0)::int AS avg_setup_latency_ms,
                    COALESCE(SUM(est_cost_usd), 0)::float AS total_est_cost_usd,
                    COALESCE(SUM(tool_calls_count), 0)::int AS total_tool_calls
                FROM call_logs;
                """
            )
            call_stats = cur.fetchone() or {}

            cur.execute(
                """
                SELECT
                    COUNT(*) FILTER (WHERE status = 'CONFIRMED')::int AS confirmed_appointments,
                    COUNT(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled_appointments
                FROM appointments;
                """
            )
            appt_stats = cur.fetchone() or {}

            cur.execute("SELECT COUNT(*)::int AS kb_docs FROM clinic_knowledge;")
            kb_stats = cur.fetchone() or {}

            cur.execute(
                """
                SELECT
                    COUNT(*)::int AS total_webhooks,
                    COUNT(*) FILTER (WHERE success = TRUE)::int AS successful_webhooks
                FROM webhook_events;
                """
            )
            wh_stats = cur.fetchone() or {}

    return {
        "total_calls": call_stats.get("total_calls", 0),
        "emergency_calls": call_stats.get("emergency_calls", 0),
        "pending_hitl": call_stats.get("pending_hitl", 0),
        "avg_setup_latency_ms": call_stats.get("avg_setup_latency_ms", 0),
        "total_est_cost_usd": round(float(call_stats.get("total_est_cost_usd", 0.0)), 4),
        "total_tool_calls": call_stats.get("total_tool_calls", 0),
        "confirmed_appointments": appt_stats.get("confirmed_appointments", 0),
        "cancelled_appointments": appt_stats.get("cancelled_appointments", 0),
        "kb_docs": kb_stats.get("kb_docs", 0),
        "total_webhooks": wh_stats.get("total_webhooks", 0),
        "successful_webhooks": wh_stats.get("successful_webhooks", 0),
        "pgvector_enabled": _pgvector_enabled,
        "langgraph_enabled": HAS_LANGGRAPH,
    }


# ---------------------------------------------------------------------------
# Long-Term Patient Memory Routes
# ---------------------------------------------------------------------------
@app.get("/api/py/memory")
def list_patient_memories():
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, patient_phone, patient_name, preferred_doctor,
                       preferences_note, last_summary, visit_count, updated_at
                FROM patient_memory
                ORDER BY updated_at DESC
                LIMIT 50;
                """
            )
            memories = cur.fetchall()
    return {"memories": memories}


@app.get("/api/py/memory/{patient_phone}")
def recall_patient_memory(patient_phone: str):
    ensure_db()
    phone = patient_phone.strip()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, patient_phone, patient_name, preferred_doctor,
                       preferences_note, last_summary, visit_count, updated_at
                FROM patient_memory
                WHERE patient_phone = %s
                LIMIT 1;
                """,
                (phone,),
            )
            row = cur.fetchone()
    if not row:
        return {"found": False, "memory": None}
    return {"found": True, "memory": row}


@app.post("/api/py/memory", status_code=201)
def save_patient_memory(payload: SaveMemoryRequest):
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO patient_memory
                    (patient_phone, patient_name, preferred_doctor, preferences_note, last_summary, visit_count)
                VALUES (%s, %s, %s, %s, %s, 1)
                ON CONFLICT (patient_phone) DO UPDATE SET
                    patient_name = CASE WHEN EXCLUDED.patient_name <> '' THEN EXCLUDED.patient_name ELSE patient_memory.patient_name END,
                    preferred_doctor = CASE WHEN EXCLUDED.preferred_doctor <> '' THEN EXCLUDED.preferred_doctor ELSE patient_memory.preferred_doctor END,
                    preferences_note = CASE WHEN EXCLUDED.preferences_note <> '' THEN EXCLUDED.preferences_note ELSE patient_memory.preferences_note END,
                    last_summary = CASE WHEN EXCLUDED.last_summary <> '' THEN EXCLUDED.last_summary ELSE patient_memory.last_summary END,
                    visit_count = patient_memory.visit_count + 1,
                    updated_at = NOW()
                RETURNING id, patient_phone, patient_name, preferred_doctor,
                          preferences_note, last_summary, visit_count, updated_at;
                """,
                (
                    payload.patient_phone.strip(),
                    payload.patient_name.strip(),
                    payload.preferred_doctor.strip(),
                    payload.preferences_note.strip(),
                    payload.last_summary.strip(),
                ),
            )
            mem = cur.fetchone()
        conn.commit()
    return {"saved": True, "memory": mem}


# ---------------------------------------------------------------------------
# Model Context Protocol (MCP) JSON-RPC 2.0 Server Endpoint
# ---------------------------------------------------------------------------
def _execute_mcp_tool(name: str, args: Dict[str, Any]) -> Dict[str, Any]:
    if name == "search_clinic_kb":
        return search_knowledge(
            query=str(args.get("query", "")),
            top_k=int(args.get("top_k", 3)),
            mode="hybrid",
        )
    if name == "list_doctors":
        return list_doctors()
    if name == "check_available_slots":
        return check_slots(
            doctor_id=int(args.get("doctor_id", 0)),
            date=str(args.get("date", "")),
        )
    if name == "get_appointments":
        return list_appointments(query=args.get("query"))
    if name == "recall_patient_memory":
        return recall_patient_memory(patient_phone=str(args.get("patient_phone", "")))
    raise ValueError(f"Unsupported tool: {name}")


@app.get("/api/py/mcp")
def mcp_info():
    """Human-readable MCP server discovery metadata."""
    return {
        "protocol": "Model Context Protocol (MCP) JSON-RPC 2.0",
        "protocolVersion": MCP_PROTOCOL_VERSION,
        "endpoint": "/api/py/mcp",
        "tools": MCP_TOOLS,
    }


@app.post("/api/py/mcp")
async def mcp_rpc(request: Request):
    """Handles standard MCP JSON-RPC 2.0 requests (initialize, tools/list, tools/call)."""
    payload = await request.json()
    return handle_mcp_request(payload, _execute_mcp_tool)
