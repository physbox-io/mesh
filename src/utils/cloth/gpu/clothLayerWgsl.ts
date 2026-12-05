/**
 * Layer-to-layer cloth contact in WGSL (clothLayers.ts line for line in f32):
 *   - layerSearch: spatial-hash lookup of nearest inner/outer triangle per particle
 *   - layerForwardPush: one-way push of outer particles off inner triangles (zero atomics)
 *   - layerRecipPush + layerRecipApply: reciprocal push of outer triangle corners off
 *     inner particles via fixed-point atomic deltas, writing contactN & contactDisp
 *     directly into GpuContact's buffers for Coulomb friction.
 */

import { WGSL_HASH_CELL } from './clothHashWgsl';
import { WGSL_CLOSEST_TRI } from './clothSelfWgsl';

export const LAYER_WORKGROUP = 64;
export const LAYER_DELTA_SCALE = 1e7;

const LAYER_PARAMS_STRUCT = /* wgsl */ `
struct LayerParams {
  np: u32,
  nt: u32,
  nParticles: u32,
  mask: u32,
  maxEntries: u32,
  outward: u32,
  settled: u32,
  pad: u32,
  invCell: f32,
  reach2: f32,
  maxDepth: f32,
  thick: f32,
  minSep: f32,
  p0: f32,
  p1: f32,
  p2: f32,
}
`;

export function layerSearchWgsl(): string {
  return /* wgsl */ `
${LAYER_PARAMS_STRUCT}
@group(0) @binding(0) var<storage, read> pos: array<vec4f>;
// pMeta[pi] = vec2f(bitcast(globalIdx), mu)
@group(0) @binding(1) var<storage, read> pMeta: array<vec2f>;
@group(0) @binding(2) var<storage, read> tris: array<u32>;
@group(0) @binding(3) var<storage, read> boxes: array<vec4f>;
@group(0) @binding(4) var<storage, read> hashStart: array<u32>;
@group(0) @binding(5) var<storage, read> hashEntries: array<u32>;
@group(0) @binding(6) var<storage, read_write> found: array<vec4f>;
@group(1) @binding(0) var<uniform> P: LayerParams;

${WGSL_HASH_CELL}
${WGSL_CLOSEST_TRI}

@compute @workgroup_size(${LAYER_WORKGROUP})
fn layerSearch(@builtin(global_invocation_id) id: vec3u) {
  let pi = id.x;
  if (pi >= P.np) { return; }
  let i = bitcast<u32>(pMeta[pi].x);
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
  for (var e = e0; e < e1; e++) {
    let t = hashEntries[e];
    let blo = boxes[2u * t].xyz;
    let bhi = boxes[2u * t + 1u].xyz;
    if (any(p < blo) || any(p > bhi)) { continue; }
    let ia = tris[3u * t];
    let ib = tris[3u * t + 1u];
    let ic = tris[3u * t + 2u];
    let cl = closestTri(p, pos[ia].xyz, pos[ib].xyz, pos[ic].xyz);
    let d = p - cl.q;
    let d2 = dot(d, d);
    if (d2 < best2) {
      best2 = d2; bt = t; bq = cl.q; bb1 = cl.b1; bb2 = cl.b2;
    }
  }
  found[2u * pi] = vec4f(bq, bitcast<f32>(bt));
  found[2u * pi + 1u] = vec4f(best2, bb1, bb2, 0.0);
}
`;
}

