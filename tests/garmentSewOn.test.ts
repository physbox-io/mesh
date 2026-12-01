// Pieces sewn on anywhere (GarmentDraft.attached): along any line of a
// garment, an edge, a closed cut (an opening) or a drawn line (nothing cut),
// worn over the limb or head the line goes round (`fit`), or straight out
// from a loop round none, or hung; shapes written as plain attached data
// (sewOnShapes: a tube, a hood); another cloth body sewn on by its ties.
// Each is modelled clear of itself, the garment and each other (counted as
// tests/clothIntersections counts it), on both figures; a hood is cut as a
// mirrored pair with its seams notched; a hooded top drapes clear.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel, type ClothModel } from '../src/utils/cloth/clothModel';
import { urbanCollectionPreset } from '../src/presets/urbanCollection';
import { formLimbs } from '../src/utils/cloth/formLimbs';
import { formFitLimbs, measureLine, sewOnEntries, sleeveFor, type SewOnRequest } from '../src/utils/cloth/garmentSewOn';
import { piecesFromModel } from '../src/utils/cloth/patternExport';
import { drawPieces } from '../src/utils/cloth/patternSvg';
import type { GarmentCurve, GarmentDraft } from '../src/types/cloth';
import type { SceneNode } from '../src/types/scene';
import { clothCrossings } from './clothIntersections';
import { clothRun } from './clothSimHarness';

type Figure = 'female' | 'male';
const I = new THREE.Matrix4();
const P = (m: ClothModel, p: number) => [m.x0[3 * p], m.x0[3 * p + 1], m.x0[3 * p + 2]];
const crossings = (m: ClothModel) => {
  const piece: string[] = [];
  for (const g of m.groups) for (const p of g.particles) piece[p] = g.name;
  // A piece's seam tacked onto the garment touches it there by design (tests/clothIntersections).
  return clothCrossings(m.x0, m.tris, m.stitches, (i) => piece[i] ?? '', (m.tacks ?? []).filter((t) => !t.lift).flatMap((t) => [t.particle, ...t.tri])).length;
};
/** 95th percentile of how far a piece's edges start stretched past their cut lengths. */
function stretch95(m: ClothModel, re: RegExp): number {
  const r: number[] = [];
  for (const g of m.groups) {
    if (!re.test(g.name) || !g.flat) continue;
    const loc = new Map(g.particles.map((p, l) => [p, l]));
    for (let t = 0; t < m.tris.length; t += 3) {
      const tr = [m.tris[t], m.tris[t + 1], m.tris[t + 2]];
      if (!tr.every((p) => loc.has(p))) continue;
      for (let e = 0; e < 3; e++) {
        const a = tr[e], b = tr[(e + 1) % 3], ua = g.flat.uv[loc.get(a)!], ub = g.flat.uv[loc.get(b)!], l = Math.hypot(ua[0] - ub[0], ua[1] - ub[1]);
        if (l > 1e-6) r.push(Math.hypot(...[0, 1, 2].map((k) => m.x0[3 * a + k] - m.x0[3 * b + k])) / l - 1);
      }
    }
  }
  r.sort((a, b) => a - b);
  return r[Math.floor(0.95 * (r.length - 1))];
}
const particlesOf = (m: ClothModel, re: RegExp) => m.groups.filter((g) => re.test(g.name)).flatMap((g) => g.particles);

