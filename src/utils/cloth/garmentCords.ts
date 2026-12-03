/**
 * Cords: thread and tie (lacing, drawstrings, and ties/bows).
 *
 * - `lacing`: criss-crosses across an opening between `pairs` eyelet points on
 *   the two lips, adding elastic tension constraints that draw the lips
 *   together by `pull`, rendering the laced cord segments and optional tails/bow.
 * - `drawstring`: threads along a casing/edge (`along`, e.g. 'waist', 'hem',
 *   'hoodFace', 'neckline'), gathering the edge circumference by `pull` via
 *   XPBD elastic constraints and adding hanging cord tails / bow at the exit.
 * - `tie`: anchored at `from` (or spanning `from` to `to`, or on `along`) with
 *   hanging tails and optional `bow: true` loops that simulate under gravity
 *   and collide with the body and garment.
 */

import type { BodyFormMeasurements, GarmentCord } from '../../types/cloth';
import { nearestTack, SEWN_OFF, type AddOnPiece, type AddOnTack } from './garmentAddOns';
import { resolveGarmentPoint } from './garmentPoint';
import { closestOnSurface, pushClearOfSurfaces, type StrapFormSurface } from './garmentStraps';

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

const BODY_CLEAR = 0.008;
const DEFAULT_CORD_RGBA = [0.92, 0.9, 0.85, 1];

export interface CordBuildResult {
  pieces: AddOnPiece[];
  /** Drawstring elastic runs along garment lines. */
  elasticRuns: { run: number[]; closed: boolean; ratio: number; stiffness: number }[];
  /** Pairwise elastic tension constraints (lacing across opening lips, or tie between two points). */
  pairElastics: { a: number; b: number; rest: number; flat: number; alpha: number }[];
}

/** Build a narrow ribbon AddOnPiece along a 3D centerline polyline. */
function cordRibbon(
  name: string,
  pts: V3[],
  normals: V3[],
  radius: number,
  rgba: number[],
  source: string,
  hostTris: number[],
  hostX: V3[],
  hostNormalOf: (i: number) => V3,
  tackMode: 'both' | 'start' | 'none',
  endOff: number | [number, number],
  pressed = false,
): AddOnPiece | null {
  if (pts.length < 2) return null;
  const [offStart, offEnd] = Array.isArray(endOff) ? endOff : [endOff, endOff];
  const width = Math.max(0.003, 2 * radius);
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + len(sub(pts[i], pts[i - 1])));
  if (cum[cum.length - 1] < 1e-5) return null;

  const n = pts.length;
  const uv: number[][] = [];
  const start: V3[] = [];
  const facing: V3[] = [];
  const tacks: AddOnTack[] = [];

  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
    const T = unit(sub(b, a));
    let N = sub(normals[i], scale(T, dot(normals[i], T)));
    if (len(N) < 1e-6) N = Math.abs(T[2]) < 0.9 ? unit(cross(T, [0, 0, 1])) : unit(cross(T, [1, 0, 0]));
    else N = unit(N);
    const B = unit(cross(N, T));
    const tackHere = (tackMode === 'both' && (i === 0 || i === n - 1)) || (tackMode === 'start' && i === 0);
    const hereOff = i === 0 ? offStart : offEnd;
    for (let j = 0; j < 2; j++) {
      const v = j === 0 ? -width / 2 : width / 2;
      const local = i * 2 + j;
      uv.push([cum[i], v]);
      facing.push(N);
      const raw = add(pts[i], scale(B, v));
      if (tackHere && hostTris.length >= 3) {
        const hit = nearestTack(raw, hostTris, hostX, hostNormalOf, hereOff, false, local);
        tacks.push(hit.tack);
        start.push(hit.at);
      } else {
        start.push(raw);
      }
    }
  }

  const tris: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const a = i * 2, b = (i + 1) * 2, c = (i + 1) * 2 + 1, d = i * 2 + 1;
    tris.push(a, b, c, a, c, d);
  }
  const outline: number[] = [];
  for (let i = 0; i < n; i++) outline.push(i * 2);
  for (let i = n - 1; i >= 0; i--) outline.push(i * 2 + 1);

  return {
    name,
    rgba,
    material: 'canvas',
    materialOverrides: {
      arealDensity: 0.35,
      young: 3e5,
      thickness: Math.max(0.001, radius),
      bending: true,
      bendFactor: pressed ? 0.45 : 0.15,
    },
    uv,
    tris,
    outline,
    start,
    tacks,
    facing,
    ...(pressed ? { pressed: true } : {}),
    strain95: 0,
    source,
    noPattern: true,
  };
}

