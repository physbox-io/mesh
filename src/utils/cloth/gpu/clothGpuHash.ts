/**
 * GPU counting-sort spatial hash (clothHashWgsl): builds AABB boxes and bucket
 * CSR arrays (`start`, `entries`) for triangles or edges entirely on the GPU.
 * Pipelines are cached per GPUDevice so multiple hashes (self, layers, CCD)
 * share compiled shader modules.
 */

import { GPU_COMPUTE, GPU_USAGE } from './clothGpuConstants';
import { HASH_WORKGROUP, SCAN_BLOCK, hashBuildWgsl, hashScanWgsl } from './clothHashWgsl';

const USAGE = GPU_USAGE;
const COMPUTE = GPU_COMPUTE;

export function nextHashBuckets(nPrims: number): number {
  let p = 1024;
  const target = Math.max(1024, 2 * nPrims);
  while (p < target && p < SCAN_BLOCK * SCAN_BLOCK) p <<= 1;
  return p;
}

interface HashPipelines {
  lBuild: GPUBindGroupLayout;
  lScan: GPUBindGroupLayout;
  lParam: GPUBindGroupLayout;
  zeroCounts: GPUComputePipeline;
  boxAndCount: GPUComputePipeline;
  fill: GPUComputePipeline;
  scanBlocks: GPUComputePipeline;
  scanBlockSums: GPUComputePipeline;
  addBlockOffsets: GPUComputePipeline;
}

const PIPE_CACHE = new WeakMap<GPUDevice, HashPipelines>();

function getPipelines(device: GPUDevice): HashPipelines {
  const cached = PIPE_CACHE.get(device);
  if (cached) return cached;
  const lBuild = device.createBindGroupLayout({
    entries: (['read-only-storage', 'read-only-storage', 'read-only-storage', 'storage', 'storage', 'storage', 'storage'] as GPUBufferBindingType[])
      .map((type, binding) => ({ binding, visibility: COMPUTE, buffer: { type } })),
  });
  const lScan = device.createBindGroupLayout({
    entries: (['read-only-storage', 'storage', 'storage', 'storage'] as GPUBufferBindingType[])
      .map((type, binding) => ({ binding, visibility: COMPUTE, buffer: { type } })),
  });
  const lParam = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: COMPUTE, buffer: { type: 'uniform' } }] });
  const buildLayout = device.createPipelineLayout({ bindGroupLayouts: [lBuild, lParam] });
  const scanLayout = device.createPipelineLayout({ bindGroupLayouts: [lScan, lParam] });
  const buildMod = device.createShaderModule({ code: hashBuildWgsl() });
  const scanMod = device.createShaderModule({ code: hashScanWgsl() });
  const p: HashPipelines = {
    lBuild, lScan, lParam,
    zeroCounts: device.createComputePipeline({ layout: buildLayout, compute: { module: buildMod, entryPoint: 'zeroCounts' } }),
    boxAndCount: device.createComputePipeline({ layout: buildLayout, compute: { module: buildMod, entryPoint: 'boxAndCount' } }),
    fill: device.createComputePipeline({ layout: buildLayout, compute: { module: buildMod, entryPoint: 'fill' } }),
    scanBlocks: device.createComputePipeline({ layout: scanLayout, compute: { module: scanMod, entryPoint: 'scanBlocks' } }),
    scanBlockSums: device.createComputePipeline({ layout: scanLayout, compute: { module: scanMod, entryPoint: 'scanBlockSums' } }),
    addBlockOffsets: device.createComputePipeline({ layout: scanLayout, compute: { module: scanMod, entryPoint: 'addBlockOffsets' } }),
  };
  PIPE_CACHE.set(device, p);
  return p;
}

export class GpuBoxHash {
  readonly count: number;
  readonly buckets: number;
  readonly mask: number;
  readonly maxEntries: number;
  readonly boxes: GPUBuffer;
  readonly start: GPUBuffer;
  readonly entries: GPUBuffer;
  private device: GPUDevice;
  private pipes: HashPipelines;
  private counts: GPUBuffer;
  private cursor: GPUBuffer;
  private blockSums: GPUBuffer;
  private params: GPUBuffer;
  private gBuild: GPUBindGroup;
  private gScan: GPUBindGroup;
  private gParam: GPUBindGroup;
  private numBlocks: number;
  private vertsPer: number;
  private swept: number;

