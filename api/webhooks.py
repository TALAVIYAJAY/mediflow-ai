"""
Outbound signed webhook dispatcher for MediFlow AI (n8n, Slack, CRM, webhook.site).
Every request is signed with HMAC-SHA256 in the `X-MediFlow-Signature` header.
"""

import hashlib
import hmac
import json
import time
from datetime import datetime, timezone
from typing import Any, Dict

try:
    import httpx
except Exception:
    httpx = None  # type: ignore[assignment]


def sign_payload(raw_body: bytes, secret: str) -> str:
    """Returns `sha256=<hex>` HMAC-SHA256 signature for webhook payload verification."""
    digest = hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return f"sha256={digest}"


def dispatch_webhook_sync(
    target_url: str,
    event_type: str,
    data: Dict[str, Any],
    signing_secret: str = "mediflow_webhook_secret",
    timeout_sec: float = 5.0,
) -> Dict[str, Any]:
    """
    Sends an HMAC-signed JSON webhook POST synchronously and returns delivery telemetry.
    Never raises — always returns a structured audit record.
    """
    envelope = {
        "event": event_type,
        "source": "mediflow-ai",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "data": data,
    }
    raw_body = json.dumps(envelope, default=str).encode("utf-8")
    signature = sign_payload(raw_body, signing_secret or "mediflow_webhook_secret")

    headers = {
        "Content-Type": "application/json",
        "User-Agent": "MediFlow-AI-Webhook/1.0",
        "X-MediFlow-Event": event_type,
        "X-MediFlow-Signature": signature,
    }

    start = time.perf_counter()
    http_status = 0
    success = False
    error_message = ""

    try:
        if httpx is not None:
            with httpx.Client(timeout=timeout_sec) as client:
                resp = client.post(target_url, content=raw_body, headers=headers)
                http_status = resp.status_code
                success = 200 <= resp.status_code < 300
                if not success:
                    error_message = f"HTTP {resp.status_code}: {resp.text[:200]}"
        else:
            import urllib.request
            req = urllib.request.Request(target_url, data=raw_body, headers=headers, method="POST")
            with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
                http_status = resp.getcode()
                success = 200 <= http_status < 300
    except Exception as exc:
        error_message = str(exc)[:300]

    latency_ms = int((time.perf_counter() - start) * 1000)

    return {
        "event_type": event_type,
        "target_url": target_url,
        "payload": envelope,
        "signature": signature,
        "http_status": http_status,
        "latency_ms": latency_ms,
        "success": success,
        "error_message": error_message,
    }
