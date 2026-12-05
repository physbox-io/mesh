/**
 * GPU swept continuous collision detector (clothCcdWgsl + GpuBoxHash).
 * Detects whether any non-sewn point-triangle or edge-edge pair meets between
 * `pos0` (snapshot at window start) and `pos` (current positions).
 *
 * When `readHitCount()` is 0 (the common case on draped cloth), no crossings
 * occurred and no position readback is needed. When > 0, the caller falls back
 * to CPU `ClothCcd.resolve` for exact Bridson impact-zone resolution.
 */

import { CCD_ETA, CCD_WORKGROUP, ccdEdgeEdgeWgsl, ccdPointTriWgsl } from './clothCcdWgsl';
import { GPU_COMPUTE, GPU_MAP_READ, GPU_USAGE } from './clothGpuConstants';
import { GpuBoxHash } from './clothGpuHash';

const USAGE = GPU_USAGE;
const COMPUTE = GPU_COMPUTE, MAP_READ = GPU_MAP_READ;
export const CCD_CELL = 0.012;

interface CcdPipelines {
  l0: GPUBindGroupLayout;
  lParam: GPUBindGroupLayout;
  ptPipe: GPUComputePipeline;
  eePipe: GPUComputePipeline;
}

const CCD_PIPE_CACHE = new WeakMap<GPUDevice, CcdPipelines>();

function getCcdPipelines(device: GPUDevice): CcdPipelines {
  const cached = CCD_PIPE_CACHE.get(device);
  if (cached) return cached;
  const l0 = device.createBindGroupLayout({
    entries: (['read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'storage'] as GPUBufferBindingType[])
      .map((type, binding) => ({ binding, visibility: COMPUTE, buffer: { type } })),
  });
  const lParam = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: COMPUTE, buffer: { type: 'uniform' } }] });
  const pl = device.createPipelineLayout({ bindGroupLayouts: [l0, lParam] });
  const p: CcdPipelines = {
    l0, lParam,
    ptPipe: device.createComputePipeline({ layout: pl, compute: { module: device.createShaderModule({ code: ccdPointTriWgsl() }), entryPoint: 'ccdPointTri' } }),
    eePipe: device.createComputePipeline({ layout: pl, compute: { module: device.createShaderModule({ code: ccdEdgeEdgeWgsl() }), entryPoint: 'ccdEdgeEdge' } }),
  };
  CCD_PIPE_CACHE.set(device, p);
  return p;
}

export interface GpuCcdData {
  n: number;
  nt: number;
  ne: number;
  cell: number;
  /** u32[n]: bits 0..29 = root, bit 30 = tangled, bit 31 = onCloth. */
  pInfo: Uint32Array;
  /** u32[3*nt]: global triangle indices. */
  tris: Uint32Array;
  /** u32[2*ne]: unique undirected triangle edges. */
  edges: Uint32Array;
}

export function packCcdData(
  n: number,
  tris: ArrayLike<number>,
  root: ArrayLike<number>,
  cell = CCD_CELL,
  tangled?: ArrayLike<number>,
): GpuCcdData {
  const nt = tris.length / 3;
  const onCloth = new Uint8Array(n);
  const seen = new Set<number>(), E: number[] = [];
  for (let t = 0; t < tris.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const p = tris[t + k], q = tris[t + ((k + 1) % 3)];
      onCloth[p] = 1;
      const a = Math.min(p, q), b = Math.max(p, q), key = a * n + b;
      if (!seen.has(key)) { seen.add(key); E.push(a, b); }
    }
  }
  const pInfo = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    pInfo[i] = ((root[i] & 0x3fffffff) | (tangled?.[i] ? 0x40000000 : 0) | (onCloth[i] ? 0x80000000 : 0)) >>> 0;
  }
  const tOut = new Uint32Array(Math.max(3, 3 * nt));
  for (let k = 0; k < 3 * nt; k++) tOut[k] = tris[k];
  return { n, nt, ne: E.length / 2, cell, pInfo, tris: tOut, edges: Uint32Array.from(E.length ? E : [0, 0]) };
}

export class GpuCcd {
  readonly data: GpuCcdData;
  readonly pos0: GPUBuffer;
  readonly hitCount: GPUBuffer;
  readonly triHash: GpuBoxHash;
  readonly edgeHash: GpuBoxHash;
  private device: GPUDevice;
  private pos: GPUBuffer;
  private pInfo: GPUBuffer;
  private tris: GPUBuffer;
  private edges: GPUBuffer;
  private ptParams: GPUBuffer;
  private eeParams: GPUBuffer;
  private hitReadback: GPUBuffer;
  private ptPipe: GPUComputePipeline;
  private eePipe: GPUComputePipeline;
  private gPt: GPUBindGroup;
  private gEe: GPUBindGroup;
  private gPtParam: GPUBindGroup;
  private gEeParam: GPUBindGroup;

