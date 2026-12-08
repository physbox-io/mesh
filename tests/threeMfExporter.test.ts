import { describe, it, expect } from 'vitest';
import { inflateSync, unzipSync } from 'three/examples/jsm/libs/fflate.module.js';
import { inflateRawSync } from 'node:zlib';
import { zipStore, zipDeflate, crc32, utf8 } from '../src/utils/zipStore';
import {
  exportThreeMf,
  exportThreeMfAssemblies,
  encodeTriangleState,
  linearToSrgbHex,
  type ThreeMfMesh,
} from '../src/utils/threeMfExporter';
import * as THREE from 'three';
import {
  filterVisibleScene,
  resolveExportMeshLabel,
  collectExportGroup,
  applyExportPlacement,
} from '../src/hooks/useMeshExport';
import type { SceneNode } from '../src/types/scene';

/** Reads a stored (method 0) or DEFLATE (method 8) ZIP back out, checking CRCs and headers. */
function unzip(data: Uint8Array): Map<string, string> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const decoder = new TextDecoder();
  const files = new Map<string, string>();

  // Walk the local headers rather than the central directory — this is a
  // deliberate second implementation, so a bug in the writer's offsets shows up
  // as a mismatch between the two rather than being agreed with.
  let offset = 0;
  while (offset + 4 <= data.length && view.getUint32(offset, true) === 0x04034b50) {
    const method = view.getUint16(offset + 8, true);
    const compressedSize = view.getUint32(offset + 18, true);
    const uncompressedSize = view.getUint32(offset + 22, true);
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const name = decoder.decode(data.subarray(offset + 30, offset + 30 + nameLength));
    const start = offset + 30 + nameLength + extraLength;
    const rawPayload = data.subarray(start, start + compressedSize);
    expect(method === 0 || method === 8).toBe(true);
    const body = method === 8 ? inflateSync(rawPayload) : rawPayload;

    expect(body.byteLength).toBe(uncompressedSize);
    expect(view.getUint32(offset + 14, true)).toBe(crc32(body));
    files.set(name, decoder.decode(body));
    offset = start + compressedSize;
  }

  // ...and the central directory has to agree about how many there were.
  expect(view.getUint32(offset, true)).toBe(0x02014b50);
  return files;
}

/** One triangle, its three corners the colours given. */
function triangle(colors: number[][] | null, baseColor = [0.5, 0.5, 0.5]): ThreeMfMesh {
  return {
    name: 'part',
    positions: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]),
    indices: new Uint32Array([0, 1, 2]),
    colors: colors ? new Float32Array(colors.flat()) : null,
    baseColor,
  };
}

describe('zipStore', () => {
  it('writes an archive that reads back', () => {
    const zip = zipStore([
      { path: 'a.txt', data: utf8('hello') },
      { path: 'nested/b.xml', data: utf8('<x/>') },
    ]);
    const files = unzip(zip);

    expect(files.get('a.txt')).toBe('hello');
    expect(files.get('nested/b.xml')).toBe('<x/>');
    expect(files.size).toBe(2);
  });

  it('ends with a central directory naming every entry', () => {
    const zip = zipStore([{ path: 'a.txt', data: utf8('hello') }]);
    const view = new DataView(zip.buffer);
    // End-of-central-directory is the last 22 bytes of a comment-less archive.
    expect(view.getUint32(zip.length - 22, true)).toBe(0x06054b50);
    expect(view.getUint16(zip.length - 22 + 10, true)).toBe(1);
  });

  it('is byte-identical for identical input, so two exports can be compared', () => {
    const once = zipStore([{ path: 'a.txt', data: utf8('hello') }]);
    const again = zipStore([{ path: 'a.txt', data: utf8('hello') }]);
    expect(Array.from(once)).toEqual(Array.from(again));
  });

  it('agrees with the known CRC-32 of a standard string', () => {
    expect(crc32(utf8('123456789'))).toBe(0xcbf43926);
  });
});

describe('colour conversion', () => {
  it('writes sRGB hex, which is what a 3MF colour is', () => {
    expect(linearToSrgbHex([0, 0, 0])).toBe('#000000');
    expect(linearToSrgbHex([1, 1, 1])).toBe('#ffffff');
    // Mid-grey in linear light is well above half in sRGB — writing the linear
    // value straight out would export every colour noticeably too dark.
    expect(parseInt(linearToSrgbHex([0.5, 0.5, 0.5]).slice(1, 3), 16)).toBeGreaterThan(180);
  });
});

describe('the painted-triangle encoding', () => {
  it('leaves an unpainted triangle unstamped', () => {
    expect(encodeTriangleState(0)).toBeNull();
  });

  it('numbers filaments as Bambu Studio and OrcaSlicer do (CONST_FILAMENTS)', () => {
    const bambu = ['4', '8', '0C', '1C', '2C', '3C', '4C', '5C', '6C', '7C', '8C', '9C', 'AC', 'BC', 'CC', 'DC',
      'EC', '0FC', '1FC', '2FC', '3FC', '4FC', '5FC', '6FC', '7FC', '8FC', '9FC', 'AFC', 'BFC', 'CFC', 'DFC', 'EFC'];
    bambu.forEach((code, i) => expect(encodeTriangleState(i + 1)).toBe(code));
  });

  it('declines a filament it cannot encode rather than writing a wrong one', () => {
    expect(encodeTriangleState(33)).toBeNull();
  });
});

