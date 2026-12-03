import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { SceneNode } from '../src/types/scene';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import { cutCommands } from '../src/hooks/mcp/cutCommands';
import { useStore } from '../src/store/useStore';
import {
  collectClothNodes,
  cutLayoutSvg,
  DEFAULT_PATTERN_OPTIONS,
  exportClothPatternUnfold,
  fabricLayouts,
  patternLayoutOptions,
  patternTitle,
  piecesFromModel,
} from '../src/utils/cloth/patternExport';
import { layoutPattern, patternSvg, type PatternPiece } from '../src/utils/cloth/patternSvg';
import { bonedGownPreset, dressOnFormPreset, menswearPreset, skirtPreset, tailoredOutfitPreset } from '../src/presets/clothPresets';

const form = bodyFormNode('form', 'form', { figure: 'female' });
const dress = garmentNode('dress', 'dress', { garment: 'dress' }, form);

async function exportCut(msg: Record<string, unknown>, nodes: SceneNode[]) {
  const prev = useStore.getState().sceneGraph;
  useStore.setState({ sceneGraph: { ...prev, nodes } });
  try {
    return (await cutCommands.EXPORT_CUT(msg as never, { store: useStore.getState() } as never)) as Record<string, unknown>;
  } finally {
    useStore.setState({ sceneGraph: prev });
  }
}

describe('a garment on a built form unfolds as its sewing pattern', () => {
  it('the form is built, as a scene holds it', () => {
    expect(form.geoms.length).toBeGreaterThan(10);
  });

  for (const msg of [
    { kind: 'unfold' },
    { kind: 'unfold', masterId: 'dress' },
    { kind: 'unfold', sheetMode: 'soft_goods' },
  ]) {
    it(`${JSON.stringify(msg)}: the dress's pieces, at the editor's seam allowance`, async () => {
      const t0 = Date.now();
      const r = await exportCut(msg, [form, dress]);
      expect(r.ok).toBe(true);
      const s = r.summary as Record<string, unknown>;
      expect(s.mode).toBe('soft_goods');
      expect(s.pieceNames).toEqual(expect.arrayContaining(['front', 'back']));
      expect(s.seamAllowanceMm).toBe(DEFAULT_PATTERN_OPTIONS.seamAllowanceMm);
      // The mannequin was never unfolded (that took over ten minutes) nor named as left out.
      expect(Date.now() - t0).toBeLessThan(60_000);
      expect((r.warnings as string[]).join(' ')).not.toMatch(/form/);
    }, 120_000);
  }

  it('a rigid body beside the garment is left out, and said so', async () => {
    const box = { id: 'box', name: 'box', pos: [1, 0, 0], geoms: [{ type: 'box', size: [0.05, 0.05, 0.05] }], joints: [], children: [] } as unknown as SceneNode;
    const r = await exportCut({ kind: 'unfold' }, [form, dress, box]);
    expect(r.ok).toBe(true);
    expect((r.summary as Record<string, unknown>).mode).toBe('soft_goods');
    expect((r.warnings as string[]).some((w) => w.includes('box') && w.includes('left out'))).toBe(true);
  }, 120_000);

  it('an explicit papercraft mode still unfolds the rigid bodies', async () => {
    const box = { id: 'box', name: 'box', pos: [1, 0, 0], geoms: [{ type: 'box', size: [0.05, 0.05, 0.05] }], joints: [], children: [] } as unknown as SceneNode;
    const r = await exportCut({ kind: 'unfold', sheetMode: 'papercraft', masterId: 'box' }, [form, dress, box]);
    expect(r.ok).toBe(true);
    expect((r.summary as Record<string, unknown>).mode).toBe('papercraft');
  }, 120_000);
});

