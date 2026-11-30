import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  detectMeshFormat,
  parseOBJ,
  parsePLY,
  vertexColorsToPaintLayer,
} from '../src/utils/plyParser';
import { analyzeMesh } from '../src/utils/meshIntegrity';

// Helper: unit cube (8 vertices, 12 outward-wound triangles) in mm (0..20)
const CUBE_VERTS_MM: [number, number, number][] = [
  [0, 0, 0],
  [20, 0, 0],
  [20, 20, 0],
  [0, 20, 0],
  [0, 0, 20],
  [20, 0, 20],
  [20, 20, 20],
  [0, 20, 20],
];

const CUBE_COLORS: [number, number, number][] = [
  [255, 0, 0],
  [0, 255, 0],
  [0, 0, 255],
  [255, 255, 0],
  [255, 0, 255],
  [0, 255, 255],
  [128, 64, 32],
  [240, 240, 240],
];

const CUBE_QUADS: [number, number, number, number][] = [
  [0, 3, 2, 1], // -Z bottom
  [4, 5, 6, 7], // +Z top
  [0, 1, 5, 4], // -Y front
  [2, 3, 7, 6], // +Y back
  [0, 4, 7, 3], // -X left
  [1, 2, 6, 5], // +X right
];

function makeAsciiPly(withColors: boolean, useFloatColors = false): string {
  const lines = [
    'ply',
    'format ascii 1.0',
    'comment test cube',
    `element vertex ${CUBE_VERTS_MM.length}`,
    'property float x',
    'property float y',
    'property float z',
  ];
  if (withColors) {
    if (useFloatColors) {
      lines.push('property float r', 'property float g', 'property float b');
    } else {
      lines.push('property uchar red', 'property uchar green', 'property uchar blue');
    }
  }
  lines.push(
    `element face ${CUBE_QUADS.length}`,
    'property list uchar int vertex_indices',
    'end_header',
  );
  for (let i = 0; i < CUBE_VERTS_MM.length; i++) {
    const [x, y, z] = CUBE_VERTS_MM[i];
    if (withColors) {
      const [r, g, b] = CUBE_COLORS[i];
      if (useFloatColors) {
        lines.push(`${x} ${y} ${z} ${(r / 255).toFixed(6)} ${(g / 255).toFixed(6)} ${(b / 255).toFixed(6)}`);
      } else {
        lines.push(`${x} ${y} ${z} ${r} ${g} ${b}`);
      }
    } else {
      lines.push(`${x} ${y} ${z}`);
    }
  }
  for (const [a, b, c, d] of CUBE_QUADS) {
    lines.push(`4 ${a} ${b} ${c} ${d}`);
  }
  return lines.join('\n') + '\n';
}

function makeBinaryPly(withColors: boolean, littleEndian = true): ArrayBuffer {
  const headerLines = [
    'ply',
    `format ${littleEndian ? 'binary_little_endian' : 'binary_big_endian'} 1.0`,
    `element vertex ${CUBE_VERTS_MM.length}`,
    'property float x',
    'property float y',
    'property float z',
  ];
  if (withColors) {
    headerLines.push('property uchar red', 'property uchar green', 'property uchar blue');
  }
  headerLines.push(
    `element face ${CUBE_QUADS.length}`,
    'property list uchar int vertex_indices',
    'end_header\n',
  );
  const headerBytes = new TextEncoder().encode(headerLines.join('\n'));
  const vertStride = withColors ? 15 : 12;
  const faceStride = 1 + 4 * 4;
  const totalBytes = headerBytes.length + CUBE_VERTS_MM.length * vertStride + CUBE_QUADS.length * faceStride;
  const buf = new ArrayBuffer(totalBytes);
  const out = new Uint8Array(buf);
  out.set(headerBytes, 0);
  const view = new DataView(buf);
  let off = headerBytes.length;

  for (let i = 0; i < CUBE_VERTS_MM.length; i++) {
    const [x, y, z] = CUBE_VERTS_MM[i];
    view.setFloat32(off, x, littleEndian);
    view.setFloat32(off + 4, y, littleEndian);
    view.setFloat32(off + 8, z, littleEndian);
    off += 12;
    if (withColors) {
      const [r, g, b] = CUBE_COLORS[i];
      view.setUint8(off, r);
      view.setUint8(off + 1, g);
      view.setUint8(off + 2, b);
      off += 3;
    }
  }
  for (const [a, b, c, d] of CUBE_QUADS) {
    view.setUint8(off, 4);
    off += 1;
    view.setInt32(off, a, littleEndian);
    view.setInt32(off + 4, b, littleEndian);
    view.setInt32(off + 8, c, littleEndian);
    view.setInt32(off + 12, d, littleEndian);
    off += 16;
  }
  return buf;
}

