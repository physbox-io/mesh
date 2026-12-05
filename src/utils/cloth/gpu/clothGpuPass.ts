/**
 * The stretch pass on WebGPU: a cloth's packed constraints (clothGpuPack)
 * in storage buffers, and the pass encoded as its dispatches (wide, or
 * batched behind barriers: clothPassWgsl). Positions live on the GPU as
 * vec4 (xyz, inverse mass); read back only when asked.
 *
 * Browser and worker only (navigator.gpu); nothing here runs in Node.
 */

import { BEND } from '../clothKernels';
import { GPU_COMPUTE, GPU_MAP_READ, GPU_USAGE } from './clothGpuConstants';
import { BATCH_SEGMENTS, BEND_SAVE, PASS_KINDS, RECORD_WORDS, SETTLE_KINDS, STITCH, STITCH_SETTLE, TACK, TACK_CLAMP, passGroups, type DispatchGroup, type GpuPack } from './clothGpuPack';
import { WIDE_WORKGROUP, passWgsl } from './clothPassWgsl';

export interface GpuPassOptions {
  /** Colours of at most this many constraints are batched (0: every colour its own dispatch). */
  batchMax: number;
  /** Threads in a batch's one workgroup (no more than the device's maxComputeInvocationsPerWorkgroup). */
  batchWorkgroup: number;
}

/**
 * Measured on a 2080 Ti over flag, tshirt, boned_gown, menswear and
 * urban_collection (plan, Progress): best or within 15% of it on each;
 * batching every colour was up to 2.5x slower on the largest.
 */
export const GPU_PASS_DEFAULTS: GpuPassOptions = { batchMax: 1024, batchWorkgroup: 1024 };

/** The defaults, the workgroup cut to what `device` allows. */
export function gpuPassOptions(device: GPUDevice): GpuPassOptions {
  const wg = Math.min(GPU_PASS_DEFAULTS.batchWorkgroup, device.limits.maxComputeInvocationsPerWorkgroup, device.limits.maxComputeWorkgroupSizeX);
  return { ...GPU_PASS_DEFAULTS, batchWorkgroup: wg };
}

const USAGE = GPU_USAGE;
const COMPUTE = GPU_COMPUTE, MAP_READ = GPU_MAP_READ;

interface PassPipelines {
  l0: GPUBindGroupLayout;
  lWide: GPUBindGroupLayout;
  lBatch: GPUBindGroupLayout;
  wide: GPUComputePipeline;
  batched: GPUComputePipeline;
}

const PASS_PIPE_CACHE = new WeakMap<GPUDevice, Map<number, PassPipelines>>();

function getPassPipelines(device: GPUDevice, batchWorkgroup: number): PassPipelines {
  let byWg = PASS_PIPE_CACHE.get(device);
  if (!byWg) { byWg = new Map(); PASS_PIPE_CACHE.set(device, byWg); }
  const cached = byWg.get(batchWorkgroup);
  if (cached) return cached;
  const module = device.createShaderModule({ code: passWgsl(batchWorkgroup) });
  const storage = (type: GPUBufferBindingType) => ({ visibility: COMPUTE, buffer: { type } });
  const l0 = device.createBindGroupLayout({ entries: [0, 1, 2, 3].map((binding) => ({ binding, ...storage('storage') })).concat([4, 5].map((binding) => ({ binding, ...storage('read-only-storage') }))) });
  const uni = (binding: number) => device.createBindGroupLayout({ entries: [{ binding, visibility: COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true } }] });
  const lWide = uni(0), lBatch = uni(1);
  const p: PassPipelines = {
    l0, lWide, lBatch,
    wide: device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [l0, lWide] }), compute: { module, entryPoint: 'wide' } }),
    batched: device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [l0, lBatch] }), compute: { module, entryPoint: 'batched' } }),
  };
  byWg.set(batchWorkgroup, p);
  return p;
}

const SLOT = 256;
const BATCH_BYTES = 16 + 16 * BATCH_SEGMENTS;
const BATCH_SLOT = Math.ceil(BATCH_BYTES / SLOT) * SLOT;

