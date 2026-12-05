/**
 * Cloth self-contact and sagitta in WGSL (clothSelf.ts line for line in f32):
 *   - sagittaNormals / sagittaExtra: per-particle mesh curvature gap into `extra`
 *   - selfSearch: spatial-hash lookup of nearest non-neighbour, non-layered triangle
 *   - selfPush: two-way inverse-mass separation + relative Coulomb friction into
 *     fixed-point atomic deltas
 *   - selfApply: Jacobi-averaged position update + delta clear
 */

import { WGSL_HASH_CELL } from './clothHashWgsl';

export const SELF_WORKGROUP = 64;
export const SELF_DELTA_SCALE = 1e7;

/** Ericson closest point on triangle (a, b, c) to p; returns vec3f + barycentric (b1, b2). */
export const WGSL_CLOSEST_TRI = /* wgsl */ `
struct TriClosest { q: vec3f, b1: f32, b2: f32 }

fn closestTri(p: vec3f, a: vec3f, b: vec3f, c: vec3f) -> TriClosest {
  var r: TriClosest;
  let ab = b - a;
  let ac = c - a;
  let ap = p - a;
  let d1 = dot(ab, ap);
  let d2 = dot(ac, ap);
  if (d1 <= 0.0 && d2 <= 0.0) { r.q = a; r.b1 = 0.0; r.b2 = 0.0; return r; }
  let bp = p - b;
  let d3 = dot(ab, bp);
  let d4 = dot(ac, bp);
  if (d3 >= 0.0 && d4 <= d3) { r.q = b; r.b1 = 1.0; r.b2 = 0.0; return r; }
  let vc = d1 * d4 - d3 * d2;
  if (vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0) {
    let v = d1 / (d1 - d3);
    r.q = a + ab * v; r.b1 = v; r.b2 = 0.0; return r;
  }
  let cp = p - c;
  let d5 = dot(ab, cp);
  let d6 = dot(ac, cp);
  if (d6 >= 0.0 && d5 <= d6) { r.q = c; r.b1 = 0.0; r.b2 = 1.0; return r; }
  let vb = d5 * d2 - d1 * d6;
  if (vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0) {
    let w = d2 / (d2 - d6);
    r.q = a + ac * w; r.b1 = 0.0; r.b2 = w; return r;
  }
  let va = d3 * d6 - d5 * d4;
  if (va <= 0.0 && (d4 - d3) >= 0.0 && (d5 - d6) >= 0.0) {
    let w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    let v = 1.0 - w;
    r.q = a + ab * v + ac * w; r.b1 = v; r.b2 = w; return r;
  }
  let den = 1.0 / (va + vb + vc);
  let v = vb * den;
  let w = vc * den;
  r.q = a + ab * v + ac * w; r.b1 = v; r.b2 = w; return r;
}
`;