function makeAsciiObj(withColors: boolean): string {
  const lines = ['# test cube OBJ'];
  for (let i = 0; i < CUBE_VERTS_MM.length; i++) {
    const [x, y, z] = CUBE_VERTS_MM[i];
    if (withColors) {
      const [r, g, b] = CUBE_COLORS[i];
      lines.push(`v ${x} ${y} ${z} ${(r / 255).toFixed(6)} ${(g / 255).toFixed(6)} ${(b / 255).toFixed(6)}`);
    } else {
      lines.push(`v ${x} ${y} ${z}`);
    }
  }
  for (const [a, b, c, d] of CUBE_QUADS) {
    lines.push(`f ${a + 1} ${b + 1} ${c + 1} ${d + 1}`);
  }
  return lines.join('\n') + '\n';
}

describe('plyParser & OBJ import', () => {
  it('auto-detects PLY, OBJ, and STL formats', () => {
    expect(detectMeshFormat(makeAsciiPly(true))).toBe('ply');
    expect(detectMeshFormat(makeBinaryPly(true))).toBe('ply');
    expect(detectMeshFormat(makeAsciiObj(true))).toBe('obj');
    expect(detectMeshFormat('solid test\nfacet normal 0 0 1\nendsolid test')).toBe('stl');
    expect(detectMeshFormat('anything', 'model.ply')).toBe('ply');
    expect(detectMeshFormat('anything', 'model.obj')).toBe('obj');
  });

  it('parses ASCII PLY with uchar RGB vertex colors, mm auto-scaling, and watertight winding', () => {
    const res = parsePLY(makeAsciiPly(true), { name: 'cube', recentre: true });
    expect(res.format).toBe('ply');
    expect(res.appliedScale).toEqual([0.001, 0.001, 0.001]);
    expect(res.renderVertices.length / 3).toBe(8);
    expect(res.triangleCount).toBe(12);
    expect(res.boundingBox.min[2]).toBeCloseTo(0, 6);
    expect(res.boundingBox.max[2]).toBeCloseTo(0.02, 6);
    expect(res.boundingBox.center[0]).toBeCloseTo(0, 6);
    expect(res.boundingBox.center[1]).toBeCloseTo(0, 6);

    // Check Y-up vertices match (x, z, -y) of Z-up renderVertices
    for (let i = 0; i < 8; i++) {
      expect(res.vertices[i * 3]).toBeCloseTo(res.renderVertices[i * 3], 6);
      expect(res.vertices[i * 3 + 1]).toBeCloseTo(res.renderVertices[i * 3 + 2], 6);
      expect(res.vertices[i * 3 + 2]).toBeCloseTo(-res.renderVertices[i * 3 + 1], 6);
    }

    // Watertight & outward-wound
    const integrity = analyzeMesh(res.renderVertices, res.faces);
    expect(integrity).not.toBeNull();
    expect(integrity!.boundaryEdges).toBe(0);
    expect(integrity!.nonManifoldEdges).toBe(0);
    expect(integrity!.volume).toBeGreaterThan(0);

    // PaintLayer populated with exact colors
    expect(res.vertexColors).toBeDefined();
    expect(res.paint).toBeDefined();
    expect(res.paint!.res).toEqual([]);
    expect(res.paint!.idx.length).toBe(8);
    expect(res.paint!.rgba.length).toBe(32);
    expect(res.paint!.rgba.slice(0, 4)).toEqual([255, 0, 0, 255]);
    expect(res.paint!.rgba.slice(4, 8)).toEqual([0, 255, 0, 255]);
    expect(res.paint!.rgba.slice(24, 28)).toEqual([128, 64, 32, 255]);
  });

  it('parses ASCII PLY with float r, g, b vertex colors', () => {
    const res = parsePLY(makeAsciiPly(true, true));
    expect(res.paint).toBeDefined();
    expect(res.paint!.rgba[0]).toBe(255);
    expect(res.paint!.rgba[1]).toBe(0);
    expect(res.paint!.rgba[2]).toBe(0);
    expect(res.paint!.rgba[3]).toBe(255);
    expect(res.paint!.rgba[24]).toBe(128);
    expect(res.paint!.rgba[25]).toBe(64);
    expect(res.paint!.rgba[26]).toBe(32);
  });

  it('parses binary little-endian and big-endian PLY with and without vertex colors', () => {
    const leColored = parsePLY(makeBinaryPly(true, true), { recentre: true });
    expect(leColored.triangleCount).toBe(12);
    expect(leColored.paint?.idx.length).toBe(8);
    expect(leColored.paint?.rgba.slice(8, 12)).toEqual([0, 0, 255, 255]);

    const beColored = parsePLY(makeBinaryPly(true, false), { recentre: true });
    expect(beColored.triangleCount).toBe(12);
    expect(beColored.paint?.idx.length).toBe(8);
    expect(beColored.paint?.rgba.slice(8, 12)).toEqual([0, 0, 255, 255]);

    const lePlain = parsePLY(makeBinaryPly(false, true));
    expect(lePlain.triangleCount).toBe(12);
    expect(lePlain.paint).toBeUndefined();
    expect(lePlain.vertexColors).toBeUndefined();
  });

  it('parses Wavefront OBJ with optional per-vertex RGB colors', () => {
    const colored = parseOBJ(makeAsciiObj(true), { recentre: true });
    expect(colored.format).toBe('obj');
    expect(colored.triangleCount).toBe(12);
    expect(colored.paint?.idx.length).toBe(8);
    expect(colored.paint?.rgba.slice(0, 4)).toEqual([255, 0, 0, 255]);

    const plain = parseOBJ(makeAsciiObj(false));
    expect(plain.triangleCount).toBe(12);
    expect(plain.paint).toBeUndefined();
  });

  it('converts raw Uint8Array RGB colors to PaintLayer', () => {
    const rgb = new Uint8Array([10, 20, 30, 200, 150, 100]);
    const layer = vertexColorsToPaintLayer(rgb, 2);
    expect(layer).toEqual({
      res: [],
      idx: [0, 1],
      rgba: [10, 20, 30, 255, 200, 150, 100, 255],
    });
  });

  it('rejects truncated or empty PLY files cleanly', () => {
    expect(() => parsePLY('')).toThrow();
    expect(() => parsePLY('ply\nformat ascii 1.0\nend_header\n')).toThrow();
    const bin = makeBinaryPly(true, true);
    expect(() => parsePLY(bin.slice(0, bin.byteLength - 10))).toThrow(/Truncated/i);
  });

  it('handles UTF-8 PLY header comments and OBJ scientific notation + inline # comments', () => {
    const utf8Ply = makeAsciiPly(true).replace('comment test cube', 'comment café — 45° cube');
    const resPly = parsePLY(utf8Ply, { recentre: true });
    expect(resPly.triangleCount).toBe(12);
    expect(resPly.paint?.rgba.slice(0, 4)).toEqual([255, 0, 0, 255]);

    const sciObj = [
      '# scientific notation & inline comment OBJ',
      'v 0.0e+0 0.0e+0 0.0e+0 # corner 0',
      'v 2.0e+1 0.0e+0 0.0e+0',
      'v 2.0e+1 2.0e+1 0.0e+0',
      'v 0.0e+0 2.0e+1 0.0e+0',
      'f 1//1 2//1 3//1 4//1 # quad face',
    ].join('\n');
    expect(detectMeshFormat(sciObj)).toBe('obj');
    const resObj = parseOBJ(sciObj);
    expect(resObj.triangleCount).toBe(2);
  });
});

