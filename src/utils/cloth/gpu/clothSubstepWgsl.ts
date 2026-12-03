/**
 * What a substep does around its passes, in WGSL: the clock's tick, the
 * prediction (gravity, held off while a particle floats to be sewn, and the
 * external forces), ties drawn to their anchors, and velocities from where
 * the substep left each particle (damped, and capped just after floating).
 * xpbd's substep line for line in single precision.
 */

export const SUBSTEP_WORKGROUP = 64;

export function substepWgsl(): string {
  return /* wgsl */ `
struct Tie { p: u32, sew: f32, has: f32, lam: f32, start: vec4f, anchor: vec4f }
struct Params { gravity: vec4f, h: f32, invHDamp: f32, gMag: f32, wMag: f32, n: u32, ties: u32, mirrorCount: u32, p1: u32 }
@group(0) @binding(0) var<storage, read_write> pos: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> prv: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> vel: array<vec4f>;
@group(0) @binding(3) var<storage, read> ext: array<vec4f>;
// floatDamp[i] = vec2f(floatUntil, invHDamp)
@group(0) @binding(4) var<storage, read> floatDamp: array<vec2f>;
@group(0) @binding(5) var<storage, read_write> clock: array<f32>;
@group(0) @binding(6) var<storage, read_write> ties: array<Tie>;
@group(0) @binding(7) var<storage, read> mirrorPairs: array<u32>;
@group(1) @binding(0) var<uniform> P: Params;

// The substep's time, and every tie's load back to zero for it.
@compute @workgroup_size(1) fn tick() {
  clock[0] = clock[0] + P.h;
  for (var t = 0u; t < P.ties; t++) { ties[t].lam = 0.0; }
}

@compute @workgroup_size(${SUBSTEP_WORKGROUP}) fn predict(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= P.n) { return; }
  var x = pos[i];
  if (x.w == 0.0) { return; }
  let g = select(1.0, 0.0, clock[0] < floatDamp[i].x);
  let v = vel[i].xyz + P.h * (g * P.gravity.xyz + ext[i].xyz);
  vel[i] = vec4f(v, 0.0);
  prv[i] = x;
  pos[i] = vec4f(x.xyz + P.h * v, x.w);
}

// Ties, in order (a particle may be tied twice): each drawn to where its anchor is, as it sews in.
@compute @workgroup_size(1) fn tiesIn() {
  let t = clock[0]; let h2 = clock[1];
  for (var k = 0u; k < P.ties; k++) {
    let tie = ties[k];
    let x = pos[tie.p];
    var tgt = tie.start.xyz;
    if (tie.has != 0.0) { tgt = tie.start.xyz + (tie.anchor.xyz - tie.start.xyz) * min(1.0, t / max(1e-6, tie.sew)); }
    let d = tgt - x.xyz;
    pos[tie.p] = vec4f(tgt, x.w);
    ties[k].lam = tie.lam + length(d) / (h2 * max(1e-12, x.w));
  }
}

@compute @workgroup_size(${SUBSTEP_WORKGROUP}) fn velocity(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= P.n) { return; }
  let t = clock[0];
  let fd = floatDamp[i];
  var v = (pos[i].xyz - prv[i].xyz) * fd.y;
  // Just after floating to be sewn: damped hard and capped near free fall, easing off over 0.35 s.
  let fu = fd.x;
  if (fu > 0.0) {
    let tr = select(0.0, t - fu, t > fu);
    if (tr < 0.35) {
      let rate = 1.0 + 40.0 * exp(-tr / 0.08);
      v = v * exp(-(rate - 1.0) * P.h);
      let cap = P.gMag / rate + P.wMag + 0.25;
      let s2 = dot(v, v);
      if (s2 > cap * cap) { v = v * (cap / sqrt(s2)); }
    }
  }
  vel[i] = vec4f(v, 0.0);
}

@compute @workgroup_size(${SUBSTEP_WORKGROUP}) fn holdMirrored(@builtin(global_invocation_id) id: vec3u) {
  let k = id.x;
  if (k >= P.mirrorCount) { return; }
  let i = mirrorPairs[3u * k];
  let j = mirrorPairs[3u * k + 1u];
  let cx = bitcast<f32>(mirrorPairs[3u * k + 2u]);
  let pi = pos[i];
  let qi = prv[i];
  let vi = vel[i];
  if (i == j) {
    pos[i] = vec4f(cx, pi.y, pi.z, pi.w);
    prv[i] = vec4f(cx, qi.y, qi.z, qi.w);
    vel[i] = vec4f(0.0, vi.y, vi.z, vi.w);
    return;
  }
  let pj = pos[j];
  let px = 0.5 * (pi.x - pj.x);
  let py = 0.5 * (pi.y + pj.y);
  let pz = 0.5 * (pi.z + pj.z);
  pos[i] = vec4f(cx + px, py, pz, pi.w);
  pos[j] = vec4f(cx - px, py, pz, pj.w);

  let qj = prv[j];
  let qx = 0.5 * (qi.x - qj.x);
  let qy = 0.5 * (qi.y + qj.y);
  let qz = 0.5 * (qi.z + qj.z);
  prv[i] = vec4f(cx + qx, qy, qz, qi.w);
  prv[j] = vec4f(cx - qx, qy, qz, qj.w);

  let vj = vel[j];
  let vx = 0.5 * (vi.x - vj.x);
  let vy = 0.5 * (vi.y + vj.y);
  let vz = 0.5 * (vi.z + vj.z);
  vel[i] = vec4f(vx, vy, vz, vi.w);
  vel[j] = vec4f(-vx, vy, vz, vj.w);
}
`;
}
