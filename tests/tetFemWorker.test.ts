import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SceneNode } from '../src/types/scene';
import {
  clearTetFemModalCache,
  evaluate3DTetModeParticipation,
  evaluateTetFemEligibility,
  getTetFemCacheVersion,
  solve3DTetFemModes,
  type TetFemMaterialSpec,
} from '../src/utils/acoustics/tetFemModal';
import { estimateBodyModes, resolveTwoBodyImpact } from '../src/utils/modalAudio';
import { analyze3DSolidCrossSections } from '../src/utils/solidAcoustics3D';
import {
  cancelTetFemRequest,
  onTetFemCacheUpgrade,
  requestTetFemModesOffThread,
  setTetFemWorkerFactory,
  tetFemJobsPending,
  type TetFemWorkerLike,
} from '../src/utils/tetFemWorkerClient';
import type { TetFemRequest, TetFemResponse } from '../src/workers/tetFemProtocol';

// ---------------------------------------------------------------------------
// Test Geometry Builders
// ---------------------------------------------------------------------------

/** Multi-geom steel tuning fork: stem + U-yoke + two parallel tines along X. */
function makeTuningForkNode(id = 'steel_tuning_fork'): SceneNode {
  return {
    id,
    name: id,
    pos: [0, 0, 0],
    deformMaterial: 'steel',
    geoms: [
      // Handle / stem: x in [-0.045, -0.010]
      { name: 'fork_stem', type: 'box', size: [0.0175, 0.0035, 0.003], pos: [-0.0275, 0, 0] },
      // U-yoke bridge: x in [-0.012, 0.000], y in [-0.013, 0.013]
      { name: 'fork_yoke', type: 'box', size: [0.006, 0.013, 0.003], pos: [-0.006, 0, 0] },
      // Upper tine: x in [0.000, 0.080], y in [0.007, 0.013]
      { name: 'fork_tine_pos', type: 'box', size: [0.040, 0.003, 0.003], pos: [0.040, 0.010, 0] },
      // Lower tine: x in [0.000, 0.080], y in [-0.013, -0.007]
      { name: 'fork_tine_neg', type: 'box', size: [0.040, 0.003, 0.003], pos: [0.040, -0.010, 0] },
    ],
    children: [],
  };
}

/** Asymmetric CSG-notched bronze plate (180 mm x 130 mm x 6 mm with off-center cutout). */
function makeAsymmetricPlateNode(id = 'asymmetric_bronze_plate'): SceneNode {
  return {
    id,
    name: id,
    pos: [0, 0, 0],
    deformMaterial: 'bronze',
    csgEnabled: true,
    geoms: [
      { name: 'plate_body', type: 'box', size: [0.09, 0.065, 0.003], pos: [0, 0, 0] },
      {
        name: 'corner_notch',
        type: 'box',
        csg: 'difference',
        size: [0.032, 0.025, 0.010],
        pos: [0.060, 0.042, 0],
      },
      {
        name: 'offcenter_slot',
        type: 'cylinder',
        csg: 'difference',
        size: [0.016, 0.010],
        pos: [-0.035, -0.018, 0],
      },
    ],
    children: [],
  };
}