/** Build hanging tails and optional bow loops anchored at `anchorPos`. */
function buildBowAndTails(
  baseName: string,
  anchorPos: V3,
  outN: V3,
  sideAxis: V3,
  radius: number,
  tailLen: number,
  bow: boolean,
  rgba: number[],
  source: string,
  baseOff: number,
  hostTris: number[],
  hostX: V3[],
  hostNormalOf: (i: number) => V3,
  formSurf: StrapFormSurface,
  priorPieces: AddOnPiece[],
): AddOnPiece[] {
  const out: AddOnPiece[] = [];
  // Orthogonalize sideAxis and down against outN
  let T = sub(sideAxis, scale(outN, dot(sideAxis, outN)));
  if (len(T) < 1e-6) T = Math.abs(outN[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  T = unit(T);
  let D = sub([0, 0, -1], scale(outN, dot([0, 0, -1], outN)));
  if (len(D) < 1e-6) D = unit(cross(outN, T));
  else D = unit(D);

  // Two hanging tails (left & right, starting slightly below the knot and splayed apart so 0 crossings)
  const tailOff = baseOff + 0.002;
  if (tailLen > 0.005) {
    const nSeg = Math.max(5, Math.ceil(tailLen / 0.02));
    for (const sgn of [-1, 1] as const) {
      const pts: V3[] = [];
      const norms: V3[] = [];
      for (let i = 0; i <= nSeg; i++) {
        const f = i / nSeg;
        const spread = sgn * (0.007 + 0.018 * f);
        const lift = tailOff + 0.004 * Math.sin(Math.min(1, f * 2) * Math.PI * 0.5);
        const downOff = 0.008 + f * tailLen;
        const raw = add(add(add(anchorPos, scale(outN, lift)), scale(T, spread)), scale(D, downOff));
        if (i === 0) {
          pts.push(raw);
          norms.push(outN);
        } else {
          const pushed = pushClearOfSurfaces(raw, formSurf, hostTris, hostX, hostNormalOf, BODY_CLEAR, tailOff + 0.002, [...priorPieces, ...out]);
          pts.push(pushed.p);
          norms.push(pushed.n);
        }
      }
      const piece = cordRibbon(
        `${baseName}_tail${sgn > 0 ? 'L' : 'R'}`,
        pts,
        norms,
        radius,
        rgba,
        source,
        hostTris,
        hostX,
        hostNormalOf,
        'start',
        tailOff,
        false,
      );
      if (piece) out.push(piece);
    }
  }

  // Optional tied bow: two symmetric 3D teardrop loops standing proud of the tails, with separated start/end offsets
  if (bow) {
    const bowOff0 = tailOff + Math.max(0.007, 3 * radius);
    const bowOff1 = bowOff0 + Math.max(0.005, 2.5 * radius);
    const loopW = Math.max(0.032, Math.min(0.055, (tailLen || 0.12) * 0.35));
    const loopH = loopW * 0.42;
    const nLoop = 10;
    for (const sgn of [-1, 1] as const) {
      // Stagger left/right loop tack offsets slightly along the outward normal
      // so endpoints that snap to the same opening-edge vertex cannot coincide.
      const sideOff = sgn > 0 ? Math.max(0.002, radius) : 0;
      const off0 = bowOff0 + sideOff;
      const off1 = bowOff1 + sideOff;
      const pts: V3[] = [];
      const norms: V3[] = [];
      for (let i = 0; i <= nLoop; i++) {
        const f = i / nLoop;
        const theta = f * Math.PI; // 0 -> PI teardrop
        const alongSide = sgn * (0.006 + loopW * Math.sin(theta));
        // Outgoing half (f < 0.5) arches up (-D), returning half (f > 0.5) returns lower (+D)
        const alongDown = -loopH * Math.sin(2 * theta) * 0.5 + (f - 0.5) * 0.009;
        const proud = off0 + (off1 - off0) * f + 0.005 * Math.sin(theta);
        const raw = add(add(add(anchorPos, scale(outN, proud)), scale(T, alongSide)), scale(D, alongDown));
        if (i === 0 || i === nLoop) {
          pts.push(raw);
          norms.push(outN);
        } else {
          const pushed = pushClearOfSurfaces(raw, formSurf, hostTris, hostX, hostNormalOf, BODY_CLEAR, off0, [...priorPieces, ...out]);
          pts.push(pushed.p);
          norms.push(pushed.n);
        }
      }
      const piece = cordRibbon(
        `${baseName}_bow${sgn > 0 ? 'L' : 'R'}`,
        pts,
        norms,
        radius * 1.15,
        rgba,
        source,
        hostTris,
        hostX,
        hostNormalOf,
        'both',
        [off0, off1],
        true,
      );
      if (piece) out.push(piece);
    }
  }
  return out;
}

/** Build a smooth path between two world points pushed clear of body & garment. */
function bridgePath(
  a: V3,
  b: V3,
  outOff: number,
  formSurf: StrapFormSurface,
  hostTris: number[],
  hostX: V3[],
  hostNormalOf: (i: number) => V3,
  priorPieces: AddOnPiece[],
  nSeg = 5,
): { pts: V3[]; norms: V3[] } {
  const pts: V3[] = [];
  const norms: V3[] = [];
  for (let i = 0; i <= nSeg; i++) {
    const f = i / nSeg;
    const raw = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
    const gh = hostTris.length >= 3 ? closestOnSurface(raw, hostTris, hostX, hostNormalOf) : null;
    if (i === 0 || i === nSeg) {
      pts.push(raw);
      norms.push(gh ? gh.n : [0, -1, 0]);
    } else {
      const pushed = pushClearOfSurfaces(raw, formSurf, hostTris, hostX, hostNormalOf, BODY_CLEAR, outOff, priorPieces);
      pts.push(pushed.p);
      norms.push(pushed.n);
    }
  }
  return { pts, norms };
}

/** Build all cords (lacing, drawstrings, ties) for a garment draft. */
export function cordPieces(
  cords: GarmentCord[],
  form: BodyFormMeasurements,
  runsOf: (along: string) => { run: number[]; closed: boolean }[],
  sampleRun: (run: number[], closed: boolean, span?: [number, number]) => { particle: number; u: number }[],
  lipsAt: (g: number) => number[],
  toWorld: (p: V3) => V3,
  hostX: V3[],
  hostTris: number[],
  hostNormalOf: (i: number) => V3,
  formSurf: StrapFormSurface,
  below: AddOnPiece[] = [],
  warnings?: string[],
): CordBuildResult {
  const pieces: AddOnPiece[] = [];
  const elasticRuns: CordBuildResult['elasticRuns'] = [];
  const pairElastics: CordBuildResult['pairElastics'] = [];

  // Precompute inward direction into cloth for each garment particle (for eyelet inset on open lips)
  const inwardSum = new Map<number, V3>();
  for (let t = 0; t < hostTris.length; t += 3) {
    const ids = [hostTris[t], hostTris[t + 1], hostTris[t + 2]];
    const c = [0, 1, 2].map((k) => (hostX[ids[0]][k] + hostX[ids[1]][k] + hostX[ids[2]][k]) / 3);
    for (const p of ids) {
      const acc = inwardSum.get(p) ?? inwardSum.set(p, [0, 0, 0]).get(p)!;
      acc[0] += c[0] - hostX[p][0];
      acc[1] += c[1] - hostX[p][1];
      acc[2] += c[2] - hostX[p][2];
    }
  }

  cords.forEach((cord, ci) => {
    const baseName = cord.name || `cord${ci + 1}`;
    const source = `cords.${ci}`;
    const radius = Math.max(0.0008, cord.radius ?? 0.002);
    const rgba = cord.rgba ?? DEFAULT_CORD_RGBA;
    const tailLen = cord.tail ?? 0.12;
    const bow = !!cord.bow;
    const pull = Math.max(0, Math.min(1, cord.pull ?? 0.5));

    if (cord.kind === 'lacing') {
      const along = cord.along ?? 'opening';
      const runs = runsOf(along);
      if (!runs.length) {
        warnings?.push(`cords[${ci}]: lacing line '${along}' not found on this garment.`);
        return;
      }
      runs.forEach(({ run, closed }, ri) => {
        const suffix = runs.length > 1 ? `_${ri + 1}` : '';
        const samples = sampleRun(run, closed, cord.span);
        // Filter to shell points that have two distinct lip particles
        const openStations = samples
          .map((s) => ({ g: s.particle, lips: lipsAt(s.particle) }))
          .filter((st) => st.lips.length >= 2);
        if (openStations.length < 2) {
          warnings?.push(`cords[${ci}]: lacing line '${along}' is not an open seam with two lips.`);
          return;
        }
        // Order bottom to top (ascending Z)
        if (hostX[openStations[0].lips[0]][2] > hostX[openStations[openStations.length - 1].lips[0]][2]) {
          openStations.reverse();
        }
        const pairs = Math.max(2, Math.min(openStations.length, Math.round(cord.pairs ?? 5)));
        const eyelets: { pL: number; pR: number; posL: V3; posR: V3; n: V3 }[] = [];
        const off0 = SEWN_OFF + 0.002;
        const off1 = off0 + Math.max(0.0045, 2.5 * radius);
        const off2 = off1 + Math.max(0.005, 2.8 * radius);

        for (let k = 0; k < pairs; k++) {
          const idx = Math.round((k / Math.max(1, pairs - 1)) * (openStations.length - 1));
          const { lips } = openStations[idx];
          const [p0, p1] = lips;
          // Consistent left/right ordering by x coordinate
          const pL = hostX[p0][0] >= hostX[p1][0] ? p0 : p1;
          const pR = pL === p0 ? p1 : p0;
          const nAvg = unit(add(hostNormalOf(pL), hostNormalOf(pR)));
          const insetDir = (p: number, fallback: V3) => {
            const raw = inwardSum.get(p) ?? fallback;
            const proj = sub(raw, scale(nAvg, dot(raw, nAvg)));
            return len(proj) > 1e-6 ? unit(proj) : unit(fallback);
          };
          const inL = insetDir(pL, [1, 0, 0]);
          const inR = insetDir(pR, [-1, 0, 0]);
          const inset = 0.008;
          const posL = nearestTack(add(hostX[pL], scale(inL, inset)), hostTris, hostX, hostNormalOf, off1, false, 0).at;
          const posR = nearestTack(add(hostX[pR], scale(inR, inset)), hostTris, hostX, hostNormalOf, off1, false, 0).at;
          eyelets.push({ pL, pR, posL, posR, n: nAvg });
        }

        // Add XPBD elastic tension constraints between left and right lip eyelet particles
        if (pull > 0) {
          const alphaScale = 1 / Math.max(0.15, pull);
          for (let k = 0; k < eyelets.length; k++) {
            const { pL, pR } = eyelets[k];
            const d0 = len(sub(hostX[pR], hostX[pL]));
            const rest = Math.max(0.001, (1 - pull) * Math.max(d0, 0.032));
            const flat = Math.max(d0, rest + 0.015);
            pairElastics.push({ a: pL, b: pR, rest, flat, alpha: 0.0004 * alphaScale });
            if (k + 1 < eyelets.length) {
              const next = eyelets[k + 1];
              const dLR = len(sub(hostX[next.pR], hostX[pL]));
              const dRL = len(sub(hostX[next.pL], hostX[pR]));
              const dz = Math.abs(hostX[next.pL][2] - hostX[pL][2]);
              const diagRest = Math.hypot(dz, rest);
              pairElastics.push({ a: pL, b: next.pR, rest: diagRest, flat: Math.max(dLR, diagRest + 0.015), alpha: 0.001 * alphaScale });
              pairElastics.push({ a: pR, b: next.pL, rest: diagRest, flat: Math.max(dRL, diagRest + 0.015), alpha: 0.001 * alphaScale });
            }
          }
        }

        // Visual & simulated criss-cross lace ribbons layered cleanly at off0 / off1 / off2 so 0 crossings
        const barA = add(eyelets[0].posL, scale(eyelets[0].n, off0 - off1));
        const barB = add(eyelets[0].posR, scale(eyelets[0].n, off0 - off1));
        const bottom = bridgePath(barA, barB, off0, formSurf, hostTris, hostX, hostNormalOf, [...below, ...pieces], 4);
        const bar = cordRibbon(`${baseName}${suffix}_bar`, bottom.pts, bottom.norms, radius, rgba, source, hostTris, hostX, hostNormalOf, 'both', off0);
        if (bar) pieces.push(bar);

        for (let k = 0; k < eyelets.length - 1; k++) {
          const e0 = eyelets[k], e1 = eyelets[k + 1];
          // Pass A: L[k] -> R[k+1] at off1
          const pA = bridgePath(e0.posL, e1.posR, off1, formSurf, hostTris, hostX, hostNormalOf, [...below, ...pieces], 5);
          const ribA = cordRibbon(`${baseName}${suffix}_xA${k + 1}`, pA.pts, pA.norms, radius, rgba, source, hostTris, hostX, hostNormalOf, 'both', off1);
          if (ribA) pieces.push(ribA);
          // Pass B: R[k] -> L[k+1] at off2 (proud of Pass A -> 0 crossings)
          const startB = add(e0.posR, scale(e0.n, off2 - off1));
          const endB = add(e1.posL, scale(e1.n, off2 - off1));
          const pB = bridgePath(startB, endB, off2, formSurf, hostTris, hostX, hostNormalOf, [...below, ...pieces], 5);
          const ribB = cordRibbon(`${baseName}${suffix}_xB${k + 1}`, pB.pts, pB.norms, radius, rgba, source, hostTris, hostX, hostNormalOf, 'both', off2);
          if (ribB) pieces.push(ribB);
        }

        // Tails and optional bow at the top eyelet pair, proud of off2
        const top = eyelets[eyelets.length - 1];
        const knotAnchor = scale(add(top.posL, top.posR), 0.5);
        const sideDir = unit(sub(top.posL, top.posR));
        pieces.push(...buildBowAndTails(
          `${baseName}${suffix}`,
          knotAnchor,
          top.n,
          sideDir,
          radius,
          tailLen,
          bow,
          rgba,
          source,
          off2 + 0.004,
          hostTris,
          hostX,
          hostNormalOf,
          formSurf,
          [...below, ...pieces],
        ));
      });
      return;
    }

    if (cord.kind === 'drawstring') {
      if (!cord.along) return;
      const runs = runsOf(cord.along);
      if (!runs.length) return;
      const ratio = Math.max(0.35, 1 - 0.55 * pull);
      const stiffness = 16 + 32 * pull;
      runs.forEach(({ run, closed }, ri) => {
        const suffix = runs.length > 1 ? `_${ri + 1}` : '';
        const samples = sampleRun(run, closed, cord.span);
        if (samples.length < 2) return;
        const fullClosed = closed && (!cord.span || (cord.span[1] - cord.span[0] >= 1 - 1e-9));
        const runParticles = samples.map((s) => s.particle);
        if (pull > 0) {
          elasticRuns.push({ run: runParticles, closed: fullClosed, ratio, stiffness });
        }
        // Exit point: u = 0 (centre front on a closed loop) or midpoint on an open run
        const exitIdx = fullClosed ? 0 : Math.floor(samples.length / 2);
        const exitP = runParticles[exitIdx];
        const prevP = runParticles[(exitIdx - 1 + runParticles.length) % runParticles.length];
        const nextP = runParticles[(exitIdx + 1) % runParticles.length];
        const sideDir = unit(sub(hostX[nextP], hostX[prevP]));
        const outN = hostNormalOf(exitP);
        const exitOff = SEWN_OFF + 0.0025;
        pieces.push(...buildBowAndTails(
          `${baseName}${suffix}`,
          hostX[exitP],
          outN,
          sideDir,
          radius,
          tailLen,
          bow,
          rgba,
          source,
          exitOff,
          hostTris,
          hostX,
          hostNormalOf,
          formSurf,
          [...below, ...pieces],
        ));
      });
      return;
    }

    // kind === 'tie'
    let anchorW: V3 | null = null;
    let outN: V3 = [0, -1, 0];
    let sideDir: V3 = [1, 0, 0];
    const tieOff = SEWN_OFF + 0.0025;

    if (cord.from) {
      const pFromW = toWorld(resolveGarmentPoint(cord.from, form));
      const hitFrom = nearestTack(pFromW, hostTris, hostX, hostNormalOf, tieOff, false, 0);
      anchorW = hitFrom.at;
      outN = closestOnSurface(pFromW, hostTris, hostX, hostNormalOf).n;
      if (cord.to) {
        const pToW = toWorld(resolveGarmentPoint(cord.to, form));
        const hitTo = nearestTack(pToW, hostTris, hostX, hostNormalOf, tieOff, false, 0);
        const seg = bridgePath(hitFrom.at, hitTo.at, tieOff, formSurf, hostTris, hostX, hostNormalOf, [...below, ...pieces], 8);
        const rib = cordRibbon(`${baseName}_span`, seg.pts, seg.norms, radius, rgba, source, hostTris, hostX, hostNormalOf, 'both', tieOff);
        if (rib) pieces.push(rib);
        if (pull > 0) {
          const pA = hitFrom.tack.tri[0], pB = hitTo.tack.tri[0];
          const d0 = len(sub(hostX[pB], hostX[pA]));
          if (pA !== pB && d0 > 1e-4) {
            const rest = Math.max(0.002, (1 - pull) * d0);
            pairElastics.push({ a: pA, b: pB, rest, flat: d0, alpha: 0.0006 / Math.max(0.15, pull) });
          }
        }
        anchorW = seg.pts[Math.floor(seg.pts.length / 2)];
        outN = seg.norms[Math.floor(seg.norms.length / 2)];
        sideDir = unit(sub(hitTo.at, hitFrom.at));
      }
    } else if (cord.along) {
      const runs = runsOf(cord.along);
      if (runs.length) {
        const samples = sampleRun(runs[0].run, runs[0].closed, cord.span);
        if (samples.length) {
          const midIdx = runs[0].closed && !cord.span ? 0 : Math.floor(samples.length / 2);
          const p = samples[midIdx].particle;
          anchorW = hostX[p];
          outN = hostNormalOf(p);
          if (samples.length > 1) {
            const pNext = samples[(midIdx + 1) % samples.length].particle;
            sideDir = unit(sub(hostX[pNext], hostX[p]));
          }
        }
      }
    }

    if (anchorW) {
      pieces.push(...buildBowAndTails(
        baseName,
        anchorW,
        outN,
        sideDir,
        radius,
        tailLen,
        bow,
        rgba,
        source,
        tieOff,
        hostTris,
        hostX,
        hostNormalOf,
        formSurf,
        [...below, ...pieces],
      ));
    }
  });

  return { pieces, elasticRuns, pairElastics };
}
