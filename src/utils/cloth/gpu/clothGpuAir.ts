/**
 * Packing and WebGPU runner for aerodynamic drag & wind forces (clothAirWgsl).
 * Writes per-particle aerodynamic accelerations directly into `GpuSubstep.ext`
 * before each substep's `predict` kernel.
 */

import { AIR_WORKGROUP, airApplyWgsl, airComputeWgsl } from './clothAirWgsl';
import { GPU_COMPUTE, GPU_USAGE } from './clothGpuConstants';

const USAGE = GPU_USAGE;
const COMPUTE = GPU_COMPUTE;

interface AirPipelines {
  lParam: GPUBindGroupLayout;
  lCompute: GPUBindGroupLayout;
  lApply: GPUBindGroupLayout;
  computePipe: GPUComputePipeline;
  applyPipe: GPUComputePipeline;
}

const AIR_PIPE_CACHE = new WeakMap<GPUDevice, AirPipelines>();

function getAirPipelines(device: GPUDevice): AirPipelines {
  const cached = AIR_PIPE_CACHE.get(device);
  if (cached) return cached;
  const lParam = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: COMPUTE, buffer: { type: 'uniform' } }] });
  const mkLayout = (types: GPUBufferBindingType[]) =>
    device.createBindGroupLayout({ entries: types.map((type, binding) => ({ binding, visibility: COMPUTE, buffer: { type } })) });
  const lCompute = mkLayout(['read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'storage']);
  const lApply = mkLayout(['storage', 'storage']);
  const p: AirPipelines = {
    lParam, lCompute, lApply,
    computePipe: device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [lCompute, lParam] }), compute: { module: device.createShaderModule({ code: airComputeWgsl() }), entryPoint: 'airCompute' } }),
    applyPipe: device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [lApply, lParam] }), compute: { module: device.createShaderModule({ code: airApplyWgsl() }), entryPoint: 'airApply' } }),
  };
  AIR_PIPE_CACHE.set(device, p);
  return p;
}

export interface GpuAirData {
  nt: number;
  /** u32[3*nt]: global triangle vertex indices. */
  tris: Uint32Array;
  /** vec2f[nt]: (triCd, chordRef). */
  triAir: Float32Array;
}

export interface GpuWakeCylinder {
  ax: number; ay: number; az: number;
  bx: number; by: number; bz: number;
  diam: number; active: boolean;
}

export function packAirData(
  tris: ArrayLike<number>,
  triCd: ArrayLike<number>,
  triPiece: ArrayLike<number>,
  pieceChord: ArrayLike<number>,
): GpuAirData {
  const nt = tris.length / 3;
  const tOut = new Uint32Array(Math.max(3, 3 * nt));
  for (let k = 0; k < 3 * nt; k++) tOut[k] = tris[k];
  const triAir = new Float32Array(2 * Math.max(1, nt));
  for (let t = 0; t < nt; t++) {
    triAir[2 * t] = triCd[t];
    triAir[2 * t + 1] = pieceChord[triPiece[t]] || 0.5;
  }
  return { nt, tris: tOut, triAir };
}

export class GpuAir {
  readonly data: GpuAirData;
  private device: GPUDevice;
  private nParticles: number;
  private h: number;
  private tris: GPUBuffer;
  private triAir: GPUBuffer;
  private wakes: GPUBuffer;
  private extAccum: GPUBuffer;
  private params: GPUBuffer;
  private computePipe: GPUComputePipeline;
  private applyPipe: GPUComputePipeline;
  private gCompute: GPUBindGroup;
  private gApply: GPUBindGroup;
  private gParam: GPUBindGroup;
  private active = false;
  private maxWakes: number;

