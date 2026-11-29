// A lined garment: its lining drafted from the shell less the facings, the
// facings along its openings and neckline, sewn inside it so nothing of the
// lining shows (GarmentDraft.lining). A lining used to be faked as a second
// garment on a lower layer: it filled the lapel V, hung past the cuffs, and
// was cut as a whole garment with no facings.

import * as THREE from 'three';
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

/** The nearest point on a triangle to `p`, and the triangle's normal there (wound out). */
function nearestOn(p: number[], A: number[], B: number[], C: number[]) {
  const sub = (u: number[], v: number[]) => [u[0] - v[0], u[1] - v[1], u[2] - v[2]];
  const dot = (u: number[], v: number[]) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const ab = sub(B, A), ac = sub(C, A), ap = sub(p, A);
  const d3 = dot(ab, ab), d4 = dot(ab, ac), d5 = dot(ac, ac), den = d3 * d5 - d4 * d4;
  const v = den > 1e-14 ? (d5 * dot(ab, ap) - d4 * dot(ac, ap)) / den : 0;
  const w = den > 1e-14 ? (d3 * dot(ac, ap) - d4 * dot(ab, ap)) / den : 0;
  if (v < 0 || w < 0 || v + w > 1) {
    // Off the face: the nearest of its three edges.
    let best = { d: Infinity, q: A };
    for (const [P, Q] of [[A, B], [B, C], [C, A]]) {
      const e = sub(Q, P), t = Math.max(0, Math.min(1, dot(sub(p, P), e) / Math.max(1e-18, dot(e, e))));
      const q = [P[0] + e[0] * t, P[1] + e[1] * t, P[2] + e[2] * t], d = Math.hypot(...sub(p, q));
      if (d < best.d) best = { d, q };
    }
    return { q: best.q, d: best.d, n: cross(ab, ac) };
  }
  const q = [A[0] + ab[0] * v + ac[0] * w, A[1] + ab[1] * v + ac[1] * w, A[2] + ab[2] * v + ac[2] * w];
  return { q, d: Math.hypot(...sub(p, q)), n: cross(ab, ac) };
}
const cross = (u: number[], v: number[]) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];

/** How many lining particles are outside the shell: on the outer side of the shell triangle nearest them. */
function outsideShell(m: ClothModel, x: ArrayLike<number>): number {
  const st = shellTris(m);
  let out = 0;
  for (const p of liningParticles(m)) {
    const P = pos(m, x, p);
    let best = { d: Infinity, s: 0 };
    for (let t = 0; t < st.length; t += 3) {
      const [A, B, C] = [0, 1, 2].map((c) => pos(m, x, st[t + c]));
      if (Math.abs(A[2] - P[2]) > 0.1) continue;
      const h = nearestOn(P, A, B, C);
      if (h.d < best.d) best = { d: h.d, s: (P[0] - h.q[0]) * h.n[0] + (P[1] - h.q[1]) * h.n[1] + (P[2] - h.q[2]) * h.n[2] };
    }
    if (best.s > 0) out++;
  }
  return out;
}

/** The shell's points along a line of one of its panels (by its flat edges). */
function linePoints(m: ClothModel, panel: string, line: string): number[] {
  const g = m.groups.find((q) => pieceName(q) === panel)!, f = g.flat!, n = f.outline.length, out = new Set<number>();
  f.edges!.forEach((e, k) => { if (e.line === line) { out.add(g.particles[f.outline[k]]); out.add(g.particles[f.outline[(k + 1) % n]]); } });
  return [...out];
}

const asPattern = (m: ClothModel): PatternPiece[] => m.groups.filter((g) => g.flat).map((g) => ({ ...g.flat!, name: pieceName(g), fabric: g.material, ...(g.role === 'lining' ? { use: 'lining' as const } : {}) }));

