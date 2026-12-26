import json
import os
import secrets
import sys
import time
from collections import defaultdict, deque
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Deque, Dict, Optional

# Ensure sibling modules import cleanly on Vercel & locally
_API_DIR = os.path.dirname(os.path.abspath(__file__))
if _API_DIR not in sys.path:
    sys.path.insert(0, _API_DIR)

from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, HTTPException, Query, Request, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from google import genai
from pydantic import BaseModel, Field
import psycopg
from psycopg.rows import dict_row

from auth import (
    SESSION_COOKIE_NAME,
    SESSION_TTL_SEC,
    create_session_token,
    hash_password,
    verify_password,
    verify_session_token,
)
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
EST_COST_PER_MIN_USD = 0.015

_token_hits: Dict[str, Deque[float]] = defaultdict(deque)

app = FastAPI(
    title="MediFlow AI — Multi-Tenant Voice AI & Automation Platform",
    description=(
        "FastAPI backend with email/password auth, per-user isolated Neon pgvector RAG, "
        "Gemini 4 Live ephemeral tokens, LangGraph multi-agent workflows, MCP server, and HMAC webhooks."
    ),
    version="3.0.0",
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


@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    """Guarantees every unexpected server error returns valid JSON, never plain text."""
    if isinstance(exc, HTTPException):
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})
    return JSONResponse(
        status_code=500,
        content={
            "detail": f"Server error: {type(exc).__name__}: {str(exc)[:300]}",
        },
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
    with psycopg.connect(get_database_url(), row_factory=dict_row) as conn:
        yield conn


def _get_optional_user(request: Request) -> Optional[Dict[str, Any]]:
    token = request.cookies.get(SESSION_COOKIE_NAME)
    if not token:
        auth_header = request.headers.get("authorization", "")
        if auth_header.lower().startswith("bearer "):
            token = auth_header[7:].strip()
    payload = verify_session_token(token)
    if not payload:
        return None
    return {
        "id": int(payload["uid"]),
        "email": str(payload["email"]),
        "full_name": str(payload.get("name") or ""),
    }


def require_user(request: Request) -> Dict[str, Any]:
    user = _get_optional_user(request)
    if not user:
        raise HTTPException(status_code=401, detail="Please sign in to access your workspace.")
    return user


def _set_session_cookie(response: Response, request: Request, user: Dict[str, Any]) -> None:
    token = create_session_token(user["id"], user["email"], user["full_name"])
    is_https = (
        request.headers.get("x-forwarded-proto", "") == "https"
        or request.url.scheme == "https"
    )
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        max_age=SESSION_TTL_SEC,
        httponly=True,
        samesite="lax",
        secure=is_https,
        path="/",
    )