describe('exportThreeMf', () => {
  it('opens in a real unzip implementation, not just ours', () => {
    // fflate is the library three's own 3MFLoader reads packages with, so this
    // is the closest thing to opening the file in a slicer that a unit test
    // can do — and it is checking the writer, not the reader above it.
    const files = unzipSync(exportThreeMf([triangle(null)]).data) as Record<string, Uint8Array>;
    const model = new TextDecoder().decode(files['3D/3dmodel.model']);

    expect(Object.keys(files).sort()).toEqual([
      '3D/3dmodel.model', 'Metadata/Slic3r_PE_model.config', 'Metadata/model_settings.config', '[Content_Types].xml', '_rels/.rels',
    ]);
    expect(model).toContain('<model unit="millimeter"');
  });

  it('produces a package with the three parts a reader looks for', () => {
    const files = unzip(exportThreeMf([triangle(null)]).data);

    expect([...files.keys()].slice(0, 3)).toEqual(['[Content_Types].xml', '_rels/.rels', '3D/3dmodel.model']);
    expect(files.get('[Content_Types].xml')).toContain('3dmanufacturing-3dmodel+xml');
    expect(files.get('_rels/.rels')).toContain('/3D/3dmodel.model');
  });

  it('writes the mesh in millimetres with a build item pointing at it', () => {
    const model = unzip(exportThreeMf([triangle(null)]).data).get('3D/3dmodel.model')!;

    expect(model).toContain('unit="millimeter"');
    expect(model).toContain('<vertex x="10" y="0" z="0"/>');
    // The mesh is a volume of the object the build places
    expect(model).toMatch(/<object id="(\d+)"[^>]*>[\s\S]*<component objectid="\1"\/>[\s\S]*<build><item objectid="\d+"\/><\/build>/);
  });

  it('gives each corner its own colour index', () => {
    const model = unzip(exportThreeMf([
      triangle([[1, 0, 0], [0, 1, 0], [0, 0, 1]]),
    ]).data).get('3D/3dmodel.model')!;

    expect(model).toContain('<m:colorgroup');
    expect(model).toContain('<m:color color="#ff0000"/>');
    expect(model).toContain('<m:color color="#00ff00"/>');
    // Three different corners must be three different indices, or the gradient
    // the screen shows collapses to a flat face in the file.
    const face = model.match(/<triangle [^>]*p1="(\d+)" p2="(\d+)" p3="(\d+)"/)!;
    expect(new Set([face[1], face[2], face[3]]).size).toBe(3);
  });

  it('leaves an unpainted model with no filament stamps at all', () => {
    const result = exportThreeMf([triangle(null)]);
    const model = unzip(result.data).get('3D/3dmodel.model')!;

    expect(model).not.toContain('paint_color');
    expect(result.palette).toHaveLength(1);
    expect(result.palette[0].extruder).toBe(1);
  });

  it('makes the commonest colour the default filament and stamps the rest', () => {
    // Three grey faces and one red one: grey is the body, red is the mark.
    const grey = [[0.5, 0.5, 0.5], [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]];
    const red = [[1, 0, 0], [1, 0, 0], [1, 0, 0]];
    const quadTris = (n: number) =>
      new Float32Array(Array.from({ length: n }, (_, t) => [t * 10, 0, 0, t * 10 + 5, 0, 0, t * 10, 5, 0]).flat());
    const mesh: ThreeMfMesh = {
      name: 'die',
      positions: quadTris(4),
      indices: new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
      colors: new Float32Array([...grey, ...grey, ...grey, ...red].flat()),
      baseColor: [0.5, 0.5, 0.5],
    };

    const result = exportThreeMf([mesh]);
    const model = unzip(result.data).get('3D/3dmodel.model')!;

    expect(result.palette[0].hex).toBe(linearToSrgbHex([0.5, 0.5, 0.5]));
    expect(result.palette[0].triangles).toBe(3);
    expect(result.palette[1].hex).toBe('#ff0000');
    // Exactly one triangle carries a stamp, filament 2, in both vendors' spelling.
    expect(model.match(/paint_color="8"/g)).toHaveLength(1);
    expect(model.match(/slic3rpe:mmu_segmentation="8"/g)).toHaveLength(1);
  });

  it('snaps colours past the machine\'s filament count onto the ones that fit', () => {
    const face = (c: number[]) => [c, c, c];
    const quadTris = (n: number) =>
      new Float32Array(Array.from({ length: n }, (_, t) => [t * 10, 0, 0, t * 10 + 5, 0, 0, t * 10, 5, 0]).flat());
    const mesh: ThreeMfMesh = {
      name: 'many',
      positions: quadTris(5),
      indices: new Uint32Array(Array.from({ length: 15 }, (_, i) => i)),
      colors: new Float32Array([
        ...face([0.5, 0.5, 0.5]),
        ...face([1, 0, 0]),
        ...face([0, 1, 0]),
        ...face([0, 0, 1]),
        ...face([0.98, 0.02, 0.02]),  // nearly the red above
      ].flat()),
      baseColor: [0.5, 0.5, 0.5],
    };

    const result = exportThreeMf([mesh], { maxExtruders: 2 });

    expect(result.palette).toHaveLength(2);
    // Everything is accounted for — nothing is silently dropped from the file.
    expect(result.palette.reduce((sum, p) => sum + p.triangles, 0)).toBe(5);
    expect(result.triangles).toBe(5);
  });

  it('handles a non-indexed mesh, which is what an unwelded export is', () => {
    const model = unzip(exportThreeMf([{
      name: 'loose',
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      indices: null,
      colors: null,
      baseColor: [1, 1, 1],
    }]).data).get('3D/3dmodel.model')!;

    expect(model).toContain('<triangle v1="0" v2="1" v3="2"');
  });

  it('escapes a name that would otherwise break the XML', () => {
    const mesh = triangle(null);
    mesh.name = 'lid & <body>';
    const model = unzip(exportThreeMf([mesh]).data).get('3D/3dmodel.model')!;

    expect(model).toContain('name="lid &amp; &lt;body&gt;"');
  });
});