/** The garment with the shapes sewn on, as the editor's Sew on writes them, and its model. */
async function sewn(figure: Figure, draft: GarmentDraft | ((m: ClothModel) => GarmentDraft), reqs: SewOnRequest[]) {
  const form = bodyFormNode('form', 'form', { figure });
  const base = typeof draft === 'function' ? draft(clothModel(garmentNode('g', 'g', { garment: 'tshirt' }, form), I, [form])) : draft;
  let g = garmentNode('g', 'g', base, form);
  const m0 = clothModel(g, I, [form, g]);
  let d = g.cloth!.garment!;
  for (const r of reqs) {
    const line = measureLine(m0, r.along, formFitLimbs(form.bodyForm!, I), true), at = { ...g, cloth: { ...g.cloth!, garment: d } };
    const made = (r.shape === 'sleeve' ? await sleeveFor(at, line, r.options ?? {}, I, async (n) => clothModel(n, I, [form, n])) : null) ?? sewOnEntries(d, line, r.shape === 'sleeve' ? { ...r, shape: 'tube' } : r);
    d = { ...d, attached: [...(d.attached ?? []), ...made] };
  }
  g = { ...g, cloth: { ...g.cloth!, garment: d } };
  return { form, node: g, draft: d, model: clothModel(g, I, [form, g]) };
}

/** A ring of points on the back of the garment as modelled, round (x, z), `r` across: where an opening is drawn. */
function backRing(m: ClothModel, cx: number, cz: number, r: number, n = 16): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (let k = 0; k < n; k++) {
    const x = cx + r * Math.cos((2 * Math.PI * k) / n), z = cz + r * Math.sin((2 * Math.PI * k) / n);
    let y = -1;
    for (let i = 0; i < m.x0.length / 3; i++) if (Math.abs(m.x0[3 * i] - x) < 0.015 && Math.abs(m.x0[3 * i + 2] - z) < 0.015 && m.x0[3 * i + 1] > y) y = m.x0[3 * i + 1];
    out.push([x, y, z]);
  }
  return out;
}

const FIGURES: Figure[] = ['female', 'male'];
const lowBack = (f: Figure) => (f === 'male' ? 1.1 : 1.04);

describe('a hood sewn on', () => {
  it('up over the head from a neckline, closed or open, two sides or with a centre panel: clear, to the crown, the face open', async () => {
    for (const figure of FIGURES) {
      const head = formLimbs(bodyFormNode('form', 'form', { figure }).bodyForm!).head, crown = head.path.at(head.length)[2] + (head.endCap ?? 0);
      for (const [label, d, o] of [['tshirt', { garment: 'tshirt' }, {}], ['jacket', { garment: 'jacket' }, {}], ['panel', { garment: 'tshirt' }, { panel: 0.08 }]] as const) {
        const { model } = await sewn(figure, d as GarmentDraft, [{ shape: 'hood', along: 'neckline', options: o }]);
        expect(crossings(model), `${figure} ${label}`).toBe(0);
        // Near its cut lengths as worn: a collar starts within about the same (p95 0.21).
        expect(stretch95(model, /hood/), `${figure} ${label} stretch`).toBeLessThan(0.25);
        const hood = particlesOf(model, /hood/).map((p) => P(model, p));
        expect(Math.max(...hood.map((q) => q[2])), `${figure} ${label} reaches the crown`).toBeGreaterThan(crown - 0.01);
        // Across the face, from the mouth to the brow, the hood stands clear of its middle.
        const face = hood.filter((q) => q[1] < head.path.at(0)[1] - 0.03 && q[2] > crown - 0.2 && q[2] < crown - 0.07);
        expect(Math.min(...face.map((q) => Math.abs(q[0]))), `${figure} ${label} face open`).toBeGreaterThan(0.035);
      }
    }
  }, 600_000);

  it('down: put on up, then pushed back over the neckline (pulled down the back before the scene starts); cut as a mirrored pair, its seams notched', async () => {
    for (const figure of FIGURES) {
      const { model, draft } = await sewn(figure, { garment: 'tshirt' }, [{ shape: 'hood', along: 'neckline', options: { up: false } }]);
      expect(draft.attached!.every((a) => a.fit && a.pushedBack)).toBe(true);
      expect(crossings(model), figure).toBe(0);
      const neck = (model.lines ?? []).filter((l) => l.name === 'neckline').flatMap((l) => l.path).map((p) => P(model, p));
      const neckTop = Math.max(...neck.map((q) => q[2])), backY = Math.max(...neck.map((q) => q[1]));
      // Each side's far point drawn behind the neck and down past it.
      expect(model.pulls?.length, figure).toBe(2);
      for (const pl of model.pulls!) { expect(pl.to[2], `${figure} pulled down`).toBeLessThan(neckTop - 0.1); expect(pl.to[1], `${figure} pulled behind`).toBeGreaterThan(backY - 0.02); }
      const drawn = drawPieces(piecesFromModel(model, 'g', false), { fold: true });
      const pair = drawn.find((p) => p.names.includes('hoodL'));
      expect(pair?.names).toEqual(expect.arrayContaining(['hoodL', 'hoodR']));
      expect(pair?.cut).toMatch(/Cut 2/);
      expect(pair!.notches.length).toBeGreaterThan(0);
    }
  }, 600_000);

  it('on a cuff: worn over the hand, clear', async () => {
    for (const figure of FIGURES) {
      const { model } = await sewn(figure, { garment: 'tshirt', sleeve: 0.55 }, [{ shape: 'hood', along: 'cuffL' }]);
      expect(crossings(model), figure).toBe(0);
    }
  }, 600_000);
});

