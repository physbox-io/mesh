/**
 * A cloth helper thread (clothPool): holds the solver's shared arrays and runs
 * its share of each piece of work the solver hands out, until it is let go.
 * Environment-free: the worker entry (workers/clothHelperWorker.ts) and the
 * tests' Node threads wire it to their own message ports.
 */

import type { Collider } from './clothColliders';
import { SdfGrid, type ColliderShape, type ContactOut } from './clothShapes';
import { airPlan, boxHashCount, boxHashFill, collideRange, solveConstraintKindRange, solvePassPlan } from './clothKernels';
import { edgeCount, edgeEdgeRange, edgeFill, pointTriRange, triCount, triFill, type CcdLook, type Hit } from './clothCcd';
import { layerRange, type LayerBuffers } from './clothLayers';
import { listRange, searchRange, type SelfLists } from './clothSelf';
import {
  CMD_AIR, CMD_CCD_COUNT, CMD_CCD_EE, CMD_CCD_FILL, CMD_CCD_PT, CMD_COLLIDE, CMD_COLOUR_SLICE, CMD_HASH_COUNT, CMD_HASH_FILL, CMD_DETACH, CMD_LAYER, CMD_PASS, CMD_RELOAD, CMD_SELF_LIST, CMD_SELF_SEARCH, CTL_ACK, CTL_CMD, CTL_DEAD, CTL_GEN, CTL_HITS,
  CTL_I0, CTL_I1, CTL_I2, CTL_I3, CTL_I4, CTL_I5, CTL_I6, CTL_MAIN_SLEEP, CTL_PENDING, CTL_SLEEP, HIT_CAP, HIT_SIZE,
  PAR_AIR, PAR_H2, PAR_INV_CELL, PAR_REACH2, PAR_REACH_HAIR, PAR_INV_COARSE, PAR_MARGIN, PAR_MAX_DEPTH, PAR_MOVE_SCALE, PAR_R0, PAR_REACH, PAR_THICK, PAR_TIME, type HelperState,
} from './clothPool';

/** Spins before a wait (some tens of microseconds): the solver's shares come microseconds apart, and a wake costs tens. */
const SPIN = 20000;

/** The colliders as sent: plain data, each grid's distances shared. */
function revive(cs: Collider[]): Collider[] {
  return cs.map((c) => {
    const s = c.shape as ColliderShape;
    if (s.kind !== 'sdf') return c;
    const g = s.grid as unknown as { min: number[]; cell: number; dims: [number, number, number]; d: Float32Array };
    return { ...c, shape: { kind: 'sdf', grid: new SdfGrid(g.min, g.cell, g.dims, g.d) } };
  });
}

interface Held { index: number; ctl: Int32Array; params: Float64Array; state: HelperState }

