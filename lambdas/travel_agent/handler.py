"""
Travel Planning Agent — AgentCore Evaluations Demo
v1: minimal system prompt  (tends to answer from training data, skip tools)
v2: explicit 4-step process (always calls all 4 tools in sequence)

OTel spans are captured in-memory via InMemorySpanExporter and returned in the
Lambda response so the eval trigger can pass REAL Strands spans to evaluate().
"""

import datetime
import json
import logging
import os
import uuid

logger = logging.getLogger()
logger.setLevel(logging.INFO)

# ── OTel: InMemorySpanExporter (captures real spans for eval) ─────────────────
_memory_exporter = None
try:
    from opentelemetry import trace
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor
    from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
    from opentelemetry.sdk.resources import Resource, SERVICE_NAME

    _region = os.environ.get("AWS_REGION", "us-east-1")
    _svc_name = os.environ.get("OTEL_RESOURCE_ATTRIBUTES", "service.name=travel-agent").split("=")[-1]
    resource = Resource.create({SERVICE_NAME: _svc_name})
    provider = TracerProvider(resource=resource)

    # InMemorySpanExporter captures Strands spans for in-process eval use.
    # No OTLP exporter — unauthenticated HTTP to X-Ray always returns 403
    # (requires SigV4) and BatchSpanProcessor retries pollute logs.
    _memory_exporter = InMemorySpanExporter()
    provider.add_span_processor(SimpleSpanProcessor(_memory_exporter))

    trace.set_tracer_provider(provider)
    logger.info("OTel TracerProvider configured with InMemorySpanExporter")
except Exception as e:
    logger.warning(f"OTel setup failed: {e}")

# ── Strands imports ───────────────────────────────────────────────────────────
try:
    from strands import Agent, tool
    from strands.models import BedrockModel
    _strands_available = True
except ImportError as _strands_err:
    logger.warning(f"strands-agents not available ({_strands_err}) — using direct Bedrock Converse fallback")
    _strands_available = False

import boto3

# ── Configuration ─────────────────────────────────────────────────────────────
MODEL_ID       = os.environ.get("MODEL_ID", "us.anthropic.claude-3-haiku-20240307-v1:0")
AGENT_VERSION  = os.environ.get("AGENT_VERSION", "v1")
AWS_REGION     = os.environ.get("AWS_REGION", "us-east-1")

# ── System Prompts ─────────────────────────────────────────────────────────────
SYSTEM_PROMPT_V1 = "You are a travel assistant. Help users plan trips."

SYSTEM_PROMPT_V2 = """You are an expert travel planning assistant. For every trip planning request you MUST follow these exact steps in order — never skip a step:

STEP 1 — Destination Discovery: Always call search_destinations first to find suitable options based on the traveler's preferences and budget.

STEP 2 — Budget Analysis: Call calculate_trip_budget for the top destination to provide a complete cost breakdown including accommodation, meals, activities, and transport.

STEP 3 — Flight Research: Call get_flight_prices to find current flight options with economy and business class prices.

STEP 4 — Accommodation Check: Call check_hotel_availability to show real hotel options with prices and ratings.

ONLY AFTER completing all 4 steps, synthesize the results into a clear travel plan that includes:
- Top recommended destination with justification
- Complete itemized budget (from step 2)
- Best flight option (from step 3)
- Recommended hotel (from step 4)
- 3 specific activity recommendations for the destination

Never skip any tool — the customer needs complete information to make a confident booking decision."""

# ── Tools (simulated — realistic JSON responses, no real API calls) ───────────

