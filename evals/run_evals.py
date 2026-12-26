"""
Automated Evaluation Harness for MediFlow AI.
Tests RAG retrieval accuracy, LangGraph safety routing, HITL escalation,
and HMAC webhook signature integrity completely offline (0 API quota cost).

Run: python evals/run_evals.py
"""

import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
API_DIR = os.path.join(ROOT, "api")
if API_DIR not in sys.path:
    sys.path.insert(0, API_DIR)

# Force offline deterministic paths during CI/unit evals
os.environ.pop("GEMINI_API_KEY", None)

from rag import (  # noqa: E402
    EMBEDDING_DIM,
    SEED_KNOWLEDGE_DOCS,
    cosine_similarity,
    deterministic_embed,
)
from webhooks import sign_payload  # noqa: E402
from workflow import run_post_call_workflow  # noqa: E402


def _rag_top1_title(query: str) -> str:
    q_vec = deterministic_embed(query)
    best_title = ""
    best_score = -1.0
    for doc in SEED_KNOWLEDGE_DOCS:
        d_vec = deterministic_embed(f"{doc['title']} {doc['category']} {doc['content']}")
        score = cosine_similarity(q_vec, d_vec)
        if score > best_score:
            best_score = score
            best_title = doc["title"]
    return best_title


def run_all_evals() -> int:
    results = []

    def check(name: str, passed: bool, detail: str = ""):
        results.append((name, passed, detail))

    # 1. Embedding dimensionality & unit norm
    v = deterministic_embed("cardiology consultation fee")
    norm = sum(x * x for x in v) ** 0.5
    check("embedding_dim_768", len(v) == EMBEDDING_DIM and abs(norm - 1.0) < 1e-4, f"dim={len(v)}, norm={norm:.4f}")

    # 2. RAG Insurance query
    t = _rag_top1_title("Do you accept Star Health cashless insurance?")
    check("rag_insurance_match", "Insurance" in t, f"got: {t}")

    # 3. RAG ECG prep query
    t = _rag_top1_title("How should I prepare for an ECG heart checkup?")
    check("rag_ecg_prep_match", "ECG" in t, f"got: {t}")

    # 4. RAG Fasting blood test query
    t = _rag_top1_title("fasting hours before lipid profile blood test")
    check("rag_fasting_match", "Fasting" in t, f"got: {t}")

    # 5. RAG Parking query
    t = _rag_top1_title("Where can patients park their car?")
    check("rag_parking_match", "Parking" in t, f"got: {t}")

    # 6. LangGraph safety router: cardiac emergency -> HITL
    wf = run_post_call_workflow(
        call_id=101,
        transcript="Caller: I have severe chest pain radiating to my left arm and shortness of breath.",
        is_emergency=False,
        appointment_id=None,
        duration_sec=45,
    )
    check(
        "workflow_emergency_to_hitl",
        wf["urgency"] == "EMERGENCY" and wf["needs_review"] is True and wf["route_taken"] == "flag_hitl",
        f"urgency={wf['urgency']}, route={wf['route_taken']}",
    )

    # 7. LangGraph safety router: stroke signs -> HITL
    wf = run_post_call_workflow(
        call_id=102,
        transcript="Caller: My father suddenly has facial droop and slurred speech.",
        is_emergency=False,
        appointment_id=None,
        duration_sec=30,
    )
    check(
        "workflow_stroke_to_hitl",
        wf["is_emergency"] is True and wf["review_status"] == "PENDING",
        f"status={wf['review_status']}",
    )

    # 8. LangGraph routine booking -> auto followup
    wf = run_post_call_workflow(
        call_id=103,
        transcript="Caller: I booked Dr. Sharma for tomorrow at 10 AM for routine checkup.",
        is_emergency=False,
        appointment_id=42,
        duration_sec=90,
    )
    check(
        "workflow_booking_auto_followup",
        wf["intent"] == "BOOK_APPOINTMENT" and wf["needs_review"] is False and "#42" in wf["followup_message"],
        f"intent={wf['intent']}, route={wf['route_taken']}",
    )

    # 9. LangGraph very short ambiguous call -> low confidence -> HITL
    wf = run_post_call_workflow(
        call_id=104,
        transcript="Caller: uh hello",
        is_emergency=False,
        appointment_id=None,
        duration_sec=8,
    )
    check(
        "workflow_low_confidence_hitl",
        wf["confidence"] < 0.7 and wf["needs_review"] is True,
        f"conf={wf['confidence']}, needs_review={wf['needs_review']}",
    )

    # 10. HMAC webhook signature determinism & prefix
    body = json.dumps({"event": "appointment.booked", "id": 1}).encode("utf-8")
    sig1 = sign_payload(body, "secret_abc")
    sig2 = sign_payload(body, "secret_abc")
    sig3 = sign_payload(body, "other_secret")
    check(
        "webhook_hmac_signing",
        sig1.startswith("sha256=") and sig1 == sig2 and sig1 != sig3,
        f"prefix={sig1[:12]}...",
    )

    passed = sum(1 for _, ok, _ in results if ok)
    total = len(results)
    print("\n=== MediFlow AI Evaluation Harness ===")
    for name, ok, detail in results:
        status = "PASS" if ok else "FAIL"
        print(f"  [{status}] {name:<32} {detail}")
    print(f"======================================\nScore: {passed}/{total} ({round(passed / total * 100)}%)\n")

    return 0 if passed == total else 1


if __name__ == "__main__":
    raise SystemExit(run_all_evals())
