// A lined garment: its lining drafted from the shell less the facings, the
// facings along its openings and neckline, sewn inside it so nothing of the
// lining shows (GarmentDraft.lining). A lining used to be faked as a second
// garment on a lower layer: it filled the lapel V, hung past the cuffs, and
// was cut as a whole garment with no facings.

import * as THREE from 'three';
import { CLOTH_MATERIALS, clothBendRigidity } from '../src/utils/cloth/clothMesh';
import { lined } from '../src/utils/cloth/clothFabricData';
import { clothPieceHalfThickness, clothPieceLook } from '../src/components/scene/ClothLayer';
import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel, type ClothModel, type ClothRenderGroup } from '../src/utils/cloth/clothModel';
import { placeNotches } from '../src/utils/cloth/patternNotches';
import { exportClothPatternUnfold, fabricLayouts, patternLayoutOptions } from '../src/utils/cloth/patternExport';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import { clothFromMcp } from '../src/utils/cloth/clothUnits';
import { resolvedGarmentDraft } from '../src/utils/cloth/garmentReadBack';
import { liningStart } from '../src/utils/cloth/garmentLining';
import type { FlexInfo } from '../src/workers/physicsWorkerProtocol';
import type { PatternPiece } from '../src/utils/cloth/patternSvg';
import { clothRun } from './clothSimHarness';
import { clothCrossings } from './clothIntersections';
import { InspectorCards } from '../src/components/inspector/InspectorCards';
import { usePanels } from '../src/store/panelsStore';

const form = bodyFormNode('form', 'form');
const jacket = garmentNode('jacket', 'jacket', { garment: 'jacket', lining: true }, form);
const model = clothModel(jacket, new THREE.Matrix4(), [form, jacket]);
const pieceName = (g: ClothRenderGroup) => g.name.slice(g.name.lastIndexOf('__') + 2);
const group = (piece: string) => model.groups.find((g) => pieceName(g) === piece)!;

/** Each particle's start, and the shell's triangles (its own panels') as particles. */
const pos = (m: ClothModel, x: ArrayLike<number>, p: number) => [x[3 * p], x[3 * p + 1], x[3 * p + 2]];
const shellTris = (m: ClothModel) => m.groups.filter((g) => !g.role).flatMap((g) => g.tris.map((l) => g.particles[l]));
const liningParticles = (m: ClothModel) => [...new Set(m.groups.filter((g) => g.role === 'lining').flatMap((g) => g.particles))];


/**
 * How many lining particles are outside the shell: where the shell's
 * generalised winding number round them (its triangles' solid angles over
 * 4 pi, wound out) is under a half. Read off the side of the nearest shell
 * triangle instead, a sleeve's lining inside a creased elbow counted as out
 * (20 points, each 5-18 mm inside the shell at a winding of 0.96): the
 * nearest triangle was the crease's far fold, facing it.
 */
function outsideShell(m: ClothModel, x: ArrayLike<number>): number {
  const st = shellTris(m);
  let out = 0;
  for (const p of liningParticles(m)) {
    const P = pos(m, x, p);
    let wsum = 0;
    for (let t = 0; t < st.length; t += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => { const q = pos(m, x, st[t + k]); return [q[0] - P[0], q[1] - P[1], q[2] - P[2]]; });
      const la = Math.hypot(...a), lb = Math.hypot(...b), lc = Math.hypot(...c);
      const det = a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
      const den = la * lb * lc + (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) * lc + (b[0] * c[0] + b[1] * c[1] + b[2] * c[2]) * la + (c[0] * a[0] + c[1] * a[1] + c[2] * a[2]) * lb;
      wsum += 2 * Math.atan2(det, den);
    }
    if (wsum / (4 * Math.PI) < 0.5) out++;
  }
  return out;
}

const asPattern = (m: ClothModel): PatternPiece[] => m.groups.filter((g) => g.flat).map((g) => ({ ...g.flat!, name: pieceName(g), fabric: g.material, ...(g.role === 'lining' ? { use: 'lining' as const } : {}) }));