def _check_rate_limit(key: str) -> None:
    now = time.time()
    window = 3600.0
    dq = _token_hits[key]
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
    """
    Idempotently creates/migrates multi-tenant schema, runs one-time wipe of legacy
    un-owned data (v3_auth_wipe), and seeds shared clinic doctors & starter FAQ docs.
    """
    global _db_initialized, _pgvector_enabled
    if _db_initialized:
        return

    with get_conn() as conn:
        with conn.cursor() as cur:
            try:
                cur.execute("CREATE EXTENSION IF NOT EXISTS vector;")
                conn.commit()
                _pgvector_enabled = True
            except Exception:
                conn.rollback()
                _pgvector_enabled = False

            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS schema_migrations (
                    id TEXT PRIMARY KEY,
                    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                """
            )
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS users (
                    id SERIAL PRIMARY KEY,
                    email TEXT NOT NULL UNIQUE,
                    full_name TEXT NOT NULL,
                    password_hash TEXT NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                """
            )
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
                    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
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
                    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                    duration_sec INTEGER NOT NULL DEFAULT 0,
                    transcript TEXT NOT NULL DEFAULT '',
                    summary TEXT NOT NULL DEFAULT '',
                    is_emergency BOOLEAN NOT NULL DEFAULT FALSE,
                    appointment_id INTEGER REFERENCES appointments(id) ON DELETE SET NULL,
                    intent TEXT DEFAULT 'GENERAL_INQUIRY',
                    urgency TEXT DEFAULT 'LOW',
                    confidence REAL DEFAULT 0.85,
                    needs_review BOOLEAN DEFAULT FALSE,
                    review_status TEXT DEFAULT 'AUTO_RESOLVED',
                    followup_message TEXT DEFAULT '',
                    setup_latency_ms INTEGER DEFAULT 0,
                    tool_calls_count INTEGER DEFAULT 0,
                    est_cost_usd REAL DEFAULT 0,
                    workflow_engine TEXT DEFAULT 'langgraph-multi-agent',
                    staff_note TEXT DEFAULT '',
                    audit_notes TEXT DEFAULT '',
                    agent_trace JSONB DEFAULT '[]'::jsonb,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                """
            )
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS patient_memory (
                    id SERIAL PRIMARY KEY,
                    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                    patient_phone TEXT NOT NULL,
                    patient_name TEXT NOT NULL DEFAULT '',
                    preferred_doctor TEXT NOT NULL DEFAULT '',
                    preferences_note TEXT NOT NULL DEFAULT '',
                    last_summary TEXT NOT NULL DEFAULT '',
                    visit_count INTEGER NOT NULL DEFAULT 1,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                """
            )
            cur.execute(
                f"""
                CREATE TABLE IF NOT EXISTS clinic_knowledge (
                    id SERIAL PRIMARY KEY,
                    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                    title TEXT NOT NULL,
                    category TEXT NOT NULL DEFAULT 'General',
                    content TEXT NOT NULL,
                    embedding {'vector(768)' if _pgvector_enabled else 'JSONB'},
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                """
            )
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS webhook_settings (
                    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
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
                    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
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

            # One-time migration: cleanly rebuild all user-scoped tables & wipe legacy data
            cur.execute("SELECT id FROM schema_migrations WHERE id = 'v3_auth_wipe';")
            if not cur.fetchone():
                cur.execute("DROP TABLE IF EXISTS webhook_events CASCADE;")
                cur.execute("DROP TABLE IF EXISTS webhook_settings CASCADE;")
                cur.execute("DROP TABLE IF EXISTS call_logs CASCADE;")
                cur.execute("DROP TABLE IF EXISTS appointments CASCADE;")
                cur.execute("DROP TABLE IF EXISTS patient_memory CASCADE;")
                cur.execute("DROP TABLE IF EXISTS clinic_knowledge CASCADE;")

                cur.execute(
                    """
                    CREATE TABLE appointments (
                        id SERIAL PRIMARY KEY,
                        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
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
                    CREATE TABLE call_logs (
                        id SERIAL PRIMARY KEY,
                        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                        duration_sec INTEGER NOT NULL DEFAULT 0,
                        transcript TEXT NOT NULL DEFAULT '',
                        summary TEXT NOT NULL DEFAULT '',
                        is_emergency BOOLEAN NOT NULL DEFAULT FALSE,
                        appointment_id INTEGER REFERENCES appointments(id) ON DELETE SET NULL,
                        intent TEXT DEFAULT 'GENERAL_INQUIRY',
                        urgency TEXT DEFAULT 'LOW',
                        confidence REAL DEFAULT 0.85,
                        needs_review BOOLEAN DEFAULT FALSE,
                        review_status TEXT DEFAULT 'AUTO_RESOLVED',
                        followup_message TEXT DEFAULT '',
                        setup_latency_ms INTEGER DEFAULT 0,
                        tool_calls_count INTEGER DEFAULT 0,
                        est_cost_usd REAL DEFAULT 0,
                        workflow_engine TEXT DEFAULT 'langgraph-multi-agent',
                        staff_note TEXT DEFAULT '',
                        audit_notes TEXT DEFAULT '',
                        agent_trace JSONB DEFAULT '[]'::jsonb,
                        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                    );
                    """
                )
                cur.execute(
                    """
                    CREATE TABLE patient_memory (
                        id SERIAL PRIMARY KEY,
                        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                        patient_phone TEXT NOT NULL,
                        patient_name TEXT NOT NULL DEFAULT '',
                        preferred_doctor TEXT NOT NULL DEFAULT '',
                        preferences_note TEXT NOT NULL DEFAULT '',
                        last_summary TEXT NOT NULL DEFAULT '',
                        visit_count INTEGER NOT NULL DEFAULT 1,
                        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                    );
                    """
                )
                cur.execute(
                    "CREATE UNIQUE INDEX idx_patient_memory_user_phone ON patient_memory (user_id, patient_phone);"
                )
                cur.execute(
                    f"""
                    CREATE TABLE clinic_knowledge (
                        id SERIAL PRIMARY KEY,
                        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                        title TEXT NOT NULL,
                        category TEXT NOT NULL DEFAULT 'General',
                        content TEXT NOT NULL,
                        embedding {'vector(768)' if _pgvector_enabled else 'JSONB'},
                        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                    );
                    """
                )
                cur.execute(
                    """
                    CREATE TABLE webhook_settings (
                        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
                        target_url TEXT NOT NULL DEFAULT '',
                        signing_secret TEXT NOT NULL DEFAULT '',
                        enabled BOOLEAN NOT NULL DEFAULT TRUE,
                        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                    );
                    """
                )
                cur.execute(
                    """
                    CREATE TABLE webhook_events (
                        id SERIAL PRIMARY KEY,
                        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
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

                cur.execute("INSERT INTO schema_migrations (id) VALUES ('v3_auth_wipe');")

            # Seed shared doctors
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

            # Seed shared starter FAQ docs (user_id IS NULL => readable by all signed-in users)
            cur.execute("SELECT COUNT(*)::int AS cnt FROM clinic_knowledge WHERE user_id IS NULL;")
            if (cur.fetchone() or {}).get("cnt", 0) == 0:
                for doc in SEED_KNOWLEDGE_DOCS:
                    vec = embed_text(f"{doc['title']} {doc['category']} {doc['content']}", prefer_api=False)
                    if _pgvector_enabled:
                        cur.execute(
                            """
                            INSERT INTO clinic_knowledge (user_id, title, category, content, embedding)
                            VALUES (NULL, %s, %s, %s, %s::vector);
                            """,
                            (doc["title"], doc["category"], doc["content"], vector_to_pg_literal(vec)),
                        )
                    else:
                        cur.execute(
                            """
                            INSERT INTO clinic_knowledge (user_id, title, category, content, embedding)
                            VALUES (NULL, %s, %s, %s, %s::jsonb);
                            """,
                            (doc["title"], doc["category"], doc["content"], json.dumps(vec)),
                        )

        conn.commit()
    _db_initialized = True


def _ensure_webhook_row(user_id: int) -> None:
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT user_id FROM webhook_settings WHERE user_id = %s;", (user_id,))
            if not cur.fetchone():
                cur.execute(
                    """
                    INSERT INTO webhook_settings (user_id, target_url, signing_secret, enabled)
                    VALUES (%s, '', %s, TRUE)
                    ON CONFLICT (user_id) DO NOTHING;
                    """,
                    (user_id, "whsec_" + secrets.token_hex(12)),
                )
        conn.commit()


def _emit_webhook_event(user_id: int, event_type: str, data: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    try:
        with get_conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT target_url, signing_secret, enabled FROM webhook_settings WHERE user_id = %s;",
                    (user_id,),
                )
                cfg = cur.fetchone()
        if not cfg or not cfg.get("enabled") or not (cfg.get("target_url") or "").strip():
            return None

        result = dispatch_webhook_sync(
            target_url=cfg["target_url"].strip(),
            event_type=event_type,
            data=data,
            signing_secret=cfg.get("signing_secret") or "mediflow_webhook_secret",
        )

        with get_conn() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO webhook_events
                        (user_id, event_type, target_url, payload, http_status, latency_ms, success, error_message)
                    VALUES (%s, %s, %s, %s::jsonb, %s, %s, %s, %s)
                    RETURNING id, event_type, target_url, http_status, latency_ms, success, error_message, created_at;
                    """,
                    (
                        user_id,
                        result["event_type"],
                        result["target_url"],
                        json.dumps(result["payload"], default=str),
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


def build_system_instruction(today_iso: str, user_name: str = "") -> str:
    greeting_hint = f" The workspace owner signed in is {user_name}." if user_name else ""
    return f"""You are Maya, the calm, friendly, and clinically safe AI Voice Receptionist for MediFlow Clinic.
Today's date is {today_iso}.{greeting_hint}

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
   - Save patient preferences using save_patient_memory
3. Always speak naturally and concisely. Never read raw JSON or markdown formatting out loud.

GROUNDING RULE:
- Whenever a caller asks about fees, insurance partners, cashless claims, lab/ECG preparation, parking, address, cancellation rules, or clinic hours, ALWAYS call search_clinic_kb first. Do not guess policies.

CLINICAL SAFETY GUARDRAIL (HIGHEST PRIORITY):
- If the caller mentions ANY life-threatening emergency symptoms (chest pain, heart attack, pressure radiating to arm/jaw, difficulty breathing, stroke signs, severe bleeding, loss of consciousness, or suicidal crisis):
  1. STOP normal scheduling immediately.
  2. Urgently tell them to call emergency services (108 / 112 / 911) or go to the nearest ER right now.
  3. Call flag_emergency with a short summary of the symptoms.
  4. Do NOT book a routine outpatient slot for an acute emergency.

BOOKING & TIME FORMAT RULES:
- Always call check_available_slots BEFORE calling book_appointment.
- Confirm the patient's name, doctor, date, and time before finalizing.
- Convert relative dates like "tomorrow" or "Monday" into YYYY-MM-DD based on today ({today_iso}).
- Clinic hours: Morning 09:00–12:00, Afternoon 14:00–17:00.
- Always format spoken times cleanly in standard colon notation like "9:00 AM", "11:30 AM", "2:00 PM", and "4:30 PM".

ENDING THE CALL:
- When the caller says goodbye, "thank you", "that's all", or clearly finishes the conversation, give a brief warm farewell and call the end_call tool to hang up automatically."""


VOICE_TOOL_DECLARATIONS = [
    {
        "functionDeclarations": [
            {
                "name": "search_clinic_kb",
                "description": "Search MediFlow Clinic's hybrid BM25 + pgvector knowledge base for insurance, fees, hours, parking, cancellation policies, and ECG/lab prep.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {"query": {"type": "STRING", "description": "Caller question or topic."}},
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
                "description": "Check open appointment time slots for a doctor on a specific date.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "doctor_id": {"type": "INTEGER"},
                        "date": {"type": "STRING", "description": "YYYY-MM-DD"},
                    },
                    "required": ["doctor_id", "date"],
                },
            },
            {
                "name": "book_appointment",
                "description": "Book a confirmed appointment slot. Always check availability first.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "patient_name": {"type": "STRING"},
                        "patient_phone": {"type": "STRING"},
                        "doctor_id": {"type": "INTEGER"},
                        "date": {"type": "STRING", "description": "YYYY-MM-DD"},
                        "time_slot": {"type": "STRING", "description": "24h format e.g. '09:30' or '16:30'"},
                        "reason": {"type": "STRING"},
                    },
                    "required": ["patient_name", "patient_phone", "doctor_id", "date", "time_slot", "reason"],
                },
            },
            {
                "name": "get_appointments",
                "description": "Find existing appointments by patient name or phone number.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {"query": {"type": "STRING"}},
                    "required": ["query"],
                },
            },
            {
                "name": "cancel_appointment",
                "description": "Cancel a previously booked appointment by confirmation ID.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {"appointment_id": {"type": "INTEGER"}},
                    "required": ["appointment_id"],
                },
            },
            {
                "name": "flag_emergency",
                "description": "Alert clinic immediately for life-threatening emergency symptoms.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {"symptoms_summary": {"type": "STRING"}},
                    "required": ["symptoms_summary"],
                },
            },
            {
                "name": "recall_patient_memory",
                "description": "Recall long-term memory for a returning caller by phone number.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {"patient_phone": {"type": "STRING"}},
                    "required": ["patient_phone"],
                },
            },
            {
                "name": "save_patient_memory",
                "description": "Save or update long-term preferences for a patient.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "patient_phone": {"type": "STRING"},
                        "patient_name": {"type": "STRING"},
                        "preferred_doctor": {"type": "STRING"},
                        "preferences_note": {"type": "STRING"},
                    },
                    "required": ["patient_phone"],
                },
            },
            {
                "name": "end_call",
                "description": "Gracefully end and disconnect the live voice call once the conversation is complete and you have said goodbye.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {"reason": {"type": "STRING"}},
                    "required": ["reason"],
                },
            },
        ]
    }
]