  constructor(device: GPUDevice, o: {
    pos0: GPUBuffer;
    pos1?: GPUBuffer;
    prims: GPUBuffer;
    count: number;
    vertsPer: 2 | 3;
    margin: number;
    invCell: number;
    buckets?: number;
    maxEntries?: number;
  }) {
    this.device = device;
    this.pipes = getPipelines(device);
    this.count = o.count;
    this.vertsPer = o.vertsPer;
    this.swept = o.pos1 && o.pos1 !== o.pos0 ? 1 : 0;
    this.buckets = o.buckets ?? nextHashBuckets(o.count);
    this.mask = this.buckets - 1;
    this.numBlocks = Math.ceil(this.buckets / SCAN_BLOCK);
    this.maxEntries = o.maxEntries ?? Math.max(8192, 16 * o.count);

    const S = USAGE.STORAGE | USAGE.COPY_DST | USAGE.COPY_SRC;
    const buf = (size: number, usage = S) => device.createBuffer({ size: Math.max(16, size), usage });
    this.boxes = buf(32 * Math.max(1, o.count));
    this.counts = buf(4 * this.buckets);
    this.start = buf(4 * (this.buckets + 1));
    this.cursor = buf(4 * this.buckets);
    this.entries = buf(4 * this.maxEntries);
    this.blockSums = buf(4 * SCAN_BLOCK);
    this.params = buf(48, USAGE.UNIFORM | USAGE.COPY_DST);
    this.setParams(o.margin, o.invCell);

    const p1 = o.pos1 ?? o.pos0;
    this.gBuild = device.createBindGroup({
      layout: this.pipes.lBuild,
      entries: [o.pos0, p1, o.prims, this.boxes, this.counts, this.cursor, this.entries].map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    this.gScan = device.createBindGroup({
      layout: this.pipes.lScan,
      entries: [this.counts, this.start, this.cursor, this.blockSums].map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    this.gParam = device.createBindGroup({
      layout: this.pipes.lParam,
      entries: [{ binding: 0, resource: { buffer: this.params } }],
    });
  }

  setParams(margin: number, invCell: number) {
    const ab = new ArrayBuffer(48), u = new Uint32Array(ab), f = new Float32Array(ab);
    u[0] = this.count; u[1] = this.vertsPer; u[2] = this.buckets; u[3] = this.mask;
    u[4] = this.maxEntries; u[5] = this.swept; u[6] = this.numBlocks; u[7] = 0;
    f[8] = margin; f[9] = invCell;
    this.device.queue.writeBuffer(this.params, 0, ab);
  }

  /** Rebuilds boxes, bucket start offsets, and entries inside an active compute pass. */
  encodeBuild(cp: GPUComputePassEncoder) {
    if (!this.count) return;
    const P = this.pipes;
    const wgPrims = Math.ceil(this.count / HASH_WORKGROUP);
    const wgBuckets = Math.ceil(this.buckets / HASH_WORKGROUP);

    cp.setBindGroup(0, this.gBuild);
    cp.setBindGroup(1, this.gParam);
    cp.setPipeline(P.zeroCounts);
    cp.dispatchWorkgroups(wgBuckets);
    cp.setPipeline(P.boxAndCount);
    cp.dispatchWorkgroups(wgPrims);

    cp.setBindGroup(0, this.gScan);
    cp.setPipeline(P.scanBlocks);
    cp.dispatchWorkgroups(this.numBlocks);
    cp.setPipeline(P.scanBlockSums);
    cp.dispatchWorkgroups(1);
    cp.setPipeline(P.addBlockOffsets);
    cp.dispatchWorkgroups(this.numBlocks);

    cp.setBindGroup(0, this.gBuild);
    cp.setPipeline(P.fill);
    cp.dispatchWorkgroups(wgPrims);
  }

  destroy() {
    for (const b of [this.boxes, this.counts, this.start, this.cursor, this.entries, this.blockSums, this.params]) b.destroy();
  }
}
