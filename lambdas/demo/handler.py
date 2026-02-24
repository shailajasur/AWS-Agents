"""
Demo Lambda — AgentCore Evaluations Demo

Routes:
  GET  /           → serve page.html
  POST /invoke     → invoke one agent version, return response + tool trace
  POST /compare    → invoke both v1 and v2 in parallel, return both responses
  POST /eval       → trigger AgentCore on-demand evaluation for a session
  GET  /status     → health check
"""

import base64
import json
import logging
import os
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import boto3

logger = logging.getLogger()
logger.setLevel(logging.INFO)

# ── Config ────────────────────────────────────────────────────────────────────
V1_FN_NAME           = os.environ.get("V1_FN_NAME", "AgentCoreEvals-TravelAgent-v1")
V2_FN_NAME           = os.environ.get("V2_FN_NAME", "AgentCoreEvals-TravelAgent-v2")
EVAL_TRIGGER_FN_NAME = os.environ.get("EVAL_TRIGGER_FN_NAME", "AgentCoreEvals-EvalTrigger")
AWS_REGION           = os.environ.get("AWS_REGION", "us-east-1")

lambda_client = boto3.client("lambda", region_name=AWS_REGION)

# ── Static page ────────────────────────────────────────────────────────────────
_PAGE_HTML: str | None = None

def _load_page() -> str:
    global _PAGE_HTML
    if _PAGE_HTML is None:
        page_path = Path(__file__).parent / "page.html"
        _PAGE_HTML = page_path.read_text(encoding="utf-8")
    return _PAGE_HTML


def _html_response(html: str, status: int = 200) -> dict:
    return {
        "statusCode": status,
        "headers": {"Content-Type": "text/html; charset=utf-8"},
        "body": html,
    }


def _json_response(data, status: int = 200) -> dict:
    return {
        "statusCode": status,
        "headers": {"Content-Type": "application/json"},
        "body": json.dumps(data),
    }


# ── Agent invocation ──────────────────────────────────────────────────────────

def _invoke_agent(fn_name: str, user_input: str, session_id: str) -> dict:
    """Invoke a travel agent Lambda, return parsed result or error."""
    payload = json.dumps({"input": user_input, "session_id": session_id})
    try:
        resp = lambda_client.invoke(
            FunctionName=fn_name,
            InvocationType="RequestResponse",
            Payload=payload.encode(),
        )
        raw = json.loads(resp["Payload"].read())
        if isinstance(raw.get("body"), str):
            return json.loads(raw["body"])
        return raw
    except Exception as e:
        logger.error(f"Error invoking {fn_name}: {e}")
        return {"error": str(e), "response": f"[Agent invocation failed: {e}]", "tools_used": []}


def _invoke_eval(session_id: str, agent_info: dict | None = None) -> dict:
    """Invoke eval trigger Lambda for a session."""
    payload = json.dumps({"action": "evaluate", "session_id": session_id, "agent_data": agent_info or {}})
    try:
        resp = lambda_client.invoke(
            FunctionName=EVAL_TRIGGER_FN_NAME,
            InvocationType="RequestResponse",
            Payload=payload.encode(),
        )
        raw = json.loads(resp["Payload"].read())
        if isinstance(raw.get("body"), str):
            return json.loads(raw["body"])
        return raw
    except Exception as e:
        logger.error(f"Error invoking eval trigger: {e}")
        return {"error": str(e), "evaluations": []}


# ── Route handlers ────────────────────────────────────────────────────────────

def _handle_invoke(body: dict) -> dict:
    """Invoke a single agent version."""
    user_input  = body.get("input", "Plan a 7-day beach vacation for 2 people on a mid-range budget")
    version     = body.get("version", "v2")
    session_id  = body.get("session_id", str(uuid.uuid4()))
    fn_name     = V1_FN_NAME if version == "v1" else V2_FN_NAME

    result = _invoke_agent(fn_name, user_input, session_id)
    result["session_id"] = result.get("session_id", session_id)
    result["version"]    = version
    return _json_response(result)


def _handle_compare(body: dict) -> dict:
    """Invoke both agent versions in parallel."""
    user_input = body.get("input", "Plan a 7-day beach vacation for 2 people on a mid-range budget")
    # Each version gets its own session_id so they can be evaluated independently
    session_v1 = str(uuid.uuid4())
    session_v2 = str(uuid.uuid4())

    with ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(_invoke_agent, V1_FN_NAME, user_input, session_v1)
        f2 = pool.submit(_invoke_agent, V2_FN_NAME, user_input, session_v2)
        r1 = f1.result()
        r2 = f2.result()

    r1["version"]    = "v1"
    r1["session_id"] = r1.get("session_id", session_v1)
    r2["version"]    = "v2"
    r2["session_id"] = r2.get("session_id", session_v2)

    return _json_response({
        "input":      user_input,
        "v1":         r1,
        "v2":         r2,
        "session_ids": {"v1": r1["session_id"], "v2": r2["session_id"]},
    })


def _handle_eval(body: dict) -> dict:
    """Run AgentCore on-demand evaluation for one or two sessions."""
    session_ids = body.get("session_ids", {})
    results = {}

    sessions_to_eval = {}
    if isinstance(session_ids, dict):
        sessions_to_eval = session_ids
    elif isinstance(session_ids, list):
        sessions_to_eval = {f"session_{i}": s for i, s in enumerate(session_ids)}
    elif body.get("session_id"):
        sessions_to_eval = {"session": body["session_id"]}

    if not sessions_to_eval:
        return _json_response({"error": "Provide session_ids (object or list) or session_id"}, 400)

    agent_data = body.get("agent_data", {})

    with ThreadPoolExecutor(max_workers=len(sessions_to_eval)) as pool:
        futures = {pool.submit(_invoke_eval, sid, agent_data.get(label)): label
                   for label, sid in sessions_to_eval.items()}
        for future in as_completed(futures):
            label = futures[future]
            results[label] = future.result()

    return _json_response({"evaluations": results, "session_ids": sessions_to_eval})


# ── Main Lambda handler ───────────────────────────────────────────────────────

def handler(event: dict, context) -> dict:
    method  = event.get("requestContext", {}).get("http", {}).get("method", "GET").upper()
    path    = event.get("rawPath", "/")

    # Also handle direct invocations (no requestContext)
    if "requestContext" not in event:
        method = event.get("httpMethod", "POST")
        path   = event.get("path", "/")

    logger.info(f"{method} {path}")

    # GET / → serve HTML page
    if method == "GET":
        return _html_response(_load_page())

    # POST routes
    raw_body = event.get("body", "{}")
    if event.get("isBase64Encoded"):
        raw_body = base64.b64decode(raw_body).decode("utf-8")

    try:
        body = json.loads(raw_body) if isinstance(raw_body, str) else raw_body
    except json.JSONDecodeError:
        body = {}

    if path.endswith("/compare"):
        return _handle_compare(body)
    if path.endswith("/eval"):
        return _handle_eval(body)
    if path.endswith("/invoke"):
        return _handle_invoke(body)
    if path.endswith("/status"):
        return _json_response({"status": "ok", "v1_fn": V1_FN_NAME, "v2_fn": V2_FN_NAME})

    # Default POST → compare (root endpoint)
    action = body.get("action", "compare")
    if action == "compare":
        return _handle_compare(body)
    if action == "invoke":
        return _handle_invoke(body)
    if action == "eval":
        return _handle_eval(body)

    return _json_response({"error": f"Unknown action: {action}"}, 400)
