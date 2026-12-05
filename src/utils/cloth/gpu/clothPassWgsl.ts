/**
 * The stretch pass's kernels in WGSL: every constraint kind of clothKernels,
 * line for line in single precision, over the records of clothGpuPack.
 * Positions are vec4 (xyz, inverse mass in w). `clock[0]` is the sim's time
 * (elastics wind in over their first 0.35 s), `clock[1]` the substep squared.
 *
 * Entry points: `wide`, a thread a record of one segment (its range in a
 * dynamic-offset uniform); `batched`, one workgroup solving a run of
 * segments in turn, behind a barrier after each.
 */

import { BATCH_SEGMENTS, BEND_SAVE, STITCH, STITCH_SETTLE, TACK, TACK_CLAMP } from './clothGpuPack';
import { BEND, BEND_DAMP_TAU, DIST, ELASTIC, LIMIT, ROD_BEND, ROD_LINK } from '../clothKernels';

export const WIDE_WORKGROUP = 64;

export function passWgsl(batchWorkgroup: number): string {
  return /* wgsl */ `
struct Rec { p: vec4u, k: vec4f, rest: f32, alt: f32, alpha: f32, sgn: f32 }
@group(0) @binding(0) var<storage, read_write> pos: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> recs: array<Rec>;
@group(0) @binding(2) var<storage, read_write> lam: array<f32>;
/** Each bend's curvature after its last solve (telemetry). */
@group(0) @binding(3) var<storage, read_write> curC: array<f32>;
@group(0) @binding(4) var<storage, read> clock: array<f32>;
/** Each particle's extra gap from self contact (its half thickness and more), which tacks hold off by too. */
@group(0) @binding(5) var<storage, read> extra: array<f32>;

fn sDist(r: u32, h2: f32) {
  let c = recs[r];
  let pa = pos[c.p.x]; let pb = pos[c.p.y];
  let ws = pa.w + pb.w;
  if (ws <= 0.0) { return; }
  let d = pa.xyz - pb.xyz; let len = length(d);
  if (len < 1e-12) { return; }
  let tgt = select(select(len, c.alt, len < c.alt), c.rest, len > c.rest);
  let l0 = lam[r];
  if (tgt == len && l0 == 0.0) { return; }
  let at = c.alpha / h2;
  var dl = (-(len - tgt) - at * l0) / (ws + at);
  // The slack band: a multiplier cannot change sign there.
  if (c.alt < c.rest && len >= c.alt && len <= c.rest && l0 * (l0 + dl) <= 0.0) { dl = -l0; }
  lam[r] = l0 + dl;
  let s = d * (dl / len);
  pos[c.p.x] = vec4f(pa.xyz + pa.w * s, pa.w); pos[c.p.y] = vec4f(pb.xyz - pb.w * s, pb.w);
}

fn sElastic(r: u32, h2: f32) {
  let c = recs[r];
  let pa = pos[c.p.x]; let pb = pos[c.p.y];
  let ws = pa.w + pb.w;
  if (ws <= 0.0) { return; }
  let d = pa.xyz - pb.xyz; let len = length(d);
  if (len < 1e-12) { return; }
  let rest = c.alt + (c.rest - c.alt) * min(1.0, clock[0] / 0.35);
  let l0 = lam[r];
  if (len <= rest && l0 == 0.0) { return; }
  let at = c.alpha / h2;
  var dl = (-(len - rest) - at * l0) / (ws + at);
  if (l0 + dl > 0.0) { dl = -l0; }
  if (dl == 0.0) { return; }
  lam[r] = l0 + dl;
  let s = d * (dl / len);
  pos[c.p.x] = vec4f(pa.xyz + pa.w * s, pa.w); pos[c.p.y] = vec4f(pb.xyz - pb.w * s, pb.w);
}

fn sLimit(r: u32) {
  let c = recs[r];
  let pa = pos[c.p.x]; let pb = pos[c.p.y];
  let d = pa.xyz - pb.xyz; let len2 = dot(d, d);
  if (len2 <= c.rest * c.rest) { return; }
  let ws = pa.w + pb.w;
  if (ws <= 0.0) { return; }
  let len = sqrt(len2);
  let s = d * ((len - c.rest) / (ws * len));
  pos[c.p.x] = vec4f(pa.xyz - pa.w * s, pa.w); pos[c.p.y] = vec4f(pb.xyz + pb.w * s, pb.w);
}

fn sRodLink(r: u32) {
  let c = recs[r];
  let pa = pos[c.p.x]; let pb = pos[c.p.y];
  let ws = pa.w + pb.w;
  if (ws <= 0.0) { return; }
  let d = pa.xyz - pb.xyz; let len = length(d);
  if (len < 1e-12) { return; }
  let s = d * ((len - c.rest) / (ws * len));
  pos[c.p.x] = vec4f(pa.xyz - pa.w * s, pa.w); pos[c.p.y] = vec4f(pb.xyz + pb.w * s, pb.w);
}

fn sRodBend(r: u32, h2: f32) {
  let c = recs[r];
  let pa = pos[c.p.x]; let pb = pos[c.p.y]; let pc = pos[c.p.z];
  let wSum = pa.w + pc.w + 4.0 * pb.w;
  if (wSum <= 0.0) { return; }
  let v = pa.xyz + pc.xyz - 2.0 * pb.xyz; let len = length(v);
  var n: vec3f; var cv: f32;
  if (c.rest > 1e-9) {
    // The rest bend's direction carried into the plane across the chord.
    let ch = pc.xyz - pa.xyz; let ch2 = dot(ch, ch);
    var dir = c.k.xyz;
    if (ch2 > 1e-12) { dir = dir - (dot(dir, ch) / ch2) * ch; }
    let dlDir = length(dir);
    if (dlDir > 1e-9) {
      dir = dir / dlDir;
      if (len > 0.25 * c.rest && dot(v, dir) > 0.0) { recs[r].k = vec4f(v / len, 0.0); }
      if (len > 1e-9 && dot(v, dir) >= 0.0) { n = v / len; cv = len; }
      else { n = dir; cv = dot(v, dir); }
    } else {
      if (len < 1e-12) { return; }
      n = v / len; cv = len;
    }
  } else {
    if (len < 1e-12) { return; }
    n = v / len; cv = len;
  }
  let at = c.alpha / h2; let l0 = lam[r];
  let dl = (-(cv - c.rest) - at * l0) / (wSum + at);
  lam[r] = l0 + dl;
  pos[c.p.x] = vec4f(pa.xyz + pa.w * dl * n, pa.w);
  pos[c.p.z] = vec4f(pc.xyz + pc.w * dl * n, pc.w);
  pos[c.p.y] = vec4f(pb.xyz - 2.0 * pb.w * dl * n, pb.w);
}

fn sBend(r: u32, h2: f32, saveCurC: bool) {
  let c = recs[r];
  let p0 = pos[c.p.x]; let p1 = pos[c.p.y]; let p2 = pos[c.p.z]; let p3 = pos[c.p.w];
  if (p0.w + p1.w + p2.w + p3.w <= 0.0) { return; }
  let e = p1.xyz - p0.xyz;
  let l2 = dot(e, e);
  if (l2 < 1e-16) { return; }
  let e1 = p2.xyz - p0.xyz;
  let e2 = p3.xyz - p0.xyz;
  let n1 = cross(e, e1);
  let n2 = cross(e2, e);
  let n12 = dot(n1, n1);
  let n22 = dot(n2, n2);
  if (n12 < 1e-20 || n22 < 1e-20) { return; }
  let l = sqrt(l2);
  // Exact triple-product identity: (n2 x n1) . e = |e|^2 (n1 . e2), matching CPU solveBendsRange 1-to-1.
  let dotN = dot(n1, n2);
  let sinScaled = dot(n1, e2) * l;
  var theta: f32;
  if (dotN > 0.0 && sinScaled * sinScaled < 1e-4 * dotN * dotN) {
    let ratio = sinScaled / dotN;
    theta = ratio * (1.0 - ratio * ratio * (1.0 / 3.0));
  } else {
    theta = atan2(sinScaled, dotN);
  }
  let prevTheta = curC[r];
  var dTheta = theta - prevTheta;
  if (dTheta > 3.14159265) { dTheta = dTheta - 6.28318531; }
  else if (dTheta < -3.14159265) { dTheta = dTheta + 6.28318531; }
  var C = theta - c.rest;
  if (C > 3.14159265) { C = C - 6.28318531; }
  else if (C < -3.14159265) { C = C + 6.28318531; }
  let l0 = lam[r];
  if (abs(C) < 1e-9 && abs(dTheta) < 1e-9 && l0 == 0.0) {
    if (saveCurC) { curC[r] = theta; }
    return;
  }
  let q2 = n1 * (l / n12);
  let q3 = n2 * (l / n22);
  let invL2 = 1.0 / l2;
  let t1 = dot(e1, e) * invL2;
  let t2 = dot(e2, e) * invL2;
  let q1 = -t1 * q2 - t2 * q3;
  let q0 = -q1 - q2 - q3;
  let den = p0.w * dot(q0, q0) + p1.w * dot(q1, q1) + p2.w * dot(q2, q2) + p3.w * dot(q3, q3);
  if (den <= 1e-20) {
    if (saveCurC) { curC[r] = theta; }
    return;
  }
  let at = c.alpha / h2;
  let gamma = ${BEND_DAMP_TAU} / sqrt(h2);
  let dl = (-C - at * l0 - gamma * dTheta) / ((1.0 + gamma) * den + at);
  lam[r] = l0 + dl;
  pos[c.p.x] = vec4f(p0.xyz + (p0.w * dl) * q0, p0.w);
  pos[c.p.y] = vec4f(p1.xyz + (p1.w * dl) * q1, p1.w);
  pos[c.p.z] = vec4f(p2.xyz + (p2.w * dl) * q2, p2.w);
  pos[c.p.w] = vec4f(p3.xyz + (p3.w * dl) * q3, p3.w);
  if (saveCurC) {
    var nextTheta = theta + den * dl;
    if (nextTheta > 3.14159265) { nextTheta = nextTheta - 6.28318531; }
    else if (nextTheta < -3.14159265) { nextTheta = nextTheta + 6.28318531; }
    curC[r] = nextTheta;
  }
}

// A stitch closing from its starting gap to nothing over its sew time (a zip's pair from where its slider ran it together).
fn sStitch(r: u32) {
  let c = recs[r];
  if (c.sgn == 0.0) { return; }
  let rest = select(c.rest * (1.0 - min(1.0, clock[0] / c.alpha)), c.alt, c.alpha <= 0.0);
  let pa = pos[c.p.x]; let pb = pos[c.p.y];
  let ws = pa.w + pb.w;
  if (ws <= 0.0) { return; }
  let d = pa.xyz - pb.xyz; let len = length(d);
  if (len < 1e-12) { return; }
  let s = d * ((len - rest) / (ws * len));
  pos[c.p.x] = vec4f(pa.xyz - pa.w * s, pa.w); pos[c.p.y] = vec4f(pb.xyz + pb.w * s, pb.w);
}

// A tack: its point held at the offset out along the normal of the triangle under it, both ways by inverse mass.
fn sTack(r: u32) {
  let c = recs[r];
  let pp = pos[c.p.x]; let pa = pos[c.p.y]; let pb = pos[c.p.z]; let pc = pos[c.p.w];
  var n = cross(pb.xyz - pa.xyz, pc.xyz - pa.xyz);
  let nl = length(n);
  if (nl < 1e-12) { return; }
  n = n / nl;
  let W = c.k.xyz;
  let ex = extra[c.p.x] + W.x * extra[c.p.y] + W.y * extra[c.p.z] + W.z * extra[c.p.w];
  let off = select(c.k.w + ex, c.k.w - ex, c.k.w < 0.0);
  let tgt = W.x * pa.xyz + W.y * pb.xyz + W.z * pc.xyz + n * off;
  var e = pp.xyz - tgt;
  if (c.sgn != 0.0) { let o = dot(e, n); if (o > 0.0) { e = e - o * n; } }
  let ws = pp.w + W.x * W.x * pa.w + W.y * W.y * pb.w + W.z * W.z * pc.w;
  if (ws <= 0.0) { return; }
  pos[c.p.x] = vec4f(pp.xyz - (pp.w / ws) * e, pp.w);
  pos[c.p.y] = vec4f(pa.xyz + (W.x * pa.w / ws) * e, pa.w);
  pos[c.p.z] = vec4f(pb.xyz + (W.y * pb.w / ws) * e, pb.w);
  pos[c.p.w] = vec4f(pc.xyz + (W.z * pc.w / ws) * e, pc.w);
}

// In settle, only stitches with sew <= 0 close in place (sew > 0 seams stay open until phased pre-sew).
fn sStitchSettle(r: u32) {
  let c = recs[r];
  if (c.sgn == 0.0 || c.alpha > 0.0) { return; }
  let pa = pos[c.p.x]; let pb = pos[c.p.y];
  let ws = pa.w + pb.w;
  if (ws <= 0.0) { return; }
  let d = pa.xyz - pb.xyz; let len = length(d);
  if (len < 1e-12) { return; }
  let s = d * (1.0 / ws);
  pos[c.p.x] = vec4f(pa.xyz - pa.w * s, pa.w); pos[c.p.y] = vec4f(pb.xyz + pb.w * s, pb.w);
}

// One-way outward tack clamp after final rigid-body collision so collider-clamped hosts still lift lapels/collars.
fn sTackClamp(r: u32) {
  let c = recs[r];
  if (c.k.w <= 0.0) { return; }
  let pp = pos[c.p.x];
  if (pp.w <= 0.0) { return; }
  let pa = pos[c.p.y]; let pb = pos[c.p.z]; let pc = pos[c.p.w];
  var n = cross(pb.xyz - pa.xyz, pc.xyz - pa.xyz);
  let nl = length(n);
  if (nl < 1e-12) { return; }
  n = n / nl;
  let W = c.k.xyz;
  let ex = extra[c.p.x] + W.x * extra[c.p.y] + W.y * extra[c.p.z] + W.z * extra[c.p.w];
  let off = c.k.w + ex;
  let tgt = W.x * pa.xyz + W.y * pb.xyz + W.z * pc.xyz + n * off;
  let dn = dot(pp.xyz - tgt, n);
  if (dn < 0.0) {
    pos[c.p.x] = vec4f(pp.xyz - dn * n, pp.w);
  }
}

fn solve(kind: u32, r: u32) {
  let h2 = clock[1];
  switch kind {
    case ${DIST}u: { sDist(r, h2); }
    case ${ELASTIC}u: { sElastic(r, h2); }
    case ${LIMIT}u: { sLimit(r); }
    case ${ROD_LINK}u: { sRodLink(r); }
    case ${ROD_BEND}u: { sRodBend(r, h2); }
    case ${BEND}u: { sBend(r, h2, false); }
    case ${BEND_SAVE}u: { sBend(r, h2, true); }
    case ${STITCH}u: { sStitch(r); }
    case ${TACK}u: { sTack(r); }
    case ${STITCH_SETTLE}u: { sStitchSettle(r); }
    case ${TACK_CLAMP}u: { sTackClamp(r); }
    default: {}
  }
}

struct Wide { kind: u32, start: u32, count: u32, pad: u32 }
@group(1) @binding(0) var<uniform> wideSeg: Wide;
@compute @workgroup_size(${WIDE_WORKGROUP}) fn wide(@builtin(global_invocation_id) id: vec3u) {
  if (id.x < wideSeg.count) { solve(wideSeg.kind, wideSeg.start + id.x); }
}

struct Batch { n: u32, p0: u32, p1: u32, p2: u32, seg: array<vec4u, ${BATCH_SEGMENTS}> }
@group(1) @binding(1) var<uniform> batch: Batch;
@compute @workgroup_size(${batchWorkgroup}) fn batched(@builtin(local_invocation_index) lid: u32) {
  for (var i = 0u; i < batch.n; i++) {
    let s = batch.seg[i];
    for (var r = s.y + lid; r < s.z; r += ${batchWorkgroup}u) { solve(s.x, r); }
    storageBarrier(); workgroupBarrier();
  }
}
`;
}
