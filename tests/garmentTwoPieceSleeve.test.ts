import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { clampBodyForm } from '../src/utils/cloth/bodyForm';
import { garmentShell } from '../src/utils/cloth/garmentShell';
import { flattenPanel } from '../src/utils/cloth/garmentFlatten';
import { fullSides, panelEdgeEase } from '../src/utils/cloth/garmentFullness';
import { garmentSettings, sleevePieces } from '../src/utils/cloth/garments';
import { resolvedGarmentDraft } from '../src/utils/cloth/garmentReadBack';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { clothModel } from '../src/utils/cloth/clothModel';
import { layoutPattern, type PatternPiece } from '../src/utils/cloth/patternSvg';
import { placeNotches } from '../src/utils/cloth/patternNotches';
import { patternLayoutOptions } from '../src/utils/cloth/patternExport';
import type { BodyFormMeasurements, GarmentDraft } from '../src/types/cloth';

/** The left sleeve's pieces flattened as the model flattens them: with its elbow ease, or (`eased` false) without. */
function sleeveFlats(draft: GarmentDraft, pose: Partial<BodyFormMeasurements>, eased = true) {
  const sh = garmentShell(draft, clampBodyForm(pose));
  const st = garmentSettings(draft), sides = fullSides(sh, st.fullness, st.material);
  return {
    shell: sh,
    flats: sh.panels.map((p, k) => ({ p, k })).filter(({ p }) => /^sleeveL/.test(p.name)).map(({ p, k }) =>
      flattenPanel(p.name, sh.cut ?? sh.points, sh.tris, p.tris, sh.seams.map((s) => s.path), 15, p.upAxis, panelEdgeEase(sh, sides, k), eased ? sh.lengthen : undefined)),
  };
}
const areaOf = (f: { uv: number[][]; tris: number[] }) => {
  let a = 0;
  for (let t = 0; t < f.tris.length; t += 3) { const [A, B, C] = [0, 1, 2].map((j) => f.uv[f.tris[t + j]]); a += Math.abs((B[0] - A[0]) * (C[1] - A[1]) - (C[0] - A[0]) * (B[1] - A[1])) / 2; }
  return a;
};

