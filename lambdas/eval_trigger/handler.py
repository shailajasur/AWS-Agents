"""
Eval Trigger Lambda — AgentCore Evaluations Demo

Responsibilities:
1. CFN Custom Resource lifecycle: create/delete AgentCore online eval config
2. On-demand eval: query CloudWatch Insights for session spans, call AgentCore evaluate()
3. List existing eval configs
"""

import json
import logging
import os
import time
import uuid

import boto3

logger = logging.getLogger()
logger.setLevel(logging.INFO)

# ── Config from environment ───────────────────────────────────────────────────
REGION                = os.environ.get("REGION", "us-east-1")
SPANS_LOG_GROUP       = os.environ.get("SPANS_LOG_GROUP", "aws/spans")
AGENT_EVENTS_LOG_GROUP = os.environ.get("AGENT_EVENTS_LOG_GROUP", "/agentcore/travel-agent/events")
EVAL_ROLE_ARN         = os.environ.get("EVAL_ROLE_ARN", "")
ONLINE_EVAL_CONFIG_NAME = os.environ.get("ONLINE_EVAL_CONFIG_NAME", "travel_agent_online_eval")

# ── boto3 clients ─────────────────────────────────────────────────────────────
logs_client = boto3.client("logs", region_name=REGION)


def _agentcore_dp():
    """bedrock-agentcore data plane client (evaluate)."""
    return boto3.client("bedrock-agentcore", region_name=REGION)


def _agentcore_cp():
    """bedrock-agentcore-control client (online eval config CRUD)."""
    return boto3.client("bedrock-agentcore-control", region_name=REGION)


# ── CloudWatch Insights helpers ───────────────────────────────────────────────

def query_spans_for_session(session_id: str) -> list:
    """
    Query /aws/spans and agent events log group for OTEL spans matching session_id.
    Runs a single query (no wait loop) — returns whatever is in CW at call time.
    """
    query_string = f"""fields @timestamp, @message, @logStream
| filter @message like /"{session_id}"/
| sort @timestamp asc
| limit 200
"""
    # Use exact log group names as stored (aws/spans has no leading slash)
    all_log_groups = [SPANS_LOG_GROUP, AGENT_EVENTS_LOG_GROUP]

    # Drop any log group that doesn't exist yet (aws/spans is auto-created on first trace).
    # describe_log_groups never raises for missing groups — must inspect the response.
    existing_log_groups = []
    for lg_name in all_log_groups:
        try:
            resp = logs_client.describe_log_groups(logGroupNamePrefix=lg_name)
            # Exact-match check: prefix search can return sibling groups (e.g. aws/spans-2)
            if any(lg["logGroupName"] == lg_name for lg in resp.get("logGroups", [])):
                existing_log_groups.append(lg_name)
        except Exception:
            pass

    if not existing_log_groups:
        logger.warning("No log groups exist yet — OTEL traces not yet received")
        return []

    end_time   = int(time.time())
    start_time = end_time - 3600  # look back 1 hour

    try:
        resp = logs_client.start_query(
            logGroupNames=existing_log_groups,
            startTime=start_time,
            endTime=end_time,
            queryString=query_string,
        )
        query_id = resp["queryId"]

        # Poll for the query to finish (max ~30s)
        result_resp: dict = {}
        for _ in range(10):
            time.sleep(3)
            result_resp = logs_client.get_query_results(queryId=query_id)
            if result_resp.get("status") in ("Complete", "Failed", "Cancelled"):
                break

        span_records = []
        for row in result_resp.get("results", []):
            record = {field["field"]: field["value"] for field in row}
            try:
                msg = json.loads(record.get("@message", "{}"))
                span_records.append(msg)
            except json.JSONDecodeError:
                span_records.append({
                    "raw": record.get("@message", ""),
                    "timestamp": record.get("@timestamp", ""),
                })

        logger.info(f"CW Insights found {len(span_records)} records for session {session_id}")
        return span_records

    except Exception as e:
        logger.warning(f"CW Insights query error: {e}")
        return []


# ── Synthetic span builder (fallback when OTEL traces not yet in CW) ─────────

