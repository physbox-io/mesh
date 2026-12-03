import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { ClothEdge, ClothSpec, GarmentDraft } from '../src/types/cloth';
import type { SceneNode } from '../src/types/scene';
import { bodyLandmarks } from '../src/utils/cloth/bodyForm';
import { clothModel } from '../src/utils/cloth/clothModel';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothFromMcp, clothToMcp } from '../src/utils/cloth/clothUnits';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import { detachPieces } from '../src/utils/cloth/garmentDetach';
import { collectClothNodes, exportClothPatternUnfold } from '../src/utils/cloth/patternExport';
import { buildClothTrims, placeClothTrims } from '../src/components/scene/clothTrims';
import { clothCrossings } from './clothIntersections';

const I = new THREE.Matrix4();

const TARTAN_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">',
  '<rect width="64" height="64" fill="#991b1b"/>',
  '<rect x="0" y="24" width="64" height="10" fill="#111827" opacity="0.75"/>',
  '<rect x="24" y="0" width="10" height="64" fill="#111827" opacity="0.75"/>',
  '<line x1="0" y1="8" x2="64" y2="8" stroke="#facc15" stroke-width="2"/>',
  '<line x1="8" y1="0" x2="8" y2="64" stroke="#facc15" stroke-width="2"/>',
  '</svg>',
].join('');

function crossings(m: ReturnType<typeof clothModel>): number {
  const piece: string[] = [];
  for (const gr of m.groups) for (const p of gr.particles) piece[p] = gr.name;
  return clothCrossings(m.x0, m.tris, m.stitches, (i) => piece[i] ?? '').length;
}