# ---------------------------------------------------------------------------
# Pydantic Schemas
# ---------------------------------------------------------------------------
class SignupRequest(BaseModel):
    email: str = Field(..., min_length=5, max_length=160)
    password: str = Field(..., min_length=6, max_length=128)
    full_name: str = Field(..., min_length=2, max_length=120)


class LoginRequest(BaseModel):
    email: str = Field(..., min_length=5, max_length=160)
    password: str = Field(..., min_length=1, max_length=128)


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
# Health & Auth Routes
# ---------------------------------------------------------------------------
@app.get("/api/py/health")
def health_check():
    return {
        "status": "healthy",
        "version": "3.0.0",
        "auth_enabled": True,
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


@app.post("/api/py/auth/signup", status_code=201)
def signup(payload: SignupRequest, request: Request, response: Response):
    email = payload.email.strip().lower()
    if "@" not in email or "." not in email.split("@")[-1]:
        raise HTTPException(status_code=400, detail="Please enter a valid email address.")

    ensure_db()
    pw_hash = hash_password(payload.password)

    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT id FROM users WHERE email = %s LIMIT 1;", (email,))
            if cur.fetchone():
                raise HTTPException(status_code=409, detail="An account with this email already exists.")

            cur.execute(
                """
                INSERT INTO users (email, full_name, password_hash)
                VALUES (%s, %s, %s)
                RETURNING id, email, full_name, created_at;
                """,
                (email, payload.full_name.strip(), pw_hash),
            )
            user = cur.fetchone()
        conn.commit()

    _ensure_webhook_row(user["id"])
    _set_session_cookie(response, request, user)
    return {"user": {"id": user["id"], "email": user["email"], "full_name": user["full_name"]}}


@app.post("/api/py/auth/login")
def login(payload: LoginRequest, request: Request, response: Response):
    email = payload.email.strip().lower()
    ensure_db()

    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT id, email, full_name, password_hash FROM users WHERE email = %s LIMIT 1;",
                (email,),
            )
            user = cur.fetchone()

    if not user:
        raise HTTPException(
            status_code=401,
            detail="No account found for this email. Please switch to 'Create Account' first.",
        )

    if not verify_password(payload.password, user["password_hash"]):
        raise HTTPException(
            status_code=401,
            detail="Incorrect password. Please double-check and try again.",
        )

    _ensure_webhook_row(user["id"])
    _set_session_cookie(response, request, user)
    return {"user": {"id": user["id"], "email": user["email"], "full_name": user["full_name"]}}


