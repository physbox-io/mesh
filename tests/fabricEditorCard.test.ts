// The Texture tab's fabric editor, rendered as static markup (no DOM): the
// fabric's numbers in g/m², mm and %, the scene's own fabrics first in every
// picker, and what a scene fabric is made from and what uses it.

import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  if (typeof globalThis.navigator === 'undefined') {
    Object.defineProperty(globalThis, 'navigator', { value: { hardwareConcurrency: 4 }, configurable: true });
  }
});

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { InspectorCards } from '../src/components/inspector/InspectorCards';
import { FABRIC_FIELDS } from '../src/components/inspector/garment/fabricFields';
import { usePanels } from '../src/store/panelsStore';
import { useStore } from '../src/store/useStore';
import { useFabricEditor } from '../src/store/fabricEditorStore';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import type { SceneFabric } from '../src/types/cloth';

const seed = (st: { getInitialState: () => object }, patch: object) => Object.assign(st.getInitialState(), patch);
const form = bodyFormNode('form', 'form', {});
const LINEN: SceneFabric = { name: 'heavy linen', base: 'linen', overrides: { arealDensity: 0.3, thickness: 0.0006 } };
const tee = garmentNode('tee', 'tee', { garment: 'tshirt', material: 'heavy linen', pieceFabrics: [{ piece: 'frontL', material: 'woolMelton' }] }, form);
const render = (shown: string | null, draft = {}, draftLook = {}) => {
  seed(usePanels, { inspectorTab: 'texture' });
  seed(useStore, { sceneGraph: { nodes: [form, tee], fabrics: [LINEN] }, model: { flexes: [{ name: 'tee__frontL', vertadr: 0, vertnum: 3, elems: [0, 1, 2], rgba: [1, 1, 1, 1], material: 'woolMelton', flat: { uv: [[0, 0], [0.4, 0], [0.2, 0.6]], outline: [0, 1, 2], strain95: 0.02 } }] } });
  seed(useFabricEditor, { shown, draft, draftLook });
  return renderToStaticMarkup(React.createElement(InspectorCards, { node: tee, threeSceneRef: { current: null } }));
};

describe('the fabric editor', () => {
  it("shows the cloth's own fabric, one of the scene's, in user units, with what uses it", () => {
    const html = render(null);
    expect(html).toContain('Fabric');
    expect(html).toContain("The scene&#x27;s own, from Linen; used by tee");
    // 0.3 kg/m² as g/m², 0.6 mm, linen's 1.5% give.
    expect(html).toMatch(/value="300"/);
    expect(html).toMatch(/value="0\.60"/);
    expect(html).toMatch(/value="1\.5"/);
    expect(html).toContain('Bends at');
    // In use: Remove is held back.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*title="Used by tee/);
  });

  it('every picker lists the scene\'s fabrics first, then the built-in families', () => {
    const html = render(null);
    const first = html.indexOf('label="This scene"'), knits = html.indexOf('label="Knits"');
    expect(first).toBeGreaterThan(-1);
    expect(knits).toBeGreaterThan(first);
    for (const g of ['Sheer and light', 'Wool', 'Interfaced and padded']) expect(html).toContain(`label="${g}"`);
    // The piece's own picker shows its fabric chosen.
    expect(html).toMatch(/value="woolMelton" selected=""/);
  });

  it('a built-in fabric, changed and not yet saved, says so and offers to use it here', () => {
    const html = render('satin', { give: 0.1 });
    expect(html).toContain('Satin, changed: save it under a name to use it.');
    expect(html).toMatch(/value="10\.0"/);
    expect(html).toContain('Use here');
    expect(html).toContain('Reset');
  });

  it('shows surface look sliders and marks a built-in fabric changed when draftLook is edited', () => {
    const html = render('chiffon', {}, { sparkle: 0.6 });
    expect(html).toContain('Look');
    expect(html).toContain('Metallic');
    expect(html).toContain('Sparkle');
    expect(html).toContain('Sheer');
    expect(html).toContain('Pile');
    expect(html).toContain('Chiffon, changed: save it under a name to use it.');
    expect(html).toMatch(/value="60"/); // sparkle 60%
    expect(html).toMatch(/value="55"/); // chiffon transmission 55%
  });

  it('allows stiff buckram (1.5e8 Pa) and visor boards (1e9 Pa) without clamping to 1e8 Pa', () => {
    const youngField = FABRIC_FIELDS.find((f) => f.key === 'young')!;
    expect(youngField.max).toBeGreaterThanOrEqual(1e9);

    const buckramHtml = render('canvas', { young: 1.5e8 });
    expect(buckramHtml).toContain('value="150.00"'); // 150 MPa

    const visorHtml = render('canvas', { young: 1e9, weftScale: 0.6 });
    expect(visorHtml).toContain('value="1000.00"'); // 1000 MPa (1 GPa)
    expect(visorHtml).toContain('value="0.80"'); // derived biasScale = 0.5 * (1 + 0.6)
  });
});
