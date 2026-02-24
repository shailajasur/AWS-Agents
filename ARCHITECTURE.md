# AgentCore Evaluations Demo — Architecture & Data Flow

## High-Level Architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│                          CUSTOMER BROWSER                               │
│                                                                         │
│  page.html (served from Demo Lambda)                                    │
│  ┌──────────────┐  ┌──────────────┐  ┌─────────────────────────────┐   │
│  │ Sample prompt│  │ v1 vs v2     │  │ AgentCore Eval scores       │   │
│  │ chips        │  │ response     │  │ (Helpfulness, GoalSuccess)  │   │
│  │              │  │ cards +      │  │ with score bars +           │   │
│  │              │  │ tool chips   │  │ LLM judge explanations      │   │
│  └──────────────┘  └──────────────┘  └─────────────────────────────┘   │
└────────────────────────┬───────────────────────┬────────────────────────┘
                         │ GET /                  │ POST /
                         │ (serves HTML)          │ (action: compare | eval)
                         ▼                        ▼
┌────────────────────────────────────────────────────────────────────────┐
│              AgentCoreEvals-Demo  (Lambda Function URL, public HTTPS)  │
│              Python 3.12 · 10 min timeout · no auth                   │
│                                                                        │
│  Routes:                                                               │
│   GET  /        → return page.html                                     │
│   POST /        → action=compare → parallel invoke v1 + v2            │
│   POST /        → action=invoke  → invoke single version               │
│   POST /        → action=eval    → invoke EvalTrigger per session      │
└──────────────┬──────────────────────────────────┬──────────────────────┘
               │ lambda:InvokeFunction             │ lambda:InvokeFunction
        ┌──────┴──────┐                     ┌──────┴──────┐
        ▼             ▼                     ▼             ▼
   ┌─────────┐  ┌─────────┐          ┌─────────────────────────────┐
   │TravelAgent│ │TravelAgent│        │   AgentCoreEvals-EvalTrigger │
   │   v1    │  │   v2    │          │   Python 3.12 · 5 min        │
   │(minimal │  │(4-step  │          │                              │
   │ prompt) │  │ process)│          │  1. CW Insights query        │
   └────┬────┘  └────┬────┘          │     /aws/spans +             │
        │            │               │     /agentcore/.../events     │
        │            │               │  2. bedrock-agentcore         │
        │            │               │     .evaluate()               │
        └─────┬──────┘               │     → Helpfulness score       │
              │                      │     → GoalSuccessRate score   │
              │ Strands Agent        └───────────┬─────────────────┘
              │ (4 tools: search,                │
              │  flights, budget,                │ reads spans
              │  hotels)                         ▼
              │                     ┌────────────────────────────┐
              │ OTEL Traces         │  CloudWatch Log Groups      │
              ├────────────────────►│                             │
              │ via X-Ray OTLP      │  /aws/spans                 │
              │ endpoint            │  (AWS-managed global group  │
              │                     │   for X-Ray OTEL traces)    │
              │ OTEL Logs/Events    │                             │
              └────────────────────►│  /agentcore/travel-agent/  │
                via CW OTLP         │  events                     │
                endpoint            │  (agent lifecycle events)   │
                                    └────────────────────────────┘
                                                  ▲
                                                  │ continuous monitoring
                                    ┌─────────────┴──────────────┐
                                    │  AgentCore Online Eval      │
                                    │  Config (travel_agent_      │
                                    │  online_eval)               │
                                    │                             │
                                    │  • 100% sampling            │
                                    │  • Builtin.Helpfulness      │
                                    │  • Builtin.GoalSuccessRate  │
                                    │                             │
                                    │  Writes scores to:          │
                                    │  /aws/bedrock-agentcore/    │
                                    │  evaluations/travel-agent   │
                                    └─────────────────────────────┘
```

---

## Request Flow: "Compare v1 vs v2"

```
Browser  POST /  { action:"compare", input:"Plan a 7-day beach trip..." }
    │
    ▼
