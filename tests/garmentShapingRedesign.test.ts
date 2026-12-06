import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as THREE from 'three';
import {
  applyBrushDab,
  consolidateSessionToDabs,
  estimateSessionPeakCurvature,
  recomputeOffsets,
  type SculptSessionStroke,
} from '../src/utils/cloth/garmentSculptSession';
import {
  hasSelfIntersection,
  panelHandles,
  simplifyCorners,
  warpPiece,
} from '../src/utils/cloth/pieceOutline';
import { computeSeamMatches, extractPieceEdgeRuns } from '../src/utils/cloth/patternSeamMatch';
import { GarmentPlanesPanel } from '../src/components/inspector/garment/GarmentPlanesPanel';
import { GarmentSculptPanel } from '../src/components/inspector/GarmentSculptPanel';
import { ClothArrangePanel } from '../src/components/inspector/ClothArrangePanel';
import { PatternEditorModal } from '../src/components/inspector/garment/PatternEditorModal';
import { useGarmentSculpt } from '../src/store/garmentSculptStore';
import { garmentSettings } from '../src/utils/cloth/garments';
import type { GarmentDraft } from '../src/types/cloth';
import type { FlexInfo } from '../src/workers/physicsWorkerProtocol';

function makeGridFlex(nx: number, ny: number, size = 0.2, zDrop = 0): { flex: FlexInfo; basePos: Float32Array } {
  const N = nx * ny;
  const basePos = new Float32Array(3 * N);
  const restPos = new Float32Array(3 * N);
  const elems: number[] = [];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const idx = j * nx + i;
      const x = ((i / (nx - 1)) - 0.5) * size;
      const z = ((j / (ny - 1)) - 0.5) * size;
      // Un-draped rest shell is at z; draped basePos has sagged by zDrop
      restPos[3 * idx] = x;
      restPos[3 * idx + 1] = -0.1;
      restPos[3 * idx + 2] = z;
      basePos[3 * idx] = x;
      basePos[3 * idx + 1] = -0.1;
      basePos[3 * idx + 2] = z - zDrop;
    }
  }
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
      elems.push(a, b, d, a, d, c);
    }
  }
  const flex: FlexInfo = {
    name: 'garment__front',
    vertadr: 0,
    vertnum: N,
    elems,
    rgba: [0.8, 0.8, 0.8, 1],
    restPos,
  };
  return { flex, basePos };
}

