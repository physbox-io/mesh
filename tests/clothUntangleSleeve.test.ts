/**
 * Cloth hung through an eased sleeve is untangled before it is first shown.
 * The urban collection's handbag as it was once modelled (its handles 3 cm
 * over the bare arm, a little below the elbow) starts through the hoodie's
 * sleeve, which since its elbow ease is cut longer over the elbow than the
 * arm it is modelled on: the settle has to bring it out, as it does any cloth a
 * builder or a user puts through other cloth.
 */
import { describe, expect, it } from 'vitest';
import { clothRun } from './clothSimHarness';
import { handbag, urbanCollectionPreset } from '../src/presets/urbanCollection';
import { formLimbs } from '../src/utils/cloth/formLimbs';
import { findCrossings, untangleMesh } from '../src/utils/cloth/clothUntangle';
import type { SceneNode } from '../src/types';

describe('cloth started through an eased sleeve', () => {
  it('is untangled by the settle: a handbag modelled through the sleeve', async () => {
    const nodes = structuredClone(urbanCollectionPreset.nodes) as SceneNode[];
    const form = nodes.find((n) => n.id === 'formB')!, hoodie = nodes.find((n) => n.id === 'hoodie')!, cutoffs = nodes.find((n) => n.id === 'cutoffs')!;
    const fm = form.bodyForm!, arm = formLimbs(fm).armL;
    const bag = handbag('handbag', fm, form.pos![0], 2, hoodie, { s: arm.path.jointAt + 0.18 * (arm.length - arm.path.jointAt), over: 0.03 });
    const r = await clothRun([form, cutoffs, hoodie, bag]);
    const sim = r.sim as unknown as { n: number; x: Float64Array; tris: Int32Array; stitches: Int32Array; untangled?: { before: number; after: number } };
    const group = new Array<string>(sim.n);
    let base = 0;
    for (const m of r.models) { for (const g of m.groups) for (const i of g.particles) group[base + i] = g.name; base += m.invMass.length; }
    const pairs: Record<string, number> = {};
    for (const c of findCrossings(sim.x, untangleMesh(sim.n, sim.tris, sim.stitches))) {
      const k = [group[c.a], group[sim.tris[3 * c.t]]].sort().join(' x ');
      pairs[k] = (pairs[k] ?? 0) + 1;
    }
    expect(pairs, `as first shown (untangle ${JSON.stringify(sim.untangled)})`).toEqual({});
  }, 1_200_000);
});
