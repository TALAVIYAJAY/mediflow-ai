"""
Model Context Protocol (MCP) JSON-RPC 2.0 server handler for MediFlow AI.
Allows any MCP-compatible client (Claude Desktop, Cursor, custom agents) to discover
and invoke MediFlow's clinic tools via POST /api/py/mcp.
"""

import json
from typing import Any, Callable, Dict, List

MCP_PROTOCOL_VERSION = "2024-11-05"

MCP_TOOLS: List[Dict[str, Any]] = [
    {
        "name": "search_clinic_kb",
        "description": "Hybrid BM25 + pgvector semantic search across MediFlow Clinic policies, fees, insurance, and lab prep.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Question or search keywords."},
                "top_k": {"type": "integer", "description": "Number of results (1-10).", "default": 3},
            },
            "required": ["query"],
        },
    },
    {
        "name": "list_doctors",
        "description": "List all MediFlow Clinic doctors with specialties and working days.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "check_available_slots",
        "description": "Check open appointment slots for a doctor on a given date (YYYY-MM-DD).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "doctor_id": {"type": "integer"},
                "date": {"type": "string", "description": "YYYY-MM-DD"},
            },
            "required": ["doctor_id", "date"],
        },
    },
    {
        "name": "get_appointments",
        "description": "Search clinic appointments by patient name or phone.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string"},
            },
        },
    },
    {
        "name": "recall_patient_memory",
        "description": "Recall long-term patient preferences, preferred doctor, and last call summary by phone number.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "patient_phone": {"type": "string"},
            },
            "required": ["patient_phone"],
        },
    },
]


def handle_mcp_request(
    payload: Dict[str, Any],
    tool_executor: Callable[[str, Dict[str, Any]], Dict[str, Any]],
) -> Dict[str, Any]:
    """Processes a single JSON-RPC 2.0 MCP request."""
    req_id = payload.get("id")
    method = payload.get("method", "")
    params = payload.get("params") or {}

    def ok(result: Dict[str, Any]) -> Dict[str, Any]:
        return {"jsonrpc": "2.0", "id": req_id, "result": result}

    def err(code: int, message: str) -> Dict[str, Any]:
        return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}

    if method == "initialize":
        return ok(
            {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {
                    "name": "mediflow-ai-mcp",
                    "version": "2.1.0",
                },
            }
        )

    if method == "notifications/initialized":
        return ok({"acknowledged": True})

    if method == "tools/list":
        return ok({"tools": MCP_TOOLS})

    if method == "tools/call":
        name = params.get("name", "")
        args = params.get("arguments") or {}
        if not name:
            return err(-32602, "Missing required param: name")
        known_names = {t["name"] for t in MCP_TOOLS}
        if name not in known_names:
            return err(-32601, f"Unknown MCP tool: {name}")
        try:
            result_data = tool_executor(name, args)
            return ok(
                {
                    "content": [
                        {
                            "type": "text",
                            "text": json.dumps(result_data, default=str),
                        }
                    ],
                    "isError": False,
                }
            )
        except Exception as exc:
            return ok(
                {
                    "content": [{"type": "text", "text": str(exc)}],
                    "isError": True,
                }
            )

    return err(-32601, f"Unsupported MCP method: {method}")
