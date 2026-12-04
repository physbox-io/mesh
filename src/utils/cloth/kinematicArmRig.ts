/**
 * Articulated-bone arm collider rigs for kinematic pose draping inside XPBD.
 *
 * Because `LimbPath` forearm points (`s >= jointAt + tl`) undergo an exact rigid
 * rotation about `(P_elbow, axis)` as `elbowBend` varies, each arm splits into
 * two cached `SdfGrid` colliders built once:
 *   - `upperArm` (`s ∈ [0, jointAt]`, capped at `P_elbow` with radius `r_elbow`),
 *     stationary in the body form's frame (`M_body`).
 *   - `forearm` (`s ∈ [jointAt, palmLen]`, capped at `P_elbow` with radius `r_elbow`),
 *     built at `m.elbowBend` and driven by the exact rigid hinge transform
 *     `M_forearm(β) = M_body * T(P_elbow) * R(axis, β - m.elbowBend) * T(-P_elbow)`.
 *
 * Existing `thumbL/R` and finger `SdfGrid` colliders share `M_forearm(β)`, so
 * the entire forearm + hand rotates rigidly with ZERO SDF rebuilds per substep.
 *
 * Z-up, metres, in the form's frame; +x is the wearer's left.
 */

import * as THREE from 'three';
import type { BodyFormMeasurements } from '../../types/cloth';
import { DRAFT_ELBOW, formLimbs, HAND_LENGTH, PALM_FRAC } from './formLimbs';
import { proportions } from './formProportions';
import { limbLoft, type LimbSection } from './limbLoft';
import { meshShape, type Collider } from './clothColliders';
import type { ColliderShape } from './clothShapes';

/** Matches `ELBOW_AT` in `formLimbs.ts`. */
const ELBOW_AT = 0.55;
const HAND_SUFFIXES = ['thumb', 'index', 'middle', 'ring', 'pinky'] as const;

export type SetColliderPoseFn = (ci: number, worldMat: THREE.Matrix4 | null, active: boolean) => void;
export type GeomWorldFn = (geom: number) => THREE.Matrix4 | null;

export interface ForearmHinge {
  elbow: [number, number, number];
  axis: [number, number, number];
}

export interface KinematicArmEntry {
  bodyName: string;
  form: BodyFormMeasurements;
  side: 1 | -1;
  /** Index of the monolithic posed `armL`/`armR` collider (inactive during bend, active at target). */
  monolithicArmIndex: number;
  /** Optional MuJoCo geom id of the monolithic `armL`/`armR` collider (mesh geoms live in their inertial geom frame). */
  monolithicGeom?: number;
  /** Local matrix of the monolithic `armL`/`armR` collider when not geom-posed. */
  monolithicLocal: THREE.Matrix4;
  /** Index of the articulated `upperArm` collider (active during bend, inactive at target). */
  upperArmIndex: number;
  /** Index of the articulated `forearm` collider (active during bend, inactive at target). */
  forearmIndex: number;
  /** Indices of existing hand colliders (`thumbL/R`, fingers) that rotate rigidly with the forearm. */
  handIndices: number[];
  /** Optional MuJoCo geom ids of each hand collider. */
  handGeoms: (number | undefined)[];
  /** Local matrices of each hand collider. */
  handLocals: THREE.Matrix4[];
}

export interface KinematicBendPlan {
  startDeg: number;
  targetDeg: number;
  /** Maximum `|entry.form.elbowBend - DRAFT_ELBOW|` across all articulated entries. */
  maxDeltaDeg: number;
  entries: KinematicArmEntry[];
  /** Pose articulated colliders at an explicit elbow angle `betaDeg` (and deactivate monolithic arms). */
  applyAngle(betaDeg: number, bodyWorld: (body: string) => THREE.Matrix4 | null, setPose: SetColliderPoseFn, geomWorld?: GeomWorldFn): void;
  /** Pose articulated colliders at normalized progress `u ∈ [0, 1]` from `DRAFT_ELBOW` to each form's `elbowBend`. */
  applyProgress(u: number, bodyWorld: (body: string) => THREE.Matrix4 | null, setPose: SetColliderPoseFn, geomWorld?: GeomWorldFn): void;
  /** Swap from articulated colliders back to the final posed monolithic `armL/R` colliders at each form's target pose. */
  finishToMonolithic(bodyWorld: (body: string) => THREE.Matrix4 | null, setPose: SetColliderPoseFn, geomWorld?: GeomWorldFn): void;
}

