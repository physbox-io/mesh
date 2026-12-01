/**
 * Straps: flat rectangular strips sewn at both ends to two places on a garment,
 * routed smoothly clear over the body form (shoulder, neck/halter, back, direct,
 * or explicit via-points). Each strap is meshed flat as a rectangle (strain95 = 0)
 * so it appears in the flat pattern export and simulates in XPBD with both ends
 * tacked to the garment's triangles.
 */

import type { BodyFormMeasurements, GarmentStrap } from '../../types/cloth';
import { bodyFormSection, bodyLandmarks } from './bodyForm';
import { heightOver, LAP_OFF, nearestTack, SEWN_OFF, type AddOnPiece, type AddOnTack } from './garmentAddOns';
import { resolveGarmentPoint } from './garmentPoint';

type V3 = number[];

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
const unit = (a: V3): V3 => {
  const l = len(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 1];
};

const BODY_CLEAR = 0.009;
const GARMENT_CLEAR = 0.0065;
const STRAP_END_OFF = SEWN_OFF + 0.0012;

export interface StrapFormSurface {
  pts: V3[];
  tris: number[];
  normalOf: (i: number) => V3;
}

/** Sample a piecewise-linear polyline uniformly by arc length into `count + 1` points. */
function resamplePolyline(pts: V3[], count: number): { pts: V3[]; total: number } {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + len(sub(pts[i], pts[i - 1])));
  const total = cum[cum.length - 1];
  if (total < 1e-9 || count < 1) return { pts: pts.map((p) => p.slice()), total };
  const out: V3[] = [];
  for (let k = 0; k <= count; k++) {
    const s = (k / count) * total;
    let i = 1;
    while (i < cum.length - 1 && cum[i] < s) i++;
    const seg = cum[i] - cum[i - 1];
    const t = seg > 1e-12 ? Math.max(0, Math.min(1, (s - cum[i - 1]) / seg)) : 0;
    const a = pts[i - 1], b = pts[i];
    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
  }
  return { pts: out, total };
}

/** Closest point and outward normal on a triangulated surface mesh. */
export function closestOnSurface(q: V3, tris: number[], pts: V3[], normalOf: (i: number) => V3): { p: V3; n: V3; dist: number; sd: number } {
  const hit = nearestTack(q, tris, pts, normalOf, 0, false, 0);
  const p = hit.at;
  const n = unit([0, 1, 2].map((k) => hit.tack.tri.reduce((acc, id, j) => acc + hit.tack.bary[j] * normalOf(id)[k], 0)));
  const dVec = sub(q, p);
  return { p, n, dist: len(dVec), sd: dot(dVec, n) };
}

/** Push a world-space point clear of the body form, the garment, and any prior overlay pieces. */
export function pushClearOfSurfaces(
  q: V3,
  formSurf: StrapFormSurface,
  hostTris: number[],
  hostX: V3[],
  hostNormalOf: (i: number) => V3,
  bodyClear: number,
  garmentClear: number,
  priorPieces: AddOnPiece[],
): { p: V3; n: V3 } {
  let cur = q.slice();
  let outN: V3 = [0, -1, 0];
  // 1. Body form clearance (closed surface: push strictly along outward normal by deficit)
  if (formSurf.tris.length >= 3) {
    const fh = closestOnSurface(cur, formSurf.tris, formSurf.pts, formSurf.normalOf);
    outN = fh.n;
    if (fh.sd < bodyClear) cur = add(cur, scale(fh.n, bodyClear - fh.sd));
  }
  // 2. Garment surface clearance (only when directly over a garment triangle, not past an open edge)
  if (hostTris.length >= 3 && garmentClear > 0) {
    const gh = closestOnSurface(cur, hostTris, hostX, hostNormalOf);
    const dVec = sub(cur, gh.p);
    const tang = len(sub(dVec, scale(gh.n, gh.sd)));
    if (tang < 0.005 && gh.dist < 0.035) {
      outN = gh.n;
      if (gh.sd < garmentClear && gh.sd > -0.025) cur = add(cur, scale(gh.n, garmentClear - gh.sd));
    }
  }
  // 3. Prior straps / add-ons clearance (e.g. crossed straps on the back):
  // Cast from 15 mm behind `cur` along `outN` so coplanar or slightly-proud points
  // are lifted cleanly over `priorPieces` by `LAP_OFF + 2 mm`.
  if (priorPieces.length) {
    const probeBack = 0.015;
    const overH = heightOver(add(cur, scale(outN, -probeBack)), outN, priorPieces);
    if (overH > 0) {
      const lift = overH - probeBack + LAP_OFF + 0.002;
      if (lift > 0) cur = add(cur, scale(outN, lift));
    }
  }
  return { p: cur, n: outN };
}