@app.post("/api/py/auth/logout")
def logout(response: Response):
    response.delete_cookie(key=SESSION_COOKIE_NAME, path="/")
    return {"logged_out": True}


@app.get("/api/py/auth/me")
def get_me(request: Request):
    user = _get_optional_user(request)
    if not user:
        return {"authenticated": False, "user": None}
    return {"authenticated": True, "user": user}


# ---------------------------------------------------------------------------
# Voice Token Route (Protected & Rate-Limited per User)
# ---------------------------------------------------------------------------
@app.post("/api/py/token")
def create_live_token(request: Request):
    user = require_user(request)
    _check_rate_limit(f"user:{user['id']}")

    api_key = os.getenv("GEMINI_API_KEY")
    if not api_key:
        raise HTTPException(
            status_code=500,
            detail="GEMINI_API_KEY is not configured on the server.",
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
            "systemInstruction": build_system_instruction(today_iso, user.get("full_name", "")),
            "tools": VOICE_TOOL_DECLARATIONS,
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Could not create Live API token: {exc}")


# ---------------------------------------------------------------------------
# Hybrid RAG Knowledge Base (Shared starter docs + Private per-user docs)
# ---------------------------------------------------------------------------
@app.get("/api/py/knowledge")
def list_knowledge(request: Request):
    user = require_user(request)
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, user_id, title, category, content, created_at
                FROM clinic_knowledge
                WHERE user_id IS NULL OR user_id = %s
                ORDER BY (user_id IS NULL) ASC, category ASC, id ASC;
                """,
                (user["id"],),
            )
            docs = cur.fetchall()
    return {"docs": docs, "pgvector_enabled": _pgvector_enabled}


@app.delete("/api/py/knowledge/{doc_id}")
def delete_knowledge_doc(doc_id: int, request: Request):
    user = require_user(request)
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "DELETE FROM clinic_knowledge WHERE id = %s AND user_id = %s RETURNING id;",
                (doc_id, user["id"]),
            )
            deleted = cur.fetchone()
        conn.commit()
    if not deleted:
        raise HTTPException(
            status_code=404,
            detail="Document not found or is a shared starter FAQ (cannot be deleted).",
        )
    return {"deleted_id": deleted["id"]}


@app.get("/api/py/knowledge/search")
def search_knowledge(
    request: Request,
    query: str = Query(..., min_length=2),
    top_k: int = Query(default=3, ge=1, le=10),
    mode: str = Query(default="hybrid", pattern=r"^(hybrid|vector|bm25)$"),
):
    user = require_user(request)
    return _search_kb_for_user(user["id"], query, top_k, mode)


def _search_kb_for_user(user_id: Optional[int], query: str, top_k: int = 3, mode: str = "hybrid") -> Dict[str, Any]:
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
                        id, title, category, content,
                        (1 - (embedding <=> %s::vector))::float AS vector_score
                    FROM clinic_knowledge
                    WHERE user_id IS NULL OR user_id = %s
                    ORDER BY embedding <=> %s::vector
                    LIMIT 30;
                    """,
                    (vec_lit, user_id, vec_lit),
                )
                rows = cur.fetchall()
                vector_scores = [float(r.get("vector_score") or 0.0) for r in rows]
            else:
                cur.execute(
                    "SELECT id, title, category, content, embedding FROM clinic_knowledge WHERE user_id IS NULL OR user_id = %s;",
                    (user_id,),
                )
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
    request: Request,
    title: str = Form(..., min_length=2),
    category: str = Form(default="Uploaded Doc"),
    text_content: str = Form(default=""),
    file: Optional[UploadFile] = File(default=None),
):
    user = require_user(request)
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
                        INSERT INTO clinic_knowledge (user_id, title, category, content, embedding)
                        VALUES (%s, %s, %s, %s, %s::vector)
                        RETURNING id, user_id, title, category, content, created_at;
                        """,
                        (user["id"], chunk_title, category.strip(), chunk, vector_to_pg_literal(vec)),
                    )
                else:
                    cur.execute(
                        """
                        INSERT INTO clinic_knowledge (user_id, title, category, content, embedding)
                        VALUES (%s, %s, %s, %s, %s::jsonb)
                        RETURNING id, user_id, title, category, content, created_at;
                        """,
                        (user["id"], chunk_title, category.strip(), chunk, json.dumps(vec)),
                    )
                inserted_docs.append(cur.fetchone())
        conn.commit()

    return {
        "source_title": title.strip(),
        "chunks_created": len(inserted_docs),
        "docs": inserted_docs,
    }


# ---------------------------------------------------------------------------
# Doctors, Slots & Per-User Appointments
# ---------------------------------------------------------------------------
@app.get("/api/py/doctors")
def list_doctors():
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT id, name, specialty, available_days, slot_duration_min FROM doctors ORDER BY id ASC;")
            doctors = cur.fetchall()
    return {"doctors": doctors}


@app.get("/api/py/slots")
def check_slots(
    request: Request,
    doctor_id: int = Query(..., gt=0),
    date: str = Query(..., pattern=r"^\d{4}-\d{2}-\d{2}$"),
):
    user = require_user(request)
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
                WHERE user_id = %s
                  AND doctor_id = %s
                  AND appointment_date = %s
                  AND status = 'CONFIRMED';
                """,
                (user["id"], doctor_id, date),
            )
            booked_slots = [r["time_slot"] for r in cur.fetchall()]

    booked_set = set(booked_slots)
    available_slots = [s for s in CLINIC_TIME_SLOTS if s not in booked_set]
    return {"doctor": doctor, "date": date, "available_slots": available_slots, "booked_slots": booked_slots}


