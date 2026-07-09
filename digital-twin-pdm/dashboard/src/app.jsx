
const {useState, useMemo, useCallback} = React;

/* ============================================================================
   DIGITAL TWIN CONFIG  ── mirrors an AWS IoT TwinMaker "entity" + component
   In production these constants come from the TwinMaker entity properties and
   the Lambda data connector. See /twinmaker/scene.json and /lambda/handler.py.
============================================================================ */
const ASSET = {
  entityId: "PUMP-CP-4021",
  name: "Centrifugal Pump · Line 4",
  type: "AWS::IoTTwinMaker::Pump",
  site: "Houston · Bay 2",
};

// Sensor operating envelope (nominal .. danger). Drives normalized stress.
const SENSORS = {
  vibration:   {min:0.5, max:12,  nom:2.8, danger:11.2, unit:"mm/s", label:"Vibration (RMS)"},
  temperature: {min:30,  max:120, nom:55,  danger:105,  unit:"°C",   label:"Bearing Temp"},
  flow:        {min:40,  max:120, nom:100, danger:55,   unit:"%",    label:"Flow (of rated)"},
};

// Explainable model constants (shown on screen).
const W = {vib:0.45, temp:0.35, flow:0.20};   // health-index weights (sum=1)
const HI_FAIL = 30;                            // failure threshold on health index
const RATE_BASE = 0.5;                         // HI lost / month at zero stress
const RATE_STRESS = 4.5;                       // extra HI lost / month at full stress
const HORIZON = 48;                            // chart horizon (months)

const clamp = (x,a,b)=>Math.max(a,Math.min(b,x));

/* ---- Core model: sensors -> stress -> Health Index -> RUL ---------------- */
function computeModel(v,t,f){
  const sv = clamp((v - SENSORS.vibration.nom)/(SENSORS.vibration.danger - SENSORS.vibration.nom),0,1);
  const st = clamp((t - SENSORS.temperature.nom)/(SENSORS.temperature.danger - SENSORS.temperature.nom),0,1);
  // Low flow = starvation/cavitation risk -> stress rises as flow drops.
  const sf = clamp((SENSORS.flow.nom - f)/(SENSORS.flow.nom - SENSORS.flow.danger),0,1);

  const S  = W.vib*sv + W.temp*st + W.flow*sf;        // aggregate stress 0..1
  const HI = clamp(100*(1 - S),0,100);                // health index 0..100
  const rate = RATE_BASE + RATE_STRESS*S;             // degradation HI/month
  const rulMonths = HI > HI_FAIL ? (HI - HI_FAIL)/rate : 0;
  const rulDays = Math.round(rulMonths*30.44);
  return {sv,st,sf,S,HI,rate,rulMonths,rulDays};
}

// Project health index forward to build the degradation curve.
function project(m){
  const pts=[];
  for(let mo=0;mo<=HORIZON;mo++) pts.push({month:mo, hi:Math.max(0, m.HI - m.rate*mo)});
  return pts;
}

const statusOf = (hi)=>
  hi>=70 ? {t:"HEALTHY", c:"var(--green)"} :
  hi>=45 ? {t:"MONITOR", c:"var(--amber)"} :
  hi>=HI_FAIL ? {t:"DEGRADED", c:"#fb923c"} : {t:"CRITICAL", c:"var(--red)"};

/* stress -> severity color (green / amber / red) */
const sevColor = (s)=> s<0.34 ? '#22c55e' : s<0.67 ? '#f5b301' : '#ef4444';

/* A labelled sensor callout wired to a point on the asset. */
function SensorTag({x,y,tx,ty,label,value,color}){
  x=+x; y=+y; tx=+tx; ty=+ty; // coerce so x+26 adds, not string-concatenates
  return (
    <g>
      <line x1={x+55} y1={y+34} x2={tx} y2={ty} stroke={color} strokeWidth="1.4" strokeDasharray="3 3" opacity=".65"/>
      <circle cx={tx} cy={ty} r="4.5" fill={color}/>
      <circle cx={tx} cy={ty} r="4.5" fill="none" stroke={color} opacity=".6">
        <animate attributeName="r" values="4.5;11;4.5" dur="2s" repeatCount="indefinite"/>
        <animate attributeName="opacity" values=".6;0;.6" dur="2s" repeatCount="indefinite"/>
      </circle>
      <rect x={x} y={y} width="112" height="34" rx="8" fill="#0b1220f2" stroke={color} strokeWidth="1.3"/>
      <circle cx={x+14} cy={y+17} r="4.5" fill={color}/>
      <text x={x+26} y={y+13} fill="#8ea0b8" fontSize="8" fontWeight="700" letterSpacing="1.2">{label}</text>
      <text x={x+26} y={y+27} fill="#e8eef7" fontSize="12.5" fontWeight="700">{value}</text>
    </g>
  );
}

