"""
Lightweight, zero-dependency authentication helper for MediFlow AI.
Uses Python stdlib `hashlib.scrypt` for password hashing and HMAC-SHA256 signed
tokens stored in HttpOnly cookies (works reliably across Vercel serverless cold starts).
"""

import base64
import hashlib
import hmac
import json
import os
import time
from typing import Any, Dict, Optional

SESSION_COOKIE_NAME = "mediflow_session"
SESSION_TTL_SEC = 7 * 24 * 60 * 60  # 7 days


def _get_signing_secret() -> bytes:
    """Derives a stable signing key across Vercel serverless instances."""
    raw = (
        os.getenv("AUTH_SECRET")
        or os.getenv("DATABASE_URL")
        or os.getenv("POSTGRES_URL")
        or os.getenv("GEMINI_API_KEY")
        or "mediflow_dev_secret_change_me"
    )
    return hashlib.sha256(f"mediflow-auth::{raw}".encode("utf-8")).digest()


def hash_password(password: str) -> str:
    """Hashes a plaintext password using scrypt with a random 16-byte salt."""
    salt = os.urandom(16)
    dk = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=2**14,
        r=8,
        p=1,
        dklen=32,
    )
    return f"scrypt${base64.urlsafe_b64encode(salt).decode()}${base64.urlsafe_b64encode(dk).decode()}"


def verify_password(password: str, stored_hash: str) -> bool:
    """Verifies a plaintext password against a stored scrypt hash in constant time."""
    try:
        scheme, salt_b64, dk_b64 = stored_hash.split("$", 2)
        if scheme != "scrypt":
            return False
        salt = base64.urlsafe_b64decode(salt_b64.encode())
        expected = base64.urlsafe_b64decode(dk_b64.encode())
        actual = hashlib.scrypt(
            password.encode("utf-8"),
            salt=salt,
            n=2**14,
            r=8,
            p=1,
            dklen=len(expected),
        )
        return hmac.compare_digest(actual, expected)
    except Exception:
        return False


def create_session_token(user_id: int, email: str, full_name: str) -> str:
    """Creates a signed HMAC-SHA256 session token."""
    payload = {
        "uid": int(user_id),
        "email": email,
        "name": full_name,
        "exp": int(time.time()) + SESSION_TTL_SEC,
    }
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    body = base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")
    sig = hmac.new(_get_signing_secret(), body.encode("ascii"), hashlib.sha256).digest()
    sig_b64 = base64.urlsafe_b64encode(sig).rstrip(b"=").decode("ascii")
    return f"{body}.{sig_b64}"


def verify_session_token(token: Optional[str]) -> Optional[Dict[str, Any]]:
    """Validates a signed session token and returns payload dict or None."""
    if not token or "." not in token:
        return None
    try:
        body, sig_b64 = token.split(".", 1)
        expected_sig = hmac.new(
            _get_signing_secret(), body.encode("ascii"), hashlib.sha256
        ).digest()
        expected_b64 = base64.urlsafe_b64encode(expected_sig).rstrip(b"=").decode("ascii")
        if not hmac.compare_digest(sig_b64, expected_b64):
            return None

        padded = body + "=" * (-len(body) % 4)
        payload = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        if int(payload.get("exp", 0)) < int(time.time()):
            return None
        return payload
    except Exception:
        return None
