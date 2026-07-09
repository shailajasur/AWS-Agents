import React, { useEffect, useMemo, useState } from 'react';
import { SceneViewer } from '@iot-app-kit/scene-composer';
import { initialize, toDataStreamId } from '@iot-app-kit/source-iottwinmaker';
import { CognitoIdentityClient, GetIdCommand, GetOpenIdTokenCommand } from '@aws-sdk/client-cognito-identity';
import { STSClient, AssumeRoleWithWebIdentityCommand } from '@aws-sdk/client-sts';

/* Cognito BASIC (classic) auth flow credential provider.
 * GetId -> GetOpenIdToken -> AssumeRoleWithWebIdentity. This yields the role's
 * full permissions (the enhanced flow scopes creds with a session policy that
 * blocks iottwinmaker). All three calls are unauthenticated. Result is cached
 * until ~1 min before expiry. */
function basicFlowCredentials(cfg) {
  const cognito = new CognitoIdentityClient({ region: cfg.region });
  const sts = new STSClient({ region: cfg.region });
  let cached = null;
  return async () => {
    if (cached && cached.expiration && cached.expiration.getTime() - Date.now() > 60000) return cached;
    const { IdentityId } = await cognito.send(new GetIdCommand({ IdentityPoolId: cfg.identityPoolId }));
    const { Token } = await cognito.send(new GetOpenIdTokenCommand({ IdentityId }));
    const { Credentials } = await sts.send(new AssumeRoleWithWebIdentityCommand({
      RoleArn: cfg.roleArn, RoleSessionName: 'twin-viewer', WebIdentityToken: Token,
    }));
    cached = {
      accessKeyId: Credentials.AccessKeyId,
      secretAccessKey: Credentials.SecretAccessKey,
      sessionToken: Credentials.SessionToken,
      expiration: Credentials.Expiration,
    };
    return cached;
  };
}

/* ------- Model: identical formula to the 2D dashboard + Lambda ------- */
const SENSORS = {
  vibration:   { min: 0.5, max: 12,  nom: 2.8, danger: 11.2, unit: 'mm/s', label: 'Vibration' },
  temperature: { min: 30,  max: 120, nom: 55,  danger: 105,  unit: '°C',   label: 'Bearing Temp' },
  flow:        { min: 40,  max: 120, nom: 100, danger: 55,   unit: '%',    label: 'Flow' },
};
const W = { vib: 0.45, temp: 0.35, flow: 0.20 };
const HI_FAIL = 30, RATE_BASE = 0.5, RATE_STRESS = 4.5;
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
function compute(v, t, f) {
  const sv = clamp((v - 2.8) / (11.2 - 2.8), 0, 1);
  const st = clamp((t - 55) / (105 - 55), 0, 1);
  const sf = clamp((100 - f) / (100 - 55), 0, 1);
  const S = W.vib * sv + W.temp * st + W.flow * sf;
  const HI = clamp(100 * (1 - S), 0, 100);
  const rate = RATE_BASE + RATE_STRESS * S;
  const rulDays = Math.round((HI > HI_FAIL ? (HI - HI_FAIL) / rate : 0) * 30.44);
  return { sv, st, sf, S, HI, rate, rulDays };
}
const statusOf = (hi) =>
  hi >= 70 ? { t: 'HEALTHY', c: '#22c55e' } :
  hi >= 45 ? { t: 'MONITOR', c: '#f5b301' } :
  hi >= HI_FAIL ? { t: 'DEGRADED', c: '#fb923c' } : { t: 'CRITICAL', c: '#ef4444' };

const SCENARIOS = [
  { id: 'vib20', label: '+20% Vibration', apply: s => ({ ...s, v: s.v * 1.2 }) },
  { id: 'flow',  label: '−15% Flow',      apply: s => ({ ...s, f: s.f * 0.85 }) },
  { id: 'temp',  label: '+10°C Temp',     apply: s => ({ ...s, t: s.t + 10 }) },
  { id: 'combo', label: 'Combined',       apply: s => ({ v: s.v * 1.25, t: s.t + 12, f: s.f * 0.8 }) },
];