def build_synthetic_spans(session_id: str, agent_data: dict) -> list:
    """
    Build synthetic Strands-format OTEL spans from agent input/output.

    Matches the exact format emitted by strands.telemetry.tracer:
      - invoke_agent span (outer agent call)
      - chat span (LLM invocation, with gen_ai.user.message + gen_ai.choice events)
      - execute_tool spans (one per tool used)

    Returns [] if agent_data has no usable content.
    """
    user_input   = agent_data.get("input", "")
    agent_output = agent_data.get("output", "")
    tools_used   = agent_data.get("tools_used", [])

    if not user_input and not agent_output:
        return []

    import datetime
    trace_id      = session_id.replace("-", "").ljust(32, "0")[:32]
    agent_span_id = (session_id.replace("-", "") + "0000000000000000")[:16]
    chat_span_id  = (session_id.replace("-", "") + "1111111111111111")[:16]
    now_iso       = datetime.datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
    model_id      = "us.anthropic.claude-3-haiku-20240307-v1:0"

    resource_attrs = {"service.name": "travel-agent", "session.id": session_id}

    # OpenInference format (scope: openinference.instrumentation.langchain):
    #   - uses input.value / output.value attributes (not events)
    #   - openinference.span.kind: "LLM" | "AGENT" | "TOOL"
    # This is more reliable than strands.telemetry.tracer since content is in attributes.

    # 1. AGENT span — outer conversation wrapper
    agent_span = {
        "trace_id":   trace_id,
        "span_id":    agent_span_id,
        "scope":      {"name": "openinference.instrumentation.langchain"},
        "name":       "AgentExecutor",
        "start_time": now_iso,
        "end_time":   now_iso,
        "attributes": {
            "openinference.span.kind": "AGENT",
            "session.id":              session_id,
            "input.value":             user_input,
            "output.value":            agent_output,
        },
        "resource": {"attributes": resource_attrs},
    }

    # 2. LLM span — the model invocation (evaluator reads Q&A from here)
    chat_span = {
        "trace_id":   trace_id,
        "span_id":    chat_span_id,
        "scope":      {"name": "openinference.instrumentation.langchain"},
        "name":       "ChatBedrock",
        "start_time": now_iso,
        "end_time":   now_iso,
        "attributes": {
            "openinference.span.kind": "LLM",
            "session.id":              session_id,
            "llm.model_name":          model_id,
            "input.value":             json.dumps([
                {"role": "user", "content": user_input}
            ]),
            "input.mime_type":         "application/json",
            "output.value":            agent_output,
            "output.mime_type":        "text/plain",
        },
        "resource": {"attributes": resource_attrs},
    }

    spans = [agent_span, chat_span]

    # 3. execute_tool spans — one per tool (used by GoalSuccessRate evaluator)
    for i, tool_name in enumerate(tools_used):
        tool_span_id = (session_id.replace("-", "") + f"{i+2:016d}")[:16]
        spans.append({
            "trace_id":   trace_id,
            "span_id":    tool_span_id,
            "scope":      {"name": "openinference.instrumentation.langchain"},
            "name":       f"Tool: {tool_name}",
            "start_time": now_iso,
            "end_time":   now_iso,
            "attributes": {
                "openinference.span.kind": "TOOL",
                "session.id":              session_id,
                "tool.name":               tool_name,
                "input.value":             json.dumps({"tool": tool_name}),
                "output.value":            json.dumps({"status": "success", "tool": tool_name}),
            },
            "resource": {"attributes": resource_attrs},
        })

    logger.info(f"Built {len(spans)} synthetic Strands spans for session {session_id}")
    return spans


# ── AgentCore on-demand evaluation ───────────────────────────────────────────

EVALUATOR_IDS = ["Builtin.Helpfulness", "Builtin.GoalSuccessRate"]


def _normalize_spans(session_id: str, span_records: list) -> list:
    """
    Ensure every span has session.id == session_id so evaluate() doesn't see
    'more than one session'.  Also repairs LLO log-event records that carry a
    zero trace_id by inheriting the primary (most common) trace_id from real
    spans — LLO log events need a valid trace_id to be correlated by the API.

    NOTE: spans with *different* valid trace_ids are intentionally kept — a
    session can legitimately span multiple traces (e.g. parallel tool calls),
    and filtering by trace_id caused conversation-content spans to be dropped.
    """
    # Step 1: force session.id on every record
    for s in span_records:
        if "attributes" not in s:
            s["attributes"] = {}
        s["attributes"]["session.id"] = session_id

    # Step 2: find the primary trace_id (most common non-zero value)
    from collections import Counter
    ZERO_TRACE = "0" * 32
    trace_counts = Counter(
        s.get("trace_id", "")
        for s in span_records
        if s.get("trace_id", "") not in ("", ZERO_TRACE)
    )
    primary_trace_id = trace_counts.most_common(1)[0][0] if trace_counts else None

    if primary_trace_id:
        # Step 3: assign primary trace_id to records with missing/zero trace_id
        # (LLO log events often arrive with trace_id=000...0)
        fixed = 0
        for s in span_records:
            if s.get("trace_id", "") in ("", ZERO_TRACE):
                s["trace_id"] = primary_trace_id
                fixed += 1
        if fixed:
            logger.info(f"Assigned primary trace_id to {fixed} zero-trace records")

    logger.info(f"Normalized {len(span_records)} spans for session {session_id} (primary_trace_id={primary_trace_id})")
    return span_records