/** Construct guide via-points in the form's local frame for a strap's `over` routing mode. */
function guideVias(
  s0: V3,
  s1: V3,
  over: GarmentStrap['over'],
  form: BodyFormMeasurements,
  mirrorSign: 1 | -1,
): V3[] {
  const L = bodyLandmarks(form);
  if (Array.isArray(over)) {
    return over.map((pt) => {
      const p = resolveGarmentPoint(pt, form);
      return [mirrorSign * p[0], p[1], p[2]];
    });
  }
  const mode = over ?? 'shoulder';
  if (mode === 'direct') return [];
  if (mode === 'neck') {
    const rNeck = form.neck / (2 * Math.PI) + 0.02;
    const zNeck = L.hpsZ + 0.02;
    const sec = bodyFormSection(form, L.hpsZ);
    const side0 = s0[0] >= 0 ? 1 : -1;
    const side1 = s1[0] >= 0 ? 1 : -1;
    return [
      [side0 * rNeck, sec.centreY - 0.015, zNeck],
      [0, sec.centreY + rNeck + 0.025, zNeck + 0.012],
      [side1 * rNeck, sec.centreY - 0.015, zNeck],
    ];
  }
  if (mode === 'back') {
    const zMid = Math.min(L.hpsZ - 0.02, Math.max(L.crotchZ, (s0[2] + s1[2]) * 0.5));
    const sec = bodyFormSection(form, zMid);
    const maxR = sec.radii.reduce((m, r) => Math.max(m, r), 0.12);
    return [[(s0[0] + s1[0]) * 0.5, sec.centreY + maxR + 0.035, zMid]];
  }
  // Default: 'shoulder'
  const rNeck = form.neck / (2 * Math.PI) + 0.018;
  const maxSh = Math.max(rNeck + 0.02, Math.abs(L.shoulderPoint[0]) * 0.9);
  const xAvg = (s0[0] + s1[0]) * 0.5;
  const side = Math.abs(xAvg) > 0.005 ? Math.sign(xAvg) : (Math.abs(s0[0]) > 0.005 ? Math.sign(s0[0]) : mirrorSign);
  const xSh = side * Math.max(rNeck, Math.min(maxSh, Math.abs(xAvg)));
  const frac = Math.max(0, Math.min(1, (Math.abs(xSh) - rNeck) / Math.max(0.01, maxSh - rNeck)));
  const zSh = L.hpsZ * (1 - frac) + L.shoulderZ * frac + 0.038;
  const secMid = bodyFormSection(form, Math.min(L.hpsZ, Math.max(s0[2], s1[2], L.bustZ)));
  const maxR = secMid.radii.reduce((m, r) => Math.max(m, r), 0.12);
  const frontY = s0[1] < s1[1] ? s0[1] : s1[1];
  const backY = s0[1] < s1[1] ? s1[1] : s0[1];
  const pFrontUp: V3 = [s0[0] * 0.4 + xSh * 0.6, Math.min(frontY, secMid.centreY - maxR * 0.65) - 0.02, (s0[2] + zSh) * 0.5 + 0.015];
  const pTop: V3 = [xSh, secMid.centreY, zSh];
  const pBackUp: V3 = [s1[0] * 0.4 + xSh * 0.6, Math.max(backY, secMid.centreY + maxR * 0.65) + 0.02, (s1[2] + zSh) * 0.5 + 0.015];
  return s0[1] <= s1[1] ? [pFrontUp, pTop, pBackUp] : [pBackUp, pTop, pFrontUp];
}