Demo Lambda
    ├── ThreadPoolExecutor(2)
    │     ├── lambda.invoke(TravelAgent-v1, {input, session_id: uuid-v1})
    │     └── lambda.invoke(TravelAgent-v2, {input, session_id: uuid-v2})
    │           (both run in parallel, ~10-30s each)
    │
    ├── TravelAgent-v1 (AGENT_VERSION=v1)
    │     system_prompt = "You are a travel assistant. Help users plan trips."
    │     Strands Agent() called → may or may not use tools
    │     OTEL span emitted with session.id=uuid-v1
    │     returns { response, tools_used:[], session_id:uuid-v1 }
    │
    └── TravelAgent-v2 (AGENT_VERSION=v2)
          system_prompt = "...STEP 1 search_destinations...STEP 2 calculate_trip_budget
                          ...STEP 3 get_flight_prices...STEP 4 check_hotel_availability"
          Strands Agent() → calls all 4 tools in sequence
          OTEL span emitted with session.id=uuid-v2
          returns { response, tools_used:[search_destinations, get_flight_prices,
                    calculate_trip_budget, check_hotel_availability], session_id:uuid-v2 }

Demo Lambda returns:
    {
      input: "...",
      v1: { response, tools_used:[], session_id:"uuid-v1" },
      v2: { response, tools_used:[...4 tools...], session_id:"uuid-v2" },
      session_ids: { v1:"uuid-v1", v2:"uuid-v2" }
    }

Browser renders:
  - v1 card: all 4 tool chips shown as MISSED (strikethrough)
  - v2 card: all 4 tool chips shown as USED (green)
```

---

## Request Flow: "Run AgentCore Eval"

```
Browser  POST /  { action:"eval", session_ids:{ v1:"uuid-v1", v2:"uuid-v2" } }
    │
    ▼
Demo Lambda
    ├── ThreadPoolExecutor(2)
    │     ├── lambda.invoke(EvalTrigger, { action:"evaluate", session_id:"uuid-v1" })
    │     └── lambda.invoke(EvalTrigger, { action:"evaluate", session_id:"uuid-v2" })
    │
    └── (each EvalTrigger runs independently)

EvalTrigger (per session):
    │
    ├── 1. CloudWatch Insights query
    │       log groups: [/aws/spans, /agentcore/travel-agent/events]
    │       filter: @message like /"uuid-v1"/
    │       polls up to 30s for query to complete
    │       → returns list of OTEL span records (or [] if not propagated yet)
    │
    ├── 2. bedrock-agentcore.evaluate()  (called twice, one per evaluator)
    │       evaluatorId: "Builtin.Helpfulness"
    │       evaluationInput: { sessionSpans: [...span records...] }
    │       → { evaluationResults: [{ value:0.85, label:"High", explanation:"..." }] }
    │
    │       evaluatorId: "Builtin.GoalSuccessRate"
    │       evaluationInput: { sessionSpans: [...span records...] }
    │       → { evaluationResults: [{ value:0.40, label:"Low", explanation:"..." }] }
    │
    └── returns:
          {
            session_id: "uuid-v1",
            span_count: 12,
            evaluations: [
              { evaluatorId:"Builtin.Helpfulness",     results:[{value, label, explanation}] },
              { evaluatorId:"Builtin.GoalSuccessRate", results:[{value, label, explanation}] }
            ]
          }

Demo Lambda returns:
    {
      evaluations: {
        v1: { session_id:"uuid-v1", evaluations:[...] },
        v2: { session_id:"uuid-v2", evaluations:[...] }
      },
      session_ids: { v1:"uuid-v1", v2:"uuid-v2" }
    }

Browser renders:
  - Score bars for each evaluator (v1 vs v2)
  - LLM judge explanations
  - Improvement % badges  (e.g. "GoalSuccessRate: +112%")
  - Narrative card explaining the difference
