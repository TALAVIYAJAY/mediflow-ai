"""
RAG, Hybrid Search (BM25 + Dense Vector + RRF Reranking), and Document Chunking
for MediFlow Clinic Knowledge Base.
"""

import hashlib
import io
import math
import os
import re
from collections import Counter
from typing import Any, Dict, List

try:
    from google import genai
except Exception:
    genai = None  # type: ignore[assignment]

try:
    from pypdf import PdfReader
except Exception:
    PdfReader = None  # type: ignore[assignment]

EMBEDDING_DIM = 768

SEED_KNOWLEDGE_DOCS = [
    {
        "title": "Clinic Operating Hours & Walk-in Policy",
        "category": "Hours & Location",
        "content": (
            "MediFlow Clinic is open Monday through Saturday. Morning consultations run "
            "from 09:00 to 12:00 and afternoon consultations run from 14:00 to 17:00. "
            "We are closed on Sundays and national holidays. Walk-in patients are accommodated "
            "based on slot availability, though pre-booked appointments receive priority."
        ),
    },
    {
        "title": "Consultation Fees & Payment Methods",
        "category": "Billing & Fees",
        "content": (
            "General Physician consultation fee is INR 600. Specialist consultations "
            "(Cardiology, Orthopedics, Dermatology, Pediatrics) are INR 1,000. Follow-up visits "
            "within 7 days of the initial consultation are INR 300. We accept UPI, debit/credit "
            "cards, net banking, and cash."
        ),
    },
    {
        "title": "Insurance & Cashless Mediclaim Partners",
        "category": "Insurance",
        "content": (
            "MediFlow Clinic supports cashless OPD and diagnostic claims with Star Health, "
            "HDFC ERGO, Care Health, Niva Bupa, ICICI Lombard, and Bajaj Allianz. Please bring "
            "your digital insurance card and a government photo ID (Aadhaar or PAN) at check-in."
        ),
    },
    {
        "title": "Appointment Cancellation & Rescheduling Policy",
        "category": "Policies",
        "content": (
            "Patients may cancel or reschedule appointments free of charge up to 2 hours "
            "before the scheduled time slot by calling Maya or using the clinic portal. "
            "Repeated no-shows without prior notice may require advance booking confirmation."
        ),
    },
    {
        "title": "Parking & Accessibility Information",
        "category": "Hours & Location",
        "content": (
            "Complimentary basement parking is available for patients (enter via Gate 2 on "
            "12th Main Road). Wheelchair ramps, elevators, and priority ground-floor seating "
            "are available for senior citizens and differently-abled visitors."
        ),
    },
    {
        "title": "ECG & Cardiac Checkup Preparation",
        "category": "Lab & Prep",
        "content": (
            "For a resting ECG or Cardiology consult with Dr. Ananya Sharma, avoid applying "
            "heavy lotions or oils on the chest on the morning of your visit. Wear loose, "
            "comfortable two-piece clothing. Bring all previous ECG reports, lipid profiles, "
            "and current blood pressure or heart medications."
        ),
    },
    {
        "title": "Fasting Blood Test & Lipid Profile Preparation",
        "category": "Lab & Prep",
        "content": (
            "Fasting blood sugar and lipid profile tests require 10 to 12 hours of overnight "
            "fasting. Plain drinking water is permitted. Please avoid tea, coffee, milk, alcohol, "
            "and strenuous exercise before your morning blood draw between 07:30 and 10:30."
        ),
    },
    {
        "title": "Orthopedic X-Ray & Joint Consultation Guide",
        "category": "Lab & Prep",
        "content": (
            "Dr. Priya Nair (Orthopedics) sees patients Monday through Friday. If you have "
            "prior X-rays, MRI scans, or discharge summaries from the last 12 months, please "
            "bring the films or digital CD/link. Wear shorts or loose pants for knee exams."
        ),
    },
    {
        "title": "Dermatology Visit & Patch Test Guidelines",
        "category": "Lab & Prep",
        "content": (
            "For dermatology appointments with Dr. Vikram Patel (Tuesday to Saturday), please "
            "arrive with clean skin and avoid makeup or medicated creams over the affected area "
            "on the day of consultation so rashes and lesions can be evaluated accurately."
        ),
    },
    {
        "title": "Pediatrics & Vaccination Schedule",
        "category": "Pediatrics",
        "content": (
            "Dr. Kavita Rao (Pediatrics) conducts routine child checkups and immunizations "
            "Monday through Saturday. Always bring the child's vaccination booklet. Mild fever "
            "after vaccines is common; contact the clinic or ER immediately for high fever "
            "above 103 F, difficulty breathing, or persistent lethargy."
        ),
    },
    {
        "title": "Emergency Symptoms & Urgent Care Protocol",
        "category": "Safety",
        "content": (
            "MediFlow Clinic is an outpatient facility and does NOT have an overnight ICU. "
            "If you experience chest pain, shortness of breath, facial droop, slurred speech, "
            "sudden numbness, severe bleeding, or loss of consciousness, call emergency services "
            "108 / 112 (India) or 911 immediately, or proceed to the nearest Emergency Room."
        ),
    },
    {
        "title": "Teleconsultation & Digital Prescriptions",
        "category": "Policies",
        "content": (
            "Follow-up video consultations are available for existing patients through the "
            "clinic desk. Signed digital PDF prescriptions are sent via email or WhatsApp "
            "within 30 minutes after the consultation concludes."
        ),
    },
    {
        "title": "Lab Report Turnaround Times",
        "category": "Lab & Prep",
        "content": (
            "Routine CBC, blood sugar, and urine test reports are ready within 4 to 6 hours. "
            "Lipid profile, thyroid (TSH), liver/kidney panels, and HbA1c reports are delivered "
            "within 24 hours. Specialized cultures take 48 to 72 hours."
        ),
    },
    {
        "title": "Prescription Refill Policy",
        "category": "Policies",
        "content": (
            "Long-term medication refills (blood pressure, diabetes, thyroid) can be renewed "
            "via a short follow-up consult if your last in-person visit was within 90 days. "
            "Controlled medications always require an in-person physician evaluation."
        ),
    },
    {
        "title": "Pre-Visit Documents Checklist",
        "category": "Policies",
        "content": (
            "First-time visitors should arrive 10 minutes early and carry a valid photo ID, "
            "insurance card (if claiming cashless), list of current medications and allergies, "
            "and recent lab or imaging reports from the past 6 months."
        ),
    },
    {
        "title": "Clinic Address & Contact Details",
        "category": "Hours & Location",
        "content": (
            "MediFlow Clinic is located at 42 Wellness Avenue, 12th Main Road, Indiranagar, "
            "Bengaluru 560038. Reception desk email: care@mediflow.example. "
            "For urgent medical emergencies, always dial 108 / 112 immediately."
        ),
    },
]