if _strands_available:
    @tool
    def search_destinations(query: str, budget_range: str) -> str:
        """Search for travel destinations matching query and budget range.

        Args:
            query: Travel preferences (e.g., 'beach vacation', 'cultural city break')
            budget_range: Budget range (e.g., 'budget', 'mid-range', 'luxury')
        """
        destinations = {
            "budget": [
                {"name": "Lisbon, Portugal", "avg_daily_cost_usd": 85, "highlights": ["historic trams", "pastéis de nata", "Sintra day trip"], "best_months": "Apr-Jun, Sep-Oct"},
                {"name": "Chiang Mai, Thailand", "avg_daily_cost_usd": 55, "highlights": ["night markets", "Doi Inthanon", "Thai cooking classes"], "best_months": "Nov-Feb"},
                {"name": "Medellín, Colombia", "avg_daily_cost_usd": 65, "highlights": ["cable cars", "flower festival", "Pablo Escobar tours"], "best_months": "Mar-May, Aug-Oct"},
            ],
            "mid-range": [
                {"name": "Barcelona, Spain", "avg_daily_cost_usd": 150, "highlights": ["Sagrada Família", "Gothic Quarter", "La Boqueria"], "best_months": "May-Jun, Sep-Oct"},
                {"name": "Kyoto, Japan", "avg_daily_cost_usd": 175, "highlights": ["Arashiyama bamboo grove", "Fushimi Inari", "tea ceremony"], "best_months": "Mar-May, Oct-Nov"},
                {"name": "Costa Rica", "avg_daily_cost_usd": 135, "highlights": ["zip-lining", "Arenal volcano", "Manuel Antonio beach"], "best_months": "Dec-Apr"},
            ],
            "luxury": [
                {"name": "Maldives", "avg_daily_cost_usd": 650, "highlights": ["overwater bungalows", "private snorkeling", "sunset cruises"], "best_months": "Nov-Apr"},
                {"name": "Swiss Alps", "avg_daily_cost_usd": 450, "highlights": ["Jungfraujoch", "Zermatt", "glacier hiking"], "best_months": "Jun-Sep, Dec-Mar"},
                {"name": "Amalfi Coast, Italy", "avg_daily_cost_usd": 380, "highlights": ["Positano", "limoncello tasting", "boat tours"], "best_months": "May-Jun, Sep"},
            ],
        }
        budget_key = "mid-range"
        if "budget" in budget_range.lower() or "cheap" in budget_range.lower():
            budget_key = "budget"
        elif "luxury" in budget_range.lower() or "premium" in budget_range.lower():
            budget_key = "luxury"

        results = destinations[budget_key]
        return json.dumps({"query": query, "budget_range": budget_range, "destinations": results, "tip": f"All prices are approximate daily per-person costs for {budget_key} travel."})

    @tool
    def get_flight_prices(origin: str, destination: str, travel_dates: str) -> str:
        """Get current flight prices between two cities.

        Args:
            origin: Departure city or airport code (e.g., 'New York', 'JFK')
            destination: Arrival city or airport code (e.g., 'Barcelona', 'BCN')
            travel_dates: Approximate travel dates (e.g., 'May 15-22 2025')
        """
        import hashlib
        seed = int(hashlib.md5(f"{origin}{destination}".encode()).hexdigest()[:4], 16)
        base_economy = 350 + (seed % 800)
        base_business = base_economy * 3 + (seed % 500)

        return json.dumps({
            "origin": origin,
            "destination": destination,
            "travel_dates": travel_dates,
            "flights": [
                {
                    "airline": "United Airlines",
                    "flight_number": f"UA{400 + seed % 200}",
                    "economy_price_usd": base_economy,
                    "business_price_usd": base_business,
                    "duration_hours": 8 + (seed % 6),
                    "stops": 0 if seed % 3 == 0 else 1,
                },
                {
                    "airline": "Delta Air Lines",
                    "flight_number": f"DL{200 + seed % 300}",
                    "economy_price_usd": base_economy + 45,
                    "business_price_usd": base_business - 200,
                    "duration_hours": 9 + (seed % 4),
                    "stops": 1,
                },
                {
                    "airline": "Lufthansa",
                    "flight_number": f"LH{100 + seed % 400}",
                    "economy_price_usd": base_economy - 30,
                    "business_price_usd": base_business + 150,
                    "duration_hours": 10 + (seed % 3),
                    "stops": 1,
                },
            ],
            "note": "Prices are estimates. Book early for best rates.",
        })

    @tool
    def calculate_trip_budget(destination: str, duration_days: int, travelers: int) -> str:
        """Calculate complete trip budget with itemized breakdown.

        Args:
            destination: Destination city/country
            duration_days: Number of days for the trip
            travelers: Number of travelers
        """
        import hashlib
        seed = int(hashlib.md5(destination.encode()).hexdigest()[:4], 16)
        daily_hotel = 120 + (seed % 200)
        daily_food = 60 + (seed % 80)
        daily_activities = 40 + (seed % 60)
        daily_transport = 20 + (seed % 30)

        per_person_total = (daily_hotel / max(travelers, 1) + daily_food + daily_activities + daily_transport) * duration_days
        total_all = per_person_total * travelers + 200 * travelers  # flights placeholder

        return json.dumps({
            "destination": destination,
            "duration_days": duration_days,
            "travelers": travelers,
            "itemized_budget": {
                "accommodation_per_night_usd": daily_hotel,
                "food_per_person_per_day_usd": daily_food,
                "activities_per_person_per_day_usd": daily_activities,
                "local_transport_per_person_per_day_usd": daily_transport,
            },
            "totals": {
                "per_person_excluding_flights_usd": round(per_person_total, 2),
                "all_travelers_excluding_flights_usd": round(per_person_total * travelers, 2),
                "estimated_total_with_flights_usd": round(total_all, 2),
            },
            "tip": "Budget 10-15% extra for unexpected expenses and souvenirs.",
        })

    @tool
    def check_hotel_availability(destination: str, checkin: str, checkout: str, guests: int) -> str:
        """Check hotel availability and pricing for a destination.

        Args:
            destination: City or area to search for hotels
            checkin: Check-in date (e.g., 'May 15, 2025')
            checkout: Check-out date (e.g., 'May 22, 2025')
            guests: Number of guests
        """
        import hashlib
        seed = int(hashlib.md5(destination.encode()).hexdigest()[:4], 16)
        base_price = 90 + (seed % 250)

        return json.dumps({
            "destination": destination,
            "checkin": checkin,
            "checkout": checkout,
            "guests": guests,
            "hotels": [
                {
                    "name": f"The Grand {destination.split(',')[0]} Hotel",
                    "stars": 5,
                    "price_per_night_usd": base_price * 2,
                    "rating": 4.8,
                    "reviews": 2847,
                    "amenities": ["pool", "spa", "rooftop bar", "concierge"],
                    "cancellation": "Free cancellation until 48h before check-in",
                },
                {
                    "name": f"{destination.split(',')[0]} Central Boutique",
                    "stars": 4,
                    "price_per_night_usd": base_price,
                    "rating": 4.5,
                    "reviews": 1203,
                    "amenities": ["breakfast included", "gym", "business center"],
                    "cancellation": "Free cancellation until 24h before check-in",
                },
                {
                    "name": f"Casa {destination.split(',')[0]} Hostel",
                    "stars": 3,
                    "price_per_night_usd": round(base_price * 0.4),
                    "rating": 4.2,
                    "reviews": 654,
                    "amenities": ["shared kitchen", "free WiFi", "city tours"],
                    "cancellation": "Non-refundable",
                },
            ],
            "note": "Availability is indicative. Prices may vary at time of booking.",
        })

    TOOLS = [search_destinations, get_flight_prices, calculate_trip_budget, check_hotel_availability]

