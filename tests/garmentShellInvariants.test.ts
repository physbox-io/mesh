// Invariant-gated checks for garmentShell output: topology, manifoldness,
// exact mirror pairing, panel partitioning, line integrity, and zero
// self-crossings across representative garments and both figures.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { garmentShell } from '../src/utils/cloth/garmentShell';
import { clothModel } from '../src/utils/cloth/clothModel';
import { clothCrossings } from './clothIntersections';
import type { BodyFormMeasurements, GarmentDraft } from '../src/types/cloth';

function checkShellInvariants(label: string, draft: GarmentDraft, formMeas: Partial<BodyFormMeasurements>) {
  const form = bodyFormNode('form', 'form', formMeas);
  const shell = garmentShell(draft, form.bodyForm!);
  const nPts = shell.points.length;
  const nTris = shell.tris.length / 3;
  expect(nPts, `${label}: points`).toBeGreaterThan(20);
  expect(nTris, `${label}: tris`).toBeGreaterThan(20);

  // 1. No degenerate, out-of-range, or fused (duplicate-vertex-set) triangles.
  const triKeys = new Set<string>();
  const edgeUse = new Map<string, number>();
  const dirEdges = new Map<string, number>();
  const usedVerts = new Set<number>();
  for (let t = 0; t < shell.tris.length; t += 3) {
    const a = shell.tris[t], b = shell.tris[t + 1], c = shell.tris[t + 2];
    expect(a >= 0 && a < nPts && b >= 0 && b < nPts && c >= 0 && c < nPts, `${label}: tri ${t / 3} bounds`).toBe(true);
    expect(a !== b && b !== c && c !== a, `${label}: tri ${t / 3} distinct`).toBe(true);
    usedVerts.add(a); usedVerts.add(b); usedVerts.add(c);
    const pa = shell.points[a], pb = shell.points[b], pc = shell.points[c];
    const ux = pb[0] - pa[0], uy = pb[1] - pa[1], uz = pb[2] - pa[2];
    const vx = pc[0] - pa[0], vy = pc[1] - pa[1], vz = pc[2] - pa[2];
    const area2 = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
    expect(area2, `${label}: tri ${t / 3} positive area`).toBeGreaterThan(1e-10);

    const sorted = [a, b, c].sort((x, y) => x - y).join(',');
    expect(triKeys.has(sorted), `${label}: duplicate/fused tri ${sorted}`).toBe(false);
    triKeys.add(sorted);

    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      const uk = u < v ? `${u},${v}` : `${v},${u}`;
      edgeUse.set(uk, (edgeUse.get(uk) ?? 0) + 1);
      const dk = `${u}->${v}`;
      dirEdges.set(dk, (dirEdges.get(dk) ?? 0) + 1);
    }
  }

  // 2. Manifoldness: every edge used at most twice, and every directed edge used once (consistent winding).
  for (const [ek, count] of edgeUse) {
    expect(count, `${label}: non-manifold edge ${ek}`).toBeLessThanOrEqual(2);
  }
  for (const [dk, count] of dirEdges) {
    expect(count, `${label}: inconsistent winding on edge ${dk}`).toBe(1);
  }

  // 3. Panel partition: non-empty, unique names, covers every triangle exactly once.
  const panelNames = shell.panels.map((p) => p.name);
  expect(new Set(panelNames).size, `${label}: unique panel names`).toBe(panelNames.length);
  const covered = new Uint8Array(nTris);
  for (const p of shell.panels) {
    expect(p.tris.length, `${label}: panel ${p.name} non-empty`).toBeGreaterThan(0);
    for (const ti of p.tris) {
      expect(ti >= 0 && ti < nTris, `${label}: panel ${p.name} tri ${ti} in range`).toBe(true);
      expect(covered[ti], `${label}: tri ${ti} in multiple panels`).toBe(0);
      covered[ti] = 1;
    }
  }
  for (let ti = 0; ti < nTris; ti++) {
    expect(covered[ti], `${label}: tri ${ti} uncovered by panels`).toBe(1);
  }

  // 4. Seam & edge line integrity: all path vertices exist and are used by the mesh.
  for (const l of [...shell.seams, ...shell.edges]) {
    expect(l.path.length, `${label}: line ${l.name} has >= 2 verts`).toBeGreaterThanOrEqual(2);
    for (const q of l.path) {
      expect(usedVerts.has(q), `${label}: line ${l.name} vert ${q} used`).toBe(true);
    }
  }

  // 5. Exact mirror pairs (when shell.mirror is present).
  if (shell.mirror) {
    const m = shell.mirror;
    expect(m.length, `${label}: mirror length`).toBe(nPts);
    for (let i = 0; i < nPts; i++) {
      const j = m[i];
      expect(j >= 0 && j < nPts, `${label}: mirror[${i}] in range`).toBe(true);
      expect(m[j], `${label}: mirror involution at ${i}`).toBe(i);
      const pi = shell.points[i], pj = shell.points[j];
      expect(Math.abs(pi[0] + pj[0]), `${label}: mirror X at ${i}`).toBeLessThan(1e-7);
      expect(Math.abs(pi[1] - pj[1]), `${label}: mirror Y at ${i}`).toBeLessThan(1e-7);
      expect(Math.abs(pi[2] - pj[2]), `${label}: mirror Z at ${i}`).toBeLessThan(1e-7);
    }
    for (let t = 0; t < shell.tris.length; t += 3) {
      const ma = m[shell.tris[t]], mb = m[shell.tris[t + 1]], mc = m[shell.tris[t + 2]];
      const key = [ma, mb, mc].sort((x, y) => x - y).join(',');
      expect(triKeys.has(key), `${label}: mirrored tri ${key} exists`).toBe(true);
    }
  }

  // 6. Built model starts with 0 self-crossings.
  const g = garmentNode('g', 'g', draft, form);
  const model = clothModel(g, new THREE.Matrix4(), [form, g]);
  const piece: string[] = [];
  for (const gr of model.groups) for (const p of gr.particles) piece[p] = gr.name;
  expect(clothCrossings(model.x0, model.tris, model.stitches, (i) => piece[i] ?? '').length, `${label}: start crossings`).toBe(0);
}

describe('garmentShell geometric & topological invariants', () => {
  const cases: [string, GarmentDraft, Partial<BodyFormMeasurements>][] = [
    ['tshirt female', { garment: 'tshirt' }, { figure: 'female' }],
    ['tshirt male', { garment: 'tshirt' }, { figure: 'male' }],
    ['dress female', { garment: 'dress' }, { figure: 'female' }],
    ['skirt female', { garment: 'skirt' }, { figure: 'female' }],
    ['jacket male', { garment: 'jacket', trims: [] }, { figure: 'male' }],
    ['trousers female', { garment: 'trousers' }, { figure: 'female' }],
    ['trousers male', { garment: 'trousers' }, { figure: 'male' }],
    ['hat female', { garment: 'hat' }, { figure: 'female' }],
    ['sock male', { garment: 'sock' }, { figure: 'male' }],
  ];

  for (const [label, draft, formMeas] of cases) {
    it(label, () => {
      checkShellInvariants(label, draft, formMeas);
    }, 120_000);
  }
});
