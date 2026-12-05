import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel, type ClothModel, type ClothRenderGroup } from '../src/utils/cloth/clothModel';
import { formLimbs } from '../src/utils/cloth/formLimbs';
import { formFitLimbs, measureLine, sewOnEntries, sleeveFor, type SewOnRequest } from '../src/utils/cloth/garmentSewOn';
import { exportClothPatternUnfold } from '../src/utils/cloth/patternExport';
import type { GarmentDraft } from '../src/types/cloth';
import type { FlexInfo } from '../src/workers/physicsWorkerProtocol';
import { clothCrossings } from './clothIntersections';
import { clothRun } from './clothSimHarness';

type Figure = 'female' | 'male';
const I = new THREE.Matrix4();
const P = (m: ClothModel, p: number) => [m.x0[3 * p], m.x0[3 * p + 1], m.x0[3 * p + 2]];
const pieceName = (g: ClothRenderGroup) => g.name.slice(g.name.lastIndexOf('__') + 2);

const crossings = (m: ClothModel) => {
  const piece: string[] = [];
  for (const g of m.groups) for (const p of g.particles) piece[p] = g.name;
  return clothCrossings(
    m.x0, m.tris, m.stitches, (i) => piece[i] ?? '',
    (m.tacks ?? []).filter((t) => !t.lift).flatMap((t) => [t.particle, ...t.tri]),
  );
};
const crossingSummary = (m: ClothModel) => {
  const cs = crossings(m);
  if (!cs.length) return '';
  const counts = new Map<string, number>();
  for (const c of cs) { const k = `${c.edgePiece} x ${c.triPiece}`; counts.set(k, (counts.get(k) ?? 0) + 1); }
  return [...counts.entries()].map(([k, v]) => `${k}:${v}`).join(', ');
};

function stretch95(m: ClothModel, re: RegExp): number {
  const r: number[] = [];
  for (const g of m.groups) {
    if (!re.test(g.name) || !g.flat) continue;
    const loc = new Map(g.particles.map((p, l) => [p, l]));
    for (let t = 0; t < m.tris.length; t += 3) {
      const tr = [m.tris[t], m.tris[t + 1], m.tris[t + 2]];
      if (!tr.every((p) => loc.has(p))) continue;
      for (let e = 0; e < 3; e++) {
        const a = tr[e], b = tr[(e + 1) % 3];
        const ua = g.flat.uv[loc.get(a)!], ub = g.flat.uv[loc.get(b)!];
        const l = Math.hypot(ua[0] - ub[0], ua[1] - ub[1]);
        if (l > 1e-6) r.push(Math.hypot(...[0, 1, 2].map((k) => m.x0[3 * a + k] - m.x0[3 * b + k])) / l - 1);
      }
    }
  }
  r.sort((a, b) => a - b);
  return r[Math.floor(0.95 * (r.length - 1))] ?? 0;
}

