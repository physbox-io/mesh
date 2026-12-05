/**
 * Packing and WebGPU runner for cloth self-contact and sagitta (clothSelf.ts).
 * Topology and static metadata are packed once (`packSelfData`); the spatial
 * hash and sagitta rebuild every REBUILD = 4 substeps on the GPU.
 */

import { GPU_COMPUTE, GPU_USAGE } from './clothGpuConstants';
import { GpuBoxHash } from './clothGpuHash';
import { SELF_WORKGROUP, sagittaWgsl, selfApplyWgsl, selfPushWgsl, selfSearchWgsl } from './clothSelfWgsl';

const USAGE = GPU_USAGE;
const COMPUTE = GPU_COMPUTE;

interface SelfPipelines {
  lParam: GPUBindGroupLayout;
  lSearch: GPUBindGroupLayout;
  lPush: GPUBindGroupLayout;
  lApply: GPUBindGroupLayout;
  lSag: GPUBindGroupLayout;
  searchPipe: GPUComputePipeline;
  pushPipe: GPUComputePipeline;
  applyPipe: GPUComputePipeline;
  sagNormPipe: GPUComputePipeline;
  sagExtraPipe: GPUComputePipeline;
}

const SELF_PIPE_CACHE = new WeakMap<GPUDevice, SelfPipelines>();

function getSelfPipelines(device: GPUDevice): SelfPipelines {
  const cached = SELF_PIPE_CACHE.get(device);
  if (cached) return cached;
  const lParam = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: COMPUTE, buffer: { type: 'uniform' } }] });
  const mkLayout = (types: GPUBufferBindingType[]) =>
    device.createBindGroupLayout({ entries: types.map((type, binding) => ({ binding, visibility: COMPUTE, buffer: { type } })) });
  const lSearch = mkLayout(['read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'storage']);
  const lPush = mkLayout(['read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'storage']);
  const lApply = mkLayout(['storage', 'storage']);
  const lSag = mkLayout(['read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'storage', 'storage']);
  const searchMod = device.createShaderModule({ code: selfSearchWgsl() });
  const pushMod = device.createShaderModule({ code: selfPushWgsl() });
  const applyMod = device.createShaderModule({ code: selfApplyWgsl() });
  const sagMod = device.createShaderModule({ code: sagittaWgsl() });
  const sagPL = device.createPipelineLayout({ bindGroupLayouts: [lSag, lParam] });
  const p: SelfPipelines = {
    lParam, lSearch, lPush, lApply, lSag,
    searchPipe: device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [lSearch, lParam] }), compute: { module: searchMod, entryPoint: 'selfSearch' } }),
    pushPipe: device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [lPush, lParam] }), compute: { module: pushMod, entryPoint: 'selfPush' } }),
    applyPipe: device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [lApply, lParam] }), compute: { module: applyMod, entryPoint: 'selfApply' } }),
    sagNormPipe: device.createComputePipeline({ layout: sagPL, compute: { module: sagMod, entryPoint: 'sagittaNormals' } }),
    sagExtraPipe: device.createComputePipeline({ layout: sagPL, compute: { module: sagMod, entryPoint: 'sagittaExtra' } }),
  };
  SELF_PIPE_CACHE.set(device, p);
  return p;
}

export const SELF_CELL = 0.03;
export const SELF_INV_CELL = 1 / SELF_CELL;
export const SELF_REBUILD = 4;
export const SELF_MOVE_MARGIN = 0.007;
export const SELF_MAX_DEPTH = 0.006;
export const SELF_MAX_HALF = 0.002;

/** Packed static self-contact topology and metadata, ready for GPU upload or dump serialization. */
export interface GpuSelfData {
  np: number;
  nt: number;
  nAll: number;
  nPieces: number;
  reach: number;
  nearStartOff: number;
  nearOff: number;
  layeredOff: number;
  vtStartOff: number;
  vtOff: number;
  veStartOff: number;
  veOff: number;
  allOff: number;
  /** vec4f[np + nt]: particle meta followed by triangle meta. */
  meta: Float32Array;
  /** u32: tris[3*nt] | nearStart[np+1] | near | layered[nPieces*nPieces]. */
  topo: Uint32Array;
  /** u32: all[nAll] | vtStart[nAll+1] | vt | veStart[nAll+1] | ve. */
  sagTopo: Uint32Array;
  /** f32[nAll]: each particle's half-thickness. */
  allHalf: Float32Array;
}

