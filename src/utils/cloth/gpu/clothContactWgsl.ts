/**
 * Body contact and friction in WGSL, a thread a particle: clothKernels'
 * collideRange and xpbd's applyFriction line for line in single precision,
 * with clothShapes' distances (primitives, and a mesh's trilinear grid).
 * Every particle reads every collider whose world box it is in; the CPU's
 * skips (clearance budgets, cached distances) only ever leave out points
 * that could not be in contact, so there is nothing to skip here.
 *
 * Per particle: contactN.xyz the impulse-weighted normal and .w the push;
 * contactDisp.xyz the surface's displacement and .w the friction budget
 * (sum of mu x depth); held, the friction used.
 */

import { SHAPE_KIND } from './clothGpuColliders';

export const CONTACT_WORKGROUP = 64;

export function contactWgsl(): string {
  const K = SHAPE_KIND;
  return /* wgsl */ `
struct Shape { kind: u32, grid: u32, nx: u32, ny: u32, nz: u32, q0: u32, q1: u32, q2: u32, a: vec4f, b: vec4f, mu: f32, r0: f32, r1: f32, r2: f32 }
struct Pose { inv: mat4x4f, world: mat4x4f, delta: mat4x4f, lo: vec4f, hi: vec4f }
struct Params { count: u32, colliders: u32, clearContacts: u32, pad: u32, margin: f32, p0: f32, p1: f32, p2: f32 }
@group(0) @binding(0) var<storage, read_write> pos: array<vec4f>;
@group(0) @binding(1) var<storage, read> prv: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> contactN: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> contactDisp: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> held: array<f32>;
@group(0) @binding(5) var<storage, read> shapes: array<Shape>;
@group(0) @binding(6) var<storage, read> poses: array<Pose>;
@group(0) @binding(7) var<storage, read> grids: array<f32>;
@group(1) @binding(0) var<uniform> P: Params;

struct Hit { ok: bool, d: f32, n: vec3f }

fn perpendicular(a: vec3f) -> vec3f {
  let f = abs(a);
  var p: vec3f;
  if (f.x <= f.y && f.x <= f.z) { p = vec3f(0.0, a.z, -a.y); }
  else if (f.y <= f.z) { p = vec3f(-a.z, 0.0, a.x); }
  else { p = vec3f(a.y, -a.x, 0.0); }
  let l = length(p);
  return select(p, p / l, l > 0.0);
}

fn gridAt(s: Shape, i: u32, j: u32, k: u32) -> f32 { return grids[s.grid + (k * s.ny + j) * s.nx + i]; }

fn sdf(s: Shape, q: vec3f) -> Hit {
  var h: Hit;
  let f = (q - s.a.xyz) / s.a.w;
  let dims = vec3f(f32(s.nx), f32(s.ny), f32(s.nz));
  if (any(f < vec3f(0.0)) || any(f >= dims - 1.0)) { h.ok = false; return h; }
  let c = floor(f); let u = f - c;
  let i = u32(c.x); let j = u32(c.y); let k = u32(c.z);
  let c000 = gridAt(s, i, j, k); let c100 = gridAt(s, i + 1u, j, k);
  let c010 = gridAt(s, i, j + 1u, k); let c110 = gridAt(s, i + 1u, j + 1u, k);
  let c001 = gridAt(s, i, j, k + 1u); let c101 = gridAt(s, i + 1u, j, k + 1u);
  let c011 = gridAt(s, i, j + 1u, k + 1u); let c111 = gridAt(s, i + 1u, j + 1u, k + 1u);
  let x00 = c000 + (c100 - c000) * u.x; let x10 = c010 + (c110 - c010) * u.x;
  let x01 = c001 + (c101 - c001) * u.x; let x11 = c011 + (c111 - c011) * u.x;
  let y0 = x00 + (x10 - x00) * u.y; let y1 = x01 + (x11 - x01) * u.y;
  let dist = y0 + (y1 - y0) * u.z;
  let g = vec3f(
    ((c100 - c000) * (1.0 - u.y) + (c110 - c010) * u.y) * (1.0 - u.z) + ((c101 - c001) * (1.0 - u.y) + (c111 - c011) * u.y) * u.z,
    (x10 - x00) * (1.0 - u.z) + (x11 - x01) * u.z,
    y1 - y0);
  let l = length(g);
  h.ok = true; h.d = dist;
  if (l > 1e-12) { h.n = g / l; return h; }
  if (dist > 0.0) { h.n = vec3f(0.0, 0.0, 1.0); return h; }
  // Deep inside where the grid is flat: out from its centre.
  let r = q - (s.a.xyz + 0.5 * (dims - 1.0) * s.a.w);
  let rl = length(r);
  h.n = select(vec3f(0.0, 0.0, 1.0), r / rl, rl > 1e-12);
  return h;
}

fn shapeHit(s: Shape, q: vec3f) -> Hit {
  var h: Hit; h.ok = true;
  switch s.kind {
    case ${K.sphere}u: {
      let l = length(q);
      if (l < 1e-12) { h.d = -s.a.x; h.n = vec3f(0.0, 0.0, 1.0); } else { h.d = l - s.a.x; h.n = q / l; }
    }
    case ${K.plane}u: { h.d = q.z; h.n = vec3f(0.0, 0.0, 1.0); }
    case ${K.capsule}u: {
      let ab = s.b.xyz - s.a.xyz;
      var L2 = dot(ab, ab); if (L2 == 0.0) { L2 = 1e-12; }
      let t = clamp(dot(q - s.a.xyz, ab) / L2, 0.0, 1.0);
      let v = q - (s.a.xyz + ab * t); let l = length(v);
      h.d = l - s.b.w;
      h.n = select(perpendicular(ab), v / l, l > 1e-12);
    }
    case ${K.cylinder}u: {
      let ab = s.b.xyz - s.a.xyz;
      var L = length(ab); if (L == 0.0) { L = 1e-12; }
      let ax = ab / L;
      let t = dot(q - s.a.xyz, ax);
      let rv = q - s.a.xyz - ax * t; let rl = length(rv);
      let sgn = select(1.0, -1.0, t < L / 2.0);
      let dAx = select(t - L, -t, sgn < 0.0); let dR = rl - s.b.w;
      var n = select(perpendicular(ax), rv / rl, rl > 1e-12);
      if (dAx > 0.0 && dR > 0.0) {
        let d = sqrt(dAx * dAx + dR * dR);
        h.d = d; h.n = (n * dR + ax * sgn * dAx) / d;
      } else if (dAx > dR) { h.d = dAx; h.n = ax * sgn; }
      else { h.d = dR; h.n = n; }
    }
    case ${K.box}u: {
      let qd = abs(q) - s.a.xyz;
      let o = max(qd, vec3f(0.0)); let ol = length(o);
      if (ol > 0.0) { h.d = ol; h.n = sign(q) * o / ol; }
      else if (qd.x >= qd.y && qd.x >= qd.z) { h.d = qd.x; h.n = vec3f(select(1.0, sign(q.x), q.x != 0.0), 0.0, 0.0); }
      else if (qd.y >= qd.z) { h.d = qd.y; h.n = vec3f(0.0, select(1.0, sign(q.y), q.y != 0.0), 0.0); }
      else { h.d = qd.z; h.n = vec3f(0.0, 0.0, select(1.0, sign(q.z), q.z != 0.0)); }
    }
    case ${K.ellipsoid}u: {
      let r = max(s.a.xyz, vec3f(1e-9));
      let u = q / r; let k0 = length(u);
      if (k0 < 1e-9) {
        let m = min(r.x, min(r.y, r.z));
        h.d = -m;
        h.n = vec3f(select(0.0, 1.0, r.x == m), select(0.0, 1.0, r.x != m && r.y == m), select(0.0, 1.0, r.x != m && r.y != m));
      } else {
        let g = q / (r * r); var gl = length(g); if (gl == 0.0) { gl = 1e-12; }
        h.d = k0 * (k0 - 1.0) / gl; h.n = g / gl;
      }
    }
    default: { return sdf(s, q); }
  }
  return h;
}

@compute @workgroup_size(${CONTACT_WORKGROUP}) fn collide(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= P.count) { return; }
  var x = pos[i];
  var cn = contactN[i]; var cd = contactDisp[i];
  if (P.clearContacts != 0u) { cn = vec4f(0.0); cd = vec4f(0.0); held[i] = 0.0; }
  if (x.w > 0.0) {
    for (var ci = 0u; ci < P.colliders; ci++) {
      let pz = poses[ci];
      if (pz.lo.w == 0.0) { continue; }
      if (any(x.xyz < pz.lo.xyz) || any(x.xyz > pz.hi.xyz)) { continue; }
      let s = shapes[ci];
      let q = (pz.inv * vec4f(x.xyz, 1.0)).xyz;
      let h = shapeHit(s, q);
      if (!h.ok || h.d >= P.margin) { continue; }
      var wn = (pz.world * vec4f(h.n, 0.0)).xyz;
      let wl = length(wn);
      if (wl < 1e-12) { continue; }
      wn = wn / wl;
      let depth = P.margin - h.d;
      x = vec4f(x.xyz + wn * depth, x.w);
      cn = vec4f(cn.xyz + wn * depth, cn.w + depth);
      // The surface's motion over this substep at the point, for friction to follow.
      let bd = (pz.delta * vec4f(q, 1.0)).xyz;
      cd = vec4f(cd.xyz + bd * depth, cd.w + s.mu * depth);
    }
  }
  pos[i] = x; contactN[i] = cn; contactDisp[i] = cd;
}

@compute @workgroup_size(${CONTACT_WORKGROUP}) fn friction(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= P.count) { return; }
  let cn = contactN[i];
  let push = cn.w;
  if (push <= 0.0) { return; }
  let nl = length(cn.xyz);
  if (nl < 1e-12) { return; }
  let n = cn.xyz / nl;
  var x = pos[i];
  let cd = contactDisp[i];
  let dv = (x.xyz - prv[i].xyz) - cd.xyz / push;
  let t = dv - dot(dv, n) * n;
  let tl = length(t);
  let rem = cd.w - held[i];
  if (tl > 1e-12 && rem > 0.0) {
    let take = min(tl, rem);
    x = vec4f(x.xyz - t * (take / tl), x.w);
    pos[i] = x;
    held[i] = held[i] + take;
  }
}
`;
}