describe('a lined garment', () => {
  it('is drafted: a lining piece per panel in the lining fabric, facings in the garment\'s, all inside the shell', () => {
    const shellPanels = model.groups.filter((g) => !g.role).map(pieceName);
    for (const p of ['frontL', 'frontR', 'back', 'sleeveL', 'sleeveR']) {
      expect(shellPanels).toContain(p);
      expect(group(`lining_${p}`).role).toBe('lining');
      expect(group(`lining_${p}`).material).toBe('taffeta');
    }
    for (const p of ['facing_frontL', 'facing_frontR', 'facing_back']) {
      expect(group(p).role).toBe('facing');
      expect(group(p).material).toBe('woven');
    }
    // The lining is cut back from the opening by the facing and from the hem by the turn-up: smaller than its panel.
    const area = (g: ClothRenderGroup) => { let s = 0; for (let t = 0; t < g.tris.length; t += 3) { const [p, q, r] = [0, 1, 2].map((c) => g.flat!.uv[g.tris[t + c]]); s += Math.abs((q[0] - p[0]) * (r[1] - p[1]) - (r[0] - p[0]) * (q[1] - p[1])) / 2; } return s; };
    expect(area(group('lining_frontL'))).toBeLessThan(0.85 * area(group('frontL')));
    // Every lining point starts inside the shell; the facings are held to it, and the lining's edges.
    expect(outsideShell(model, model.x0)).toBe(0);
    const facingPts = new Set(model.groups.filter((g) => g.role === 'facing').flatMap((g) => g.particles));
    const tacked = new Set(model.tacks!.map((t) => t.particle));
    expect([...facingPts].every((p) => tacked.has(p))).toBe(true);
    expect(model.tacks!.filter((t) => facingPts.has(t.particle)).every((t) => t.offset < 0)).toBe(true);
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
    expect((r.lining as { ease: number }).ease).toBeCloseTo(2 * Math.PI * liningStart(0.0015), 3);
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
    expect(m.groups.some((g) => g.role === 'lining')).toBe(true);
    // Every seam closed to less than an unlined jacket's pieces leave open (4 cm).
    const st = (r.sim as unknown as { stitches: Int32Array }).stitches;
    let gap = 0;
    for (let k = 0; k < st.length; k += 2) gap = Math.max(gap, Math.hypot(x[3 * st[k]] - x[3 * st[k + 1]], x[3 * st[k] + 1] - x[3 * st[k + 1] + 1], x[3 * st[k] + 2] - x[3 * st[k + 1] + 2]));
    expect(gap).toBeLessThan(0.04);
    expect(r.crossings().length).toBe(0);
    r.run(1);
    expect(r.crossings().length).toBe(0);
    expect(outsideShell(m, x)).toBe(0);
  }, 900_000);

  it('settles with the lining inside the shell, crossing nothing, showing at no opening', async () => {
    const r = await clothRun([form, jacket]);
    r.run(1.5);
    const m = r.models[0], x = r.sim.x;
    expect(r.crossings().length).toBe(0);
    expect(outsideShell(m, x)).toBe(0);
    const lin = liningParticles(m);
    // Not below the hem: it is sewn to the turn-up's edge.
    const hemZ = Math.min(...linePoints(m, 'back', 'hem').map((p) => x[3 * p + 2]));
    const linZ = Math.min(...lin.map((p) => x[3 * p + 2]));
    expect(linZ - hemZ).toBeGreaterThan(0.02);
    // Not past the cuffs: every point of a sleeve's lining short of its cuff, along the arm.
    for (const side of ['L', 'R']) {
      const cuff = linePoints(m, `sleeve${side}`, `cuff${side}`), arm = linePoints(m, `sleeve${side}`, `armhole${side}`);
      const mean = (ps: number[]) => [0, 1, 2].map((c) => ps.reduce((s, p) => s + x[3 * p + c], 0) / ps.length);
      const C = mean(cuff), A = mean(arm), L = Math.hypot(C[0] - A[0], C[1] - A[1], C[2] - A[2]), d = [0, 1, 2].map((c) => (C[c] - A[c]) / L);
      const sleeveLining = [...new Set(m.groups.find((g) => pieceName(g) === `lining_sleeve${side}`)!.particles)];
      const past = Math.max(...sleeveLining.map((p) => (x[3 * p] - C[0]) * d[0] + (x[3 * p + 1] - C[1]) * d[1] + (x[3 * p + 2] - C[2]) * d[2]));
      expect(past).toBeLessThan(0);
      // And a turn-up's width (most of it) back from the cuff's edge.
      let near = Infinity;
      for (const p of sleeveLining) for (const q of cuff) near = Math.min(near, Math.hypot(x[3 * p] - x[3 * q], x[3 * p + 1] - x[3 * q + 1], x[3 * p + 2] - x[3 * q + 2]));
      expect(near).toBeGreaterThan(0.025);
    }
    // Not at the open front: kept a facing's width (most of it) back from the opening's edge.
    const opening = [...linePoints(m, 'frontL', 'opening'), ...linePoints(m, 'frontR', 'opening')];
    let nearest = Infinity;
    for (const p of lin) for (const q of opening) nearest = Math.min(nearest, Math.hypot(x[3 * p] - x[3 * q], x[3 * p + 1] - x[3 * q + 1], x[3 * p + 2] - x[3 * q + 2]));
    expect(nearest).toBeGreaterThan(0.035);
    expect(r.clearance()).toBeGreaterThan(-0.002);
  }, 600_000);
});