@app.get("/api/py/appointments")
def list_appointments(request: Request, query: Optional[str] = Query(default=None)):
    user = require_user(request)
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
                    WHERE a.user_id = %s AND (a.patient_name ILIKE %s OR a.patient_phone ILIKE %s)
                    ORDER BY a.created_at DESC
                    LIMIT 50;
                    """,
                    (user["id"], like, like),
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
                    WHERE a.user_id = %s
                    ORDER BY a.appointment_date ASC, a.time_slot ASC, a.created_at DESC
                    LIMIT 50;
                    """,
                    (user["id"],),
                )
            appointments = cur.fetchall()
    return {"appointments": appointments}


@app.post("/api/py/appointments", status_code=201)
def create_appointment(payload: CreateAppointmentRequest, request: Request):
    user = require_user(request)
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
                WHERE user_id = %s AND doctor_id = %s AND appointment_date = %s
                  AND time_slot = %s AND status = 'CONFIRMED'
                LIMIT 1;
                """,
                (user["id"], payload.doctor_id, payload.date, payload.time_slot),
            )
            if cur.fetchone():
                raise HTTPException(
                    status_code=409,
                    detail=f"Slot {payload.time_slot} on {payload.date} is already booked.",
                )

            cur.execute(
                """
                INSERT INTO appointments (
                    user_id, patient_name, patient_phone, doctor_id, appointment_date, time_slot, reason, status
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, 'CONFIRMED')
                RETURNING
                    id, patient_name, patient_phone, doctor_id,
                    TO_CHAR(appointment_date, 'YYYY-MM-DD') AS appointment_date,
                    time_slot, reason, status, created_at;
                """,
                (
                    user["id"],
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

    full_appt = {**appt, "doctor_name": doctor["name"], "specialty": doctor["specialty"]}
    _emit_webhook_event(user["id"], "appointment.booked", full_appt)
    return {"appointment": full_appt}


@app.delete("/api/py/appointments/{appointment_id}")
def cancel_appointment(appointment_id: int, request: Request):
    user = require_user(request)
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE appointments
                SET status = 'CANCELLED'
                WHERE id = %s AND user_id = %s AND status = 'CONFIRMED'
                RETURNING id, patient_name, TO_CHAR(appointment_date, 'YYYY-MM-DD') AS appointment_date,
                          time_slot, status;
                """,
                (appointment_id, user["id"]),
            )
            updated = cur.fetchone()
        conn.commit()

    if not updated:
        raise HTTPException(status_code=404, detail=f"No active appointment #{appointment_id} found.")
    _emit_webhook_event(user["id"], "appointment.cancelled", updated)
    return {"cancelled": updated}


