/**
 * Body contact and friction on WebGPU (clothContactWgsl), over the
 * positions a GpuPass holds: the colliders' shapes and grids uploaded once,
 * their poses each step. Browser and worker only.
 */

import { POSE_WORDS, SHAPE_WORDS, type GpuColliders } from './clothGpuColliders';
import { CONTACT_WORKGROUP, contactWgsl } from './clothContactWgsl';
import { GPU_COMPUTE, GPU_USAGE } from './clothGpuConstants';

interface ContactPipelines {
  l0: GPUBindGroupLayout;
  l1: GPUBindGroupLayout;
  collidePipe: GPUComputePipeline;
  frictionPipe: GPUComputePipeline;
}

const CONTACT_PIPE_CACHE = new WeakMap<GPUDevice, ContactPipelines>();

function getContactPipelines(device: GPUDevice): ContactPipelines {
  const cached = CONTACT_PIPE_CACHE.get(device);
  if (cached) return cached;
  const module = device.createShaderModule({ code: contactWgsl() });
  const types: GPUBufferBindingType[] = ['storage', 'read-only-storage', 'storage', 'storage', 'storage', 'read-only-storage', 'read-only-storage', 'read-only-storage'];
  const l0 = device.createBindGroupLayout({ entries: types.map((type, binding) => ({ binding, visibility: GPU_COMPUTE, buffer: { type } })) });
  const l1 = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPU_COMPUTE, buffer: { type: 'uniform' } }] });
  const layout = device.createPipelineLayout({ bindGroupLayouts: [l0, l1] });
  const p: ContactPipelines = {
    l0, l1,
    collidePipe: device.createComputePipeline({ layout, compute: { module, entryPoint: 'collide' } }),
    frictionPipe: device.createComputePipeline({ layout, compute: { module, entryPoint: 'friction' } }),
  };
  CONTACT_PIPE_CACHE.set(device, p);
  return p;
}

export class GpuContact {
  readonly prev: GPUBuffer;
  readonly poses: GPUBuffer;
  readonly contactN: GPUBuffer; readonly contactDisp: GPUBuffer; readonly held: GPUBuffer;
  private device: GPUDevice; private n: number; private ownPrev: boolean;
  private shapes: GPUBuffer; private grids: GPUBuffer; private params: GPUBuffer;
  private collidePipe: GPUComputePipeline; private frictionPipe: GPUComputePipeline;
  private g0: GPUBindGroup; private gClear: GPUBindGroup; private gKeep: GPUBindGroup;

  /** `pos`: the positions buffer (vec4 a particle) the stretch pass works on; `prev`, where each was at the substep's start, if a substep lends it. */
  constructor(device: GPUDevice, pos: GPUBuffer, n: number, cols: GpuColliders, margin: number, prev?: GPUBuffer) {
    this.device = device; this.n = n;
    const S = GPU_USAGE.STORAGE | GPU_USAGE.COPY_DST | GPU_USAGE.COPY_SRC;
    const buf = (size: number, usage = S) => device.createBuffer({ size: Math.max(16, size), usage });
    this.ownPrev = !prev;
    this.prev = prev ?? buf(16 * n); this.contactN = buf(16 * n); this.contactDisp = buf(16 * n); this.held = buf(4 * n);
    this.shapes = buf(4 * SHAPE_WORDS * Math.max(1, cols.count)); device.queue.writeBuffer(this.shapes, 0, cols.shapes);
    this.grids = buf(cols.grids.byteLength); device.queue.writeBuffer(this.grids, 0, cols.grids);
    this.poses = buf(4 * POSE_WORDS * Math.max(1, cols.count));
    this.params = device.createBuffer({ size: 512, usage: GPU_USAGE.UNIFORM | GPU_USAGE.COPY_DST });
    const p = (clear: number) => { const a = new ArrayBuffer(32); new Uint32Array(a).set([n, cols.count, clear, 0]); new Float32Array(a)[4] = margin; return a; };
    device.queue.writeBuffer(this.params, 0, p(1)); device.queue.writeBuffer(this.params, 256, p(0));

    const pipes = getContactPipelines(device);
    this.collidePipe = pipes.collidePipe;
    this.frictionPipe = pipes.frictionPipe;
    this.g0 = device.createBindGroup({ layout: pipes.l0, entries: [pos, this.prev, this.contactN, this.contactDisp, this.held, this.shapes, this.poses, this.grids].map((buffer, binding) => ({ binding, resource: { buffer } })) });
    this.gClear = device.createBindGroup({ layout: pipes.l1, entries: [{ binding: 0, resource: { buffer: this.params, offset: 0, size: 32 } }] });
    this.gKeep = device.createBindGroup({ layout: pipes.l1, entries: [{ binding: 0, resource: { buffer: this.params, offset: 256, size: 32 } }] });
  }

  /** This step's poses (clothGpuColliders.packPoses). */
  setPoses(poses: Float32Array) { this.device.queue.writeBuffer(this.poses, 0, poses); }

  /** Every particle kept the margin clear of every collider; `clear` first zeroes what contact has recorded (a substep's first). */
  encodeCollide(cp: GPUComputePassEncoder, clear = false) {
    cp.setPipeline(this.collidePipe); cp.setBindGroup(0, this.g0); cp.setBindGroup(1, clear ? this.gClear : this.gKeep);
    cp.dispatchWorkgroups(Math.ceil(this.n / CONTACT_WORKGROUP));
  }

  /** Coulomb friction against what contact recorded, from where each particle was (`prev`). */
  encodeFriction(cp: GPUComputePassEncoder) {
    cp.setPipeline(this.frictionPipe); cp.setBindGroup(0, this.g0); cp.setBindGroup(1, this.gKeep);
    cp.dispatchWorkgroups(Math.ceil(this.n / CONTACT_WORKGROUP));
  }

  /** Every contact record back to zero (a substep's start; outside a compute pass). */
  encodeClear(enc: GPUCommandEncoder) { enc.clearBuffer(this.contactN); enc.clearBuffer(this.contactDisp); enc.clearBuffer(this.held); }

  destroy() { if (this.ownPrev) this.prev.destroy(); for (const b of [this.contactN, this.contactDisp, this.held, this.shapes, this.poses, this.grids, this.params]) b.destroy(); }
}