function buildOneStrap(
  name: string,
  strap: GarmentStrap,
  source: string,
  mirrorSign: 1 | -1,
  form: BodyFormMeasurements,
  toWorld: (p: V3) => V3,
  fromWorld: (p: V3) => V3,
  hostX: V3[],
  hostTris: number[],
  hostNormalOf: (i: number) => V3,
  formSurf: StrapFormSurface,
  spacing: number,
  colour: number[],
  priorPieces: AddOnPiece[],
): AddOnPiece | null {
  if (hostTris.length < 3) return null;
  const rawFrom = resolveGarmentPoint(strap.from, form);
  const rawTo = resolveGarmentPoint(strap.to, form);
  const pFromW = toWorld([mirrorSign * rawFrom[0], rawFrom[1], rawFrom[2]]);
  const pToW = toWorld([mirrorSign * rawTo[0], rawTo[1], rawTo[2]]);

  // Snap both endpoints to the garment surface
  const end0 = nearestTack(pFromW, hostTris, hostX, hostNormalOf, STRAP_END_OFF, false, 0).at;
  const end1 = nearestTack(pToW, hostTris, hostX, hostNormalOf, STRAP_END_OFF, false, 0).at;
  if (len(sub(end1, end0)) < 1e-4) return null;

  const s0 = fromWorld(end0);
  const s1 = fromWorld(end1);
  const vias = guideVias(s0, s1, strap.over, form, mirrorSign).map(toWorld);
  const guide = [end0, ...vias, end1];

  // Sample guide and relax + push clear over body form & garment
  const RELAX_N = 32;
  const pts = resamplePolyline(guide, RELAX_N).pts;
  const normals: V3[] = pts.map(() => [0, -1, 0]);
  for (let iter = 0; iter < 36; iter++) {
    for (let i = 1; i < RELAX_N; i++) {
      const mid = scale(add(pts[i - 1], pts[i + 1]), 0.5);
      const next = add(scale(pts[i], 0.45), scale(mid, 0.55));
      const endBlend = Math.min(1, Math.min(i, RELAX_N - i) / 3);
      const gClear = SEWN_OFF + (GARMENT_CLEAR - SEWN_OFF) * endBlend;
      const pushed = pushClearOfSurfaces(next, formSurf, hostTris, hostX, hostNormalOf, BODY_CLEAR, gClear, priorPieces);
      pts[i] = pushed.p;
      normals[i] = pushed.n;
    }
  }
  // Endpoint normals from garment
  normals[0] = closestOnSurface(pts[0], hostTris, hostX, hostNormalOf).n;
  normals[RELAX_N] = closestOnSurface(pts[RELAX_N], hostTris, hostX, hostNormalOf).n;

  // Arc-length re-parameterize for uniform flat-strip meshing
  const rough = resamplePolyline(pts, RELAX_N);
  const totalLen = rough.total;
  if (totalLen < 1e-4) return null;
  const width = Math.max(0.004, strap.width ?? 0.02);
  const stepAlong = Math.min(spacing, Math.max(0.01, totalLen / 32));
  const nAlong = Math.max(8, Math.ceil(totalLen / stepAlong));
  const nAcross = width > 0.018 ? 2 : 1;

  const { pts: C, total: L } = resamplePolyline(pts, nAlong);
  // Compute outward normals along C and smooth them to prevent twisting
  const N: V3[] = C.map((p, i) => {
    if (i === 0 || i === nAlong) return closestOnSurface(p, hostTris, hostX, hostNormalOf).n;
    const fh = formSurf.tris.length >= 3 ? closestOnSurface(p, formSurf.tris, formSurf.pts, formSurf.normalOf) : null;
    const gh = closestOnSurface(p, hostTris, hostX, hostNormalOf);
    return gh.dist < 0.025 ? gh.n : (fh ? fh.n : gh.n);
  });
  const T: V3[] = C.map((_, i) => {
    const a = C[Math.max(0, i - 1)], b = C[Math.min(nAlong, i + 1)];
    return unit(sub(b, a));
  });
  // Orthogonalize and smooth normals along the path
  for (let pass = 0; pass < 6; pass++) {
    for (let i = 0; i <= nAlong; i++) {
      let n = N[i];
      if (i > 0 && i < nAlong) n = add(scale(N[i], 0.5), scale(add(N[i - 1], N[i + 1]), 0.25));
      n = sub(n, scale(T[i], dot(n, T[i])));
      if (len(n) < 1e-6) n = i > 0 ? N[i - 1] : [0, -1, 0];
      N[i] = unit(n);
    }
  }

  const cols = nAcross + 1;
  const idx = (i: number, j: number) => i * cols + j;
  const uv: number[][] = [];
  const start: V3[] = [];
  const facing: V3[] = [];
  const tacks: AddOnTack[] = [];

  for (let i = 0; i <= nAlong; i++) {
    const u = (i / nAlong) * L;
    const B = unit(cross(N[i], T[i]));
    const isEnd = i === 0 || i === nAlong;
    const endBlend = Math.min(1, Math.min(i, nAlong - i) / 2);
    const gClear = STRAP_END_OFF + (GARMENT_CLEAR - STRAP_END_OFF) * endBlend;
    for (let j = 0; j <= nAcross; j++) {
      const v = -width / 2 + (j / nAcross) * width;
      const local = idx(i, j);
      uv.push([u, v]);
      facing.push(N[i]);
      const rawPos = add(C[i], scale(B, v));
      if (isEnd) {
        const hit = nearestTack(rawPos, hostTris, hostX, hostNormalOf, STRAP_END_OFF, false, local);
        tacks.push(hit.tack);
        start.push(hit.at);
      } else {
        const pushed = pushClearOfSurfaces(rawPos, formSurf, hostTris, hostX, hostNormalOf, BODY_CLEAR, gClear, priorPieces);
        start.push(pushed.p);
      }
    }
  }

  // Triangulate rectangular grid (CCW in (u, v))
  const tris: number[] = [];
  for (let i = 0; i < nAlong; i++) {
    for (let j = 0; j < nAcross; j++) {
      const a = idx(i, j), b = idx(i + 1, j), c = idx(i + 1, j + 1), d = idx(i, j + 1);
      tris.push(a, b, c, a, c, d);
    }
  }

  // CCW perimeter outline
  const outline: number[] = [];
  for (let i = 0; i < nAlong; i++) outline.push(idx(i, 0));
  for (let j = 0; j < nAcross; j++) outline.push(idx(nAlong, j));
  for (let i = nAlong; i > 0; i--) outline.push(idx(i, nAcross));
  for (let j = nAcross; j > 0; j--) outline.push(idx(0, j));

  return {
    name,
    rgba: strap.rgba ?? colour,
    ...(strap.rgba ? {} : { tint: 1 }),
    ...(strap.material ? { material: strap.material } : {}),
    ...(strap.pattern ? { pattern: strap.pattern } : {}),
    ...(strap.grain ? { grain: strap.grain } : {}),
    uv,
    tris,
    outline,
    start,
    tacks,
    facing,
    strain95: 0,
    source,
  };
}

