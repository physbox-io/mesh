/**
 * Resolving places on a body form (GarmentPoint) and worn piece samples
 * (WornPoint) to concrete 3D coordinates in the form's frame (Z-up, metres,
 * +x wearer's left, -y front), so darts, curves, sculpt dabs, trims, worn
 * pieces, planes and inserts follow another figure or size.
 */

import type { BodyFormMeasurements, BodyHeight, GarmentHeight, GarmentPoint, WornPoint } from '../../types/cloth';
import { bodyFormSection, bodyLandmarks } from './bodyForm';
import { formLimbs } from './formLimbs';

/** A place on the form: a point, and the way out from the body there, if it says (a ray out to the garment). */
export interface FormPlace { point: number[]; facing?: number[] }

const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: number[], b: number[]) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const unit = (a: number[]) => { const l = Math.hypot(a[0], a[1], a[2]); return l > 1e-12 ? a.map((v) => v / l) : null; };

const HEIGHT_KEY: Record<BodyHeight, 'hpsZ' | 'shoulderZ' | 'bustZ' | 'waistZ' | 'hipZ' | 'crotchZ'> = {
  hps: 'hpsZ', shoulder: 'shoulderZ', bust: 'bustZ', waist: 'waistZ', hip: 'hipZ', crotch: 'crotchZ',
};

/** Resolve a GarmentHeight (metres, BodyHeight name, or `{ z, dz }`) to metres above the floor on `form`. */
export function resolveGarmentHeight(h: GarmentHeight, form: BodyFormMeasurements): number {
  const L = bodyLandmarks(form);
  if (typeof h === 'number') return h;
  if (typeof h === 'string') return L[HEIGHT_KEY[h]];
  const base = typeof h.z === 'number' ? h.z : L[HEIGHT_KEY[h.z]];
  return base + (h.dz ?? 0);
}

/** Resolve a `[zMin, zMax]` GarmentHeight range to metres above the floor on `form`. */
export function resolveGarmentHeightRange(z: [GarmentHeight, GarmentHeight], form: BodyFormMeasurements): [number, number] {
  return [resolveGarmentHeight(z[0], form), resolveGarmentHeight(z[1], form)];
}

/** Where a GarmentPoint is on this form. */
export function formPlace(at: GarmentPoint, form: BodyFormMeasurements): FormPlace {
  if (Array.isArray(at)) return { point: at.slice(0, 3) };
  const L = bodyLandmarks(form);
  if ('landmark' in at) {
    const o = at.offset ?? [0, 0, 0];
    return { point: L[at.landmark].map((v, k) => v + (o[k] ?? 0)) };
  }
  if ('limb' in at) {
    const limb = formLimbs(form)[at.limb];
    if (at.along === 'apex') {
      const end = limb.path.at(limb.length), tan = limb.path.tangent(limb.length);
      const cap = (limb.endCap ?? 0.01) + (at.dAlong ?? 0);
      return { point: [end[0] + tan[0] * cap, end[1] + tan[1] * cap, end[2] + tan[2] * cap], facing: tan };
    }
    const s = Math.min(limb.length, Math.max(0, (at.along === 'joint' ? limb.path.jointAt : at.along * limb.length) + (at.dAlong ?? 0)));
    const t = limb.path.tangent(s), f = at.face ?? [0, -1, 0], sec = limb.section(s);
    // The face square to the limb there: out from its line to that side, to its surface.
    const facing = unit(sub(f, t.map((v) => v * dot(f, t))));
    if (!facing) return { point: sec.c };
    const r = 1 / Math.hypot(dot(facing, sec.side) / sec.w, dot(facing, sec.up) / sec.h);
    return { point: sec.c.map((v, k) => v + facing[k] * r), facing };
  }
  // On the body: out from its middle at that height, front or back, to its surface.
  const z = (typeof at.z === 'number' ? at.z : L[HEIGHT_KEY[at.z]]) + (at.dz ?? 0);
  const sec = bodyFormSection(form, Math.min(L.hpsZ, z)), n = sec.radii.length, sy = at.back ? 1 : -1, x = at.x ?? 0;
  const radiusAt = (th: number) => { const u = ((((th / (2 * Math.PI)) % 1) + 1) % 1) * n, i = Math.floor(u), w = u - i; return sec.radii[i % n] * (1 - w) + sec.radii[(i + 1) % n] * w; };
  let y = 0;
  while (y < 0.5 && Math.hypot(x, y) < radiusAt(Math.atan2(sy * y, x))) y += 0.001;
  return { point: [x, sec.centreY + sy * y, z], facing: [0, sy, 0] };
}

/** Resolve a GarmentPoint to [x, y, z] in the form's frame (metres). Raw [x, y, z] passes through unchanged. */
export function resolveGarmentPoint(at: GarmentPoint, form?: BodyFormMeasurements): [number, number, number] {
  if (Array.isArray(at)) return [at[0] ?? 0, at[1] ?? 0, at[2] ?? 0];
  if (!form) throw new Error('GarmentPoint place requires body form measurements to resolve.');
  const p = formPlace(at, form).point;
  return [p[0], p[1], p[2]];
}

/** Resolve a single WornPoint ([u, v, x, y, z] or [u, v, place]) to [u, v, x, y, z]. */
export function resolveWornPoint(q: WornPoint, form?: BodyFormMeasurements): [number, number, number, number, number] {
  if (q.length === 3 && typeof q[2] !== 'number') {
    const p = resolveGarmentPoint(q[2] as GarmentPoint, form);
    return [q[0] as number, q[1] as number, p[0], p[1], p[2]];
  }
  return [q[0] as number, q[1] as number, q[2] as number, q[3] as number, q[4] as number];
}

/** Resolve an array of WornPoint samples to [u, v, x, y, z][]. */
export function resolveWornPoints(worn: WornPoint[], form?: BodyFormMeasurements): [number, number, number, number, number][] {
  return worn.map((q) => resolveWornPoint(q, form));
}
