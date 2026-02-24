# AgentCore Evaluations Demo

A working demo that shows how **AWS Bedrock AgentCore** evaluations catch real agent quality regressions — automatically, using an LLM-as-judge.

Two travel agent variants answer the same prompt side-by-side. One uses a minimal system prompt; the other mandates all 4 tools regardless of context. AgentCore scores both on **Helpfulness** and **Goal Success Rate** so you can see objectively which prompt strategy works better for each type of request.

**Live demo:** deploy to your own AWS account in ~5 minutes using the steps below.

---

## What it does

| Step | What happens |
|---|---|
| **Compare** | Both agents answer the same travel question in parallel. v1 uses judgment; v2 is forced to call all 4 tools every time. |
| **Evaluate** | AgentCore's LLM-as-judge scores each session on Helpfulness and Goal Success Rate, with an explanation of why. |
| **Compare scores** | The UI shows the score delta — including when the "more thorough" v2 agent actually performs worse. |

---

## Architecture

```
Browser (page.html)
    │
    ▼
AgentCoreEvals-Demo  (Lambda Function URL, public HTTPS)
    ├── Compare → parallel invoke TravelAgent-v1 + TravelAgent-v2
    └── Eval    → invoke EvalTrigger for each session
                       │
                       └── bedrock-agentcore.evaluate()
                               Builtin.Helpfulness
                               Builtin.GoalSuccessRate
```

Full architecture diagram with IAM trust model and OTEL data flow: [ARCHITECTURE.md](ARCHITECTURE.md)

---

## Prerequisites

- AWS account with **Bedrock AgentCore preview access** (`bedrock-agentcore` API enabled)
- AWS CLI configured (`aws configure` or SSO)
- Node.js ≥ 18
- Python 3.x + pip

---

## Deploy

```bat
REM Clone and deploy (replace my-aws-profile with your AWS CLI profile)
git clone https://github.com/shailajasur/AWS-Agents.git
cd AWS-Agents
deploy.bat my-aws-profile
```

`deploy.bat` runs these steps automatically:
1. `pip install` — downloads Lambda dependencies (boto3, strands-agents, ADOT) into the Lambda folders
2. `npm install` — installs CDK dependencies
3. `tsc` — compiles TypeScript
4. `cdk deploy` — deploys the full stack to your AWS account

At the end you'll see:
```
AgentCoreEvalsStack.DemoUrl = https://xxx.lambda-url.us-east-1.on.aws/
```

Open that URL in a browser.

---

## Usage

1. Enter a travel planning question (or pick one of the sample prompts)
2. Click **Compare v1 vs v2** — both agents respond in ~15s
3. Click **Evaluate** — AgentCore scores both sessions (~15s)
4. Read the LLM judge's explanation of why each agent scored the way it did

Try a prompt with a **tight budget constraint** (e.g. *"I have $500 and one week, where can I go from New York?"*) to see v2's rigid tool-mandate backfire — the evaluator will catch it.

---

## AWS Resources created

| Resource | Purpose |
|---|---|
| Lambda Function URL (`AgentCoreEvals-Demo`) | Browser UI + API |
| Lambda (`AgentCoreEvals-TravelAgent-v1`) | Minimal prompt agent |
| Lambda (`AgentCoreEvals-TravelAgent-v2`) | Over-engineered 4-step agent |
| Lambda (`AgentCoreEvals-EvalTrigger`) | Calls AgentCore evaluate() |
| CloudWatch LG `/agentcore/travel-agent/events` | OTEL agent events |
| CloudWatch LG `aws/spans` | OTEL traces (AWS-managed) |
| IAM Role `AgentCoreEvalRole-TravelAgent` | Assumed by AgentCore service |
| AgentCore Config `travel_agent_online_eval` | 100% continuous sampling |

---

## Cost

All serverless — no standing infrastructure. Approximate cost for 50 compare+eval cycles: **< $1**.

- **Lambda**: usage-based, well within free tier for demo volumes
- **Bedrock (Claude Haiku)**: ~$0.001–$0.003 per compare run
- **AgentCore evaluate()**: preview pricing — check with your AWS account team before running at scale
- **Teardown**: `cdk destroy AgentCoreEvalsStack` removes everything with zero residual cost

---

## Teardown

```bat
cd AWS-Agents\cdk
node_modules\.bin\cdk destroy AgentCoreEvalsStack --profile my-aws-profile
```

---

## Note on bedrock-agentcore preview

The `evaluate()` API and online eval config are preview features. If your account does not have access, the Compare flow still works — only the Evaluate step will fail with an endpoint error. Contact your AWS account team to request preview access.
