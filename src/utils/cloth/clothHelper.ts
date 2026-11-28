/**
 * A cloth helper thread (clothPool): holds the solver's shared arrays and runs
 * its share of each piece of work the solver hands out, until it is let go.
 * Environment-free: the worker entry (workers/clothHelperWorker.ts) and the
 * tests' Node threads wire it to their own message ports.
 */

import type { Collider } from './clothColliders';
import { SdfGrid, type ColliderShape, type ContactOut } from './clothShapes';
import { collideRange, solvePassPlan } from './clothKernels';
import {
  CMD_COLLIDE, CMD_DETACH, CMD_PASS, CTL_ACK, CTL_CMD, CTL_DEAD, CTL_GEN, CTL_I0, CTL_I1, CTL_I2, CTL_PENDING,
  PAR_H2, PAR_MARGIN, PAR_MOVE_SCALE, PAR_THICK, PAR_TIME, type HelperState,
} from './clothPool';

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

/** Runs shares for `state` until let go. */
function serve(index: number, ctl: Int32Array, params: Float64Array, state: HelperState) {
  const S = { ...state, colliders: revive(state.colliders) };
  const plan = S.plans[index + 1] ?? null;
  const hit: ContactOut = { d: 0, nx: 0, ny: 0, nz: 0 };
  let seen = Atomics.load(ctl, CTL_GEN);
  Atomics.add(ctl, CTL_ACK, 1);
  Atomics.notify(ctl, CTL_ACK);
  for (;;) {
    let spins = 0, g: number;
    while ((g = Atomics.load(ctl, CTL_GEN)) === seen) { if (++spins > SPIN) Atomics.wait(ctl, CTL_GEN, seen, 100); }
    seen = g;
    const cmd = Atomics.load(ctl, CTL_CMD);
    if (cmd === CMD_PASS) {
      if (plan) solvePassPlan(S, plan, params[PAR_H2], params[PAR_TIME]);
    } else if (cmd === CMD_COLLIDE) {
      const nActive = ctl[CTL_I0], parts = ctl[CTL_I1], part = index + 1;
      const a0 = Math.floor((part * nActive) / parts), a1 = Math.floor(((part + 1) * nActive) / parts);
      collideRange(S, a0, a1, params[PAR_MARGIN], ctl[CTL_I2] === 1, params[PAR_MOVE_SCALE], params[PAR_THICK], hit);
    }
    if (Atomics.sub(ctl, CTL_PENDING, 1) === 1) Atomics.notify(ctl, CTL_PENDING);
    if (cmd === CMD_DETACH) return;
  }
}

/** Starts a helper on its port: `post` to the pool, `onMessage` from it. */
export function runClothHelper(post: (m: unknown) => void, onMessage: (cb: (m: unknown) => void) => void) {
  onMessage((m) => {
    const msg = m as { type?: string; index: number; ctl: Int32Array; params: Float64Array; state: HelperState };
    if (msg?.type !== 'attach') return;
    try {
      serve(msg.index, msg.ctl, msg.params, msg.state);
    } catch (e) {
      // Whatever it was doing is not done: the pool is let go, and the solver waits for nothing.
      Atomics.store(msg.ctl, CTL_DEAD, 1);
      Atomics.sub(msg.ctl, CTL_PENDING, 1); Atomics.notify(msg.ctl, CTL_PENDING);
      Atomics.add(msg.ctl, CTL_ACK, 1); Atomics.notify(msg.ctl, CTL_ACK);
      post({ type: 'error', message: String(e) });
    }
  });
  post({ type: 'ready' });
}