describe('tubes and strips sewn on', () => {
  it('a tube into an opening cut in the back, standing out to fall; four sleeves, two set-in sleeves down the arms of a sleeveless top, two tubes from the back', async () => {
    for (const figure of FIGURES) {
      const port = (m: ClothModel): GarmentDraft => ({ garment: 'tshirt', curves: [{ name: 'port', kind: 'cut', closed: true, points: backRing(m, 0.06, lowBack(figure) + 0.1, 0.05) }] });
      const one = await sewn(figure, port, [{ shape: 'tube', along: 'port' }]);
      expect(one.draft.attached![0].fit).toBe(true);
      expect(crossings(one.model), `${figure} port`).toBe(0);
      const four = (m: ClothModel): GarmentDraft => ({ garment: 'tshirt', sleeve: 0, curves: [{ name: 'port', kind: 'cut', closed: true, mirror: true, points: backRing(m, 0.07, lowBack(figure) + 0.08, 0.045) } as GarmentCurve] });
      const all = await sewn(figure, four, [{ shape: 'sleeve', along: 'armholeL' }, { shape: 'sleeve', along: 'armholeR' }, { shape: 'tube', along: 'portL' }, { shape: 'tube', along: 'portR' }]);
      expect(all.draft.attached!.map((a) => a.name)).toEqual(['sleeve', 'sleeve2', 'tube', 'tube2']);
      expect(crossings(all.model), `${figure} four`).toBe(0);
      // Down the arm from a sleeveless body's armhole, a set-in sleeve as the engine drafts one, starting as near its
      // cut lengths as the garment's own set-in sleeve does (p95 0.10 female, 0.12 male).
      const arm = particlesOf(all.model, /__sleeve$/).map((p) => P(all.model, p)[2]);
      expect(Math.max(...arm) - Math.min(...arm), `${figure} down the arm`).toBeGreaterThan(0.2);
      const own = clothModel(garmentNode('g', 'g', { garment: 'tshirt', sleeve: 0.6 }, bodyFormNode('form', 'form', { figure })), I, [bodyFormNode('form', 'form', { figure })]);
      expect(stretch95(all.model, /__sleeve$/), `${figure} sleeve stretch`).toBeLessThan(stretch95(own, /sleeveL$/) + 0.02);
    }
  }, 600_000);

  it('a scarf as a tail: a strip by one end along a line drawn on the lower back (nothing cut), or a cloth of its own tied on there', async () => {
    for (const figure of FIGURES) {
      const tail = (m: ClothModel): GarmentDraft => {
        const ring = backRing(m, 0, lowBack(figure), 0.03, 4);
        return { garment: 'tshirt', curves: [{ name: 'tail', kind: 'line', points: [ring[2], [0, Math.max(ring[2][1], ring[0][1]), lowBack(figure)], ring[0]] }],
          attached: [{ name: 'scarf', outline: [[0, 0], [0.06, 0], [0.06, -0.9], [0, -0.9]], sewn: [0, 1], along: 'tail', material: 'woolSuiting' }] };
      };
      const a = await sewn(figure, tail, []);
      expect(crossings(a.model), `${figure} tail`).toBe(0);
      const scarfZ = particlesOf(a.model, /scarf/).map((p) => P(a.model, p)[2]);
      expect(Math.min(...scarfZ), `${figure} hangs past the hem`).toBeLessThan(lowBack(figure) - 0.5);
      // Its own cloth, by its top edge onto the garment where it starts.
      const { form, model: mg } = await sewn(figure, { garment: 'tshirt' }, []);
      const stations: { p: number[]; across: number[] }[] = [];
      let y = -1;
      for (let k = 0; k <= 30; k++) {
        const z = lowBack(figure) - 0.03 * k;
        for (let i = 0; i < mg.x0.length / 3; i++) if (Math.abs(mg.x0[3 * i]) < 0.05 && Math.abs(mg.x0[3 * i + 2] - z) < 0.03 && mg.x0[3 * i + 1] > 0) y = Math.max(y, mg.x0[3 * i + 1] + 0.008);
        stations.push({ p: [0, y, z], across: [1, 0, 0] });
      }
      const scarf = {
        id: 'scarf', name: 'scarf', pos: [0, 0, 0], geoms: [], joints: [], children: [],
        cloth: {
          material: 'woolSuiting', spacing: 0.02, layer: 2, ties: [{ piece: 'scarf', edge: 'top', toCloth: 'g' }],
          pieces: [{ name: 'scarf', placement: { kind: 'path', along: 'v', stations }, edges: [{ id: 'top', pts: [[-0.03, 0], [0.03, 0]] }, { id: 'right', pts: [[0.03, 0], [0.03, -0.9]] }, { id: 'bottom', pts: [[0.03, -0.9], [-0.03, -0.9]] }, { id: 'left', pts: [[-0.03, -0.9], [-0.03, 0]] }] }],
        },
      } as unknown as SceneNode;
      const ms = clothModel(scarf, I, [form, garmentNode('g', 'g', { garment: 'tshirt' }, form), scarf]);
      expect(ms.ties.filter((t) => t.cloth === 'g').length).toBeGreaterThan(1);
      const n0 = mg.x0.length / 3, x = new Float64Array(mg.x0.length + ms.x0.length);
      x.set(mg.x0); x.set(ms.x0, mg.x0.length);
      expect(clothCrossings(x, [...mg.tris, ...ms.tris.map((q) => q + n0)], mg.stitches, (i) => (i < n0 ? 'g' : 'scarf')).length, `${figure} scarf body`).toBe(0);
    }
  }, 600_000);
});

