// Pieces let into slits (GarmentDraft.inserts): each cut flat to its own
// outline, never modelled on the body (its rest shape its cut), the slit
// along any garment line opened to its outline laid on the cloth there, and
// its two sides between its ends sewn to the slit's two lips point for point.
// Generic: an underarm gusset, a godet up from a hem, a crotch gusset.
//
// A woven cut-on sleeve's underarm is a saddle no flat piece can be: without
// a gusset its bodices lay flat at 5.1-5.3% (male) and 5.8-7.2% (female),
// past a woven's 5%; with the plan's square gusset on point at the top of
// each side seam, 3.7% and 3.9-4.6%, the gusset flat by construction; a long
// sleeve over a bent elbow (drafted on the straight arm) and a deep dolman's,
// 3.6-4.8%. Draped, it
// hangs as the kimono without: its hem 2 mm higher, its strain p99 3.1%
// against 2.6% (opened at the outline's own size, the lips were a third
// longer than the gusset's sides, it drew them in, and the hem rose 5 cm).

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import { CLOTH_THICKNESS } from '../src/utils/cloth/xpbd';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import { garmentPlan } from '../src/utils/cloth/garmentPlan';
import { clampBodyForm } from '../src/utils/cloth/bodyForm';
import { changeGarmentKind } from '../src/utils/cloth/garmentKindChange';
import { detachOnNode, planInserts } from '../src/utils/cloth/garmentDetachNode';
import { godetOutline } from '../src/utils/cloth/garmentInserts';
import { layoutPattern, type PatternPiece } from '../src/utils/cloth/patternSvg';
import { edgeRuns, placeNotches } from '../src/utils/cloth/patternNotches';
import { patternLayoutOptions } from '../src/utils/cloth/patternExport';
import type { GarmentDraft } from '../src/types/cloth';
import { clothCrossings } from './clothIntersections';
import { clothRun, percentile } from './clothSimHarness';

const woven: GarmentDraft = { garment: 'tshirt', material: 'woven', sleeveCut: 'cutOn' };

function modelled(d: GarmentDraft, figure: 'male' | 'female' = 'male') {
  const form = bodyFormNode('form', 'form', { figure });
  const g = garmentNode('g', 'g', d, form);
  const m = clothModel(g, new THREE.Matrix4(), [form, g]);
  const owner: string[] = [];
  for (const gr of m.groups) for (const p of gr.particles) owner[p] = gr.name;
  const pieces: PatternPiece[] = m.groups.filter((gr) => gr.flat).map((gr) => ({ name: gr.name.split('__')[1], ...gr.flat!, garment: 'g', fabric: gr.material }));
  return { form, g, m, pieces, crossings: clothCrossings(m.x0, m.tris, m.stitches, (i) => owner[i] ?? '').length };
}
const lines = (p: PatternPiece) => new Set((p.edges ?? []).map((e) => e.line));