/* ===================== Live Asset Twin (reactive 2D) ===================== */
function AssetViewer({model, vib, selected, onSelect}){
  const st = statusOf(model.HI);
  const glow = st.c;

  // ---- Every sensor drives something you can see ----
  const ff        = clamp(vib.f/100, 0, 1.3);                                  // flow fraction
  const spinDur   = Math.max(0.45,(2.4 - ff*1.5)).toFixed(2)+'s';              // impeller speed  <- flow
  const shakeAmp  = (model.sv*3.2).toFixed(2);                                 // rig shake       <- vibration
  const shakeDur  = Math.max(0.09,(0.5 - model.sv*0.34)).toFixed(2)+'s';
  const ringDur   = Math.max(0.5,(1.5 - model.sv*0.85)).toFixed(2)+'s';        // vibration rings <- vibration
  const svColor   = sevColor(model.sv);
  const flowDur   = Math.max(0.35,(1.6 - ff*1.05)).toFixed(2)+'s';            // stream speed    <- flow
  const flowOpac  = (0.18 + ff*0.6).toFixed(2);
  const flowColor = model.sf<0.34 ? '#38bdf8' : model.sf<0.67 ? '#f5b301' : '#ef4444';
  const heatOpac  = model.st.toFixed(2);                                       // heat glow       <- temperature

  return (
    <div className="viewer" onClick={onSelect} title="Click the asset to inspect live telemetry">
      <div className="grid-floor"></div>
      <style>{`
        @keyframes rigShake{0%,100%{transform:translate(0,0)}
          25%{transform:translate(${shakeAmp}px,${(-shakeAmp*0.7)}px)}
          50%{transform:translate(${-shakeAmp*0.8}px,${shakeAmp*0.5}px)}
          75%{transform:translate(${shakeAmp*0.6}px,${shakeAmp*0.8}px)}}
        .rig{animation:rigShake ${shakeDur} infinite linear}
      `}</style>
      <svg viewBox="0 0 640 360" preserveAspectRatio="xMidYMid meet">
        <defs>
          <linearGradient id="steel" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#8ea6b8"/><stop offset=".5" stopColor="#4a5c6e"/><stop offset="1" stopColor="#2c3946"/>
          </linearGradient>
          <linearGradient id="steel2" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stopColor="#5b6f80"/><stop offset="1" stopColor="#324150"/>
          </linearGradient>
          <linearGradient id="motor" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#3a8f86"/><stop offset="1" stopColor="#1f4f4a"/>
          </linearGradient>
          <radialGradient id="halo" cx="50%" cy="50%" r="50%">
            <stop offset="0" stopColor={glow} stopOpacity=".55"/><stop offset="1" stopColor={glow} stopOpacity="0"/>
          </radialGradient>
          <radialGradient id="heat" cx="50%" cy="50%" r="50%">
            <stop offset="0" stopColor="#ff5a3c" stopOpacity=".9"/>
            <stop offset=".55" stopColor="#f5b301" stopOpacity=".35"/>
            <stop offset="1" stopColor="#f5b301" stopOpacity="0"/>
          </radialGradient>
          <filter id="sh"><feDropShadow dx="0" dy="10" stdDeviation="10" floodColor="#000" floodOpacity=".45"/></filter>
        </defs>

        {/* status halo (color = overall health) */}
        <ellipse cx="300" cy="300" rx="240" ry="34" fill="url(#halo)"/>
        <ellipse cx="300" cy="300" rx="215" ry="26" fill="#000" opacity=".28"/>

        <g className="rig" filter="url(#sh)">
          {/* baseplate */}
          <path d="M90 300 L560 300 L540 320 L70 320 Z" fill="url(#steel2)"/>
          <rect x="88" y="286" width="440" height="16" rx="3" fill="#2b3846"/>

          {/* pipes */}
          <rect x="40" y="238" width="110" height="26" rx="6" fill="url(#steel)"/>
          <rect x="150" y="140" width="26" height="106" rx="6" fill="url(#steel)"/>
          <circle cx="163" cy="140" r="20" fill="url(#steel)" stroke="#22303c" strokeWidth="3"/>

          {/* ---- FLOW stream (speed/brightness <- flow) ---- */}
          <path d="M46 251 H150" fill="none" stroke={flowColor} strokeWidth="7" strokeLinecap="round"
                strokeDasharray="2 15" opacity={flowOpac}>
            <animate attributeName="stroke-dashoffset" values="34;0" dur={flowDur} repeatCount="indefinite"/>
          </path>
          <path d="M163 244 V150" fill="none" stroke={flowColor} strokeWidth="7" strokeLinecap="round"
                strokeDasharray="2 15" opacity={flowOpac}>
            <animate attributeName="stroke-dashoffset" values="34;0" dur={flowDur} repeatCount="indefinite"/>
          </path>

          {/* ---- CAVITATION bubbles when flow is starved (flow stress high) ---- */}
          {model.sf>0.35 && [0,1,2,3].map(i=>(
            <circle key={i} cx={178+i*4} cy="240" r="2.6" fill="#bfe6ff">
              <animate attributeName="cy" values="242;206" dur="0.9s" begin={`${i*0.22}s`} repeatCount="indefinite"/>
              <animate attributeName="opacity" values=".85;0" dur="0.9s" begin={`${i*0.22}s`} repeatCount="indefinite"/>
            </circle>
          ))}

          {/* pump volute (casing) */}
          <circle cx="240" cy="232" r="66" fill="url(#steel)" stroke="#22303c" strokeWidth="4"/>
          <circle cx="240" cy="232" r="52" fill="#141d27" stroke="#33424f" strokeWidth="2"/>

          {/* spinning impeller — rotates about the hub (speed <- flow) */}
          <g transform="translate(240 232)">
            <g>
              <animateTransform attributeName="transform" attributeType="XML" type="rotate"
                                from="0" to="360" dur={spinDur} repeatCount="indefinite"/>
              {[0,45,90,135,180,225,270,315].map(a=>(
                <path key={a} d="M0 0 Q 22 -11 46 -3 Q 24 3 0 0 Z" fill="#66809440"
                      stroke="#7d94a6" strokeWidth="1" transform={`rotate(${a})`}/>
              ))}
              <circle r="10" fill="#8ea6b8" stroke="#5a6f80" strokeWidth="2"/>
              <circle r="3.5" fill="#2c3946"/>
            </g>
          </g>
          {/* casing bolts */}
          {[0,45,90,135,180,225,270,315].map(a=>{
            const r=60, x=240+r*Math.cos(a*Math.PI/180), y=232+r*Math.sin(a*Math.PI/180);
            return <circle key={a} cx={x} cy={y} r="3.2" fill="#26333f"/>;
          })}

          {/* bearing housing (vibration is measured here) */}
          <rect x="300" y="214" width="34" height="36" rx="4" fill="#3a4855" stroke="#202c38" strokeWidth="2"/>
          <rect x="306" y="221" width="22" height="22" rx="3" fill="#26333f"/>

          {/* ---- VIBRATION ripples at the bearing (rate/color <- vibration) ---- */}
          {model.sv>0.03 && [0,1,2].map(i=>(
            <circle key={i} cx="317" cy="232" r="16" fill="none" stroke={svColor} strokeWidth="2.2">
              <animate attributeName="r" values="16;46" dur={ringDur} begin={`${(i*parseFloat(ringDur)/3).toFixed(2)}s`} repeatCount="indefinite"/>
              <animate attributeName="opacity" values={`${(0.15+model.sv*0.55).toFixed(2)};0`} dur={ringDur} begin={`${(i*parseFloat(ringDur)/3).toFixed(2)}s`} repeatCount="indefinite"/>
            </circle>
          ))}

          {/* motor */}
          <rect x="334" y="196" width="150" height="72" rx="14" fill="url(#motor)" stroke="#173b37" strokeWidth="3"/>
          {[...Array(9)].map((_,i)=>(
            <rect key={i} x={348+i*15} y="200" width="5" height="64" rx="2" fill="#12332f" opacity=".7"/>
          ))}
          <rect x="474" y="206" width="20" height="52" rx="6" fill="#173b37"/>

          {/* ---- HEAT glow across motor + bearing (opacity <- temperature) ---- */}
          <ellipse cx="400" cy="232" rx="120" ry="62" fill="url(#heat)" opacity={heatOpac} style={{pointerEvents:'none'}}/>
          {model.st>0.45 && [0,1,2].map(i=>(
            <path key={i} d={`M${372+i*24} 196 q 6 -12 0 -22 q -6 -10 0 -20`} fill="none" stroke="#ff7a4d"
                  strokeWidth="1.6" opacity="0">
              <animate attributeName="opacity" values={`0;${(model.st*0.7).toFixed(2)};0`} dur="1.6s" begin={`${i*0.4}s`} repeatCount="indefinite"/>
              <animate attributeName="transform" attributeType="XML" type="translate" values="0 0; 0 -14" dur="1.6s" begin={`${i*0.4}s`} repeatCount="indefinite"/>
            </path>
          ))}

          {/* selection outline */}
          {selected && <rect x="34" y="120" width="470" height="196" rx="12" fill="none" stroke={glow} strokeWidth="1.5" strokeDasharray="6 5" opacity=".7"/>}
        </g>

        {/* ---- Sensor callouts wired to monitored components ---- */}
        <SensorTag x="118" y="52" tx="163" ty="150" label="FLOW"      value={`${vib.f.toFixed(0)} ${SENSORS.flow.unit}`}        color={flowColor}/>
        <SensorTag x="270" y="34" tx="317" ty="216" label="VIBRATION" value={`${vib.v.toFixed(1)} ${SENSORS.vibration.unit}`}   color={svColor}/>
        <SensorTag x="440" y="52" tx="410" ty="198" label="BEARING TEMP" value={`${vib.t.toFixed(0)} ${SENSORS.temperature.unit}`} color={sevColor(model.st)}/>
      </svg>

      <div className="statuschip" style={{color:st.c}}>
        <span className="dot pulse" style={{background:st.c,boxShadow:`0 0 0 4px ${st.c}22`}}></span>
        {st.t} · HI {Math.round(model.HI)}
      </div>

      {selected &&
        <div className="inspector">
          <h4>🛰 {ASSET.entityId}</h4>
          <div className="r"><span>Component</span><b>Impeller / Bearing</b></div>
          <div className="r"><span>Vibration</span><b style={{color:svColor}}>{vib.v.toFixed(1)} {SENSORS.vibration.unit}</b></div>
          <div className="r"><span>Bearing Temp</span><b style={{color:sevColor(model.st)}}>{vib.t.toFixed(0)} {SENSORS.temperature.unit}</b></div>
          <div className="r"><span>Flow</span><b style={{color:flowColor}}>{vib.f.toFixed(0)} {SENSORS.flow.unit}</b></div>
          <div className="r"><span>Health Index</span><b style={{color:st.c}}>{Math.round(model.HI)}/100</b></div>
        </div>}

      <div className="hint">🖱 Click asset to inspect · TwinMaker entity <b style={{color:'#9fb3c8'}}>{ASSET.entityId}</b></div>
    </div>
  );
}

