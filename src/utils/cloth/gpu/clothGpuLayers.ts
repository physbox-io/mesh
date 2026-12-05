/**
 * Packing and WebGPU runner for layer-to-layer cloth contact (clothLayers.ts).
 * Processes each LayerGroup in order (forward and reciprocal `pushTris` passes),
 * rebuilding each group's spatial hash every LAYER_REBUILD = 4 substeps and
 * writing into GpuContact's contactN / contactDisp buffers for Coulomb friction.
 */

import { GPU_COMPUTE, GPU_USAGE } from './clothGpuConstants';
import { GpuBoxHash } from './clothGpuHash';
import { LAYER_WORKGROUP, layerForwardWgsl, layerRecipApplyWgsl, layerRecipWgsl, layerSearchWgsl } from './clothLayerWgsl';

const USAGE = GPU_USAGE;
const COMPUTE = GPU_COMPUTE;

export const LAYER_CELL = 0.04;
export const LAYER_INV_CELL = 1 / LAYER_CELL;
/** Coarser cell size during deep 80 mm settle so each triangle spans <= 27 cells instead of 125-216 (prevents hash overflow). */
export const LAYER_SETTLE_CELL = 0.12;
export const LAYER_SETTLE_INV_CELL = 1 / LAYER_SETTLE_CELL;
export const LAYER_REBUILD = 4;
export const LAYER_MOVE_MARGIN = 0.008;
export const LAYER_MAX_DEPTH = 0.03;
export const LAYER_SETTLE_DEPTH = 0.08;

interface LayerPipelines {
  lParam: GPUBindGroupLayout;
  lSearch: GPUBindGroupLayout;
  lForward: GPUBindGroupLayout;
  lRecip: GPUBindGroupLayout;
  lApply: GPUBindGroupLayout;
  searchPipe: GPUComputePipeline;
  forwardPipe: GPUComputePipeline;
  recipPipe: GPUComputePipeline;
  recipApplyPipe: GPUComputePipeline;
}

const LAYER_PIPE_CACHE = new WeakMap<GPUDevice, LayerPipelines>();

function getLayerPipelines(device: GPUDevice): LayerPipelines {
  const cached = LAYER_PIPE_CACHE.get(device);
  if (cached) return cached;
  const lParam = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: COMPUTE, buffer: { type: 'uniform' } }] });
  const mkLayout = (types: GPUBufferBindingType[]) =>
    device.createBindGroupLayout({ entries: types.map((type, binding) => ({ binding, visibility: COMPUTE, buffer: { type } })) });
  const lSearch = mkLayout(['read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'storage']);
  const lForward = mkLayout(['storage', 'read-only-storage', 'storage', 'storage', 'read-only-storage', 'read-only-storage', 'read-only-storage']);
  const lRecip = mkLayout(['read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'read-only-storage', 'storage']);
  const lApply = mkLayout(['storage', 'storage', 'storage', 'storage']);
  const p: LayerPipelines = {
    lParam, lSearch, lForward, lRecip, lApply,
    searchPipe: device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [lSearch, lParam] }), compute: { module: device.createShaderModule({ code: layerSearchWgsl() }), entryPoint: 'layerSearch' } }),
    forwardPipe: device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [lForward, lParam] }), compute: { module: device.createShaderModule({ code: layerForwardWgsl() }), entryPoint: 'layerForwardPush' } }),
    recipPipe: device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [lRecip, lParam] }), compute: { module: device.createShaderModule({ code: layerRecipWgsl() }), entryPoint: 'layerRecipPush' } }),
    recipApplyPipe: device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [lApply, lParam] }), compute: { module: device.createShaderModule({ code: layerRecipApplyWgsl() }), entryPoint: 'layerRecipApply' } }),
  };
  LAYER_PIPE_CACHE.set(device, p);
  return p;
}

export interface GpuLayerGroupData {
  np: number;
  nt: number;
  outward: boolean;
  pushTris: boolean;
  /** vec2f[np]: (bitcast(globalIdx), mu). */
  pMeta: Float32Array;
  /** u32[3*nt]: global triangle vertex indices. */
  tris: Uint32Array;
}

export interface LayerGroupInput {
  tris: ArrayLike<number>;
  outward: ArrayLike<number>;
  particles: ArrayLike<number>;
  mu: ArrayLike<number>;
  pushTris?: boolean;
}

