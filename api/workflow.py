"""
Post-call Multi-Agent Collaboration LangGraph workflow for MediFlow AI.

Graph topology (3 collaborating agents):
  1. Triage Analyst Agent   (triage_analyst)
  2. Compliance Auditor Agent (compliance_auditor) — catches missed red flags & low confidence
  3. Conditional Router ->
       - Escalation Agent   (flag_hitl)       -> END
       - Patient Comms Agent (draft_followup) -> END
"""

import json
import os
import re
from typing import Any, Dict, List, Optional, TypedDict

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
    # Agent outputs
    summary: str
    intent: str
    urgency: str
    confidence: float
    audit_passed: bool
    audit_notes: str
    needs_review: bool
    review_status: str
    followup_message: str
    route_taken: str
    engine: str
    agent_trace: List[Dict[str, str]]


def _append_trace(state: CallWorkflowState, agent: str, action: str) -> List[Dict[str, str]]:
    trace = list(state.get("agent_trace") or [])
    trace.append({"agent": agent, "action": action})
    return trace


def _deterministic_extract(
    transcript: str, is_emergency: bool, appointment_id: Optional[int]
) -> Dict[str, Any]:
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

    if any(
        w in text
        for w in ["insurance", "cashless", "fee", "cost", "parking", "hours", "prepare", "ecg", "fasting"]
    ):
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


def triage_analyst_node(state: CallWorkflowState) -> Dict[str, Any]:
    """Agent 1 (Triage Analyst): Extracts structured summary, intent, urgency, and confidence."""
    transcript = state.get("transcript", "")
    is_emergency = bool(state.get("is_emergency", False))
    appointment_id = state.get("appointment_id")

    fallback = _deterministic_extract(transcript, is_emergency, appointment_id)
    out: Dict[str, Any] = fallback

    api_key = os.getenv("GEMINI_API_KEY")
    if fallback["urgency"] != "EMERGENCY" and api_key and genai is not None and transcript.strip():
        prompt = f"""You are a clinical operations Triage Analyst Agent. Analyze this voice call transcript and return STRICT JSON only (no markdown).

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
            out = {
                "summary": str(parsed.get("summary") or fallback["summary"])[:450],
                "intent": str(parsed.get("intent") or fallback["intent"]),
                "urgency": str(parsed.get("urgency") or fallback["urgency"]).upper(),
                "confidence": max(
                    0.0, min(1.0, float(parsed.get("confidence", fallback["confidence"])))
                ),
            }
        except Exception:
            out = fallback

    out["agent_trace"] = _append_trace(
        state,
        "TriageAnalystAgent",
        f"intent={out['intent']}, urgency={out['urgency']}, conf={out['confidence']:.2f}",
    )
    return out


def compliance_auditor_node(state: CallWorkflowState) -> Dict[str, Any]:
    """
    Agent 2 (Compliance Auditor): Independently cross-checks the analyst's classification
    for missed clinical red flags or safety policy violations.
    """
    text = (state.get("transcript") or "").lower()
    detected = [kw for kw in EMERGENCY_KEYWORDS if kw in text]
    urgency = (state.get("urgency") or "LOW").upper()
    confidence = float(state.get("confidence", 0.0))
    is_emergency = bool(state.get("is_emergency", False))

    if detected and urgency != "EMERGENCY":
        notes = f"OVERRIDE: Auditor caught missed red-flag ({', '.join(detected[:3])}). Escalated to EMERGENCY."
        return {
            "urgency": "EMERGENCY",
            "is_emergency": True,
            "intent": "EMERGENCY_TRIAGE",
            "audit_passed": False,
            "audit_notes": notes,
            "agent_trace": _append_trace(state, "ComplianceAuditorAgent", notes),
        }

    if is_emergency or urgency in ("EMERGENCY", "HIGH"):
        notes = "Verified high-risk/emergency classification — routing to HITL staff review."
        return {
            "audit_passed": True,
            "audit_notes": notes,
            "agent_trace": _append_trace(state, "ComplianceAuditorAgent", notes),
        }

    if confidence < 0.7:
        notes = f"Confidence {confidence:.2f} below 0.70 safety threshold — routing to HITL review."
        return {
            "audit_passed": False,
            "audit_notes": notes,
            "agent_trace": _append_trace(state, "ComplianceAuditorAgent", notes),
        }

    notes = "Safety audit passed. No red flags detected; clearing for automated follow-up."
    return {
        "audit_passed": True,
        "audit_notes": notes,
        "agent_trace": _append_trace(state, "ComplianceAuditorAgent", notes),
    }


def safety_router_edge(state: CallWorkflowState) -> str:
    urgency = (state.get("urgency") or "LOW").upper()
    confidence = float(state.get("confidence", 0.0))
    if state.get("is_emergency") or urgency in ("EMERGENCY", "HIGH") or confidence < 0.7:
        return "flag_hitl"
    return "draft_followup"


def flag_hitl_node(state: CallWorkflowState) -> Dict[str, Any]:
    """Agent 3a (Escalation Agent): Flags emergency or uncertain calls for human staff."""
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
        "agent_trace": _append_trace(state, "EscalationAgent", "Routed to HITL PENDING queue."),
    }


def draft_followup_node(state: CallWorkflowState) -> Dict[str, Any]:
    """Agent 3b (Patient Comms Agent): Drafts concise follow-up SMS/email confirmation."""
    appt_id = state.get("appointment_id")
    if appt_id:
        msg = (
            f"Hi! Thank you for calling MediFlow Clinic. Your appointment (#{appt_id}) is confirmed. "
            "Please arrive 10 minutes early with a valid photo ID. Reply or call at least 2 hours prior to reschedule."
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
        "agent_trace": _append_trace(state, "PatientCommsAgent", "Drafted automated follow-up message."),
    }


def run_post_call_workflow(
    call_id: int,
    transcript: str,
    is_emergency: bool = False,
    appointment_id: Optional[int] = None,
    duration_sec: int = 0,
) -> Dict[str, Any]:
    """Executes the 3-agent collaborative LangGraph workflow."""
    initial_state: CallWorkflowState = {
        "call_id": call_id,
        "transcript": transcript or "",
        "is_emergency": bool(is_emergency),
        "appointment_id": appointment_id,
        "duration_sec": int(duration_sec or 0),
        "agent_trace": [],
    }

    if HAS_LANGGRAPH:
        graph = StateGraph(CallWorkflowState)
        graph.add_node("triage_analyst", triage_analyst_node)
        graph.add_node("compliance_auditor", compliance_auditor_node)
        graph.add_node("flag_hitl", flag_hitl_node)
        graph.add_node("draft_followup", draft_followup_node)

        graph.set_entry_point("triage_analyst")
        graph.add_edge("triage_analyst", "compliance_auditor")
        graph.add_conditional_edges(
            "compliance_auditor",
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
        final_state["engine"] = "langgraph-multi-agent"
        return dict(final_state)

    state: Dict[str, Any] = dict(initial_state)
    state.update(triage_analyst_node(state))  # type: ignore[arg-type]
    state.update(compliance_auditor_node(state))  # type: ignore[arg-type]
    branch = safety_router_edge(state)  # type: ignore[arg-type]
    if branch == "flag_hitl":
        state.update(flag_hitl_node(state))  # type: ignore[arg-type]
    else:
        state.update(draft_followup_node(state))  # type: ignore[arg-type]
    state["engine"] = "multi-agent-fallback"
    return state