  constructor(device: GPUDevice, pos: GPUBuffer, data: GpuCcdData) {
    this.device = device;
    this.pos = pos;
    this.data = data;
    const S = USAGE.STORAGE | USAGE.COPY_DST | USAGE.COPY_SRC;
    const buf = (size: number, usage = S) => device.createBuffer({ size: Math.max(16, size), usage });
    const upload = (arr: ArrayBufferView) => {
      const b = buf(arr.byteLength);
      device.queue.writeBuffer(b, 0, arr.buffer, arr.byteOffset, arr.byteLength);
      return b;
    };

    this.pos0 = buf(16 * Math.max(1, data.n));
    this.hitCount = buf(16);
    this.hitReadback = device.createBuffer({ size: 16, usage: USAGE.COPY_DST | USAGE.MAP_READ });
    this.pInfo = upload(data.pInfo);
    this.tris = upload(data.tris);
    this.edges = upload(data.edges);

    const invCell = 1 / data.cell;
    this.triHash = new GpuBoxHash(device, { pos0: this.pos0, pos1: pos, prims: this.tris, count: data.nt, vertsPer: 3, margin: CCD_ETA, invCell });
    this.edgeHash = new GpuBoxHash(device, { pos0: this.pos0, pos1: pos, prims: this.edges, count: data.ne, vertsPer: 2, margin: CCD_ETA, invCell });

    const mkParam = (count: number, hash: GpuBoxHash) => {
      const ab = new ArrayBuffer(32), u = new Uint32Array(ab), f = new Float32Array(ab);
      u.set([count, hash.mask, hash.maxEntries, 0]);
      f[4] = invCell; f[5] = CCD_ETA;
      const b = buf(32, USAGE.UNIFORM | USAGE.COPY_DST);
      device.queue.writeBuffer(b, 0, ab);
      return b;
    };
    this.ptParams = mkParam(data.n, this.triHash);
    this.eeParams = mkParam(data.ne, this.edgeHash);

    const pipes = getCcdPipelines(device);
    this.ptPipe = pipes.ptPipe;
    this.eePipe = pipes.eePipe;

    const bg = (layout: GPUBindGroupLayout, bufs: GPUBuffer[]) =>
      device.createBindGroup({ layout, entries: bufs.map((buffer, binding) => ({ binding, resource: { buffer } })) });
    this.gPt = bg(pipes.l0, [this.pos0, pos, this.pInfo, this.tris, this.triHash.boxes, this.triHash.start, this.triHash.entries, this.hitCount]);
    this.gEe = bg(pipes.l0, [this.pos0, pos, this.pInfo, this.edges, this.edgeHash.boxes, this.edgeHash.start, this.edgeHash.entries, this.hitCount]);
    this.gPtParam = bg(pipes.lParam, [this.ptParams]);
    this.gEeParam = bg(pipes.lParam, [this.eeParams]);
  }

  /** Updates per-particle tangled exemption flags (bit 30 of `pInfo`). */
  setTangled(tangled: ArrayLike<number>) {
    const P = this.data.pInfo, n = Math.min(this.data.n, tangled.length);
    let changed = false;
    for (let i = 0; i < n; i++) {
      const next = ((P[i] & ~0x40000000) | (tangled[i] ? 0x40000000 : 0)) >>> 0;
      if (next !== P[i]) { P[i] = next; changed = true; }
    }
    if (changed) this.device.queue.writeBuffer(this.pInfo, 0, P.buffer, P.byteOffset, P.byteLength);
  }

  /** Snapshots current `pos` into `pos0` as the start of a CCD window. */
  encodeSnapshot(enc: GPUCommandEncoder) {
    enc.copyBufferToBuffer(this.pos, 0, this.pos0, 0, 16 * this.data.n);
  }

  /** Runs swept PT + EE detection between `pos0` and `pos`, writing total hits to `hitCount[0]`. */
  encodeDetect(enc: GPUCommandEncoder) {
    if (!this.data.nt || !this.data.ne) return;
    enc.clearBuffer(this.hitCount, 0, 16);
    const cp = enc.beginComputePass();
    this.triHash.encodeBuild(cp);
    cp.setPipeline(this.ptPipe);
    cp.setBindGroup(0, this.gPt);
    cp.setBindGroup(1, this.gPtParam);
    cp.dispatchWorkgroups(Math.ceil(this.data.n / CCD_WORKGROUP));

    this.edgeHash.encodeBuild(cp);
    cp.setPipeline(this.eePipe);
    cp.setBindGroup(0, this.gEe);
    cp.setBindGroup(1, this.gEeParam);
    cp.dispatchWorkgroups(Math.ceil(this.data.ne / CCD_WORKGROUP));
    cp.end();
  }

  /** Reads back the 4-byte hit counter after `encodeDetect` has been submitted. */
  async readHitCount(): Promise<number> {
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(this.hitCount, 0, this.hitReadback, 0, 16);
    this.device.queue.submit([enc.finish()]);
    await this.hitReadback.mapAsync(MAP_READ);
    const hits = new Uint32Array(this.hitReadback.getMappedRange())[0];
    this.hitReadback.unmap();
    return hits;
  }

  destroy() {
    this.triHash.destroy();
    this.edgeHash.destroy();
    for (const b of [this.pos0, this.hitCount, this.hitReadback, this.pInfo, this.tris, this.edges, this.ptParams, this.eeParams]) b.destroy();
  }
}