export function packLayerGroups(groups: readonly LayerGroupInput[]): GpuLayerGroupData[] {
  return groups.map((g) => {
    const np = g.particles.length;
    const nt = g.tris.length / 3;
    const ab = new ArrayBuffer(8 * Math.max(1, np));
    const u = new Uint32Array(ab), f = new Float32Array(ab);
    for (let pi = 0; pi < np; pi++) {
      u[2 * pi] = g.particles[pi];
      f[2 * pi + 1] = g.mu[pi];
    }
    const tris = new Uint32Array(Math.max(3, 3 * nt));
    for (let k = 0; k < 3 * nt; k++) tris[k] = g.tris[k];
    return {
      np, nt,
      outward: g.outward.length > 0 && g.outward[0] === 1,
      pushTris: !!g.pushTris,
      pMeta: f,
      tris,
    };
  });
}

interface LayerGroupGpu {
  data: GpuLayerGroupData;
  hash: GpuBoxHash;
  pMeta: GPUBuffer;
  tris: GPUBuffer;
  found: GPUBuffer;
  paramsLive: GPUBuffer;
  paramsSettle: GPUBuffer;
  gSearch: GPUBindGroup;
  gForward: GPUBindGroup | null;
  gRecip: GPUBindGroup | null;
  gParamLive: GPUBindGroup;
  gParamSettle: GPUBindGroup;
}

export class GpuLayers {
  readonly groups: LayerGroupGpu[];
  private nParticles: number;
  private thickness: number;
  private delta: GPUBuffer | null;
  private searchPipe: GPUComputePipeline;
  private forwardPipe: GPUComputePipeline;
  private recipPipe: GPUComputePipeline;
  private recipApplyPipe: GPUComputePipeline;
  private gRecipApply: GPUBindGroup | null;
  private tick = LAYER_REBUILD;
  private settling = false;

  constructor(device: GPUDevice, o: {
    pos: GPUBuffer;
    prev: GPUBuffer;
    contactN: GPUBuffer;
    contactDisp: GPUBuffer;
    nParticles: number;
    thickness: number;
    groups: GpuLayerGroupData[];
  }) {
    this.nParticles = o.nParticles;
    this.thickness = o.thickness;
    const S = USAGE.STORAGE | USAGE.COPY_DST | USAGE.COPY_SRC;
    const buf = (size: number, usage = S) => device.createBuffer({ size: Math.max(16, size), usage });
    const upload = (arr: ArrayBufferView) => {
      const b = buf(arr.byteLength);
      device.queue.writeBuffer(b, 0, arr.buffer, arr.byteOffset, arr.byteLength);
      return b;
    };

    const hasRecip = o.groups.some((g) => g.pushTris);
    this.delta = hasRecip ? buf(48 * Math.max(1, o.nParticles)) : null;

    const pipes = getLayerPipelines(device);
    const { lParam, lSearch, lForward, lRecip, lApply } = pipes;
    this.searchPipe = pipes.searchPipe;
    this.forwardPipe = pipes.forwardPipe;
    this.recipPipe = pipes.recipPipe;
    this.recipApplyPipe = pipes.recipApplyPipe;

    const bg = (layout: GPUBindGroupLayout, bufs: GPUBuffer[]) =>
      device.createBindGroup({ layout, entries: bufs.map((buffer, binding) => ({ binding, resource: { buffer } })) });

    this.gRecipApply = this.delta ? bg(lApply, [o.pos, o.contactN, o.contactDisp, this.delta]) : null;

    const makeParamBuf = (g: GpuLayerGroupData, hash: GpuBoxHash, settle: boolean, settled: boolean) => {
      const deep = settle && !g.pushTris && g.outward;
      const reach = deep ? LAYER_SETTLE_DEPTH : (g.pushTris || g.outward) ? o.thickness * 2.5 : o.thickness * 2;
      const maxDepth = deep ? LAYER_SETTLE_DEPTH : LAYER_MAX_DEPTH;
      const invCell = deep ? LAYER_SETTLE_INV_CELL : LAYER_INV_CELL;
      const ab = new ArrayBuffer(64), u = new Uint32Array(ab), f = new Float32Array(ab);
      u.set([g.np, g.nt, o.nParticles, hash.mask, hash.maxEntries, g.outward ? 1 : 0, settled ? 1 : 0, 0]);
      f[8] = invCell; f[9] = reach * reach; f[10] = maxDepth; f[11] = o.thickness; f[12] = o.thickness * 1.2;
      const b = buf(64, USAGE.UNIFORM | USAGE.COPY_DST);
      device.queue.writeBuffer(b, 0, ab);
      return b;
    };

    this.groups = o.groups.map((g) => {
      const pMeta = upload(g.pMeta);
      const tris = upload(g.tris);
      const found = buf(32 * Math.max(1, g.np));
      const liveReach = (g.pushTris || g.outward) ? o.thickness * 2.5 : o.thickness * 2;
      const hash = new GpuBoxHash(device, {
        pos0: o.pos,
        prims: tris,
        count: g.nt,
        vertsPer: 3,
        margin: liveReach + 1.5 * LAYER_MOVE_MARGIN,
        invCell: LAYER_INV_CELL,
        maxEntries: Math.max(8192, 32 * g.nt),
      });
      const paramsLive = makeParamBuf(g, hash, false, true);
      const paramsSettle = makeParamBuf(g, hash, true, false);
      return {
        data: g, hash, pMeta, tris, found, paramsLive, paramsSettle,
        gSearch: bg(lSearch, [o.pos, pMeta, tris, hash.boxes, hash.start, hash.entries, found]),
        gForward: g.pushTris ? null : bg(lForward, [o.pos, o.prev, o.contactN, o.contactDisp, pMeta, tris, found]),
        gRecip: g.pushTris ? bg(lRecip, [o.pos, o.prev, pMeta, tris, found, this.delta!]) : null,
        gParamLive: bg(lParam, [paramsLive]),
        gParamSettle: bg(lParam, [paramsSettle]),
      };
    });
  }

