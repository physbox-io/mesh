// A wide button stand modelled through the front it laps over. The strip a
// buttoned opening's lapping front runs on over the other was meshed two rows
// across whatever its width, so at 0.18 m (a double-breasted lap) its 9 cm
// triangles were chords round the chest that sagged ~7 mm through a front
// they were held 3.5 mm off: 241-288 crossings at the start (female), 580-679
// (male), the notched and plain jacket alike. Meshed as fine as the front, a
// female front's waist dart still folded it: laid through the front's flat
// pattern, its far rows fell in the wedge the dart takes out and all came to
// rest on one leg of it (3 crossings). Now laid across the front as worn, it
// starts clear at every width up to 0.18 m on either figure. Wider than the
// front is across near the top of the opening (0.25 m), it runs off the
// front's edge, and says so. Counted as tests/clothIntersections counts it.
//
// Its top was cut square to the opening at the opening's end, so it stopped
// short of the neckline and left a wedge of the under front bare beside it:
// 6-14 mm deep at its far edge as it comes, 47-63 mm at 0.1 m, 68-88 mm at
// 0.18 m. A lap is cut in one with its front, so its top is the neckline run
// on across it to the under front's (now 3-4 mm off it, the lap's own
// offset, wherever the neckline runs), and where a lapel goes on from the
// break, the lap ends there (followed up the lapel's edge instead, a stand
// ran 14-25 cm up the chest beside it). Measured on its outline as cut.

import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import type { GarmentDraft } from '../src/types/cloth';
import { clothCrossings } from './clothIntersections';

const buttons = (stand: number | undefined) => [{ kind: 'button' as const, along: 'opening', fastened: true, ...(stand === undefined ? {} : { stand }) }];
const jacket = (stand: number | undefined, lapels: boolean): GarmentDraft => ({ garment: 'jacket', ...(lapels ? { lapels: {}, collar: {} } : {}), trims: buttons(stand) });
type V3 = number[];
const segDist = (p: V3, a: V3, b: V3) => {
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], ap = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
  const t = Math.max(0, Math.min(1, (ab[0] * ap[0] + ab[1] * ap[1] + ab[2] * ap[2]) / (ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2 || 1)));
  return Math.hypot(a[0] + ab[0] * t - p[0], a[1] + ab[1] * t - p[1], a[2] + ab[2] * t - p[2]);
};

function atStart(d: GarmentDraft, figure: 'female' | 'male') {
  const form = bodyFormNode('form', 'form', { figure });
  const g = garmentNode('g', 'g', d, form);
  const m = clothModel(g, new THREE.Matrix4(), [form, g]);
  const piece: string[] = [];
  for (const gr of m.groups) for (const p of gr.particles) piece[p] = gr.name;
  const X = (p: number) => [m.x0[3 * p], m.x0[3 * p + 1], m.x0[3 * p + 2]];
  // The stand's top edge as cut: on round its outline from the top of the opening (across 0) to its far edge.
  const st = m.groups.find((gr) => gr.name.endsWith('__stand_frontR'))!, { uv, outline } = st.flat!;
  const width = Math.max(...uv.map((q) => q[0]));
  const k0 = outline.reduce((b, l, k) => (uv[l][0] < 1e-9 && uv[l][1] > uv[outline[b]][1] ? k : b), 0);
  const topEdge: number[] = [];
  for (let k = k0; k < outline.length; k++) { topEdge.push(outline[k]); if (uv[outline[k]][0] > width - 1e-9) break; }
  const breakAt = uv[outline[k0]][1];
  // How far it is from the under front's edge where it should end on it (within the neck: 6 cm across), and how far past the opening's top it runs.
  const under = new Set(m.groups.find((gr) => gr.name.endsWith('__frontL'))!.particles), uses = new Map<string, number>();
  for (let t = 0; t < m.tris.length; t += 3) {
    const ids = [m.tris[t], m.tris[t + 1], m.tris[t + 2]];
    if (!ids.every((i) => under.has(i))) continue;
    for (let e = 0; e < 3; e++) { const a = ids[e], b = ids[(e + 1) % 3], k = a < b ? `${a},${b}` : `${b},${a}`; uses.set(k, (uses.get(k) ?? 0) + 1); }
  }
  const edge = [...uses].filter(([, n]) => n === 1).map(([k]) => k.split(',').map(Number));
  const bare = Math.max(...topEdge.filter((l) => uv[l][0] <= 0.06).map((l) => Math.min(...edge.map(([a, b]) => segDist(X(st.particles[l]), X(a), X(b))))));
  const pastBreak = Math.max(...topEdge.map((l) => uv[l][1] - breakAt));
  const apexZ = X(st.particles[outline[k0]])[2];
  const topZ = Math.max(...topEdge.map((l) => X(st.particles[l])[2]));
  return { crossings: clothCrossings(m.x0, m.tris, m.stitches, (i) => piece[i] ?? '').length, warnings: (m.warnings ?? []).filter((w) => w.includes('.stand ')), bare, pastBreak, apexZ, topZ };
}

