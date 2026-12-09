import { beforeEach, describe, expect, it } from 'vitest';
import type { SceneNode } from '../src/types/scene';
import {
  buildVoxelTetMesh,
  clearTetFemModalCache,
  evaluate3DTetModeParticipation,
  solve3DTetFemModes,
  type TetFemMaterialSpec,
} from '../src/utils/acoustics/tetFemModal';

function makeBarNode(id: string, lengthM: number, widthM: number, thicknessM: number): SceneNode {
  return {
    id,
    name: id,
    pos: [0, 0, 0],
    geoms: [
      {
        name: 'bar_geom',
        type: 'box',
        size: [lengthM * 0.5, widthM * 0.5, thicknessM * 0.5],
      },
    ],
    children: [],
  };
}

function makeHollowBowlNode(
  id: string,
  outerRadiusM: number,
  heightM: number,
  wallM: number,
): SceneNode {
  const innerRadius = outerRadiusM - wallM;
  const innerHeight = heightM - wallM;
  return {
    id,
    name: id,
    pos: [0, 0, 0],
    csgEnabled: true,
    geoms: [
      {
        name: 'outer_shell',
        type: 'cylinder',
        size: [outerRadiusM, heightM * 0.5],
        pos: [0, 0, heightM * 0.5],
      },
      {
        name: 'inner_cavity',
        type: 'cylinder',
        csg: 'difference',
        size: [innerRadius, innerHeight * 0.5 + 0.005],
        pos: [0, 0, wallM + innerHeight * 0.5 + 0.005],
      },
    ],
    children: [],
  };
}

const ALUMINUM: TetFemMaterialSpec = {
  modulusGPa: 70,
  density: 2700,
  poissonRatio: 0.33,
  qualityQ: 900,
};

const BRONZE: TetFemMaterialSpec = {
  modulusGPa: 110,
  density: 8800,
  poissonRatio: 0.34,
  qualityQ: 1200,
};

