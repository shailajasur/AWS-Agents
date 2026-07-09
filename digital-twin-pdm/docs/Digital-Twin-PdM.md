# Digital Twin — Predictive Maintenance Demo

> **Owner:** ssuresh@presidio.com · **Environment:** AWS account `877969058937` / `us-east-1` · **Status:** Live demo

An interactive digital twin of a manufacturing asset (a centrifugal pump) that shows
**equipment health** and **Remaining Useful Life (RUL)** reacting live to sensor
conditions — in a fast 2D view and a genuine **AWS IoT TwinMaker 3D scene**. Built to be
customer-demo-friendly, explainable, serverless, and inexpensive.

**Live links**

| View | URL |
|---|---|
| 2D dashboard | https://d27rjrallssqy7.cloudfront.net |
| 3D TwinMaker scene | https://d27rjrallssqy7.cloudfront.net/3d/index.html |
| Health/RUL API | `POST https://64lgb7w8s0.execute-api.us-east-1.amazonaws.com/health` |

---

## 1. First principles (for the team)

**What is a digital twin?**
A live, queryable digital representation of a physical asset — its structure (3D model),
its data (sensor telemetry), and logic over that data (health, alarms, forecasts). It is
*not* just a 3D picture; it is a data model you can bind visuals and analytics to.

**Predictive maintenance (PdM), in two terms:**
- **Health Index (HI)** — a 0–100 score of current condition (100 = new/healthy).
- **Remaining Useful Life (RUL)** — projected time until the asset crosses a failure
  threshold, given how fast it is degrading under current stress.

**AWS IoT TwinMaker** is the managed service that hosts the twin. Its building blocks:
- **Workspace** — the container (`DigitalTwinPdmDemo`); backed by an S3 bucket.
- **Entity** — the asset instance (`PUMP-CP-4021`).
- **Component type** — the telemetry *schema* (`com.demo.pump.telemetry`: vibration,
  temperature, flow, healthIndex, rulDays).
- **Scene** — a 3D scene document (`PumpScene`): a model reference + **tags** + **rules**
  + **data overlays**, stored as JSON in the workspace bucket, editable in **Scene Composer**.
- **Data connectors** — how live telemetry reaches the twin (e.g., IoT Core → Timestream /
  IoT SiteWise). *Not used in the demo — see below.*

**Supporting AWS pieces:**
- **`@iot-app-kit` SceneViewer** — AWS's embeddable React/WebGL component that renders a
  TwinMaker scene. We don't build a 3D engine.
- **Cognito identity pool** — vends temporary, **read-only** AWS credentials to the browser
  so it can call TwinMaker directly, with no login and no backend server.

**The one idea to anchor on:**
> The visuals (3D model, tag placements, color thresholds, labels) are **authored in
> TwinMaker, not hardcoded**. In the demo the values come from on-screen sliders; in
> production the *same scene* binds to real sensor streams — **nothing in the scene or UI
> changes**. Demo today, live plant tomorrow, same artifact.

**Explainable by design.** The health/RUL math is a transparent formula shown on screen and
implemented identically in the UI and the Lambda — no black box.

---

## 2. The model (explainable)

Normalized stress per sensor → weighted health index → linear degradation to a failure
threshold:

```
Sᵥ  = clamp((vibration   − 2.8) / (11.2 − 2.8))     # vibration stress   0..1
Sₜ  = clamp((temperature − 55)  / (105  − 55))       # temperature stress 0..1
S_f = clamp((100 − flow)        / (100  − 55))       # low-flow starvation 0..1

S    = 0.45·Sᵥ + 0.35·Sₜ + 0.20·S_f                 # aggregate stress   0..1
HI   = 100 · (1 − S)                                 # Health Index       0..100
rate = 0.5 + 4.5·S                                   # HI lost per month
RUL  = (HI − 30) / rate                              # months to failure threshold (HI 30)
```

The same formula lives in three places, kept in sync: the 2D UI, the 3D UI, and the Lambda.

---

## 3. Architecture

### Components