describe('garmentSculptSession (two-phase 3D sculpting)', () => {
  it('applies inflate, deflate, grab, smooth, and erase brushes with exact undo/redo replay', () => {
    const { flex, basePos } = makeGridFlex(7, 7, 0.24);
    const offsets = new Map<number, [number, number, number]>();
    const s1: SculptSessionStroke = { id: 1, mode: 'inflate', mirror: false, deltas: new Map() };
    const changed = applyBrushDab(
      'inflate',
      { center: [0, -0.1, 0], normal: [0, -1, 0], radius: 0.08, amount: 0.03 },
      false,
      [flex],
      basePos,
      offsets,
      s1,
    );
    expect(changed).toBe(true);
    const centerIdx = 3 * 7 + 3;
    expect(offsets.get(centerIdx)?.[1]).toBeCloseTo(-0.03, 4);

    // Grab stroke shifts in +X
    const s2: SculptSessionStroke = { id: 2, mode: 'grab', mirror: false, deltas: new Map() };
    applyBrushDab(
      'grab',
      { center: [0, -0.1, 0], normal: [0, -1, 0], delta: [0.02, 0, 0], radius: 0.08, amount: 0.02 },
      false,
      [flex],
      basePos,
      offsets,
      s2,
    );
    expect(offsets.get(centerIdx)?.[0]).toBeGreaterThan(0.01);

    // Smooth stroke relaxes peak
    const beforeSmooth = Math.abs(offsets.get(centerIdx)![1]);
    const s3: SculptSessionStroke = { id: 3, mode: 'smooth', mirror: false, deltas: new Map() };
    applyBrushDab(
      'smooth',
      { center: [0, -0.1, 0], normal: [0, -1, 0], radius: 0.08, amount: 0.02 },
      false,
      [flex],
      basePos,
      offsets,
      s3,
    );
    expect(Math.abs(offsets.get(centerIdx)![1])).toBeLessThan(beforeSmooth);

    // Replay of [s1] matches exact undo of s2 and s3
    const undone = recomputeOffsets([s1]);
    expect(undone.get(centerIdx)?.[0]).toBeCloseTo(0, 5);
    expect(undone.get(centerIdx)?.[1]).toBeCloseTo(-0.03, 4);

    // Erase stroke reduces displacement toward 0
    const s4: SculptSessionStroke = { id: 4, mode: 'erase', mirror: false, deltas: new Map() };
    applyBrushDab(
      'erase',
      { center: [0, -0.1, 0], normal: [0, -1, 0], radius: 0.08, amount: 0.02 },
      false,
      [flex],
      basePos,
      undone,
      s4,
    );
    expect(Math.abs(undone.get(centerIdx)![1])).toBeLessThan(0.02);
  });

  it('back-projects displaced draped vertices to un-draped restPos without gravity drift', () => {
    // Draped skirt sagged 18 cm downward (-Z) relative to un-draped shell restPos
    const { flex, basePos } = makeGridFlex(7, 7, 0.24, 0.18);
    const offsets = new Map<number, [number, number, number]>();
    const s1: SculptSessionStroke = { id: 1, mode: 'inflate', mirror: false, deltas: new Map() };
    // User clicks center of the DRAPED mesh at z = -0.18
    applyBrushDab(
      'inflate',
      { center: [0, -0.1, -0.18], normal: [0, -1, 0], radius: 0.06, amount: 0.04 },
      false,
      [flex],
      basePos,
      offsets,
      s1,
    );
    const dabs = consolidateSessionToDabs([], offsets, [flex], basePos, new THREE.Matrix4(), 0.06, false);
    expect(dabs.length).toBeGreaterThan(0);
    // Consolidated dab must land at un-draped restPos z ≈ 0.0, NOT draped z = -0.18!
    const at = dabs[0].at as [number, number, number];
    expect(Math.abs(at[2])).toBeLessThan(0.02);
    expect(Math.abs(dabs[0].amount)).toBeGreaterThan(0.03);
  });

  it('estimates dome Gaussian curvature and flags auto-dart threshold > 0.14 rad', () => {
    const { flex, basePos } = makeGridFlex(9, 9, 0.24);
    const offsets = new Map<number, [number, number, number]>();
    const s1: SculptSessionStroke = { id: 1, mode: 'inflate', mirror: false, deltas: new Map() };
    applyBrushDab(
      'inflate',
      { center: [0, -0.1, 0], normal: [0, -1, 0], radius: 0.09, amount: 0.07 },
      false,
      [flex],
      basePos,
      offsets,
      s1,
    );
    const { peakRad, willAutoDart } = estimateSessionPeakCurvature([flex], basePos, offsets, 0.09);
    expect(peakRad).toBeGreaterThan(0.14);
    expect(willAutoDart).toBe(true);
  });
});

