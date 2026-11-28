import { describe, it, expect } from 'vitest';
import { analyzeSceneMechanicalWeaknesses, structuralWeakSpots } from '../src/utils/printAnalysis';
import { createDShaftHubNode } from '../src/utils/hardwareComponents';
import type { SceneGraph } from '../src/types/scene';

describe('printAnalysis & hardwareComponents', () => {
  it('creates the D-shaft hub with millimetre SCAD', () => {
    const dshaft = createDShaftHubNode(5.0);
    expect(dshaft.name).toContain('5mm D-Shaft Hub');
    expect(dshaft.scad).not.toContain('scale(0.001)');
    expect(dshaft.scadUnits).toBe('mm');
  });

  it('evaluates structural, thin wall, and pin weak spots', () => {
    const testScene: SceneGraph = {
      nodes: [
        // A tall slender column prone to buckling (0.01m x 0.01m width, 0.2m height -> 20:1 ratio)
        {
          id: 'tall_column',
          name: 'Tall Column',
          pos: [0, 0, 0.1],
          geoms: [{ type: 'box', size: [0.005, 0.005, 0.1], dynamic: true }],
          joints: [{ type: 'free' }],
          children: [],
        },
        // A thin wall box (0.4mm thickness = 0.0002m half-size)
        {
          id: 'thin_box_node',
          name: 'Thin Box',
          pos: [0.5, 0, 0.05],
          geoms: [{ type: 'box', size: [0.0002, 0.05, 0.05], dynamic: true }],
          joints: [],
          children: [],
        },
        // A fragile vertical pin (1.5mm diameter = 0.00075m radius)
        {
          id: 'thin_pin_node',
          name: 'Thin Pin',
          pos: [1.0, 0, 0.05],
          geoms: [{ type: 'cylinder', size: [0.00075, 0.015], dynamic: true }],
          joints: [],
          children: [],
        },
        // An un-scaled millimeter model compiling >20m
        {
          id: 'huge_scad',
          name: 'Unscaled SCAD',
          pos: [2, 0, 0],
          geoms: [{ type: 'box', size: [15.0, 15.0, 15.0], dynamic: true }],
          joints: [],
          children: [],
        },
      ],
    };

    const result = analyzeSceneMechanicalWeaknesses(testScene);
    expect(result.weakSpots.length).toBeGreaterThanOrEqual(4);
    expect(result.score).toBeLessThan(80);

    const bucklingSpot = result.weakSpots.find(w => w.id.startsWith('buckling_'));
    expect(bucklingSpot).toBeDefined();

    const thinWallSpot = result.weakSpots.find(w => w.id.startsWith('thin_wall_'));
    expect(thinWallSpot).toBeDefined();
    expect(thinWallSpot?.title).toContain('Thin wall');

    const thinPinSpot = result.weakSpots.find(w => w.id.startsWith('thin_pin_'));
    expect(thinPinSpot).toBeDefined();
    expect(thinPinSpot?.title).toContain('Slender vertical pin');

    const scaleSpot = result.weakSpots.find(w => w.id.startsWith('scale_large_'));
    expect(scaleSpot).toBeDefined();
    expect(scaleSpot?.severity).toBe('critical');
  });

  it('detects mesh downward face overhang clusters', () => {
    // Downward-facing horizontal plane (Normal = [0, 0, -1], elevated at z=0.05m)
    const downwardRenderVerts = [
      -0.05, 0.05, 0.05,   0.05, -0.05, 0.05,  -0.05, -0.05, 0.05, // Tri 1 (clockwise)
       0.05, 0.05, 0.05,   0.05, -0.05, 0.05,  -0.05,  0.05, 0.05  // Tri 2 (clockwise)
    ];

    const meshScene: SceneGraph = {
      nodes: [
        {
          id: 'overhang_mesh_node',
          name: 'Overhang Model',
          pos: [0, 0, 0.05],
          geoms: [{ type: 'mesh', name: 'overhang_g', renderVertices: downwardRenderVerts, dynamic: true }],
          joints: [],
          children: [],
        },
      ],
    };

    const result = analyzeSceneMechanicalWeaknesses(meshScene);
    const overhangSpot = result.weakSpots.find(w => w.id.startsWith('mesh_overhang_'));
    expect(overhangSpot).toBeDefined();
    expect(overhangSpot?.title).toContain('Overhang >45°');
  });

  it('accurately positions weak spots for nodes at non-zero world pos without double offset', () => {
    const scene: SceneGraph = {
      nodes: [
        {
          id: 'offset_node',
          name: 'Offset Thin Box',
          pos: [0.35, 0.45, 0.15],
          geoms: [{ type: 'box', name: 'box_g', size: [0.0002, 0.05, 0.05], dynamic: true }],
          joints: [],
          children: [],
        },
      ],
    };

    const result = analyzeSceneMechanicalWeaknesses(scene);
    const thinWallSpot = result.weakSpots.find(w => w.id.startsWith('thin_wall_'));
    expect(thinWallSpot).toBeDefined();
    // Position must match single node pos [0.35, 0.45, 0.15], NOT doubled [0.70, 0.90, 0.30]
    expect(thinWallSpot?.position[0]).toBeCloseTo(0.35, 3);
    expect(thinWallSpot?.position[1]).toBeCloseTo(0.45, 3);
    expect(thinWallSpot?.position[2]).toBeCloseTo(0.15, 3);
  });

  it('correctly transforms weak spots when a node is rotated in 3D space', () => {
    // Horizontal plane (Normal = [0, 0, 1] in unrotated space - top face)
    const topRenderVerts = [
      -0.05, -0.05, 0.05,   0.05, -0.05, 0.05,  -0.05, 0.05, 0.05,
       0.05, -0.05, 0.05,   0.05,  0.05, 0.05,  -0.05, 0.05, 0.05,
    ];

    // Rotate 180 degrees around X axis so top face becomes downward facing overhang
    const rotatedScene: SceneGraph = {
      nodes: [
        {
          id: 'rotated_overhang_node',
          name: 'Rotated Mesh',
          pos: [0.2, 0.2, 0.1],
          rot: [Math.PI, 0, 0], // 180 degrees X flip
          geoms: [{ type: 'mesh', name: 'mesh_g', renderVertices: topRenderVerts, dynamic: true }],
          joints: [],
          children: [],
        },
      ],
    };

    const result = analyzeSceneMechanicalWeaknesses(rotatedScene);
    const overhangSpot = result.weakSpots.find(w => w.id.startsWith('mesh_overhang_'));
    expect(overhangSpot).toBeDefined();
    // After 180 deg X flip, the face points down and its Z position is rotated to world pos
    expect(overhangSpot?.position[0]).toBeCloseTo(0.2, 2);
    expect(overhangSpot?.position[1]).toBeCloseTo(0.2, 2);
  });

  it('retires structuralWeakSpots (returns []) and skips horizontal cylinders & visual flexure leaves', () => {
    const sc: SceneGraph = {
      nodes: [
        {
          id: 'parent',
          name: 'Rotated Parent',
          pos: [0, 0, 0.1],
          euler: [0, 0, 90], // 90 deg around Z
          geoms: [
            // Horizontal slender cylinder via fromto: NOT a vertical pin!
            { name: 'horiz_pin', type: 'cylinder', size: [0.00075], fromto: [0, 0, 0, 0.03, 0, 0] },
            // Intentional visual flexure leaf (< 1 mm): skipped!
            { name: 'flexure_blade', type: 'box', size: [0.00025, 0.02, 0.01], role: 'visual' },
          ],
          joints: [],
          children: [
            {
              id: 'child',
              name: 'Child Thin Box',
              pos: [0.1, 0, 0], // Under 90 deg Z parent rotation, world pos is [0, 0.1, 0.1]
              geoms: [{ name: 'child_thin', type: 'box', size: [0.0002, 0.05, 0.05] }],
              joints: [],
              children: [],
            },
          ],
        },
      ],
    };

    expect(structuralWeakSpots(sc)).toEqual([]);

    const result = analyzeSceneMechanicalWeaknesses(sc);
    expect(result.weakSpots.find((w) => w.id.includes('horiz_pin'))).toBeUndefined();
    expect(result.weakSpots.find((w) => w.id.includes('flexure_blade'))).toBeUndefined();
    const childSpot = result.weakSpots.find((w) => w.id === 'thin_wall_child_child_thin');
    expect(childSpot).toBeDefined();
    expect(childSpot!.position[0]).toBeCloseTo(0, 3);
    expect(childSpot!.position[1]).toBeCloseTo(0.1, 3);
    expect(childSpot!.position[2]).toBeCloseTo(0.1, 3);
  });
});
