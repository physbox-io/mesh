/**
 * Swept continuous collision detection (point-triangle and edge-edge) in WGSL,
 * porting clothCcd.ts's cubic coplanar test and fast rejection bounds to f32.
 *
 * Outputs a single atomic hit counter (`hitCount[0]`): when 0 (the common case
 * on draped cloth), no crossings occurred over the window; when > 0, the CPU
 * fallback resolves with Bridson push + impact zones.
 */

import { WGSL_HASH_CELL } from './clothHashWgsl';
import { WGSL_CLOSEST_TRI } from './clothSelfWgsl';

export const CCD_WORKGROUP = 64;
export const CCD_ETA = 5e-5;

const CCD_PARAMS_STRUCT = /* wgsl */ `
struct CcdParams {
  count: u32,
  mask: u32,
  maxEntries: u32,
  pad: u32,
  invCell: f32,
  eta: f32,
  p0: f32,
  p1: f32,
}
`;

const CCD_MATH = /* wgsl */ `
fn relMove4(a0: vec3f, a1: vec3f, b0: vec3f, b1: vec3f, c0: vec3f, c1: vec3f, d0: vec3f, d1: vec3f) -> f32 {
  let da = a1 - a0; let db = b1 - b0; let dc = c1 - c0; let dd = d1 - d0;
  let lo = min(min(da, db), min(dc, dd));
  let hi = max(max(da, db), max(dc, dd));
  return length(hi - lo);
}

fn coplanarCoeffs(
  o0: vec3f, o1: vec3f,
  i0: vec3f, i1: vec3f,
  j0: vec3f, j1: vec3f,
  k0: vec3f, k1: vec3f
) -> vec4f {
  let v0 = o1 - o0;
  let a = i0 - o0; let av = (i1 - i0) - v0;
  let b = j0 - o0; let bv = (j1 - j0) - v0;
  let c = k0 - o0; let cv = (k1 - k0) - v0;
  let p0 = cross(a, b);
  let p2 = cross(av, bv);
  let p1 = cross(a, bv) + cross(av, b);
  return vec4f(
    dot(p0, c),
    dot(p0, cv) + dot(p1, c),
    dot(p1, cv) + dot(p2, c),
    dot(p2, cv)
  );
}

fn mayMeet(co: vec4f) -> bool {
  let f0 = co.x;
  let f1 = co.x + co.y + co.z + co.w;
  if ((f0 > 0.0) != (f1 > 0.0)) { return true; }
  return min(abs(f0), abs(f1)) <= abs(co.z) * 0.25 + 0.385 * abs(co.w);
}

struct Roots { count: u32, t: array<f32, 5> }

fn cubicRoots(co: vec4f) -> Roots {
  var cuts: array<f32, 4>;
  var nc: u32 = 2u;
  cuts[0] = 0.0;
  cuts[1] = 1.0;
  let A = 3.0 * co.w;
  let B = 2.0 * co.z;
  let C = co.y;
  if (abs(A) > 1e-24) {
    let disc = B * B - 4.0 * A * C;
    if (disc >= 0.0) {
      let s = sqrt(disc);
      let inv2A = 0.5 / A;
      let t1 = (-B - s) * inv2A;
      let t2 = (-B + s) * inv2A;
      if (t1 > 0.0 && t1 < 1.0) { cuts[nc] = t1; nc++; }
      if (t2 > 0.0 && t2 < 1.0) { cuts[nc] = t2; nc++; }
    }
  } else if (abs(B) > 1e-24) {
    let t = -C / B;
    if (t > 0.0 && t < 1.0) { cuts[nc] = t; nc++; }
  }
  for (var i = 1u; i < nc; i++) {
    let v = cuts[i];
    var j = i;
    while (j > 0u && cuts[j - 1u] > v) {
      cuts[j] = cuts[j - 1u];
      j--;
    }
    cuts[j] = v;
  }
  var r: Roots;
  r.count = 0u;
  for (var k = 1u; k < nc; k++) {
    var lo = cuts[k - 1u];
    var hi = cuts[k];
    var flo = co.x + lo * (co.y + lo * (co.z + lo * co.w));
    let fhi = co.x + hi * (co.y + hi * (co.z + hi * co.w));
    if (flo == 0.0) { r.t[r.count] = lo; r.count++; continue; }
    if (flo * fhi > 0.0) { continue; }
    for (var it = 0u; it < 26u; it++) {
      let m = 0.5 * (lo + hi);
      let fm = co.x + m * (co.y + m * (co.z + m * co.w));
      if (fm == 0.0) { lo = m; hi = m; break; }
      if (flo * fm < 0.0) { hi = m; } else { lo = m; flo = fm; }
    }
    r.t[r.count] = 0.5 * (lo + hi);
    r.count++;
  }
  if (co.x + co.y + co.z + co.w == 0.0 && (r.count == 0u || r.t[r.count - 1u] != 1.0)) {
    r.t[r.count] = 1.0;
    r.count++;
  }
  return r;
}
`;

