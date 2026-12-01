// Inserts let into slits (GarmentDraft.inserts) in layout: 'pieces':
// placed flat beside their slit (stood off along the slit's outward normal),
// with zero initial stretch and sewTime stitches to the host panels' lip copies.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import { pieceDetails } from '../src/utils/cloth/garmentReadBack';
import { godetOutline } from '../src/utils/cloth/garmentInserts';
import { layoutPattern, type PatternPiece } from '../src/utils/cloth/patternSvg';
import { edgeRuns, placeNotches } from '../src/utils/cloth/patternNotches';
import { patternLayoutOptions } from '../src/utils/cloth/patternExport';
import type { GarmentDraft } from '../src/types/cloth';
import { clothCrossings } from './clothIntersections';

const woven: GarmentDraft = { garment: 'tshirt', material: 'woven', sleeveCut: 'cutOn' };

function buildPieces(draft: GarmentDraft, figure: 'male' | 'female' = 'male') {
  const form = bodyFormNode('form', 'form', { figure });
  const g = garmentNode('g', 'g', draft, form);
  g.cloth = { ...g.cloth!, layout: 'pieces' };
  const m = clothModel(g, new THREE.Matrix4(), [form, g]);
  const owner: string[] = [];
  for (const gr of m.groups) for (const p of gr.particles) owner[p] = gr.name;
  const pieces: PatternPiece[] = m.groups
    .filter((gr) => gr.flat)
    .map((gr) => ({ name: gr.name.split('__')[1], ...gr.flat!, garment: 'g', fabric: gr.material }));
  const details = pieceDetails(m.groups, draft);
  const crossings = clothCrossings(m.x0, m.tris, m.stitches, (i) => owner[i] ?? '').length;
  return { m, pieces, details, crossings };
}

function pos3(x0: Float64Array, p: number): [number, number, number] {
  return [x0[3 * p], x0[3 * p + 1], x0[3 * p + 2]];
}

function expectFlatAndUnstretched(x0: Float64Array, particles: number[], tris: number[], uv: number[][]) {
  expect(particles.length).toBeGreaterThan(3);
  expect(tris.length).toBeGreaterThan(0);

  // Every triangle edge's initial 3D length matches its flat 2D uv length.
  let maxLenErr = 0;
  for (let t = 0; t < tris.length; t += 3) {
    const tri = [tris[t], tris[t + 1], tris[t + 2]];
    for (let e = 0; e < 3; e++) {
      const a = tri[e], b = tri[(e + 1) % 3];
      const pa = pos3(x0, particles[a]), pb = pos3(x0, particles[b]);
      const d3 = Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]);
      const d2 = Math.hypot(uv[a][0] - uv[b][0], uv[a][1] - uv[b][1]);
      maxLenErr = Math.max(maxLenErr, Math.abs(d3 - d2));
    }
  }
  expect(maxLenErr).toBeLessThan(1e-6);

  // All vertices are coplanar (lie in the plane of the first non-degenerate triangle).
  const p0 = pos3(x0, particles[tris[0]]);
  const p1 = pos3(x0, particles[tris[1]]);
  const p2 = pos3(x0, particles[tris[2]]);
  const u = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
  const v = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
  const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const nl = Math.hypot(n[0], n[1], n[2]);
  expect(nl).toBeGreaterThan(1e-10);
  const nu = [n[0] / nl, n[1] / nl, n[2] / nl];
  let maxPlaneErr = 0;
  for (const p of particles) {
    const q = pos3(x0, p);
    const d = Math.abs((q[0] - p0[0]) * nu[0] + (q[1] - p0[1]) * nu[1] + (q[2] - p0[2]) * nu[2]);
    maxPlaneErr = Math.max(maxPlaneErr, d);
  }
  expect(maxPlaneErr).toBeLessThan(1e-6);
}