  constructor(device: GPUDevice, o: {
    pos: GPUBuffer;
    vel: GPUBuffer;
    ext: GPUBuffer;
    clock: GPUBuffer;
    nParticles: number;
    h: number;
    data: GpuAirData;
    maxWakes?: number;
  }) {
    this.device = device;
    this.nParticles = o.nParticles;
    this.h = o.h;
    this.data = o.data;
    this.maxWakes = Math.max(1, o.maxWakes ?? 16);

    const S = USAGE.STORAGE | USAGE.COPY_DST | USAGE.COPY_SRC;
    const buf = (size: number, usage = S) => device.createBuffer({ size: Math.max(16, size), usage });
    const upload = (arr: ArrayBufferView) => {
      const b = buf(arr.byteLength);
      device.queue.writeBuffer(b, 0, arr.buffer, arr.byteOffset, arr.byteLength);
      return b;
    };

    this.tris = upload(o.data.tris);
    this.triAir = upload(o.data.triAir);
    this.wakes = buf(32 * this.maxWakes);
    this.extAccum = buf(12 * Math.max(1, o.nParticles));
    this.params = buf(48, USAGE.UNIFORM | USAGE.COPY_DST);

    const pipes = getAirPipelines(device);
    this.computePipe = pipes.computePipe;
    this.applyPipe = pipes.applyPipe;

    const bg = (layout: GPUBindGroupLayout, bufs: GPUBuffer[]) =>
      device.createBindGroup({ layout, entries: bufs.map((buffer, binding) => ({ binding, resource: { buffer } })) });
    this.gCompute = bg(pipes.lCompute, [o.pos, o.vel, this.tris, this.triAir, this.wakes, o.clock, this.extAccum]);
    this.gApply = bg(pipes.lApply, [o.ext, this.extAccum]);
    this.gParam = bg(pipes.lParam, [this.params]);
  }

  /** Sets wind, air density, settled flag, and wake cylinders for subsequent substeps. */
  setEnv(wind: readonly [number, number, number], airDensity: number, settled = true, wakes: readonly GpuWakeCylinder[] = []) {
    this.active = airDensity > 0 && this.data.nt > 0;
    const [wx0, wy0, wz0] = wind;
    const meanSpeed = Math.hypot(wx0, wy0, wz0);
    const horizSpeed = Math.hypot(wx0, wy0);
    const hasMeanWind = meanSpeed > 0;
    const doTurb = settled && meanSpeed >= 0.5 && horizSpeed >= 1e-4;
    const uxWind = horizSpeed >= 1e-4 ? wx0 / horizSpeed : 1;
    const uyWind = horizSpeed >= 1e-4 ? wy0 / horizSpeed : 0;
    const nWake = Math.min(wakes.length, this.maxWakes);

    const ab = new ArrayBuffer(48), u = new Uint32Array(ab), f = new Float32Array(ab);
    u[0] = this.data.nt; u[1] = this.nParticles; u[2] = nWake;
    u[3] = (hasMeanWind ? 1 : 0) | (doTurb ? 2 : 0);
    f[4] = wx0; f[5] = wy0; f[6] = wz0; f[7] = meanSpeed;
    f[8] = uxWind; f[9] = uyWind; f[10] = airDensity; f[11] = 0.35 / this.h;
    this.device.queue.writeBuffer(this.params, 0, ab);

    if (nWake > 0) {
      const wf = new Float32Array(8 * nWake);
      for (let i = 0; i < nWake; i++) {
        const w = wakes[i], o = 8 * i;
        wf[o] = w.ax; wf[o + 1] = w.ay; wf[o + 2] = w.az; wf[o + 3] = w.diam;
        wf[o + 4] = w.bx; wf[o + 5] = w.by; wf[o + 6] = w.bz; wf[o + 7] = w.active ? 1 : 0;
      }
      this.device.queue.writeBuffer(this.wakes, 0, wf);
    }
  }

  /** Computes aerodynamic accelerations into `ext` inside an active compute pass. */
  encodeForces(cp: GPUComputePassEncoder) {
    if (!this.active) return;
    cp.setBindGroup(1, this.gParam);
    cp.setPipeline(this.computePipe);
    cp.setBindGroup(0, this.gCompute);
    cp.dispatchWorkgroups(Math.ceil(this.data.nt / AIR_WORKGROUP));
    cp.setPipeline(this.applyPipe);
    cp.setBindGroup(0, this.gApply);
    cp.dispatchWorkgroups(Math.ceil(this.nParticles / AIR_WORKGROUP));
  }

  destroy() {
    for (const b of [this.tris, this.triAir, this.wakes, this.extAccum, this.params]) b.destroy();
  }
}