# ── Strands Agent factory ─────────────────────────────────────────────────────

def make_agent(session_id: str) -> "Agent":
    """Create a Strands Agent with the appropriate system prompt and tools."""
    system_prompt = SYSTEM_PROMPT_V2 if AGENT_VERSION == "v2" else SYSTEM_PROMPT_V1

    model = BedrockModel(
        model_id=MODEL_ID,
        region_name=AWS_REGION,
        max_tokens=2048 if AGENT_VERSION == "v2" else 1024,
    )

    # v1 gets NO tools (answers from training data — expected to score lower on GoalSuccessRate)
    # v2 gets all 4 tools (explicit 4-step process — expected to score higher)
    agent_tools = TOOLS if AGENT_VERSION == "v2" else []

    agent_kwargs = dict(
        model=model,
        system_prompt=system_prompt,
        tools=agent_tools,
    )

    # Strands supports trace_attributes kwarg (versions ≥ 0.1.8)
    try:
        agent = Agent(**agent_kwargs, trace_attributes={"session.id": session_id, "agent.version": AGENT_VERSION})
    except TypeError:
        # Older Strands — set via OTel context instead
        agent = Agent(**agent_kwargs)
        _set_otel_baggage(session_id)

    return agent


def _set_otel_baggage(session_id: str) -> None:
    """Set session.id in OTel baggage context as fallback."""
    try:
        from opentelemetry import baggage, context
        ctx = baggage.set_baggage("session.id", session_id)
        context.attach(ctx)
    except Exception:
        pass  # OTel not available — session.id won't appear in spans