/** Input fields read from SelfContacts' Group. */
export interface SelfGroupInput {
  tris: ArrayLike<number>;
  particles: ArrayLike<number>;
  half: ArrayLike<number>;
  mu: ArrayLike<number>;
  triHalf: ArrayLike<number>;
  triMu: ArrayLike<number>;
  pPiece: ArrayLike<number>;
  tPiece: ArrayLike<number>;
  nPieces: number;
  layered: ArrayLike<number>;
  all: ArrayLike<number>;
  allHalf: ArrayLike<number>;
  nearStart: ArrayLike<number>;
  near: ArrayLike<number>;
  sagittaEdges: ArrayLike<number>;
  reach: number;
}

/** Packs a SelfContacts Group into flat GPU-ready arrays (including CSR incident triangles and edges for sagitta). */
export function packSelfData(g: SelfGroupInput, nTotal: number): GpuSelfData {
  const np = g.particles.length;
  const nt = g.tris.length / 3;
  const nAll = g.all.length;
  const nPieces = g.nPieces;

  // Particle + triangle metadata: 4 floats each.
  const metaBuf = new ArrayBuffer(16 * Math.max(1, np + nt));
  const mf = new Float32Array(metaBuf);
  const mu32 = new Uint32Array(metaBuf);
  for (let pi = 0; pi < np; pi++) {
    const o = 4 * pi;
    mu32[o] = g.particles[pi];
    mf[o + 1] = g.half[pi];
    mf[o + 2] = g.mu[pi];
    mu32[o + 3] = g.pPiece[pi];
  }
  for (let t = 0; t < nt; t++) {
    const o = 4 * (np + t);
    mf[o] = g.triHalf[t];
    mf[o + 1] = g.triMu[t];
    mu32[o + 2] = g.tPiece[t];
    mu32[o + 3] = 0;
  }

  // Main topology buffer: tris (at 0 so GpuBoxHash binds it directly) | nearStart | near | layered.
  const nearStartOff = 3 * nt;
  const nearOff = nearStartOff + (np + 1);
  const layeredOff = nearOff + g.near.length;
  const topo = new Uint32Array(Math.max(4, layeredOff + nPieces * nPieces));
  for (let k = 0; k < 3 * nt; k++) topo[k] = g.tris[k];
  for (let k = 0; k <= np; k++) topo[nearStartOff + k] = g.nearStart[k];
  for (let k = 0; k < g.near.length; k++) topo[nearOff + k] = g.near[k];
  for (let k = 0; k < nPieces * nPieces; k++) topo[layeredOff + k] = g.layered[k];

  // Build vertex -> incident triangles and vertex -> incident sagitta-edge neighbours CSR for `all`.
  const qOf = new Int32Array(nTotal).fill(-1);
  for (let q = 0; q < nAll; q++) qOf[g.all[q]] = q;

  const vtCount = new Uint32Array(nAll);
  for (let t = 0; t < nt; t++) {
    for (let k = 0; k < 3; k++) {
      const q = qOf[g.tris[3 * t + k]];
      if (q >= 0) vtCount[q]++;
    }
  }
  const vtStart = new Uint32Array(nAll + 1);
  for (let q = 0; q < nAll; q++) vtStart[q + 1] = vtStart[q] + vtCount[q];
  const vt = new Uint32Array(vtStart[nAll]);
  const vtCur = vtStart.slice(0, nAll);
  for (let t = 0; t < nt; t++) {
    for (let k = 0; k < 3; k++) {
      const q = qOf[g.tris[3 * t + k]];
      if (q >= 0) vt[vtCur[q]++] = t;
    }
  }

  const veCount = new Uint32Array(nAll);
  const SE = g.sagittaEdges;
  for (let e = 0; e < SE.length; e += 2) {
    const qa = qOf[SE[e]], qb = qOf[SE[e + 1]];
    if (qa >= 0) veCount[qa]++;
    if (qb >= 0) veCount[qb]++;
  }
  const veStart = new Uint32Array(nAll + 1);
  for (let q = 0; q < nAll; q++) veStart[q + 1] = veStart[q] + veCount[q];
  const ve = new Uint32Array(veStart[nAll]);
  const veCur = veStart.slice(0, nAll);
  for (let e = 0; e < SE.length; e += 2) {
    const a = SE[e], b = SE[e + 1], qa = qOf[a], qb = qOf[b];
    if (qa >= 0) ve[veCur[qa]++] = b;
    if (qb >= 0) ve[veCur[qb]++] = a;
  }

  const allOff = 0;
  const vtStartOff = nAll;
  const vtOff = vtStartOff + (nAll + 1);
  const veStartOff = vtOff + vt.length;
  const veOff = veStartOff + (nAll + 1);
  const sagTopo = new Uint32Array(Math.max(4, veOff + ve.length));
  for (let q = 0; q < nAll; q++) sagTopo[allOff + q] = g.all[q];
  sagTopo.set(vtStart, vtStartOff);
  sagTopo.set(vt, vtOff);
  sagTopo.set(veStart, veStartOff);
  sagTopo.set(ve, veOff);

  return {
    np, nt, nAll, nPieces, reach: g.reach,
    nearStartOff, nearOff, layeredOff,
    vtStartOff, vtOff, veStartOff, veOff, allOff,
    meta: mf, topo, sagTopo, allHalf: Float32Array.from(g.allHalf),
  };
}