describe('Generic garment & 3D surface-piece generality (punk outfit & seam-crossing add-ons)', () => {
  it('places belt loops and appliqué motifs cleanly across centre (x=0), side, and princess seams for odd/even counts and custom heights', () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const L = bodyLandmarks(form.bodyForm!);

    for (const loops of [1, 3, 4, 5, 6]) {
      const node = garmentNode('trousers', 'trousers', {
        garment: 'trousers',
        beltLoops: loops,
        belt: { width: 0.034, at: { z: 'waist', dz: -0.04 } },
        motifs: [
          // Dead-centre across the x = 0 centre-back seam with no panel restriction (`on` unset):
          { name: 'backStar', kind: 'star', at: { z: 'hip', dz: 0.04, x: 0, back: true }, size: 0.08 },
        ],
      }, form);

      expect(clothSpecProblems(node.cloth)).toEqual([]);
      const m = clothModel(node, I, [form, node]);
      expect(m.warnings ?? []).toEqual([]);

      const beltG = m.groups.find((gr) => gr.name.endsWith('__belt'))!;
      const beltZs = beltG.particles.map((p) => m.x0[3 * p + 2]);
      const beltMidZ = 0.5 * (Math.min(...beltZs) + Math.max(...beltZs));

      const loopGroups = m.groups.filter((gr) => /__beltLoop_\d+$/.test(gr.name));
      expect(loopGroups).toHaveLength(loops);
      for (const lg of loopGroups) {
        const zs = lg.particles.map((p) => m.x0[3 * p + 2]);
        const loopMidZ = 0.5 * (Math.min(...zs) + Math.max(...zs));
        // Every belt loop (including loop 1 straddling x = 0 on odd counts!) stays centred at the belt's Z height within 6 mm!
        expect(Math.abs(loopMidZ - beltMidZ)).toBeLessThan(0.0065);
      }

      // Odd loop count places beltLoop_1 directly on x = 0 across the centre-back seam without sliding sideways!
      if (loops % 2 === 1) {
        const loop1 = m.groups.find((gr) => gr.name.endsWith('__beltLoop_1'))!;
        const xs = loop1.particles.map((p) => m.x0[3 * p]);
        const meanX = xs.reduce((a, b) => a + b, 0) / xs.length;
        expect(Math.abs(meanX)).toBeLessThan(0.004);
      }

      // Centre-back motif stays dead-centre at x = 0 across backL/backR!
      const starG = m.groups.find((gr) => gr.name.endsWith('__backStar'))!;
      expect(starG).toBeDefined();
      const starMeanX = starG.particles.reduce((acc, p) => acc + m.x0[3 * p], 0) / starG.particles.length;
      const starMeanZ = starG.particles.reduce((acc, p) => acc + m.x0[3 * p + 2], 0) / starG.particles.length;
      expect(Math.abs(starMeanX)).toBeLessThan(0.004);
      expect(Math.abs(starMeanZ - (L.hipZ + 0.04))).toBeLessThan(0.015);
    }

    // Detaching a centre-back motif converts it into an ordinary editable GarmentAttachment!
    const withMotif = garmentNode('j', 'j', {
      garment: 'trousers',
      motifs: [{ name: 'crest', kind: 'crest', at: { z: 'hip', x: 0, back: true }, size: 0.07 }],
    }, form);
    const mMotif = clothModel(withMotif, I, [form, withMotif]);
    const det = detachPieces(withMotif.cloth!.garment!, mMotif, 'j', 'motifs.0', (p) => p, form.bodyForm!);
    expect(det.draft.motifs).toBeUndefined();
    expect(det.draft.attached?.some((a) => a.name === 'crest')).toBe(true);
    expect(clothSpecProblems({ garment: det.draft })).toEqual([]);
  });

  it('builds a full 4-piece punk outfit declaratively (mohawk spiky hat, knee-ripped jeans, safety-pinned bias tartan body wrap, studded split-tail leather waistcoat)', () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const L = bodyLandmarks(form.bodyForm!);

    // 1. Mohawk spiky hat: 6-gore leather skullcap with a sagittal crown line carrying 55 mm metallic spikes.
    const hatDraft: GarmentDraft = {
      garment: 'hat',
      material: 'leather',
      rgba: [0.08, 0.08, 0.1, 1],
      from: 0.68,
      gores: 6,
      pressed: true,
      curves: [
        {
          name: 'mohawkCrest',
          kind: 'line',
          points: [
            { limb: 'head', along: 0.72, face: [0, -1, 0] },
            { limb: 'head', along: 0.9, face: [0, -0.5, 1] },
            { limb: 'head', along: 'apex' },
            { limb: 'head', along: 0.88, face: [0, 0.6, 1] },
            { limb: 'head', along: 0.7, face: [0, 1, 0] },
          ],
        },
      ],
      trims: [
        { kind: 'spike', along: 'mohawkCrest', spacing: 0.032, size: 0.014, height: 0.055, rgba: [0.88, 0.9, 0.94, 1] },
        { kind: 'stud', along: 'top', spacing: 0.025, size: 0.008 },
      ],
    };
    const hat = garmentNode('mohawkHat', 'mohawkHat', hatDraft, form, 1);

    // 2. Jeans with ripped holes in both knees (closed `cut` curves mirrored across x = 0) + 5 belt loops + studded belt.
    const kneeSlash: [number, number, number][] = [
      [0.09, -0.09, 0.49],
      [0.14, -0.08, 0.485],
      [0.14, -0.08, 0.455],
      [0.09, -0.09, 0.45],
    ];
    const jeansDraft: GarmentDraft = {
      garment: 'trousers',
      material: 'denim',
      rgba: [0.14, 0.2, 0.34, 1],
      flare: 0.78,
      pockets: [{ panel: 'back', at: [0.5, 0.8] }],
      beltLoops: 5,
      belt: { width: 0.036, material: 'leather', rgba: [0.08, 0.08, 0.09, 1] },
      curves: [
        { name: 'kneeRip', kind: 'cut', points: kneeSlash, closed: true, mirror: true },
      ],
    };
    const jeans = garmentNode('rippedJeans', 'rippedJeans', jeansDraft, form, 0);

    // 3. Tight bias-cut tartan body wrap fastened along the side overlap by safety pins.
    const wrapW = 0.94, wrapH = 0.38;
    const wrapEdges: ClothEdge[] = [
      { id: 'bottom', pts: [[0, -wrapH / 2], [wrapW, -wrapH / 2]] },
      { id: 'right', pts: [[wrapW, -wrapH / 2], [wrapW, wrapH / 2]] },
      { id: 'top', pts: [[wrapW, wrapH / 2], [0, wrapH / 2]] },
      { id: 'left', pts: [[0, wrapH / 2], [0, -wrapH / 2]] },
    ];
    const bodyWrap: SceneNode = {
      id: 'tartanWrap',
      name: 'tartanWrap',
      pos: [0, 0, 0],
      cloth: {
        material: 'twill',
        grain: 45,
        layer: 1,
        spacing: 0.032,
        pattern: { svg: TARTAN_SVG, scale: 0.12, tile: true, angle: 45 },
        pieces: [
          {
            name: 'wrapSheet',
            edges: wrapEdges,
            rgba: [0.65, 0.12, 0.14, 1],
            placement: {
              kind: 'girth',
              fitTo: 'form',
              origin: [0, 0, 0.5 * (L.waistZ + L.bustZ)],
              facing: 'front',
              gap: 0.012,
              startU: -0.12,
            },
          },
        ],
        fasten: [-0.14, -0.05, 0.04, 0.13].map((v) => ({
          a: { piece: 'wrapSheet', at: [wrapW - 0.02, v] as [number, number] },
          b: { piece: 'wrapSheet', at: [0.08, v] as [number, number] },
          trim: { kind: 'safetyPin' as const, size: 0.032, rgba: [0.86, 0.88, 0.92, 1] },
        })),
      } satisfies ClothSpec,
    } as SceneNode;

    // 4. Sleeveless cutaway leather waistcoat with split swallowtails in back and cone studs.
    const waistcoatDraft: GarmentDraft = {
      garment: 'jacket',
      material: 'leather',
      rgba: [0.09, 0.09, 0.11, 1],
      sleeve: 0,
      armhole: 0.04,
      length: 0.14,
      lapels: { break: 0.22, width: 0.075, peak: 0.02 },
      edges: [
        // Cutaway front rising from waist, dropping into two long split tails at the back (t around 0.42 and 0.58) with a centre-back vent notch at t = 0.5:
        {
          along: 'hem',
          profile: {
            points: [
              [0, -0.04],
              [0.25, 0.0],
              [0.42, 0.28],
              [0.5, 0.08],
              [0.58, 0.28],
              [0.75, 0.0],
              [1, -0.04],
            ],
          },
        },
      ],
      trims: [
        { kind: 'stud', size: 0.009, scatter: { on: 'back', count: 24, seed: 3 } },
        { kind: 'spike', along: 'armhole', spacing: 0.035, size: 0.01, height: 0.024 },
      ],
    };
    const waistcoat = garmentNode('waistcoat', 'waistcoat', waistcoatDraft, form, 2);

    const nodes = [form, jeans, bodyWrap, waistcoat, hat];
    for (const n of nodes.slice(1)) {
      expect(clothSpecProblems(n.cloth), n.name).toEqual([]);
      // Round-trip through MCP mm/m unit table cleanly (including spike `height`!):
      const mcp = clothToMcp(n.cloth!);
      const back = clothFromMcp(mcp);
      expect(clothSpecProblems(back), `${n.name} round-trip`).toEqual([]);
    }
    expect((clothToMcp(hat.cloth!).garment!.trims![0] as { height?: number }).height).toBeCloseTo(55, 6);

    const mHat = clothModel(hat, I, nodes);
    const mJeans = clothModel(jeans, I, nodes);
    const mWrap = clothModel(bodyWrap, I, nodes);
    const mWaistcoat = clothModel(waistcoat, I, nodes);

    expect(mHat.warnings ?? []).toEqual([]);
    expect(mJeans.warnings ?? []).toEqual([]);
    expect(mWrap.warnings ?? []).toEqual([]);
    expect(mWaistcoat.warnings ?? []).toEqual([]);

    expect(crossings(mHat)).toBe(0);
    expect(crossings(mJeans)).toBe(0);
    expect(crossings(mWrap)).toBe(0);
    expect(crossings(mWaistcoat)).toBe(0);

    // Verify mohawk spike trims carry `height = 0.055` and scale normal axis (`sy = 0.055`) in Three.js InstancedMesh!
    const hatTrims = mHat.groups.flatMap((gr) => gr.trims ?? []).filter((t) => t.kind === 'spike');
    expect(hatTrims.length).toBeGreaterThanOrEqual(4);
    expect(hatTrims[0].height).toBeCloseTo(0.055, 6);
    const gWithSpike = mHat.groups.find((gr) => gr.trims?.some((t) => t.kind === 'spike'))!;
    const built = buildClothTrims({
      name: gWithSpike.name,
      vertadr: 0,
      vertnum: gWithSpike.particles.length,
      elems: gWithSpike.tris,
      rgba: gWithSpike.rgba,
      trims: gWithSpike.trims,
    });
    const pos = new Float32Array(gWithSpike.particles.length * 3);
    const nrm = new Float32Array(gWithSpike.particles.length * 3);
    gWithSpike.particles.forEach((p, li) => {
      pos[3 * li] = mHat.x0[3 * p];
      pos[3 * li + 1] = mHat.x0[3 * p + 1];
      pos[3 * li + 2] = mHat.x0[3 * p + 2];
      nrm[3 * li + 2] = 1;
    });
    expect(placeClothTrims(built, gWithSpike.name, pos, nrm, 0.001)).toBe(true);
    const spikeGroup = built.groups.find((g) => g.kind === 'spike')!;
    const mArr = spikeGroup.mesh.instanceMatrix.array as Float32Array;
    const normalColLen = Math.hypot(mArr[4], mArr[5], mArr[6]);
    const tangentColLen = Math.hypot(mArr[0], mArr[1], mArr[2]);
    expect(normalColLen).toBeCloseTo(0.055, 4);
    expect(tangentColLen).toBeCloseTo(0.014, 4);

    // Verify safety pins fasten the tartan wrap!
    const wrapPins = mWrap.groups.flatMap((gr) => gr.trims ?? []).filter((t) => t.kind === 'safetyPin');
    expect(wrapPins).toHaveLength(4);

    // Verify knee rips created interior cutout holes / open cut edges on both legs!
    expect(mJeans.lines?.some((l) => l.name === 'kneeRipL')).toBe(true);
    expect(mJeans.lines?.some((l) => l.name === 'kneeRipR')).toBe(true);

    // Verify pattern export & BOM includes bias tartan layout and hardware notions!
    const exported = exportClothPatternUnfold(collectClothNodes(nodes), nodes, undefined);
    expect(exported.ok).toBe(true);
    if (exported.ok) {
      expect(exported.pieces.length).toBeGreaterThanOrEqual(12);
      expect(exported.svg).toContain('spike');
      expect(exported.svg).toContain('safetyPin');
    }
  });
});
