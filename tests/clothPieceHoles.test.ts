import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { meshCloth, pieceArea } from '../src/utils/cloth/clothMesh';
import { clothModel } from '../src/utils/cloth/clothModel';
import { clothFromMcp, clothToMcp } from '../src/utils/cloth/clothUnits';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import { layoutPattern, patternSvg } from '../src/utils/cloth/patternSvg';
import { piecesFromModel } from '../src/utils/cloth/patternExport';
import type { ClothPiece, ClothSpec, UV } from '../src/types/cloth';
import type { SceneNode } from '../src/types/scene';
import { clothRun, percentile } from './clothSimHarness';

function rectEdges(w: number, h: number): ClothPiece['edges'] {
  return [
    { id: 'bottom', pts: [[0, 0], [w, 0]] },
    { id: 'right', pts: [[w, 0], [w, h]] },
    { id: 'top', pts: [[w, h], [0, h]] },
    { id: 'left', pts: [[0, h], [0, 0]] },
  ];
}

function circlePts(cx: number, cy: number, r: number, segs = 16): UV[] {
  return Array.from({ length: segs }, (_, i) => {
    const th = (2 * Math.PI * i) / segs;
    return [cx + r * Math.cos(th), cy + r * Math.sin(th)] as UV;
  });
}

function pointInPoly(p: UV, poly: UV[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function segCross(a: UV, b: UV, c: UV, d: UV): boolean {
  const o = (p: UV, q: UV, r: UV) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const o1 = o(a, b, c), o2 = o(a, b, d), o3 = o(c, d, a), o4 = o(c, d, b);
  return ((o1 > 1e-12 && o2 < -1e-12) || (o1 < -1e-12 && o2 > 1e-12))
    && ((o3 > 1e-12 && o4 < -1e-12) || (o3 < -1e-12 && o4 > 1e-12));
}

function edgeUseCounts(tris: number[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (let t = 0; t < tris.length; t += 3) {
    for (let e = 0; e < 3; e++) {
      const a = tris[t + e], b = tris[t + ((e + 1) % 3)];
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

describe('holes in flat pieces', () => {
  it('triangulates a poncho with a circular neck hole cleanly with no interior triangles and a manifold hole boundary', () => {
    const holePts = circlePts(0.5, 0.5, 0.12, 16);
    const spec: ClothSpec = {
      spacing: 0.05,
      pieces: [{
        name: 'poncho',
        edges: rectEdges(1.0, 1.0),
        holes: [{ id: 'neck', pts: holePts }],
      }],
    };
    const mesh = meshCloth(spec);
    const pm = mesh.pieces.poncho;
    expect(pm.tris.length).toBeGreaterThan(20);
    expect(pm.holeVerts?.length).toBe(1);
    const hv = pm.holeVerts![0];
    expect(hv.length).toBeGreaterThanOrEqual(16);
    // Named hole exposed as a closed edge loop in edgeVerts.
    expect(pm.edgeVerts.neck[0]).toBe(pm.edgeVerts.neck[pm.edgeVerts.neck.length - 1]);
    expect(pm.edgeVerts.neck.length).toBe(hv.length + 1);

    // Zero triangles inside the hole, and zero triangle edges crossing any hole boundary segment.
    const holeUv = hv.map((i) => pm.uv[i]);
    for (let t = 0; t < pm.tris.length; t += 3) {
      const a = pm.uv[pm.tris[t]], b = pm.uv[pm.tris[t + 1]], c = pm.uv[pm.tris[t + 2]];
      const cen: UV = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3];
      expect(pointInPoly(cen, holeUv)).toBe(false);
      for (const [p, q] of [[a, b], [b, c], [c, a]] as [UV, UV][]) {
        for (let k = 0; k < holeUv.length; k++) {
          expect(segCross(p, q, holeUv[k], holeUv[(k + 1) % holeUv.length])).toBe(false);
        }
      }
    }

    // Every hole boundary segment is a clean single-sided boundary edge (use count === 1).
    const uses = edgeUseCounts(pm.tris);
    for (let k = 0; k < hv.length; k++) {
      const u = hv[k], v = hv[(k + 1) % hv.length];
      const key = u < v ? `${u},${v}` : `${v},${u}`;
      expect(uses.get(key)).toBe(1);
    }

    // Fabric area matches square minus circular neck hole within 2%.
    const expectedArea = 1.0 - Math.PI * 0.12 * 0.12;
    expect(Math.abs(pieceArea(pm) - expectedArea) / expectedArea).toBeLessThan(0.02);
  });

  it('recovers constrained edges cleanly for a rectangular window and a concave keyhole', () => {
    const windowPts: UV[] = [[0.15, 0.55], [0.42, 0.55], [0.42, 0.82], [0.15, 0.82]];
    // Concave keyhole: circular top + narrow vertical slot below.
    const keyholePts: UV[] = [
      [0.68, 0.48],
      [0.65, 0.53],
      [0.64, 0.60],
      [0.67, 0.66],
      [0.72, 0.68],
      [0.77, 0.66],
      [0.80, 0.60],
      [0.79, 0.53],
      [0.76, 0.48],
      [0.76, 0.25],
      [0.68, 0.25],
    ];
    const spec: ClothSpec = {
      spacing: 0.04,
      pieces: [{
        name: 'panel',
        edges: rectEdges(1.0, 1.0),
        holes: [
          { id: 'window', pts: windowPts },
          { id: 'keyhole', pts: keyholePts },
        ],
      }],
    };
    const pm = meshCloth(spec).pieces.panel;
    expect(pm.holeVerts?.length).toBe(2);
    const uses = edgeUseCounts(pm.tris);
    for (const hv of pm.holeVerts!) {
      const holeUv = hv.map((i) => pm.uv[i]);
      for (let k = 0; k < hv.length; k++) {
        const u = hv[k], v = hv[(k + 1) % hv.length];
        const key = u < v ? `${u},${v}` : `${v},${u}`;
        expect(uses.get(key)).toBe(1);
      }
      for (let t = 0; t < pm.tris.length; t += 3) {
        const a = pm.uv[pm.tris[t]], b = pm.uv[pm.tris[t + 1]], c = pm.uv[pm.tris[t + 2]];
        const cen: UV = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3];
        expect(pointInPoly(cen, holeUv)).toBe(false);
      }
    }
  });

  it('supports sewing, elastics, trims on a named hole edge and renders valid SVG pattern', () => {
    const r = 0.11;
    const circ = 2 * Math.PI * r;
    const spec: ClothSpec = {
      spacing: 0.04,
      pieces: [
        {
          name: 'poncho',
          edges: rectEdges(0.9, 0.9),
          holes: [{ id: 'neck', pts: circlePts(0.45, 0.45, r, 16) }],
          placement: { kind: 'plane', origin: [-0.45, -0.45, 1.0], uAxis: [1, 0, 0], vAxis: [0, 1, 0] },
          trims: [{ kind: 'stitch', along: 'neck', spacing: 0.03 }],
        },
        {
          name: 'collar',
          edges: rectEdges(circ, 0.06),
          placement: { kind: 'wrap', origin: [0, 0, 1.02], axis: [0, 0, 1], ref: [1, 0, 0], radius: r },
        },
      ],
      seams: [{
        name: 'neckSeam',
        a: [{ piece: 'poncho', edge: 'neck' }],
        b: [{ piece: 'collar', edge: 'bottom' }],
      }],
      elastics: [{ name: 'neckElastic', along: { piece: 'poncho', edge: 'neck' }, ratio: 0.9 }],
    };
    const node: SceneNode = { id: 'p1', name: 'ponchoCloth', geoms: [], cloth: spec };
    const m = clothModel(node, new THREE.Matrix4(), [node]);
    // Stitches join collar to poncho's neck hole.
    expect(m.stitches.length).toBeGreaterThan(16);
    // Elastic edges created for the closed neck hole loop.
    expect(m.elastics.length).toBeGreaterThan(10);
    // Trims placed along the neck hole.
    const ponchoGroup = m.groups.find((g) => g.name === 'ponchoCloth__poncho')!;
    expect(ponchoGroup.trims?.length).toBeGreaterThan(5);
    expect(ponchoGroup.flat?.holes?.length).toBe(1);

    // Pattern SVG renders cutout paths cleanly (both net and with seam allowance), and places label outside the hole.
    const pieces = piecesFromModel(m, 'ponchoCloth', false);
    const svgNet = patternSvg(pieces, 'poncho', { seamAllowanceMm: 0 });
    expect(svgNet).toContain('<title>cutout</title>');
    expect(svgNet).toContain('data-operation="cut"');

    const layoutSa = layoutPattern(pieces, { seamAllowanceMm: 10 });
    const lp = layoutSa.pieces.find((p) => p.name === 'poncho')!;
    expect(lp.holes?.length).toBe(1);
    expect(lp.holes![0].cut).toMatch(/^M.*Z$/);
    expect(lp.holes![0].sew).toMatch(/^M.*Z$/);
    const svgSa = patternSvg(pieces, 'poncho', { seamAllowanceMm: 10 });
    expect(svgSa).toContain('<title>cutout stitching line</title>');
    // Label must not sit at the hole's centre (450, 450 in piece frame).
    const holeCenter = { x: lp.x + lp.w / 2, y: lp.y + lp.h / 2 };
    expect(Math.hypot(lp.label.x - holeCenter.x, lp.label.y - holeCenter.y)).toBeGreaterThan(80);
  });

  it('converts hole coordinates between mm and m and validates hole definitions', () => {
    const mcpSpec: ClothSpec = {
      spacing: 40,
      pieces: [{
        name: 'sheet',
        edges: [
          { id: 'bottom', pts: [[0, 0], [1000, 0]] },
          { id: 'right', pts: [[1000, 0], [1000, 1000]] },
          { id: 'top', pts: [[1000, 1000], [0, 1000]] },
          { id: 'left', pts: [[0, 1000], [0, 0]] },
        ],
        holes: [{ id: 'window', pts: [[300, 300], [700, 300], [700, 700], [300, 700]] }],
      }],
    };
    const metres = clothFromMcp(mcpSpec);
    expect(metres.pieces![0].holes![0].id).toBe('window');
    expect(metres.pieces![0].holes![0].pts).toEqual([[0.3, 0.3], [0.7, 0.3], [0.7, 0.7], [0.3, 0.7]]);
    const back = clothToMcp(metres);
    expect(back.pieces![0].holes![0].pts).toEqual([[300, 300], [700, 300], [700, 700], [300, 700]]);

    expect(clothSpecProblems(metres)).toEqual([]);
    expect(clothSpecProblems({
      pieces: [{ name: 'bad', edges: rectEdges(1, 1), holes: [{ pts: [[0.2, 0.2], [0.4, 0.2]] }] }],
    }).join(' ')).toMatch(/holes\[0\]\.pts/);
    expect(clothSpecProblems({
      pieces: [{ name: 'bad', edges: rectEdges(1, 1), holes: [{ id: '', pts: [[0.2, 0.2], [0.4, 0.2], [0.3, 0.4]] }] }],
    }).join(' ')).toMatch(/holes\[0\]\.id/);
  });

  it('settles cleanly in XPBD simulation with a cutout hole', async () => {
    const holePts = circlePts(0.4, 0.4, 0.12, 14);
    const sheet: SceneNode = {
      id: 'poncho',
      name: 'poncho',
      geoms: [],
      cloth: {
        material: 'cottonPoplin',
        spacing: 0.05,
        pieces: [{
          name: 'body',
          edges: rectEdges(0.8, 0.8),
          holes: [{ id: 'neck', pts: holePts }],
          placement: { kind: 'plane', origin: [-0.4, 0, 1.2], uAxis: [1, 0, 0], vAxis: [0, 0, -1] },
        }],
        ties: [
          { piece: 'body', edge: 'bottom', at: 0 },
          { piece: 'body', edge: 'bottom', at: 1 },
        ],
      },
    };
    const r = await clothRun([sheet]);
    r.run(1.5);
    const s = r.strains();
    expect(r.speedOver(0.3)).toBeLessThan(0.05);
    expect(r.crossings().length).toBe(0);
    expect(percentile(s, 0.95)).toBeLessThan(0.03);
    // Every particle position is finite.
    for (let i = 0; i < r.sim.x.length; i++) expect(Number.isFinite(r.sim.x[i])).toBe(true);
  }, 120_000);
});