export function ccdPointTriWgsl(): string {
  return /* wgsl */ `
${CCD_PARAMS_STRUCT}
@group(0) @binding(0) var<storage, read> pos0: array<vec4f>;
@group(0) @binding(1) var<storage, read> pos1: array<vec4f>;
// pInfo[i]: bits 0..29 = root, bit 30 = tangled, bit 31 = onCloth
@group(0) @binding(2) var<storage, read> pInfo: array<u32>;
@group(0) @binding(3) var<storage, read> tris: array<u32>;
@group(0) @binding(4) var<storage, read> triBoxes: array<vec4f>;
@group(0) @binding(5) var<storage, read> triStart: array<u32>;
@group(0) @binding(6) var<storage, read> triEntries: array<u32>;
@group(0) @binding(7) var<storage, read_write> hitCount: array<atomic<u32>>;
@group(1) @binding(0) var<uniform> P: CcdParams;

const ROOT_MASK: u32 = 0x3fffffffu;
const TANGLED_BIT: u32 = 0x40000000u;
const ON_CLOTH_BIT: u32 = 0x80000000u;

${WGSL_HASH_CELL}
${WGSL_CLOSEST_TRI}
${CCD_MATH}

fn ptHit(p0: vec3f, p1: vec3f, a0: vec3f, a1: vec3f, b0: vec3f, b1: vec3f, c0: vec3f, c1: vec3f) -> bool {
  let cl0 = closestTri(p0, a0, b0, c0);
  if (length(p0 - cl0.q) > relMove4(p0, p1, a0, a1, b0, b1, c0, c1) + P.eta) { return false; }
  let co = coplanarCoeffs(a0, a1, b0, b1, c0, c1, p0, p1);
  let meet = mayMeet(co);
  let near = abs(co.x + co.y + co.z + co.w) <= P.eta * length(cross(b1 - a1, c1 - a1));
  if (!meet && !near) { return false; }
  var roots: Roots;
  if (meet) { roots = cubicRoots(co); } else { roots.count = 0u; }
  roots.t[roots.count] = 1.0;
  let nT = roots.count + 1u;
  for (var ti = 0u; ti < nT; ti++) {
    let t = roots.t[ti];
    let ptP = mix(p0, p1, t);
    let ptA = mix(a0, a1, t);
    let ptB = mix(b0, b1, t);
    let ptC = mix(c0, c1, t);
    let u = ptB - ptA;
    let v = ptC - ptA;
    let wv = ptP - ptA;
    var n = cross(u, v);
    let nl = length(n);
    if (nl < 1e-14) { continue; }
    n /= nl;
    if (abs(dot(wv, n)) > P.eta) { continue; }
    let d00 = dot(u, u); let d01 = dot(u, v); let d11 = dot(v, v);
    let d20 = dot(wv, u); let d21 = dot(wv, v);
    let den = d00 * d11 - d01 * d01;
    if (den <= 0.0) { continue; }
    let bb1 = (d11 * d20 - d01 * d21) / den;
    let bb2 = (d00 * d21 - d01 * d20) / den;
    let bb0 = 1.0 - bb1 - bb2;
    if (bb0 >= -1e-6 && bb1 >= -1e-6 && bb2 >= -1e-6) { return true; }
  }
  return false;
}

@compute @workgroup_size(${CCD_WORKGROUP})
fn ccdPointTri(@builtin(global_invocation_id) id: vec3u) {
  let p = id.x;
  if (p >= P.count) { return; }
  let info = pInfo[p];
  if ((info & ON_CLOTH_BIT) == 0u) { return; }
  let rp = info & ROOT_MASK;
  let pTangled = (info & TANGLED_BIT) != 0u;
  let p0 = pos0[p].xyz;
  let p1 = pos1[p].xyz;
  let mvP = any(p0 != p1);
  let plo = min(p0, p1) - vec3f(P.eta);
  let phi = max(p0, p1) + vec3f(P.eta);
  let ca = vec3i(floor(plo * P.invCell));
  let cb = min(vec3i(floor(phi * P.invCell)), ca + vec3i(8));
  for (var ix = ca.x; ix <= cb.x; ix++) {
    for (var iy = ca.y; iy <= cb.y; iy++) {
      for (var iz = ca.z; iz <= cb.z; iz++) {
        let hb = hashCell(ix, iy, iz, P.mask);
        let e0 = triStart[hb];
        let e1 = min(triStart[hb + 1u], P.maxEntries);
        for (var e = e0; e < e1; e++) {
          let t = triEntries[e];
          let tlo = triBoxes[2u * t].xyz;
          let thi = triBoxes[2u * t + 1u].xyz;
          if (any(phi < tlo) || any(plo > thi)) { continue; }
          let i0 = tris[3u * t];
          let i1 = tris[3u * t + 1u];
          let i2 = tris[3u * t + 2u];
          let inf0 = pInfo[i0]; let inf1 = pInfo[i1]; let inf2 = pInfo[i2];
          if (rp == (inf0 & ROOT_MASK) || rp == (inf1 & ROOT_MASK) || rp == (inf2 & ROOT_MASK)) { continue; }
          if (pTangled && (((inf0 | inf1 | inf2) & TANGLED_BIT) != 0u)) { continue; }
          let a0 = pos0[i0].xyz; let a1 = pos1[i0].xyz;
          let b0 = pos0[i1].xyz; let b1 = pos1[i1].xyz;
          let c0 = pos0[i2].xyz; let c1 = pos1[i2].xyz;
          if (!mvP && all(a0 == a1) && all(b0 == b1) && all(c0 == c1)) { continue; }
          if (ptHit(p0, p1, a0, a1, b0, b1, c0, c1)) {
            atomicAdd(&hitCount[0], 1u);
            return;
          }
        }
      }
    }
  }
}
`;
}

