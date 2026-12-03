// The garment editor's cards, each tab rendered once with every list filled:
// collar and lapel numbers, darts, gathers and pleats, per-piece fabric and
// colour, fastenings, per-side sleeves and the build's warnings. Static
// markup only (no DOM): it proves each renders what the draft says.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  if (typeof globalThis.navigator === 'undefined') {
    Object.defineProperty(globalThis, 'navigator', { value: { hardwareConcurrency: 4 }, configurable: true });
  }
});

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { InspectorCards } from '../src/components/inspector/InspectorCards';
import { DRAFT_SLIDERS, DRAFT_SWITCHES } from '../src/components/inspector/garmentFields';
import { isDiamond, isGodet } from '../src/components/inspector/garment/insertShapes';
import { usePanels, type InspectorTab } from '../src/store/panelsStore';
import { useStore } from '../src/store/useStore';
import { useClothStatus } from '../src/store/clothStatus';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { garmentSettings } from '../src/utils/cloth/garments';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import type { GarmentDraft } from '../src/types/cloth';

// Server rendering reads a store's initial state, so the state is written there.
const seed = (st: { getInitialState: () => object }, patch: object) => Object.assign(st.getInitialState(), patch);

const form = bodyFormNode('form', 'form', { figure: 'female' });
const jacket = garmentNode('jacket', 'jacket', {
  garment: 'jacket', sleeveL: 0.3, collar: { stand: 0.025 }, lapels: { width: 0.08 }, opening: true,
  darts: [{ name: 'waistDart', apex: { z: 'waist', dz: 0.05, x: 0.08 }, direction: [0, 0, -1], length: 0.1, mirror: true }],
  fullness: [{ along: 'waist', kind: 'knife', ratio: 2.5, stitched: 0.04 }],
  pieceFabrics: [{ piece: 'frontL', rgba: [1, 0, 0, 1], material: 'leather' }, { piece: 'pocket', rgba: [0, 0, 1, 1] }],
  pieceGrains: { frontL: 45 },
}, form);
jacket.cloth!.fasten = [{ a: { piece: 'frontL', at: [0.01, 0.2] }, b: { piece: 'frontR', at: [0.3, 0.2] }, trim: { kind: 'button' } }];
const flex = (piece: string) => ({ name: `jacket__${piece}`, vertadr: 0, vertnum: 3, elems: [0, 1, 2], rgba: [0.5, 0.5, 0.5, 1], tint: 1, material: 'woven', flat: { uv: [[0, 0], [0.4, 0], [0.2, 0.6]], outline: [0, 1, 2], strain95: 0.02 } });

const render = (tab: InspectorTab, node = jacket) => {
  seed(usePanels, { inspectorTab: tab });
  return renderToStaticMarkup(React.createElement(InspectorCards, { node, threeSceneRef: { current: null } }));
};