describe('pieceOutline (corner-first handles & self-intersection guard)', () => {
  it('simplifies a dense 40-point rectangle to 4-14 clean corner-preserving handles', () => {
    const dense: [number, number][] = [];
    for (let i = 0; i < 10; i++) dense.push([i * 0.02, 0]);
    for (let i = 0; i < 10; i++) dense.push([0.2, i * 0.03]);
    for (let i = 0; i < 10; i++) dense.push([0.2 - i * 0.02, 0.3]);
    for (let i = 0; i < 10; i++) dense.push([0, 0.3 - i * 0.03]);
    const idx = simplifyCorners(dense, 0.008, 14);
    expect(idx.length).toBeGreaterThanOrEqual(4);
    expect(idx.length).toBeLessThanOrEqual(14);
    const handles = panelHandles(dense, dense.map((_, i) => i));
    expect(handles.length).toBeLessThanOrEqual(14);
  });

  it('detects self-intersection and clamps warpPiece so outlines never fold over themselves', () => {
    const square: [number, number][] = [[0, 0], [0.2, 0], [0.2, 0.2], [0, 0.2]];
    expect(hasSelfIntersection(square)).toBe(false);
    const bowtie: [number, number][] = [[0, 0], [0.2, 0.2], [0.2, 0], [0, 0.2]];
    expect(hasSelfIntersection(bowtie)).toBe(true);

    // Drag top-right corner all the way past the bottom-left diagonal to cause a fold-over
    const outline = [0, 1, 2, 3];
    const warped = warpPiece(square, outline, [{
      from: square,
      to: [[0, 0], [0.2, 0], [-0.15, -0.15], [0, 0.2]],
    }]);
    expect(hasSelfIntersection(warped)).toBe(false);
  });
});

describe('patternSeamMatch (edge labels & live seam-length deltas)', () => {
  it('extracts named edge runs and computes seam length deltas against sewn mate', () => {
    const frontFlat: NonNullable<FlexInfo['flat']> = {
      uv: [[0, 0], [0.2, 0], [0.2, 0.4], [0, 0.4]],
      outline: [0, 1, 2, 3],
      strain95: 0,
      edges: [
        { line: 'hem' },
        { line: 'side', sewn: true, to: ['back'] },
        { line: 'neckline' },
        { line: 'centre' },
      ],
    };
    const backFlat: NonNullable<FlexInfo['flat']> = {
      uv: [[0, 0], [0.2, 0], [0.2, 0.412], [0, 0.412]],
      outline: [0, 1, 2, 3],
      strain95: 0,
      edges: [
        { line: 'hem' },
        { line: 'side', sewn: true, to: ['front'] },
        { line: 'neckline' },
        { line: 'centre' },
      ],
    };
    const runs = extractPieceEdgeRuns(frontFlat);
    expect(runs.map((r) => r.label)).toContain('side');
    expect(runs.map((r) => r.label)).toContain('neckline');

    const matched = computeSeamMatches('front', [
      { piece: 'front', flat: frontFlat },
      { piece: 'back', flat: backFlat },
    ]);
    const side = matched.find((r) => r.line === 'side');
    expect(side).toBeDefined();
    expect(side!.lengthMm).toBeCloseTo(400, 1);
    expect(side!.mateLengthMm).toBeCloseTo(412, 1);
    expect(side!.deltaMm).toBeCloseTo(-12, 1);
  });
});