export function selfSearchWgsl(): string {
  return /* wgsl */ `
struct SelfParams {
  np: u32,
  nt: u32,
  nAll: u32,
  nParticles: u32,
  nPieces: u32,
  mask: u32,
  maxEntries: u32,
  nearStartOff: u32,
  nearOff: u32,
  layeredOff: u32,
  pad0: u32,
  pad1: u32,
  invCell: f32,
  reach2: f32,
  maxDepth: f32,
  maxHalf: f32,
}
@group(0) @binding(0) var<storage, read> pos: array<vec4f>;
// meta[0..np): (bitcast(i), half, mu, bitcast(pPiece))
// meta[np..np+nt): (triHalf, triMu, bitcast(tPiece), 0)
@group(0) @binding(1) var<storage, read> selfMeta: array<vec4f>;
// topo[0..3*nt): tris; [nearStartOff..): nearStart; [nearOff..): near; [layeredOff..): layered (0/1)
@group(0) @binding(2) var<storage, read> topo: array<u32>;
@group(0) @binding(3) var<storage, read> boxes: array<vec4f>;
@group(0) @binding(4) var<storage, read> hashStart: array<u32>;
@group(0) @binding(5) var<storage, read> hashEntries: array<u32>;
@group(0) @binding(6) var<storage, read_write> found: array<vec4f>;
@group(1) @binding(0) var<uniform> P: SelfParams;

${WGSL_HASH_CELL}
${WGSL_CLOSEST_TRI}

fn hasNear(loInit: u32, hiInit: u32, v: u32) -> bool {
  var lo = loInit;
  var hi = hiInit;
  while (lo < hi) {
    let m = (lo + hi) >> 1u;
    let x = topo[P.nearOff + m];
    if (x == v) { return true; }
    if (x < v) { lo = m + 1u; } else { hi = m; }
  }
  return false;
}

@compute @workgroup_size(${SELF_WORKGROUP})
fn selfSearch(@builtin(global_invocation_id) id: vec3u) {
  let pi = id.x;
  if (pi >= P.np) { return; }
  let pm = selfMeta[pi];
  let i = bitcast<u32>(pm.x);
  let pPiece = bitcast<u32>(pm.w);
  let p = pos[i].xyz;
  let cell = vec3i(floor(p * P.invCell));
  let b = hashCell(cell.x, cell.y, cell.z, P.mask);
  let e0 = hashStart[b];
  let e1 = min(hashStart[b + 1u], P.maxEntries);
  var best2 = P.reach2;
  var bt: u32 = 0xffffffffu;
  var bq = vec3f(0.0);
  var bb1: f32 = 0.0;
  var bb2: f32 = 0.0;
  if (e0 < e1) {
    let n0 = topo[P.nearStartOff + pi];
    let n1 = topo[P.nearStartOff + pi + 1u];
    let pRow = pPiece * P.nPieces;
    for (var e = e0; e < e1; e++) {
      let t = hashEntries[e];
      let tm = selfMeta[P.np + t];
      let tPiece = bitcast<u32>(tm.z);
      if (topo[P.layeredOff + pRow + tPiece] != 0u) { continue; }
      let blo = boxes[2u * t].xyz;
      let bhi = boxes[2u * t + 1u].xyz;
      if (any(p < blo) || any(p > bhi)) { continue; }
      let ia = topo[3u * t];
      let ib = topo[3u * t + 1u];
      let ic = topo[3u * t + 2u];
      if (hasNear(n0, n1, ia) || hasNear(n0, n1, ib) || hasNear(n0, n1, ic)) { continue; }
      let cl = closestTri(p, pos[ia].xyz, pos[ib].xyz, pos[ic].xyz);
      let d = p - cl.q;
      let d2 = dot(d, d);
      if (d2 < best2) {
        best2 = d2; bt = t; bq = cl.q; bb1 = cl.b1; bb2 = cl.b2;
      }
    }
  }
  found[2u * pi] = vec4f(bq, bitcast<f32>(bt));
  found[2u * pi + 1u] = vec4f(bb1, bb2, best2, 0.0);
}
`;
}