describe('the garment editor', () => {
  beforeEach(() => {
    seed(useStore, { sceneGraph: { nodes: [form, jacket] }, model: { flexes: ['back', 'frontL', 'frontR'].map(flex) } });
    seed(useClothStatus, { warnings: ["jacket: pockets[0].panel 'frnt' names no panel (its panels: back, frontL, frontR)."] });
  });

  it('Main: per-side sleeves with cuff and armhole, and the build\'s warning', () => {
    const html = render('main');
    expect(html).toContain('Left sleeve');
    expect(html).toContain('Right sleeve');
    expect(html).toContain('Cuff');
    expect(html).toContain('Armhole drop');
    expect(html).toContain('Each sleeve');
    // How each sleeve joins the body (sleeveCutL/R), the sleeves set apart.
    for (const t of ['Left sleeve cut', 'Right sleeve cut', 'Set in', 'Raglan', 'Cut on']) expect(html, t).toContain(t);
    expect(html).toContain('names no panel');
  });

  it('Main: visibility gates expose armhole when sleeveless, gores on skirts/dresses, and opening on skirts/trousers', () => {
    const armholeField = DRAFT_SLIDERS.find((f) => f.key === 'armhole')!;
    const goresField = DRAFT_SLIDERS.find((f) => f.key === 'gores')!;
    const openingSwitch = DRAFT_SWITCHES.find((f) => f.key === 'opening')!;

    const sleevelessDress = garmentSettings({ garment: 'dress', sleeve: 0 });
    expect(armholeField.shows(sleevelessDress)).toBe(true);
    expect(goresField.shows(sleevelessDress)).toBe(true);
    expect(openingSwitch.shows(sleevelessDress)).toBe(true);

    const skirt = garmentSettings({ garment: 'skirt' });
    expect(goresField.shows(skirt)).toBe(true);
    expect(openingSwitch.shows(skirt)).toBe(true);

    const trousers = garmentSettings({ garment: 'trousers' });
    expect(goresField.shows(trousers)).toBe(false);
    expect(openingSwitch.shows(trousers)).toBe(true);

    const dressNode = garmentNode('dress', 'dress', { garment: 'dress', sleeve: 0, opening: true, gores: 6 }, form);
    seed(useStore, { sceneGraph: { nodes: [form, dressNode] }, model: { flexes: [] } });
    const dressHtml = render('main', dressNode);
    expect(dressHtml).toContain('Armhole drop');
    expect(dressHtml).toContain('Panels');
    expect(dressHtml).toContain('Open front');

    const skirtNode = garmentNode('skirt', 'skirt', { garment: 'skirt', opening: true, gores: 8 }, form);
    seed(useStore, { sceneGraph: { nodes: [form, skirtNode] }, model: { flexes: [] } });
    const skirtHtml = render('main', skirtNode);
    expect(skirtHtml).toContain('Panels');
    expect(skirtHtml).toContain('Open front');
  });

  it('Shape: collar and lapel numbers, auto-darts enabled alongside custom darts, limb dart presets, pleats', () => {
    const html = render('shape');
    for (const s of [
      'Stand at front', 'Corner round', 'Separate stand',
      'Lapel break', 'Lapel width', 'Notch', 'Roll line at', 'Shawl',
      'Darts', 'Shape bust, cap &amp; elbow', 'Add elbow dart', 'Add sleeve cap dart', 'waistDart', 'Other end',
      'Gathers and pleats', 'Knife pleats', 'Stitched down', 'Sleeve ends',
    ]) expect(html, s).toContain(s);
    // Auto-darts checkbox is NOT disabled even though jacket has custom waistDart.
    expect(html).not.toMatch(/<input[^>]*disabled=""[^>]*\/>Shape bust/);
  });

  it('Shape: godet inserts render editable Length, Width, Along, Position, Fabric, Colour & Grain', () => {
    const godet = { name: 'godet', along: 'side', at: 1, outline: [[0, 0], [0.2, -0.07], [0.2, 0], [0.2, 0.07]] as [number, number][], ends: [0, 2] as [number, number] };
    expect(isDiamond(godet)).toBeNull();
    expect(isGodet(godet)).toEqual({ length: 0.2, width: 0.14, curve: 0 });
    expect(isDiamond({ name: 'gusset', along: 'side', outline: [[-0.06, 0], [0, -0.05], [0.06, 0], [0, 0.05]], ends: [0, 2] }))
      .toEqual({ length: 0.12, width: 0.1, centred: true });

    const goredGown = garmentNode('gown', 'gown', {
      garment: 'gown',
      inserts: [{ ...godet, material: 'chiffon', grain: 45 }],
    }, form);
    seed(useStore, { sceneGraph: { nodes: [form, goredGown] }, model: { flexes: [] } });
    const html = render('shape', goredGown);
    expect(html).not.toContain('Outline of 4 points');
    for (const label of ['Slit along', 'Along the line', 'Length', 'Width', 'Grain']) expect(html, label).toContain(label);
    expect(html).toMatch(/value="chiffon" selected=""/);
    expect(html).toContain('value="200"'); // 0.2 m = 200 mm length
    expect(html).toContain('value="140"'); // 0.14 m = 140 mm width
  });

  it('Shape: lightweight pockets/belt sugar, sew-on shapes as fabric pieces, cords, hardware trims, plane seams/cuts, elastics, boning, quilting & pressed', () => {
    const fullDraft: GarmentDraft = {
      garment: 'dress',
      fitTo: 'form',
      opening: true,
      pressed: true,
      pockets: [{ panel: 'front', at: [0.6, 0.3] }],
      straps: [{ name: 'halter', from: { z: 'bust', dz: 0.04, x: 0.08 }, to: { z: 'bust', dz: 0.04, x: 0.08, back: true }, width: 0.022, over: 'neck', mirror: true }],
      cords: [{ name: 'frontLace', kind: 'lacing', along: 'opening', pairs: 6, pull: 0.6, bow: true, tail: 0.14 }],
      trims: [
        { kind: 'piping', along: 'neckline', size: 0.004 },
        { kind: 'pearl', size: 0.005, scatter: { on: 'front', count: 32 } },
      ],
      motifs: [{ kind: 'crest', on: 'front', at: { z: 'bust', dz: 0.01, x: 0.07 }, size: 0.06, raised: 0.003, mirror: true }],
      seams: [
        { name: 'waist', point: { z: 'waist' }, normal: [0, 0, 1], on: ['skin'] },
        { name: 'princess', point: { landmark: 'bustPoint' }, normal: [1, 0, 0], mirror: true, on: ['skin'] },
      ],
      cuts: [{ name: 'backCut', point: { z: 'waist', dz: 0.08 }, normal: [0, 1, 0], front: false, on: ['skin'] }],
      elastics: [{ along: 'waist', ratio: 0.78, stiffness: 16 }],
      rods: [{ along: 'princessL', kind: 'spiralSteel' }],
      quilting: { pattern: 'diamond', spacing: 0.08, puff: 0.012, stitch: true },
    };
    const fullNode = garmentNode('couture', 'couture', fullDraft, form);
    expect(clothSpecProblems(fullNode.cloth)).toEqual([]);

    seed(useStore, { sceneGraph: { nodes: [form, fullNode] }, model: { flexes: [] } });
    const html = render('shape', fullNode);
    for (const token of [
      'Pockets', 'Front', 'Back',
      'Straps (1)',
      'Cords', 'Add cord', 'Lacing', 'Eyelet pairs', 'Pull', 'Tail', 'Bow',
      'Trims', 'Add trim', 'Piping', 'Pearl', 'Spike', 'Safety pin', 'Scatter count',
      'Appliqué pieces (1)',
      'value="brim"', 'value="ruffle"', 'value="pocket"', 'value="bow"', 'value="patch"',
      'Seams &amp; cuts', 'Waist seam', 'Yoke seam', 'Princess seams', 'Centre-back zip opening', 'Add cut plane', 'value="backCut"',
      'Structure &amp; quilting', '3D steam-blocked shape', 'Quilting', 'Diamond', 'Puff',
      'Elastics', 'Add elastic', 'Stiffness',
      'Boning', 'Add boning', 'Spiral steel',
    ]) expect(html, token).toContain(token);
  });

  it('Shape: every pattern piece edited flat, what the settings make detached first, a piece sewn on with grain & bend', () => {
    const panels = ['back', 'frontL', 'frontR'].map(flex);
    const collar = { ...flex('collar'), flat: { ...flex('collar').flat, source: 'collar' } };
    const frill = { ...flex('frill'), flat: { ...flex('frill').flat, source: 'attached.0' } };
    seed(useStore, { model: { flexes: [...panels, collar, frill] } });
    let html = render('shape');
    expect(html).toContain('Pattern pieces');
    // A panel first: its outline, handles to drag, and per-panel grain.
    expect(html).toContain('<svg');
    expect(html).toContain('Both sides');
    expect(html).toContain('Grain');
    expect(html).toContain('Add piece');
    // The collar is made from the settings: detached before it is drawn.
    for (const name of ['back', 'frontL', 'collar', 'frill']) expect(html).toContain(`value="${name}"`);
    const withFrill = garmentNode('jacket', 'jacket', {
      ...jacket.cloth!.garment!,
      attached: [{ name: 'frill', outline: [[0, 0], [0.2, 0], [0.2, 0.1], [0, 0.1]], along: 'hem', sewn: [0, 1], grain: 45, bend: 0.12 }],
    }, form);
    seed(useStore, { sceneGraph: { nodes: [form, withFrill] }, model: { flexes: [frill, collar, ...panels] } });
    seed(usePanels, { inspectorTab: 'shape' });
    html = renderToStaticMarkup(React.createElement(InspectorCards, { node: withFrill, threeSceneRef: { current: null } }));
    expect(html).toContain('along hem');
    expect(html).toContain('Pre-curve radius');
    expect(html).toContain('value="120"'); // bend 0.12 m = 120 mm
    expect(html).toContain('Take this piece off the garment');
  });

  it('Texture: each piece with its own fabric, colour, bias grain, and a group entry', () => {
    const html = render('texture');
    expect(html).toContain('frontL');
    expect(html).toContain('400×600');
    expect(html).toContain('pocket (all)');
    expect(html).toMatch(/value="leather" selected=""/);
    expect(html).toContain('value="45"'); // frontL bias grain 45°
  });

  it('Physics: arrange and fastenings', () => {
    const html = render('physics');
    expect(html).toContain('Arrange');
    expect(html).toContain('Fastenings');
    expect(html).toContain('Add fastening');
  });
});