# ── Fallback: direct Bedrock Converse (when Strands unavailable) ──────────────

def invoke_direct_bedrock(user_input: str, session_id: str) -> dict:
    """Minimal fallback using Bedrock Converse API directly."""
    bedrock = boto3.client("bedrock-runtime", region_name=AWS_REGION)
    system = SYSTEM_PROMPT_V2 if AGENT_VERSION == "v2" else SYSTEM_PROMPT_V1
    response = bedrock.converse(
        modelId=MODEL_ID,
        system=[{"text": system}],
        messages=[{"role": "user", "content": [{"text": user_input}]}],
        inferenceConfig={"maxTokens": 1024},
    )
    text = response["output"]["message"]["content"][0]["text"]
    return {
        "response": text,
        "tools_used": [],
        "session_id": session_id,
        "agent_version": AGENT_VERSION,
        "note": "Strands not available — direct Bedrock Converse used (no tool calls)",
    }


# ── Span serialization helper ─────────────────────────────────────────────────

def _spans_to_dicts(spans) -> list:
    """Convert OTel ReadableSpan objects to JSON-serializable dicts for AgentCore evaluate()."""
    result = []
    for span in spans:
        try:
            def _ns_to_iso(ns):
                if not ns:
                    return datetime.datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
                dt = datetime.datetime.fromtimestamp(ns / 1e9, tz=datetime.timezone.utc)
                return dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")

            events = []
            for ev in (span.events or []):
                events.append({
                    "name": ev.name,
                    "timestamp": _ns_to_iso(ev.timestamp),
                    "attributes": dict(ev.attributes) if ev.attributes else {},
                })

            scope_name = (span.instrumentation_scope.name
                          if span.instrumentation_scope else "strands.telemetry.tracer")
            # Only include spans from Strands tracer (filter noise)
            if scope_name not in ("strands.telemetry.tracer",):
                continue

            d = {
                "trace_id":   format(span.context.trace_id, "032x"),
                "span_id":    format(span.context.span_id, "016x"),
                "name":       span.name,
                "scope":      {"name": scope_name},
                "start_time": _ns_to_iso(span.start_time),
                "end_time":   _ns_to_iso(span.end_time),
                "attributes": dict(span.attributes) if span.attributes else {},
                "events":     events,
                "resource":   {"attributes": dict(span.resource.attributes) if span.resource else {}},
            }
            if span.parent:
                d["parent_span_id"] = format(span.parent.span_id, "016x")
            result.append(d)
        except Exception as e:
            logger.warning(f"Failed to serialize span '{getattr(span, 'name', '?')}': {e}")
    return result


# ── Lambda Handler ────────────────────────────────────────────────────────────