_STOPWORDS = {
    "the", "and", "for", "with", "that", "this", "from", "your", "have", "are",
    "was", "were", "will", "can", "you", "our", "not", "but", "all", "any",
    "has", "had", "into", "about", "what", "when", "where", "how", "does", "did",
    "is", "to", "in", "of", "on", "at", "or", "by", "an", "as", "be", "it",
}


def _simple_stem(word: str) -> str:
    """Lightweight suffix stemmer so 'parking'/'park', 'fees'/'fee', 'bookings'/'book' match cleanly."""
    if len(word) <= 3:
        return word
    for suffix in ("ing", "ies", "ied", "tion", "ment", "ers", "ed", "es", "s"):
        if word.endswith(suffix) and len(word) - len(suffix) >= 3:
            if suffix == "ies":
                return word[:-3] + "y"
            return word[: -len(suffix)]
    return word


def tokenize(text: str) -> List[str]:
    return [
        _simple_stem(t)
        for t in re.findall(r"[a-z0-9]+", (text or "").lower())
        if len(t) > 1 and t not in _STOPWORDS
    ]


def deterministic_embed(text: str, dim: int = EMBEDDING_DIM) -> List[float]:
    """Normalized 768-dim deterministic vector from tokens & bigrams."""
    vec = [0.0] * dim
    tokens = tokenize(text)
    if not tokens:
        return vec

    features = list(tokens)
    for i in range(len(tokens) - 1):
        features.append(f"{tokens[i]}_{tokens[i + 1]}")

    for feat in features:
        h = hashlib.sha256(feat.encode("utf-8")).digest()
        idx = int.from_bytes(h[0:4], "big") % dim
        idx2 = int.from_bytes(h[4:8], "big") % dim
        sign = 1.0 if (h[8] & 1) == 0 else -1.0
        sign2 = 1.0 if (h[9] & 1) == 0 else -1.0
        vec[idx] += sign * 1.0
        vec[idx2] += sign2 * 0.5

    norm = math.sqrt(sum(v * v for v in vec)) or 1.0
    return [v / norm for v in vec]


def embed_text(text: str, prefer_api: bool = True) -> List[float]:
    """Generates a 768-dim embedding (Gemini API preferred, deterministic fallback)."""
    api_key = os.getenv("GEMINI_API_KEY")
    if prefer_api and api_key and genai is not None:
        for model_name in ("gemini-embedding-001", "text-embedding-004"):
            try:
                client = genai.Client(api_key=api_key)
                resp = client.models.embed_content(
                    model=model_name,
                    contents=text,
                    config={"output_dimensionality": EMBEDDING_DIM},
                )
                if resp.embeddings and resp.embeddings[0].values:
                    vals = list(resp.embeddings[0].values)
                    if len(vals) == EMBEDDING_DIM:
                        return vals
            except Exception:
                continue

    return deterministic_embed(text, EMBEDDING_DIM)


def vector_to_pg_literal(vec: List[float]) -> str:
    return "[" + ",".join(f"{v:.6f}" for v in vec) + "]"


def cosine_similarity(a: List[float], b: List[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a)) or 1.0
    nb = math.sqrt(sum(y * y for y in b)) or 1.0
    return dot / (na * nb)


