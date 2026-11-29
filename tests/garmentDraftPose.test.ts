import { describe, expect, it } from 'vitest';
import { clampBodyForm } from '../src/utils/cloth/bodyForm';
import { garmentShell } from '../src/utils/cloth/garmentShell';
import { flattenPanel } from '../src/utils/cloth/garmentFlatten';
import { fullSides, panelEdgeEase } from '../src/utils/cloth/garmentFullness';
import { garmentSettings } from '../src/utils/cloth/garments';
import type { BodyFormMeasurements, GarmentDraft } from '../src/types/cloth';
import { DRAFT_ELBOW } from '../src/utils/cloth/formLimbs';

/** Each panel's flat piece: its name, its area (m2) and outline's length (m), and strain95. */
function pattern(draft: GarmentDraft, pose: Partial<BodyFormMeasurements>, eased = false) {
  const form = clampBodyForm(pose);
  const shell = garmentShell(draft, form);
  const st = garmentSettings(draft);
  const sides = fullSides(shell, st.fullness, st.material);
  return new Map(shell.panels.map((p, k) => {
    const f = flattenPanel(p.name, shell.cut ?? shell.points, shell.tris, p.tris, shell.seams.map((s) => s.path), 15, p.upAxis, panelEdgeEase(shell, sides, k), eased ? shell.lengthen : undefined);
    let area = 0, rim = 0;
    for (let t = 0; t < f.tris.length; t += 3) { const [a, b, c] = [f.uv[f.tris[t]], f.uv[f.tris[t + 1]], f.uv[f.tris[t + 2]]]; area += Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) / 2; }
    for (let i = 0; i < f.outline.length; i++) { const a = f.uv[f.outline[i]], b = f.uv[f.outline[(i + 1) % f.outline.length]]; rim += Math.hypot(b[0] - a[0], b[1] - a[1]); }
    return [p.name, { area, rim, strain: f.strain95 }];
  }));
}

describe('the pattern is cut on the form as drafted, whatever its pose', () => {
  it('a long sleeve, in one piece or two, is the same pattern at any elbow bend', () => {
    for (const sleevePieces of [1, 2] as const) {
      const draft = { garment: 'jacket', trims: [], sleevePieces } as GarmentDraft;
      const straight = pattern(draft, { elbowBend: DRAFT_ELBOW });
      const sleeves = sleevePieces === 1 ? ['sleeveL', 'sleeveR'] : ['sleeveLTop', 'sleeveLUnder', 'sleeveRTop', 'sleeveRUnder'];
      expect([...straight.keys()].filter((n) => n.startsWith('sleeve')).sort()).toEqual(sleeves);
      for (const elbowBend of [0, 80, 130]) {
        const bent = pattern(draft, { elbowBend });
        expect([...bent.keys()].sort()).toEqual([...straight.keys()].sort());
        for (const nm of sleeves) {
          const a = straight.get(nm)!, b = bent.get(nm)!;
          // Measured against the pattern at the draft pose itself: area and
          // outline within 1.1% at 0, 80 and 130 degrees (the shell over a
          // sharply bent elbow is modelled a little short in the crook). In two
          // pieces the top sleeve's outline within 2.4%: its cap dart ends a
          // triangle sooner or later (6 mm at 80 degrees; in one piece its
          // elbow dart's legs happen to make up for it) and its forearm seam
          // runs near the crook (9 mm shorter at 80).
          expect(Math.abs(b.area - a.area) / a.area, `${nm} area at ${elbowBend}`).toBeLessThan(0.015);
          expect(Math.abs(b.rim - a.rim) / a.rim, `${nm} outline at ${elbowBend}`).toBeLessThan(sleevePieces === 2 ? 0.025 : 0.015);
          expect(b.strain, `${nm} strain at ${elbowBend}`).toBeLessThan(0.05);
        }
      }
    }
  }, 600000);

  // Elbow ease (garmentShell's lengthen): the back of a sleeve cut longer over
  // the elbow for any bend up to ELBOW_ROOM, as the model flattens it, the
  // same whatever the pose. Without it a jacket's sleeve on an 80 degree elbow
  // stretched 11-14% there (p99). Measured: the sleeve's area 3.8% more.
  it("a sleeve's elbow ease: cut longer over the elbow, the same at any bend", () => {
    for (const sleevePieces of [1, 2] as const) {
      const draft = { garment: 'jacket', trims: [], sleevePieces } as GarmentDraft;
      const sleeves = sleevePieces === 1 ? ['sleeveL', 'sleeveR'] : ['sleeveLTop', 'sleeveLUnder', 'sleeveRTop', 'sleeveRUnder'];
      const plain = pattern(draft, { elbowBend: DRAFT_ELBOW }), straight = pattern(draft, { elbowBend: DRAFT_ELBOW }, true);
      for (const nm of sleeves) {
        expect(straight.get(nm)!.area / plain.get(nm)!.area, nm).toBeGreaterThan(1.025);
        // The front and the body pieces have none.
        expect(straight.get('back')!.area).toBeCloseTo(plain.get('back')!.area, 6);
      }
      for (const elbowBend of [0, 80, 130]) {
        const bent = pattern(draft, { elbowBend }, true);
        // Measured: area and outline within 0.7% at 0 and 80 degrees; at 130,
        // 2.3-2.7% and 0.9-1.4% (the shell over so sharp a bend is modelled
        // short in the crook, and the ease is measured from where it is cut).
        // In two pieces the top sleeve's outline within 1.6% at 80 (its cap
        // dart and forearm seam, as above); at 130 the under sleeve, narrow and
        // seamed near the crook, its area within 4.2%.
        const within = elbowBend > 90 ? (sleevePieces === 2 ? 0.045 : 0.03) : 0.015;
        const rimWithin = sleevePieces === 2 ? Math.max(within, 0.02) : within;
        for (const nm of sleeves) {
          const a = straight.get(nm)!, b = bent.get(nm)!;
          expect(Math.abs(b.area - a.area) / a.area, `${nm} area at ${elbowBend}`).toBeLessThan(within);
          expect(Math.abs(b.rim - a.rim) / a.rim, `${nm} outline at ${elbowBend}`).toBeLessThan(rimWithin);
        }
      }
    }
  }, 800000);
});