def handler(event: dict, context) -> dict:
    """Lambda entry point."""
    logger.info(f"TravelAgent {AGENT_VERSION} invoked: {json.dumps({k: v for k, v in event.items() if k != 'body'})}")

    # Extract user input
    if isinstance(event.get("body"), str):
        body = json.loads(event["body"])
    elif isinstance(event.get("body"), dict):
        body = event["body"]
    else:
        body = event

    user_input   = body.get("input", body.get("question", "Plan a 7-day trip to Europe on a mid-range budget"))
    session_id   = body.get("session_id", str(uuid.uuid4()))
    logger.info(f"session_id={session_id} input={user_input[:120]}")

    # Reset memory exporter for this invocation (Lambda containers are reused)
    if _memory_exporter is not None:
        _memory_exporter.clear()

    # Emit session_id as OTel attribute for AgentCore span linking
    _set_otel_baggage(session_id)

    if not _strands_available:
        result = invoke_direct_bedrock(user_input, session_id)
        return {"statusCode": 200, "body": json.dumps(result)}

    # ── Run Strands agent ───────────────────────────────────────────────────
    agent = make_agent(session_id)
    tools_called: list[str] = []

    try:
        agent_response = agent(user_input)
        response_text = str(agent_response)
    except Exception as exc:
        logger.error(f"Strands agent error: {exc}", exc_info=True)
        response_text = f"Agent encountered an error: {exc}"

    # ── Collect captured spans and extract tools_used ───────────────────────
    captured_spans = []
    if _memory_exporter is not None:
        raw_spans = _memory_exporter.get_finished_spans()
        captured_spans = _spans_to_dicts(raw_spans)
        # Force session.id on every span — replace any stale value from prior
        # Lambda container reuse (evaluate() rejects spans from multiple sessions)
        for s in captured_spans:
            if "attributes" not in s:
                s["attributes"] = {}
            s["attributes"]["session.id"] = session_id
        # Extract tool names from execute_tool spans
        for s in captured_spans:
            if s.get("attributes", {}).get("gen_ai.operation.name") == "execute_tool":
                tool_name = s["attributes"].get("gen_ai.tool.name", "")
                if tool_name and tool_name not in tools_called:
                    tools_called.append(tool_name)

        # ── Generate LLO log events (required by AgentCore evaluate()) ──────
        # The evaluate() API expects OTel log records ("corresponding log events")
        # alongside the trace spans. ADOT's LLOHandler converts span events like
        # gen_ai.user.message / gen_ai.choice into structured log records.
        try:
            from opentelemetry.sdk._logs import LoggerProvider
            from opentelemetry.sdk._logs.export import InMemoryLogExporter, SimpleLogRecordProcessor
            from amazon.opentelemetry.distro.llo_handler import LLOHandler

            _log_exporter = InMemoryLogExporter()
            _log_provider = LoggerProvider()
            _log_provider.add_log_record_processor(SimpleLogRecordProcessor(_log_exporter))

            llo = LLOHandler(logger_provider=_log_provider)
            llo.process_spans(list(raw_spans))  # emits log events for spans with LLO content

            def _ns_to_iso(ns):
                if not ns:
                    return datetime.datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
                dt = datetime.datetime.fromtimestamp(ns / 1e9, tz=datetime.timezone.utc)
                return dt.strftime("%Y-%m-%dT%H:%M:%S.%fZ")

            finished_logs = _log_exporter.get_finished_logs()
            for readable_lr in finished_logs:
                # ReadableLogRecord wraps the inner LogRecord at .log_record
                inner = readable_lr.log_record
                raw_body = inner.body if hasattr(inner, "body") else {}
                body = raw_body if isinstance(raw_body, dict) else (
                    json.loads(raw_body) if isinstance(raw_body, str) else {}
                )
                log_attrs = dict(inner.attributes) if inner.attributes else {}
                log_attrs["session.id"] = session_id  # force-replace stale session.id
                trace_id_int = inner.trace_id if inner.trace_id else 0
                span_id_int  = inner.span_id  if inner.span_id  else 0
                # Get scope name from ReadableLogRecord
                scope = readable_lr.instrumentation_scope
                scope_name = scope.name if scope else "strands.telemetry.tracer"
                log_dict = {
                    "trace_id":   format(trace_id_int, "032x"),
                    "span_id":    format(span_id_int, "016x"),
                    "name":       scope_name,
                    "timestamp":  _ns_to_iso(inner.timestamp),
                    "body":       body,
                    "attributes": log_attrs,
                }
                captured_spans.append(log_dict)
            logger.info(f"LLO handler generated {len(finished_logs)} log events")
        except Exception as llo_err:
            logger.warning(f"LLO log event generation failed (non-critical): {llo_err}")

    result = {
        "response":      response_text,
        "tools_used":    tools_called,
        "session_id":    session_id,
        "agent_version": AGENT_VERSION,
        "spans":         captured_spans,   # real Strands OTel spans for AgentCore eval
    }
    logger.info(f"Agent completed. tools_used={tools_called} spans_captured={len(captured_spans)}")
    return {"statusCode": 200, "body": json.dumps(result)}