describe('a lined garment', () => {
  const flatArea = (g: ClothRenderGroup) => {
    const f = g.flat!;
    let s = 0;
    for (let i = 0; i < f.outline.length; i++) {
      const p = f.uv[f.outline[i]], q = f.uv[f.outline[(i + 1) % f.outline.length]];
      s += p[0] * q[1] - q[0] * p[1];
    }
    return Math.abs(s) / 2;
  };

  it('is drafted as a composite two-sided shell: pattern-only lining/facing pieces, composite mass/rigidity, zero duplicate mesh', () => {
    const shellPanels = model.groups.filter((g) => !g.role).map(pieceName);
    for (const p of ['frontL', 'frontR', 'back', 'sleeveL', 'sleeveR']) {
      expect(shellPanels).toContain(p);
      const lg = group(`lining_${p}`);
      expect(lg.role).toBe('lining');
      expect(lg.material).toBe('taffeta');
      expect(lg.particles.length).toBe(0);
      expect(lg.tris.length).toBe(0);
      expect(lg.flat!.outline.length).toBeGreaterThan(2);
    }
    for (const p of ['facing_frontL', 'facing_frontR', 'facing_back']) {
      const fg = group(p);
      expect(fg.role).toBe('facing');
      expect(fg.material).toBe('woven');
      expect(fg.particles.length).toBe(0);
      expect(fg.tris.length).toBe(0);
      expect(fg.flat!.outline.length).toBeGreaterThan(2);
    }
    // The lining is cut back from the opening by the facing and from the hem by the turn-up: smaller than its panel.
    expect(flatArea(group('lining_frontL'))).toBeLessThan(0.85 * flatArea(group('frontL')));
    // No duplicate lining particles exist in the unquilted composite shell, and total garment mass increases by the lining weight.
    expect(liningParticles(model).length).toBe(0);
    const unlinedNode = garmentNode('unlined', 'unlined', { garment: 'jacket' }, form);
    const unlinedModel = clothModel(unlinedNode, new THREE.Matrix4(), [form, unlinedNode]);
    const totalMass = (m: ClothModel) => Array.from(m.invMass).reduce((s, im) => s + (im > 0 ? 1 / im : 0), 0);
    expect(totalMass(model)).toBeGreaterThan(totalMass(unlinedModel) * 1.4);
    expect(model.x0.length).toBe(unlinedModel.x0.length);
    // Composite fabric helper `lined(outer, lining)` combines areal density, thickness, tensile, unfused bending, and mass-weighted damping.
    const comp = lined(CLOTH_MATERIALS.woven, CLOTH_MATERIALS.taffeta);
    expect(comp.arealDensity).toBeCloseTo(CLOTH_MATERIALS.woven.arealDensity + CLOTH_MATERIALS.taffeta.arealDensity, 6);
    expect(comp.thickness).toBeCloseTo(CLOTH_MATERIALS.woven.thickness + CLOTH_MATERIALS.taffeta.thickness, 6);
    expect(comp.young * comp.thickness).toBeCloseTo(CLOTH_MATERIALS.woven.young * CLOTH_MATERIALS.woven.thickness + 0.85 * CLOTH_MATERIALS.taffeta.young * CLOTH_MATERIALS.taffeta.thickness, 3);
    expect(clothBendRigidity(comp)).toBeCloseTo(clothBendRigidity(CLOTH_MATERIALS.woven) + clothBendRigidity(CLOTH_MATERIALS.taffeta), 9);
    // Quilted puff chambers still keep a physical inner lining mesh.
    const quiltedNode = garmentNode('quilted', 'quilted', { garment: 'jacket', lining: true, quilting: { puff: 0.012 } }, form);
    const quiltedModel = clothModel(quiltedNode, new THREE.Matrix4(), [form, quiltedNode]);
    expect(liningParticles(quiltedModel).length).toBeGreaterThan(0);
    // The lining is under its fabric's colour (the garment's, darker) unless given.
    expect(group('lining_back').rgba[0]).toBeLessThan(group('frontL').rgba[0] + 1e-9);
  });

  it('is checked at the door, crosses MCP in mm, and reads back with its defaults', () => {
    expect(clothSpecProblems({ garment: { garment: 'jacket', lining: { material: 'silk' } } }).join(' ')).toMatch(/lining\.material/);
    expect(clothSpecProblems({ garment: { garment: 'jacket', lining: { facing: -1 } } }).join(' ')).toMatch(/lining\.facing must be 0 or more/);
    expect(clothSpecProblems({ garment: { garment: 'jacket', lining: 'yes' } }).join(' ')).toMatch(/lining must be/);
    const viaMcp = clothFromMcp({ garment: { garment: 'jacket', lining: { facing: 50, turnUp: 30, jump: 10, ease: 20, faced: ['opening'] } } });
    expect(viaMcp.garment!.lining).toEqual({ facing: 0.05, turnUp: 0.03, jump: 0.01, ease: 0.02, faced: ['opening'] });
    const r = resolvedGarmentDraft({ garment: 'jacket', lining: true });
    expect(r.lining).toMatchObject({ material: 'taffeta', facing: 0.06, turnUp: 0.04, jump: 0.015 });
    expect((r.lining as { ease: number }).ease).toBeCloseTo(2 * Math.PI * liningStart(CLOTH_MATERIALS.woven.thickness), 3);
    // Off by default.
    expect(resolvedGarmentDraft({ garment: 'jacket' }).lining).toBeUndefined();
  });

  it('is cut and sewn: lining and facing pieces whose notches match the pieces they sew to', () => {
    const pieces = asPattern(model);
    const notches = placeNotches(pieces, pieces.map(() => new Set<number>()));
    const at = (name: string) => { const i = pieces.findIndex((p) => p.name === name); return { p: pieces[i], n: notches[i] }; };
    /** The ids at a piece's notches on edges of `line` sewn to `to`. */
    const ids = (name: string, line: string, to: string) => {
      const { p, n } = at(name);
      return new Set(n.filter(({ k }) => { const e = p.edges![k], e0 = p.edges![(k - 1 + p.outline.length) % p.outline.length]; return [e, e0].some((q) => q.line === line && q.to?.includes(to)); }).map(({ k }) => p.ids![p.outline[k]]));
    };
    const same = (a: Set<number>, b: Set<number>) => { expect(a.size).toBeGreaterThan(0); expect([...a].filter((v) => b.has(v)).length).toBe(a.size); };
    // Facing to lining, facing to the front's opening, lining to lining at the side.
    same(ids('lining_frontL', 'facing', 'facing_frontL'), ids('facing_frontL', 'facing', 'lining_frontL'));
    same(ids('facing_frontL', 'opening', 'frontL'), ids('frontL', 'opening', 'facing_frontL'));
    same(ids('lining_back', 'side', 'lining_frontL'), ids('lining_frontL', 'side', 'lining_back'));
    // The lining sews to the hem's turn-up with its jump pleat; the shell's hem says so.
    const linHem = at('lining_back').p.edges!.filter((e) => e.line === 'hem');
    expect(linHem.length).toBeGreaterThan(0);
    expect(linHem.every((e) => e.sewn && e.to?.includes('back') && e.extra === 0.015)).toBe(true);
    expect(at('back').p.edges!.some((e) => e.line === 'hem' && e.turnUp && e.to?.includes('lining_back'))).toBe(true);
    expect(at('sleeveL').p.edges!.some((e) => e.line === 'cuffL' && e.turnUp && e.to?.includes('lining_sleeveL'))).toBe(true);
  });

  it('lays the lining out apart: yardage per fabric, the lining its own', () => {
    let adr = 0;
    const flexes: FlexInfo[] = model.groups.map((g) => { const f: FlexInfo = { name: g.name, vertadr: adr, vertnum: g.particles.length, elems: g.tris, rgba: g.rgba, material: g.material, flat: g.flat, ...(g.role ? { role: g.role } : {}) }; adr += g.particles.length; return f; });
    const res = exportClothPatternUnfold([jacket], [form, jacket], flexes);
    if (!res.ok) throw new Error(res.error);
    const shell = res.cut.layouts.find((l) => l.fabric === 'woven' && !l.use)!, lining = res.cut.layouts.find((l) => l.use === 'lining')!;
    expect(lining.fabric).toBe('taffeta');
    expect(lining.pieces.every((p) => p.startsWith('lining_'))).toBe(true);
    expect(lining.pieces.length).toBe(5);
    expect(shell.pieces).toEqual(expect.arrayContaining(['facing_frontL', 'facing_frontR', 'facing_back', 'frontL', 'back']));
    expect(shell.pieces.some((p) => p.startsWith('lining_'))).toBe(false);
    expect(lining.metres).toBeGreaterThan(0.3);
    expect(shell.metres).toBeGreaterThan(lining.metres * 0.8);
    expect(res.fabrics).toEqual(expect.arrayContaining(['woven', 'taffeta lining']));
    expect(res.cut.svg).toMatch(/Taffeta lining: 150 cm wide, buy/);
    expect(res.svg).toMatch(/jump pleat/);
    // Lined in the same fabric as the garment, still laid out apart.
    const same = garmentNode('jacket', 'jacket', { garment: 'jacket', lining: { material: 'woven' } }, form);
    const m2 = clothModel(same, new THREE.Matrix4(), [form, same]);
    const two = asPattern(m2);
    expect(fabricLayouts(two, patternLayoutOptions(), 1500).map((l) => `${l.fabric}${l.use ?? ''}`).sort()).toEqual(['woven', 'wovenlining']);
  });

  it('starts clear of itself at a done-up opening, its facings sewn shut edge to edge as the fronts are', () => {
    for (const figure of ['female', 'male'] as const) {
      const f = bodyFormNode('form', 'form', { figure });
      for (const d of [{ garment: 'jacket', lining: true, trims: [{ kind: 'button', along: 'opening', fastened: true }] }, { garment: 'jacket', lining: true }] as const) {
        const g = garmentNode('g', 'g', d as never, f), m = clothModel(g, new THREE.Matrix4(), [f, g]);
        const piece: string[] = [];
        for (const gr of m.groups) for (const p of gr.particles) piece[p] = gr.name;
        expect(clothCrossings(m.x0, m.tris, m.stitches, (i) => piece[i] ?? '').length, `${figure} ${JSON.stringify(d)}`).toBe(0);
      }
    }
  }, 120_000);

  it('has its controls on the Texture tab, lining off by default', () => {
    Object.assign(usePanels.getInitialState(), { inspectorTab: 'texture' });
    const plain = renderToStaticMarkup(React.createElement(InspectorCards, { node: garmentNode('j', 'j', { garment: 'jacket' }, form), threeSceneRef: { current: null } }));
    expect(plain).toMatch(/Inside face/);
    expect(plain).toMatch(/Lining/);
    expect(plain).not.toMatch(/Jump pleat/);
    const lined = renderToStaticMarkup(React.createElement(InspectorCards, { node: jacket, threeSceneRef: { current: null } }));
    expect(lined).toMatch(/Jump pleat/);
    expect(lined).toMatch(/Turn-up/);
  });

  it('laid out as pieces, is sewn up with the garment: every seam closed, nothing crossed', async () => {
    const laid = garmentNode('jacket', 'jacket', { garment: 'jacket', lining: true }, form);
    laid.cloth!.layout = 'pieces';
    const r = await clothRun([form, laid]);
    const m = r.models[0], x = r.sim.x;
    expect(m.warnings ?? []).toEqual([]);
    for (const p of ['frontL', 'frontR', 'back', 'sleeveL', 'sleeveR']) expect(m.groups.some((g) => pieceName(g) === `lining_${p}`), p).toBe(true);
    expect(m.groups.some((g) => g.role === 'facing')).toBe(true);
    // Every seam closed, the shell's and the lining's: with sleeves curled
    // round the bent arm (pieceCurl) and split torso fronts kept forward,
    // widest seam gap drops from ~10.8–13 mm down to ~6.0 mm and every lining
    // point settles inside the shell.
    const piece: string[] = [];
    for (const gr of m.groups) for (const p of gr.particles) piece[p] = gr.name;
    expect(clothCrossings(m.x0, m.tris, m.stitches, (i) => piece[i] ?? '').length).toBe(0);
    const st = (r.sim as unknown as { stitches: Int32Array }).stitches;
    const widest = () => {
      let gap = 0;
      for (let k = 0; k < st.length; k += 2) gap = Math.max(gap, Math.hypot(x[3 * st[k]] - x[3 * st[k + 1]], x[3 * st[k] + 1] - x[3 * st[k + 1] + 1], x[3 * st[k] + 2] - x[3 * st[k + 1] + 2]));
      return gap;
    };
    expect(widest()).toBeLessThan(0.011);
    expect(r.crossings().length).toBe(0);
    r.run(1);
    expect(widest()).toBeLessThan(0.011);
    expect(r.crossings().length).toBe(0);
    expect(outsideShell(m, x)).toBe(0);
  }, 600_000);

  it('settles cleanly as a composite lined shell with zero crossings and lining rendered on the inner face', async () => {
    const r = await clothRun([form, jacket]);
    r.run(1.5);
    const m = r.models[0];
    expect(r.crossings().length).toBe(0);
    expect(liningParticles(m).length).toBe(0);
    expect(r.clearance()).toBeGreaterThan(-0.002);
    // Shell panels render the lining fabric on their inner face and include lining half-thickness.
    const front = m.groups.find((g) => pieceName(g) === 'frontL')!;
    const flex: FlexInfo = { name: front.name, vertadr: 0, vertnum: front.particles.length, elems: front.tris, rgba: front.rgba, material: front.material, flat: front.flat };
    const look = clothPieceLook(jacket, flex, 'frontL');
    expect(look.inside?.material).toBe('taffeta');
    expect(look.insideRgba[0]).toBeLessThan(look.rgba[0]);
    expect(clothPieceHalfThickness(flex, jacket)).toBeCloseTo((CLOTH_MATERIALS.woven.thickness + CLOTH_MATERIALS.taffeta.thickness) * 0.5, 6);
  }, 600_000);
});