/**
 * Exact elbow hinge point `P_elbow` and unit rotation axis `unit(cross(dir, [0, -1, 0]))`
 * in the body form's local frame, matching `formLimbs.ts` and `limbPath.ts`.
 */
export function forearmHinge(m: BodyFormMeasurements, side: 1 | -1): ForearmHinge {
  const P = proportions(m);
  const S = P.s;
  const th = (m.armAngle * Math.PI) / 180;
  const ox = side * (m.shoulderWidth / 2 - P.shoulderR * 0.6);
  const oz = P.shoulderZ - P.shoulderDrop - 0.01 * S;
  const dx = side * Math.cos(th);
  const dz = -Math.sin(th);
  const jointAt = m.armLength * ELBOW_AT;
  const elbow: [number, number, number] = [ox + dx * jointAt, 0, oz + dz * jointAt];
  // cross([dx, 0, dz], [0, -1, 0]) = [dz, 0, -dx] (already unit since dx^2 + dz^2 = 1).
  const len = Math.hypot(dz, -dx) || 1;
  const axis: [number, number, number] = [dz / len, 0, -dx / len];
  return { elbow, axis };
}

const scratchTPos = new THREE.Matrix4();
const scratchRot = new THREE.Matrix4();
const scratchTNeg = new THREE.Matrix4();
const scratchAxis = new THREE.Vector3();
const scratchBody = new THREE.Matrix4();
const scratchBodyInv = new THREE.Matrix4();
const scratchGeom = new THREE.Matrix4();
const scratchForearm = new THREE.Matrix4();
const scratchHand = new THREE.Matrix4();
const scratchIdentity = new THREE.Matrix4();

/**
 * Exact rigid hinge world matrix for a forearm (and its thumb/fingers) built at `m.elbowBend`,
 * rotated to elbow angle `betaDeg`:
 *   `M_forearm(β) = M_body * T(P_elbow) * R(axis, β - m.elbowBend) * T(-P_elbow)`.
 */
export function forearmMatrix(
  m: BodyFormMeasurements,
  side: 1 | -1,
  betaDeg: number,
  bodyMat: THREE.Matrix4,
  outMat: THREE.Matrix4,
): THREE.Matrix4 {
  const deltaRad = ((betaDeg - m.elbowBend) * Math.PI) / 180;
  if (Math.abs(deltaRad) < 1e-12) return outMat.copy(bodyMat);
  const { elbow, axis } = forearmHinge(m, side);
  scratchTPos.makeTranslation(elbow[0], elbow[1], elbow[2]);
  scratchRot.makeRotationAxis(scratchAxis.set(axis[0], axis[1], axis[2]), deltaRad);
  scratchTNeg.makeTranslation(-elbow[0], -elbow[1], -elbow[2]);
  return outMat.copy(bodyMat).multiply(scratchTPos).multiply(scratchRot).multiply(scratchTNeg);
}

interface CachedArmShapes {
  upper: { shape: ColliderShape; bounds: { min: number[]; max: number[] } };
  forearm: { shape: ColliderShape; bounds: { min: number[]; max: number[] } };
}

const armShapeCache = new Map<string, CachedArmShapes>();