function areaOf(g: ClothRenderGroup): number {
  const f = g.flat!;
  let s = 0;
  for (let i = 0; i < f.outline.length; i++) {
    const p = f.uv[f.outline[i]], q = f.uv[f.outline[(i + 1) % f.outline.length]];
    s += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(s) / 2;
}

async function sewn(figure: Figure, draft: GarmentDraft, reqs: SewOnRequest[]) {
  const form = bodyFormNode('form', 'form', { figure });
  let g = garmentNode('g', 'g', draft, form);
  const m0 = clothModel(g, I, [form, g]);
  let d = g.cloth!.garment!;
  for (const r of reqs) {
    const line = measureLine(m0, r.along, formFitLimbs(form.bodyForm!, I), true);
    const at = { ...g, cloth: { ...g.cloth!, garment: d } };
    const made = (r.shape === 'sleeve' ? await sleeveFor(at, line, r.options ?? {}, I, async (n) => clothModel(n, I, [form, n])) : null)
      ?? sewOnEntries(d, line, r.shape === 'sleeve' ? { ...r, shape: 'tube' } : r);
    d = { ...d, attached: [...(d.attached ?? []), ...made] };
  }
  g = { ...g, cloth: { ...g.cloth!, garment: d } };
  return { form, node: g, draft: d, model: clothModel(g, I, [form, g]) };
}

describe('hood down (up: false)', () => {
  it('drapes smoothly down the upper back below the neck seam with 0 crossings and low strain on both figures (no tearing)', async () => {
    for (const figure of ['female', 'male'] as const) {
      for (const [label, draft, opts] of [
        ['tshirt 2-piece', { garment: 'tshirt' }, { up: false }],
        ['jacket 2-piece', { garment: 'jacket' }, { up: false }],
        ['tshirt 3-piece panel', { garment: 'tshirt' }, { up: false, panel: 0.08 }],
      ] as const) {
        const { form, model } = await sewn(figure, draft as GarmentDraft, [{ shape: 'hood', along: 'neckline', options: opts }]);
        expect(model.pulls?.length ?? 0, `${figure} ${label} no pre-start yank pull`).toBe(0);
        expect(crossings(model).length, `${figure} ${label} start crossings (${crossingSummary(model)})`).toBe(0);
        expect(stretch95(model, /hood/), `${figure} ${label} start p95 strain`).toBeLessThan(0.5);

        const neck = (model.lines ?? []).filter((l) => l.name === 'neckline').flatMap((l) => l.path).map((p) => P(model, p));
        const neckTop = Math.max(...neck.map((q) => q[2]));
        const backY = Math.max(...neck.map((q) => q[1]));
        const hoodPts = model.groups.filter((g) => /hood/.test(g.name)).flatMap((g) => g.particles).map((p) => P(model, p));
        const head = formLimbs(form.bodyForm!).head;
        const crown = head.path.at(head.length)[2] + (head.endCap ?? 0);

        // Crown/back points hang clearly behind the back and well below the neckline (not bunched at nape or over head).
        expect(Math.max(...hoodPts.map((q) => q[2])), `${figure} ${label} off the head`).toBeLessThan(crown - 0.12);
        expect(Math.min(...hoodPts.map((q) => q[2])), `${figure} ${label} hangs down upper back`).toBeLessThan(neckTop - 0.12);
        expect(Math.max(...hoodPts.map((q) => q[1])), `${figure} ${label} behind neck`).toBeGreaterThan(backY + 0.02);
      }
    }
  }, 600_000);

  it('settles cleanly in XPBD down the upper back with 0 crossings and p95 strain < 5%', async () => {
    const { form, node } = await sewn('female', { garment: 'tshirt' }, [{ shape: 'hood', along: 'neckline', options: { up: false } }]);
    const r = await clothRun([form, node]);
    expect(r.crossings().length, 'start crossings').toBe(0);
    for (let k = 0; k < 5; k++) r.run(0.1);
    const settledCs = r.crossings();
    expect(settledCs.length, `settled crossings (${settledCs.map((c) => `${c.edgePiece}x${c.triPiece}@${c.depth.toFixed(5)}`).join(', ')})`).toBe(0);

    const m = r.models[0];
    const neck = (m.lines ?? []).filter((l) => l.name === 'neckline').flatMap((l) => l.path);
    const neckTop = Math.max(...neck.map((p) => r.sim.x[3 * p + 2]));
    const backY = Math.max(...neck.map((p) => r.sim.x[3 * p + 1]));
    const hood = m.groups.filter((g) => /hood/.test(g.name)).flatMap((g) => g.particles);
    expect(Math.min(...hood.map((p) => r.sim.x[3 * p + 2])), 'settled hangs below neck').toBeLessThan(neckTop - 0.12);
    expect(Math.max(...hood.map((p) => r.sim.x[3 * p + 1])), 'settled behind back').toBeGreaterThan(backY + 0.01);
    const s = r.strains();
    expect(s[Math.floor(0.95 * (s.length - 1))], 'settled p95 strain').toBeLessThan(0.05);
  }, 600_000);
});

describe('lining for hoods and other sewn-on pieces', () => {
  it('generates pattern-only lining_<piece> with role lining inside a sewn-on hood (up & down), 0 crossings, laid out in lining yardage, settles cleanly', async () => {
    for (const up of [true, false]) {
      const { form, node, model } = await sewn('female', { garment: 'jacket', sleeve: 0, lining: true }, [{ shape: 'hood', along: 'neckline', options: { up } }]);
      const names = model.groups.map(pieceName);
      expect(names, `up=${up}`).toEqual(expect.arrayContaining(['hoodL', 'hoodR', 'lining_hoodL', 'lining_hoodR']));
      const lhL = model.groups.find((g) => pieceName(g) === 'lining_hoodL')!;
      const lhR = model.groups.find((g) => pieceName(g) === 'lining_hoodR')!;
      expect(lhL.role).toBe('lining');
      expect(lhR.role).toBe('lining');
      expect(lhL.material).toBe('taffeta');
      expect(lhL.particles.length).toBe(0);
      expect(lhL.tris.length).toBe(0);
      expect(lhR.particles.length).toBe(0);
      expect(lhR.tris.length).toBe(0);
      expect(lhL.flat?.mirror).toBe('lining_hoodR');
      expect(lhR.flat?.mirror).toBe('lining_hoodL');
      // Lining is cut back at the open face edge (smaller than outer hood side).
      const hL = model.groups.find((g) => pieceName(g) === 'hoodL')!;
      expect(areaOf(lhL), `up=${up} lining area < host`).toBeLessThan(areaOf(hL));
      expect(crossings(model).length, `up=${up} start crossings (${crossingSummary(model)})`).toBe(0);

      // Pattern yardage lays out lining_hoodL/R in the lining layout apart from shell.
      let adr = 0;
      const flexes: FlexInfo[] = model.groups.map((g) => {
        const f: FlexInfo = { name: g.name, vertadr: adr, vertnum: g.particles.length, elems: g.tris, rgba: g.rgba, material: g.material, flat: g.flat, ...(g.role ? { role: g.role } : {}) };
        adr += g.particles.length;
        return f;
      });
      const res = exportClothPatternUnfold([node], [form, node], flexes);
      if (!res.ok) throw new Error(res.error);
      const liningLayout = res.cut.layouts.find((l) => l.use === 'lining')!;
      const shellLayout = res.cut.layouts.find((l) => !l.use)!;
      expect(liningLayout.pieces.some((p) => p === 'lining_hoodL' || p === 'lining_hoodR'), `up=${up} hood lining in lining layout`).toBe(true);
      expect(shellLayout.pieces.some((p) => p.startsWith('lining_')), `up=${up} no lining in shell layout`).toBe(false);

      // Settles cleanly in XPBD with 0 crossings.
      const r = await clothRun([form, node]);
      const simSummary = () => {
        const cs = r.crossings();
        const counts = new Map<string, number>();
        for (const c of cs) { const k = `${c.edgePiece} x ${c.triPiece}`; counts.set(k, (counts.get(k) ?? 0) + 1); }
        return [...counts.entries()].map(([k, v]) => `${k}:${v}`).join(', ');
      };
      expect(r.crossings().length, `up=${up} sim start crossings (${simSummary()})`).toBe(0);
      r.run(0.5);
      expect(r.crossings().length, `up=${up} sim settled crossings (${simSummary()})`).toBe(0);
    }
  }, 600_000);

  it('generates lining_<piece> inside sewn-on sleeve and cape with 0 crossings and lining yardage', async () => {
    // Lined jacket with back cape.
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const capeNode = garmentNode('g', 'g', {
      garment: 'jacket', sleeve: 0, lining: true,
      attached: [{ name: 'cape', outline: [[0, 0], [0.3, 0], [0.45, -0.55], [-0.15, -0.55]], sewn: [0, 1], along: 'neckline', span: [0.3, 0.7] }],
    }, form);
    const capeModel = clothModel(capeNode, I, [form, capeNode]);
    const lCape = capeModel.groups.find((g) => pieceName(g) === 'lining_cape');
    expect(lCape?.role).toBe('lining');
    expect(lCape?.material).toBe('taffeta');
    expect(areaOf(lCape!)).toBeLessThan(areaOf(capeModel.groups.find((g) => pieceName(g) === 'cape')!));
    expect(crossings(capeModel).length, `lined cape start crossings (${crossingSummary(capeModel)})`).toBe(0);

    // Lined sleeveless top with sewn-on sleeve (2-piece tailored sleeve: sleeveTop + sleeveUnder).
    const { model: sleeveModel } = await sewn('female', { garment: 'tshirt', sleeve: 0, lining: true }, [{ shape: 'sleeve', along: 'armholeL' }]);
    const sleeveLinings = sleeveModel.groups.filter((g) => pieceName(g).startsWith('lining_sleeve'));
    expect(sleeveLinings.length, `groups: ${sleeveModel.groups.map(pieceName).join(', ')}`).toBeGreaterThan(0);
    for (const ls of sleeveLinings) {
      expect(ls.role).toBe('lining');
      expect(ls.material).toBe('taffeta');
      const host = sleeveModel.groups.find((g) => pieceName(g) === pieceName(ls).slice('lining_'.length))!;
      expect(areaOf(ls)).toBeLessThan(areaOf(host));
    }
    expect(crossings(sleeveModel).length, `lined sewn-on sleeve start crossings (${crossingSummary(sleeveModel)})`).toBe(0);
  }, 600_000);
});