describe('a button stand is modelled clear of the fronts', () => {
  it('at any width up to a double-breasted lap, either figure, with lapels or without', () => {
    for (const lapels of [true, false]) for (const stand of [undefined, 0.05, 0.1, 0.14, 0.18]) for (const figure of ['female', 'male'] as const) {
      const r = atStart(jacket(stand, lapels), figure);
      const what = `${figure} ${lapels ? 'notched' : 'plain'} stand ${stand ?? 'default'}`;
      expect(r.crossings, what).toBe(0);
      expect(r.warnings).toEqual([]);
      // Its top on the neckline, or ending at the break below a lapel.
      if (lapels) expect(r.pastBreak, what).toBeLessThan(0.01);
      else expect(r.bare, what).toBeLessThan(0.006);
    }
  }, 600_000);

  it('its top cut to the neckline under a collar, on a shirt\'s, round a shawl\'s break', () => {
    for (const stand of [undefined, 0.1, 0.18]) for (const figure of ['female', 'male'] as const) {
      const what = `${figure} stand ${stand ?? 'default'}`;
      for (const d of [{ garment: 'jacket', collar: {}, trims: buttons(stand) }, { garment: 'tshirt', opening: true, trims: buttons(stand) }] as GarmentDraft[]) {
        const r = atStart(d, figure);
        expect(r.crossings, `${d.garment} ${what}`).toBe(0);
        expect(r.bare, `${d.garment} ${what}`).toBeLessThan(0.006);
      }
      const r = atStart({ garment: 'jacket', lapels: { shawl: true }, collar: {}, trims: buttons(stand) }, figure);
      expect(r.crossings, `shawl ${what}`).toBe(0);
      expect(r.pastBreak, `shawl ${what}`).toBeLessThan(0.01);
    }
  }, 600_000);

  it('on a deep V neck, ends where the front turns into the V instead of climbing to the neck point', () => {
    const vNeck = [{ along: 'neckline' as const, profile: { points: [[0, 1], [1, 0]] } }];
    for (const neckline of [0.14, 0.18]) for (const stand of [undefined, 0.1, 0.18]) for (const figure of ['female', 'male'] as const) {
      const what = `${figure} V neckline ${neckline} stand ${stand ?? 'default'}`;
      const r = atStart({ garment: 'jacket', neckline, edges: vNeck, trims: buttons(stand) }, figure);
      expect(r.crossings, what).toBe(0);
      expect(r.warnings, what).toEqual([]);
      expect(r.pastBreak, what).toBeLessThan(0.01);
      expect(r.topZ - r.apexZ, what).toBeLessThan(0.015);
    }
    // A shaped round/scoop neckline (smooth across the centre) still follows the neckline.
    const scoop = [{ along: 'neckline' as const, profile: { points: [[0, 1], [0.3, 0.954], [0.5, 0.866], [0.7, 0.714], [0.85, 0.527], [0.95, 0.312], [1, 0]] }, width: 0.035 }];
    const r = atStart({ garment: 'tshirt', opening: true, neckline: 0.14, edges: scoop, trims: buttons(0.1) }, 'female');
    expect(r.crossings, 'female scoop stand 0.1').toBe(0);
    expect(r.bare, 'female scoop stand 0.1').toBeLessThan(0.006);
  }, 600_000);

  it('wider than the front it laps over, says so', () => {
    const r = atStart(jacket(0.25, false), 'female');
    expect(r.warnings.length).toBe(1);
    expect(r.warnings[0]).toMatch(/^trims\[0\]\.stand 0\.25 m laps past the edge of the front under it, which is about 0\.\d\d m across/);
  }, 120_000);
});