export function layerForwardWgsl(): string {
  return /* wgsl */ `
${LAYER_PARAMS_STRUCT}
@group(0) @binding(0) var<storage, read_write> pos: array<vec4f>;
@group(0) @binding(1) var<storage, read> prv: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> contactN: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> contactDisp: array<vec4f>;
@group(0) @binding(4) var<storage, read> pMeta: array<vec2f>;
@group(0) @binding(5) var<storage, read> tris: array<u32>;
@group(0) @binding(6) var<storage, read> found: array<vec4f>;
@group(1) @binding(0) var<uniform> P: LayerParams;

@compute @workgroup_size(${LAYER_WORKGROUP})
fn layerForwardPush(@builtin(global_invocation_id) id: vec3u) {
  let pi = id.x;
  if (pi >= P.np) { return; }
  let f0 = found[2u * pi];
  let bt = bitcast<u32>(f0.w);
  if (bt == 0xffffffffu) { return; }
  let bq = f0.xyz;
  let pm = pMeta[pi];
  let i = bitcast<u32>(pm.x);
  let mu = pm.y;

  let ia = tris[3u * bt];
  let ib = tris[3u * bt + 1u];
  let ic = tris[3u * bt + 2u];
  let pa = pos[ia].xyz;
  let pb = pos[ib].xyz;
  let pc = pos[ic].xyz;
  var n = cross(pb - pa, pc - pa);
  let nl = length(n);
  if (nl < 1e-14) { return; }
  n /= nl;

  let dt = ((pa - prv[ia].xyz) + (pb - prv[ib].xyz) + (pc - prv[ic].xyz)) * (1.0 / 3.0);
  if (P.settled != 0u || P.outward == 0u) {
    if (dot(prv[i].xyz - bq + dt, n) < 0.0) { n = -n; }
  }
  let pp = pos[i];
  if (pp.w <= 0.0) { return; }
  let sd = dot(pp.xyz - bq, n);
  let sepTarget = select(P.thick, P.minSep, P.outward != 0u);
  if (sd >= sepTarget || sd < -P.maxDepth) { return; }
  let depth = sepTarget - sd;
  pos[i] = vec4f(pp.xyz + n * depth, pp.w);
  contactN[i] += vec4f(n * depth, depth);
  contactDisp[i] += vec4f(dt * depth, mu * depth);
}
`;
}

export function layerRecipWgsl(): string {
  return /* wgsl */ `
${LAYER_PARAMS_STRUCT}
@group(0) @binding(0) var<storage, read> pos: array<vec4f>;
@group(0) @binding(1) var<storage, read> prv: array<vec4f>;
@group(0) @binding(2) var<storage, read> pMeta: array<vec2f>;
@group(0) @binding(3) var<storage, read> tris: array<u32>;
@group(0) @binding(4) var<storage, read> found: array<vec4f>;
// 12 atomic<i32> per particle: [dx, dy, dz, count, cnx, cny, cnz, push, cdx, cdy, cdz, mu]
@group(0) @binding(5) var<storage, read_write> delta: array<atomic<i32>>;
@group(1) @binding(0) var<uniform> P: LayerParams;

const SCALE: f32 = ${LAYER_DELTA_SCALE}.0;

fn addRecip(v: u32, dp: vec3f, cn: vec3f, push: f32, cd: vec3f, muPush: f32) {
  let o = 12u * v;
  let cp = clamp(dp * SCALE, vec3f(-1e8), vec3f(1e8));
  let ccn = clamp(cn * SCALE, vec3f(-1e8), vec3f(1e8));
  let ccd = clamp(cd * SCALE, vec3f(-1e8), vec3f(1e8));
  atomicAdd(&delta[o], i32(round(cp.x)));
  atomicAdd(&delta[o + 1u], i32(round(cp.y)));
  atomicAdd(&delta[o + 2u], i32(round(cp.z)));
  atomicAdd(&delta[o + 3u], 1);
  atomicAdd(&delta[o + 4u], i32(round(ccn.x)));
  atomicAdd(&delta[o + 5u], i32(round(ccn.y)));
  atomicAdd(&delta[o + 6u], i32(round(ccn.z)));
  atomicAdd(&delta[o + 7u], i32(round(clamp(push * SCALE, -1e8, 1e8))));
  atomicAdd(&delta[o + 8u], i32(round(ccd.x)));
  atomicAdd(&delta[o + 9u], i32(round(ccd.y)));
  atomicAdd(&delta[o + 10u], i32(round(ccd.z)));
  atomicAdd(&delta[o + 11u], i32(round(clamp(muPush * SCALE, -1e8, 1e8))));
}

@compute @workgroup_size(${LAYER_WORKGROUP})
fn layerRecipPush(@builtin(global_invocation_id) id: vec3u) {
  let pi = id.x;
  if (pi >= P.np) { return; }
  let f0 = found[2u * pi];
  let bt = bitcast<u32>(f0.w);
  if (bt == 0xffffffffu) { return; }
  let f1 = found[2u * pi + 1u];
  let bq = f0.xyz;
  let best2 = f1.x;
  let b1 = f1.y;
  let b2 = f1.z;
  let b0 = 1.0 - b1 - b2;

  let pm = pMeta[pi];
  let i = bitcast<u32>(pm.x);
  let mu = pm.y;
  let pp = pos[i];
  let prP = prv[i].xyz;

  let v0 = tris[3u * bt];
  let v1 = tris[3u * bt + 1u];
  let v2 = tris[3u * bt + 2u];
  let pa = pos[v0];
  let pb = pos[v1];
  let pc = pos[v2];
  var n = cross(pb.xyz - pa.xyz, pc.xyz - pa.xyz);
  let nl = length(n);
  if (nl < 1e-14) { return; }
  n /= nl;

  let sd = dot(bq - pp.xyz, n);
  if (best2 - sd * sd > 0.0035 * 0.0035) { return; }

  let qp = b0 * prv[v0].xyz + b1 * prv[v1].xyz + b2 * prv[v2].xyz;
  let was = dot(qp - prP, n);
  if (P.settled != 0u && was < 0.0) {
    let outSd = -sd;
    if (pp.w <= 0.0 || outSd >= P.thick || outSd < -P.maxDepth) { return; }
    let depth = P.thick - outSd;
    let dt = ((pa.xyz - prv[v0].xyz) + (pb.xyz - prv[v1].xyz) + (pc.xyz - prv[v2].xyz)) * (1.0 / 3.0);
    addRecip(i, n * depth, n * depth, depth, dt * depth, mu * depth);
    return;
  }
  if (sd >= P.minSep || sd < -P.maxDepth) { return; }
  let depth = P.minSep - sd;
  let w0 = b0 * pa.w; let w1 = b1 * pb.w; let w2 = b2 * pc.w;
  let rawSum = b0 * w0 + b1 * w1 + b2 * w2;
  if (rawSum <= 0.0) { return; }
  let sum = max(rawSum, 0.25 * max(abs(w0), max(abs(w1), abs(w2))));
  let pd = pp.xyz - prP;
  let scale = depth / sum;
  let p0 = b0 * pa.w * scale;
  let p1 = b1 * pb.w * scale;
  let p2 = b2 * pc.w * scale;
  if (p0 > 0.0) { addRecip(v0, n * p0, n * p0, p0, pd * p0, mu * p0); }
  if (p1 > 0.0) { addRecip(v1, n * p1, n * p1, p1, pd * p1, mu * p1); }
  if (p2 > 0.0) { addRecip(v2, n * p2, n * p2, p2, pd * p2, mu * p2); }
}
`;
}