export class GpuSelf {
  readonly data: GpuSelfData;
  readonly hash: GpuBoxHash;
  private nParticles: number;
  private meta: GPUBuffer;
  private topo: GPUBuffer;
  private sagTopo: GPUBuffer;
  private allHalf: GPUBuffer;
  private normals: GPUBuffer;
  private found: GPUBuffer;
  private delta: GPUBuffer;
  private selfParams: GPUBuffer;
  private sagParams: GPUBuffer;
  private searchPipe: GPUComputePipeline;
  private pushPipe: GPUComputePipeline;
  private applyPipe: GPUComputePipeline;
  private sagNormPipe: GPUComputePipeline;
  private sagExtraPipe: GPUComputePipeline;
  private gSearch: GPUBindGroup;
  private gPush: GPUBindGroup;
  private gApply: GPUBindGroup;
  private gSag: GPUBindGroup;
  private gSelfParam: GPUBindGroup;
  private gSagParam: GPUBindGroup;
  private tick = SELF_REBUILD;

  constructor(device: GPUDevice, o: {
    pos: GPUBuffer;
    prev: GPUBuffer;
    extra: GPUBuffer;
    nParticles: number;
    data: GpuSelfData;
  }) {
    this.data = o.data;
    this.nParticles = o.nParticles;
    const d = o.data;
    const S = USAGE.STORAGE | USAGE.COPY_DST | USAGE.COPY_SRC;
    const buf = (size: number, usage = S) => device.createBuffer({ size: Math.max(16, size), usage });
    const upload = (arr: ArrayBufferView) => {
      const b = buf(arr.byteLength);
      device.queue.writeBuffer(b, 0, arr.buffer, arr.byteOffset, arr.byteLength);
      return b;
    };

    this.meta = upload(d.meta);
    this.topo = upload(d.topo);
    this.sagTopo = upload(d.sagTopo);
    this.allHalf = upload(d.allHalf);
    this.normals = buf(16 * Math.max(1, o.nParticles));
    this.found = buf(32 * Math.max(1, d.np));
    this.delta = buf(16 * Math.max(1, o.nParticles));

    this.hash = new GpuBoxHash(device, {
      pos0: o.pos,
      prims: this.topo,
      count: d.nt,
      vertsPer: 3,
      margin: d.reach + SELF_MAX_DEPTH + SELF_MOVE_MARGIN,
      invCell: SELF_INV_CELL,
    });

    const acceptReach = Math.hypot(Math.max(SELF_MAX_DEPTH, d.reach), d.reach);
    const reach2 = acceptReach * acceptReach * (1 + 1e-6);

    const sp = new ArrayBuffer(64), spu = new Uint32Array(sp), spf = new Float32Array(sp);
    spu.set([d.np, d.nt, d.nAll, o.nParticles, d.nPieces, this.hash.mask, this.hash.maxEntries, d.nearStartOff, d.nearOff, d.layeredOff, 0, 0]);
    spf[12] = SELF_INV_CELL; spf[13] = reach2; spf[14] = SELF_MAX_DEPTH; spf[15] = SELF_MAX_HALF;
    this.selfParams = buf(64, USAGE.UNIFORM | USAGE.COPY_DST);
    device.queue.writeBuffer(this.selfParams, 0, sp);

    const gp = new ArrayBuffer(48), gpu = new Uint32Array(gp), gpf = new Float32Array(gp);
    gpu.set([d.nAll, d.vtStartOff, d.vtOff, d.veStartOff, d.veOff, d.allOff, 0, 0]);
    gpf[8] = SELF_MAX_HALF;
    this.sagParams = buf(48, USAGE.UNIFORM | USAGE.COPY_DST);
    device.queue.writeBuffer(this.sagParams, 0, gp);

    const pipes = getSelfPipelines(device);
    this.searchPipe = pipes.searchPipe;
    this.pushPipe = pipes.pushPipe;
    this.applyPipe = pipes.applyPipe;
    this.sagNormPipe = pipes.sagNormPipe;
    this.sagExtraPipe = pipes.sagExtraPipe;

    const bg = (layout: GPUBindGroupLayout, bufs: GPUBuffer[]) =>
      device.createBindGroup({ layout, entries: bufs.map((buffer, binding) => ({ binding, resource: { buffer } })) });
    this.gSearch = bg(pipes.lSearch, [o.pos, this.meta, this.topo, this.hash.boxes, this.hash.start, this.hash.entries, this.found]);
    this.gPush = bg(pipes.lPush, [o.pos, o.prev, o.extra, this.meta, this.topo, this.found, this.delta]);
    this.gApply = bg(pipes.lApply, [o.pos, this.delta]);
    this.gSag = bg(pipes.lSag, [o.pos, this.topo, this.sagTopo, this.allHalf, this.normals, o.extra]);
    this.gSelfParam = bg(pipes.lParam, [this.selfParams]);
    this.gSagParam = bg(pipes.lParam, [this.sagParams]);
  }