export default function App() {
  const [cfg, setCfg] = useState(null);
  const [err, setErr] = useState(null);
  const [v, setV] = useState(3.6), [t, setT] = useState(63), [f, setF] = useState(96);
  const [active, setActive] = useState([]);

  useEffect(() => {
    fetch('config.json').then(r => r.json()).then(setCfg).catch(e => setErr('config.json: ' + e));
  }, []);

  const sceneLoader = useMemo(() => {
    if (!cfg) return null;
    try {
      const awsCredentials = basicFlowCredentials(cfg);
      const { s3SceneLoader } = initialize(cfg.workspaceId, { awsCredentials, awsRegion: cfg.region });
      return s3SceneLoader(cfg.sceneId);
    } catch (e) { setErr('init: ' + e); return null; }
  }, [cfg]);

  // Apply any active what-if scenarios on top of the baseline slider values.
  const eff = useMemo(() => {
    let s = { v, t, f };
    SCENARIOS.filter(x => active.includes(x.id)).forEach(x => { s = x.apply(s); });
    return {
      v: clamp(s.v, SENSORS.vibration.min, SENSORS.vibration.max),
      t: clamp(s.t, SENSORS.temperature.min, SENSORS.temperature.max),
      f: clamp(s.f, SENSORS.flow.min, SENSORS.flow.max),
    };
  }, [v, t, f, active]);

  const m = compute(eff.v, eff.t, eff.f);
  const st = statusOf(m.HI);

  // Feed the slider values straight into the SceneViewer as data streams whose
  // ids match the scene tag bindings -> the 3D tags recolor live via scene rules.
  const dataStreams = useMemo(() => {
    if (!cfg) return [];
    const now = Date.now();
    // scene-composer matches a stream to a tag by meta.entityId + meta.componentName
    // and names the value field meta.propertyName (the rule-expression variable).
    const mk = (propertyName, y) => ({
      id: toDataStreamId({ workspaceId: cfg.workspaceId, entityId: cfg.entityId, componentName: cfg.componentName, propertyName }),
      meta: { entityId: cfg.entityId, componentName: cfg.componentName, propertyName },
      name: propertyName, dataType: 'NUMBER', resolution: 0,
      data: [{ x: now, y: Math.round(y * 10) / 10 }],
    });
    return [mk('vibration', eff.v), mk('temperature', eff.t), mk('flow', eff.f)];
  }, [cfg, eff.v, eff.t, eff.f]);

  const viewport = useMemo(() => ({ start: new Date(Date.now() - 60000), end: new Date(Date.now() + 60000) }),
    [eff.v, eff.t, eff.f]);

  if (err) return <Center><b style={{ color: '#ef4444' }}>Error</b><div style={{ color: '#8ea0b8', marginTop: 8 }}>{err}</div></Center>;
  if (!cfg || !sceneLoader) return <Center><Spinner />Loading TwinMaker scene…</Center>;

  const toggle = id => setActive(a => a.includes(id) ? a.filter(x => x !== id) : [...a, id]);

  return (
    <div style={{ position: 'relative', height: '100vh', width: '100vw', overflow: 'hidden', background: '#0b1017' }}>
      <SceneViewer sceneLoader={sceneLoader} dataStreams={dataStreams} viewport={viewport} />

      {/* ---- HUD overlay ---- */}
      <div style={hud.bar}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={hud.logo}>◆</div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 14 }}>TwinMaker 3D · Centrifugal Pump</div>
            <div style={{ fontSize: 11, color: '#8ea0b8' }}>Scene <b style={{ color: '#9fb3c8' }}>{cfg.sceneId}</b> · Entity {cfg.entityId} · live from AWS IoT TwinMaker</div>
          </div>
        </div>
        <a href="../index.html" style={hud.link}>← 2D dashboard</a>
      </div>

      <div style={hud.panel}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <span style={{ fontSize: 11, letterSpacing: 1.4, color: '#8ea0b8', fontWeight: 700 }}>SENSOR INPUTS</span>
          <span style={{ fontSize: 11, fontWeight: 700, padding: '3px 9px', borderRadius: 6, background: st.c + '22', color: st.c }}>{st.t}</span>
        </div>

        <Slider cfg={SENSORS.vibration} value={v} on={setV} eff={eff.v} />
        <Slider cfg={SENSORS.temperature} value={t} on={setT} eff={eff.t} />
        <Slider cfg={SENSORS.flow} value={f} on={setF} eff={eff.f} />

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, margin: '6px 0 12px' }}>
          {SCENARIOS.map(s => (
            <button key={s.id} onClick={() => toggle(s.id)}
              style={{ ...hud.btn, ...(active.includes(s.id) ? hud.btnOn : {}) }}>{s.label}</button>
          ))}
        </div>

        <div style={{ display: 'flex', gap: 10 }}>
          <Kpi label="HEALTH INDEX" value={Math.round(m.HI)} sub="/100" color={st.c} />
          <Kpi label="REMAINING LIFE" value={m.rulDays.toLocaleString()} sub="days" color="#e8eef7" />
        </div>

        <div style={{ marginTop: 12, fontSize: 10.5, color: '#5c6f88', lineHeight: 1.7 }}>
          3D tags recolor by scene rules:&nbsp;
          <span style={{ color: '#22c55e' }}>● ok</span>&nbsp;
          <span style={{ color: '#f5b301' }}>● warn</span>&nbsp;
          <span style={{ color: '#ef4444' }}>● alarm</span>.<br />
          Values stream into TwinMaker bindings live.
        </div>
      </div>
    </div>
  );
}