describe('pieces hung and layered', () => {
  it('two ruffles on one hem, a three-tier tutu, a cape off the back of the neck, a drawn-in hood: clear, near their cut lengths', async () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const ruffle = (name: string, w: number, h: number, along: string) => ({ name, outline: [[0, 0], [w, 0], [w, -h], [0, -h]] as [number, number][], sewn: [0, 1] as [number, number], along });
    for (const [label, d, re, bound] of [
      ['two ruffles', { garment: 'skirt', attached: [ruffle('ruffleA', 2, 0.1, 'hem'), ruffle('ruffleB', 2, 0.14, 'hem')] }, /ruffle/, 0.05],
      ['tutu', { garment: 'skirt', length: 0.3, attached: [0.12, 0.18, 0.24].map((h, k) => ({ ...ruffle(`tier${k}`, 1.4 + 0.3 * k, h, 'top'), material: 'tulle' })) }, /tier/, 0.05],
      ['cape', { garment: 'tshirt', attached: [{ name: 'cape', outline: [[0, 0], [0.3, 0], [0.45, -0.7], [-0.15, -0.7]], sewn: [0, 1], along: 'neckline', span: [0.3, 0.7] }] }, /cape/, 0.05],
    ] as const) {
      const g = garmentNode('g', 'g', d as GarmentDraft, form);
      const m = clothModel(g, I, [form, g]);
      expect(crossings(m), label).toBe(0);
      expect(stretch95(m, re), `${label} stretch`).toBeLessThan(bound);
    }
    const { model } = await sewn('female', { garment: 'tshirt' }, [{ shape: 'hood', along: 'neckline', options: { drawn: 0.85 } }]);
    expect(crossings(model)).toBe(0);
    expect((model.elastics ?? []).length).toBeGreaterThan(0);
  }, 600_000);

  it('capes (partial & full neckline), baseball cap peak, full-around sunhat brims, peplum & cuff ruffles: 0 host and self crossings on both figures', () => {
    // Urban collection baseball cap peak: 0 initial crossings.
    const uNodes = urbanCollectionPreset.nodes;
    const urbanCap = uNodes.find((n) => n.name === 'cap')!;
    expect(crossings(clothModel(urbanCap, I, uNodes)), 'urbanCollection cap').toBe(0);

    const annularBrim = (rIn: number, rOut: number, n = 24): [number, number][] => {
      const inner: [number, number][] = [], outer: [number, number][] = [];
      for (let k = 0; k <= n; k++) {
        const a = -Math.PI + (2 * Math.PI * k) / n;
        inner.push([+(rIn * Math.cos(a)).toFixed(4), +(rIn * Math.sin(a)).toFixed(4)]);
        outer.push([+(rOut * Math.cos(a)).toFixed(4), +(rOut * Math.sin(a)).toFixed(4)]);
      }
      return [...inner, ...outer.reverse()];
    };
    const board = { thickness: 0.0015, young: 1e9, arealDensity: 0.9, give: 0, easeIn: 0 };
    const ann = annularBrim(0.095, 0.19, 24);

    for (const figure of FIGURES) {
      const form = bodyFormNode('form', 'form', { figure });
      // Capes: back-only [0.3, 0.7], wide back [0.2, 0.8], and full neckline across tshirt, jacket, dress.
      for (const base of ['tshirt', 'jacket', 'dress'] as const) {
        const backCape = garmentNode('g', 'g', {
          garment: base,
          attached: [{ name: 'cape', outline: [[0, 0], [0.3, 0], [0.45, -0.7], [-0.15, -0.7]], sewn: [0, 1], along: 'neckline', span: [0.3, 0.7] }],
        }, form);
        const mBack = clothModel(backCape, I, [form, backCape]);
        expect(crossings(mBack), `${figure} ${base} back cape`).toBe(0);
        expect(stretch95(mBack, /cape/), `${figure} ${base} back cape stretch`).toBeLessThan(0.12);

        const fullCape = garmentNode('g', 'g', {
          garment: base,
          attached: [{ name: 'cape', outline: [[0, 0], [0.55, 0], [0.9, -0.7], [-0.35, -0.7]], sewn: [0, 1], along: 'neckline' }],
        }, form);
        expect(crossings(clothModel(fullCape, I, [form, fullCape])), `${figure} ${base} full cape`).toBe(0);
      }

      // Hat peak (partial) and full-360 sunhat brims (rect stiff, flared trap stiff & soft, annular stiff).
      for (const [label, att] of [
        ['hat peak stiff', { name: 'peak', outline: [[0, 0], [0.22, 0], [0.19, -0.07], [0.03, -0.07]] as [number, number][], sewn: [0, 1] as [number, number], along: 'top', span: [0.82, 0.18] as [number, number], material: 'canvas' as const, materialOverrides: board }],
        ['sunhat brim rect stiff', { name: 'brim', outline: [[0, 0], [0.6, 0], [0.6, -0.1], [0, -0.1]] as [number, number][], sewn: [0, 1] as [number, number], along: 'top', material: 'canvas' as const, materialOverrides: board }],
        ['sunhat brim trap stiff', { name: 'brim', outline: [[0, 0], [0.6, 0], [0.85, -0.1], [-0.25, -0.1]] as [number, number][], sewn: [0, 1] as [number, number], along: 'top', material: 'canvas' as const, materialOverrides: board }],
        ['sunhat brim trap soft', { name: 'brim', outline: [[0, 0], [0.6, 0], [0.85, -0.1], [-0.25, -0.1]] as [number, number][], sewn: [0, 1] as [number, number], along: 'top' }],
        ['sunhat brim annular stiff', { name: 'brim', outline: ann, sewn: [0, 24] as [number, number], along: 'top', material: 'canvas' as const, materialOverrides: board }],
      ] as const) {
        const hat = garmentNode('g', 'g', { garment: 'hat', material: 'canvas', ease: 0.01, from: 0.58, gores: 6, attached: [att] }, form);
        expect(crossings(clothModel(hat, I, [form, hat])), `${figure} ${label}`).toBe(0);
      }

      // Flared peplum on hem and cuff ruffle on sleeves.
      const peplum = garmentNode('g', 'g', {
        garment: 'tshirt', length: 0,
        attached: [{ name: 'peplum', outline: [[0, 0], [1.0, 0], [1.5, -0.22], [-0.5, -0.22]], sewn: [0, 1], along: 'hem' }],
      }, form);
      expect(crossings(clothModel(peplum, I, [form, peplum])), `${figure} peplum`).toBe(0);

      const cuffRuffle = garmentNode('g', 'g', {
        garment: 'tshirt', sleeve: 0.5,
        attached: [{ name: 'cuffRuffle', outline: [[0, 0], [0.45, 0], [0.45, -0.08], [0, -0.08]], sewn: [0, 1], along: 'cuff' }],
      }, form);
      expect(crossings(clothModel(cuffRuffle, I, [form, cuffRuffle])), `${figure} cuff ruffle`).toBe(0);
    }
  }, 600_000);
});