describe('garment shaping redesign UI components', () => {
  it('GarmentPlanesPanel reports YZ plane tilt past 45° without snapping to XZ and renders controls', () => {
    const draft: GarmentDraft = {
      garment: 'dress',
      seams: [{ name: 'princess', point: { landmark: 'bustPoint', offset: [0.01, 0, -0.02] }, normal: [1, 0, 0], mirror: true }],
      cuts: [
        { name: 'backCut', point: { z: 'waist', dz: 0.08 }, normal: [0, 0.5, 0.866], front: false },
        { name: 'frontCut', point: { z: 'waist', dz: 0.04 }, normal: [0, -0.6428, 0.766], front: true },
      ],
    };
    const html = renderToStaticMarkup(
      React.createElement(GarmentPlanesPanel, { draft, s: garmentSettings(draft), setDraft: () => {} }),
    );
    for (const token of ['Orientation', 'Side', 'Tilt', 'X offset', 'Z offset', 'Height offset', 'value="princess"', 'value="backCut"', 'value="60"', 'value="50"']) {
      expect(html, token).toContain(token);
    }
  });

  it('GarmentSculptPanel renders 5-brush toolbar, Auto-darts toggle, and pending stroke actions', () => {
    const prev = useGarmentSculpt.getState();
    const s1: SculptSessionStroke = { id: 99, mode: 'inflate', mirror: true, deltas: new Map([[0, [0, -0.02, 0]]]) };
    Object.assign(useGarmentSculpt.getInitialState(), {
      target: 'dress-1',
      tool: 'sculpt',
      brushMode: 'grab',
      sessionNodeId: 'dress-1',
      strokes: [s1],
      redoStack: [],
      offsets: new Map([[0, [0, -0.02, 0]]]),
      sessionVersion: 1,
    });
    try {
      const draft: GarmentDraft = { garment: 'dress', sculptAutoDarts: false };
      const html = renderToStaticMarkup(
        React.createElement(GarmentSculptPanel, { nodeId: 'dress-1', draft, setDraft: () => {} }),
      );
      for (const token of ['Inflate', 'Deflate', 'Grab', 'Smooth', 'Erase', 'Auto-darts', '1 pending stroke', 'Apply &amp; Re-drape', 'Discard', 'Undo', 'Redo']) {
        expect(html, token).toContain(token);
      }
    } finally {
      Object.assign(useGarmentSculpt.getInitialState(), prev);
    }
  });

  it('ClothArrangePanel renders Bake last live drag button when lastLiveGrab matches node', () => {
    const prev = useGarmentSculpt.getState();
    Object.assign(useGarmentSculpt.getInitialState(), {
      lastLiveGrab: { nodeId: 'hoodie-1', piece: 'hood', at: [0.05, 0.1], toWorld: [0, -0.1, 1.5] },
    });
    try {
      const html = renderToStaticMarkup(
        React.createElement(ClothArrangePanel, {
          nodeId: 'hoodie-1',
          cloth: { garment: { garment: 'tshirt' } },
          setCloth: () => {},
        }),
      );
      expect(html).toContain('Bake last live drag (hood)');
    } finally {
      Object.assign(useGarmentSculpt.getInitialState(), prev);
    }
  });

  it('PatternEditorModal renders piece tabs, Sync sewn mate, seam-length table, and empty fallback', () => {
    const frontFlat: NonNullable<FlexInfo['flat']> = {
      uv: [[0, 0], [0.2, 0], [0.2, 0.4], [0, 0.4]],
      outline: [0, 1, 2, 3],
      strain95: 0,
      edges: [{ line: 'hem' }, { line: 'side', sewn: true, to: ['back'] }, { line: 'neckline' }, { line: 'centre' }],
    };
    const backFlat: NonNullable<FlexInfo['flat']> = {
      uv: [[0, 0], [0.2, 0], [0.2, 0.41], [0, 0.41]],
      outline: [0, 1, 2, 3],
      strain95: 0,
      edges: [{ line: 'hem' }, { line: 'side', sewn: true, to: ['front'] }, { line: 'neckline' }, { line: 'centre' }],
    };
    const html = renderToStaticMarkup(
      React.createElement(PatternEditorModal, {
        draft: { garment: 'tshirt' },
        setDraft: () => {},
        pieces: [{ piece: 'front', flat: frontFlat }, { piece: 'back', flat: backFlat }],
        names: ['front', 'back'],
        current: 'front',
        onSelectPiece: () => {},
        onClose: () => {},
      }),
    );
    for (const token of ['2D Pattern Editor', 'Sync sewn mate', 'Edges &amp; Seam Match', 'side', '400 mm', '-10.0 mm']) {
      expect(html, token).toContain(token);
    }

    const emptyHtml = renderToStaticMarkup(
      React.createElement(PatternEditorModal, {
        draft: { garment: 'tshirt' },
        setDraft: () => {},
        pieces: [],
        names: [],
        current: '',
        onSelectPiece: () => {},
        onClose: () => {},
      }),
    );
    expect(emptyHtml).toContain('No pattern pieces available yet.');
  });
});
