import { describe, it, expect, beforeAll } from 'vitest';
import type { ManifoldToplevel, SimplePolygon } from 'manifold-3d';
import { engineFailure, loadManifold } from '../src/utils/sculptCut';
import { groupIslands, sectionPieces, ENGINE_DECOMPOSE_MAX } from '../src/utils/sectionPieces';
import { bandHeights } from '../src/utils/thinGaps';
import { generateMoldMeshes } from '../src/utils/moldExporter';
import { splitForPrint } from '../src/utils/printSplit';
import { DEFAULT_PRINTER, printLimits } from '../src/utils/printLimits';
import type { SceneGraph } from '../src/types/scene';

// A detailed organic part's slices hold thousands of islands, and the engine's
// CrossSection.decompose recurses once per island: past ~4,100 in Node (~3,000
// on a browser worker's stack) it died, and no mold could be made of the part.

let wasm: ManifoldToplevel;
beforeAll(async () => { wasm = await loadManifold(); });

const square = (x: number, y: number, s: number): SimplePolygon => [[x, y], [x + s, y], [x + s, y + s], [x, y + s]];
const grid = (n: number, pitch: number, s: number) =>
  Array.from({ length: n * n }, (_, i) => square((i % n) * pitch, Math.floor(i / n) * pitch, s));

describe('taking a crowded section apart', () => {
  it('decomposes more islands than the engine has stack for', () => {
    const cs = new wasm.CrossSection(grid(80, 2, 1), 'Positive');
    const parts = cs.decompose();
    expect(parts).toHaveLength(6400);
    expect(parts.reduce((a, p) => a + p.area(), 0)).toBeCloseTo(6400, 3);
    for (const p of parts) p.delete();
    cs.delete();
    // The engine is still sound afterwards.
    const box = wasm.Manifold.cube([1, 2, 3]);
    expect(box.volume()).toBeCloseTo(6, 6);
    box.delete();
  });

  it('gives what the engine gives, holes and islands in holes included', () => {
    const frame = (x: number): SimplePolygon[] => [square(x, 0, 10), [...square(x + 2, 2, 6)].reverse(), square(x + 4, 4, 2)];
    const cs = new wasm.CrossSection([0, 20, 40].flatMap(frame), 'Positive');
    expect(cs.numContour()).toBeLessThanOrEqual(ENGINE_DECOMPOSE_MAX);
    const areas = (ps: ReturnType<typeof cs.decompose>) => ps.map((p) => { const a = p.area(); p.delete(); return Math.round(a * 1e4) / 1e4; }).sort((a, b) => a - b);
    const engine = areas(cs.decompose());
    expect(engine).toEqual([4, 4, 4, 64, 64, 64]);
    expect(areas(sectionPieces(wasm, cs))).toEqual(engine);
    expect(areas(sectionPieces(wasm, cs, 5))).toEqual([64, 64, 64]);
    cs.delete();
  });

  it('puts a hole in the island directly round it', () => {
    const outer = square(0, 0, 100), ring = square(20, 20, 60);
    const hole = [...square(10, 10, 80)].reverse() as SimplePolygon, inner = [...square(30, 30, 10)].reverse() as SimplePolygon;
    expect(groupIslands([outer, inner, ring, hole])).toEqual([[outer, hole], [ring, inner]]);
  });
});

describe('an engine that ran out of stack', () => {
  it('is replaced, and says what to do', async () => {
    const before = await loadManifold();
    expect(engineFailure(new Error('No solid here.'))).toBe('No solid here.');
    expect(await loadManifold()).toBe(before);
    expect(engineFailure(new RangeError('Maximum call stack size exceeded'))).toMatch(/Simplify its mesh/);
    const after = await loadManifold();
    expect(after).not.toBe(before);
    expect(engineFailure(new WebAssembly.RuntimeError('memory access out of bounds'))).toMatch(/ran out of room/);
  });
});