function Slider({ cfg, value, on, eff }) {
  const pct = (value - cfg.min) / (cfg.max - cfg.min) * 100;
  return (
    <div style={{ marginBottom: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, marginBottom: 6 }}>
        <span style={{ fontWeight: 600 }}>{cfg.label}</span>
        <span><b style={{ fontSize: 14 }}>{value.toFixed(cfg.unit === 'mm/s' ? 1 : 0)}</b> <span style={{ color: '#8ea0b8', fontSize: 11 }}>{cfg.unit}</span></span>
      </div>
      <input type="range" min={cfg.min} max={cfg.max} step={cfg.unit === 'mm/s' ? 0.1 : 1}
        value={value} onChange={e => on(parseFloat(e.target.value))}
        style={{ width: '100%', accentColor: '#2dd4bf' }} />
      {Math.abs(eff - value) > 0.5 &&
        <div style={{ fontSize: 10, color: '#f5b301', marginTop: 2 }}>scenario → {eff.toFixed(cfg.unit === 'mm/s' ? 1 : 0)} {cfg.unit}</div>}
    </div>
  );
}
const Kpi = ({ label, value, sub, color }) => (
  <div style={{ flex: 1, background: '#0f1620', border: '1px solid #1e2a3a', borderRadius: 10, padding: 11 }}>
    <div style={{ fontSize: 9.5, letterSpacing: 1, color: '#8ea0b8', fontWeight: 700 }}>{label}</div>
    <div style={{ fontSize: 26, fontWeight: 700, color, lineHeight: 1.2 }}>{value}<span style={{ fontSize: 12, color: '#8ea0b8' }}> {sub}</span></div>
  </div>
);
const Center = ({ children }) => (
  <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: '#e8eef7', fontFamily: 'Segoe UI' }}>{children}</div>
);
const Spinner = () => (
  <div style={{ width: 34, height: 34, border: '3px solid #1e2a3a', borderTopColor: '#2dd4bf', borderRadius: '50%', marginBottom: 14, animation: 'spin 0.8s linear infinite' }}>
    <style>{'@keyframes spin{to{transform:rotate(360deg)}}'}</style>
  </div>
);

const hud = {
  bar: { position: 'absolute', top: 0, left: 0, right: 0, display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '14px 18px', color: '#e8eef7', background: 'linear-gradient(#0b1017cc,#0b101700)', pointerEvents: 'none' },
  logo: { width: 34, height: 34, borderRadius: 9, display: 'grid', placeItems: 'center', background: 'linear-gradient(135deg,#2dd4bf,#38bdf8)', color: '#04121a', fontWeight: 900 },
  link: { color: '#8ea0b8', fontSize: 12, textDecoration: 'none', border: '1px solid #1e2a3a', padding: '6px 12px', borderRadius: 8, background: '#0f1620', pointerEvents: 'auto' },
  panel: { position: 'absolute', top: 70, right: 18, width: 290, background: '#121a26ee', border: '1px solid #1e2a3a', borderRadius: 14, padding: 16, color: '#e8eef7', backdropFilter: 'blur(6px)', boxShadow: '0 10px 30px rgba(0,0,0,.4)' },
  btn: { font: 'inherit', fontSize: 12, fontWeight: 600, color: '#e8eef7', cursor: 'pointer', background: '#0f1620', border: '1px solid #1e2a3a', borderRadius: 9, padding: '9px 8px' },
  btnOn: { borderColor: '#2dd4bf', background: '#0f2a2a', boxShadow: '0 0 0 1px #2dd4bf inset' },
};
