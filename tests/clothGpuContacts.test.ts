import { describe, expect, it } from 'vitest';
import { nextHashBuckets } from '../src/utils/cloth/gpu/clothGpuHash';
import { hashBuildWgsl, hashScanWgsl } from '../src/utils/cloth/gpu/clothHashWgsl';
import { packSelfData } from '../src/utils/cloth/gpu/clothGpuSelf';
import { sagittaWgsl, selfApplyWgsl, selfPushWgsl, selfSearchWgsl } from '../src/utils/cloth/gpu/clothSelfWgsl';
import { packLayerGroups } from '../src/utils/cloth/gpu/clothGpuLayers';
import { layerForwardWgsl, layerRecipApplyWgsl, layerRecipWgsl, layerSearchWgsl } from '../src/utils/cloth/gpu/clothLayerWgsl';
import { packCcdData } from '../src/utils/cloth/gpu/clothGpuCcd';
import { ccdEdgeEdgeWgsl, ccdPointTriWgsl } from '../src/utils/cloth/gpu/clothCcdWgsl';
import { packAirData } from '../src/utils/cloth/gpu/clothGpuAir';
import { airApplyWgsl, airComputeWgsl } from '../src/utils/cloth/gpu/clothAirWgsl';
import { substepWgsl } from '../src/utils/cloth/gpu/clothSubstepWgsl';

describe('GPU cloth contact packing & shaders', () => {
  it('nextHashBuckets returns power of two in [1024, 262144]', () => {
    expect(nextHashBuckets(0)).toBe(1024);
    expect(nextHashBuckets(500)).toBe(1024);
    expect(nextHashBuckets(600)).toBe(2048);
    expect(nextHashBuckets(20000)).toBe(65536);
    expect(nextHashBuckets(200000)).toBe(262144);
  });

  it('packSelfData builds metadata, topology offsets, and sagitta CSR adjacency', () => {
    // 2 triangles sharing edge (1, 2): (0,1,2) and (1,3,2)
    const d = packSelfData({
      tris: [0, 1, 2, 1, 3, 2],
      particles: [0, 1, 2, 3],
      half: [0.0005, 0.0005, 0.0005, 0.0005],
      mu: [0.3, 0.3, 0.3, 0.3],
      triHalf: [0.0005, 0.0005],
      triMu: [0.3, 0.3],
      pPiece: [0, 0, 0, 0],
      tPiece: [0, 0],
      nPieces: 1,
      layered: [0],
      all: [0, 1, 2, 3],
      allHalf: [0.0005, 0.0005, 0.0005, 0.0005],
      nearStart: [0, 1, 2, 3, 4],
      near: [0, 1, 2, 3],
      sagittaEdges: [0, 1, 1, 2, 2, 0, 1, 3, 3, 2],
      reach: 0.004,
    }, 4);
    expect(d.np).toBe(4);
    expect(d.nt).toBe(2);
    expect(d.nAll).toBe(4);
    expect(d.nearStartOff).toBe(6);
    expect(Array.from(d.topo.slice(0, 6))).toEqual([0, 1, 2, 1, 3, 2]);
    // Vertex 1 is in both triangles (count 2) and has 3 sagitta edge neighbours (0, 2, 3).
    const vt0 = d.sagTopo[d.vtStartOff + 1], vt1 = d.sagTopo[d.vtStartOff + 2];
    expect(vt1 - vt0).toBe(2);
    const ve0 = d.sagTopo[d.veStartOff + 1], ve1 = d.sagTopo[d.veStartOff + 2];
    expect(Array.from(d.sagTopo.slice(d.veOff + ve0, d.veOff + ve1)).sort()).toEqual([0, 2, 3]);
  });

  it('packLayerGroups packs forward and reciprocal groups', () => {
    const groups = packLayerGroups([
      { tris: [0, 1, 2], outward: [1], particles: [3, 4], mu: [0.25, 0.25] },
      { tris: [3, 4, 5], outward: [1], particles: [0, 1, 2], mu: [0.4, 0.4, 0.4], pushTris: true },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0].outward).toBe(true);
    expect(groups[0].pushTris).toBe(false);
    expect(groups[0].np).toBe(2);
    expect(groups[1].pushTris).toBe(true);
    expect(groups[1].np).toBe(3);
    const u = new Uint32Array(groups[0].pMeta.buffer);
    expect(u[0]).toBe(3);
    expect(u[2]).toBe(4);
    expect(groups[0].pMeta[1]).toBeCloseTo(0.25);
  });

  it('packCcdData packs onCloth flag, root, and deduplicates edges', () => {
    // 2 triangles sharing edge (1, 2) -> 5 unique edges; particle 4 is not on any triangle.
    const d = packCcdData(5, [0, 1, 2, 1, 3, 2], [0, 1, 2, 3, 4]);
    expect(d.nt).toBe(2);
    expect(d.ne).toBe(5);
    expect((d.pInfo[0] & 0x80000000) !== 0).toBe(true);
    expect((d.pInfo[4] & 0x80000000) !== 0).toBe(false);
    expect(d.pInfo[3] & 0x7fffffff).toBe(3);
  });

  it('packAirData packs triangle indices, drag coefficients, and piece chords', () => {
    const d = packAirData([0, 1, 2, 1, 3, 2], [1.2, 0.8], [0, 1], [0.6, 0]);
    expect(d.nt).toBe(2);
    expect(Array.from(d.tris)).toEqual([0, 1, 2, 1, 3, 2]);
    expect(d.triAir[0]).toBeCloseTo(1.2);
    expect(d.triAir[1]).toBeCloseTo(0.6);
    expect(d.triAir[2]).toBeCloseTo(0.8);
    expect(d.triAir[3]).toBeCloseTo(0.5);
  });

  it('generates WGSL shaders with expected entry points and no undefined interpolations', () => {
    const shaders: [string, string[]][] = [
      [hashBuildWgsl(), ['fn zeroCounts', 'fn boxAndCount', 'fn fill']],
      [hashScanWgsl(), ['fn scanBlocks', 'fn scanBlockSums', 'fn addBlockOffsets']],
      [selfSearchWgsl(), ['fn selfSearch']],
      [selfPushWgsl(), ['fn selfPush']],
      [selfApplyWgsl(), ['fn selfApply']],
      [sagittaWgsl(), ['fn sagittaNormals', 'fn sagittaExtra']],
      [layerSearchWgsl(), ['fn layerSearch']],
      [layerForwardWgsl(), ['fn layerForwardPush']],
      [layerRecipWgsl(), ['fn layerRecipPush']],
      [layerRecipApplyWgsl(), ['fn layerRecipApply']],
      [ccdPointTriWgsl(), ['fn ccdPointTri']],
      [ccdEdgeEdgeWgsl(), ['fn ccdEdgeEdge']],
      [airComputeWgsl(), ['fn airCompute']],
      [airApplyWgsl(), ['fn airApply']],
      [substepWgsl(), ['fn tick', 'fn predict', 'fn tiesIn', 'fn velocity', 'fn holdMirrored']],
    ];
    for (const [code, entries] of shaders) {
      expect(code).not.toContain('undefined');
      for (const e of entries) expect(code).toContain(e);
    }
  });
});