| Layer | Resource | Role |
|---|---|---|
| Presentation | **2D dashboard** (`index.html`, React, self-contained) | Fast asset view; computes the model client-side |
| Presentation | **3D viewer** (`/3d`, Vite + `@iot-app-kit` SceneViewer) | Renders the live TwinMaker scene; sliders drive tag colors |
| Digital twin | **IoT TwinMaker** workspace / entity / component type / scene | Data model + 3D scene (model, tags, rules, labels) |
| Auth | **Cognito** identity pool (unauthenticated) | Read-only temporary creds for the browser |
| Compute | **Lambda** `health-rul-api` (Python 3.12) | Health Index + RUL API (mirrors the UI model) |
| API | **API Gateway** HTTP API | `POST /health` → Lambda, CORS enabled |
| Hosting | **S3 + CloudFront** | Serves the 2D (`/`) and 3D (`/3d`) apps over HTTPS |
| IaC | **AWS CDK** (TypeScript) | Deploys and tears down everything |

### Data flow

```
                         ┌────────────────────────── Browser ──────────────────────────┐
                         │                                                              │
2D dashboard (/)         │  React SPA → computes HI/RUL locally from slider values      │
                         │                                                              │
3D scene (/3d)           │  1. Cognito: GetId → GetOpenIdToken → AssumeRoleWithWebId    │
                         │     (basic flow → temporary read-only creds)                 │
                         │  2. TwinMaker GetScene  ─────────────►  IoT TwinMaker         │
                         │  3. Load pump.glb       ─────────────►  Workspace S3 bucket   │
                         │  4. Slider values → dataStreams → scene color rules + labels  │
                         └──────────────────────────────────────────────────────────────┘

Production swap-in (unchanged UI/scene):
   Sensors → AWS IoT Core (MQTT) → Timestream / IoT SiteWise → TwinMaker data connector
```

### Deployment notes (real-world gotchas captured)

- **CDK synthesizer.** On restricted-bootstrap accounts the stack uses
  `CliCredentialsStackSynthesizer` so deploys run with the caller's own credentials rather
  than the standard (unassumable) CDK pipeline roles.
- **Cognito auth flow.** The viewer uses the **basic/classic** flow
  (`GetId → GetOpenIdToken → AssumeRoleWithWebIdentity`). The *enhanced* flow
  (`fromCognitoIdentityPool`) vends credentials scoped by a session policy that **excludes
  `iottwinmaker`**, silently blocking scene loading. `allowClassicFlow: true` is set on the pool.
- **Scene reactivity.** SceneViewer matches a data stream to a scene tag by
  `meta.entityId` + `meta.componentName`; the rule-expression variable is the field name
  (`meta.propertyName`). Streams must carry that `meta`.

### Security & cost

- Browser credentials are **unauthenticated, read-only, and scoped** to this one workspace +
  its S3 bucket (no writes, no other services).
- Fully **serverless**: Lambda + HTTP API are pay-per-request, Cognito identity pools are
  free, S3/CloudFront are pennies, and a TwinMaker workspace has **no standing charge**.
  `cdk destroy` removes everything.

### Key identifiers

| Item | Value |
|---|---|
| Account / Region | `877969058937` / `us-east-1` |
| Workspace | `DigitalTwinPdmDemo` |
| Entity | `PUMP-CP-4021` |
| Scene | `PumpScene` |
| Cognito identity pool | `us-east-1:6a284efd-0e24-4ff6-a9d2-0a907b5912e0` |

---

## 4. Demo walkthrough

**Setup:** none — it's two web URLs. Best on Chrome/Edge, full-screen. Have the 2D and 3D
tabs open beforehand.

### Act 1 — the 2D asset twin (~2 min)
1. Open the **2D dashboard**. Point out the pump, the right-side control panel, and the
   degradation chart.
2. **Click the pump** → the inspector shows live telemetry (vibration, bearing temp, flow,
   health index).
3. **Drag the Vibration slider up.** Narrate: the bearing emits red vibration ripples, the
   sensor tag turns amber/red, the **Health Index drops** and **RUL shortens** on the chart.
4. **Drag Flow down.** Narrate: the flow stream slows and cavitation bubbles appear at the
   impeller — low flow starves the pump.
5. Click a **what-if scenario** (e.g. **Combined Stress**). The **scenario curve** (amber)
   appears against the baseline; the KPI cards show the RUL delta (e.g. "−268 days").
6. Point at the **explainable formula** panel — the numbers update live. *"No black box —
   this is math a reliability engineer can defend."*