# ---------------------------------------------------------------------------
# BM25 Lexical Scoring + Reciprocal Rank Fusion (RRF) Hybrid Reranking
# ---------------------------------------------------------------------------
def compute_bm25_scores(
    query: str, docs: List[Dict[str, Any]], k1: float = 1.5, b: float = 0.75
) -> List[float]:
    """Computes Okapi BM25 scores for each doc against query."""
    q_tokens = tokenize(query)
    if not q_tokens or not docs:
        return [0.0] * len(docs)

    doc_tokens = [
        tokenize(f"{d.get('title', '')} {d.get('category', '')} {d.get('content', '')}")
        for d in docs
    ]
    n_docs = len(docs)
    avgdl = (sum(len(dt) for dt in doc_tokens) / n_docs) or 1.0

    # Document frequency for query terms
    df: Dict[str, int] = {}
    for term in set(q_tokens):
        df[term] = sum(1 for dt in doc_tokens if term in dt)

    scores: List[float] = []
    for dt in doc_tokens:
        dl = len(dt) or 1
        tf_map = Counter(dt)
        score = 0.0
        for term in q_tokens:
            freq = tf_map.get(term, 0)
            if freq == 0:
                continue
            idf = math.log((n_docs - df[term] + 0.5) / (df[term] + 0.5) + 1.0)
            denom = freq + k1 * (1.0 - b + b * (dl / avgdl))
            score += idf * ((freq * (k1 + 1.0)) / denom)
        scores.append(score)
    return scores


def hybrid_rrf_rerank(
    query: str,
    docs: List[Dict[str, Any]],
    vector_scores: List[float],
    top_k: int = 3,
    rrf_k: int = 60,
    mode: str = "hybrid",
) -> List[Dict[str, Any]]:
    """
    Combines dense vector ranking + BM25 lexical ranking via Reciprocal Rank Fusion (RRF).
    Supports mode: 'hybrid' | 'vector' | 'bm25'.
    """
    if not docs:
        return []

    bm25_scores = compute_bm25_scores(query, docs)
    n = len(docs)

    vec_order = sorted(range(n), key=lambda i: vector_scores[i], reverse=True)
    bm25_order = sorted(range(n), key=lambda i: bm25_scores[i], reverse=True)

    vec_rank = {idx: r + 1 for r, idx in enumerate(vec_order)}
    bm25_rank = {idx: r + 1 for r, idx in enumerate(bm25_order)}

    enriched: List[Dict[str, Any]] = []
    for i, d in enumerate(docs):
        v_score = float(vector_scores[i])
        b_score = float(bm25_scores[i])
        if mode == "vector":
            rrf = 1.0 / (rrf_k + vec_rank[i])
            primary = v_score
        elif mode == "bm25":
            rrf = 1.0 / (rrf_k + bm25_rank[i])
            primary = b_score
        else:
            rrf = (1.0 / (rrf_k + vec_rank[i])) + (1.0 / (rrf_k + bm25_rank[i]))
            primary = rrf

        enriched.append(
            {
                "id": d.get("id"),
                "title": d.get("title"),
                "category": d.get("category"),
                "content": d.get("content"),
                "vector_score": round(v_score, 4),
                "bm25_score": round(b_score, 4),
                "rrf_score": round(rrf, 5),
                "similarity_score": round(v_score if mode == "vector" else primary, 4),
            }
        )

    sort_key = "vector_score" if mode == "vector" else ("bm25_score" if mode == "bm25" else "rrf_score")
    enriched.sort(key=lambda x: x[sort_key], reverse=True)
    return enriched[:top_k]


# ---------------------------------------------------------------------------
# Document / PDF Chunking Pipeline
# ---------------------------------------------------------------------------
def chunk_text(text: str, chunk_size: int = 450, overlap: int = 80) -> List[str]:
    """
    Splits long documents into overlapping chunks while respecting paragraph/sentence boundaries.
    """
    cleaned = re.sub(r"\r\n?", "\n", (text or "")).strip()
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned)
    if not cleaned:
        return []
    if len(cleaned) <= chunk_size:
        return [cleaned]

    chunks: List[str] = []
    start = 0
    total = len(cleaned)
    while start < total:
        end = min(start + chunk_size, total)
        if end < total:
            # Prefer snapping back to sentence/newline boundary inside last 35% of chunk
            window_start = start + int(chunk_size * 0.65)
            split_at = -1
            for sep in ("\n\n", ". ", "! ", "? ", "\n", " "):
                pos = cleaned.rfind(sep, window_start, end)
                if pos != -1:
                    split_at = pos + len(sep)
                    break
            if split_at > start:
                end = split_at

        piece = cleaned[start:end].strip()
        if piece:
            chunks.append(piece)

        if end >= total:
            break
        start = max(end - overlap, start + 1)

    return chunks


def extract_text_from_pdf_bytes(pdf_bytes: bytes) -> str:
    """Extracts text from PDF bytes using pypdf."""
    if PdfReader is None:
        raise RuntimeError("pypdf is not installed. Add pypdf to requirements.txt.")
    reader = PdfReader(io.BytesIO(pdf_bytes))
    pages: List[str] = []
    for page in reader.pages:
        txt = page.extract_text() or ""
        if txt.strip():
            pages.append(txt.strip())
    return "\n\n".join(pages)
