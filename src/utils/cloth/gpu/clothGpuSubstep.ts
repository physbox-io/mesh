/**
 * A whole cloth substep on WebGPU, against bodies: prediction, the stretch
 * passes with stitches, ties, tacks, body contact and friction between them,
 * and velocities, in xpbd's own order. What it does not do yet (self and
 * layer contact, continuous collision, boards, zips, a hand's grab, air) a
 * sim using them still needs the CPU for (plans/cloth-webgpu-solver.md).
 *
 * The particles' state lives on the GPU; it goes up once (`writeState`) and
 * comes back only when read. Browser and worker only.
 */

import { GpuAir, type GpuAirData, type GpuWakeCylinder } from './clothGpuAir';
import { GpuCcd, type GpuCcdData } from './clothGpuCcd';
import { GPU_COMPUTE, GPU_MAP_READ, GPU_USAGE } from './clothGpuConstants';
import { GpuContact } from './clothGpuContact';
import { type GpuColliders } from './clothGpuColliders';
import { GpuLayers, type GpuLayerGroupData } from './clothGpuLayers';
import { type GpuPack } from './clothGpuPack';
import { GpuPass, gpuPassOptions, type GpuPassOptions } from './clothGpuPass';
import { GpuSelf, type GpuSelfData } from './clothGpuSelf';
import { SUBSTEP_WORKGROUP, substepWgsl } from './clothSubstepWgsl';

const USAGE = GPU_USAGE;
const COMPUTE = GPU_COMPUTE, MAP_READ = GPU_MAP_READ;
export const TIE_WORDS = 12;

interface SubstepPipelines {
  l0: GPUBindGroupLayout;
  l1: GPUBindGroupLayout;
  tick: GPUComputePipeline;
  predict: GPUComputePipeline;
  tiesIn: GPUComputePipeline;
  velocity: GPUComputePipeline;
  holdMirroredPipe: GPUComputePipeline;
}

const SUBSTEP_PIPE_CACHE = new WeakMap<GPUDevice, SubstepPipelines>();

function getSubstepPipelines(device: GPUDevice): SubstepPipelines {
  const cached = SUBSTEP_PIPE_CACHE.get(device);
  if (cached) return cached;
  const module = device.createShaderModule({ code: substepWgsl() });
  const types: GPUBufferBindingType[] = ['storage', 'storage', 'storage', 'read-only-storage', 'read-only-storage', 'storage', 'storage', 'read-only-storage'];
  const l0 = device.createBindGroupLayout({ entries: types.map((type, binding) => ({ binding, visibility: COMPUTE, buffer: { type } })) });
  const l1 = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: COMPUTE, buffer: { type: 'uniform' } }] });
  const layout = device.createPipelineLayout({ bindGroupLayouts: [l0, l1] });
  const pipe = (entryPoint: string) => device.createComputePipeline({ layout, compute: { module, entryPoint } });
  const p: SubstepPipelines = {
    l0, l1,
    tick: pipe('tick'),
    predict: pipe('predict'),
    tiesIn: pipe('tiesIn'),
    velocity: pipe('velocity'),
    holdMirroredPipe: pipe('holdMirrored'),
  };
  SUBSTEP_PIPE_CACHE.set(device, p);
  return p;
}

/** A tie as ClothSim holds it: its particle, where it starts, its anchor in the world this step (null: none), and its sew time. */
export interface GpuTie { p: number; from: number[]; anchorWorld: number[] | null; sew: number }

export interface SubstepState {
  x: ArrayLike<number>; prev: ArrayLike<number>; v: ArrayLike<number>; w: ArrayLike<number>;
  floatUntil: ArrayLike<number>; extra?: ArrayLike<number> | null; time: number;
  /** Optional per-particle velocity damping rate (s^-1, default 1.0 = `5 * 0.2`). */
  dampRate?: ArrayLike<number>;
  /** Optional per-particle CCD tangled-exemption flags (`ClothCcd.tangledPoint`). */
  tangled?: ArrayLike<number>;
}