  /** Reset rebuild cadence (e.g. after uploading a fresh state). */
  resetCadence() { this.tick = SELF_REBUILD; }

  /** One self-contact pass inside an active compute pass (rebuilds hash + sagitta every SELF_REBUILD substeps). */
  encodeCollide(cp: GPUComputePassEncoder, forceRebuild = false) {
    if (!this.data.np || !this.data.nt) return;
    const rebuild = forceRebuild || ++this.tick >= SELF_REBUILD;
    if (rebuild) {
      this.tick = 0;
      const wgAll = Math.ceil(this.data.nAll / SELF_WORKGROUP);
      cp.setBindGroup(0, this.gSag);
      cp.setBindGroup(1, this.gSagParam);
      cp.setPipeline(this.sagNormPipe);
      cp.dispatchWorkgroups(wgAll);
      cp.setPipeline(this.sagExtraPipe);
      cp.dispatchWorkgroups(wgAll);
      this.hash.encodeBuild(cp);
    }
    const wgP = Math.ceil(this.data.np / SELF_WORKGROUP);
    const wgN = Math.ceil(this.nParticles / SELF_WORKGROUP);
    cp.setBindGroup(1, this.gSelfParam);
    cp.setPipeline(this.searchPipe);
    cp.setBindGroup(0, this.gSearch);
    cp.dispatchWorkgroups(wgP);
    cp.setPipeline(this.pushPipe);
    cp.setBindGroup(0, this.gPush);
    cp.dispatchWorkgroups(wgP);
    cp.setPipeline(this.applyPipe);
    cp.setBindGroup(0, this.gApply);
    cp.dispatchWorkgroups(wgN);
  }

  destroy() {
    this.hash.destroy();
    for (const b of [this.meta, this.topo, this.sagTopo, this.allHalf, this.normals, this.found, this.delta, this.selfParams, this.sagParams]) b.destroy();
  }
}
