/**
 * Procedurally generates a simple centrifugal-pump .glb for the TwinMaker scene.
 * Named nodes (Volute, Impeller, MotorBody, BearingHousing, SuctionPipe,
 * DischargePipe, Baseplate) let the TwinMaker scene attach tags / color rules.
 *
 *   node twinmaker/generate-model.mjs  ->  twinmaker/pump.glb
 */
import { Document, NodeIO } from '@gltf-transform/core';
import { writeFileSync } from 'node:fs';

/* ---------- tiny geometry helpers (positions + normals + indices) ---------- */
function box(cx, cy, cz, sx, sy, sz) {
  const x = sx / 2, y = sy / 2, z = sz / 2;
  const faces = [
    { n: [0, 0, 1],  v: [[-x,-y,z],[x,-y,z],[x,y,z],[-x,y,z]] },
    { n: [0, 0,-1],  v: [[x,-y,-z],[-x,-y,-z],[-x,y,-z],[x,y,-z]] },
    { n: [1, 0, 0],  v: [[x,-y,z],[x,-y,-z],[x,y,-z],[x,y,z]] },
    { n: [-1,0, 0],  v: [[-x,-y,-z],[-x,-y,z],[-x,y,z],[-x,y,-z]] },
    { n: [0, 1, 0],  v: [[-x,y,z],[x,y,z],[x,y,-z],[-x,y,-z]] },
    { n: [0,-1, 0],  v: [[-x,-y,-z],[x,-y,-z],[x,-y,z],[-x,-y,z]] },
  ];
  const P = [], N = [], I = [];
  for (const f of faces) {
    const base = P.length / 3;
    for (const p of f.v) { P.push(p[0]+cx, p[1]+cy, p[2]+cz); N.push(...f.n); }
    I.push(base, base+1, base+2, base, base+2, base+3);
  }
  return { P, N, I };
}

// cylinder between world points a and b, radius r, with end caps
function cylinder(a, b, r, seg = 28) {
  const ax = b[0]-a[0], ay = b[1]-a[1], az = b[2]-a[2];
  const len = Math.hypot(ax, ay, az);
  const dir = [ax/len, ay/len, az/len];
  // orthonormal basis (u,v) perpendicular to dir
  let up = Math.abs(dir[1]) < 0.99 ? [0,1,0] : [1,0,0];
  const u = norm(cross(up, dir)); const v = cross(dir, u);
  const P = [], N = [], I = [];
  const ring = (c) => {
    const start = P.length/3;
    for (let i=0;i<=seg;i++){
      const t = i/seg*Math.PI*2, cxn = Math.cos(t), sn = Math.sin(t);
      const nx = u[0]*cxn+v[0]*sn, ny = u[1]*cxn+v[1]*sn, nz = u[2]*cxn+v[2]*sn;
      P.push(c[0]+nx*r, c[1]+ny*r, c[2]+nz*r); N.push(nx, ny, nz);
    }
    return start;
  };
  const r0 = ring(a), r1 = ring(b);
  for (let i=0;i<seg;i++){
    I.push(r0+i, r1+i, r1+i+1, r0+i, r1+i+1, r0+i+1);
  }
  // caps
  for (const [c, n, sign] of [[a, [-dir[0],-dir[1],-dir[2]], -1],[b, dir, 1]]){
    const center = P.length/3; P.push(c[0],c[1],c[2]); N.push(n[0],n[1],n[2]);
    const s = P.length/3;
    for (let i=0;i<=seg;i++){
      const t=i/seg*Math.PI*2, cxn=Math.cos(t), sn=Math.sin(t);
      P.push(c[0]+(u[0]*cxn+v[0]*sn)*r, c[1]+(u[1]*cxn+v[1]*sn)*r, c[2]+(u[2]*cxn+v[2]*sn)*r);
      N.push(n[0],n[1],n[2]);
    }
    for (let i=0;i<seg;i++){
      if (sign>0) I.push(center, s+i, s+i+1); else I.push(center, s+i+1, s+i);
    }
  }
  return { P, N, I };
}
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
const norm=(a)=>{const l=Math.hypot(...a)||1;return [a[0]/l,a[1]/l,a[2]/l];};

/* ---------------------------- assemble the pump ---------------------------- */
const doc = new Document();
const buffer = doc.createBuffer();
const scene = doc.createScene('PumpScene');

const mat = (name, rgb, metallic=0.9, rough=0.45) =>
  doc.createMaterial(name).setBaseColorFactor([...rgb, 1]).setMetallicFactor(metallic).setRoughnessFactor(rough);

const steel  = mat('Steel',  [0.62, 0.66, 0.72]);
const teal   = mat('Motor',  [0.16, 0.55, 0.51], 0.6, 0.5);
const dark   = mat('Dark',   [0.18, 0.22, 0.27], 0.7, 0.6);
const accent = mat('Accent', [0.55, 0.62, 0.70], 0.9, 0.3);

function addPart(name, geo, material) {
  const prim = doc.createPrimitive().setMaterial(material)
    .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(new Float32Array(geo.P)).setBuffer(buffer))
    .setAttribute('NORMAL',   doc.createAccessor().setType('VEC3').setArray(new Float32Array(geo.N)).setBuffer(buffer))
    .setIndices(doc.createAccessor().setType('SCALAR').setArray(new Uint32Array(geo.I)).setBuffer(buffer));
  const mesh = doc.createMesh(name).addPrimitive(prim);
  const node = doc.createNode(name).setMesh(mesh);
  scene.addChild(node);
  return node;
}

// Axes: X = length (motor<-pump<-suction), Y = up, Z = depth. Units ~ meters.
addPart('Baseplate',      box(0.1, 0.0, 0, 2.6, 0.16, 1.0), dark);
addPart('SuctionPipe',    cylinder([-1.5, 0.55, 0], [-0.62, 0.55, 0], 0.17), steel);
addPart('SuctionFlange',  cylinder([-0.66, 0.55, 0], [-0.60, 0.55, 0], 0.24), accent);
addPart('Volute',         cylinder([-0.62, 0.55, -0.16], [-0.62, 0.55, 0.16], 0.42), steel);
addPart('Impeller',       cylinder([-0.62, 0.55, -0.05], [-0.62, 0.55, 0.05], 0.30), accent);
addPart('DischargePipe',  cylinder([-0.62, 0.86, 0], [-0.62, 1.5, 0], 0.15), steel);
addPart('DischargeFlange',cylinder([-0.62, 1.46, 0], [-0.62, 1.52, 0], 0.22), accent);
addPart('Coupling',       cylinder([-0.20, 0.55, 0], [-0.02, 0.55, 0], 0.12), dark);
addPart('BearingHousing', box(-0.34, 0.55, 0, 0.22, 0.34, 0.34), accent);
addPart('MotorBody',      cylinder([0.02, 0.62, 0], [1.15, 0.62, 0], 0.34), teal);
addPart('MotorFan',       cylinder([1.15, 0.62, 0], [1.28, 0.62, 0], 0.20), dark);
addPart('MotorFeet',      box(0.55, 0.16, 0, 1.0, 0.14, 0.5), dark);

const io = new NodeIO();
const glb = await io.writeBinary(doc);
writeFileSync(new URL('./pump.glb', import.meta.url), Buffer.from(glb));
console.log('wrote pump.glb:', glb.byteLength, 'bytes,', scene.listChildren().length, 'named nodes');