describe('inserts in layout: pieces', () => {
  it('places woven cut-on underarm gussets flat with sewTime stitches and no not-placed warning', () => {
    const { m, pieces, details, crossings } = buildPieces(woven);
    expect(m.laidOut).toBe(true);
    expect((m.warnings ?? []).some((w) => /not placed/i.test(w))).toBe(false);
    expect(crossings).toBe(0);

    expect(details.map((d) => d.name).sort()).toEqual(['back', 'front', 'gussetL', 'gussetR']);
    const panelParticles = new Map<string, Set<number>>();
    for (const gr of m.groups) panelParticles.set(gr.name.split('__')[1], new Set(gr.particles));

    for (const name of ['gussetL', 'gussetR']) {
      const gr = m.groups.find((g) => g.name === `g__${name}`)!;
      expect(gr).toBeDefined();
      expect(gr.flat).toBeDefined();

      // Separate particles (not welded/shared with front or back).
      for (const p of gr.particles) {
        expect(panelParticles.get('front')!.has(p)).toBe(false);
        expect(panelParticles.get('back')!.has(p)).toBe(false);
      }

      // Flat and exact cut lengths.
      expectFlatAndUnstretched(m.x0, gr.particles, gr.tris, gr.flat!.uv);

      // Sewing stitches (at sewTime) connecting the gusset to both front and back lip particles.
      const gussetSet = new Set(gr.particles);
      const stitchedPanels = new Set<string>();
      let stitchCount = 0;
      for (let k = 0; k < m.stitchSew.length; k++) {
        const a = m.stitches[2 * k], b = m.stitches[2 * k + 1];
        const other = gussetSet.has(a) ? b : gussetSet.has(b) ? a : -1;
        if (other < 0) continue;
        stitchCount++;
        expect(m.stitchSew[k]).toBe(m.sewTime);
        expect(m.stitchSew[k]).toBeGreaterThan(0);
        if (panelParticles.get('front')!.has(other)) stitchedPanels.add('front');
        if (panelParticles.get('back')!.has(other)) stitchedPanels.add('back');
      }
      expect(stitchCount).toBeGreaterThan(4);
      expect([...stitchedPanels].sort()).toEqual(['back', 'front']);

      // Pattern edges marked sewn to both panels.
      const gp = pieces.find((p) => p.name === name)!;
      const to = new Set((gp.edges ?? []).flatMap((e) => (e.sewn ? e.to ?? [] : [])));
      expect([...to].sort()).toEqual(['back', 'front']);
      expect((gp.edges ?? []).every((e) => e.sewn)).toBe(true);
    }

    // Mirror pairing and notches carry through in pieces layout.
    const L = layoutPattern(pieces, { ...patternLayoutOptions(), fold: true });
    const g = L.pieces.find((q) => q.names.includes('gussetL'))!;
    expect(g.names.sort()).toEqual(['gussetL', 'gussetR']);
    expect(g.cut).toMatch(/Cut 2/);
    const notches = placeNotches(pieces, pieces.map(() => new Set()));
    const on = (name: string, line: string) => {
      const i = pieces.findIndex((p) => p.name === name);
      return notches[i].filter((x) => pieces[i].edges![x.k]?.line === line).length;
    };
    expect(on('gussetL', 'gussetL')).toBeGreaterThan(0);
    expect(on('front', 'gussetL') + on('back', 'gussetL')).toBe(on('gussetL', 'gussetL'));
  });

  it('places explicit skirt godets with custom fabric/colour flat, sewn on two sides and free at the hem', () => {
    const rgba: [number, number, number, number] = [0.8, 0.2, 0.3, 1];
    const draft: GarmentDraft = {
      garment: 'skirt',
      inserts: [{
        name: 'godet',
        along: 'side',
        at: 1,
        outline: [[0, 0], [0.25, -0.1], [0.25, 0], [0.25, 0.1]],
        ends: [0, 2],
        material: 'silkCharmeuse',
        rgba,
      }],
    };
    const { m, pieces, details, crossings } = buildPieces(draft);
    expect((m.warnings ?? []).some((w) => /not placed/i.test(w))).toBe(false);
    expect(crossings).toBe(0);
    expect(details.map((d) => d.name).sort()).toEqual(['back', 'front', 'godetL', 'godetR']);

    for (const name of ['godetL', 'godetR']) {
      const gr = m.groups.find((g) => g.name === `g__${name}`)!;
      expect(gr.material).toBe('silkCharmeuse');
      expect(gr.rgba).toEqual(rgba);
      expectFlatAndUnstretched(m.x0, gr.particles, gr.tris, gr.flat!.uv);

      const gp = pieces.find((p) => p.name === name)!;
      expect(edgeRuns(gp).filter((r) => r.edge.sewn).length).toBe(2);
      expect((gp.edges ?? []).some((e) => !e.sewn)).toBe(true);
    }
  });

  it('places a trouser crotch gusset flat with sewTime stitches and no crossings', () => {
    const draft: GarmentDraft = {
      garment: 'trousers',
      inserts: [{
        name: 'gusset',
        along: 'centre',
        near: [0, 0, 0.75],
        outline: [[0, 0], [0.06, -0.04], [0.12, 0], [0.06, 0.04]],
      }],
    };
    const { m, details, crossings } = buildPieces(draft);
    expect((m.warnings ?? []).some((w) => /not placed/i.test(w))).toBe(false);
    expect(crossings).toBe(0);
    expect(details.some((d) => d.name === 'gusset')).toBe(true);

    const gr = m.groups.find((g) => g.name === 'g__gusset')!;
    expectFlatAndUnstretched(m.x0, gr.particles, gr.tris, gr.flat!.uv);
    const gussetSet = new Set(gr.particles);
    let stitched = 0;
    for (let k = 0; k < m.stitchSew.length; k++) {
      if (gussetSet.has(m.stitches[2 * k]) || gussetSet.has(m.stitches[2 * k + 1])) {
        stitched++;
        expect(m.stitchSew[k]).toBe(m.sewTime);
      }
    }
    expect(stitched).toBeGreaterThan(4);
  });

  it('places a curved-base hem-slit godet on an open slit flat with sewTime stitches and no crossings', () => {
    const draft: GarmentDraft = {
      garment: 'skirt',
      curves: [{ name: 'frontSlit', kind: 'open', points: [[0, -0.25, 0.72], [0, -0.25, 0.45]] }],
      inserts: [{ name: 'godet', along: 'frontSlit', outline: godetOutline(0.22, 0.18, 0.03) }],
    };
    const { m, pieces, details, crossings } = buildPieces(draft, 'female');
    expect((m.warnings ?? []).some((w) => /not placed/i.test(w))).toBe(false);
    expect(crossings).toBe(0);
    expect(details.some((d) => d.name === 'godet')).toBe(true);

    const gr = m.groups.find((g) => g.name === 'g__godet')!;
    expectFlatAndUnstretched(m.x0, gr.particles, gr.tris, gr.flat!.uv);

    const godetSet = new Set(gr.particles);
    let stitched = 0;
    for (let k = 0; k < m.stitchSew.length; k++) {
      if (godetSet.has(m.stitches[2 * k]) || godetSet.has(m.stitches[2 * k + 1])) {
        stitched++;
        expect(m.stitchSew[k]).toBe(m.sewTime);
      }
    }
    expect(stitched).toBeGreaterThan(4);

    const gp = pieces.find((p) => p.name === 'godet')!;
    const sewnRuns = edgeRuns(gp).filter((r) => r.edge.sewn);
    expect(sewnRuns.reduce((s, r) => s + r.length, 0)).toBeGreaterThan(0.35);
    expect(sewnRuns.flatMap((r) => r.edge.to ?? [])).toContain('front');
    expect((gp.edges ?? []).some((e) => !e.sewn)).toBe(true);
  });
});