/* ============================= Slider ==================================== */
function Slider({cfg,value,onChange,scenarioValue}){
  const pct = (value-cfg.min)/(cfg.max-cfg.min)*100;
  const scnPct = scenarioValue!=null ? (scenarioValue-cfg.min)/(cfg.max-cfg.min)*100 : null;
  return (
    <div className="slider">
      <div className="lab">
        <span>{cfg.label}</span>
        <span className="val"><b>{value.toFixed(cfg.unit==='mm/s'?1:0)}</b> <span className="unit">{cfg.unit}</span></span>
      </div>
      <div style={{position:'relative'}}>
        <input type="range" min={cfg.min} max={cfg.max} step={cfg.unit==='mm/s'?0.1:1}
          value={value} onChange={e=>onChange(parseFloat(e.target.value))}
          style={{background:`linear-gradient(90deg,var(--accent) ${pct}%,#22303c ${pct}%)`}}/>
        {scnPct!=null && Math.abs(scnPct-pct)>0.5 &&
          <div title="scenario value" style={{position:'absolute',top:-3,left:`calc(${scnPct}% - 6px)`,
            width:12,height:12,borderRadius:'50%',background:'var(--amber)',border:'2px solid #0b1017',pointerEvents:'none'}}/>}
      </div>
      <div className="rng-meta"><span>nominal {cfg.nom}{cfg.unit}</span><span>danger {cfg.danger}{cfg.unit}</span></div>
    </div>
  );
}