/** Build all strap pieces for a garment draft. */
export function strapPieces(
  straps: GarmentStrap[],
  form: BodyFormMeasurements,
  toWorld: (p: V3) => V3,
  fromWorld: (p: V3) => V3,
  hostX: V3[],
  hostTris: number[],
  hostNormalOf: (i: number) => V3,
  formSurf: StrapFormSurface,
  spacing: number,
  colour: number[],
  below: AddOnPiece[] = [],
): AddOnPiece[] {
  const out: AddOnPiece[] = [];
  straps.forEach((strap, k) => {
    const base = strap.name || `strap${k + 1}`;
    const source = `straps.${k}`;
    if (strap.mirror) {
      const nameL = `${base}L`;
      const nameR = `${base}R`;
      const left = buildOneStrap(nameL, strap, source, 1, form, toWorld, fromWorld, hostX, hostTris, hostNormalOf, formSurf, spacing, colour, [...below, ...out]);
      if (left) out.push(left);
      const right = buildOneStrap(nameR, strap, source, -1, form, toWorld, fromWorld, hostX, hostTris, hostNormalOf, formSurf, spacing, colour, [...below, ...out]);
      if (right) {
        if (left) { left.mirror = nameR; right.mirror = nameL; }
        out.push(right);
      }
    } else {
      const piece = buildOneStrap(base, strap, source, 1, form, toWorld, fromWorld, hostX, hostTris, hostNormalOf, formSurf, spacing, colour, [...below, ...out]);
      if (piece) out.push(piece);
    }
  });
  return out;
}