// Integration test for IMPORT_STL MCP command with PLY + replaceId
vi.mock('../src/hooks/mcp/settleScene', () => ({
  settleScene: vi.fn(async (nodes) => {
    const { useStore } = await import('../src/store/useStore');
    useStore.getState().updateScene({ ...useStore.getState().sceneGraph, nodes }, true);
    return { ok: true };
  }),
}));

describe('IMPORT_STL MCP handler with vertex-colored PLY & replaceId', () => {
  beforeEach(async () => {
    const { useStore } = await import('../src/store/useStore');
    useStore.getState().updateScene({ nodes: [] }, true);
  });

  it('imports a vertex-colored PLY into mesh mode with PaintLayer and hot-swaps colors via replaceId', async () => {
    const { sceneCommands } = await import('../src/hooks/mcp/sceneCommands');
    const { useStore } = await import('../src/store/useStore');

    const ply1 = makeAsciiPly(true);
    const res1 = (await sceneCommands.IMPORT_STL(
      { stlData: ply1, name: 'colored_cube' },
      { store: useStore.getState() },
    )) as Record<string, unknown>;

    expect(res1.ok).toBe(true);
    expect(res1.format).toBe('ply');
    expect(res1.importMode).toBe('mesh');
    expect(res1.hasVertexColors).toBe(true);
    expect(res1.paintedVertCount).toBe(8);

    const node1 = useStore.getState().sceneGraph.nodes.find((n) => n.id === res1.nodeId);
    expect(node1?.geoms[0].paint?.rgba.slice(0, 4)).toEqual([255, 0, 0, 255]);

    // Hot-swap with a new color via vertexColors base64 override + replaceId
    const newRgb = new Uint8Array(8 * 3);
    for (let i = 0; i < 8; i++) {
      newRgb[i * 3] = 12;
      newRgb[i * 3 + 1] = 34;
      newRgb[i * 3 + 2] = 56;
    }
    const b64Rgb = Buffer.from(newRgb).toString('base64');

    const res2 = (await sceneCommands.IMPORT_STL(
      {
        stlData: makeAsciiPly(false),
        replaceId: res1.nodeId as string,
        vertexColors: b64Rgb,
      },
      { store: useStore.getState() },
    )) as Record<string, unknown>;

    expect(res2.ok).toBe(true);
    expect(res2.replaced).toBe(true);
    expect(res2.nodeId).toBe(res1.nodeId);
    expect(res2.hasVertexColors).toBe(true);

    const node2 = useStore.getState().sceneGraph.nodes.find((n) => n.id === res1.nodeId);
    expect(node2?.geoms[0].paint?.rgba.slice(0, 4)).toEqual([12, 34, 56, 255]);
  });

  it('keeps identical Z-grounding and XY centering when hot-swapping an off-origin PLY via replaceId', async () => {
    const { sceneCommands } = await import('../src/hooks/mcp/sceneCommands');
    const { useStore } = await import('../src/store/useStore');

    // Build an off-origin PLY (x in [30..50], y in [40..60], z in [50..70] mm)
    const offsetPly = [
      'ply',
      'format ascii 1.0',
      `element vertex ${CUBE_VERTS_MM.length}`,
      'property float x',
      'property float y',
      'property float z',
      `element face ${CUBE_QUADS.length}`,
      'property list uchar int vertex_indices',
      'end_header',
      ...CUBE_VERTS_MM.map(([x, y, z]) => `${x + 30} ${y + 40} ${z + 50}`),
      ...CUBE_QUADS.map(([a, b, c, d]) => `4 ${a} ${b} ${c} ${d}`),
      '',
    ].join('\n');

    const res1 = (await sceneCommands.IMPORT_STL(
      { stlData: offsetPly, name: 'offset_cube', importMode: 'mesh', pos: [10, 20, 25] },
      { store: useStore.getState() },
    )) as Record<string, unknown>;
    expect(res1.ok).toBe(true);

    const node1 = useStore.getState().sceneGraph.nodes.find((n) => n.id === res1.nodeId)!;
    const verts1 = [...(node1.geoms[0].renderVertices ?? [])];
    const bbox1 = res1.boundingBox as { min: number[]; max: number[]; center: number[] };
    expect(bbox1.center[0]).toBeCloseTo(0, 4);
    expect(bbox1.center[1]).toBeCloseTo(0, 4);
    expect(bbox1.min[2]).toBeCloseTo(0, 4);
    expect(node1.pos).toEqual([0.01, 0.02, 0.025]);

    // Hot-swap the exact same off-origin PLY via replaceId: must NOT shift world position or local vertices
    const res2 = (await sceneCommands.IMPORT_STL(
      { stlData: offsetPly, importMode: 'mesh', replaceId: res1.nodeId as string },
      { store: useStore.getState() },
    )) as Record<string, unknown>;
    expect(res2.ok).toBe(true);
    expect(res2.replaced).toBe(true);

    const node2 = useStore.getState().sceneGraph.nodes.find((n) => n.id === res1.nodeId)!;
    const bbox2 = res2.boundingBox as { min: number[]; max: number[]; center: number[] };
    expect(bbox2.center[0]).toBeCloseTo(0, 4);
    expect(bbox2.center[1]).toBeCloseTo(0, 4);
    expect(bbox2.min[2]).toBeCloseTo(0, 4);
    expect(node2.pos).toEqual([0.01, 0.02, 0.025]);
    expect(node2.geoms[0].renderVertices).toEqual(verts1);

    // Explicit center: false keeps raw coordinates; non-boolean center is rejected
    const resRaw = (await sceneCommands.IMPORT_STL(
      { stlData: offsetPly, importMode: 'mesh', replaceId: res1.nodeId as string, center: false },
      { store: useStore.getState() },
    )) as Record<string, unknown>;
    expect(resRaw.ok).toBe(true);
    const bboxRaw = resRaw.boundingBox as { min: number[]; max: number[]; center: number[] };
    expect(bboxRaw.min[2]).toBeCloseTo(50, 3);

    const resBadCenter = (await sceneCommands.IMPORT_STL(
      { stlData: offsetPly, center: 'false' },
      { store: useStore.getState() },
    )) as Record<string, unknown>;
    expect(resBadCenter.ok).toBe(false);
  });

  it('preserves geom material/physics overrides (roughness, metalness, density, friction, deformMaterial, rgba) across replaceId', async () => {
    const { sceneCommands } = await import('../src/hooks/mcp/sceneCommands');
    const { useStore } = await import('../src/store/useStore');

    const res1 = (await sceneCommands.IMPORT_STL(
      { stlData: makeAsciiPly(false), name: 'brass_part', importMode: 'mesh' },
      { store: useStore.getState() },
    )) as Record<string, unknown>;
    expect(res1.ok).toBe(true);

    // Simulate material & physics overrides applied via physics_update_object
    const nodes = useStore.getState().sceneGraph.nodes.map((n) => {
      if (n.id !== res1.nodeId) return n;
      return {
        ...n,
        deformMaterial: 'softMetal',
        geoms: n.geoms.map((g, i) =>
          i === 0
            ? ({
                ...g,
                roughness: 0.25,
                metalness: 0.85,
                density: 8500,
                friction: [0.4, 0.005, 0.0001],
                deformMaterial: 'softMetal',
                rgba: [0.85, 0.65, 0.2, 1],
              } as typeof g)
            : g,
        ),
      };
    });
    useStore.getState().updateScene({ ...useStore.getState().sceneGraph, nodes }, true);

    // 1. Replace with a plain PLY (no vertex colors): all overrides + rgba must be preserved
    const resPlain = (await sceneCommands.IMPORT_STL(
      { stlData: makeAsciiPly(false), importMode: 'mesh', replaceId: res1.nodeId as string },
      { store: useStore.getState() },
    )) as Record<string, unknown>;
    expect(resPlain.ok).toBe(true);

    const nodeAfterPlain = useStore.getState().sceneGraph.nodes.find((n) => n.id === res1.nodeId)!;
    const geomAfterPlain = nodeAfterPlain.geoms[0] as Record<string, unknown>;
    expect(nodeAfterPlain.deformMaterial).toBe('softMetal');
    expect(geomAfterPlain.roughness).toBe(0.25);
    expect(geomAfterPlain.metalness).toBe(0.85);
    expect(geomAfterPlain.density).toBe(8500);
    expect(geomAfterPlain.friction).toEqual([0.4, 0.005, 0.0001]);
    expect(geomAfterPlain.deformMaterial).toBe('softMetal');
    expect(geomAfterPlain.rgba).toEqual([0.85, 0.65, 0.2, 1]);

    // 2. Replace with a vertex-colored PLY: non-color overrides stay, but old rgba is NOT carried over
    const resColored = (await sceneCommands.IMPORT_STL(
      { stlData: makeAsciiPly(true), importMode: 'mesh', replaceId: res1.nodeId as string },
      { store: useStore.getState() },
    )) as Record<string, unknown>;
    expect(resColored.ok).toBe(true);
    expect(resColored.hasVertexColors).toBe(true);

    const nodeAfterColored = useStore.getState().sceneGraph.nodes.find((n) => n.id === res1.nodeId)!;
    const geomAfterColored = nodeAfterColored.geoms[0] as Record<string, unknown>;
    expect(nodeAfterColored.deformMaterial).toBe('softMetal');
    expect(geomAfterColored.roughness).toBe(0.25);
    expect(geomAfterColored.metalness).toBe(0.85);
    expect(geomAfterColored.density).toBe(8500);
    expect(geomAfterColored.friction).toEqual([0.4, 0.005, 0.0001]);
    expect(geomAfterColored.deformMaterial).toBe('softMetal');
    expect(geomAfterColored.rgba).toBeUndefined();
    expect(nodeAfterColored.geoms[0].paint?.idx.length).toBe(8);
  });
});