# ---------------------------------------------------------------------------
# Per-User Calls, LangGraph Multi-Agent Pipeline & HITL Queue
# ---------------------------------------------------------------------------
@app.get("/api/py/calls")
def list_calls(request: Request):
    user = require_user(request)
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
                WHERE user_id = %s
                ORDER BY created_at DESC
                LIMIT 30;
                """,
                (user["id"],),
            )
            calls = cur.fetchall()
    return {"calls": calls}


@app.post("/api/py/calls", status_code=201)
def create_call_log(payload: CreateCallLogRequest, request: Request):
    user = require_user(request)
    ensure_db()
    est_cost = round((payload.duration_sec / 60.0) * EST_COST_PER_MIN_USD, 5)

    wf = run_post_call_workflow(
        call_id=0,
        transcript=payload.transcript,
        is_emergency=payload.is_emergency,
        appointment_id=payload.appointment_id,
        duration_sec=payload.duration_sec,
    )

    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO call_logs (
                    user_id, duration_sec, transcript, summary, is_emergency, appointment_id,
                    intent, urgency, confidence, needs_review, review_status,
                    followup_message, setup_latency_ms, tool_calls_count,
                    est_cost_usd, workflow_engine, audit_notes, agent_trace
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb)
                RETURNING
                    id, duration_sec, transcript, summary, is_emergency, appointment_id,
                    intent, urgency, confidence, needs_review, review_status,
                    followup_message, setup_latency_ms, tool_calls_count,
                    est_cost_usd, workflow_engine, staff_note, audit_notes, agent_trace, created_at;
                """,
                (
                    user["id"],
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
                    json.dumps(wf.get("agent_trace") or []),
                ),
            )
            call = cur.fetchone()
        conn.commit()

    if call["is_emergency"]:
        _emit_webhook_event(
            user["id"],
            "emergency.detected",
            {
                "call_id": call["id"],
                "summary": call["summary"],
                "urgency": call["urgency"],
                "followup_message": call["followup_message"],
            },
        )
    _emit_webhook_event(
        user["id"],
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
def reprocess_call_workflow(call_id: int, request: Request):
    user = require_user(request)
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM call_logs WHERE id = %s AND user_id = %s LIMIT 1;", (call_id, user["id"]))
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

            cur.execute(
                """
                UPDATE call_logs
                SET summary = %s, intent = %s, urgency = %s, confidence = %s,
                    needs_review = %s, review_status = %s, is_emergency = %s,
                    followup_message = %s, workflow_engine = %s,
                    audit_notes = %s, agent_trace = %s::jsonb
                WHERE id = %s AND user_id = %s
                RETURNING
                    id, duration_sec, transcript, summary, is_emergency, appointment_id,
                    intent, urgency, confidence, needs_review, review_status,
                    followup_message, setup_latency_ms, tool_calls_count,
                    est_cost_usd, workflow_engine, staff_note, audit_notes, agent_trace, created_at;
                """,
                (
                    wf["summary"], wf["intent"], wf["urgency"], float(wf["confidence"]),
                    bool(wf["needs_review"]), wf["review_status"], bool(wf["is_emergency"]),
                    wf["followup_message"], wf.get("engine", "langgraph-multi-agent"),
                    wf.get("audit_notes", ""), json.dumps(wf.get("agent_trace") or []),
                    call_id, user["id"],
                ),
            )
            updated = cur.fetchone()
        conn.commit()
    return {"call": updated, "workflow_route": wf.get("route_taken")}


@app.post("/api/py/calls/{call_id}/resolve")
def resolve_hitl_call(call_id: int, payload: ResolveCallRequest, request: Request):
    user = require_user(request)
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE call_logs
                SET review_status = %s, staff_note = %s,
                    needs_review = CASE WHEN %s = 'RESOLVED' THEN FALSE ELSE TRUE END
                WHERE id = %s AND user_id = %s
                RETURNING id, summary, urgency, review_status, needs_review, staff_note;
                """,
                (payload.review_status, payload.staff_note.strip(), payload.review_status, call_id, user["id"]),
            )
            updated = cur.fetchone()
        conn.commit()
    if not updated:
        raise HTTPException(status_code=404, detail=f"Call #{call_id} not found.")
    return {"call": updated}


# ---------------------------------------------------------------------------
# Per-User Webhooks & n8n Integration
# ---------------------------------------------------------------------------
@app.get("/api/py/webhooks/settings")
def get_webhook_settings(request: Request):
    user = require_user(request)
    ensure_db()
    _ensure_webhook_row(user["id"])
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT target_url, signing_secret, enabled, updated_at FROM webhook_settings WHERE user_id = %s;",
                (user["id"],),
            )
            cfg = cur.fetchone()
    return {"settings": cfg}


@app.put("/api/py/webhooks/settings")
def update_webhook_settings(payload: WebhookSettingsRequest, request: Request):
    user = require_user(request)
    url = payload.target_url.strip()
    if url and not (url.startswith("http://") or url.startswith("https://")):
        raise HTTPException(status_code=400, detail="Webhook URL must start with http:// or https://")

    ensure_db()
    _ensure_webhook_row(user["id"])
    with get_conn() as conn:
        with conn.cursor() as cur:
            secret = payload.signing_secret.strip()
            if not secret:
                cur.execute("SELECT signing_secret FROM webhook_settings WHERE user_id = %s;", (user["id"],))
                row = cur.fetchone()
                secret = (row or {}).get("signing_secret") or ("whsec_" + secrets.token_hex(12))

            cur.execute(
                """
                UPDATE webhook_settings
                SET target_url = %s, signing_secret = %s, enabled = %s, updated_at = NOW()
                WHERE user_id = %s
                RETURNING target_url, signing_secret, enabled, updated_at;
                """,
                (url, secret, payload.enabled, user["id"]),
            )
            cfg = cur.fetchone()
        conn.commit()
    return {"settings": cfg}


@app.post("/api/py/webhooks/test")
def test_webhook(request: Request):
    user = require_user(request)
    ensure_db()
    logged = _emit_webhook_event(
        user["id"],
        "test.ping",
        {"message": f"Hello {user['full_name']}! Your MediFlow AI webhook is active."},
    )
    if logged is None:
        raise HTTPException(status_code=400, detail="No enabled webhook URL configured.")
    return {"event": logged}


@app.get("/api/py/webhooks/events")
def list_webhook_events(request: Request):
    user = require_user(request)
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, event_type, target_url, payload, http_status, latency_ms, success, error_message, created_at
                FROM webhook_events
                WHERE user_id = %s
                ORDER BY created_at DESC
                LIMIT 25;
                """,
                (user["id"],),
            )
            events = cur.fetchall()
    return {"events": events}