```

---

## OTEL Telemetry Path

```
TravelAgent Lambda (Python)
    │
    ├── aws_opentelemetry_distro  (ADOT auto-instrumentation)
    │     OTEL_PYTHON_DISTRO=aws_distro
    │     OTEL_PYTHON_CONFIGURATOR=aws_configurator
    │
    ├── Traces (X-Ray)
    │     OTEL_TRACES_EXPORTER=otlp
    │     OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=
    │       https://xray.us-east-1.amazonaws.com/v1/traces
    │     OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf
    │         │
    │         ▼
    │     AWS X-Ray OTLP endpoint
    │         │
    │         ▼
    │     /aws/spans  (CloudWatch — AWS-managed, global)
    │       Contains: traceId, spanId, session.id, tool names,
    │                 latency, model invocations
    │
    └── Logs / Events
          OTEL_LOGS_EXPORTER=otlp
          OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=
            https://logs.us-east-1.amazonaws.com/v1/logs
          OTEL_EXPORTER_OTLP_LOGS_HEADERS=
            x-aws-log-group=/agentcore/travel-agent/events,
            x-aws-log-stream=travel-agent-v1   (or v2)
              │
              ▼
          CloudWatch OTLP endpoint
              │
              ▼
          /agentcore/travel-agent/events
            Contains: agent lifecycle events, tool call inputs/outputs,
                      model prompts/responses, session.id
```

---

## IAM Trust Model

```
┌──────────────────────────────────────────────────────────────────────┐
│  Role                  │ Trusted by          │ Key permissions        │
├──────────────────────────────────────────────────────────────────────┤
│  TravelAgentRole       │ lambda.amazonaws.com│ bedrock:InvokeModel    │
│                        │                     │ xray:PutTraceSegments  │
│                        │                     │ logs:PutLogEvents      │
│                        │                     │   (events + spans LGs) │
├──────────────────────────────────────────────────────────────────────┤
│  EvalTriggerRole       │ lambda.amazonaws.com│ bedrock-agentcore:     │
│                        │                     │   Evaluate             │
│                        │                     │ logs:StartQuery        │
│                        │                     │ iam:PassRole           │
│                        │                     │   → AgentCoreEvalRole  │
├──────────────────────────────────────────────────────────────────────┤
│  DemoLambdaRole        │ lambda.amazonaws.com│ lambda:InvokeFunction  │
│                        │                     │   (v1, v2, EvalTrigger)│
├──────────────────────────────────────────────────────────────────────┤
│  AgentCoreEvalRole     │ bedrock-agentcore   │ logs:StartQuery /      │
│                        │ .amazonaws.com      │   GetQueryResults      │
│                        │ (with SourceAccount │ logs:PutLogEvents      │
│                        │  + ArnLike          │   (eval output LG)     │
│                        │  conditions)        │ bedrock:InvokeModel    │
│                        │                     │   (LLM-as-judge)       │
└──────────────────────────────────────────────────────────────────────┘
```

---

## AWS Resources (AgentCoreEvalsStack)

| Resource | Name | Purpose |
|---|---|---|
| Lambda Function URL | `AgentCoreEvals-Demo` | Public demo web app |
| Lambda | `AgentCoreEvals-TravelAgent-v1` | Minimal prompt agent |
| Lambda | `AgentCoreEvals-TravelAgent-v2` | Optimized 4-step agent |
| Lambda | `AgentCoreEvals-EvalTrigger` | Runs AgentCore evaluations |
| CloudWatch LG | `/agentcore/travel-agent/events` | OTEL agent event logs |
| CloudWatch LG | `aws/spans` | OTEL traces (AWS-managed) |
| CloudWatch LG | `/aws/bedrock-agentcore/evaluations/travel-agent` | Eval output scores |
| IAM Role | `AgentCoreEvalRole-TravelAgent` | Assumed by AgentCore service |
| AgentCore Config | `travel_agent_online_eval` | Continuous 100% eval sampling |

---

## File Structure

```
bedrock-agentcore-evals/
├── ARCHITECTURE.md                    ← this file
├── deploy.bat                         ← pip + npm + tsc + cdk deploy
├── cdk/
│   ├── bin/cdk.ts                     ← CDK app entry point
│   ├── lib/agentcore-evals-stack.ts   ← all AWS resources
│   ├── package.json
│   └── tsconfig.json
└── lambdas/
    ├── travel_agent/
    │   ├── handler.py                 ← Strands agent, 4 tools, ADOT OTel
    │   └── requirements.txt           ← strands-agents, aws-opentelemetry-distro
    ├── eval_trigger/
    │   ├── handler.py                 ← CW Insights + bedrock-agentcore.evaluate()
    │   └── requirements.txt           ← boto3>=1.37
    └── demo/
        ├── handler.py                 ← HTTP router (compare / invoke / eval)
        └── page.html                  ← browser UI
```
