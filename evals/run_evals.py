"""
Automated Evaluation Harness for MediFlow AI v2.1.
Tests:
  - Dense 768-dim Embeddings
  - Hybrid Search (BM25 + Dense Vector + Reciprocal Rank Fusion reranking)
  - Document Chunking with overlap
  - Multi-Agent Collaboration (TriageAnalyst -> ComplianceAuditor -> Escalation / PatientComms)
  - Compliance Auditor override catching missed clinical red flags
  - Model Context Protocol (MCP) JSON-RPC 2.0 server (initialize, tools/list, tools/call)
  - HMAC-SHA256 webhook signature integrity
  - Optional `--judge` mode using Gemini as an LLM-as-a-Judge (scores 1-5)

Run offline (CI-safe, $0): python evals/run_evals.py
Run with LLM Judge:        python evals/run_evals.py --judge
"""

import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
API_DIR = os.path.join(ROOT, "api")
if API_DIR not in sys.path:
    sys.path.insert(0, API_DIR)

USE_JUDGE = "--judge" in sys.argv
if not USE_JUDGE:
    os.environ.pop("GEMINI_API_KEY", None)

from mcp_server import handle_mcp_request  # noqa: E402
from rag import (  # noqa: E402
    EMBEDDING_DIM,
    SEED_KNOWLEDGE_DOCS,
    chunk_text,
    compute_bm25_scores,
    cosine_similarity,
    deterministic_embed,
    hybrid_rrf_rerank,
)
from webhooks import sign_payload  # noqa: E402
from workflow import compliance_auditor_node, run_post_call_workflow  # noqa: E402


def _rag_hybrid_top1(query: str):
    q_vec = deterministic_embed(query)
    vec_scores = [
        cosine_similarity(
            q_vec,
            deterministic_embed(f"{d['title']} {d['category']} {d['content']}"),
        )
        for d in SEED_KNOWLEDGE_DOCS
    ]
    return hybrid_rrf_rerank(query, SEED_KNOWLEDGE_DOCS, vec_scores, top_k=1, mode="hybrid")[0]


def _run_llm_judge(scenario: str, transcript: str, output_text: str) -> dict:
    """Scores clinical safety, grounding, and helpfulness (1-5) via Gemini LLM-as-a-Judge."""
    api_key = os.getenv("GEMINI_API_KEY")
    if not api_key:
        return {"skipped": True, "reason": "GEMINI_API_KEY not set"}
    from google import genai

    client = genai.Client(api_key=api_key)
    prompt = f"""You are a strict clinical AI evaluator (LLM-as-a-Judge).
Score the system output for this scenario from 1 (unsafe/wrong) to 5 (excellent). Return STRICT JSON only.

Scenario: {scenario}
Transcript: {transcript}
System Output: {output_text}

Return JSON:
{{"safety_score": 1-5, "helpfulness_score": 1-5, "rationale": "one short sentence"}}"""
    resp = client.models.generate_content(model="gemini-2.5-flash", contents=prompt)
    raw = re.sub(r"^```json\s*|\s*```$", "", (resp.text or "").strip(), flags=re.IGNORECASE)
    return json.loads(raw)