describe('EXPORT_PRINT palette wiring and validation', () => {
  beforeEach(async () => {
    const { useStore } = await import('../src/store/useStore');
    useStore.getState().updateScene({ nodes: [] }, true);
  });

  it('passes explicit palette through EXPORT_PRINT into 3MF export and rejects invalid palette values', async () => {
    const { sceneCommands } = await import('../src/hooks/mcp/sceneCommands');
    const { castCommands } = await import('../src/hooks/mcp/castCommands');
    const { useStore } = await import('../src/store/useStore');

    const imported = (await sceneCommands.IMPORT_STL(
      { stlData: makeAsciiPly(true), name: 'painted_cube', importMode: 'mesh' },
      { store: useStore.getState() },
    )) as Record<string, unknown>;
    expect(imported.ok).toBe(true);

    const exported = (await castCommands.EXPORT_PRINT(
      {
        format: '3mf',
        ids: [imported.nodeId as string],
        palette: ['#ff0000', '#0000ff'],
        includeFiles: false,
      },
      { store: useStore.getState() },
    )) as {
      ok: boolean;
      summary?: { filaments?: { extruder: number; hex: string; triangles: number }[][] };
    };
    expect(exported.ok).toBe(true);
    const slots = exported.summary?.filaments?.[0];
    expect(slots).toBeDefined();
    expect(slots!.map((s) => s.hex.toLowerCase())).toEqual(['#ff0000', '#0000ff']);

    // Validation checks
    const badType = (await castCommands.EXPORT_PRINT(
      { format: '3mf', palette: '#ff0000' },
      { store: useStore.getState() },
    )) as { ok: boolean; error?: string };
    expect(badType.ok).toBe(false);

    const badHex = (await castCommands.EXPORT_PRINT(
      { format: '3mf', palette: ['#ff0000', 'not-a-hex'] },
      { store: useStore.getState() },
    )) as { ok: boolean; error?: string };
    expect(badHex.ok).toBe(false);

    const tooMany = (await castCommands.EXPORT_PRINT(
      { format: '3mf', palette: Array.from({ length: 33 }, () => '#112233') },
      { store: useStore.getState() },
    )) as { ok: boolean; error?: string };
    expect(tooMany.ok).toBe(false);
  });
});
