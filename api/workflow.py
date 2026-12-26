"""
Post-call LangGraph multi-node workflow for MediFlow AI.

Graph topology:
  extract_insights -> safety_router
    - emergency / low confidence / unresolved -> flag_hitl -> END
    - routine confirmed call                  -> draft_followup -> END
"""

import json
import os
import re
from typing import Any, Dict, Optional, TypedDict

try:
    from google import genai
except Exception:
    genai = None  # type: ignore[assignment]

try:
    from langgraph.graph import END, StateGraph
    HAS_LANGGRAPH = True
except Exception:
    HAS_LANGGRAPH = False

EMERGENCY_KEYWORDS = [
    "chest pain",
    "heart attack",
    "left arm",
    "can't breathe",
    "cannot breathe",
    "difficulty breathing",
    "shortness of breath",
    "facial droop",
    "slurred speech",
    "sudden numbness",
    "stroke",
    "severe bleeding",
    "unconscious",
    "suicidal",
    "kill myself",
    "overdose",
]


class CallWorkflowState(TypedDict, total=False):
    call_id: int
    transcript: str
    is_emergency: bool
    appointment_id: Optional[int]
    duration_sec: int
    # Populated by nodes
    summary: str
    intent: str
    urgency: str
    confidence: float
    needs_review: bool
    review_status: str
    followup_message: str
    route_taken: str
    engine: str


def _deterministic_extract(transcript: str, is_emergency: bool, appointment_id: Optional[int]) -> Dict[str, Any]:
    text = (transcript or "").lower()
    detected_flags = [kw for kw in EMERGENCY_KEYWORDS if kw in text]
    emergency = is_emergency or len(detected_flags) > 0

    if emergency:
        flags_str = ", ".join(detected_flags[:3]) or "reported red-flag symptoms"
        return {
            "summary": f"Emergency escalation triggered ({flags_str}). Routine booking halted.",
            "intent": "EMERGENCY_TRIAGE",
            "urgency": "EMERGENCY",
            "confidence": 0.96,
        }

    if appointment_id:
        return {
            "summary": f"Patient booked confirmed Appointment #{appointment_id} via voice call.",
            "intent": "BOOK_APPOINTMENT",
            "urgency": "LOW",
            "confidence": 0.93,
        }

    if any(w in text for w in ["cancel", "reschedule", "change my appointment"]):
        return {
            "summary": "Patient called to cancel or reschedule an existing appointment.",
            "intent": "MODIFY_APPOINTMENT",
            "urgency": "MEDIUM",
            "confidence": 0.85,
        }

    if any(w in text for w in ["insurance", "cashless", "fee", "cost", "parking", "hours", "prepare", "ecg", "fasting"]):
        return {
            "summary": "Patient asked a clinic policy, billing, or preparation question.",
            "intent": "FAQ_INQUIRY",
            "urgency": "LOW",
            "confidence": 0.88,
        }

    if len(text.strip()) < 25:
        return {
            "summary": "Short or incomplete voice call — staff follow-up recommended.",
            "intent": "UNKNOWN",
            "urgency": "MEDIUM",
            "confidence": 0.55,
        }

    return {
        "summary": "General clinic inquiry handled by Maya voice receptionist.",
        "intent": "GENERAL_INQUIRY",
        "urgency": "LOW",
        "confidence": 0.82,
    }


def extract_insights_node(state: CallWorkflowState) -> Dict[str, Any]:
    """Node 1: Extracts structured summary, intent, urgency, and confidence."""
    transcript = state.get("transcript", "")
    is_emergency = bool(state.get("is_emergency", False))
    appointment_id = state.get("appointment_id")

    # Deterministic safety floor runs first so critical red flags are never missed
    fallback = _deterministic_extract(transcript, is_emergency, appointment_id)
    if fallback["urgency"] == "EMERGENCY":
        return fallback

    api_key = os.getenv("GEMINI_API_KEY")
    if api_key and genai is not None and transcript.strip():
        prompt = f"""You are a clinical operations QA analyst. Analyze this clinic receptionist voice call transcript and return STRICT JSON only (no markdown).

Transcript:
\"\"\"{transcript[:3500]}\"\"\"

Existing flags:
- is_emergency: {is_emergency}
- booked_appointment_id: {appointment_id}

Return JSON with exactly these keys:
{{
  "summary": "One concise sentence summarizing the call outcome.",
  "intent": "BOOK_APPOINTMENT" | "MODIFY_APPOINTMENT" | "FAQ_INQUIRY" | "EMERGENCY_TRIAGE" | "GENERAL_INQUIRY" | "UNKNOWN",
  "urgency": "LOW" | "MEDIUM" | "HIGH" | "EMERGENCY",
  "confidence": 0.0 to 1.0
}}"""
        try:
            client = genai.Client(api_key=api_key)
            resp = client.models.generate_content(
                model="gemini-2.5-flash",
                contents=prompt,
            )
            raw = (resp.text or "").strip()
            raw = re.sub(r"^```json\s*", "", raw, flags=re.IGNORECASE)
            raw = re.sub(r"\s*```$", "", raw)
            parsed = json.loads(raw)
            return {
                "summary": str(parsed.get("summary") or fallback["summary"])[:450],
                "intent": str(parsed.get("intent") or fallback["intent"]),
                "urgency": str(parsed.get("urgency") or fallback["urgency"]).upper(),
                "confidence": max(0.0, min(1.0, float(parsed.get("confidence", fallback["confidence"])))),
            }
        except Exception:
            pass

    return fallback