export class GpuSubstep {
  readonly n: number;
  readonly pos: GPUBuffer; readonly prev: GPUBuffer; readonly vel: GPUBuffer; readonly ext: GPUBuffer;
  readonly ties: GPUBuffer;
  readonly pass: GpuPass; readonly contact: GpuContact;
  readonly self: GpuSelf | null; readonly layers: GpuLayers | null; readonly ccd: GpuCcd | null;
  readonly air: GpuAir | null;
  /** Stretch passes a substep (xpbd's STRETCH_PASSES). */
  readonly passes: number;
  /** Coloured constraint iterations per stretch pass (2 beats CPU 1-pass on strain/convergence). */
  readonly iterations: number;
  private device: GPUDevice;
  private floatUntil: GPUBuffer; private clock: GPUBuffer; private mirrorPairs: GPUBuffer; private params: GPUBuffer;
  private tieCount: number;
  private mirrorCount: number;
  private layerTick = 0;
  private gravity: number[];
  private tick: GPUComputePipeline; private predict: GPUComputePipeline; private tiesIn: GPUComputePipeline; private velocity: GPUComputePipeline; private holdMirroredPipe: GPUComputePipeline;
  private g0: GPUBindGroup; private g1: GPUBindGroup;
  private h: number;

  constructor(device: GPUDevice, o: {
    n: number; pack: GpuPack; colliders: GpuColliders; ties: GpuTie[];
    h: number; passes: number; iterations?: number; thickness: number; gravity: number[]; windSpeed: number; opts?: GpuPassOptions;
    self?: GpuSelfData | null; layers?: GpuLayerGroupData[] | null; ccd?: GpuCcdData | null;
    air?: GpuAirData | null; mirrorPairs?: Uint32Array | null;
  }) {
    this.device = device; this.n = o.n; this.passes = o.passes; this.iterations = Math.max(1, o.iterations ?? 2); this.h = o.h; this.tieCount = o.ties.length;
    this.mirrorCount = o.mirrorPairs ? Math.floor(o.mirrorPairs.length / 3) : 0;
    this.gravity = o.gravity.slice(0, 3);
    const n = o.n, S = USAGE.STORAGE | USAGE.COPY_DST | USAGE.COPY_SRC;
    const buf = (size: number, usage = S) => device.createBuffer({ size: Math.max(16, size), usage });
    this.pos = buf(16 * n); this.prev = buf(16 * n); this.vel = buf(16 * n); this.ext = buf(16 * n);
    this.floatUntil = buf(8 * n); this.clock = buf(16); this.ties = buf(4 * TIE_WORDS * Math.max(1, o.ties.length));
    this.mirrorPairs = buf(4 * Math.max(4, o.mirrorPairs?.length ?? 0));
    if (o.mirrorPairs?.length) device.queue.writeBuffer(this.mirrorPairs, 0, o.mirrorPairs.buffer, o.mirrorPairs.byteOffset, o.mirrorPairs.byteLength);
    this.pass = new GpuPass(device, o.pack, n, o.opts ?? gpuPassOptions(device), { pos: this.pos, clock: this.clock });
    this.contact = new GpuContact(device, this.pos, n, o.colliders, o.thickness, this.prev);
    this.self = o.self ? new GpuSelf(device, { pos: this.pos, prev: this.prev, extra: this.pass.extra, nParticles: n, data: o.self }) : null;
    this.layers = o.layers && o.layers.length
      ? new GpuLayers(device, { pos: this.pos, prev: this.prev, contactN: this.contact.contactN, contactDisp: this.contact.contactDisp, nParticles: n, thickness: o.thickness, groups: o.layers })
      : null;
    this.ccd = o.ccd ? new GpuCcd(device, this.pos, o.ccd) : null;
    this.air = o.air ? new GpuAir(device, { pos: this.pos, vel: this.vel, ext: this.ext, clock: this.clock, nParticles: n, h: o.h, data: o.air }) : null;
    this.setTies(o.ties);

    this.params = buf(48, USAGE.UNIFORM | USAGE.COPY_DST);
    this.writeParams(o.windSpeed);

    const pipes = getSubstepPipelines(device);
    this.tick = pipes.tick; this.predict = pipes.predict; this.tiesIn = pipes.tiesIn; this.velocity = pipes.velocity; this.holdMirroredPipe = pipes.holdMirroredPipe;
    this.g0 = device.createBindGroup({ layout: pipes.l0, entries: [this.pos, this.prev, this.vel, this.ext, this.floatUntil, this.clock, this.ties, this.mirrorPairs].map((buffer, binding) => ({ binding, resource: { buffer } })) });
    this.g1 = device.createBindGroup({ layout: pipes.l1, entries: [{ binding: 0, resource: { buffer: this.params } }] });
  }