/** Runs shares for the cloth held until let go (true) or handed new arrays (false). */
function serve(held: Held): boolean {
  const { index, ctl, params, state } = held;
  const S = { ...state, colliders: revive(state.colliders) };
  const plan = S.plans[index + 1] ?? null;
  const hit: ContactOut = { d: 0, nx: 0, ny: 0, nz: 0 };
  // Continuous collision: this thread's stamps, and what it finds.
  let tStamp = new Int32Array(0), eStamp = new Int32Array(0), tGen = 0, eGen = 0;
  const found: Hit[] = [];
  let layers: LayerBuffers | null = null;
  let selfStamp = new Int32Array(0), selfGen = 0;
  let seen = Atomics.load(ctl, CTL_GEN);
  Atomics.add(ctl, CTL_ACK, 1);
  Atomics.notify(ctl, CTL_ACK);
  for (;;) {
    let spins = 0, g: number;
    while ((g = Atomics.load(ctl, CTL_GEN)) === seen) {
      if (++spins > SPIN) {
        // Counted asleep before the last look, so a share handed out meanwhile either is seen or wakes it.
        Atomics.add(ctl, CTL_SLEEP, 1);
        Atomics.wait(ctl, CTL_GEN, seen, 100);
        Atomics.sub(ctl, CTL_SLEEP, 1);
      }
    }
    seen = g;
    const cmd = Atomics.load(ctl, CTL_CMD);
    if (cmd === CMD_PASS) {
      if (plan) solvePassPlan(S, plan, params[PAR_H2], params[PAR_TIME], ctl[CTL_I0] === 0, ctl[CTL_I1] !== 0);
    } else if (cmd === CMD_COLOUR_SLICE && S.coloured) {
      const kind = ctl[CTL_I0], c0 = ctl[CTL_I1], c1 = ctl[CTL_I2], parts = ctl[CTL_I3], saveBendCurC = ctl[CTL_I4] !== 0, part = index + 1;
      const count = c1 - c0;
      const a = c0 + Math.floor((part * count) / parts), b = c0 + Math.floor(((part + 1) * count) / parts);
      if (a < b) solveConstraintKindRange(S.coloured, kind, a, b, params[PAR_H2], params[PAR_TIME], saveBendCurC);
    } else if (cmd === CMD_COLLIDE) {
      const nActive = ctl[CTL_I0], parts = ctl[CTL_I1], part = index + 1;
      const a0 = Math.floor((part * nActive) / parts), a1 = Math.floor(((part + 1) * nActive) / parts);
      collideRange(S, a0, a1, params[PAR_MARGIN], ctl[CTL_I2] === 1, params[PAR_MOVE_SCALE], params[PAR_THICK], hit);
    } else if ((cmd === CMD_CCD_PT || cmd === CMD_CCD_EE) && S.ccd) {
      const C = S.ccd, count = ctl[CTL_I0], parts = ctl[CTL_I1], part = index + 1;
      const a0 = Math.floor((part * count) / parts), a1 = Math.floor(((part + 1) * count) / parts);
      const look: CcdLook = {
        r0: params[PAR_R0], r1: params[PAR_R0 + 1], r2: params[PAR_R0 + 2], r3: params[PAR_R0 + 3], r4: params[PAR_R0 + 4], r5: params[PAR_R0 + 5],
        invCell: params[PAR_INV_CELL], invCoarse: params[PAR_INV_COARSE], mask: ctl[CTL_I3], useNear: ctl[CTL_I4] === 1, anyTangled: ctl[CTL_I5] === 1,
      };
      const x1 = ctl[CTL_I6] === 1 ? C.x1 : S.x;
      found.length = 0;
      if (cmd === CMD_CCD_PT) {
        const nt = C.tris.length / 3;
        if (tStamp.length < nt) { tStamp = new Int32Array(nt); tGen = 0; }
        tGen = pointTriRange(C, look, C.x0, x1, a0, a1, tStamp, tGen, null, found);
      } else {
        const ne = C.edges.length / 2;
        if (eStamp.length < ne) { eStamp = new Int32Array(ne); eGen = 0; }
        eGen = edgeEdgeRange(C, look, C.x0, x1, a0, a1, eStamp, eGen, null, found);
      }
      const buf = C.hits[index];
      if (found.length > HIT_CAP) ctl[CTL_HITS + index] = -1;
      else {
        for (let q = 0; q < found.length; q++) {
          const h = found[q], o = HIT_SIZE * q;
          buf[o] = h.v0; buf[o + 1] = h.v1; buf[o + 2] = h.v2; buf[o + 3] = h.v3;
          buf[o + 4] = h.c0; buf[o + 5] = h.c1; buf[o + 6] = h.c2; buf[o + 7] = h.c3;
          buf[o + 8] = h.nx; buf[o + 9] = h.ny; buf[o + 10] = h.nz;
        }
        ctl[CTL_HITS + index] = found.length;
      }
    } else if (cmd === CMD_AIR) {
      const f = ctl[CTL_I0];
      if (plan) airPlan(S.air, {
        wx0: params[PAR_AIR], wy0: params[PAR_AIR + 1], wz0: params[PAR_AIR + 2], meanSpeed: params[PAR_AIR + 3], uxWind: params[PAR_AIR + 4], uyWind: params[PAR_AIR + 5],
        kaimalMod: params[PAR_AIR + 6], simTime: params[PAR_AIR + 7], airDensity: params[PAR_AIR + 8], maxAccelPerSpeed: params[PAR_AIR + 9],
        hasMeanWind: (f & 1) !== 0, doTurbulence: (f & 2) !== 0, recordAero: (f & 4) !== 0,
      }, plan);
    } else if (cmd === CMD_SELF_LIST && S.self) {
      const g = S.self.group, mine = S.self.lists[index], count = ctl[CTL_I0], parts = ctl[CTL_I1], part = index + 1;
      const a0 = Math.floor((part * count) / parts), a1 = Math.floor(((part + 1) * count) / parts);
      const nt = g.tris.length / 3;
      if (selfStamp.length < nt) { selfStamp = new Int32Array(nt); selfGen = 0; }
      mine.ends[0] = 0;
      const L: SelfLists = { active: mine.active, candStart: mine.ends, cand: mine.cand, candD: mine.candD, count: 0 };
      const gen = listRange(g, S.x, a0, a1, selfStamp, selfGen, L, false);
      if (gen < 0) ctl[CTL_HITS + index] = -1;
      else { selfGen = gen; ctl[CTL_HITS + index] = L.count; }
    } else if (cmd === CMD_SELF_SEARCH && S.self) {
      const g = S.self.group, count = ctl[CTL_I0], parts = ctl[CTL_I1], part = index + 1;
      searchRange(g, S.x, S.self.moved, Math.floor((part * count) / parts), Math.floor(((part + 1) * count) / parts), params[PAR_REACH2], params[PAR_REACH_HAIR], g.found);
    } else if ((cmd === CMD_CCD_COUNT || cmd === CMD_CCD_FILL) && S.ccd) {
      const C = S.ccd, count = ctl[CTL_I1], parts = ctl[CTL_I2], part = index + 1, tri = ctl[CTL_I0] === 0;
      const a0 = Math.floor((part * count) / parts), a1 = Math.floor(((part + 1) * count) / parts);
      const look: CcdLook = {
        r0: params[PAR_R0], r1: params[PAR_R0 + 1], r2: params[PAR_R0 + 2], r3: params[PAR_R0 + 3], r4: params[PAR_R0 + 4], r5: params[PAR_R0 + 5],
        invCell: params[PAR_INV_CELL], invCoarse: params[PAR_INV_COARSE], mask: ctl[CTL_I3], useNear: ctl[CTL_I4] === 1, anyTangled: false,
      };
      if (cmd === CMD_CCD_COUNT) { const c = C.counts[part]; c.fill(0); if (tri) triCount(C, look, a0, a1, c); else edgeCount(C, look, a0, a1, c); }
      else if (tri) triFill(C, look, a0, a1, C.cursors[part], C.entries); else edgeFill(C, look, a0, a1, C.cursors[part], C.eEntries);
    } else if ((cmd === CMD_HASH_COUNT || cmd === CMD_HASH_FILL) && S.hashes) {
      const Hs = S.hashes, H = Hs.list[ctl[CTL_I0]], nt = ctl[CTL_I1], parts = ctl[CTL_I2], part = index + 1;
      const t0 = Math.floor((part * nt) / parts), t1 = Math.floor(((part + 1) * nt) / parts);
      if (cmd === CMD_HASH_COUNT) {
        const c = Hs.counts[part];
        c.fill(0, 0, H.mask + 2);
        boxHashCount(H, S.x, t0, t1, params[PAR_REACH], params[PAR_INV_CELL], c);
      } else boxHashFill(H, t0, t1, Hs.cursors[part], H.entries);
    } else if (cmd === CMD_LAYER && S.layers) {
      const count = ctl[CTL_I0], parts = ctl[CTL_I1], part = index + 1;
      const a0 = Math.floor((part * count) / parts), a1 = Math.floor(((part + 1) * count) / parts);
      const Ly = S.layers;
      layers ??= { x: S.x, prev: S.prev, w: S.w, moved: Ly.moved, contactN: Ly.contactN, contactPush: Ly.contactPush, contactMu: Ly.contactMu, contactDisp: Ly.contactDisp };
      layerRange(Ly.groups[ctl[CTL_I2]], layers, { reach: params[PAR_REACH], maxDepth: params[PAR_MAX_DEPTH], thick: params[PAR_THICK], settled: ctl[CTL_I3] === 1 }, a0, a1);
    }
    if (Atomics.sub(ctl, CTL_PENDING, 1) === 1 && Atomics.load(ctl, CTL_MAIN_SLEEP)) Atomics.notify(ctl, CTL_PENDING);
    if (cmd === CMD_DETACH) return true;
    if (cmd === CMD_RELOAD) return false;
  }
}

/** Starts a helper on its port: `post` to the pool, `onMessage` from it. */
export function runClothHelper(post: (m: unknown) => void, onMessage: (cb: (m: unknown) => void) => void) {
  let held: Held | null = null;
  onMessage((m) => {
    const msg = m as { type?: string; index: number; ctl: Int32Array; params: Float64Array; state: HelperState; patch?: Partial<HelperState> };
    if (msg?.type === 'attach') held = { index: msg.index, ctl: msg.ctl, params: msg.params, state: msg.state };
    else if (msg?.type === 'update' && held) Object.assign(held.state, msg.patch);
    else return;
    const h = held!;
    try {
      if (serve(h)) held = null;
    } catch (e) {
      // Whatever it was doing is not done: the pool is let go, and the solver waits for nothing.
      Atomics.store(h.ctl, CTL_DEAD, 1);
      Atomics.sub(h.ctl, CTL_PENDING, 1); Atomics.notify(h.ctl, CTL_PENDING);
      Atomics.add(h.ctl, CTL_ACK, 1); Atomics.notify(h.ctl, CTL_ACK);
      held = null;
      post({ type: 'error', message: String(e) });
    }
  });
  post({ type: 'ready' });
}