export class GpuPass {
  readonly n: number;
  readonly pos: GPUBuffer;
  readonly lam: GPUBuffer;
  readonly curC: GPUBuffer;
  /** The sim's time and the substep squared (f32 [time, h2]); a substep's tick advances the time on the GPU. */
  readonly clock: GPUBuffer;
  /** Each particle's extra gap from self contact (tacks hold off by it). */
  readonly extra: GPUBuffer;
  private device: GPUDevice;
  private recs: GPUBuffer;
  private owned: GPUBuffer[] = [];
  private wide: GPUComputePipeline; private batched: GPUComputePipeline;
  private g0: GPUBindGroup; private gWide: GPUBindGroup; private gBatch: GPUBindGroup;
  /** Each dispatch of a pass (and of a settle pass): its pipeline, uniform slot and workgroups. */
  private passList: { batch: boolean; offset: number; groups: number }[];
  private passLastList: { batch: boolean; offset: number; groups: number }[];
  private settleList: { batch: boolean; offset: number; groups: number }[];
  private settleLastList: { batch: boolean; offset: number; groups: number }[];
  private stitchList: { batch: boolean; offset: number; groups: number }[];
  private settleStitchList: { batch: boolean; offset: number; groups: number }[];
  private tackList: { batch: boolean; offset: number; groups: number }[];
  private tackClampList: { batch: boolean; offset: number; groups: number }[];
  private scratch: Float32Array;

  /** `shared`: buffers a substep owns and lends (positions, the clock), made here when not given. */
  constructor(device: GPUDevice, pack: GpuPack, n: number, opts: GpuPassOptions = gpuPassOptions(device), shared: { pos?: GPUBuffer; clock?: GPUBuffer } = {}) {
    this.device = device; this.n = n;
    const S = USAGE.STORAGE | USAGE.COPY_DST | USAGE.COPY_SRC;
    const buf = (size: number, usage = S) => { const b = device.createBuffer({ size: Math.max(16, size), usage }); this.owned.push(b); return b; };
    this.pos = shared.pos ?? buf(16 * n);
    this.recs = buf(4 * RECORD_WORDS * pack.count);
    device.queue.writeBuffer(this.recs, 0, pack.words);
    this.lam = buf(4 * pack.count);
    this.curC = buf(4 * pack.count);
    // Initialize curC for every bend stencil to its rest dihedral angle so substep 0 starts with dTheta = 0.
    const bendBase = pack.kindBase[BEND];
    const bendCount = pack.order[BEND]?.length ?? 0;
    if (bendCount > 0) {
      const F = new Float32Array(pack.words);
      const initC = new Float32Array(bendCount);
      for (let i = 0; i < bendCount; i++) initC[i] = F[RECORD_WORDS * (bendBase + i) + 8];
      device.queue.writeBuffer(this.curC, 4 * bendBase, initC);
    }
    this.clock = shared.clock ?? buf(16);
    this.extra = buf(4 * n);
    this.scratch = new Float32Array(4 * n);

    const pipes = getPassPipelines(device, opts.batchWorkgroup);
    const { l0, lWide, lBatch } = pipes;
    this.wide = pipes.wide;
    this.batched = pipes.batched;
    this.g0 = device.createBindGroup({ layout: l0, entries: [this.pos, this.recs, this.lam, this.curC, this.clock, this.extra].map((buffer, binding) => ({ binding, resource: { buffer } })) });

    // Every dispatch's uniform, a slot each.
    const pass = passGroups(pack.segments, opts.batchMax, PASS_KINDS), settle = passGroups(pack.segments, opts.batchMax, SETTLE_KINDS);
    const wides: Uint32Array[] = [], batches: Uint32Array[] = [];
    const list = (groups: DispatchGroup[]) => groups.map((g) => {
      if ('wide' in g) {
        const s = g.wide, count = s.end - s.start;
        wides.push(Uint32Array.of(s.kind, s.start, count, 0));
        return { batch: false, offset: SLOT * (wides.length - 1), groups: Math.ceil(count / WIDE_WORKGROUP) };
      }
      const u = new Uint32Array(BATCH_BYTES / 4);
      u[0] = g.batch.length;
      g.batch.forEach((s, i) => { u[4 + 4 * i] = s.kind; u[5 + 4 * i] = s.start; u[6 + 4 * i] = s.end; });
      batches.push(u);
      return { batch: true, offset: BATCH_SLOT * (batches.length - 1), groups: 1 };
    });
    const retag = (groups: DispatchGroup[], kind: number): DispatchGroup[] =>
      groups.map((g) => ('wide' in g ? { wide: { ...g.wide, kind } } : { batch: g.batch.map((s) => ({ ...s, kind })) }));
    const retagKind = (groups: DispatchGroup[], fromKind: number, toKind: number): DispatchGroup[] =>
      groups.map((g) => ('wide' in g
        ? { wide: g.wide.kind === fromKind ? { ...g.wide, kind: toKind } : g.wide }
        : { batch: g.batch.map((s) => (s.kind === fromKind ? { ...s, kind: toKind } : s)) }));
    const stitchGroups = passGroups(pack.segments, opts.batchMax, new Set([STITCH]));
    const tackGroups = passGroups(pack.segments, opts.batchMax, new Set([TACK]));
    this.passList = list(pass);
    this.passLastList = list(retagKind(pass, BEND, BEND_SAVE));
    this.settleList = list(settle);
    this.settleLastList = list(retagKind(settle, BEND, BEND_SAVE));
    this.stitchList = list(stitchGroups);
    this.settleStitchList = list(retag(stitchGroups, STITCH_SETTLE));
    this.tackList = list(tackGroups);
    this.tackClampList = list(retag(tackGroups, TACK_CLAMP));
    const uniforms = (parts: Uint32Array[], slot: number, size: number) => {
      const b = buf(Math.max(slot, slot * parts.length), USAGE.UNIFORM | USAGE.COPY_DST);
      parts.forEach((p, i) => device.queue.writeBuffer(b, slot * i, p));
      return { buffer: b, size };
    };
    this.gWide = device.createBindGroup({ layout: lWide, entries: [{ binding: 0, resource: uniforms(wides, SLOT, 16) }] });
    this.gBatch = device.createBindGroup({ layout: lBatch, entries: [{ binding: 1, resource: uniforms(batches, BATCH_SLOT, BATCH_BYTES) }] });
  }