describe('3D Tetrahedral Linear Elasticity FEM Modal Eigensolver', () => {
  beforeEach(() => {
    clearTetFemModalCache();
  });

  it('builds a conforming 5-tet voxel mesh with outward boundary triangles', () => {
    const bar = makeBarNode('mesh_bar', 0.24, 0.03, 0.01);
    const mesh = buildVoxelTetMesh(bar, { targetVoxels: 180 });
    expect(mesh).not.toBeNull();
    expect(mesh!.voxelCount).toBeGreaterThanOrEqual(40);
    expect(mesh!.tetCount).toBe(mesh!.voxelCount * 5);
    expect(mesh!.boundaryTris.length).toBeGreaterThan(0);
    expect(mesh!.volumeM3).toBeCloseTo(0.24 * 0.03 * 0.01, 5);
    expect(mesh!.surfaceAreaM2).toBeCloseTo(2 * (0.24 * 0.03 + 0.24 * 0.01 + 0.03 * 0.01), 4);
  });

  it('matches free-free metal bar flexural theory and scales with sqrt(E/rho) and 1/L^2', () => {
    const L = 0.25;
    const W = 0.03;
    const H = 0.01;
    const bar = makeBarNode('al_bar', L, W, H);
    const res = solve3DTetFemModes(bar, ALUMINUM, {
      nModes: 16,
      targetVoxels: 220,
      minAxisCells: 2,
    });
    expect(res).not.toBeNull();
    expect(res!.frequenciesHz.length).toBe(16);

    // Euler-Bernoulli free-free fundamental flexural frequency:
    // f1 = (4.73004^2 / (2*pi*L^2)) * (H / sqrt(12)) * sqrt(E / rho)
    const cL = Math.sqrt((ALUMINUM.modulusGPa * 1e9) / ALUMINUM.density);
    const f1Euler = ((4.73004 * 4.73004) / (2 * Math.PI * L * L)) * (H / Math.sqrt(12)) * cL;
    const f1Fem = res!.frequenciesHz[0];

    // Coarse 4-node linear tetrahedra exhibit mild shear stiffening (~5-28%) on slender bars
    expect(f1Fem).toBeGreaterThan(f1Euler * 0.85);
    expect(f1Fem).toBeLessThan(f1Euler * 1.45);

    // Exact sqrt(E/rho) scaling: 4x modulus -> 2x frequency, 4x density -> 0.5x frequency
    const res4E = solve3DTetFemModes(
      bar,
      { ...ALUMINUM, modulusGPa: ALUMINUM.modulusGPa * 4 },
      { nModes: 8, targetVoxels: 220, minAxisCells: 2 },
    )!;
    const res4Rho = solve3DTetFemModes(
      bar,
      { ...ALUMINUM, density: ALUMINUM.density * 4 },
      { nModes: 8, targetVoxels: 220, minAxisCells: 2 },
    )!;
    expect(res4E.frequenciesHz[0] / f1Fem).toBeCloseTo(2.0, 4);
    expect(res4Rho.frequenciesHz[0] / f1Fem).toBeCloseTo(0.5, 4);

    // 1/L^2 flexural scaling (halving length while keeping H, W fixed increases f1 by ~4x,
    // slightly less due to Timoshenko rotary/shear correction at shorter L/H)
    const halfBar = makeBarNode('al_bar_half', L * 0.5, W, H);
    const resHalf = solve3DTetFemModes(halfBar, ALUMINUM, {
      nModes: 8,
      targetVoxels: 220,
      minAxisCells: 2,
    })!;
    const lenRatio = resHalf.frequenciesHz[0] / f1Fem;
    expect(lenRatio).toBeGreaterThan(3.0);
    expect(lenRatio).toBeLessThan(4.5);
  });

  it('completely deflates all 6 rigid-body modes with zero spurious near-0 Hz modes', () => {
    const bar = makeBarNode('rb_bar', 0.22, 0.025, 0.01);
    const res = solve3DTetFemModes(bar, ALUMINUM, { nModes: 12, targetVoxels: 160 })!;
    expect(res.frequenciesHz.length).toBe(12);

    // Lowest elastic mode of a 22cm aluminum bar is ~1000 Hz, nowhere near 0 Hz
    expect(res.frequenciesHz[0]).toBeGreaterThan(500);
    for (let i = 1; i < res.frequenciesHz.length; i++) {
      expect(res.frequenciesHz[i]).toBeGreaterThanOrEqual(res.frequenciesHz[i - 1] - 1e-6);
    }

    // Verify every eigenvector has near-zero net linear momentum (orthogonal to translations)
    const { nodes, nodeCount, tets, tetCount } = res.mesh;
    const nodeMass = new Float64Array(nodeCount);
    for (let t = 0; t < tetCount; t++) {
      const i0 = tets[4 * t], i1 = tets[4 * t + 1], i2 = tets[4 * t + 2], i3 = tets[4 * t + 3];
      const x0 = nodes[3 * i0], y0 = nodes[3 * i0 + 1], z0 = nodes[3 * i0 + 2];
      const j00 = nodes[3 * i1] - x0, j01 = nodes[3 * i2] - x0, j02 = nodes[3 * i3] - x0;
      const j10 = nodes[3 * i1 + 1] - y0, j11 = nodes[3 * i2 + 1] - y0, j12 = nodes[3 * i3 + 1] - y0;
      const j20 = nodes[3 * i1 + 2] - z0, j21 = nodes[3 * i2 + 2] - z0, j22 = nodes[3 * i3 + 2] - z0;
      const det =
        j00 * (j11 * j22 - j12 * j21) -
        j01 * (j10 * j22 - j12 * j20) +
        j02 * (j10 * j21 - j11 * j20);
      const qm = 0.25 * ALUMINUM.density * (Math.abs(det) / 6);
      nodeMass[i0] += qm; nodeMass[i1] += qm; nodeMass[i2] += qm; nodeMass[i3] += qm;
    }

    for (let m = 0; m < res.modeShapes.length; m++) {
      const phi = res.modeShapes[m];
      let px = 0, py = 0, pz = 0;
      for (let i = 0; i < nodeCount; i++) {
        px += nodeMass[i] * phi[3 * i];
        py += nodeMass[i] * phi[3 * i + 1];
        pz += nodeMass[i] * phi[3 * i + 2];
      }
      expect(Math.hypot(px, py, pz)).toBeLessThan(1e-7);
    }
  });

  it('extracts genuine 3D shell circumferential (2,0) doublet modes on a hollow bronze singing bowl', () => {
    const bowl = makeHollowBowlNode('bronze_bowl', 0.08, 0.065, 0.009);
    const res = solve3DTetFemModes(bowl, BRONZE, {
      nModes: 16,
      targetVoxels: 240,
      maxVoxels: 420,
    });
    expect(res).not.toBeNull();
    expect(res!.frequenciesHz.length).toBeGreaterThanOrEqual(12);
    expect(res!.frequenciesHz[0]).toBeGreaterThan(100);

    // Axisymmetric hollow bowl MUST exhibit a near-degenerate (2,0) quadrupole doublet!
    let foundDoublet = false;
    let bestSplit = Infinity;
    for (let k = 0; k + 1 < Math.min(8, res!.frequenciesHz.length); k++) {
      const fA = res!.frequenciesHz[k];
      const fB = res!.frequenciesHz[k + 1];
      const relSplit = Math.abs(fB - fA) / Math.max(1, fA);
      if (relSplit < bestSplit) bestSplit = relSplit;
      if (relSplit < 0.03) {
        foundDoublet = true;
        break;
      }
    }
    expect(foundDoublet).toBe(true);
    expect(bestSplit).toBeLessThan(0.03);

    // Performance budget: must finish well under 500 ms
    expect(res!.stats.solveTimeMs).toBeLessThan(500);
  });

  it('computes 3D strike-position participation: center strike excites symmetric mode 1 and suppresses antisymmetric mode 2', () => {
    const L = 0.25;
    const W = 0.03;
    const H = 0.01;
    const bar = makeBarNode('strike_bar', L, W, H);
    const res = solve3DTetFemModes(bar, ALUMINUM, {
      nModes: 12,
      targetVoxels: 220,
      minAxisCells: 2,
    })!;

    // Identify the first two Z-flexural bending modes (highest Z-normal participation at the end)
    const endStrike = evaluate3DTetModeParticipation(res, [L * 0.46, 0, H * 0.5], [0, 0, 1]);
    const zBendingModes: number[] = [];
    for (let m = 0; m < res.frequenciesHz.length; m++) {
      if (endStrike.weights[m] > 0.35) {
        zBendingModes.push(m);
      }
      if (zBendingModes.length === 2) break;
    }
    expect(zBendingModes.length).toBe(2);
    const [m1, m2] = zBendingModes;

    const centerStrike = evaluate3DTetModeParticipation(res, [0, 0, H * 0.5], [0, 0, 1]);

    // At center (x=0): symmetric mode 1 is strongly excited; antisymmetric mode 2 has a nodal line!
    expect(centerStrike.weights[m1]).toBeGreaterThan(0.45);
    expect(centerStrike.weights[m2]).toBeLessThan(0.12);
    expect(centerStrike.weights[m1]).toBeGreaterThan(centerStrike.weights[m2] * 5);

    // Near the end (x = +0.46 L): BOTH mode 1 and mode 2 are strongly excited!
    expect(endStrike.weights[m1]).toBeGreaterThan(0.45);
    expect(endStrike.weights[m2]).toBeGreaterThan(0.45);
  });

  it('assigns higher Rayleigh radiation efficiency to flexural modes than to canceling torsional/shear modes', () => {
    const bar = makeBarNode('rad_bar', 0.24, 0.036, 0.012);
    const res = solve3DTetFemModes(bar, ALUMINUM, {
      nModes: 16,
      targetVoxels: 220,
      minAxisCells: 2,
    })!;

    // Classify modes by normal surface energy ratio vs tangential/torsional
    // Mode 0 is pure Z-flexural bending (strong dipole normal radiation)
    const flexSigma = res.radiationEfficiency[0];
    const flexNormalRatio = res.normalEnergyRatio[0];
    expect(flexSigma).toBeGreaterThan(0);
    expect(flexNormalRatio).toBeGreaterThan(0.5);

    // Find a low-radiation canceling/torsional/axial mode in the spectrum
    let minNormalIdx = 0;
    for (let m = 1; m < res.frequenciesHz.length; m++) {
      if (res.normalEnergyRatio[m] < res.normalEnergyRatio[minNormalIdx]) {
        minNormalIdx = m;
      }
    }
    expect(res.normalEnergyRatio[minNormalIdx]).toBeLessThan(flexNormalRatio);

    // Compare radiation efficiency between high-normal flexural modes and low-normal shear/torsional modes
    const maxSigma = Math.max(...res.radiationEfficiency);
    const minSigma = Math.min(...res.radiationEfficiency);
    expect(maxSigma).toBeGreaterThan(minSigma * 2);

    // Frequency-dependent Q_k should roll off at higher frequencies
    expect(res.qualityFactors[0]).toBeGreaterThan(res.qualityFactors[res.qualityFactors.length - 1]);
  });

  it('is strictly deterministic, caches results cleanly, and stays well within 500 ms budget', () => {
    const bar = makeBarNode('perf_bar', 0.24, 0.028, 0.01);
    const r1 = solve3DTetFemModes(bar, ALUMINUM, { nModes: 24, targetVoxels: 200, noCache: true })!;
    const r2 = solve3DTetFemModes(bar, ALUMINUM, { nModes: 24, targetVoxels: 200, noCache: true })!;

    expect(r1.stats.solveTimeMs).toBeLessThan(500);
    expect(r1.frequenciesHz).toEqual(r2.frequenciesHz);
    expect(r1.radiationEfficiency).toEqual(r2.radiationEfficiency);

    // Cache hit returns identical object reference
    const c1 = solve3DTetFemModes(bar, ALUMINUM, { nModes: 24, targetVoxels: 200 })!;
    const c2 = solve3DTetFemModes(bar, ALUMINUM, { nModes: 24, targetVoxels: 200 })!;
    expect(c2).toBe(c1);
  });
});