describe('an insert let into a slit', () => {
  it('a woven cut-on sleeve, kimono or dolman, gets a gusset each side; a knit, a set-in sleeve or inserts: false none', () => {
    const form = clampBodyForm({});
    expect(garmentPlan(woven, form).autoInserts?.map((a) => a.name)).toEqual(['gussetL', 'gussetR']);
    expect(garmentPlan({ ...woven, sleeveCutR: 'setIn' }, form).autoInserts?.map((a) => a.name)).toEqual(['gussetL']);
    expect(garmentPlan({ garment: 'tshirt', sleeveCut: 'cutOn' }, form).autoInserts).toBeUndefined();
    expect(garmentPlan({ garment: 'tshirt', material: 'woven' }, form).autoInserts).toBeUndefined();
    expect(garmentPlan({ ...woven, inserts: false }, form).autoInserts).toBeUndefined();
    // A deep one too (a dolman, a batwing gown): the hollows either side of its web are a saddle as well.
    expect(garmentPlan({ ...woven, armhole: 0.12 }, form).autoInserts?.length).toBe(2);
    expect(garmentPlan({ garment: 'gown' }, form).autoInserts?.length).toBe(2);
  });

  it('is checked at the door, kept through a change of kind, and detached to the draft to edit', () => {
    const one = { name: 'g1', along: 'side', outline: [[0, 0], [0.05, -0.04], [0.1, 0], [0.05, 0.04]] as [number, number][] };
    expect(clothSpecProblems({ garment: { ...woven, inserts: [one] } })).toEqual([]);
    expect(clothSpecProblems({ garment: { ...woven, inserts: false } })).toEqual([]);
    expect(clothSpecProblems({ garment: { ...woven, inserts: [{ ...one, outline: [[0, 0], [1, 1]] }] } }).join(' ')).toMatch(/outline/);
    expect(clothSpecProblems({ garment: { ...woven, inserts: [{ ...one, along: '' }] } }).join(' ')).toMatch(/along/);
    expect(clothSpecProblems({ garment: { ...woven, inserts: [{ ...one, ends: [1, 1] }] } }).join(' ')).toMatch(/ends/);
    expect(changeGarmentKind({ ...woven, inserts: [one] }, 'dress').draft.inserts).toEqual([one]);
    const form = bodyFormNode('form', 'form', {}), g = garmentNode('g', 'g', woven, form);
    expect(planInserts(g, [form, g])).toEqual(['gussetL', 'gussetR']);
    const r = detachOnNode(g, [form, g], 'inserts');
    expect(r.pieces).toEqual(['gussetL', 'gussetR']);
    expect((r.draft.inserts as { name: string }[]).map((a) => a.name)).toEqual(['gussetL', 'gussetR']);
    expect(planInserts({ ...g, cloth: { ...g.cloth!, garment: r.draft } }, [form, g])).toEqual([]);
  });

  it('a woven kimono: bodices flat within a woven\'s 5% with the gusset, the gusset flat by construction, clear of itself', () => {
    for (const figure of ['male', 'female'] as const) {
      const { pieces, crossings } = modelled(woven, figure);
      expect(crossings, figure).toBe(0);
      expect(pieces.map((p) => p.name).sort(), figure).toEqual(['back', 'front', 'gussetL', 'gussetR']);
      for (const p of pieces) expect(p.strain95, `${figure} ${p.name}`).toBeLessThan(0.05);
      // Without, past it.
      const bare = modelled({ ...woven, inserts: false }, figure).pieces;
      expect(Math.max(...bare.map((p) => p.strain95)), figure).toBeGreaterThan(0.05);
      // Each gusset sewn all round, to the front on one side of its slit and the back on the other.
      for (const n of ['gussetL', 'gussetR']) {
        const gp = pieces.find((p) => p.name === n)!;
        const to = new Set((gp.edges ?? []).flatMap((e) => (e.sewn ? e.to ?? [] : [])));
        expect([...to].sort(), `${figure} ${n}`).toEqual(['back', 'front']);
        expect((gp.edges ?? []).every((e) => e.sewn), `${figure} ${n}`).toBe(true);
        for (const body of ['front', 'back']) expect(lines(pieces.find((p) => p.name === body)!).has(n), `${figure} ${body} ${n}`).toBe(true);
      }
    }
    // Long, over a bent elbow (cut as drafted on the straight arm), and deep under the arm (a dolman): flat, clear.
    for (const figure of ['male', 'female'] as const) for (const d of [{ ...woven, sleeve: 0.55 }, { ...woven, sleeve: 0.55, armhole: 0.15 }] as GarmentDraft[]) {
      const at = `${figure} ${JSON.stringify(d)}`, { pieces, crossings } = modelled(d, figure);
      expect(crossings, at).toBe(0);
      for (const p of pieces) expect(p.strain95, `${at} ${p.name}`).toBeLessThan(d.armhole ? 0.052 : 0.05);
    }
  }, 900_000);

  it('in the pattern: the gussets a mirrored pair cut 2, notched alike to the bodices', () => {
    const { pieces } = modelled(woven);
    const L = layoutPattern(pieces, { ...patternLayoutOptions(), fold: true });
    const g = L.pieces.find((q) => q.names.includes('gussetL'))!;
    expect(g.names.sort()).toEqual(['gussetL', 'gussetR']);
    expect(g.cut).toMatch(/Cut 2/);
    const notches = placeNotches(pieces, pieces.map(() => new Set()));
    const on = (name: string, line: string) => { const i = pieces.findIndex((p) => p.name === name); return notches[i].filter((x) => pieces[i].edges![x.k]?.line === line).length; };
    expect(on('gussetL', 'gussetL')).toBeGreaterThan(0);
    expect(on('front', 'gussetL') + on('back', 'gussetL')).toBe(on('gussetL', 'gussetL'));
  }, 300_000);

  it('any shape on any line: a godet up from a skirt\'s hem (its base free), a crotch gusset in a trouser\'s centre seam', () => {
    for (const figure of ['male', 'female'] as const) {
      const godet = modelled({ garment: 'skirt', inserts: [{ name: 'godet', along: 'side', at: 1, outline: [[0, 0], [0.25, -0.1], [0.25, 0], [0.25, 0.1]], ends: [0, 2] }] }, figure);
      expect(godet.crossings, `${figure} godet`).toBe(0);
      expect(godet.pieces.map((p) => p.name).sort(), figure).toEqual(['back', 'front', 'godetL', 'godetR']);
      const gp = godet.pieces.find((p) => p.name === 'godetL')!;
      // Sewn up both sides to the front and back, its base past the hem left free.
      expect(edgeRuns(gp).filter((r) => r.edge.sewn).length, figure).toBe(2);
      expect((gp.edges ?? []).some((e) => !e.sewn), figure).toBe(true);
      const front = godet.pieces.find((p) => p.name === 'front')!;
      expect(edgeRuns(front).some((r) => r.edge.line === 'godetL'), figure).toBe(true);
      const crotch = modelled({ garment: 'trousers', inserts: [{ name: 'gusset', along: 'centre', near: [0, 0, 0.75], outline: [[0, 0], [0.06, -0.04], [0.12, 0], [0.06, 0.04]] }] }, figure);
      expect(crotch.crossings, `${figure} crotch`).toBe(0);
      expect(crotch.pieces.some((p) => p.name === 'gusset'), figure).toBe(true);
      // A gusset of one's own, replacing the plan's on one side of a short dolman.
      const hand = modelled({ ...woven, armhole: 0.12, inserts: [{ name: 'gussetL', along: 'side', near: [0.2, 0, 1.15], outline: [[0, 0], [0.06, -0.05], [0.12, 0], [0.06, 0.05]] }] }, figure);
      expect(hand.crossings, `${figure} hand`).toBe(0);
      expect(hand.pieces.map((p) => p.name).sort(), figure).toEqual(['back', 'front', 'gussetL', 'gussetR']);
      for (const p of [...godet.pieces, ...crotch.pieces, ...hand.pieces]) expect(p.strain95, `${figure} ${p.name}`).toBeLessThan(0.05);
    }
  }, 600_000);

  // Held to garmentsDrape's bounds; and against the same kimono without its
  // gussets, its hem rides up no more and its cloth is stretched no more.
  it('drapes: a woven kimono with its gussets comes to rest, clear of the form and itself, no worse than without', async () => {
    const run = async (d: GarmentDraft) => {
      const form = bodyFormNode('form', 'form', {});
      const g = garmentNode('g', 'g', d, form);
      const r = await clothRun([form, g]);
      const body = [...new Set(r.models[0].groups.filter((gr) => /__(front|back)$/.test(gr.name)).flatMap((gr) => gr.particles))];
      const hem = () => { const zs = body.map((i) => r.sim.x[3 * i + 2]).sort((a, b) => a - b), k = Math.max(1, Math.floor(zs.length * 0.03)); return zs.slice(0, k).reduce((a, b) => a + b, 0) / k; };
      const h0 = hem();
      r.run(2.5);
      const s = r.strains();
      return { speed: r.speedOver(0.5), clear: r.clearance(), crossings: r.crossings().length, p95: percentile(s, 0.95), p99: percentile(s, 0.99), rise: hem() - h0 };
    };
    const withIt = await run(woven), without = await run({ ...woven, inserts: false });
    expect(withIt.speed).toBeLessThan(0.005);
    expect(withIt.clear).toBeGreaterThan(CLOTH_THICKNESS - 0.001);
    expect(withIt.crossings).toBe(0);
    expect(withIt.p95).toBeLessThan(0.03);
    expect(withIt.p99).toBeLessThan(0.08);
    expect(withIt.rise).toBeLessThanOrEqual(without.rise + 0.003);
    expect(withIt.p99).toBeLessThanOrEqual(without.p99 + 0.012);
  }, 900_000);

  it('hem-slit godets: 3-point triangle and curved-base godets inserted into both lips of an open hem slit, clear and flat', () => {
    // 3-point triangular godet (no explicit ends) into an open front hem slit.
    const triSlit = modelled({
      garment: 'skirt',
      curves: [{ name: 'frontSlit', kind: 'open', points: [[0, -0.25, 0.72], [0, -0.25, 0.45]] }],
      inserts: [{ name: 'godet', along: 'frontSlit', outline: [[0, 0], [0.22, -0.09], [0.22, 0.09]] }],
    }, 'female');
    expect(triSlit.crossings).toBe(0);
    const gp = triSlit.pieces.find((p) => p.name === 'godet')!;
    expect(gp).toBeDefined();
    expect(gp.strain95).toBe(0);
    // Both slit lips lie on the front panel, so the two sewn sides meet at the apex as one continuous sewn run (~2 * 0.22 m) while the base stays free.
    const sewnRuns = edgeRuns(gp).filter((r) => r.edge.sewn);
    expect(sewnRuns.reduce((s, r) => s + r.length, 0)).toBeGreaterThan(0.35);
    expect(sewnRuns.flatMap((r) => r.edge.to ?? [])).toContain('front');
    expect((gp.edges ?? []).some((e) => !e.sewn)).toBe(true);
    for (const p of triSlit.pieces) expect(p.strain95, p.name).toBeLessThan(0.05);

    // Curved-base godets along side seams at the hem.
    const curved = modelled({
      garment: 'skirt',
      inserts: [{ name: 'godet', along: 'side', at: 1, outline: godetOutline(0.22, 0.18, 0.03) }],
    }, 'female');
    expect(curved.crossings).toBe(0);
    expect(curved.pieces.map((p) => p.name).sort()).toEqual(['back', 'front', 'godetL', 'godetR']);
    for (const n of ['godetL', 'godetR']) {
      const p = curved.pieces.find((q) => q.name === n)!;
      expect(p.strain95).toBe(0);
      expect(edgeRuns(p).filter((r) => r.edge.sewn).length).toBe(2);
      expect((p.edges ?? []).some((e) => !e.sewn)).toBe(true);
    }
  }, 300_000);

  it('drapes: a skirt with hem-slit godets settles cleanly with zero crossings', async () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const g = garmentNode('g', 'g', {
      garment: 'skirt',
      inserts: [{ name: 'godet', along: 'side', at: 1, outline: godetOutline(0.22, 0.16, 0.02) }],
    }, form);
    const r = await clothRun([form, g]);
    r.run(2.0);
    const s = r.strains();
    expect(r.speedOver(0.4)).toBeLessThan(0.01);
    expect(r.clearance()).toBeGreaterThan(CLOTH_THICKNESS - 0.001);
    expect(r.crossings().length).toBe(0);
    expect(percentile(s, 0.95)).toBeLessThan(0.03);
    expect(percentile(s, 0.99)).toBeLessThan(0.08);
  }, 300_000);
});