describe('what a slicer treats as one object', () => {
  /** A box's corners as a triangle soup, `tris` triangles long: enough for the bounds. */
  const box = (name: string, min: number[], max: number[], baseColor: number[], tris = 2): ThreeMfMesh => {
    const positions: number[] = [];
    for (let i = 0; i < tris; i++) positions.push(...min, ...max, max[0], min[1], max[2]);
    return { name, positions, indices: null, colors: null, baseColor };
  };
  const WOOD = [0.7, 0.45, 0.2];
  const CREAM = [0.9, 0.85, 0.65];
  const objects = (config: string) => [...config.matchAll(/<object id="\d+">[\s\S]*?<\/object>/g)].map((m) => ({
    parts: [...m[0].matchAll(/<part id="\d+"[^>]*>\s*<metadata key="name" value="([^"]*)"\/>\s*<metadata key="extruder" value="(\d+)"/g)]
      .map((p) => [p[1], Number(p[2])]),
  }));

  it('keeps a liner where it sits in its shell, and the two halves of a mold apart', () => {
    // Two objects dropped to the bed apart put the liner 7 mm down, through the shell's floor.
    const { data } = exportThreeMf([
      box('cavity shell', [-62, -30, 0], [-3, 30, 26], WOOD),
      box('cavity liner', [-53, -21, 7.3], [-12, 21, 26], CREAM, 3),
      box('lid shell', [3, -30, 0], [62, 30, 11.5], WOOD),
      box('lid liner', [12, -21, 3.8], [53, 21, 7.5], CREAM, 3),
    ]);
    const files = unzip(data);

    expect(files.get('3D/3dmodel.model')!.match(/<item /g)).toHaveLength(2);
    expect(objects(files.get('Metadata/model_settings.config')!).map((o) => o.parts)).toEqual([
      [['cavity shell', 1], ['cavity liner', 2]],
      [['lid shell', 1], ['lid liner', 2]],
    ]);
  });

  it('holds together what overlaps only through a third part', () => {
    const { data } = exportThreeMf([
      box('a', [0, 0, 0], [10, 10, 5], WOOD),
      box('b', [5, 0, 0], [15, 10, 5], WOOD),
      box('c', [12, 0, 0], [20, 10, 5], WOOD),
    ]);
    expect(unzip(data).get('3D/3dmodel.model')!.match(/<item /g)).toHaveLength(1);
  });

  it('leaves parts side by side, even touching, as objects to arrange', () => {
    const { data } = exportThreeMf([
      box('a', [0, 0, 0], [10, 10, 5], WOOD),
      box('b', [10, 0, 0], [20, 10, 5], CREAM, 5),
      box('c', [30, 0, 0], [40, 10, 5], WOOD),
    ]);
    const files = unzip(data);
    expect(files.get('3D/3dmodel.model')!.match(/<item /g)).toHaveLength(3);
    // Nothing nested, so the commonest colour is filament 1 as ever.
    expect(objects(files.get('Metadata/model_settings.config')!)[1].parts).toEqual([['b', 1]]);
  });

  it('prints a body marked apart as its own object where it stands on another', () => {
    const pattern = box('pattern', [0, 0, 0], [40, 20, 10], WOOD);
    const pin = box('pin', [5, 5, 10], [11, 11, 50], WOOD);
    const together = exportThreeMf([pattern, pin]);
    expect(unzip(together.data).get('3D/3dmodel.model')!.match(/<item /g)).toHaveLength(1);
    const apart = exportThreeMf([pattern, { ...pin, apart: true }]);
    expect(unzip(apart.data).get('3D/3dmodel.model')!.match(/<item /g)).toHaveLength(2);
  });
});