/** Watertight asymmetric sculpted triangle mesh (deformed box with organic ridge/taper). */
function makeSculptedMeshNode(id = 'sculpted_bronze_solid', sculptVersion = 1): SceneNode {
  // Build a watertight triangulated 3x3x3 subdivided box with asymmetric sculpted bulge/taper
  const nx = 4, ny = 3, nz = 2;
  const lx = 0.14, ly = 0.05, lz = 0.024;
  const verts: number[] = [];
  const faces: number[] = [];

  const gridIdx = new Map<string, number>();
  const addVert = (ix: number, iy: number, iz: number): number => {
    const key = `${ix},${iy},${iz}`;
    const existing = gridIdx.get(key);
    if (existing !== undefined) return existing;
    const u = ix / nx - 0.5; // [-0.5, 0.5]
    const v = iy / ny - 0.5;
    const w = iz / nz - 0.5;
    // Asymmetric sculpted taper + organic ridge on +X/+Y side
    const taper = 1 - 0.35 * (u + 0.5);
    const bulge = 1 + 0.28 * Math.exp(-((u - 0.2) * (u - 0.2) + (v - 0.15) * (v - 0.15)) * 12);
    const x = u * lx;
    const y = v * ly * taper;
    const z = w * lz * bulge + 0.004 * Math.sin(u * Math.PI * 2) * (v + 0.5);
    const idx = verts.length / 3;
    verts.push(x, y, z);
    gridIdx.set(key, idx);
    return idx;
  };

  const pushQuad = (a: number, b: number, c: number, d: number) => {
    faces.push(a, b, c, a, c, d);
  };

  // -Z and +Z faces
  for (let iy = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++) {
      pushQuad(addVert(ix, iy, 0), addVert(ix, iy + 1, 0), addVert(ix + 1, iy + 1, 0), addVert(ix + 1, iy, 0));
      pushQuad(addVert(ix, iy, nz), addVert(ix + 1, iy, nz), addVert(ix + 1, iy + 1, nz), addVert(ix, iy + 1, nz));
    }
  }
  // -Y and +Y faces
  for (let iz = 0; iz < nz; iz++) {
    for (let ix = 0; ix < nx; ix++) {
      pushQuad(addVert(ix, 0, iz), addVert(ix + 1, 0, iz), addVert(ix + 1, 0, iz + 1), addVert(ix, 0, iz + 1));
      pushQuad(addVert(ix, ny, iz), addVert(ix, ny, iz + 1), addVert(ix + 1, ny, iz + 1), addVert(ix + 1, ny, iz));
    }
  }
  // -X and +X faces
  for (let iz = 0; iz < nz; iz++) {
    for (let iy = 0; iy < ny; iy++) {
      pushQuad(addVert(0, iy, iz), addVert(0, iy, iz + 1), addVert(0, iy + 1, iz + 1), addVert(0, iy + 1, iz));
      pushQuad(addVert(nx, iy, iz), addVert(nx, iy + 1, iz), addVert(nx, iy + 1, iz + 1), addVert(nx, iy, iz + 1));
    }
  }

  return {
    id,
    name: id,
    pos: [0, 0, 0],
    deformMaterial: 'bronze',
    sculptEdited: true,
    sculptVersion,
    geoms: [
      {
        name: 'sculpt_body',
        type: 'mesh',
        size: [1, 1, 1],
        renderVertices: Float32Array.from(verts),
        faces: Uint32Array.from(faces),
      },
    ],
    children: [],
  };
}

/** Controllable fake Worker for deterministic async lifecycle & cancellation tests. */
class FakeTetFemWorker implements TetFemWorkerLike {
  onmessage: ((evt: MessageEvent<TetFemResponse>) => void) | null = null;
  onerror: ((evt: unknown) => void) | null = null;
  posted: TetFemRequest[] = [];
  terminated = false;

  postMessage(msg: TetFemRequest): void {
    this.posted.push(msg);
  }

  terminate(): void {
    this.terminated = true;
  }

  /** Executes the oldest posted request synchronously and emits SOLVED. */
  flushNext(): TetFemRequest | null {
    const req = this.posted.shift();
    if (!req) return null;
    const result = solve3DTetFemModes(req.node, req.material, {
      ...req.options,
      noCache: true,
    });
    this.onmessage?.({
      data: { type: 'SOLVED', id: req.id, cacheKey: req.cacheKey, result },
    } as MessageEvent<TetFemResponse>);
    return req;
  }

  /** Simulates a worker crash on the currently active job. */
  crash(): void {
    this.onerror?.(new Error('Simulated worker crash'));
  }
}