describe('off-grain piece rotation in fabricLayouts and cutLayoutSvg (alignGrain)', () => {
  it('rotates skirtPreset 45° bias godets onto the selvedge in fabricLayouts and cutLayoutSvg while keeping paper patternSvg upright', () => {
    const nodes = skirtPreset.nodes;
    const clothNodes = collectClothNodes(nodes);
    const skirtNode = clothNodes[0];
    const model = clothModel(skirtNode, new THREE.Matrix4(), nodes);
    const pieces = piecesFromModel(model, skirtNode.name || skirtNode.id, false);
    const baseOpts = patternLayoutOptions({ fold: false });

    // Standard paper layout (alignGrain unset): godets keep their 45° angled grain arrow.
    const paperLayout = layoutPattern(pieces, baseOpts);
    const paperGodets = paperLayout.pieces.filter((p) => p.name.startsWith('godet'));
    expect(paperGodets.length).toBe(2);
    for (const g of paperGodets) {
      expect(g.grain).toBeDefined();
      expect(g.grain!.angle).toBe(45);
      expect(Math.abs(g.grain!.x1 - g.grain!.x0)).toBeGreaterThan(15);
    }
    const paperSvg = patternSvg(pieces, 'skirt', baseOpts);
    expect(paperSvg).toContain('bias 45°');

    // Fabric roll layout (alignGrain: true via fabricLayouts & cutLayoutSvg):
    // 45° bias godets are rotated by -45° so their grain arrow runs vertically along the selvedge.
    const layouts = fabricLayouts(pieces, baseOpts, 1500);
    const silkLayout = layouts.find((l) => l.fabric === 'silkCharmeuse')!;
    expect(silkLayout).toBeDefined();
    const cutGodets = silkLayout.layout.pieces.filter((p) => p.name.startsWith('godet'));
    expect(cutGodets.length).toBe(2);
    for (let i = 0; i < cutGodets.length; i++) {
      const cg = cutGodets[i];
      const pg = paperGodets.find((p) => p.name === cg.name)!;
      expect(cg.grain).toBeDefined();
      expect(cg.grain!.angle).toBeUndefined();
      expect(Math.abs(cg.grain!.x1 - cg.grain!.x0)).toBeLessThan(1e-6);
      expect(Math.abs(cg.grain!.y1 - cg.grain!.y0)).toBeGreaterThan(20);
      // Rotating the 220 x 160 mm triangular godet by -45° changes its axis-aligned bounding box.
      expect(Math.abs(cg.h - pg.h)).toBeGreaterThan(20);
    }

    const cutSvg = cutLayoutSvg(pieces, layouts, 'skirt', baseOpts);
    expect(cutSvg.svg).toContain('single layer, grain along the selvedge');
    expect(cutSvg.svg).not.toContain('bias 45°');
  }, 120_000);

  it('rotates 90° cross-grain pieces (including holes, darts, marks, channels, notches, and seamLabels) and updates tooWide & yardage', () => {
    // 800 mm wide (u) by 120 mm tall (v) cross-grain piece (grain: 90).
    // Unrotated: w ~ 820 mm, h ~ 140 mm (too wide for 500 mm fabric).
    // Rotated by -90° onto selvedge: w ~ 140 mm, h ~ 820 mm (fits 500 mm fabric; takes ~840 mm length).
    const crossPiece: PatternPiece = {
      name: 'waistband',
      uv: [
        [0, 0],
        [0.8, 0],
        [0.8, 0.12],
        [0, 0.12],
        // Interior hole (4..7)
        [0.1, 0.04],
        [0.14, 0.04],
        [0.14, 0.08],
        [0.1, 0.08],
        // Fish-eye dart (8..11)
        [0.35, 0.06],
        [0.4, 0.045],
        [0.45, 0.06],
        [0.4, 0.075],
        // Mark & channel points (12..13)
        [0.6, 0.02],
        [0.6, 0.1],
      ],
      outline: [0, 1, 2, 3],
      holes: [[4, 5, 6, 7]],
      darts: [[8, 9, 10, 11]],
      marks: [{ kind: 'button', particle: 12, size: 0.014 }],
      lines: [[12, 13]],
      edges: [
        { line: 'waist', sewn: true, to: ['skirt'] },
        { line: 'endR', sewn: true, to: ['waistband'] },
        { line: 'topEdge' },
        { line: 'endL', sewn: true, to: ['waistband'] },
      ],
      strain95: 0,
      fabric: 'woven',
      grain: 90,
    };

    const opts = patternLayoutOptions({ seamAllowanceMm: 10, hemAllowanceMm: 10, fold: false });
    const unrotated = layoutPattern([crossPiece], { ...opts, widthMm: 500, marginMm: 10 });
    expect(unrotated.pieces[0].w).toBeGreaterThan(800);
    expect(unrotated.pieces[0].h).toBeLessThan(160);
    expect(unrotated.pieces[0].grain?.angle).toBe(90);
    // Unrotated long waist edge runs horizontally (angle 0).
    const unrotWaistLabel = unrotated.pieces[0].seamLabels.find((l) => l.text.startsWith('waist'))!;
    expect(Math.abs(unrotWaistLabel.angle)).toBeLessThan(1e-3);

    const [fl] = fabricLayouts([crossPiece], opts, 500);
    expect(fl.tooWide).toEqual([]);
    const rot = fl.layout.pieces[0];
    expect(rot.w).toBeLessThan(160);
    expect(rot.h).toBeGreaterThan(800);
    expect(fl.lengthMm).toBeGreaterThan(820);
    expect(fl.metres).toBeGreaterThanOrEqual(0.9);
    // Grain arrow is now vertical along selvedge with angle cleared.
    expect(rot.grain).toBeDefined();
    expect(rot.grain!.angle).toBeUndefined();
    expect(Math.abs(rot.grain!.x1 - rot.grain!.x0)).toBeLessThan(1e-6);
    expect(Math.abs(rot.grain!.y1 - rot.grain!.y0)).toBeGreaterThan(500);
    // Long waist edge label rotated to vertical (+/-90°).
    const rotWaistLabel = rot.seamLabels.find((l) => l.text.startsWith('waist'))!;
    expect(Math.abs(Math.abs(rotWaistLabel.angle) - 90)).toBeLessThan(1e-3);
    // Holes, darts, marks, channels, and notches all lie strictly inside the rotated piece bounds.
    expect(rot.holes?.length).toBe(1);
    expect(rot.darts.length).toBe(1);
    for (const dp of rot.darts[0].points) {
      expect(dp.x).toBeGreaterThan(rot.x);
      expect(dp.x).toBeLessThan(rot.x + rot.w);
      expect(dp.y).toBeGreaterThan(rot.y);
      expect(dp.y).toBeLessThan(rot.y + rot.h);
    }
    expect(rot.marks[0].x).toBeGreaterThan(rot.x);
    expect(rot.marks[0].x).toBeLessThan(rot.x + rot.w);
    expect(rot.marks[0].y).toBeGreaterThan(rot.y);
    expect(rot.marks[0].y).toBeLessThan(rot.y + rot.h);
    expect(rot.channels.length).toBe(1);
    expect(rot.notches.length).toBeGreaterThan(0);
  });
});