export function layerRecipApplyWgsl(): string {
  return /* wgsl */ `
${LAYER_PARAMS_STRUCT}
@group(0) @binding(0) var<storage, read_write> pos: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> contactN: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> contactDisp: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> delta: array<atomic<i32>>;
@group(1) @binding(0) var<uniform> P: LayerParams;

const INV_SCALE: f32 = ${1 / LAYER_DELTA_SCALE};

@compute @workgroup_size(${LAYER_WORKGROUP})
fn layerRecipApply(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= P.nParticles) { return; }
  let o = 12u * i;
  let cnt = atomicLoad(&delta[o + 3u]);
  if (cnt == 0) { return; }
  let inv = INV_SCALE / f32(cnt);
  let dp = vec3f(f32(atomicLoad(&delta[o])), f32(atomicLoad(&delta[o + 1u])), f32(atomicLoad(&delta[o + 2u]))) * inv;
  // Position delta dp is Jacobi-averaged by cnt to prevent overshoot, whereas normal impulse
  // (contactN) and Coulomb friction budget (contactDisp) sum across all inner vertices pressing on the triangle.
  let cn = vec4f(f32(atomicLoad(&delta[o + 4u])), f32(atomicLoad(&delta[o + 5u])), f32(atomicLoad(&delta[o + 6u])), f32(atomicLoad(&delta[o + 7u]))) * INV_SCALE;
  let cd = vec4f(f32(atomicLoad(&delta[o + 8u])), f32(atomicLoad(&delta[o + 9u])), f32(atomicLoad(&delta[o + 10u])), f32(atomicLoad(&delta[o + 11u]))) * INV_SCALE;
  let p = pos[i];
  if (p.w > 0.0) {
    pos[i] = vec4f(p.xyz + dp, p.w);
    contactN[i] += cn;
    contactDisp[i] += cd;
  }
  for (var k = 0u; k < 12u; k++) { atomicStore(&delta[o + k], 0); }
}
`;
}