const STEEL: TetFemMaterialSpec = {
  modulusGPa: 200,
  density: 7850,
  poissonRatio: 0.30,
  qualityQ: 950,
};

const BRONZE: TetFemMaterialSpec = {
  modulusGPa: 110,
  density: 8800,
  poissonRatio: 0.34,
  qualityQ: 1100,
};

describe('3D Tet-FEM Expansion: Eligibility, Tuning Forks, Asymmetric Plates, Sculpted Solids & Worker', () => {
  beforeEach(() => {
    clearTetFemModalCache();
    setTetFemWorkerFactory(null);
  });

  afterEach(() => {
    setTetFemWorkerFactory(null);
    clearTetFemModalCache();
  });

  it('skips trivial single primitives while enabling 3D Tet-FEM for tuning forks, asymmetric plates, CSG castings, and sculpted meshes', () => {
    const primitives: SceneNode[] = [
      { id: 'box1', name: 'box1', pos: [0, 0, 0], geoms: [{ name: 'b', type: 'box', size: [0.1, 0.02, 0.01] }], children: [] },
      { id: 'sph1', name: 'sph1', pos: [0, 0, 0], geoms: [{ name: 's', type: 'sphere', size: [0.03] }], children: [] },
      { id: 'cyl1', name: 'cyl1', pos: [0, 0, 0], geoms: [{ name: 'c', type: 'cylinder', size: [0.015, 0.08] }], children: [] },
      { id: 'cap1', name: 'cap1', pos: [0, 0, 0], geoms: [{ name: 'p', type: 'capsule', size: [0.015, 0.06] }], children: [] },
      { id: 'ell1', name: 'ell1', pos: [0, 0, 0], geoms: [{ name: 'e', type: 'ellipsoid', size: [0.05, 0.03, 0.02] }], children: [] },
    ];
    for (const prim of primitives) {
      const elig = evaluateTetFemEligibility(prim, analyze3DSolidCrossSections(prim));
      expect(elig.eligible).toBe(false);
      expect(elig.reason).toBe('ineligible');
    }

    // Simple marimba bar with only luthier_arch cut stays on 1D variable-section Timoshenko solver
    const marimbaBar: SceneNode = {
      id: 'marimba_bar',
      name: 'marimba_bar',
      pos: [0, 0, 0],
      csgEnabled: true,
      geoms: [
        { name: 'bar', type: 'box', size: [0.14, 0.025, 0.01] },
        { name: 'luthier_arch', type: 'cylinder', csg: 'difference', size: [0.04, 0.04], pos: [0, 0, -0.042] },
      ],
      children: [],
    };
    expect(evaluateTetFemEligibility(marimbaBar, analyze3DSolidCrossSections(marimbaBar)).eligible).toBe(false);

    // Tuning fork -> eligible (multi_geom_solid)
    const fork = makeTuningForkNode();
    const forkElig = evaluateTetFemEligibility(fork, analyze3DSolidCrossSections(fork));
    expect(forkElig.eligible).toBe(true);
    expect(forkElig.reason).toBe('multi_geom_solid');

    // Asymmetric notched plate -> eligible (asymmetric_plate)
    const plate = makeAsymmetricPlateNode();
    const plateElig = evaluateTetFemEligibility(plate, analyze3DSolidCrossSections(plate));
    expect(plateElig.eligible).toBe(true);
    expect(plateElig.reason).toBe('asymmetric_plate');

    // Freehand sculpted mesh -> eligible (sculpt_mesh)
    const sculpt = makeSculptedMeshNode();
    const sculptElig = evaluateTetFemEligibility(sculpt, analyze3DSolidCrossSections(sculpt));
    expect(sculptElig.eligible).toBe(true);
    expect(sculptElig.reason).toBe('sculpt_mesh');

    // Asymmetric CSG casting (non-plate compact block with cutout) -> eligible (csg_casting)
    const casting: SceneNode = {
      id: 'csg_block',
      name: 'csg_block',
      pos: [0, 0, 0],
      csgEnabled: true,
      geoms: [
        { name: 'base', type: 'box', size: [0.05, 0.04, 0.03] },
        { name: 'step_cut', type: 'box', csg: 'difference', size: [0.025, 0.02, 0.02], pos: [0.03, 0.02, 0.015] },
      ],
      children: [],
    };
    const castElig = evaluateTetFemEligibility(casting, analyze3DSolidCrossSections(casting));
    expect(castElig.eligible).toBe(true);
    expect(castElig.reason).toBe('csg_casting');
  });

  it('solves real 3D flexural/torsional modes, radiation weighting, frequency-dependent Q, and spatial strike response on a steel tuning fork', () => {
    const fork = makeTuningForkNode();
    const res = solve3DTetFemModes(fork, STEEL, { nModes: 12, targetVoxels: 220, maxVoxels: 300 });
    expect(res).not.toBeNull();
    expect(res!.frequenciesHz.length).toBeGreaterThanOrEqual(8);

    // Physically plausible fundamental frequency for an ~80 mm steel tuning fork tine (few hundred to ~1500 Hz)
    const f0 = res!.frequenciesHz[0];
    expect(f0).toBeGreaterThan(150);
    expect(f0).toBeLessThan(2000);

    // Rayleigh radiation efficiency and frequency-dependent Q_k(omega_k)
    expect(res!.radiationEfficiency.some((s) => s > 0)).toBe(true);
    for (let k = 0; k < res!.qualityFactors.length; k++) {
      expect(res!.qualityFactors[k]).toBeGreaterThan(2);
      expect(res!.qualityFactors[k]).toBeLessThanOrEqual(STEEL.qualityQ!);
      expect(res!.decayTimesS[k]).toBeGreaterThan(0);
    }
    // Higher modes should show thermoelastic/radiation Q rolloff compared to Q_0
    expect(res!.qualityFactors[res!.qualityFactors.length - 1]).toBeLessThan(STEEL.qualityQ! * 0.95);

    // 3D barycentric strike-position variation: striking the tine tip excites the lowest tine mode
    // significantly more strongly than striking the stem/handle base
    const tipStrike = evaluate3DTetModeParticipation(res!, [0.078, 0.010, 0]);
    const stemStrike = evaluate3DTetModeParticipation(res!, [-0.040, 0, 0]);
    expect(tipStrike.weights[0]).toBeGreaterThan(stemStrike.weights[0] * 2.0);
  });

  it('solves 3D modes with spatial strike variation on an asymmetric CSG-notched bronze plate and a sculpted triangle mesh', () => {
    const plate = makeAsymmetricPlateNode();
    const plateRes = solve3DTetFemModes(plate, BRONZE, { nModes: 12, targetVoxels: 200, maxVoxels: 280 });
    expect(plateRes).not.toBeNull();
    expect(plateRes!.frequenciesHz.length).toBeGreaterThanOrEqual(8);
    expect(plateRes!.frequenciesHz[0]).toBeGreaterThan(100);
    expect(plateRes!.frequenciesHz[0]).toBeLessThan(3500);
    expect(plateRes!.radiationEfficiency.some((s) => s > 0)).toBe(true);

    const cornerPart = evaluate3DTetModeParticipation(plateRes!, [-0.085, 0.060, 0.003], [0, 0, 1]);
    const centerPart = evaluate3DTetModeParticipation(plateRes!, [0, 0, 0.003], [0, 0, 1]);
    let maxDiff = 0;
    for (let k = 0; k < 6; k++) {
      maxDiff = Math.max(maxDiff, Math.abs(cornerPart.weights[k] - centerPart.weights[k]));
    }
    expect(maxDiff).toBeGreaterThan(0.25);

    const sculpt = makeSculptedMeshNode();
    const sculptRes = solve3DTetFemModes(sculpt, BRONZE, { nModes: 10, targetVoxels: 180, maxVoxels: 260 });
    expect(sculptRes).not.toBeNull();
    expect(sculptRes!.frequenciesHz.length).toBeGreaterThanOrEqual(8);
    expect(sculptRes!.frequenciesHz[0]).toBeGreaterThan(200);
    expect(sculptRes!.frequenciesHz[0]).toBeLessThan(8000);
    expect(sculptRes!.radiationEfficiency.some((s) => s > 0)).toBe(true);

    const endPart = evaluate3DTetModeParticipation(sculptRes!, [0.065, 0, 0]);
    const midPart = evaluate3DTetModeParticipation(sculptRes!, [0, 0, 0]);
    let sculptDiff = 0;
    for (let k = 0; k < 6; k++) {
      sculptDiff = Math.max(sculptDiff, Math.abs(endPart.weights[k] - midPart.weights[k]));
    }
    expect(sculptDiff).toBeGreaterThan(0.2);
  });

  it('returns instant analytical fallback on first call and hot-upgrades via the Tet-FEM worker on subsequent calls', async () => {
    const fakeWorker = new FakeTetFemWorker();
    setTetFemWorkerFactory(() => fakeWorker);

    const upgrades: string[] = [];
    const unsubscribe = onTetFemCacheUpgrade((key) => upgrades.push(key));

    const fork = makeTuningForkNode('upgrade_fork');
    const verBefore = getTetFemCacheVersion();

    // 1. First call returns fast analytical fallback immediately and schedules off-thread worker solve
    const first = estimateBodyModes(fork);
    expect(first.tetFemPending).toBe(true);
    expect(first.tetFemResult).toBeUndefined();
    expect(first.tetFemEligibility).toBe('multi_geom_solid');
    expect(first.modes.length).toBeGreaterThan(0);
    expect(fakeWorker.posted.length).toBe(1);
    expect(tetFemJobsPending()).toBe(1);

    // 2. Second call while worker is still running deduplicates (does not post a duplicate job)
    const second = estimateBodyModes(fork);
    expect(second.tetFemPending).toBe(true);
    expect(fakeWorker.posted.length).toBe(1);

    // 3. Worker finishes -> cache updates, version bumps, upgrade listener fires
    fakeWorker.flushNext();
    expect(getTetFemCacheVersion()).toBe(verBefore + 1);
    expect(upgrades.length).toBe(1);
    expect(tetFemJobsPending()).toBe(0);

    // 4. Subsequent call immediately uses cached 3D Tet-FEM modes + 3D barycentric strike response
    const upgraded = estimateBodyModes(fork);
    expect(upgraded.tetFemPending).toBeUndefined();
    expect(upgraded.tetFemResult).toBeDefined();
    expect(upgraded.tetFemModeIndices?.length).toBe(upgraded.rawFreqsHz?.length);

    const tipImpact = resolveTwoBodyImpact(upgraded, fork, {
      impulseNs: 0.15,
      localPoint: [0.078, 0.010, 0],
    });
    const stemImpact = resolveTwoBodyImpact(upgraded, fork, {
      impulseNs: 0.15,
      localPoint: [-0.040, 0, 0],
    });
    expect(tipImpact.voices.length).toBeGreaterThan(0);
    expect(tipImpact.voices[0].gain).toBeGreaterThan(stemImpact.voices[0].gain * 1.5);

    unsubscribe();
  });

  it('deduplicates identical concurrent requests and cancels stale requests when geometry changes', async () => {
    const fakeWorker = new FakeTetFemWorker();
    setTetFemWorkerFactory(() => fakeWorker);

    const sculptV1 = makeSculptedMeshNode('live_sculpt', 1);
    const sculptV2 = makeSculptedMeshNode('live_sculpt', 2);
    const sculptV3 = makeSculptedMeshNode('live_sculpt', 3);

    // Identical concurrent calls share the exact same Promise and post once
    const p1a = requestTetFemModesOffThread(sculptV1, BRONZE, { nModes: 8, targetVoxels: 120, maxVoxels: 180 });
    const p1b = requestTetFemModesOffThread(sculptV1, BRONZE, { nModes: 8, targetVoxels: 120, maxVoxels: 180 });
    expect(p1a).toBe(p1b);
    expect(fakeWorker.posted.length).toBe(1);

    // Enqueue v2 (queues behind running v1; cancels v1), then v3 (cancels queued v2 before it ever runs!)
    const p2 = requestTetFemModesOffThread(sculptV2, BRONZE, { nModes: 8, targetVoxels: 120, maxVoxels: 180 });
    const p3 = requestTetFemModesOffThread(sculptV3, BRONZE, { nModes: 8, targetVoxels: 120, maxVoxels: 180 });

    // v1 and v2 resolve immediately to null because they were superseded
    expect(await p1a).toBeNull();
    expect(await p2).toBeNull();

    const verBeforeStaleFinish = getTetFemCacheVersion();
    // Flush the stale v1 job that was already inside the worker: must be ignored (no cache bump!)
    fakeWorker.flushNext();
    expect(getTetFemCacheVersion()).toBe(verBeforeStaleFinish);

    // Next posted job must be v3 directly (v2 was dropped from the queue!)
    expect(fakeWorker.posted.length).toBe(1);
    expect(fakeWorker.posted[0].node.sculptVersion).toBe(3);

    fakeWorker.flushNext();
    const res3 = await p3;
    expect(res3).not.toBeNull();
    expect(getTetFemCacheVersion()).toBe(verBeforeStaleFinish + 1);
    expect(tetFemJobsPending()).toBe(0);
  });

  it('supports explicit cancellation, worker crash recovery, and graceful non-Worker Node fallback', async () => {
    // 1. Explicit cancellation + worker crash recovery
    const spawned: FakeTetFemWorker[] = [];
    setTetFemWorkerFactory(() => {
      const w = new FakeTetFemWorker();
      spawned.push(w);
      return w;
    });

    const forkA = makeTuningForkNode('fork_a');
    const forkB = makeTuningForkNode('fork_b');

    const pA = requestTetFemModesOffThread(forkA, STEEL, { nModes: 8, targetVoxels: 120, maxVoxels: 180 });
    const pB = requestTetFemModesOffThread(forkB, STEEL, { nModes: 8, targetVoxels: 120, maxVoxels: 180 });

    // Crash the worker while forkA is running -> pA resolves to null, worker is terminated, forkB spawns a fresh worker
    expect(spawned.length).toBe(1);
    spawned[0].crash();
    expect(await pA).toBeNull();
    expect(spawned[0].terminated).toBe(true);
    expect(spawned.length).toBe(2);

    // Explicitly cancel forkB before flushing
    const cacheKeyB = spawned[1].posted[0].cacheKey;
    expect(cancelTetFemRequest(cacheKeyB)).toBe(true);
    expect(await pB).toBeNull();
    spawned[1].flushNext();
    expect(tetFemJobsPending()).toBe(0);

    // 2. Graceful non-Worker / Node fallback (default factory when Worker is undefined)
    setTetFemWorkerFactory(null);
    clearTetFemModalCache();
    const plate = makeAsymmetricPlateNode('node_fallback_plate');
    const verBefore = getTetFemCacheVersion();
    const fallbackRes = await requestTetFemModesOffThread(plate, BRONZE, {
      nModes: 10,
      targetVoxels: 160,
      maxVoxels: 220,
    });
    expect(fallbackRes).not.toBeNull();
    expect(fallbackRes!.frequenciesHz.length).toBeGreaterThanOrEqual(8);
    expect(getTetFemCacheVersion()).toBe(verBefore + 1);
  });
});