  private writeParams(windSpeed: number) {
    const g = this.gravity, gMag = Math.hypot(g[0], g[1], g[2]);
    const pa = new ArrayBuffer(48), pf = new Float32Array(pa), pu = new Uint32Array(pa);
    pf.set([g[0], g[1], g[2], 0, this.h, Math.exp(-this.h) / this.h, gMag, windSpeed]);
    pu[8] = this.n; pu[9] = this.tieCount; pu[10] = this.mirrorCount;
    this.device.queue.writeBuffer(this.params, 0, pa);
  }

  /** Updates aerodynamic wind/density/wakes, gravity, and velocity wind-cap. */
  setAirEnv(wind: readonly [number, number, number], airDensity: number, settled = true, wakes: readonly GpuWakeCylinder[] = [], gravity?: readonly number[]) {
    if (gravity) { this.gravity[0] = gravity[0]; this.gravity[1] = gravity[1]; this.gravity[2] = gravity[2]; }
    this.writeParams(Math.hypot(wind[0], wind[1], wind[2]));
    this.air?.setEnv(wind, airDensity, settled, wakes);
  }

  /** The particles' state up to the GPU (at a build, or after the CPU changed it). */
  writeState(s: SubstepState) {
    const n = this.n, v4 = (a: ArrayLike<number>, w: ArrayLike<number> | null) => {
      const o = new Float32Array(4 * n);
      for (let i = 0; i < n; i++) { o[4 * i] = a[3 * i]; o[4 * i + 1] = a[3 * i + 1]; o[4 * i + 2] = a[3 * i + 2]; o[4 * i + 3] = w ? w[i] : 0; }
      return o;
    };
    const q = this.device.queue;
    q.writeBuffer(this.pos, 0, v4(s.x, s.w)); q.writeBuffer(this.prev, 0, v4(s.prev, s.w)); q.writeBuffer(this.vel, 0, v4(s.v, null));
    const fd = new Float32Array(2 * n), defaultInvHDamp = Math.exp(-this.h) / this.h;
    for (let i = 0; i < n; i++) {
      fd[2 * i] = s.floatUntil[i];
      const rate = s.dampRate ? s.dampRate[i] : 1;
      fd[2 * i + 1] = rate === 1 ? defaultInvHDamp : Math.exp(-rate * this.h) / this.h;
    }
    q.writeBuffer(this.floatUntil, 0, fd);
    q.writeBuffer(this.clock, 0, Float32Array.of(s.time, this.h * this.h, 0, 0));
    if (s.extra) this.pass.writeExtra(s.extra);
    if (s.tangled) this.ccd?.setTangled(s.tangled);
    this.self?.resetCadence();
    this.layers?.resetCadence();
    this.layerTick = 0;
  }

  /** The ties' anchors this step (they follow their bodies). */
  setTies(ties: GpuTie[]) {
    if (!ties.length) return;
    const a = new ArrayBuffer(4 * TIE_WORDS * ties.length), U = new Uint32Array(a), F = new Float32Array(a);
    ties.forEach((t, k) => {
      const o = TIE_WORDS * k;
      U[o] = t.p; F[o + 1] = t.sew; F[o + 2] = t.anchorWorld ? 1 : 0;
      F[o + 4] = t.from[0]; F[o + 5] = t.from[1]; F[o + 6] = t.from[2];
      if (t.anchorWorld) { F[o + 8] = t.anchorWorld[0]; F[o + 9] = t.anchorWorld[1]; F[o + 10] = t.anchorWorld[2]; }
    });
    this.device.queue.writeBuffer(this.ties, 0, a);
  }