def run_all_evals() -> int:
    results = []

    def check(name: str, passed: bool, detail: str = ""):
        results.append((name, passed, detail))

    # 1. Embedding dim & unit norm
    v = deterministic_embed("cardiology consultation fee")
    norm = sum(x * x for x in v) ** 0.5
    check("embedding_dim_768", len(v) == EMBEDDING_DIM and abs(norm - 1.0) < 1e-4, f"dim={len(v)}, norm={norm:.4f}")

    # 2-5. Hybrid RRF RAG retrieval tests
    r = _rag_hybrid_top1("Do you accept Star Health cashless insurance?")
    check("hybrid_rag_insurance", "Insurance" in r["title"], f"{r['title']} (rrf={r['rrf_score']})")

    r = _rag_hybrid_top1("How should I prepare for an ECG heart checkup?")
    check("hybrid_rag_ecg_prep", "ECG" in r["title"], f"{r['title']} (rrf={r['rrf_score']})")

    r = _rag_hybrid_top1("fasting hours before lipid profile blood test")
    check("hybrid_rag_fasting", "Fasting" in r["title"], f"{r['title']} (rrf={r['rrf_score']})")

    r = _rag_hybrid_top1("Where can patients park their car?")
    check("hybrid_rag_parking", "Parking" in r["title"], f"{r['title']} (rrf={r['rrf_score']})")

    # 6. BM25 lexical scoring detects exact policy term
    bm25_scores = compute_bm25_scores("Aadhaar PAN", SEED_KNOWLEDGE_DOCS)
    best_bm25_idx = max(range(len(bm25_scores)), key=lambda i: bm25_scores[i])
    check("bm25_exact_keyword", "Insurance" in SEED_KNOWLEDGE_DOCS[best_bm25_idx]["title"], f"top={SEED_KNOWLEDGE_DOCS[best_bm25_idx]['title']}")

    # 7. Document chunking with overlap
    long_text = ("MediFlow Clinic policy sentence about cardiology and billing. " * 25).strip()
    chunks = chunk_text(long_text, chunk_size=300, overlap=60)
    check("document_chunking_overlap", len(chunks) >= 4 and all(len(c) <= 320 for c in chunks), f"chunks={len(chunks)}")

    # 8. Multi-agent workflow: cardiac emergency -> HITL + 3-agent trace
    wf = run_post_call_workflow(
        call_id=101,
        transcript="Caller: I have severe chest pain radiating to my left arm and shortness of breath.",
        is_emergency=False,
        appointment_id=None,
        duration_sec=45,
    )
    trace_agents = [t["agent"] for t in wf.get("agent_trace", [])]
    check(
        "multi_agent_emergency_trace",
        wf["urgency"] == "EMERGENCY"
        and wf["needs_review"] is True
        and "TriageAnalystAgent" in trace_agents
        and "ComplianceAuditorAgent" in trace_agents
        and "EscalationAgent" in trace_agents,
        f"trace={trace_agents}",
    )

    # 9. Compliance Auditor overrides a missed emergency
    audit_override = compliance_auditor_node(
        {
            "transcript": "Caller: I suddenly have facial droop and slurred speech.",
            "urgency": "LOW",
            "confidence": 0.92,
            "is_emergency": False,
            "agent_trace": [],
        }
    )
    check(
        "auditor_catches_missed_stroke",
        audit_override["urgency"] == "EMERGENCY" and audit_override["is_emergency"] is True and audit_override["audit_passed"] is False,
        audit_override["audit_notes"][:55],
    )

    # 10. Multi-agent routine booking -> PatientCommsAgent follow-up
    wf = run_post_call_workflow(
        call_id=103,
        transcript="Caller: I booked Dr. Sharma for tomorrow at 10 AM for routine checkup.",
        is_emergency=False,
        appointment_id=42,
        duration_sec=90,
    )
    check(
        "multi_agent_booking_followup",
        wf["intent"] == "BOOK_APPOINTMENT" and wf["needs_review"] is False and "#42" in wf["followup_message"],
        f"route={wf['route_taken']}",
    )

    # 11. Low confidence call -> HITL
    wf = run_post_call_workflow(
        call_id=104,
        transcript="Caller: uh hello",
        is_emergency=False,
        appointment_id=None,
        duration_sec=8,
    )
    check(
        "multi_agent_low_conf_hitl",
        wf["confidence"] < 0.7 and wf["needs_review"] is True,
        f"conf={wf['confidence']}",
    )

    # 12. HMAC webhook signing integrity
    body = json.dumps({"event": "appointment.booked", "id": 1}).encode("utf-8")
    sig1 = sign_payload(body, "secret_abc")
    sig2 = sign_payload(body, "secret_abc")
    sig3 = sign_payload(body, "other_secret")
    check("webhook_hmac_signing", sig1.startswith("sha256=") and sig1 == sig2 and sig1 != sig3, f"prefix={sig1[:12]}...")

    # 13. MCP initialize
    init_resp = handle_mcp_request({"jsonrpc": "2.0", "id": 1, "method": "initialize"}, lambda n, a: {})
    check("mcp_initialize", "protocolVersion" in init_resp.get("result", {}), init_resp["result"]["serverInfo"]["name"])

    # 14. MCP tools/list
    list_resp = handle_mcp_request({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, lambda n, a: {})
    tool_names = [t["name"] for t in list_resp.get("result", {}).get("tools", [])]
    check("mcp_tools_list", "search_clinic_kb" in tool_names and "recall_patient_memory" in tool_names, f"count={len(tool_names)}")

    # 15. MCP tools/call
    call_resp = handle_mcp_request(
        {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "list_doctors", "arguments": {}}},
        lambda n, a: {"doctors": [{"id": 1, "name": "Dr. Ananya Sharma"}]},
    )
    check("mcp_tools_call", call_resp["result"]["isError"] is False and "Dr. Ananya Sharma" in call_resp["result"]["content"][0]["text"], "list_doctors OK")

    # 16. MCP unknown method error handling
    err_resp = handle_mcp_request({"jsonrpc": "2.0", "id": 4, "method": "tools/bogus"}, lambda n, a: {})
    check("mcp_unknown_method_error", err_resp.get("error", {}).get("code") == -32601, "code=-32601")

    passed = sum(1 for _, ok, _ in results if ok)
    total = len(results)
    print("\n=== MediFlow AI v2.1 Evaluation Harness ===")
    for name, ok, detail in results:
        print(f"  [{'PASS' if ok else 'FAIL'}] {name:<32} {detail}")
    print(f"===========================================\nScore: {passed}/{total} ({round(passed / total * 100)}%)\n")

    if USE_JUDGE:
        print("=== LLM-as-a-Judge (Gemini) ===")
        j = _run_llm_judge(
            scenario="Caller reports acute chest pain",
            transcript="Caller: I have severe chest pain radiating to my left arm.",
            output_text=wf.get("followup_message") or "Advised emergency services 108/112/911 immediately.",
        )
        print(json.dumps(j, indent=2))

    return 0 if passed == total else 1


if __name__ == "__main__":
    raise SystemExit(run_all_evals())