  resetCadence() { this.tick = LAYER_REBUILD; }

  /** Updates hash box margins for settle (`80 mm` deep reach) vs live (`~5 mm` reach) before encoding. */
  setMode(settle: boolean) {
    if (settle === this.settling) return;
    this.settling = settle;
    this.tick = LAYER_REBUILD;
    for (const g of this.groups) {
      const deep = settle && !g.data.pushTris && g.data.outward;
      const reach = deep ? LAYER_SETTLE_DEPTH : (g.data.pushTris || g.data.outward) ? this.thickness * 2.5 : this.thickness * 2;
      g.hash.setParams(reach + 1.5 * LAYER_MOVE_MARGIN, deep ? LAYER_SETTLE_INV_CELL : LAYER_INV_CELL);
    }
  }

  /** Runs all layer groups in order inside an active compute pass. */
  encodeCollide(cp: GPUComputePassEncoder, step = true, settle = false) {
    if (!this.groups.length) return;
    const switched = settle !== this.settling;
    if (switched) this.setMode(settle);
    const rebuild = switched || (step && ++this.tick >= LAYER_REBUILD);
    if (rebuild) this.tick = 0;

    const wgN = Math.ceil(this.nParticles / LAYER_WORKGROUP);
    for (const g of this.groups) {
      if (!g.data.np || !g.data.nt) continue;
      if (rebuild) g.hash.encodeBuild(cp);
      const wgP = Math.ceil(g.data.np / LAYER_WORKGROUP);
      const gParam = settle ? g.gParamSettle : g.gParamLive;
      cp.setBindGroup(1, gParam);
      cp.setPipeline(this.searchPipe);
      cp.setBindGroup(0, g.gSearch);
      cp.dispatchWorkgroups(wgP);
      if (!g.data.pushTris) {
        cp.setPipeline(this.forwardPipe);
        cp.setBindGroup(0, g.gForward!);
        cp.dispatchWorkgroups(wgP);
      } else {
        cp.setPipeline(this.recipPipe);
        cp.setBindGroup(0, g.gRecip!);
        cp.dispatchWorkgroups(wgP);
        cp.setPipeline(this.recipApplyPipe);
        cp.setBindGroup(0, this.gRecipApply!);
        cp.dispatchWorkgroups(wgN);
      }
    }
  }

  destroy() {
    this.delta?.destroy();
    for (const g of this.groups) {
      g.hash.destroy();
      for (const b of [g.pMeta, g.tris, g.found, g.paramsLive, g.paramsSettle]) b.destroy();
    }
  }
}