# ---------------------------------------------------------------------------
# Per-User Long-Term Patient Memory
# ---------------------------------------------------------------------------
@app.get("/api/py/memory")
def list_patient_memories(request: Request):
    user = require_user(request)
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, patient_phone, patient_name, preferred_doctor,
                       preferences_note, last_summary, visit_count, updated_at
                FROM patient_memory
                WHERE user_id = %s
                ORDER BY updated_at DESC
                LIMIT 50;
                """,
                (user["id"],),
            )
            memories = cur.fetchall()
    return {"memories": memories}


@app.get("/api/py/memory/{patient_phone}")
def recall_patient_memory(patient_phone: str, request: Request):
    user = require_user(request)
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, patient_phone, patient_name, preferred_doctor,
                       preferences_note, last_summary, visit_count, updated_at
                FROM patient_memory
                WHERE user_id = %s AND patient_phone = %s
                LIMIT 1;
                """,
                (user["id"], patient_phone.strip()),
            )
            row = cur.fetchone()
    if not row:
        return {"found": False, "memory": None}
    return {"found": True, "memory": row}


@app.post("/api/py/memory", status_code=201)
def save_patient_memory(payload: SaveMemoryRequest, request: Request):
    user = require_user(request)
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO patient_memory
                    (user_id, patient_phone, patient_name, preferred_doctor, preferences_note, last_summary, visit_count)
                VALUES (%s, %s, %s, %s, %s, %s, 1)
                ON CONFLICT (user_id, patient_phone) DO UPDATE SET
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
                    user["id"],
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
# Per-User Observability KPIs
# ---------------------------------------------------------------------------
@app.get("/api/py/analytics")
def get_analytics(request: Request):
    user = require_user(request)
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
                FROM call_logs
                WHERE user_id = %s;
                """,
                (user["id"],),
            )
            call_stats = cur.fetchone() or {}

            cur.execute(
                """
                SELECT
                    COUNT(*) FILTER (WHERE status = 'CONFIRMED')::int AS confirmed_appointments,
                    COUNT(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled_appointments
                FROM appointments
                WHERE user_id = %s;
                """,
                (user["id"],),
            )
            appt_stats = cur.fetchone() or {}

            cur.execute(
                "SELECT COUNT(*)::int AS kb_docs FROM clinic_knowledge WHERE user_id IS NULL OR user_id = %s;",
                (user["id"],),
            )
            kb_stats = cur.fetchone() or {}

            cur.execute(
                """
                SELECT
                    COUNT(*)::int AS total_webhooks,
                    COUNT(*) FILTER (WHERE success = TRUE)::int AS successful_webhooks
                FROM webhook_events
                WHERE user_id = %s;
                """,
                (user["id"],),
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
# MCP JSON-RPC 2.0 Server Endpoint (public discovery + shared KB/doctors tools)
# ---------------------------------------------------------------------------
@app.get("/api/py/mcp")
def mcp_info():
    return {
        "protocol": "Model Context Protocol (MCP) JSON-RPC 2.0",
        "protocolVersion": MCP_PROTOCOL_VERSION,
        "endpoint": "/api/py/mcp",
        "tools": MCP_TOOLS,
    }


@app.post("/api/py/mcp")
async def mcp_rpc(request: Request):
    user = _get_optional_user(request)
    payload = await request.json()

    def _exec(name: str, args: Dict[str, Any]) -> Dict[str, Any]:
        if name == "search_clinic_kb":
            return _search_kb_for_user(
                user["id"] if user else None,
                query=str(args.get("query", "")),
                top_k=int(args.get("top_k", 3)),
                mode="hybrid",
            )
        if name == "list_doctors":
            return list_doctors()
        if not user:
            raise PermissionError("Authentication required for user-scoped MCP tools.")
        if name == "check_available_slots":
            return check_slots(request, int(args.get("doctor_id", 0)), str(args.get("date", "")))
        if name == "get_appointments":
            return list_appointments(request, args.get("query"))
        if name == "recall_patient_memory":
            return recall_patient_memory(str(args.get("patient_phone", "")), request)
        raise ValueError(f"Unsupported tool: {name}")

    return handle_mcp_request(payload, _exec)