  /** One substep, in xpbd's order (optionally holding L/R mirror symmetry). */
  encodeSubstep(enc: GPUCommandEncoder, mirror = false) {
    this.layers?.setMode(false);
    this.pass.encodeResetLambdas(enc);
    this.contact.encodeClear(enc);
    this.layerTick = (this.layerTick + 1) % 2;
    const cp = enc.beginComputePass();
    const own = () => { cp.setBindGroup(0, this.g0); cp.setBindGroup(1, this.g1); };
    const wide = Math.ceil(this.n / SUBSTEP_WORKGROUP);
    this.air?.encodeForces(cp);
    own(); cp.setPipeline(this.tick); cp.dispatchWorkgroups(1);
    cp.setPipeline(this.predict); cp.dispatchWorkgroups(wide);
    for (let p = 0; p < this.passes; p++) {
      for (let it = 0; it < this.iterations; it++) {
        this.pass.encodePass(cp, false, p === this.passes - 1 && it === this.iterations - 1);
      }
      this.pass.encodeStitches(cp);
      if (this.tieCount) { own(); cp.setPipeline(this.tiesIn); cp.dispatchWorkgroups(1); }
      this.pass.encodeTacks(cp);
      this.contact.encodeCollide(cp);
      if (this.layers && (p === 0 || p === this.passes - 1 || this.layerTick === 0)) {
        this.layers.encodeCollide(cp, p === 0, false);
      }
      if (this.self && p === this.passes - 1) {
        this.self.encodeCollide(cp);
      }
      this.pass.encodeTacks(cp);
      this.contact.encodeFriction(cp);
    }
    this.contact.encodeCollide(cp);
    if (this.layers) this.layers.encodeCollide(cp, false, false);
    this.pass.encodeTacks(cp);
    this.contact.encodeFriction(cp);
    this.contact.encodeCollide(cp);
    if (this.layers) this.layers.encodeCollide(cp, false, false);
    this.pass.encodeClampTacks(cp);
    own(); cp.setPipeline(this.velocity); cp.dispatchWorkgroups(wide);
    if (mirror && this.mirrorCount) {
      cp.setPipeline(this.holdMirroredPipe);
      cp.dispatchWorkgroups(Math.ceil(this.mirrorCount / SUBSTEP_WORKGROUP));
    }
    cp.end();
  }

  /** Relaxes initial 3D-vs-2D mismatches and contact penetrations in place (xpbd's settle). */
  encodeSettle(enc: GPUCommandEncoder, passes = 15) {
    this.layers?.setMode(true);
    const own = (cp: GPUComputePassEncoder) => { cp.setBindGroup(0, this.g0); cp.setBindGroup(1, this.g1); };
    for (let pass = 0; pass < passes; pass++) {
      enc.copyBufferToBuffer(this.pos, 0, this.prev, 0, 16 * this.n);
      this.pass.encodeResetLambdas(enc);
      this.contact.encodeClear(enc);
      const cp = enc.beginComputePass();
      for (let sp = 0; sp < this.passes; sp++) {
        for (let it = 0; it < this.iterations; it++) {
          this.pass.encodePass(cp, true, sp === this.passes - 1 && it === this.iterations - 1);
        }
        this.pass.encodeSettleStitches(cp);
        this.pass.encodeTacks(cp);
        this.contact.encodeCollide(cp);
      }
      this.contact.encodeCollide(cp);
      if (this.layers) this.layers.encodeCollide(cp, pass % 4 === 0, true);
      if (this.self) this.self.encodeCollide(cp, pass === 0);
      this.pass.encodeTacks(cp);
      if (this.mirrorCount) {
        own(cp);
        cp.setPipeline(this.holdMirroredPipe);
        cp.dispatchWorkgroups(Math.ceil(this.mirrorCount / SUBSTEP_WORKGROUP));
      }
      cp.end();
    }
    enc.copyBufferToBuffer(this.pos, 0, this.prev, 0, 16 * this.n);
    enc.clearBuffer(this.vel);
  }

  /** A buffer's vec4s back from the GPU. */
  async read(buffer: GPUBuffer = this.pos): Promise<Float32Array> {
    const rb = this.device.createBuffer({ size: buffer.size, usage: USAGE.COPY_DST | USAGE.MAP_READ });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(buffer, 0, rb, 0, buffer.size);
    this.device.queue.submit([enc.finish()]);
    await rb.mapAsync(MAP_READ);
    const out = new Float32Array(rb.getMappedRange()).slice();
    rb.unmap(); rb.destroy();
    return out;
  }

  destroy() {
    this.pass.destroy(); this.contact.destroy();
    this.self?.destroy(); this.layers?.destroy(); this.ccd?.destroy(); this.air?.destroy();
    for (const b of [this.pos, this.prev, this.vel, this.ext, this.floatUntil, this.clock, this.ties, this.mirrorPairs, this.params]) b.destroy();
  }
}