describe('shared-vertex welding, degenerate/empty guards, and slicer assembly metadata', () => {
  /** Closed outward-wound cube as an unindexed 12-triangle soup (36 raw vertices). */
  function cubeSoup([x0, y0, z0]: number[], [x1, y1, z1]: number[], jitter = 0): Float32Array {
    const c = [
      [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
      [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
    ];
    const faces = [
      [0, 2, 1], [0, 3, 2],
      [4, 5, 6], [4, 6, 7],
      [0, 1, 5], [0, 5, 4],
      [1, 2, 6], [1, 6, 5],
      [2, 3, 7], [2, 7, 6],
      [3, 0, 4], [3, 4, 7],
    ];
    const out: number[] = [];
    faces.forEach((f, fi) => {
      for (const vi of f) {
        // Tiny sub-0.01 µm noise that rounds to the same 1e-4 mm vertex.
        const eps = jitter ? ((fi % 2 === 0 ? 1 : -1) * jitter) : 0;
        out.push(c[vi][0] + eps, c[vi][1] - eps, c[vi][2] + eps);
      }
    });
    return new Float32Array(out);
  }

  it('welds identical rounded vertices on a non-indexed closed cube into a shared-vertex manifold (vertices < triangles)', () => {
    const soup = cubeSoup([0, 0, 0], [20, 20, 20], 1e-6);
    const result = exportThreeMf([{
      name: 'cube',
      positions: soup,
      indices: null,
      colors: null,
      baseColor: [0.6, 0.6, 0.6],
    }]);
    expect(result.triangles).toBe(12);
    const model = unzip(result.data).get('3D/3dmodel.model')!;
    const verts = [...model.matchAll(/<vertex /g)];
    const tris = [...model.matchAll(/<triangle v1="(\d+)" v2="(\d+)" v3="(\d+)"/g)];
    expect(verts).toHaveLength(8);
    expect(tris).toHaveLength(12);
    expect(verts.length).toBeLessThan(tris.length);

    // Every directed edge (u -> v) on the closed cube has its twin (v -> u).
    const directed = new Set<string>();
    for (const m of tris) {
      const [a, b, c] = [+m[1], +m[2], +m[3]];
      expect(a).not.toBe(b);
      expect(b).not.toBe(c);
      expect(c).not.toBe(a);
      directed.add(`${a}->${b}`);
      directed.add(`${b}->${c}`);
      directed.add(`${c}->${a}`);
    }
    expect(directed.size).toBe(36);
    for (const edge of directed) {
      const [u, v] = edge.split('->');
      expect(directed.has(`${v}->${u}`)).toBe(true);
    }
  });

  it('filters out duplicate-vertex and collinear zero-area triangles and guards empty meshes', () => {
    const empty = exportThreeMf([
      { name: 'empty', positions: new Float32Array(0), indices: null, colors: null, baseColor: [0.5, 0.5, 0.5] },
      { name: 'collinear', positions: new Float32Array([0, 0, 0, 5, 0, 0, 10, 0, 0]), indices: null, colors: null, baseColor: [0.5, 0.5, 0.5] },
      { name: 'collapsed', positions: new Float32Array([1, 1, 1, 1 + 1e-6, 1, 1, 2, 3, 4]), indices: null, colors: null, baseColor: [0.5, 0.5, 0.5] },
    ]);
    expect(empty.triangles).toBe(0);
    expect(empty.palette).toEqual([]);
    const emptyModel = unzip(empty.data).get('3D/3dmodel.model')!;
    expect(emptyModel).not.toContain('<m:colorgroup');
    expect(emptyModel).not.toContain('pindex="0"');
    expect(emptyModel).toContain('<build></build>');

    // Mixed degenerate + valid triangles inside one mesh keeps only the valid face.
    const mixedPositions = new Float32Array([
      0, 0, 0, 0, 0, 0, 5, 5, 0,         // duplicate vertex
      0, 0, 0, 2, 2, 2, 4, 4, 4,         // collinear
      0, 0, 0, 10, 0, 0, 0, 10, 0,       // valid triangle
    ]);
    const mixed = exportThreeMf([{ name: 'mixed', positions: mixedPositions, indices: null, colors: null, baseColor: [0.8, 0.2, 0.2] }]);
    expect(mixed.triangles).toBe(1);
    const mixedModel = unzip(mixed.data).get('3D/3dmodel.model')!;
    expect(mixedModel.match(/<vertex /g)).toHaveLength(3);
    expect(mixedModel.match(/<triangle /g)).toHaveLength(1);
  });

  it('emits BambuStudio:3mfVersion and aligns Slic3r_PE_model.config object IDs and volume ranges with build items', () => {
    const shell = cubeSoup([0, 0, 0], [40, 40, 25]);
    const liner = cubeSoup([5, 5, 7.3], [35, 35, 25]);
    const res = exportThreeMf([
      { name: 'Bottom shell', positions: shell, indices: null, colors: null, baseColor: [0.7, 0.45, 0.2], object: 'half_bottom', objectName: 'Bottom' },
      { name: 'Bottom liner', positions: liner, indices: null, colors: null, baseColor: [0.9, 0.85, 0.65], object: 'half_bottom', objectName: 'Bottom' },
    ]);
    const files = unzip(res.data);
    const model = files.get('3D/3dmodel.model')!;
    const bambu = files.get('Metadata/model_settings.config')!;
    const prusa = files.get('Metadata/Slic3r_PE_model.config')!;

    expect(model).toContain('<metadata name="BambuStudio:3mfVersion">1</metadata>');

    const buildIds = [...model.matchAll(/<item objectid="(\d+)"\/>/g)].map((m) => m[1]);
    expect(buildIds).toHaveLength(1);
    const assemblyId = buildIds[0];

    // Both Bambu and PrusaSlicer configs key <object id="..."> by the <build><item> assemblyId.
    expect([...bambu.matchAll(/<object id="(\d+)">/g)].map((m) => m[1])).toEqual([assemblyId]);
    expect([...prusa.matchAll(/<object id="(\d+)" instances_count="1">/g)].map((m) => m[1])).toEqual([assemblyId]);
    expect(prusa).toMatch(
      new RegExp(
        `<object id="${assemblyId}" instances_count="1">[\\s\\S]*?` +
        `<volume firstid="0" lastid="11">[\\s\\S]*?key="extruder" value="1"[\\s\\S]*?` +
        `<volume firstid="12" lastid="23">[\\s\\S]*?key="extruder" value="2"`,
      ),
    );

    // exportThreeMfAssemblies follows the exact same contract.
    const tetra = {
      positions: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10]),
      indices: new Uint32Array([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]),
    };
    const asmRes = exportThreeMfAssemblies([
      { name: 'Cavity half', parts: [{ name: 'Cavity shell', extruder: 1, ...tetra }, { name: 'Cavity liner', extruder: 2, ...tetra }] },
    ]);
    const asmFiles = unzip(asmRes.data);
    const asmModel = asmFiles.get('3D/3dmodel.model')!;
    const asmPrusa = asmFiles.get('Metadata/Slic3r_PE_model.config')!;
    expect(asmModel).toContain('<metadata name="BambuStudio:3mfVersion">1</metadata>');
    expect(asmModel).toContain('<item objectid="3"/>');
    expect([...asmPrusa.matchAll(/<object id="(\d+)" instances_count="1">/g)].map((m) => m[1])).toEqual(['3']);
    expect(asmPrusa).toMatch(/<volume firstid="0" lastid="3">[\s\S]*?key="extruder" value="1"/);
    expect(asmPrusa).toMatch(/<volume firstid="4" lastid="7">[\s\S]*?key="extruder" value="2"/);
  });

  it('names viewport-exported meshes after human-readable node.name (and geom.name when multi-geom)', () => {
    const singleBody: SceneNode = {
      id: 'body_9f81a2',
      name: 'Mounting Bracket',
      type: 'body',
      pos: [0, 0, 0],
      geoms: [
        { name: 'box_1', type: 'box', size: [0.01, 0.01, 0.01] },
        { name: 'hole_1', type: 'cylinder', size: [0.002, 0.01], csg: 'difference' },
      ],
      joints: [],
      children: [],
    };
    expect(resolveExportMeshLabel(singleBody, singleBody.id, 'box_1', 'part_0')).toEqual({ name: 'Mounting Bracket' });

    const multiBody: SceneNode = {
      id: 'body_77c4e0',
      name: 'Gear Housing',
      type: 'body',
      pos: [0, 0, 0],
      geoms: [
        { name: 'shell', type: 'box', size: [0.02, 0.02, 0.01] },
        { name: 'bushing', type: 'cylinder', size: [0.005, 0.01] },
      ],
      joints: [],
      children: [],
    };
    expect(resolveExportMeshLabel(multiBody, multiBody.id, 'shell', 'part_0')).toEqual({
      name: 'Gear Housing (shell)',
      objectName: 'Gear Housing',
    });
    expect(resolveExportMeshLabel(multiBody, multiBody.id, 'bushing', 'part_1')).toEqual({
      name: 'Gear Housing (bushing)',
      objectName: 'Gear Housing',
    });

    const filtered = filterVisibleScene({ name: 'Demo', nodes: [singleBody, multiBody] }, new Set(['body_9f81a2']));
    expect(filtered.name).toBe('Demo');
    expect(filtered.nodes.map((n) => n.id)).toEqual(['body_77c4e0']);
  });

  it('cleans NaN/Infinity, collinear, and sub-0.1 µm collapsed triangles in exportThreeMfAssemblies', () => {
    const asmRes = exportThreeMfAssemblies([
      {
        name: 'Dirty Mold',
        parts: [
          {
            name: 'Shell',
            extruder: 1,
            positions: new Float32Array([
              // Valid triangle (vertices 0, 1, 2)
              0, 0, 0, 10, 0, 0, 0, 10, 0,
              // Sub-0.1 µm duplicate of vertex 0 (vertex 3) -> collapses with vertex 0
              1e-6, 0, 0,
              // Collinear midpoint (vertex 4)
              5, 0, 0,
              // Non-finite vertex (vertex 5)
              Number.NaN, 0, 0,
            ]),
            indices: new Uint32Array([
              0, 1, 2, // valid
              0, 3, 2, // collapses after 1e-4 mm quantization
              0, 4, 1, // collinear zero-area
              0, 1, 5, // NaN vertex
            ]),
          },
          {
            name: 'All Degenerate',
            extruder: 2,
            positions: new Float32Array([0, 0, 0, 5, 0, 0, 10, 0, 0]),
            indices: new Uint32Array([0, 1, 2]),
          },
        ],
      },
    ]);
    expect(asmRes.triangles).toBe(1);
    expect(asmRes.extruders).toEqual([1]);
    const files = unzip(asmRes.data);
    const model = files.get('3D/3dmodel.model')!;
    const prusa = files.get('Metadata/Slic3r_PE_model.config')!;
    expect(model).not.toContain('NaN');
    expect(model.match(/<vertex /g)).toHaveLength(3);
    expect(model.match(/<triangle /g)).toHaveLength(1);
    expect(prusa).toContain('<volume firstid="0" lastid="0">');
  });

  it('strips illegal XML 1.0 control chars and escapes single quotes in names', () => {
    const mesh = triangle(null);
    mesh.name = "Bob's\x00 \x07Part\x1F";
    const model = unzip(exportThreeMf([mesh]).data).get('3D/3dmodel.model')!;
    expect(model).toContain('name="Bob&apos;s Part"');
    // eslint-disable-next-line no-control-regex
    expect(model).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F]/);
  });

  it('assigns a 100%-vertex-painted mesh its dominant painted slot without wasting a slot on unused white baseColor', () => {
    const red = [[1, 0, 0], [1, 0, 0], [1, 0, 0]];
    const blue = [[0, 0, 1], [0, 0, 1], [0, 0, 1]];
    const quadTris = (n: number) =>
      new Float32Array(Array.from({ length: n }, (_, t) => [t * 10, 0, 0, t * 10 + 5, 0, 0, t * 10, 5, 0]).flat());
    const painted: ThreeMfMesh = {
      name: 'fully_painted',
      positions: quadTris(4),
      indices: new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
      // 3 red triangles, 1 blue triangle; Three.js painted material baseColor is white [1,1,1] with 0 white corners.
      colors: new Float32Array([...red, ...red, ...red, ...blue].flat()),
      baseColor: [1, 1, 1],
    };

    const result = exportThreeMf([painted]);
    expect(result.palette.map((p) => [p.hex, p.triangles])).toEqual([
      ['#ff0000', 3],
      ['#0000ff', 1],
    ]);
    const files = unzip(result.data);
    const model = files.get('3D/3dmodel.model')!;
    const bambu = files.get('Metadata/model_settings.config')!;
    // Volume extruder is slot 1 (red), so only the single blue triangle is stamped filament 2 ("8").
    expect(bambu).toMatch(/<part id="\d+"[\s\S]*?key="extruder" value="1"/);
    expect(model.match(/paint_color="8"/g)).toHaveLength(1);
  });

  it('handles required volume colors exceeding maxExtruders deterministically without dropping triangles', () => {
    const triAt = (x: number, baseColor: number[]): ThreeMfMesh => ({
      name: `p_${x}`,
      positions: new Float32Array([x, 0, 0, x + 5, 0, 0, x, 5, 0]),
      indices: new Uint32Array([0, 1, 2]),
      colors: null,
      baseColor,
    });
    const meshes = [
      triAt(0, [1, 0, 0]),
      triAt(20, [0, 1, 0]),
      triAt(40, [0, 0, 1]),
      triAt(60, [1, 1, 0]),
    ];
    const first = exportThreeMf(meshes, { maxExtruders: 2 });
    const again = exportThreeMf(meshes, { maxExtruders: 2 });
    expect(first.palette).toHaveLength(2);
    expect(first.palette.reduce((s, p) => s + p.triangles, 0)).toBe(4);
    expect(Array.from(first.data)).toEqual(Array.from(again.data));
  });

  it('preserves small high-contrast painted accents instead of spending slots on near-duplicate base shades', () => {
    const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    const hexToLinear = (hex: string): [number, number, number] => [
      srgbToLinear(parseInt(hex.slice(1, 3), 16) / 255),
      srgbToLinear(parseInt(hex.slice(3, 5), 16) / 255),
      srgbToLinear(parseInt(hex.slice(5, 7), 16) / 255),
    ];

    // 1000 triangles: 95% dark charcoal-slate across 4 shading buckets,
    // 4% bone-white, and 1% glowing amber eyes (#ff700d + #ffeb6b).
    const groups: [string, number][] = [
      ['#3d454f', 400],
      ['#505a66', 250],
      ['#636e7b', 200],
      ['#6c7886', 100],
      ['#e8e2d5', 40],
      ['#ff700d', 6],
      ['#ffeb6b', 4],
    ];
    const totalTris = groups.reduce((s, [, n]) => s + n, 0);
    const positions = new Float32Array(totalTris * 9);
    const colors = new Float32Array(totalTris * 9);
    let t = 0;
    for (const [hex, count] of groups) {
      const [r, g, b] = hexToLinear(hex);
      for (let k = 0; k < count; k++, t++) {
        const x = t * 2;
        positions.set([x, 0, 0, x + 1, 0, 0, x, 1, 0], t * 9);
        colors.set([r, g, b, r, g, b, r, g, b], t * 9);
      }
    }

    const figurine: ThreeMfMesh = {
      name: 'gargoyle',
      positions,
      indices: null,
      colors,
      baseColor: hexToLinear('#3d454f'),
    };

    // Quantized to 4 filaments: dominant charcoal-slate, bone-white, and both
    // vivid amber eye colours are kept (zero extra slots wasted on slate greys).
    const res4 = exportThreeMf([figurine], { maxExtruders: 4 });
    expect(res4.palette).toHaveLength(4);
    expect(res4.palette[0].hex).toBe('#3d454f');
    expect(res4.palette[0].triangles).toBe(950);
    expect(res4.palette.map((p) => p.hex)).toEqual(['#3d454f', '#e8e2d5', '#ff700d', '#ffeb6b']);
    expect(res4.palette.find((p) => p.hex === '#ff700d')?.triangles).toBe(6);
    expect(res4.palette.find((p) => p.hex === '#ffeb6b')?.triangles).toBe(4);
    expect(res4.palette.find((p) => p.hex === '#e8e2d5')?.triangles).toBe(40);

    // Quantized to 5 filaments: still preserves both amber accents + bone-white,
    // using only the 5th leftover slot for the most distinct slate highlight.
    const res5 = exportThreeMf([figurine], { maxExtruders: 5 });
    expect(res5.palette).toHaveLength(5);
    const hexes5 = new Set(res5.palette.map((p) => p.hex));
    expect(hexes5.has('#3d454f')).toBe(true);
    expect(hexes5.has('#e8e2d5')).toBe(true);
    expect(hexes5.has('#ff700d')).toBe(true);
    expect(hexes5.has('#ffeb6b')).toBe(true);

    // Determinism check: repeated export is byte-identical.
    const res4Again = exportThreeMf([figurine], { maxExtruders: 4 });
    expect(Array.from(res4.data)).toEqual(Array.from(res4Again.data));

    // Also works when 100%-vertex-painted (unused white baseColor with 0 white corners).
    const fullyPainted: ThreeMfMesh = { ...figurine, baseColor: [1, 1, 1] };
    const resPainted = exportThreeMf([fullyPainted], { maxExtruders: 4 });
    expect(resPainted.palette.map((p) => p.hex)).toEqual(['#3d454f', '#e8e2d5', '#ff700d', '#ffeb6b']);
    expect(resPainted.palette[0].extruder).toBe(1);
    expect(resPainted.palette[0].triangles).toBe(950);
  });

  it('rejects ZIP32 archives exceeding format limits with a RangeError', () => {
    const fakeHuge = { byteLength: 0x1_0000_0000 } as unknown as Uint8Array;
    expect(() => zipStore([{ path: 'huge.bin', data: fakeHuge }])).toThrow(RangeError);
  });

  it('preserves all distinct minority accents on a shaded green boa (95% green + 1% white + 0.5% black + 0.3% amber + 3% yellow + 0.2% grey)', () => {
    const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    const hexToLinear = (hex: string): [number, number, number] => [
      srgbToLinear(parseInt(hex.slice(1, 3), 16) / 255),
      srgbToLinear(parseInt(hex.slice(3, 5), 16) / 255),
      srgbToLinear(parseInt(hex.slice(5, 7), 16) / 255),
    ];

    // 2000 triangles: 95% across 6 shaded green tones, plus tiny high-contrast accents.
    const groups: [string, number][] = [
      ['#2d6a4f', 500],
      ['#367a5b', 450],
      ['#40916c', 400],
      ['#52b788', 300],
      ['#1b4332', 250],
      ['#f4d35e', 60],  // 3.0% yellow
      ['#ffffff', 20],  // 1.0% white
      ['#0e0c0c', 10],  // 0.5% black
      ['#d97706', 6],   // 0.3% amber
      ['#9ca3af', 4],   // 0.2% grey
    ];
    const totalTris = groups.reduce((s, [, n]) => s + n, 0);
    const positions = new Float32Array(totalTris * 9);
    const colors = new Float32Array(totalTris * 9);
    let t = 0;
    for (const [hex, count] of groups) {
      const [r, g, b] = hexToLinear(hex);
      for (let k = 0; k < count; k++, t++) {
        const x = t * 2;
        positions.set([x, 0, 0, x + 1, 0, 0, x, 1, 0], t * 9);
        colors.set([r, g, b, r, g, b, r, g, b], t * 9);
      }
    }

    const boa: ThreeMfMesh = {
      name: 'boa',
      positions,
      indices: null,
      colors,
      baseColor: [1, 1, 1], // 100%-vertex-painted mesh
    };

    const res = exportThreeMf([boa], { maxExtruders: 6 });
    expect(res.palette).toHaveLength(6);
    const hexes = new Set(res.palette.map((p) => p.hex));
    expect(hexes.has('#2d6a4f')).toBe(true); // dominant green
    expect(hexes.has('#f4d35e')).toBe(true); // yellow
    expect(hexes.has('#ffffff')).toBe(true); // white
    expect(hexes.has('#0e0c0c')).toBe(true); // black
    expect(hexes.has('#d97706')).toBe(true); // amber
    expect(hexes.has('#9ca3af')).toBe(true); // grey
  });

  it('keeps dark #0e0c0c eyes separate from dark brown fur in sRGB bucketing', () => {
    const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    const hexToLinear = (hex: string): [number, number, number] => [
      srgbToLinear(parseInt(hex.slice(1, 3), 16) / 255),
      srgbToLinear(parseInt(hex.slice(3, 5), 16) / 255),
      srgbToLinear(parseInt(hex.slice(5, 7), 16) / 255),
    ];

    const groups: [string, number][] = [
      ['#3b2416', 500], // dark brown fur
      ['#c2591a', 300], // fox orange
      ['#f5efe6', 180], // cream belly
      ['#0e0c0c', 6],   // tiny black eyes
    ];
    const totalTris = groups.reduce((s, [, n]) => s + n, 0);
    const positions = new Float32Array(totalTris * 9);
    const colors = new Float32Array(totalTris * 9);
    let t = 0;
    for (const [hex, count] of groups) {
      const [r, g, b] = hexToLinear(hex);
      for (let k = 0; k < count; k++, t++) {
        const x = t * 2;
        positions.set([x, 0, 0, x + 1, 0, 0, x, 1, 0], t * 9);
        colors.set([r, g, b, r, g, b, r, g, b], t * 9);
      }
    }

    const res = exportThreeMf([{
      name: 'fox',
      positions,
      indices: null,
      colors,
      baseColor: hexToLinear('#3b2416'),
    }], { maxExtruders: 4 });

    expect(res.palette).toHaveLength(4);
    expect(new Set(res.palette.map((p) => p.hex))).toEqual(new Set(['#3b2416', '#c2591a', '#f5efe6', '#0e0c0c']));
    expect(res.palette.find((p) => p.hex === '#0e0c0c')?.triangles).toBe(6);
  });

  it('distributes filament stops evenly across a continuous terracotta-to-cream gradient', () => {
    const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
    // Continuous 50-stop gradient from dark terracotta (#7c2d12) to warm cream (#f5ebd6),
    // heavily weighted toward the dark base (10× more triangles at the bottom).
    const stops = 50;
    const trisPerStop = Array.from({ length: stops }, (_, i) => (i < 15 ? 40 : 4));
    const totalTris = trisPerStop.reduce((a, b) => a + b, 0);
    const positions = new Float32Array(totalTris * 9);
    const colors = new Float32Array(totalTris * 9);
    let idx = 0;
    for (let s = 0; s < stops; s++) {
      const u = s / (stops - 1);
      const r = srgbToLinear(lerp(0x7c / 255, 0xf5 / 255, u));
      const g = srgbToLinear(lerp(0x2d / 255, 0xeb / 255, u));
      const b = srgbToLinear(lerp(0x12 / 255, 0xd6 / 255, u));
      for (let k = 0; k < trisPerStop[s]; k++, idx++) {
        const x = idx * 2;
        positions.set([x, 0, 0, x + 1, 0, 0, x, 1, 0], idx * 9);
        colors.set([r, g, b, r, g, b, r, g, b], idx * 9);
      }
    }

    const res = exportThreeMf([{
      name: 'planter',
      positions,
      indices: null,
      colors,
      baseColor: [1, 1, 1],
    }], { maxExtruders: 5 });

    expect(res.palette).toHaveLength(5);
    // Compute sRGB luminance (0..255) for each chosen stop and verify they span
    // the full gradient cleanly without bunching 3+ identical dark shades.
    const lums = res.palette.map((p) => {
      const r = parseInt(p.hex.slice(1, 3), 16);
      const g = parseInt(p.hex.slice(3, 5), 16);
      const b = parseInt(p.hex.slice(5, 7), 16);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }).sort((a, b) => a - b);
    expect(lums[0]).toBeLessThan(85);       // dark terracotta end covered
    expect(lums[4]).toBeGreaterThan(215);   // light cream end covered
    // Every consecutive pair of stops should be well-separated (>= 20 luminance units).
    for (let i = 1; i < lums.length; i++) {
      expect(lums[i] - lums[i - 1]).toBeGreaterThanOrEqual(20);
    }
  });

  it('supports an explicit palette override in exact slot order', () => {
    const res = exportThreeMf([
      triangle([[1, 0, 0], [1, 0, 0], [1, 0, 0]], [1, 0, 0]),
      triangle([[0, 0, 1], [0, 0, 1], [0, 0, 1]], [0, 0, 1]),
    ], { palette: ['#0000ff', '#ff0000', '#00ff00'] });

    expect(res.palette).toEqual([
      { hex: '#0000ff', extruder: 1, triangles: 1 },
      { hex: '#ff0000', extruder: 2, triangles: 1 },
      { hex: '#00ff00', extruder: 3, triangles: 0 },
    ]);
  });

  it('writes DEFLATE-compressed (method 8) 3MF ZIPs readable by fflate and Node zlib', () => {
    // Build a 1000-triangle mesh so the XML is large enough to compress strongly.
    const triCount = 1000;
    const positions = new Float32Array(triCount * 9);
    for (let t = 0; t < triCount; t++) {
      const x = t * 2;
      positions.set([x, 0, 0, x + 1, 0, 0, x, 1, 0], t * 9);
    }
    const res = exportThreeMf([{
      name: 'dense',
      positions,
      indices: null,
      colors: null,
      baseColor: [0.5, 0.5, 0.5],
    }]);

    // Standard fflate unzipSync must decode every part.
    const extracted = unzipSync(res.data) as Record<string, Uint8Array>;
    const rawModel = extracted['3D/3dmodel.model'];
    expect(rawModel.byteLength).toBeGreaterThan(50_000);
    // Compressed 3MF must be at least 3× smaller than the raw uncompressed model XML alone.
    expect(res.data.byteLength).toBeLessThan(rawModel.byteLength / 3);

    // Verify local header uses method 8 for 3D/3dmodel.model and Node's zlib.inflateRawSync decodes it identically.
    const view = new DataView(res.data.buffer, res.data.byteOffset, res.data.byteLength);
    let offset = 0;
    let foundDeflatedModel = false;
    while (offset + 4 <= res.data.length && view.getUint32(offset, true) === 0x04034b50) {
      const method = view.getUint16(offset + 8, true);
      const compSize = view.getUint32(offset + 18, true);
      const uncompSize = view.getUint32(offset + 22, true);
      const nameLen = view.getUint16(offset + 26, true);
      const extraLen = view.getUint16(offset + 28, true);
      const name = new TextDecoder().decode(res.data.subarray(offset + 30, offset + 30 + nameLen));
      const payload = res.data.subarray(offset + 30 + nameLen + extraLen, offset + 30 + nameLen + extraLen + compSize);
      if (name === '3D/3dmodel.model') {
        expect(method).toBe(8);
        const inflatedByNode = inflateRawSync(payload);
        expect(inflatedByNode.byteLength).toBe(uncompSize);
        expect(crc32(inflatedByNode)).toBe(view.getUint32(offset + 14, true));
        foundDeflatedModel = true;
      }
      offset += 30 + nameLen + extraLen + compSize;
    }
    expect(foundDeflatedModel).toBe(true);

    // zipDeflate is also deterministic byte-for-byte.
    const a = zipDeflate([{ path: 'model.xml', data: rawModel }]);
    const b = zipDeflate([{ path: 'model.xml', data: rawModel }]);
    expect(Array.from(a)).toEqual(Array.from(b));
  });
});