/* =========================== Degradation Chart =========================== */
function Chart({base, scn}){
  const W_=560, H_=250, pad={l:38,r:14,t:14,b:26};
  const iw=W_-pad.l-pad.r, ih=H_-pad.t-pad.b;
  const x=(mo)=>pad.l + mo/HORIZON*iw;
  const y=(hi)=>pad.t + (1-hi/100)*ih;
  const baseP = project(base), scnP = project(scn);
  const line = (pts)=>pts.map((p,i)=>`${i?'L':'M'}${x(p.month).toFixed(1)} ${y(p.hi).toFixed(1)}`).join(' ');
  const rulX = (m)=>x(Math.min(HORIZON,m.rulMonths));

  return (
    <div>
      <svg viewBox={`0 0 ${W_} ${H_}`} style={{width:'100%'}}>
        {/* grid + y labels */}
        {[0,25,50,75,100].map(v=>(
          <g key={v}>
            <line x1={pad.l} x2={W_-pad.r} y1={y(v)} y2={y(v)} stroke="#1c2836" strokeWidth="1"/>
            <text x={pad.l-8} y={y(v)+4} fill="#5c6f88" fontSize="10" textAnchor="end">{v}</text>
          </g>
        ))}
        {/* x labels */}
        {[0,12,24,36,48].map(mo=>(
          <text key={mo} x={x(mo)} y={H_-8} fill="#5c6f88" fontSize="10" textAnchor="middle">{mo}mo</text>
        ))}
        {/* failure threshold */}
        <line x1={pad.l} x2={W_-pad.r} y1={y(HI_FAIL)} y2={y(HI_FAIL)} stroke="var(--red)" strokeDasharray="5 4" strokeWidth="1.2" opacity=".8"/>
        <text x={W_-pad.r} y={y(HI_FAIL)-5} fill="var(--red)" fontSize="10" textAnchor="end">failure threshold (HI {HI_FAIL})</text>

        {/* scenario curve */}
        <path d={line(scnP)} fill="none" stroke="var(--amber)" strokeWidth="2.4" strokeDasharray="6 4"/>
        {/* baseline curve */}
        <path d={line(baseP)} fill="none" stroke="var(--accent)" strokeWidth="2.6"/>

        {/* RUL markers */}
        {base.rulMonths>0 && base.rulMonths<=HORIZON &&
          <line x1={rulX(base)} x2={rulX(base)} y1={y(HI_FAIL)} y2={pad.t+ih} stroke="var(--accent)" strokeWidth="1" opacity=".5"/>}
        {scn.rulMonths>0 && scn.rulMonths<=HORIZON &&
          <line x1={rulX(scn)} x2={rulX(scn)} y1={y(HI_FAIL)} y2={pad.t+ih} stroke="var(--amber)" strokeWidth="1" opacity=".5"/>}
        <circle cx={rulX(base)} cy={y(HI_FAIL)} r="4" fill="var(--accent)"/>
        <circle cx={rulX(scn)} cy={y(HI_FAIL)} r="4" fill="var(--amber)"/>
      </svg>
      <div className="legend">
        <span><i style={{background:'var(--accent)'}}></i>Baseline (current sensors)</span>
        <span><i style={{background:'var(--amber)',height:'0'}}></i><span style={{borderBottom:'2px dashed var(--amber)',display:'inline-block',width:14,marginRight:7,verticalAlign:'middle'}}></span>What-if scenario</span>
      </div>
      <div className="chart-tip">Curves project health index at the current degradation rate until the failure threshold. The crossing point is the Remaining Useful Life (RUL).</div>
    </div>
  );
}

