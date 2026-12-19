import os
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Optional

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from google import genai
from pydantic import BaseModel, Field
import psycopg
from psycopg.rows import dict_row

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

DEFAULT_LIVE_MODEL = os.getenv(
    "GEMINI_LIVE_MODEL", "gemini-2.5-flash-native-audio-preview-12-2025"
)

app = FastAPI(
    title="MediFlow AI — Voice Receptionist API",
    description="FastAPI backend powering Gemini Live API ephemeral tokens and Neon Postgres scheduling.",
    version="1.0.0",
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


def ensure_db() -> None:
    """Idempotently creates tables and seeds clinic doctors on first DB access."""
    global _db_initialized
    if _db_initialized:
        return

    with get_conn() as conn:
        with conn.cursor() as cur:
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
            cur.execute("SELECT COUNT(*)::int AS cnt FROM doctors;")
            row = cur.fetchone()
            if row and row["cnt"] == 0:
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
        conn.commit()
    _db_initialized = True


def build_system_instruction(today_iso: str) -> str:
    return f"""You are Maya, the calm, friendly, and clinically safe AI Voice Receptionist for MediFlow Clinic.
Today's date is {today_iso}.

CORE RESPONSIBILITIES:
1. Greet callers warmly and briefly (1-2 short sentences — this is a live voice call).
2. Help patients:
   - Browse clinic doctors and specialties (use list_doctors)
   - Check real available appointment slots (use check_available_slots)
   - Book appointments (use book_appointment — collect patient name, phone number, doctor, date, time slot, and brief reason)
   - Look up existing appointments (use get_appointments)
   - Cancel existing appointments (use cancel_appointment)
3. Always speak naturally and concisely. Never read raw JSON or markdown formatting out loud.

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
- Clinic hours: Morning 09:00–12:00, Afternoon 14:00–17:00."""


VOICE_TOOL_DECLARATIONS = [
    {
        "functionDeclarations": [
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
                        "doctor_id": {
                            "type": "INTEGER",
                            "description": "Numeric ID of the doctor from list_doctors.",
                        },
                        "date": {
                            "type": "STRING",
                            "description": "Appointment date in YYYY-MM-DD format.",
                        },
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
        ]
    }
]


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


@app.get("/api/py/health")
def health_check():
    return {
        "status": "healthy",
        "backend": "FastAPI on Vercel",
        "live_model": DEFAULT_LIVE_MODEL,
        "has_gemini_key": bool(os.getenv("GEMINI_API_KEY")),
        "has_database_url": bool(
            os.getenv("DATABASE_URL")
            or os.getenv("POSTGRES_URL")
            or os.getenv("STORAGE_DATABASE_URL")
            or os.getenv("STORAGE_POSTGRES_URL")
        ),
    }


@app.post("/api/py/token")
def create_live_token():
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
                        a.id,
                        a.patient_name,
                        a.patient_phone,
                        a.doctor_id,
                        d.name AS doctor_name,
                        d.specialty,
                        TO_CHAR(a.appointment_date, 'YYYY-MM-DD') AS appointment_date,
                        a.time_slot,
                        a.reason,
                        a.status,
                        a.created_at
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
                        a.id,
                        a.patient_name,
                        a.patient_phone,
                        a.doctor_id,
                        d.name AS doctor_name,
                        d.specialty,
                        TO_CHAR(a.appointment_date, 'YYYY-MM-DD') AS appointment_date,
                        a.time_slot,
                        a.reason,
                        a.status,
                        a.created_at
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
                    id,
                    patient_name,
                    patient_phone,
                    doctor_id,
                    TO_CHAR(appointment_date, 'YYYY-MM-DD') AS appointment_date,
                    time_slot,
                    reason,
                    status,
                    created_at;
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

    return {
        "appointment": {
            **appt,
            "doctor_name": doctor["name"],
            "specialty": doctor["specialty"],
        }
    }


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
                    id,
                    patient_name,
                    TO_CHAR(appointment_date, 'YYYY-MM-DD') AS appointment_date,
                    time_slot,
                    status;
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
    return {"cancelled": updated}


@app.get("/api/py/calls")
def list_calls():
    ensure_db()
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT id, duration_sec, transcript, summary, is_emergency, appointment_id, created_at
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
    with get_conn() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO call_logs (duration_sec, transcript, summary, is_emergency, appointment_id)
                VALUES (%s, %s, %s, %s, %s)
                RETURNING id, duration_sec, transcript, summary, is_emergency, appointment_id, created_at;
                """,
                (
                    payload.duration_sec,
                    payload.transcript,
                    payload.summary,
                    payload.is_emergency,
                    payload.appointment_id,
                ),
            )
            call = cur.fetchone()
        conn.commit()
    return {"call": call}
