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

import type { AirArrays, BoxHash, ConstraintArrays, ContactArrays, PassPlan } from './clothKernels';
import type { Collider } from './clothColliders';
import type { CcdArrays } from './clothCcd';
import type { LayerBuffers, LayerGroup } from './clothLayers';
import type { SelfGroup, SelfSearchGroup } from './clothSelf';

/** One helper's self-contact lists (clothSelf.listRange), CSR from 0. */
export interface HelperLists { active: Int32Array; ends: Int32Array; cand: Int32Array; candD: Float64Array }

/** The control word layout (Int32 slots of `ctl`). */
export const CTL_CMD = 0, CTL_GEN = 1, CTL_PENDING = 2, CTL_ACK = 3, CTL_I0 = 4, CTL_I1 = 5, CTL_I2 = 6, CTL_DEAD = 7;
export const CTL_I3 = 8, CTL_I4 = 9, CTL_I5 = 10, CTL_I6 = 11;
/** Helpers asleep on the generation word, and whether the solver is asleep on the pending one: only a sleeper is woken (a wake is a system call). */
export const CTL_SLEEP = 12, CTL_MAIN_SLEEP = 13;
/** Per helper, from here: how many meetings it found (continuous collision), or -1 if more than its buffer holds. */
export const CTL_HITS = 16;
export const CTL_INTS = 32;
/** Float parameters of a share. */
export const PAR_MARGIN = 0, PAR_MOVE_SCALE = 1, PAR_H2 = 2, PAR_TIME = 3, PAR_THICK = 4;
/** A continuous-collision look's bounds (6) and cell sizes. */
export const PAR_R0 = 5, PAR_INV_CELL = 11, PAR_INV_COARSE = 12;
/** A layer group's contact reach and depth. */
export const PAR_REACH = 13, PAR_MAX_DEPTH = 14;
/** The air of a substep: wind (3), mean speed, its heading (2), turbulence, time, density, drag cap. */
export const PAR_AIR = 16;
export const PARAMS = 32;

export const CMD_DETACH = 1, CMD_PASS = 2, CMD_COLLIDE = 3, CMD_RELOAD = 4, CMD_CCD_PT = 5, CMD_CCD_EE = 6, CMD_LAYER = 7, CMD_AIR = 8, CMD_SELF_LIST = 9, CMD_SELF_SEARCH = 10, CMD_HASH_COUNT = 11, CMD_HASH_FILL = 12, CMD_CCD_COUNT = 13, CMD_CCD_FILL = 14, CMD_COLOUR_SLICE = 15;
/** A look ahead's reach squared and reach (clothSelf.searchRange). */
export const PAR_REACH2 = 26, PAR_REACH_HAIR = 27;

/** Meetings a helper's buffer holds, each as 11 numbers (clothCcd's Hit). */
export const HIT_CAP = 4096;
export const HIT_SIZE = 11;

/** What a helper reads of continuous collision: the look's arrays, the step's two ends when not the solver's own, and a buffer per helper for what it finds. */
export interface HelperCcd extends CcdArrays {
  x0: Float64Array;
  x1: Float64Array;
  hits: Float64Array[];
  /** Each thread's counts and cursors for a look's hash (thread 0 the solver's). */
  counts: Int32Array[];
  cursors: Int32Array[];
}

/** What a helper is handed: the solver's arrays (shared), its plans, the colliders (their grids shared). */
export interface HelperState extends ConstraintArrays, Omit<ContactArrays, 'colliders'> {
  colliders: Collider[];
  /** Per helper (index h): its share of a stretch pass, or null for none. */
  plans: (PassPlan | null)[];
  air: AirArrays;
  ccd?: HelperCcd;
  /** The triangle hashes built on the helpers (by id, with their entries), and each thread's counts and cursors (thread 0 the solver's). */
  hashes?: { list: (BoxHash & { entries: Int32Array })[]; counts: Int32Array[]; cursors: Int32Array[] };
  /** The self-contact group, each helper's lists, and how far each point has moved (a look ahead reads it). */
  self?: { group: SelfGroup & SelfSearchGroup & { found: Float64Array }; lists: HelperLists[]; moved: Float64Array };
  /** The layer groups, and the contact arrays their loops write. */
  layers?: { groups: LayerGroup[] } & Omit<LayerBuffers, 'x' | 'prev' | 'w'>;
  /** Graph-coloured constraint arrays (shared memory) for single-island parallel passes (CMD_COLOUR_SLICE). */
  coloured?: ConstraintArrays;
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

  /**
   * Gives the helpers new arrays for the cloth they hold (`patch` over what
   * they were handed): they leave their wait, take it, and wait again. False
   * (the solver then runs alone) if they do not answer.
   */
  update(owner: object, patch: Partial<HelperState>, timeoutMs = 5000): boolean {
    if (!this.serves(owner)) return false;
    Atomics.store(this.ctl, CTL_ACK, 0);
    for (let h = 0; h < this.helpers; h++) this.ports[h].postMessage({ type: 'update', patch });
    this.start(CMD_RELOAD);
    this.join();
    const until = performance.now() + timeoutMs;
    for (;;) {
      const a = Atomics.load(this.ctl, CTL_ACK);
      if (a >= this.helpers) return true;
      if (Atomics.load(this.ctl, CTL_DEAD) || performance.now() > until) { this.dead = true; return false; }
      Atomics.wait(this.ctl, CTL_ACK, a, 50);
    }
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
    if (Atomics.load(ctl, CTL_SLEEP) > 0) Atomics.notify(ctl, CTL_GEN);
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
      if (++spins > SPIN) {
        Atomics.store(ctl, CTL_MAIN_SLEEP, 1);
        Atomics.wait(ctl, CTL_PENDING, p, 20);
        Atomics.store(ctl, CTL_MAIN_SLEEP, 0);
      }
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