  /** Dispatches a pass takes. */
  get dispatches() { return this.passList.length; }

  /** The sim's time and the substep squared, as the next passes read them. */
  setClock(time: number, h2: number) { this.device.queue.writeBuffer(this.clock, 0, Float32Array.of(time, h2, 0, 0)); }

  /** Positions and inverse masses up to the GPU. */
  writePositions(x: ArrayLike<number>, w: ArrayLike<number>) {
    const s = this.scratch;
    for (let i = 0; i < this.n; i++) { s[4 * i] = x[3 * i]; s[4 * i + 1] = x[3 * i + 1]; s[4 * i + 2] = x[3 * i + 2]; s[4 * i + 3] = w[i]; }
    this.device.queue.writeBuffer(this.pos, 0, s);
  }

  /** Every multiplier back to zero (outside a compute pass). */
  encodeResetLambdas(enc: GPUCommandEncoder) { enc.clearBuffer(this.lam); }

  /** Each particle's extra gap (self contact's), for the tacks. */
  writeExtra(extra: ArrayLike<number>) { this.device.queue.writeBuffer(this.extra, 0, Float32Array.from(extra)); }

  /** One stretch pass (or a settle pass's constraints) into an open compute pass. */
  encodePass(cp: GPUComputePassEncoder, settle = false, saveBendCurC = true) {
    this.encodeList(cp, settle
      ? (saveBendCurC ? this.settleLastList : this.settleList)
      : (saveBendCurC ? this.passLastList : this.passList));
  }

  /** Every stitch (each closing over its sew time), or every tack, into an open compute pass. */
  encodeStitches(cp: GPUComputePassEncoder) { this.encodeList(cp, this.stitchList); }
  encodeSettleStitches(cp: GPUComputePassEncoder) { this.encodeList(cp, this.settleStitchList); }
  encodeTacks(cp: GPUComputePassEncoder) { this.encodeList(cp, this.tackList); }
  encodeClampTacks(cp: GPUComputePassEncoder) { this.encodeList(cp, this.tackClampList); }

  private encodeList(cp: GPUComputePassEncoder, list: { batch: boolean; offset: number; groups: number }[]) {
    if (!list.length) return;
    cp.setBindGroup(0, this.g0);
    for (const d of list) {
      if (d.batch) { cp.setPipeline(this.batched); cp.setBindGroup(1, this.gBatch, [d.offset]); }
      else { cp.setPipeline(this.wide); cp.setBindGroup(1, this.gWide, [d.offset]); }
      cp.dispatchWorkgroups(d.groups);
    }
  }

  /** Positions back from the GPU, vec4 a particle. */
  async readPositions(): Promise<Float32Array> {
    const rb = this.device.createBuffer({ size: 16 * this.n, usage: USAGE.COPY_DST | USAGE.MAP_READ });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.pos, 0, rb, 0, 16 * this.n);
    this.device.queue.submit([enc.finish()]);
    await rb.mapAsync(MAP_READ);
    const out = new Float32Array(rb.getMappedRange()).slice();
    rb.unmap(); rb.destroy();
    return out;
  }

  /** Frees what it made (not what it was lent). */
  destroy() { for (const b of this.owned) b.destroy(); }
}
