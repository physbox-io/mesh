/**
 * Helper threads for the cloth solver (xpbd): the solver's arrays live in
 * shared memory, and at each piece of work that splits (body contact by
 * point, the stretch pass's constraints by island) the solver hands each
 * helper its share, does its own, and waits for theirs. The shares touch
 * no particle in common, so the cloth comes out bit for bit as it does on
 * one thread (clothKernels).
 *
 * The helpers block on an Atomics word between shares (spinning a moment
 * first: the shares come microseconds apart), so a share costs about a
 * microsecond to hand out. The solver never needs them: until a pool is
 * ready, or where there is no shared memory, it runs everything itself.
 *
 * One pool per thread that runs cloth (the physics worker), set with
 * `setClothPool`; the cloth it serves is the last that attached.
 */

import type { ConstraintArrays, ContactArrays, PassPlan } from './clothKernels';
import type { Collider } from './clothColliders';

/** The control word layout (Int32 slots of `ctl`). */
export const CTL_CMD = 0, CTL_GEN = 1, CTL_PENDING = 2, CTL_ACK = 3, CTL_I0 = 4, CTL_I1 = 5, CTL_I2 = 6, CTL_DEAD = 7;
export const CTL_INTS = 16;
/** Float parameters of a share. */
export const PAR_MARGIN = 0, PAR_MOVE_SCALE = 1, PAR_H2 = 2, PAR_TIME = 3, PAR_THICK = 4;
export const PARAMS = 8;

export const CMD_DETACH = 1, CMD_PASS = 2, CMD_COLLIDE = 3;

/** What a helper is handed: the solver's arrays (shared), its plans, the colliders (their grids shared). */
export interface HelperState extends ConstraintArrays, Omit<ContactArrays, 'colliders'> {
  colliders: Collider[];
  /** Per helper (index h): its share of a stretch pass, or null for none. */
  plans: (PassPlan | null)[];
}

/** A helper thread as the pool talks to it: a browser Worker, or a Node worker_threads one adapted. */
export interface HelperPort {
  postMessage(msg: unknown): void;
  onMessage(cb: (msg: unknown) => void): void;
  terminate(): void;
}

const canShare = () => typeof SharedArrayBuffer !== 'undefined' && typeof Atomics !== 'undefined'
  && ((globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated ?? true);

type Typed = Float64Array | Float32Array | Int32Array | Int8Array | Uint8Array;

/** A copy of `a` in shared memory (`a` itself if it is already, or memory cannot be shared). */
export function shareArray<T extends Typed>(a: T): T {
  if (!canShare() || a.buffer instanceof SharedArrayBuffer) return a;
  const C = a.constructor as { new (b: SharedArrayBuffer, o: number, n: number): T; BYTES_PER_ELEMENT: number };
  const out = new C(new SharedArrayBuffer(Math.max(C.BYTES_PER_ELEMENT, a.byteLength)), 0, a.length);
  out.set(a as never);
  return out;
}

/** Spins before a wait: shares come microseconds apart, a wake from a wait takes tens. */
const SPIN = 20000;

export class ClothPool {
  readonly helpers: number;
  private ports: HelperPort[];
  private started = 0;
  private dead = false;
  readonly ctl: Int32Array;
  readonly params: Float64Array;
  private owner: object | null = null;
  private attached = false;
  /** Shares handed out, by command: what the tests read to know the work was split. */
  readonly handed = new Map<number, number>();

  constructor(ports: HelperPort[]) {
    this.ports = ports;
    this.helpers = ports.length;
    this.ctl = new Int32Array(new SharedArrayBuffer(4 * CTL_INTS));
    this.params = new Float64Array(new SharedArrayBuffer(8 * PARAMS));
    for (const p of ports) {
      p.onMessage((m) => {
        const msg = m as { type?: string };
        if (msg?.type === 'ready') this.started++;
        else if (msg?.type === 'error') this.dead = true;
      });
    }
  }

  /** Every helper has loaded and none has failed. */
  get ready(): boolean { return !this.dead && Atomics.load(this.ctl, CTL_DEAD) === 0 && this.started === this.helpers && this.helpers > 0; }

  /** Whether `owner` is the cloth the helpers hold now. */
  serves(owner: object): boolean { return this.attached && this.owner === owner && this.ready; }

  /**
   * Hands the helpers `state` for `owner` (whatever they held before is let
   * go). Waits for them; false (and the solver runs alone) if they do not
   * answer within `timeoutMs`.
   */
  attach(owner: object, state: HelperState, timeoutMs = 5000): boolean {
    if (!this.ready) return false;
    this.detach();
    Atomics.store(this.ctl, CTL_ACK, 0);
    for (let h = 0; h < this.helpers; h++) this.ports[h].postMessage({ type: 'attach', index: h, ctl: this.ctl, params: this.params, state });
    const until = performance.now() + timeoutMs;
    for (;;) {
      const a = Atomics.load(this.ctl, CTL_ACK);
      if (a >= this.helpers) break;
      if (Atomics.load(this.ctl, CTL_DEAD)) { this.dead = true; return false; }
      if (performance.now() > until) { this.dead = true; return false; }
      Atomics.wait(this.ctl, CTL_ACK, a, 50);
    }
    this.owner = owner;
    this.attached = true;
    return true;
  }

  /** Lets the held cloth go: the helpers leave their wait and return to their messages. */
  detach() {
    if (!this.attached) return;
    this.start(CMD_DETACH);
    this.join();
    this.attached = false;
    this.owner = null;
  }

  /** Hands out a share (`cmd`, with `ctl`'s int slots and `params` already written). */
  start(cmd: number) {
    const ctl = this.ctl;
    this.handed.set(cmd, (this.handed.get(cmd) ?? 0) + 1);
    Atomics.store(ctl, CTL_CMD, cmd);
    Atomics.store(ctl, CTL_PENDING, this.helpers);
    Atomics.add(ctl, CTL_GEN, 1);
    Atomics.notify(ctl, CTL_GEN);
  }

  /**
   * Waits for every helper to finish its share. A helper that failed lets
   * the pool go (`ready` turns false) rather than leave the solver waiting.
   */
  join() {
    const ctl = this.ctl;
    let spins = 0;
    for (;;) {
      const p = Atomics.load(ctl, CTL_PENDING);
      if (p <= 0) return;
      if (++spins > SPIN) Atomics.wait(ctl, CTL_PENDING, p, 20);
    }
  }

  terminate() {
    this.dead = true;
    for (const p of this.ports) p.terminate();
  }
}

let current: ClothPool | null = null;
/** The pool the cloth built on this thread uses (null: none). */
export function setClothPool(p: ClothPool | null) { current = p; }
export function clothPool(): ClothPool | null { return current; }
/** Whether cloth built now should keep its arrays in shared memory, for a pool now or once it is ready. */
export function clothPoolWanted(): boolean { return current !== null && canShare(); }