export function selfPushWgsl(): string {
  return /* wgsl */ `
struct SelfParams {
  np: u32,
  nt: u32,
  nAll: u32,
  nParticles: u32,
  nPieces: u32,
  mask: u32,
  maxEntries: u32,
  nearStartOff: u32,
  nearOff: u32,
  layeredOff: u32,
  pad0: u32,
  pad1: u32,
  invCell: f32,
  reach2: f32,
  maxDepth: f32,
  maxHalf: f32,
}
@group(0) @binding(0) var<storage, read> pos: array<vec4f>;
@group(0) @binding(1) var<storage, read> prv: array<vec4f>;
@group(0) @binding(2) var<storage, read> extra: array<f32>;
@group(0) @binding(3) var<storage, read> selfMeta: array<vec4f>;
@group(0) @binding(4) var<storage, read> topo: array<u32>;
@group(0) @binding(5) var<storage, read> found: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> delta: array<atomic<i32>>;
@group(1) @binding(0) var<uniform> P: SelfParams;

const SCALE: f32 = ${SELF_DELTA_SCALE}.0;

fn addDelta(v: u32, d: vec3f) {
  let c = clamp(d * SCALE, vec3f(-1e8), vec3f(1e8));
  atomicAdd(&delta[4u * v], i32(round(c.x)));
  atomicAdd(&delta[4u * v + 1u], i32(round(c.y)));
  atomicAdd(&delta[4u * v + 2u], i32(round(c.z)));
  atomicAdd(&delta[4u * v + 3u], 1);
}

@compute @workgroup_size(${SELF_WORKGROUP})
fn selfPush(@builtin(global_invocation_id) id: vec3u) {
  let pi = id.x;
  if (pi >= P.np) { return; }
  let f0 = found[2u * pi];
  let bt = bitcast<u32>(f0.w);
  if (bt == 0xffffffffu) { return; }
  let f1 = found[2u * pi + 1u];
  let bq = f0.xyz;
  let bb1 = f1.x;
  let bb2 = f1.y;
  let best2 = f1.z;
  let b0 = 1.0 - bb1 - bb2;

  let pm = selfMeta[pi];
  let i = bitcast<u32>(pm.x);
  let pHalf = pm.y;
  let pMu = pm.z;
  let tm = selfMeta[P.np + bt];
  let tHalf = tm.x;
  let tMu = tm.y;

  let ia = topo[3u * bt];
  let ib = topo[3u * bt + 1u];
  let ic = topo[3u * bt + 2u];
  let pp = pos[i];
  let pa = pos[ia];
  let pb = pos[ib];
  let pc = pos[ic];
  var n = cross(pb.xyz - pa.xyz, pc.xyz - pa.xyz);
  let nl = length(n);
  if (nl < 1e-14) { return; }
  n /= nl;

  let prP = prv[i].xyz;
  let prA = prv[ia].xyz;
  let prB = prv[ib].xyz;
  let prC = prv[ic].xyz;
  let qp = b0 * prA + bb1 * prB + bb2 * prC;
  if (dot(prP - qp, n) < 0.0) { n = -n; }

  let sep = pHalf + extra[i] + tHalf + b0 * extra[ia] + bb1 * extra[ib] + bb2 * extra[ic];
  let sd = dot(pp.xyz - bq, n);
  if (sd >= sep || sd < -P.maxDepth) { return; }
  if (best2 - sd * sd > sep * sep) { return; }

  let wp = pp.w; let wa = pa.w; let wb = pb.w; let wc = pc.w;
  let sa = b0 * wa; let sb = bb1 * wb; let sc = bb2 * wc;
  let rawDen = wp + b0 * sa + bb1 * sb + bb2 * sc;
  if (rawDen <= 0.0) { return; }
  let den = max(rawDen, 0.25 * max(max(wp, abs(sa)), max(abs(sb), abs(sc))));
  let lam = (sep - sd) / den;

  let r = (pp.xyz - prP) - (b0 * (pa.xyz - prA) + bb1 * (pb.xyz - prB) + bb2 * (pc.xyz - prC));
  var t = r - dot(r, n) * n;
  let tl = length(t);
  let hold = min(pMu, tMu) * (sep - sd);
  if (tl > hold && tl > 0.0) { t *= hold / tl; }

  let f = lam * n - t / den;
  if (wp > 0.0) { addDelta(i, wp * f); }
  if (sa > 0.0) { addDelta(ia, -sa * f); }
  if (sb > 0.0) { addDelta(ib, -sb * f); }
  if (sc > 0.0) { addDelta(ic, -sc * f); }
}
`;
}