describe('patternTitle notions, boning, quilting, and blocking BOM notes', () => {
  it('emits cords, elastics, boning/rods, quilting batting, and steam-blocking / rigid stiffener notes', () => {
    const baseOpts = patternLayoutOptions();

    // 1. Boned gown + laced spencer: boning/rods + lacing cord.
    const bonedNodes = bonedGownPreset.nodes;
    const bonedTitle = patternTitle(collectClothNodes(bonedNodes), bonedNodes, [], baseOpts);
    expect(bonedTitle.some((l) => l.startsWith('Boning / rods:') && l.includes('princessL (spiralSteel)') && l.includes('hoop (plastic)'))).toBe(true);
    expect(bonedTitle.some((l) => l.startsWith('Notions \u2014 cords:') && l.includes('lacing along opening (4 pairs, bow)'))).toBe(true);

    // 2. Dress on form: waist tie cord with bow.
    const dressNodes = dressOnFormPreset.nodes;
    const dressTitle = patternTitle(collectClothNodes(dressNodes), dressNodes, [], baseOpts);
    expect(dressTitle.some((l) => l.startsWith('Notions \u2014 cords:') && l.includes('tie') && l.includes('bow'))).toBe(true);

    // 3. Tailored outfit: elastics along cuff and hem.
    const outfitNodes = tailoredOutfitPreset.nodes;
    const outfitTitle = patternTitle(collectClothNodes(outfitNodes), outfitNodes, [], baseOpts);
    expect(outfitTitle.some((l) => l.startsWith('Notions \u2014 elastics:') && l.includes('cuff') && l.includes('hem'))).toBe(true);

    // 4. Menswear quilted biker jacket: batting / wadding layer note.
    const mensNodes = menswearPreset.nodes;
    const mensTitle = patternTitle(collectClothNodes(mensNodes), mensNodes, [], baseOpts);
    expect(mensTitle.some((l) => l.startsWith('Quilting:') && l.includes('batting / wadding layer required'))).toBe(true);

    // 5. Steam-blocked crown (pressed: true) and rigid visor insert (young >= 1e8), plus explicit length elastic & hoopSteel rod.
    const capForm = bodyFormNode('form', 'form', { figure: 'male' });
    const capNode = garmentNode(
      'cap',
      'cap',
      {
        garment: 'hat',
        pressed: true,
        elastics: [{ along: 'top', length: 0.54 }],
        rods: [{ along: 'top', kind: 'hoopSteel' }, { along: 'seam1', kind: 'flatSteel' }],
        attached: [
          {
            name: 'peak',
            along: 'top',
            span: [0.85, 0.15],
            outline: [[0, 0], [0.18, 0], [0.15, 0.07], [0.03, 0.07]],
            materialOverrides: { young: 2e8 },
          },
        ],
      },
      capForm,
    );
    const capTitle = patternTitle([capNode], [capForm, capNode], [], baseOpts);
    expect(capTitle).toContain('Shaping: steam-blocked / rigid stiffener insert required where marked');
    expect(capTitle.some((l) => l.startsWith('Notions \u2014 elastics:') && l.includes('top (540 mm)'))).toBe(true);
    expect(capTitle.some((l) => l.startsWith('Boning / rods:') && l.includes('top (hoopSteel)') && l.includes('seam1 (flatSteel)'))).toBe(true);

    // Also verifies exportClothPatternUnfold embeds these BOM lines into the exported SVG titleBlock.
    const unfolded = exportClothPatternUnfold([capNode], [capForm, capNode], undefined);
    expect(unfolded.ok).toBe(true);
    if (unfolded.ok) {
      expect(unfolded.svg).toContain('Shaping: steam-blocked / rigid stiffener insert required where marked');
      expect(unfolded.svg).toContain('Boning / rods:');
    }
  }, 120_000);
});