describe('a hood pushed back', () => {
  it('put on up, pushed back over the neckline before the scene starts: off the head, behind it, clear, near its cut lengths', async () => {
    const { form, node } = await sewn('female', { garment: 'tshirt' }, [{ shape: 'hood', along: 'neckline', options: { up: false } }]);
    const head = formLimbs(form.bodyForm!).head, crown = head.path.at(head.length)[2] + (head.endCap ?? 0), backOf = head.path.at(0)[1];
    const r = await clothRun([form, node]);
    expect(r.crossings().length).toBe(0);
    r.run(0.5);
    expect(r.crossings().length).toBe(0);
    const m = r.models[0], hood = m.groups.filter((g) => /hood/.test(g.name)).flatMap((g) => g.particles);
    expect(Math.max(...hood.map((p) => r.sim.x[3 * p + 2])), 'off the head').toBeLessThan(crown - 0.08);
    expect(hood.reduce((acc, p) => acc + r.sim.x[3 * p + 1], 0) / hood.length, 'behind').toBeGreaterThan(backOf);
    const s = r.strains();
    expect(s[Math.floor(0.95 * (s.length - 1))], 'near cut lengths').toBeLessThan(0.1);
  }, 900_000);
});

describe('a hooded top drapes', () => {
  it('its hood up, clear of itself and over the head as it settles', async () => {
    const { form, node } = await sewn('female', { garment: 'tshirt' }, [{ shape: 'hood', along: 'neckline' }]);
    const head = formLimbs(form.bodyForm!).head, crown = head.path.at(head.length)[2] + (head.endCap ?? 0);
    const r = await clothRun([form, node]);
    expect(r.crossings().length).toBe(0);
    r.run(0.5);
    expect(r.crossings().length).toBe(0);
    const hood = r.models[0].groups.filter((g) => /hood/.test(g.name)).flatMap((g) => g.particles);
    expect(Math.max(...hood.map((p) => r.sim.x[3 * p + 2]))).toBeGreaterThan(crown - 0.03);
  }, 900_000);
});