/** Builds (or returns cached) `upperArm` and `forearm` SDF shapes for one arm of `m`. */
export function articulatedArmShapes(m: BodyFormMeasurements, side: 1 | -1): CachedArmShapes {
  const { skinTone: _st, ...geomM } = m;
  void _st;
  const key = `${side}:${JSON.stringify(geomM)}`;
  const hit = armShapeCache.get(key);
  if (hit) return hit;

  const limb = formLimbs(m)[side > 0 ? 'armL' : 'armR'];
  const sharp = limb.path.sharpened();
  const S = m.height / 1.75;
  const A = m.armLength;
  const jointAt = limb.path.jointAt;
  const palmLen = A + PALM_FRAC * HAND_LENGTH * S;
  const elbowSec = limb.section(jointAt);
  const rElbow = Math.max(elbowSec.w, elbowSec.h);

  const step = 0.008;
  const nUpper = Math.max(2, Math.ceil(jointAt / step));
  const upperSecs: LimbSection[] = [];
  for (let i = 0; i <= nUpper; i++) {
    const s = (jointAt * i) / nUpper;
    const sec = limb.section(s);
    // Keep actual muscle-relieved centre `sec.c` on the upper arm (matching visual `armL/R`)
    // with a minimal 1 mm envelope so the inner elbow crook never scissor-pinches.
    const p = s < jointAt - 0.04 ? sec.c : sharp.at(s);
    const sd = limb.path.carry(sec.side, s, 0);
    upperSecs.push({ p, w: sec.w + 0.001, h: sec.h + 0.001, side: sd, ...(sec.shape ? { shape: sec.shape } : {}) });
  }
  const upperLoft = limbLoft(upperSecs, [0, 1, 0], { end: rElbow, capRings: 6 });

  const forearmSpan = Math.max(1e-4, palmLen - jointAt);
  const nForearm = Math.max(2, Math.ceil(forearmSpan / step));
  const forearmSecs: LimbSection[] = [];
  for (let i = 0; i <= nForearm; i++) {
    const s = jointAt + (forearmSpan * i) / nForearm;
    const sec = limb.section(s);
    const p = s > A ? sec.c : sharp.at(s);
    const sd = limb.path.carry(sec.side, s, A);
    forearmSecs.push({ p, w: sec.w + 0.001, h: sec.h + 0.001, side: sd, ...(sec.shape ? { shape: sec.shape } : {}) });
  }
  const forearmLoft = limbLoft(forearmSecs, [0, 1, 0], { start: rElbow, end: 0.011 * S, capRings: 6 });

  const built: CachedArmShapes = {
    upper: meshShape(upperLoft.vertices, upperLoft.faces, true),
    forearm: meshShape(forearmLoft.vertices, forearmLoft.faces, true),
  };
  if (armShapeCache.size > 32) armShapeCache.clear();
  armShapeCache.set(key, built);
  return built;
}

/**
 * Appends articulated `upperArm`/`forearm` colliders to `colliders` for every body form in
 * `forms` with `|m.elbowBend - DRAFT_ELBOW| > 1` that has monolithic `armL`/`armR` colliders,
 * returning a `KinematicBendPlan` (or `null` if no articulated rig is needed).
 */