function sceneOf(m: InstanceType<ManifoldToplevel['Manifold']>): SceneGraph {
  const mesh = m.getMesh();
  const v: number[] = [];
  for (let i = 0; i < mesh.numVert; i++) for (let k = 0; k < 3; k++) v.push(mesh.vertProperties[i * mesh.numProp + k] / 1000);
  return {
    nodes: [{
      id: 'part', name: 'Part', type: 'body', pos: [0, 0, 0], quat: [1, 0, 0, 0], joints: [], children: [],
      geoms: [{ name: 'part_mesh', type: 'mesh', rgba: [1, 1, 1, 1], dynamic: true, vertices: [], renderVertices: v, faces: Array.from(mesh.triVerts) }],
    }],
  } as unknown as SceneGraph;
}

describe('a mold of a part with thousands of thin gaps', () => {
  it('is made, with its thin gaps counted, held to the printer as Mesh asks', () => {
    const cs = new wasm.CrossSection([square(-2, -2, 74), ...grid(70, 1, 0.3).map((l) => [...l].reverse())], 'Positive');
    const plate = wasm.Manifold.extrude(cs, 3);
    cs.delete();
    const scene = sceneOf(plate);
    plate.delete();
    const r = generateMoldMeshes(scene, {
      moldType: 'open', blockShape: 'fit', includeVents: false, printLimits: printLimits(DEFAULT_PRINTER),
    }, wasm);
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
    expect(r.warnings.join(' ')).toMatch(/44\d(\.\d)? mm² of side-by-side gaps/); // 4,900 of 0.09 mm²
    expect(r.warnings.join(' ')).not.toMatch(/block is a box/);
  }, 60_000);
});

describe('the heights a part is sliced between', () => {
  const tri = (s: number): SimplePolygon => [[0, 0], [s, 0], [0, s]];
  const up = new Map([[1.0, [tri(0.5)]], [1.1, [tri(0.5)]], [1.2, [tri(10)]], [3, [tri(0.5)]], [3.3, [tri(0.5)]]]);
  it('skips level specks of a curved surface but keeps every real flat', () => {
    expect(bandHeights(up, new Map(), 0, 10, 0.8)).toEqual([0, 1.2, 3, 10]);
  });
  it('keeps them all on a part of flat faces', () => {
    expect(bandHeights(up, new Map(), 0, 10, 0)).toEqual([0, 1, 1.1, 1.2, 3, 3.3, 10]);
  });
});

describe('splitting a dense curved part', () => {
  it('gives up looking for exact convex pieces instead of outlasting the worker', () => {
    // A block with a finely faceted bowl in it: no set of planes makes it convex.
    const block = wasm.Manifold.cube([200, 60, 40]);
    const ball = wasm.Manifold.sphere(28, 480).translate([50, 30, 40]);
    const part = block.subtract(ball);
    const mesh = part.getMesh();
    expect(mesh.numTri).toBeGreaterThan(50_000);
    const soup = new Float64Array(mesh.numTri * 9);
    for (let i = 0; i < mesh.numTri * 3; i++) for (let k = 0; k < 3; k++) soup[i * 3 + k] = mesh.vertProperties[mesh.triVerts[i] * mesh.numProp + k] / 1000;
    // The prototype instances have; `wasm.Manifold.prototype` is a wrapper's.
    const proto = Object.getPrototypeOf(part) as typeof part;
    for (const m of [block, ball, part]) m.delete();
    let cuts = 0;
    const real = proto.splitByPlane;
    proto.splitByPlane = function (...a: Parameters<typeof real>) { cuts++; return real.apply(this, a); };
    try {
      const r = splitForPrint(wasm, [soup], { bed: { widthMm: 150, depthMm: 150, heightMm: 150 }, joinery: { kind: 'none' } });
      if (!r.ok) throw new Error(r.error);
      expect(r.sections).toHaveLength(2);
      expect(r.sections.map((s) => s.convexPieces.length)).toEqual([0, 0]);
      expect(cuts).toBeGreaterThan(0);
      expect(cuts).toBeLessThan(20); // the search for a cut; one round for convex pieces is 32
    } finally {
      proto.splitByPlane = real;
    }
  }, 60_000);
});