/* ============================ What-if scenarios ========================== */
const SCENARIOS = [
  {id:'vib20',  label:'+20% Vibration',  sub:'bearing wear onset', apply:s=>({...s,v:s.v*1.2})},
  {id:'flow',   label:'−15% Flow',       sub:'valve throttling',   apply:s=>({...s,f:s.f*0.85})},
  {id:'temp',   label:'+10°C Temp',      sub:'cooling loss',       apply:s=>({...s,t:s.t+10})},
  {id:'combo',  label:'Combined Stress', sub:'worst-case duty',    apply:s=>({v:s.v*1.25,t:s.t+12,f:s.f*0.8})},
];

/* ================================ APP ==================================== */
function App(){
  const [v,setV] = useState(3.6);
  const [t,setT] = useState(63);
  const [f,setF] = useState(96);
  const [selected,setSelected] = useState(true);
  const [active,setActive] = useState([]); // active scenario ids

  const baseInputs = {v,t,f};
  const scnInputs = useMemo(()=>{
    let s = {v,t,f};
    SCENARIOS.filter(x=>active.includes(x.id)).forEach(x=>{ s = x.apply(s); });
    return {
      v:clamp(s.v,SENSORS.vibration.min,SENSORS.vibration.max),
      t:clamp(s.t,SENSORS.temperature.min,SENSORS.temperature.max),
      f:clamp(s.f,SENSORS.flow.min,SENSORS.flow.max),
    };
  },[v,t,f,active]);

  const base = useMemo(()=>computeModel(v,t,f),[v,t,f]);
  const scn  = useMemo(()=>computeModel(scnInputs.v,scnInputs.t,scnInputs.f),[scnInputs]);

  const toggle = useCallback(id=>setActive(a=>a.includes(id)?a.filter(x=>x!==id):[...a,id]),[]);

  const dHI = Math.round(scn.HI - base.HI);
  const dRUL = scn.rulDays - base.rulDays;
  const st = statusOf(base.HI);

  return (
    <div className="wrap">
      {/* Top bar */}
      <div className="topbar">
        <div className="brand">
          <div className="logo">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2"/>
            </svg>
          </div>
          <div className="title">
            <h1>Predictive Maintenance · Digital Twin</h1>
            <p>{ASSET.name} &nbsp;·&nbsp; {ASSET.site}</p>
          </div>
        </div>
        <div className="spacer"></div>
        <span className="badge"><span className="dot pulse"></span>Live telemetry</span>
        <span className="badge">λ <b>Lambda: health-rul-api</b></span>
        <a className="badge" href="3d/index.html"
           style={{textDecoration:'none',borderColor:'var(--accent)',color:'var(--ink)',cursor:'pointer'}}>
          🧊 <b>Open 3D Scene</b> <span style={{color:'var(--muted)',fontWeight:400}}>· TwinMaker</span>
        </a>
      </div>

      {/* Main grid */}
      <div className="grid">
        {/* LEFT column */}
        <div className="col">
          <div className="card">
            <h2>◆ Live Asset Twin <span style={{color:'var(--faint)',textTransform:'none',letterSpacing:0,fontWeight:400}}>— reacts to sensor inputs · 2D stand-in for TwinMaker 3D scene</span></h2>
            <div className="body">
              <AssetViewer model={base} vib={baseInputs} selected={selected} onSelect={()=>setSelected(s=>!s)}/>
            </div>
          </div>

          <div className="card">
            <h2>◆ Degradation Forecast — Baseline vs Scenario</h2>
            <div className="body" style={{paddingBottom:6}}>
              <Chart base={base} scn={scn}/>
            </div>
          </div>
        </div>

        {/* RIGHT column */}
        <div className="col">
          {/* KPIs */}
          <div className="card"><div className="body">
            <div className="kpis">
              <div className="kpi">
                <div className="k"><span>Health Index</span><span className="tag" style={{background:st.c+'22',color:st.c}}>{st.t}</span></div>
                <div className="v" style={{color:st.c}}>{Math.round(base.HI)}<small>/100</small></div>
                <div className="delta" style={{color:dHI<0?'var(--amber)':'var(--muted)'}}>{dHI<0?`▼ ${dHI} in scenario`:dHI>0?`▲ +${dHI}`:'no scenario change'}</div>
              </div>
              <div className="kpi">
                <div className="k"><span>Remaining Life</span></div>
                <div className="v">{base.rulDays.toLocaleString()}<small> days</small></div>
                <div className="delta" style={{color:dRUL<0?'var(--red)':'var(--green)'}}>
                  {dRUL===0?'no scenario change':`${dRUL<0?'▼':'▲'} ${Math.abs(dRUL).toLocaleString()} d → ${scn.rulDays.toLocaleString()} d`}
                </div>
              </div>
            </div>
          </div></div>

          {/* Controls */}
          <div className="card">
            <h2>◆ Sensor Inputs</h2>
            <div className="body">
              <Slider cfg={SENSORS.vibration}   value={v} onChange={setV} scenarioValue={scnInputs.v}/>
              <Slider cfg={SENSORS.temperature} value={t} onChange={setT} scenarioValue={scnInputs.t}/>
              <Slider cfg={SENSORS.flow}         value={f} onChange={setF} scenarioValue={scnInputs.f}/>
            </div>
          </div>

          {/* What-if */}
          <div className="card">
            <h2>◆ What-If Scenarios</h2>
            <div className="body">
              <div className="whatif">
                {SCENARIOS.map(s=>(
                  <button key={s.id} className={active.includes(s.id)?'on':''} onClick={()=>toggle(s.id)}>
                    {s.label}<small>{s.sub}</small>
                  </button>
                ))}
                {active.length>0 &&
                  <button className="reset" onClick={()=>setActive([])}>↺ Clear scenarios</button>}
              </div>
            </div>
          </div>

          {/* Formula */}
          <div className="card">
            <h2>◆ Explainable Model</h2>
            <div className="body">
              <div className="formula">
                <div><span className="c"># normalized stress per sensor (0..1)</span></div>
                <div>Sᵥ = clamp((vib − <span className="n">{SENSORS.vibration.nom}</span>) / (<span className="n">{SENSORS.vibration.danger}</span> − <span className="n">{SENSORS.vibration.nom}</span>))</div>
                <div>Sₜ = clamp((temp − <span className="n">{SENSORS.temperature.nom}</span>) / (<span className="n">{SENSORS.temperature.danger}</span> − <span className="n">{SENSORS.temperature.nom}</span>))</div>
                <div>S_f = clamp((<span className="n">{SENSORS.flow.nom}</span> − flow) / (<span className="n">{SENSORS.flow.nom}</span> − <span className="n">{SENSORS.flow.danger}</span>))</div>
                <div style={{marginTop:8}}><span className="c"># weighted aggregate stress</span></div>
                <div>S = <span className="n">{W.vib}</span>·Sᵥ <span className="op">+</span> <span className="n">{W.temp}</span>·Sₜ <span className="op">+</span> <span className="n">{W.flow}</span>·S_f</div>
                <div style={{marginTop:8}}><span className="c"># health index &amp; remaining useful life</span></div>
                <div><span className="hl">HI</span> = 100 · (1 − S)</div>
                <div>rate = <span className="n">{RATE_BASE}</span> <span className="op">+</span> <span className="n">{RATE_STRESS}</span>·S &nbsp;<span className="c">HI/month</span></div>
                <div><span className="hl">RUL</span> = (HI − <span className="n">{HI_FAIL}</span>) / rate</div>
              </div>

              <div className="subst">
                <div className="row"><span>Sᵥ vibration</span><b>{base.sv.toFixed(2)}</b></div>
                <div className="row"><span>Sₜ temp</span><b>{base.st.toFixed(2)}</b></div>
                <div className="row"><span>S_f flow</span><b>{base.sf.toFixed(2)}</b></div>
                <div className="row"><span>S aggregate</span><b>{base.S.toFixed(3)}</b></div>
                <div className="row"><span>Health Index</span><b style={{color:st.c}}>{base.HI.toFixed(1)}</b></div>
                <div className="row"><span>Degradation rate</span><b>{base.rate.toFixed(2)} /mo</b></div>
                <div className="row"><span>RUL (months)</span><b>{base.rulMonths.toFixed(1)}</b></div>
                <div className="row"><span>RUL (days)</span><b>{base.rulDays.toLocaleString()}</b></div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="footnote">
        Demo architecture · Sensors → AWS IoT Core → <code className="k">Lambda: health-rul-api</code> → IoT TwinMaker entity <code className="k">{ASSET.entityId}</code> → this dashboard.<br/>
        Model constants, TwinMaker scene, and sensor streams are placeholders — see <code className="k">/lambda/handler.py</code>, <code className="k">/twinmaker/scene.json</code>, <code className="k">/twinmaker/sensor-data.json</code>.
      </div>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById('root')).render(<App/>);
  