export function selfApplyWgsl(): string {
  return /* wgsl */ `
struct SelfParams {
  np: u32,
  nt: u32,
  nAll: u32,
  nParticles: u32,
  nPieces: u32,
  mask: u32,
  maxEntries: u32,
  nearStartOff: u32,
  nearOff: u32,
  layeredOff: u32,
  pad0: u32,
  pad1: u32,
  invCell: f32,
  reach2: f32,
  maxDepth: f32,
  maxHalf: f32,
}
@group(0) @binding(0) var<storage, read_write> pos: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> delta: array<atomic<i32>>;
@group(1) @binding(0) var<uniform> P: SelfParams;

const INV_SCALE: f32 = ${1 / SELF_DELTA_SCALE};

@compute @workgroup_size(${SELF_WORKGROUP})
fn selfApply(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= P.nParticles) { return; }
  let cnt = atomicLoad(&delta[4u * i + 3u]);
  if (cnt == 0) { return; }
  let inv = INV_SCALE / f32(cnt);
  let dx = f32(atomicLoad(&delta[4u * i])) * inv;
  let dy = f32(atomicLoad(&delta[4u * i + 1u])) * inv;
  let dz = f32(atomicLoad(&delta[4u * i + 2u])) * inv;
  let p = pos[i];
  pos[i] = vec4f(p.x + dx, p.y + dy, p.z + dz, p.w);
  atomicStore(&delta[4u * i], 0);
  atomicStore(&delta[4u * i + 1u], 0);
  atomicStore(&delta[4u * i + 2u], 0);
  atomicStore(&delta[4u * i + 3u], 0);
}
`;
}

export function sagittaWgsl(): string {
  return /* wgsl */ `
struct SagParams {
  nAll: u32,
  vtStartOff: u32,
  vtOff: u32,
  veStartOff: u32,
  veOff: u32,
  allOff: u32,
  pad0: u32,
  pad1: u32,
  maxHalf: f32,
  p0: f32,
  p1: f32,
  p2: f32,
}
@group(0) @binding(0) var<storage, read> pos: array<vec4f>;
@group(0) @binding(1) var<storage, read> topo: array<u32>;
@group(0) @binding(2) var<storage, read> sagTopo: array<u32>;
@group(0) @binding(3) var<storage, read> allHalf: array<f32>;
@group(0) @binding(4) var<storage, read_write> normals: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> extra: array<f32>;
@group(1) @binding(0) var<uniform> P: SagParams;

@compute @workgroup_size(${SELF_WORKGROUP})
fn sagittaNormals(@builtin(global_invocation_id) id: vec3u) {
  let q = id.x;
  if (q >= P.nAll) { return; }
  let i = sagTopo[P.allOff + q];
  let s0 = sagTopo[P.vtStartOff + q];
  let s1 = sagTopo[P.vtStartOff + q + 1u];
  var n = vec3f(0.0);
  var areaSum: f32 = 0.0;
  for (var e = s0; e < s1; e++) {
    let t = sagTopo[P.vtOff + e];
    let a = pos[topo[3u * t]].xyz;
    let b = pos[topo[3u * t + 1u]].xyz;
    let c = pos[topo[3u * t + 2u]].xyz;
    let fn_t = cross(b - a, c - a);
    n += fn_t;
    areaSum += length(fn_t);
  }
  let l = length(n);
  let coh = select(1.0, l / areaSum, areaSum > 1e-12);
  normals[i] = vec4f(select(vec3f(0.0), n / l, l > 0.0), coh);
}

@compute @workgroup_size(${SELF_WORKGROUP})
fn sagittaExtra(@builtin(global_invocation_id) id: vec3u) {
  let q = id.x;
  if (q >= P.nAll) { return; }
  let i = sagTopo[P.allOff + q];
  let ni4 = normals[i];
  if (ni4.w < 0.7) {
    extra[i] = 0.0;
    return;
  }
  let pi = pos[i].xyz;
  let ni = ni4.xyz;
  let s0 = sagTopo[P.veStartOff + q];
  let s1 = sagTopo[P.veStartOff + q + 1u];
  var best: f32 = 0.0;
  for (var e = s0; e < s1; e++) {
    let j = sagTopo[P.veOff + e];
    let nj4 = normals[j];
    if (nj4.w < 0.7 || dot(ni, nj4.xyz) <= 0.1) { continue; }
    let d = pi - pos[j].xyz;
    let dn = ni - nj4.xyz;
    let s = 0.125 * sqrt(dot(d, d) * dot(dn, dn));
    best = max(best, s);
  }
  let h = allHalf[q];
  extra[i] = max(0.0, min(P.maxHalf, h + best) - h);
}
`;
}