describe('viewport export traversal, mirror winding, and Z=0 build plate placement', () => {
  function signedVolume(geo: THREE.BufferGeometry): number {
    const pos = geo.getAttribute('position') as THREE.BufferAttribute;
    const idx = geo.getIndex();
    const triCount = idx ? idx.count / 3 : pos.count / 3;
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), cross = new THREE.Vector3();
    let vol = 0;
    for (let t = 0; t < triCount; t++) {
      const i0 = idx ? idx.getX(t * 3) : t * 3;
      const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
      a.fromBufferAttribute(pos, i0);
      b.fromBufferAttribute(pos, i1);
      c.fromBufferAttribute(pos, i2);
      vol += a.dot(cross.crossVectors(b, c)) / 6;
    }
    return vol;
  }

  it('excludes WaterSurface / PulleyRopeMarkers (skipExport) and overlays, preserves outward winding on mirrored meshes, and rests on Z = 0', () => {
    const scene = new THREE.Scene();

    // Real body floating at Y = 0.5 m (Three.js Y-up), with negative X mirror scale!
    const bodyGroup = new THREE.Group();
    bodyGroup.name = 'part_1';
    const boxMesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.02, 0.04, 0.01),
      new THREE.MeshStandardMaterial({ color: '#cccccc' }),
    );
    boxMesh.position.set(0.1, 0.5, 0.2);
    boxMesh.scale.set(-1, 1, 1); // negative determinant reflection!
    bodyGroup.add(boxMesh);
    scene.add(bodyGroup);

    // WaterSurface-like 12 m x 12 m plane inside a skipExport group
    const waterGroup = new THREE.Group();
    waterGroup.userData = { skipExport: true, isOverlay: true };
    const waterPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(12, 12),
      new THREE.MeshPhysicalMaterial({ color: '#38bdf8', transparent: true, opacity: 0.25 }),
    );
    waterGroup.add(waterPlane);
    scene.add(waterGroup);

    // PulleyRopeMarkers-like torus inside a skipExport group
    const markerGroup = new THREE.Group();
    markerGroup.userData = { skipExport: true };
    markerGroup.add(new THREE.Mesh(
      new THREE.TorusGeometry(0.04, 0.008, 8, 24),
      new THREE.MeshStandardMaterial({ color: '#10b981' }),
    ));
    scene.add(markerGroup);

    // DFM overlay group tagged isOverlay
    const overlayGroup = new THREE.Group();
    overlayGroup.userData = { isOverlay: true };
    overlayGroup.add(new THREE.Mesh(
      new THREE.SphereGeometry(0.05),
      new THREE.MeshStandardMaterial({ color: '#ff0000' }),
    ));
    scene.add(overlayGroup);

    const nodesById = new Map<string, SceneNode>([
      ['part_1', { id: 'part_1', name: 'Mirrored Block', type: 'body', pos: [0, 0, 0], geoms: [], joints: [], children: [] }],
    ]);

    const { exportGroup, bbox, longestPartDim } = collectExportGroup(scene, {
      nodesById,
      bought: new Set(),
      hidden: new Set(),
    });

    // Only the real part is exported; the 12 m water plane did NOT corrupt longestPartDim!
    expect(exportGroup.children).toHaveLength(1);
    expect(exportGroup.children[0].name).toBe('Mirrored Block');
    expect(longestPartDim).toBeCloseTo(0.04, 6);

    // Mirrored mesh must still have positive signed volume (outward winding).
    const bakedMesh = exportGroup.children[0] as THREE.Mesh;
    expect(signedVolume(bakedMesh.geometry)).toBeGreaterThan(0);

    // Apply placement at true size (1000 mm/m): X/Y centered at 0, Z resting squarely on Z = 0!
    applyExportPlacement(exportGroup, bbox, 1000);
    const outBox = new THREE.Box3().setFromBufferAttribute(
      bakedMesh.geometry.getAttribute('position') as THREE.BufferAttribute,
    );
    expect((outBox.min.x + outBox.max.x) / 2).toBeCloseTo(0, 4);
    expect((outBox.min.y + outBox.max.y) / 2).toBeCloseTo(0, 4);
    expect(outBox.min.z).toBeCloseTo(0, 4);
    expect(outBox.max.z).toBeCloseTo(40, 3);
    expect(signedVolume(bakedMesh.geometry)).toBeGreaterThan(0);
  });
});