export function ccdEdgeEdgeWgsl(): string {
  return /* wgsl */ `
${CCD_PARAMS_STRUCT}
@group(0) @binding(0) var<storage, read> pos0: array<vec4f>;
@group(0) @binding(1) var<storage, read> pos1: array<vec4f>;
@group(0) @binding(2) var<storage, read> pInfo: array<u32>;
@group(0) @binding(3) var<storage, read> edges: array<u32>;
@group(0) @binding(4) var<storage, read> edgeBoxes: array<vec4f>;
@group(0) @binding(5) var<storage, read> edgeStart: array<u32>;
@group(0) @binding(6) var<storage, read> edgeEntries: array<u32>;
@group(0) @binding(7) var<storage, read_write> hitCount: array<atomic<u32>>;
@group(1) @binding(0) var<uniform> P: CcdParams;

const ROOT_MASK: u32 = 0x3fffffffu;
const TANGLED_BIT: u32 = 0x40000000u;

${WGSL_HASH_CELL}
${CCD_MATH}

struct SegClosest { ok: bool, s: f32, u: f32, d: vec3f }

fn closestSegs(p0: vec3f, p1: vec3f, q0: vec3f, q1: vec3f) -> SegClosest {
  var o: SegClosest;
  let d1 = p1 - p0;
  let d2 = q1 - q0;
  let r = p0 - q0;
  let a = dot(d1, d1);
  let e = dot(d2, d2);
  if (a < 1e-20 || e < 1e-20) { o.ok = false; return o; }
  let f = dot(d2, r);
  let c = dot(d1, r);
  let b = dot(d1, d2);
  let den = a * e - b * b;
  var s = select(0.0, clamp((b * f - c * e) / den, 0.0, 1.0), den > 1e-20);
  var u = (b * s + f) / e;
  if (u < 0.0) { u = 0.0; s = clamp(-c / a, 0.0, 1.0); }
  else if (u > 1.0) { u = 1.0; s = clamp((b - c) / a, 0.0, 1.0); }
  o.ok = true; o.s = s; o.u = u;
  o.d = (p0 + s * d1) - (q0 + u * d2);
  return o;
}

fn eeHit(a0: vec3f, a1: vec3f, b0: vec3f, b1: vec3f, c0: vec3f, c1: vec3f, d0: vec3f, d1: vec3f) -> bool {
  let cs0 = closestSegs(a0, b0, c0, d0);
  if (!cs0.ok || length(cs0.d) > relMove4(a0, a1, b0, b1, c0, c1, d0, d1) + P.eta) { return false; }
  let co = coplanarCoeffs(a0, a1, b0, b1, c0, c1, d0, d1);
  let meet = mayMeet(co);
  if (!meet) {
    let near = abs(co.x + co.y + co.z + co.w) <= P.eta * length(cross(b1 - a1, d1 - c1));
    if (!near) { return false; }
  }
  var roots: Roots;
  if (meet) { roots = cubicRoots(co); } else { roots.count = 0u; }
  roots.t[roots.count] = 1.0;
  let nT = roots.count + 1u;
  for (var ti = 0u; ti < nT; ti++) {
    let t = roots.t[ti];
    let cs = closestSegs(mix(a0, a1, t), mix(b0, b1, t), mix(c0, c1, t), mix(d0, d1, t));
    if (!cs.ok) { continue; }
    if (length(cs.d) > P.eta) { continue; }
    if (cs.s <= 1e-7 || cs.s >= 1.0 - 1e-7 || cs.u <= 1e-7 || cs.u >= 1.0 - 1e-7) { continue; }
    return true;
  }
  return false;
}

@compute @workgroup_size(${CCD_WORKGROUP})
fn ccdEdgeEdge(@builtin(global_invocation_id) id: vec3u) {
  let e = id.x;
  if (e >= P.count) { return; }
  let ia0 = edges[2u * e];
  let ia1 = edges[2u * e + 1u];
  let infA0 = pInfo[ia0];
  let infA1 = pInfo[ia1];
  let ra0 = infA0 & ROOT_MASK;
  let ra1 = infA1 & ROOT_MASK;
  let aTangled = ((infA0 | infA1) & TANGLED_BIT) != 0u;
  let a0 = pos0[ia0].xyz; let a1 = pos1[ia0].xyz;
  let b0 = pos0[ia1].xyz; let b1 = pos1[ia1].xyz;
  let mvA = any(a0 != a1) || any(b0 != b1);
  let elo = edgeBoxes[2u * e].xyz;
  let ehi = edgeBoxes[2u * e + 1u].xyz;
  let ca = vec3i(floor(elo * P.invCell));
  let cb = min(vec3i(floor(ehi * P.invCell)), ca + vec3i(8));
  for (var ix = ca.x; ix <= cb.x; ix++) {
    for (var iy = ca.y; iy <= cb.y; iy++) {
      for (var iz = ca.z; iz <= cb.z; iz++) {
        let hb = hashCell(ix, iy, iz, P.mask);
        let q0 = edgeStart[hb];
        let q1 = min(edgeStart[hb + 1u], P.maxEntries);
        for (var qq = q0; qq < q1; qq++) {
          let f = edgeEntries[qq];
          if (f <= e) { continue; }
          let flo = edgeBoxes[2u * f].xyz;
          let fhi = edgeBoxes[2u * f + 1u].xyz;
          if (any(ehi < flo) || any(elo > fhi)) { continue; }
          let ib0 = edges[2u * f];
          let ib1 = edges[2u * f + 1u];
          let infB0 = pInfo[ib0];
          let infB1 = pInfo[ib1];
          let rb0 = infB0 & ROOT_MASK;
          let rb1 = infB1 & ROOT_MASK;
          if (ra0 == rb0 || ra0 == rb1 || ra1 == rb0 || ra1 == rb1) { continue; }
          if (aTangled && (((infB0 | infB1) & TANGLED_BIT) != 0u)) { continue; }
          let c0 = pos0[ib0].xyz; let c1 = pos1[ib0].xyz;
          let d0 = pos0[ib1].xyz; let d1 = pos1[ib1].xyz;
          if (!mvA && all(c0 == c1) && all(d0 == d1)) { continue; }
          if (eeHit(a0, a1, b0, b1, c0, c1, d0, d1)) {
            atomicAdd(&hitCount[0], 1u);
            return;
          }
        }
      }
    }
  }
}
`;
}