### Act 2 — the genuine TwinMaker 3D scene (~2 min)
7. Click **Open 3D Scene** (header) → the 3D pump renders from AWS IoT TwinMaker.
   *"This model, its sensor tags, and the color thresholds are loaded live from TwinMaker —
   the browser is calling the real `GetScene` API."*
8. Move the sliders / fire a scenario. The **3D tags recolor** green → amber → red and their
   **labels** update with live values. Same model, same reactivity, in 3D.

### Act 3 — the "authored, not coded" moment (optional, ~2 min)
9. Open **Scene Composer** (AWS Console → IoT TwinMaker → Workspaces → `DigitalTwinPdmDemo`
   → Scenes → `PumpScene`). Move a tag or change a color threshold, save.
10. Refresh the 3D app → the change appears. *"A reliability engineer owns the twin visually
    — no developer, no redeploy."*

### Closing talking points
- **Explainable** health/RUL, shown on screen and running in a Lambda.
- **Authored in TwinMaker**, not hardcoded — editable by non-developers.
- **Demo → production is a data-source swap:** replace the slider-driven values with a
  TwinMaker time-series connector (Timestream / IoT SiteWise). *Scene, rules, and UI stay the same.*
- **Serverless & low-cost**, tears down to near-zero.

### One honest caveat (keep in your back pocket)
Live reactivity is **client-driven for the demo**. Wiring a real Timestream / IoT SiteWise
connector is the concrete next step to production — a forward-looking point, not a gap.

---

## 5. Production path / next steps

1. **Real telemetry** — ingest sensors via AWS IoT Core → store in Timestream (or IoT
   SiteWise) → add a TwinMaker time-series **data connector**. Bindings already exist.
2. **Real model** — replace `pump.glb` with a CAD/scanned model of the actual asset.
3. **Better analytics** — swap the linear RUL for a fitted degradation / ML model behind the
   same Lambda contract.
4. **Access control** — move Cognito from unauthenticated to authenticated (SSO / user pool)
   for internal use.
5. **Alarming & history** — add TwinMaker knowledge-graph queries, alarms, and historical
   playback.

---

## 6. Repo & deploy reference

```
index.html                 # built 2D dashboard (self-contained) — shipped by CDK
dashboard/                 # source for index.html  (npm run build)
lambda/handler.py          # health-rul-api Lambda
twinmaker/                 # generate-model.mjs, pump.glb, scene.json, sensor-data.json
viewer/                    # Vite + @iot-app-kit SceneViewer (the /3d app)
cdk/                       # AWS CDK app (TypeScript)
docs/                      # this document
```

Deploy:
```bash
cd viewer && npm install && npm run build          # build the 3D app first
cd ../cdk && npm install
cdk bootstrap                                       # once per account/region
cdk deploy                                          # review, then approve
# outputs: DashboardUrl, SceneViewerUrl, ApiUrl, TwinMakerWorkspace, SceneId, ...
cdk destroy                                         # tear down
```

Test the API:
```bash
curl -X POST "$ApiUrl" -H 'content-type: application/json' \
  -d '{"vibration":3.6,"temperature":63,"flow":96,"scenario":{"vibration_pct":0.20,"flow_pct":-0.15}}'
```

---

## 7. Appendix — gotchas & fixes (for maintainers)

| Symptom | Cause | Fix |
|---|---|---|
| Blank 2D page | React/Babel loaded from CDN, blocked on locked-down networks | Self-contained build: React + compiled app inlined (`dashboard/build.mjs`) |
| 3D: `@formatjs id must be provided` | scene-composer ships id-less react-intl messages | Run `babel-plugin-formatjs` over `@iot-app-kit` in the Vite build |
| 3D: AccessDenied on `GetScene` (S3 ok) | Cognito enhanced flow scopes out `iottwinmaker` | Use basic/classic flow + `allowClassicFlow: true` |
| 3D tags stay blue | data streams lacked `meta` | Add `meta:{entityId,componentName,propertyName}` to each stream |
| Empty 2D sensor tags | string prop `x` + number → concatenation | Coerce coordinates to numbers |
| CDK deploy role errors | restricted account bootstrap | `CliCredentialsStackSynthesizer` |