// A tailored sleeve: a top and an under sleeve seamed through the crook (the
// forearm seam) and down the back of the elbow (the hind-arm seam). Each runs
// from where a bent elbow needs least to where it needs most, so each lies
// flat cut longer at its hind-arm edge, and the two are as long there: no
// elbow dart. Measured flat (strain95, the sleeve plain: no ease, the plan's
// darts): a woven jacket at 15 / 80 degrees, plain 4.44 / 3.22%, in one
// piece with its ease and dart 4.32 / 3.50%, in two (top, under) 4.04, 3.17 /
// 2.76, 3.24%; leather plain 4.45 / 3.31%, one piece 4.60 / 3.75%, two 4.01,
// 3.56 / 2.80, 3.42%.
// Worn (2026-11-29; woven jacket, no trims, 2.5 s; the left sleeve's edges,
// one piece / two): at 15 degrees p95 1.33 / 1.26%, p99 4.69 / 3.75%, p5
// -3.87 / -2.70%, the cuff fallen 31 / 26 mm; at 80 p95 1.82 / 2.81%, p99
// 5.55 / 7.49%, p5 -6.11 / -5.35%, the cuff ridden up 16 / 2 mm. Bent, the
// two-piece crumples less and keeps its length, and runs tighter: the rows
// beside a long seam run hot in both (the one piece's underarm p95 3.9%, p99
// 8.8%; the two's forearm 3.4 / 9.7%, hind arm 3.8 / 10.4%), and it has two.
// Its elbow ease is cut as needed (within 4 cm of the elbow, the hind-arm
// seam 10 degrees off its point: needed 37 / 34%, cut 37 / 35%).
describe('a two-piece sleeve', () => {
  it('lies as flat as the plain sleeve, with its ease and no dart, woven and leather, at any pose', () => {
    for (const material of ['woven', 'leather'] as const) for (const elbowBend of [15, 80]) {
      const d = { garment: 'jacket', material, trims: [] } as GarmentDraft;
      const plain = sleeveFlats({ ...d, sleevePieces: 1 }, { elbowBend }, false).flats;
      const { shell, flats } = sleeveFlats({ ...d, sleevePieces: 2 }, { elbowBend });
      const at = `${material} at ${elbowBend}`;
      expect(plain.length, at).toBe(1);
      expect(flats.map((f) => f.name).sort(), at).toEqual(['sleeveLTop', 'sleeveLUnder']);
      expect(shell.seams.some((s) => /^elbowDart/.test(s.name)), at).toBe(false);
      expect(shell.seams.some((s) => /^underarm/.test(s.name)), at).toBe(false);
      for (const n of ['forearmL', 'hindArmL', 'forearmR', 'hindArmR']) expect(shell.seams.some((s) => s.name === n), `${at} ${n}`).toBe(true);
      expect(shell.lengthen?.matched?.some((x) => x > 0.05), at).toBe(true);
      // The sleeve's figure (its pieces by their area) no more than the plain
      // sleeve's; neither piece more than a little over it (the under sleeve,
      // narrow, its two seams laid alike, up to 0.11 points).
      const top = flats.find((f) => f.name === 'sleeveLTop')!, under = flats.find((f) => f.name === 'sleeveLUnder')!;
      const whole = (top.strain95 * areaOf(top) + under.strain95 * areaOf(under)) / (areaOf(top) + areaOf(under));
      expect(whole, at).toBeLessThanOrEqual(plain[0].strain95);
      for (const f of flats) expect(f.strain95, `${at} ${f.name}`).toBeLessThan(plain[0].strain95 + 0.002);
      // Its seams laid alike: the top and under sleeve as long as each other
      // along each (measured within 2.6%, the top the longer at the hind arm:
      // eased onto the under sleeve there), as a sewist sews them.
      const flatLen = (f: typeof top, name: string) => {
        const at3 = new Map(f.points.map((g, i) => [g, i]));
        let l = 0;
        for (const sm of shell.seams) if (sm.name === name) for (let k = 1; k < sm.path.length; k++) {
          const a = at3.get(sm.path[k - 1]), b = at3.get(sm.path[k]);
          if (a !== undefined && b !== undefined) l += Math.hypot(f.uv[a][0] - f.uv[b][0], f.uv[a][1] - f.uv[b][1]);
        }
        return l;
      };
      for (const n of ['forearmL', 'hindArmL']) {
        const a = flatLen(top, n), b = flatLen(under, n);
        expect(Math.abs(a / b - 1), `${at} ${n}`).toBeLessThan(0.04);
      }
      // The under sleeve the narrower; both cut longer than without the ease.
      expect(areaOf(under), at).toBeLessThan(0.75 * areaOf(top));
      const bare = sleeveFlats({ ...d, sleevePieces: 2 }, { elbowBend }, false).flats;
      expect(areaOf(top) + areaOf(under), at).toBeGreaterThan(1.05 * bare.reduce((acc, f) => acc + areaOf(f), 0));
    }
  }, 600000);

  it('is cut the same whatever the pose', () => {
    const d = { garment: 'jacket', material: 'woven', trims: [], sleevePieces: 2 } as GarmentDraft;
    const [a, b] = [0, 80].map((elbowBend) => sleeveFlats(d, { elbowBend }).flats);
    for (const n of ['sleeveLTop', 'sleeveLUnder']) {
      const x = areaOf(a.find((f) => f.name === n)!), y = areaOf(b.find((f) => f.name === n)!);
      expect(Math.abs(x / y - 1), n).toBeLessThan(0.02);
    }
  }, 300000);

  it('is one piece unless asked for two, on any garment with a set-in sleeve; read back, and checked at the door', () => {
    const form = clampBodyForm({});
    expect(sleevePieces({ garment: 'jacket', material: 'leather' } as GarmentDraft)).toBe(1);
    expect(sleevePieces({ garment: 'jacket', sleevePieces: 2 } as GarmentDraft)).toBe(2);
    expect(resolvedGarmentDraft({ garment: 'jacket' } as GarmentDraft).sleevePieces).toBe(1);
    expect(resolvedGarmentDraft({ garment: 'tshirt', sleevePieces: 2 } as GarmentDraft).sleevePieces).toBe(2);
    // None where there is no set-in sleeve: a skirt, a batwing.
    expect(resolvedGarmentDraft({ garment: 'skirt' } as GarmentDraft).sleevePieces).toBeUndefined();
    expect(resolvedGarmentDraft({ garment: 'gown' } as GarmentDraft).sleevePieces).toBeUndefined();
    // A short one too: its seams round to the cuff, no elbow ease.
    const short = garmentShell({ garment: 'tshirt', material: 'woven', sleevePieces: 2 } as GarmentDraft, form);
    expect(short.panels.map((p) => p.name).filter((n) => /^sleeve/.test(n)).sort()).toEqual(['sleeveLTop', 'sleeveLUnder', 'sleeveRTop', 'sleeveRUnder']);
    // A knit two-piece: its seams, no ease.
    const knit = garmentShell({ garment: 'tshirt', sleeve: 0.6, sleevePieces: 2 } as GarmentDraft, form);
    expect(knit.panels.map((p) => p.name).filter((n) => /^sleeve/.test(n)).sort()).toEqual(['sleeveLTop', 'sleeveLUnder', 'sleeveRTop', 'sleeveRUnder']);
    expect(knit.lengthen).toBeUndefined();
    expect(clothSpecProblems({ garment: { garment: 'jacket', sleevePieces: 3 } }).join(' ')).toMatch(/sleevePieces/);
    expect(clothSpecProblems({ garment: { garment: 'jacket', sleevePieces: 2 } })).toEqual([]);
  }, 300000);

  it('is in the sewing pattern: top and under sleeve each cut 2, notched to each other and to the armhole', () => {
    const form = bodyFormNode('form', 'form', {});
    const g = garmentNode('g', 'jacket', { garment: 'jacket', trims: [], sleevePieces: 2 }, form);
    const m = clothModel(g, new THREE.Matrix4(), [form, g]);
    const pieces: PatternPiece[] = m.groups.filter((gr) => gr.flat).map((gr) => ({ name: gr.name.split('__')[1], ...gr.flat!, garment: 'g', fabric: gr.material }));
    const L = layoutPattern(pieces, { ...patternLayoutOptions(), fold: true });
    for (const n of ['sleeveLTop', 'sleeveLUnder']) {
      const p = L.pieces.find((q) => q.names.includes(n))!;
      expect(p.names.sort(), n).toEqual([n, n.replace('L', 'R')].sort());
      expect(p.cut, n).toMatch(/Cut 2/);
    }
    const top = L.pieces.find((q) => q.names.includes('sleeveLTop'))!, under = L.pieces.find((q) => q.names.includes('sleeveLUnder'))!;
    expect(top.seamLabels.some((l) => /forearm.*sews to sleeveLUnder|sews to sleeveLUnder/.test(l.text))).toBe(true);
    expect(under.seamLabels.some((l) => /sews to sleeveLTop/.test(l.text))).toBe(true);
    // Notches at the same shell points on both pieces, along each seam between them, and on the armhole.
    const notches = placeNotches(pieces, pieces.map(() => new Set()));
    const ti = pieces.findIndex((p) => p.name === 'sleeveLTop'), ui = pieces.findIndex((p) => p.name === 'sleeveLUnder');
    const on = (i: number, line: RegExp) => notches[i].filter((n) => line.test(pieces[i].edges![n.k]?.line ?? ''));
    for (const line of [/^forearmL$/, /^hindArmL$/]) {
      expect(on(ti, line).length, `${line}`).toBeGreaterThan(0);
      expect(on(ui, line).length, `${line}`).toBe(on(ti, line).length);
    }
    expect(on(ti, /^armholeL$/).length + on(ui, /^armholeL$/).length).toBeGreaterThan(0);
  }, 300000);
});