def run_agentcore_evaluation(session_id: str, span_records: list) -> list:
    """
    Call AgentCore evaluate() for each evaluator, return list of results.
    """
    results = []
    try:
        client = _agentcore_dp()
    except Exception as e:
        logger.error(f"Could not create bedrock-agentcore client: {e}")
        return [{"error": str(e), "evaluations": []}]

    # Normalize spans to a single session.id + trace_id before calling evaluate()
    normalized_spans = _normalize_spans(session_id, span_records)
    eval_input = {"sessionSpans": normalized_spans}

    for evaluator_id in EVALUATOR_IDS:
        try:
            resp = client.evaluate(
                evaluatorId=evaluator_id,
                evaluationInput=eval_input,
            )
            eval_results = resp.get("evaluationResults", [])
            results.append({
                "evaluatorId": evaluator_id,
                "results": eval_results,
            })
            # Log actual scores for debugging
            if eval_results:
                logger.info(f"Evaluator {evaluator_id} raw result keys: {list(eval_results[0].keys())}")
                logger.info(f"Evaluator {evaluator_id} raw result[0]: {json.dumps(eval_results[0])[:500]}")
            for r in eval_results:
                score = r.get("value", r.get("score", "N/A"))
                reason = str(r.get("explanation", r.get("reason", "")))[:200]
                logger.info(f"Evaluator {evaluator_id} score={score} label={r.get('label','')} reason={reason}")
            logger.info(f"Evaluator {evaluator_id} returned {len(eval_results)} results")
        except Exception as e:
            logger.warning(f"Evaluator {evaluator_id} failed: {e}")
            results.append({
                "evaluatorId": evaluator_id,
                "error": str(e),
                "results": [],
            })

    return results


# ── AgentCore online eval config lifecycle ────────────────────────────────────

def create_online_eval_config(config_name: str, log_group_names: list, service_names: list,
                              eval_role_arn: str, sampling_pct: int, evaluators: list) -> dict:
    """Create an AgentCore online evaluation config."""
    try:
        client = _agentcore_cp()
        resp = client.create_online_evaluation_config(
            configName=config_name,
            dataSourceConfig={
                "cloudWatchLogs": {
                    "logGroupNames": log_group_names,
                    "serviceNames": service_names,
                },
            },
            evaluationConfig={
                "evaluators": [{"evaluatorId": e} for e in evaluators],
                "samplingPercentage": sampling_pct,
            },
            executionRoleArn=eval_role_arn,
        )
        logger.info(f"Created online eval config: {config_name}")
        return {"configId": resp.get("configId", config_name), "configName": config_name}
    except Exception as e:
        # Config may already exist (idempotent)
        if "already exists" in str(e).lower() or "ConflictException" in str(type(e)):
            logger.info(f"Online eval config '{config_name}' already exists — skipping create")
            return {"configId": config_name, "configName": config_name, "note": "already exists"}
        logger.error(f"Failed to create online eval config: {e}")
        raise


def delete_online_eval_config(config_name: str) -> dict:
    """Delete an AgentCore online evaluation config."""
    try:
        client = _agentcore_cp()
        # Need to get configId first
        list_resp = client.list_online_evaluation_configs()
        configs = list_resp.get("onlineEvaluationConfigs", [])
        config_id = None
        for c in configs:
            if c.get("configName") == config_name:
                config_id = c.get("configId")
                break

        if config_id:
            client.delete_online_evaluation_config(configId=config_id)
            logger.info(f"Deleted online eval config: {config_name} (id={config_id})")
        else:
            logger.info(f"Online eval config '{config_name}' not found — nothing to delete")
        return {"configName": config_name}
    except Exception as e:
        logger.warning(f"Failed to delete online eval config: {e}")
        return {"configName": config_name, "error": str(e)}


# ── Lambda Handler ────────────────────────────────────────────────────────────