def safety_router_edge(state: CallWorkflowState) -> str:
    """Conditional Node 2: Routes risky, emergency, or low-confidence calls to HITL review."""
    urgency = (state.get("urgency") or "LOW").upper()
    confidence = float(state.get("confidence", 0.0))
    if state.get("is_emergency") or urgency in ("EMERGENCY", "HIGH") or confidence < 0.7:
        return "flag_hitl"
    return "draft_followup"


def flag_hitl_node(state: CallWorkflowState) -> Dict[str, Any]:
    """Node 3a: Human-in-the-Loop escalation for emergency or uncertain calls."""
    urgency = (state.get("urgency") or "MEDIUM").upper()
    reason = state.get("summary") or "Call requires clinical staff review."
    if urgency == "EMERGENCY":
        msg = (
            f"URGENT STAFF ALERT: {reason} Verify caller reached emergency services "
            "(108/112/911) and document outcome before closing ticket."
        )
    else:
        msg = (
            f"HUMAN REVIEW NEEDED (confidence {state.get('confidence', 0):.2f}): {reason} "
            "Please call the patient back to confirm details."
        )
    return {
        "needs_review": True,
        "review_status": "PENDING",
        "is_emergency": bool(state.get("is_emergency") or urgency == "EMERGENCY"),
        "followup_message": msg,
        "route_taken": "flag_hitl",
    }


def draft_followup_node(state: CallWorkflowState) -> Dict[str, Any]:
    """Node 3b: Drafts a concise patient follow-up SMS/email message."""
    appt_id = state.get("appointment_id")
    if appt_id:
        msg = (
            f"Hi! Thank you for calling MediFlow Clinic. Your appointment (#{appt_id}) is confirmed. "
            "Please arrive 10 minutes early with a valid photo ID. Reply or call us at least 2 hours prior to reschedule."
        )
    else:
        msg = (
            "Hi! Thank you for calling MediFlow Clinic. Let us know if you'd like to schedule an "
            "appointment or need help with clinic hours, fees, or insurance."
        )
    return {
        "needs_review": False,
        "review_status": "AUTO_RESOLVED",
        "followup_message": msg,
        "route_taken": "draft_followup",
    }


def run_post_call_workflow(
    call_id: int,
    transcript: str,
    is_emergency: bool = False,
    appointment_id: Optional[int] = None,
    duration_sec: int = 0,
) -> Dict[str, Any]:
    """Executes the post-call LangGraph state graph and returns structured results."""
    initial_state: CallWorkflowState = {
        "call_id": call_id,
        "transcript": transcript or "",
        "is_emergency": bool(is_emergency),
        "appointment_id": appointment_id,
        "duration_sec": int(duration_sec or 0),
    }

    if HAS_LANGGRAPH:
        graph = StateGraph(CallWorkflowState)
        graph.add_node("extract_insights", extract_insights_node)
        graph.add_node("flag_hitl", flag_hitl_node)
        graph.add_node("draft_followup", draft_followup_node)

        graph.set_entry_point("extract_insights")
        graph.add_conditional_edges(
            "extract_insights",
            safety_router_edge,
            {
                "flag_hitl": "flag_hitl",
                "draft_followup": "draft_followup",
            },
        )
        graph.add_edge("flag_hitl", END)
        graph.add_edge("draft_followup", END)

        compiled = graph.compile()
        final_state = compiled.invoke(initial_state)
        final_state["engine"] = "langgraph"
        return dict(final_state)

    # Pure-Python equivalent fallback if langgraph is unavailable
    state = dict(initial_state)
    state.update(extract_insights_node(state))  # type: ignore[arg-type]
    branch = safety_router_edge(state)  # type: ignore[arg-type]
    if branch == "flag_hitl":
        state.update(flag_hitl_node(state))  # type: ignore[arg-type]
    else:
        state.update(draft_followup_node(state))  # type: ignore[arg-type]
    state["engine"] = "python-fallback"
    return state
