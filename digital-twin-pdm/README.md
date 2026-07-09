# Digital Twin — Predictive Maintenance Demo

An interactive, customer-demo-friendly **digital twin** for a manufacturing asset
(a centrifugal pump). Click the asset, drive the vibration / temperature / flow
sliders, run **what-if scenarios**, and watch the **Health Index** and
**Remaining Useful Life (RUL)** update live against a baseline — in a fast 2D
view **and** a genuine **AWS IoT TwinMaker 3D scene**.

![stack](https://img.shields.io/badge/stack-React%20%7C%20Lambda%20%7C%20TwinMaker%20%7C%20Cognito%20%7C%20CDK-2dd4bf)

Two views, one model:
- **2D dashboard** (`index.html`) — self-contained, computes the model client-side.
- **3D scene** (`/3d`) — Vite app embedding AWS's `@iot-app-kit` **SceneViewer**,
  loading the real TwinMaker scene + `pump.glb` and recoloring tags live from the sliders.

---

## 1. The 2D dashboard

Self-contained single file — **no build step to view, no external requests**. Just open:

```
index.html      ←  double-click, or "Open with browser"
```

### What you can do
- **Click the asset** to inspect live telemetry.
- Drag **Vibration / Bearing Temp / Flow** sliders — the asset reacts (vibration
  ripples, heat glow, flow stream / cavitation) and everything recomputes live.
- Toggle **what-if scenarios**: `+20% Vibration`, `−15% Flow`, `+10°C Temp`,
  `Combined Stress` (stackable).
- Compare **Baseline vs Scenario** Health Index and RUL on the chart and KPI cards.
- The **explainable formula** is shown on screen with live substituted values.
- **Open 3D Scene** (header link) jumps to the TwinMaker 3D view.

### Editing it
The source is `dashboard/src/app.jsx`; `index.html` is a built artifact
(React + the compiled app inlined for a zero-dependency, any-network demo).

```bash
cd dashboard
npm install
npm run build        # compiles src/app.jsx  ->  ../index.html
```

---

## 2. The model (explainable on purpose)

Normalized stress per sensor, then a weighted health index and a linear
degradation projection to a failure threshold:

```
Sᵥ = clamp((vib  − 2.8) / (11.2 − 2.8))          # vibration stress 0..1
Sₜ = clamp((temp − 55)  / (105  − 55))            # temperature stress
S_f = clamp((100 − flow)/ (100  − 55))            # low-flow starvation stress

S   = 0.45·Sᵥ + 0.35·Sₜ + 0.20·S_f               # aggregate stress
HI  = 100 · (1 − S)                               # Health Index 0..100
rate = 0.5 + 4.5·S                                # HI lost per month
RUL  = (HI − 30) / rate                           # months until failure threshold
```

Same formula lives in three places (kept in sync): the 2D UI (`dashboard/src/app.jsx`),
the 3D UI (`viewer/src/App.jsx`), and the Lambda (`lambda/handler.py`).

---

## 3. The 3D TwinMaker scene (`viewer/`)

A Vite + React app that embeds AWS's `@iot-app-kit` **SceneViewer**. It:
1. gets temporary read-only AWS credentials from a **Cognito** identity pool
   (basic/classic flow — see note below),
2. calls the live TwinMaker **`GetScene`** API and loads `pump.glb` from S3,
3. feeds the slider values in as `dataStreams`, so the scene's **tag color rules**
   turn green → amber → red and the **text labels** show live values.

```bash
cd viewer
npm install
npm run build        # outputs viewer/dist/ (the CDK ships this to /3d)
```

The 3D model is generated procedurally (no external asset):
```bash
cd twinmaker
node generate-model.mjs   # -> twinmaker/pump.glb  (needs @gltf-transform/core)
```

> **Cognito flow note.** The viewer uses the **basic (classic)** auth flow
> (`GetId → GetOpenIdToken → AssumeRoleWithWebIdentity`), not
> `fromCognitoIdentityPool`. The *enhanced* flow vends credentials scoped by a
> session policy that excludes `iottwinmaker`, which silently blocks scene
> loading. `allowClassicFlow: true` is set on the identity pool in the CDK.

---

## 4. Deploy to AWS with CDK

Provisions everything serverless and low-cost:

| Resource | Purpose |
|---|---|
| **Lambda** `health-rul-api` (Python 3.12) | Computes Health Index + RUL |
| **HTTP API** (API Gateway v2) | `POST /health` → Lambda, CORS enabled |
| **IoT TwinMaker** workspace + component type + entity + **scene** | Digital twin data model + 3D scene |
| **Cognito** identity pool (unauthenticated) | Read-only browser creds for the 3D viewer |
| **S3 + CloudFront** | Hosts the 2D dashboard (`/`) and 3D viewer (`/3d`) over HTTPS |

### Prerequisites
- AWS CLI configured (`aws configure` / SSO profile) for the target account
- Node.js 18+ and AWS CDK v2 (`npm i -g aws-cdk`)
- Build the viewer first (`cd viewer && npm install && npm run build`) — the CDK
  ships `viewer/dist`.

### Steps
```bash
cd cdk
npm install
cdk bootstrap                 # once per account/region
cdk deploy                    # review the IAM/resource summary, then approve
```

Outputs printed on success:
- `DashboardUrl`      — 2D dashboard (CloudFront)
- `SceneViewerUrl`    — 3D TwinMaker scene (`/3d/index.html`)
- `ApiUrl`            — `POST` endpoint returning health + RUL JSON
- `TwinMakerWorkspace`, `SceneId`, `ViewerIdentityPoolId`, `AssetEntityId`, `Region`

Test the API:
```bash
curl -X POST "$ApiUrl" -H 'content-type: application/json' \
  -d '{"vibration":3.6,"temperature":63,"flow":96,"scenario":{"vibration_pct":0.20,"flow_pct":-0.15}}'
```

Tear down (avoid lingering cost):
```bash
cdk destroy
```

> On restricted-bootstrap accounts the stack uses `CliCredentialsStackSynthesizer`
> (deploys with the caller's own credentials) — see `cdk/bin/app.ts`.

---

## 5. Placeholders → production

| File | Demo role | Production source |
|---|---|---|
| `twinmaker/scene.json` | Real TwinMaker **scene** (model + tags + rules) | Edit live in **Scene Composer** |
| `twinmaker/pump.glb` | Procedurally-generated model | A CAD/scanned `.glb` of the real asset |
| `twinmaker/sensor-data.json` | Sample **sensor stream** | AWS IoT Core (MQTT) → Timestream / IoT SiteWise connector |
| `lambda/handler.py` | **Health/RUL API** | Same code, wired to real telemetry |
| Slider-driven `dataStreams` | Live values for the demo | A TwinMaker time-series data connector — **scene, rules, and UI stay the same** |

---

## Project layout
```
index.html                 # built 2D dashboard (self-contained) — shipped by CDK
dashboard/                 # source for index.html
  src/app.jsx              #   the React app
  src/index.template.html  #   HTML shell
  vendor/react*.js         #   pinned React UMD builds (inlined at build)
  build.mjs                #   compiles + inlines -> ../index.html
lambda/handler.py          # health-rul-api Lambda (mirrors the UI model)
twinmaker/
  generate-model.mjs       #   procedural pump .glb generator
  pump.glb                 #   the 3D model
  scene.json               #   TwinMaker scene: ModelRef + tags + rules + labels
  sensor-data.json         #   sample sensor stream
viewer/                    # Vite + @iot-app-kit SceneViewer (the /3d app)
  src/App.jsx
cdk/                       # AWS CDK app (TypeScript)
  bin/app.ts
  lib/digital-twin-stack.ts
```

### Cost note
Fully serverless: Lambda + HTTP API are pay-per-request (free tier covers a demo),
Cognito identity pools are free, S3/CloudFront are pennies, and a TwinMaker
workspace has no standing charge — you pay only per query. `cdk destroy` removes it all.