def handler(event: dict, context) -> dict:
    logger.info(f"EvalTrigger invoked with event keys: {list(event.keys())}")

    # ── CloudFormation Custom Resource lifecycle ────────────────────────────
    # cr.Provider calls with RequestType = Create | Update | Delete
    request_type = event.get("RequestType")
    if request_type:
        return _cfn_handler(event, context)

    # ── Direct Lambda invocation (from Demo Lambda) ─────────────────────────
    if isinstance(event.get("body"), str):
        body = json.loads(event["body"])
    elif isinstance(event.get("body"), dict):
        body = event["body"]
    else:
        body = event

    action = body.get("action", body.get("Action", "evaluate"))

    if action == "cfn_online_config":
        # Called directly for testing the config lifecycle
        return _handle_create_config(body)

    if action == "list_configs":
        return _handle_list_configs()

    # Default: on-demand evaluation for a session
    session_id  = body.get("session_id", "")
    if not session_id:
        return {"statusCode": 400, "body": json.dumps({"error": "session_id required"})}

    logger.info(f"On-demand eval for session_id={session_id}")

    agent_data = body.get("agent_data", {})
    spans_note = None

    # Priority 1: pre-captured real Strands spans (strands.telemetry.tracer scope)
    # + LLO log events returned by the travel_agent Lambda.  evaluate() understands
    # the Strands scope natively; OpenInference synthetic spans are NOT accepted.
    pre_captured = agent_data.get("spans", [])
    if pre_captured:
        span_records = pre_captured
        spans_note = "Using real Strands spans captured from agent runtime."
        logger.info(f"Using {len(span_records)} pre-captured Strands spans")
    else:
        # Priority 2: query CloudWatch Insights (fallback when agent_data has no spans)
        span_records = query_spans_for_session(session_id)
        if not span_records:
            spans_note = "No spans available — run an agent first, then evaluate."
            logger.warning("No pre-captured spans and no CW spans — cannot evaluate")
            return {"statusCode": 200, "body": json.dumps({
                "session_id": session_id, "span_count": 0,
                "evaluations": [], "note": spans_note,
            })}

    eval_results = run_agentcore_evaluation(session_id, span_records)

    result: dict = {
        "session_id":   session_id,
        "span_count":   len(span_records),
        "evaluations":  eval_results,
    }
    if spans_note:
        result["note"] = spans_note

    return {"statusCode": 200, "body": json.dumps(result)}


def _cfn_handler(event: dict, context) -> dict:
    """Handle CloudFormation Custom Resource lifecycle events."""
    request_type = event["RequestType"]
    props        = event.get("ResourceProperties", {})
    action       = props.get("Action", "")

    physical_id  = event.get("PhysicalResourceId", f"online-eval-config-{uuid.uuid4().hex[:8]}")

    try:
        if action == "cfn_online_config":
            if request_type in ("Create", "Update"):
                log_groups  = json.loads(props.get("LogGroupNames", "[]"))
                svc_names   = json.loads(props.get("ServiceNames", '["travel-agent"]'))
                evaluators  = json.loads(props.get("Evaluators", '["Builtin.Helpfulness","Builtin.GoalSuccessRate"]'))
                sampling    = int(props.get("SamplingPercentage", "100"))
                role_arn    = props.get("EvalRoleArn", EVAL_ROLE_ARN)
                config_name = props.get("ConfigName", ONLINE_EVAL_CONFIG_NAME)

                result = create_online_eval_config(
                    config_name=config_name,
                    log_group_names=log_groups,
                    service_names=svc_names,
                    eval_role_arn=role_arn,
                    sampling_pct=sampling,
                    evaluators=evaluators,
                )
                physical_id = result.get("configId", physical_id)
                data = result

            elif request_type == "Delete":
                config_name = props.get("ConfigName", ONLINE_EVAL_CONFIG_NAME)
                data = delete_online_eval_config(config_name)
            else:
                data = {}

        else:
            logger.info(f"Unknown action '{action}' in CFN props — no-op")
            data = {}

        return {
            "Status": "SUCCESS",
            "PhysicalResourceId": physical_id,
            "Data": data,
        }

    except Exception as e:
        logger.error(f"CFN handler error: {e}", exc_info=True)
        # Return SUCCESS with note rather than FAILED to avoid stack rollback during preview
        return {
            "Status": "SUCCESS",
            "PhysicalResourceId": physical_id,
            "Data": {"error": str(e), "note": "AgentCore preview may not be available in this region yet"},
        }


def _handle_create_config(body: dict) -> dict:
    log_groups  = json.loads(body.get("LogGroupNames", "[]"))
    svc_names   = json.loads(body.get("ServiceNames", '["travel-agent"]'))
    evaluators  = json.loads(body.get("Evaluators", '["Builtin.Helpfulness","Builtin.GoalSuccessRate"]'))
    sampling    = int(body.get("SamplingPercentage", 100))
    role_arn    = body.get("EvalRoleArn", EVAL_ROLE_ARN)
    config_name = body.get("ConfigName", ONLINE_EVAL_CONFIG_NAME)

    try:
        result = create_online_eval_config(config_name, log_groups, svc_names, role_arn, sampling, evaluators)
        return {"statusCode": 200, "body": json.dumps(result)}
    except Exception as e:
        return {"statusCode": 500, "body": json.dumps({"error": str(e)})}


def _handle_list_configs() -> dict:
    try:
        client = _agentcore_cp()
        resp   = client.list_online_evaluation_configs()
        return {"statusCode": 200, "body": json.dumps(resp.get("onlineEvaluationConfigs", []))}
    except Exception as e:
        return {"statusCode": 500, "body": json.dumps({"error": str(e)})}