export function attachKinematicArmRigs(
  colliders: Collider[],
  forms: readonly { name: string; measurements: BodyFormMeasurements }[],
): KinematicBendPlan | null {
  const byName = new Map<string, number>();
  for (let i = 0; i < colliders.length; i++) {
    const nm = colliders[i].name;
    if (nm) byName.set(nm, i);
  }
  const entries: KinematicArmEntry[] = [];
  for (const { name: bodyName, measurements: m } of forms) {
    if (Math.abs(m.elbowBend - DRAFT_ELBOW) <= 1) continue;
    for (const side of [1, -1] as const) {
      const tag = side > 0 ? 'L' : 'R';
      const monoName = `${bodyName}_arm${tag}`;
      const monolithicArmIndex = byName.get(monoName) ?? -1;
      if (monolithicArmIndex < 0) continue;
      const friction = colliders[monolithicArmIndex].friction;
      const { upper, forearm } = articulatedArmShapes(m, side);

      const upperArmIndex = colliders.length;
      colliders.push({
        name: `${bodyName}_kinUpperArm${tag}`,
        kinematicOnly: true,
        body: null,
        local: new THREE.Matrix4(),
        friction,
        ...upper,
      });
      const forearmIndex = colliders.length;
      colliders.push({
        name: `${bodyName}_kinForearm${tag}`,
        kinematicOnly: true,
        body: null,
        local: new THREE.Matrix4(),
        friction,
        ...forearm,
      });

      const handIndices: number[] = [];
      const handGeoms: (number | undefined)[] = [];
      const handLocals: THREE.Matrix4[] = [];
      for (const h of HAND_SUFFIXES) {
        const hi = byName.get(`${bodyName}_${h}${tag}`);
        if (hi !== undefined) {
          handIndices.push(hi);
          handGeoms.push(colliders[hi].geom);
          handLocals.push(colliders[hi].local.clone());
        }
      }
      entries.push({
        bodyName,
        form: m,
        side,
        monolithicArmIndex,
        monolithicGeom: colliders[monolithicArmIndex].geom,
        monolithicLocal: colliders[monolithicArmIndex].local.clone(),
        upperArmIndex,
        forearmIndex,
        handIndices,
        handGeoms,
        handLocals,
      });
    }
  }
  if (!entries.length) return null;

  const targetDeg = entries[0].form.elbowBend;
  const maxDeltaDeg = entries.reduce((acc, e) => Math.max(acc, Math.abs(e.form.elbowBend - DRAFT_ELBOW)), 0);

  const poseEntry = (
    e: KinematicArmEntry,
    betaDeg: number,
    bodyWorld: (body: string) => THREE.Matrix4 | null,
    setPose: SetColliderPoseFn,
    geomWorld?: GeomWorldFn,
  ) => {
    const bodyMat = bodyWorld(e.bodyName) ?? scratchIdentity;
    scratchBody.copy(bodyMat);
    scratchBodyInv.copy(scratchBody).invert();
    setPose(e.monolithicArmIndex, null, false);
    setPose(e.upperArmIndex, scratchBody, true);
    forearmMatrix(e.form, e.side, betaDeg, scratchBody, scratchForearm);
    setPose(e.forearmIndex, scratchForearm, true);
    for (let i = 0; i < e.handIndices.length; i++) {
      const gid = e.handGeoms[i];
      const gw = gid !== undefined && geomWorld ? geomWorld(gid) : null;
      if (gw) {
        scratchHand.multiplyMatrices(scratchBodyInv, gw);
        scratchHand.premultiply(scratchForearm);
      } else {
        scratchHand.multiplyMatrices(scratchForearm, e.handLocals[i]);
      }
      setPose(e.handIndices[i], scratchHand, true);
    }
  };

  return {
    startDeg: DRAFT_ELBOW,
    targetDeg,
    maxDeltaDeg,
    entries,
    applyAngle(betaDeg, bodyWorld, setPose, geomWorld) {
      for (const e of entries) poseEntry(e, betaDeg, bodyWorld, setPose, geomWorld);
    },
    applyProgress(u, bodyWorld, setPose, geomWorld) {
      const clamped = Math.max(0, Math.min(1, u));
      for (const e of entries) {
        const beta = DRAFT_ELBOW + clamped * (e.form.elbowBend - DRAFT_ELBOW);
        poseEntry(e, beta, bodyWorld, setPose, geomWorld);
      }
    },
    finishToMonolithic(bodyWorld, setPose, geomWorld) {
      for (const e of entries) {
        const bodyMat = bodyWorld(e.bodyName) ?? scratchIdentity;
        scratchBody.copy(bodyMat);
        setPose(e.upperArmIndex, null, false);
        setPose(e.forearmIndex, null, false);
        const monoW = e.monolithicGeom !== undefined && geomWorld ? geomWorld(e.monolithicGeom) : null;
        if (monoW) {
          setPose(e.monolithicArmIndex, monoW, true);
        } else {
          scratchGeom.multiplyMatrices(scratchBody, e.monolithicLocal);
          setPose(e.monolithicArmIndex, scratchGeom, true);
        }
        for (let i = 0; i < e.handIndices.length; i++) {
          const gid = e.handGeoms[i];
          const gw = gid !== undefined && geomWorld ? geomWorld(gid) : null;
          if (gw) {
            setPose(e.handIndices[i], gw, true);
          } else {
            scratchHand.multiplyMatrices(scratchBody, e.handLocals[i]);
            setPose(e.handIndices[i], scratchHand, true);
          }
        }
      }
    },
  };
}
