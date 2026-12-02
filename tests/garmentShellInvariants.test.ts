// Invariant-gated checks for garmentShell output: exact surface residual,
// exact cut/seam line function residual, topology, manifoldness, winding,
// exact mirror pairing, panel partitioning, stage postconditions, and zero
// self-crossings across diverse garments and both figures.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { garmentShell } from '../src/utils/cloth/garmentShell';
import { verifyShellInvariants } from '../src/utils/cloth/shellInvariants';
import { clothModel } from '../src/utils/cloth/clothModel';
import { clothCrossings } from './clothIntersections';
import type { BodyFormMeasurements, GarmentDraft } from '../src/types/cloth';

interface InvariantCase {
  label: string;
  draft: GarmentDraft;
  formMeas: Partial<BodyFormMeasurements>;
  expectMirror?: boolean;
}

function checkShellInvariants({ label, draft, formMeas, expectMirror }: InvariantCase) {
  const form = bodyFormNode('form', 'form', formMeas);
  const shell = garmentShell(draft, form.bodyForm!, 0, undefined, [], { checkInvariants: true });
  const inv = shell.invariants!;
  expect(inv, `${label}: shell.invariants populated`).toBeDefined();

  // Standalone verifyShellInvariants agrees on topology, mirror, and crossings.
  const standalone = verifyShellInvariants(shell);
  expect(standalone.ok, `${label}: standalone invariants (${standalone.violations.join('; ')})`).toBe(true);

  expect(inv.topology.points, `${label}: points`).toBeGreaterThan(20);
  expect(inv.topology.tris, `${label}: tris`).toBeGreaterThan(20);

  // 1. Topology, manifoldness, winding, panel partition, and line integrity.
  expect(inv.topology.ok, `${label}: topology (${inv.topology.errors.join('; ')})`).toBe(true);
  expect(inv.topology.degenerateTris, `${label}: degenerate tris`).toBe(0);
  expect(inv.topology.fusedTris, `${label}: fused tris`).toBe(0);
  expect(inv.topology.nonManifoldEdges, `${label}: non-manifold edges`).toBe(0);
  expect(inv.topology.inconsistentWindingEdges, `${label}: inconsistent winding`).toBe(0);
  expect(inv.topology.uncoveredTris, `${label}: uncovered tris`).toBe(0);
  expect(inv.topology.multiPanelTris, `${label}: multi-panel tris`).toBe(0);
  expect(inv.topology.unusedLineVerts, `${label}: unused line verts`).toBe(0);

  // 2. Exact surface invariant: every non-pooled, non-carried vertex lies on fieldPoint === 0.
  expect(inv.surface, `${label}: surface report`).toBeDefined();
  expect(inv.surface!.checked, `${label}: surface vertices checked`).toBeGreaterThan(0);
  expect(
    inv.surface!.ok,
    `${label}: surface p95=${(inv.surface!.p95Residual * 1000).toFixed(3)} mm, max=${(inv.surface!.maxResidual * 1000).toFixed(3)} mm`,
  ).toBe(true);

  // 3. Exact line invariant: every vertex on a cut/seam lies on its exact function f(p) === 0.
  expect(inv.lines, `${label}: line report`).toBeDefined();
  expect(inv.lines!.checked, `${label}: line vertices checked`).toBeGreaterThan(0);
  expect(
    inv.lines!.ok,
    `${label}: lines p95=${(inv.lines!.p95Residual * 1000).toFixed(3)} mm, max=${(inv.lines!.maxResidual * 1000).toFixed(3)} mm`,
  ).toBe(true);

  // 4. Exact mirror pairing invariant.
  if (expectMirror !== undefined) {
    expect(inv.mirror.present, `${label}: mirror present`).toBe(expectMirror);
  }
  expect(inv.mirror.ok, `${label}: mirror (${inv.mirror.errors.join('; ')})`).toBe(true);
  if (inv.mirror.present) {
    expect(inv.mirror.maxError, `${label}: mirror max coord error`).toBeLessThan(1e-7);
    expect(inv.mirror.missingMirroredTris, `${label}: missing mirrored tris`).toBe(0);
  }

  // 5. Stage crossing invariants: 0 self-crossings after each uncross stage and on final shell.
  expect(inv.crossings.count, `${label}: final shell crossings`).toBe(0);
  expect(inv.stages?.length ?? 0, `${label}: stage snapshots recorded`).toBeGreaterThanOrEqual(4);
  for (const st of inv.stages ?? []) {
    expect(st.crossings, `${label}: stage '${st.stage}' crossings`).toBe(0);
  }
  expect(inv.ok, `${label}: overall invariants (${inv.violations.join('; ')})`).toBe(true);

  // 6. Built model starts with 0 self-crossings.
  const g = garmentNode('g', 'g', draft, form);
  const model = clothModel(g, new THREE.Matrix4(), [form, g]);
  const piece: string[] = [];
  for (const gr of model.groups) for (const p of gr.particles) piece[p] = gr.name;
  expect(clothCrossings(model.x0, model.tris, model.stitches, (i) => piece[i] ?? '').length, `${label}: start crossings`).toBe(0);
}

describe('garmentShell geometric & topological invariants', () => {
  const cases: InvariantCase[] = [
    { label: 'tshirt female', draft: { garment: 'tshirt' }, formMeas: { figure: 'female' }, expectMirror: true },
    { label: 'tshirt male', draft: { garment: 'tshirt' }, formMeas: { figure: 'male' }, expectMirror: true },
    { label: 'dress female', draft: { garment: 'dress' }, formMeas: { figure: 'female' }, expectMirror: true },
    { label: 'skirt female', draft: { garment: 'skirt' }, formMeas: { figure: 'female' } },
    { label: 'jacket male', draft: { garment: 'jacket', trims: [] }, formMeas: { figure: 'male' }, expectMirror: true },
    {
      label: 'jacket collared & lapped female',
      draft: { garment: 'jacket', trims: [], collar: { stand: 0.03, fall: 0.045 }, lapel: { width: 0.075 } },
      formMeas: { figure: 'female' },
      expectMirror: true,
    },
    { label: 'raglan sleeved tshirt female', draft: { garment: 'tshirt', sleeveCut: 'raglan', sleeve: 0.45 }, formMeas: { figure: 'female' }, expectMirror: true },
    { label: 'asymmetric tshirt female', draft: { garment: 'tshirt', sleeveL: 0.21 }, formMeas: { figure: 'female' }, expectMirror: false },
    { label: 'trousers female', draft: { garment: 'trousers' }, formMeas: { figure: 'female' }, expectMirror: true },
    { label: 'trousers male', draft: { garment: 'trousers' }, formMeas: { figure: 'male' }, expectMirror: true },
    {
      label: 'jumpsuit female',
      draft: { garment: 'tshirt', legs: true, length: 0.95, flare: 0.8, material: 'woven', ease: 0.14 },
      formMeas: { figure: 'female' },
      expectMirror: true,
    },
    { label: 'hat female', draft: { garment: 'hat' }, formMeas: { figure: 'female' } },
    { label: 'sock male', draft: { garment: 'sock' }, formMeas: { figure: 'male' } },
  ];

  for (const c of cases) {
    it(c.label, () => {
      checkShellInvariants(c);
    }, 120_000);
  }
});
