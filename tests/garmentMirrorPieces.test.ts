import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { GarmentDraft } from '../src/types/cloth';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { garmentShell } from '../src/utils/cloth/garmentShell';
import { verifyShellInvariants } from '../src/utils/cloth/shellInvariants';
import { clothModel } from '../src/utils/cloth/clothModel';
import { bodyFormGeoms } from '../src/utils/cloth/bodyForm';
import { layoutPattern, type PatternPiece } from '../src/utils/cloth/patternSvg';
import { patternLayoutOptions } from '../src/utils/cloth/patternExport';

// A garment the same either side is meshed as one half and its mirror image
// (shellMirror), so left and right are exact mirror images; one drafted
// differently either side is kept as built.
const form = bodyFormNode('form', 'form', { figure: 'female' });
const draftOf = (garment: GarmentDraft['garment'], extra: Partial<GarmentDraft> = {}): GarmentDraft => ({ ...garmentNode('g', 'g', { garment }, form).cloth!.garment!, ...extra });
const shellOf = (garment: GarmentDraft['garment'], extra: Partial<GarmentDraft> = {}) => garmentShell(draftOf(garment, extra), form.bodyForm!, 0);

describe('a garment the same either side is cut the same either side', () => {
  for (const kind of ['tshirt', 'jacket', 'dress', 'trousers'] as const) {
    it(`${kind}: its shell is one half and that half's mirror image, exactly`, () => {
      const s = shellOf(kind);
      const inv = verifyShellInvariants(s);
      expect(inv.ok, `${kind}: invariants (${inv.violations.join('; ')})`).toBe(true);
      expect(s.mirror, kind).toBeDefined();
      const m = s.mirror!;
      expect(m.length).toBe(s.points.length);
      for (let i = 0; i < s.points.length; i++) {
        expect(m[m[i]]).toBe(i);
        const p = s.points[i], q = s.points[m[i]];
        expect(q[0]).toBe(p[0] === 0 ? 0 : -p[0]);
        expect(q[1]).toBe(p[1]);
        expect(q[2]).toBe(p[2]);
        if (m[i] === i) expect(p[0]).toBe(0);
      }
      // Every triangle's mirror image is a triangle, wound the other way round (still facing out).
      const key = (a: number, b: number, c: number) => { const r = [a, b, c]; const k = r.indexOf(Math.min(a, b, c)); return `${r[k]},${r[(k + 1) % 3]},${r[(k + 2) % 3]}`; };
      const tris = new Set<string>();
      for (let t = 0; t < s.tris.length; t += 3) tris.add(key(s.tris[t], s.tris[t + 1], s.tris[t + 2]));
      for (let t = 0; t < s.tris.length; t += 3) expect(tris.has(key(m[s.tris[t]], m[s.tris[t + 2]], m[s.tris[t + 1]]))).toBe(true);
      // Each panel's mirror image is a panel: itself across the middle, or its other side.
      const triOf = new Map<string, number>();
      s.panels.forEach((p, k) => p.tris.forEach((t) => triOf.set(key(s.tris[3 * t], s.tris[3 * t + 1], s.tris[3 * t + 2]), k)));
      for (const p of s.panels) {
        const mates = new Set(p.tris.map((t) => triOf.get(key(m[s.tris[3 * t]], m[s.tris[3 * t + 2]], m[s.tris[3 * t + 1]]))));
        expect(mates.size, p.name).toBe(1);
        const mate = s.panels[[...mates][0]!];
        expect(mate.tris.length, p.name).toBe(p.tris.length);
        if (/[LR]\d*$/.test(p.name.replace(/(Upper|Lower)$/, ''))) expect(mate.name, p.name).not.toBe(p.name);
      }
      // The lines too, by name: each seam and edge's mirror image is one, armholeL's armholeR.
      for (const list of [s.seams, s.edges]) {
        const at = new Map(list.map((l) => [[...l.path].sort((a, b) => a - b).join(','), l.name]));
        for (const l of list) {
          const other = at.get(l.path.map((i) => m[i]).sort((a, b) => a - b).join(','));
          expect(other, l.name).toBeDefined();
          expect(other!.replace(/L(?=\d*$|Upper|Lower)/, 'R'), l.name).toBe(l.name.replace(/L(?=\d*$|Upper|Lower)/, 'R'));
        }
      }
    });
  }

  const asymmetric: [string, GarmentDraft['garment'], Partial<GarmentDraft>][] = [
    ['one sleeve longer', 'tshirt', { sleeveL: 0.21 }],
    ['a sleeve 5 mm longer', 'tshirt', { sleeveL: 0.205 }],
    ['a seam on the left front only', 'dress', { seams: [{ name: 'yoke', point: [0, 0, 1.25], normal: [0, 0, 1], on: 'frontL' }] }],
    ['a princess line one side', 'jacket', { seams: [{ name: 'princess', point: [0.08, 0, 1], normal: [1, 0, 0] }] }],
    ['a curve drawn one side', 'dress', { curves: [{ name: 'swirl', kind: 'seam', points: [[0.05, -0.12, 1.0], [0.1, -0.1, 0.9], [0.12, -0.1, 0.8]] }] }],
    ['a sculpted bump one side', 'dress', { sculpt: [{ at: [0.12, -0.1, 0.9], radius: 0.06, amount: 0.01, mirror: false }] }],
  ];
  for (const [what, kind, extra] of asymmetric) {
    it(`${kind} with ${what}: kept as built`, () => {
      const s = shellOf(kind, extra);
      const inv = verifyShellInvariants(s);
      expect(inv.ok, `${what}: invariants (${inv.violations.join('; ')})`).toBe(true);
      expect(s.mirror, what).toBeUndefined();
      expect(s.panels.length).toBeGreaterThan(1);
    });
  }

  it('the same either side when drawn or sculpted in pairs', () => {
    expect(shellOf('jacket', { seams: [{ name: 'princess', point: [0.08, 0, 1], normal: [1, 0, 0], mirror: true }] }).mirror).toBeDefined();
    expect(shellOf('dress', { curves: [{ name: 'swirl', kind: 'seam', mirror: true, points: [[0.05, -0.12, 1.0], [0.1, -0.1, 0.9], [0.12, -0.1, 0.8]] }] }).mirror).toBeDefined();
    expect(shellOf('dress', { sculpt: [{ at: [0.12, -0.1, 0.9], radius: 0.06, amount: 0.01 }] }).mirror).toBeDefined();
  });

  // Each piece's flat outline, centred on its box, against another's flipped across (u to -u): furthest apart, metres.
  const flatPieces = (garment: GarmentDraft['garment'], extra: Partial<GarmentDraft> = {}) => {
    const node = garmentNode('g', 'g', { garment }, form);
    node.cloth!.garment = { ...node.cloth!.garment!, ...extra };
    const model = clothModel(node, new THREE.Matrix4(), [form, node]);
    return new Map(model.groups.filter((g) => g.flat).map((g) => [g.name.split('__')[1], g.flat!]));
  };
  type Flat = { uv: [number, number][]; outline: number[] };
  const apart = (a: Flat, b: Flat, flip = true) => {
    const loop = (f: Flat, sx: number) => f.outline.map((k) => [sx * f.uv[k][0], f.uv[k][1]]);
    const A = loop(a, 1), B = loop(b, flip ? -1 : 1);
    const toLoop = (p: number[], L: number[][]) => Math.min(...L.map((q, i) => {
      const r = L[(i + 1) % L.length], dx = r[0] - q[0], dy = r[1] - q[1], l2 = dx * dx + dy * dy;
      const u = l2 ? Math.max(0, Math.min(1, ((p[0] - q[0]) * dx + (p[1] - q[1]) * dy) / l2)) : 0;
      return Math.hypot(q[0] + u * dx - p[0], q[1] + u * dy - p[1]);
    }));
    return Math.max(...A.map((p) => toLoop(p, B)), ...B.map((p) => toLoop(p, A)));
  };
  // Exact but for rounding: a micron.
  const EXACT = 1e-6;
  const pairs: [GarmentDraft['garment'], [string, string][]][] = [
    ['tshirt', [['sleeveL', 'sleeveR']]],
    ['jacket', [['sleeveL', 'sleeveR'], ['frontL', 'frontR']]],
    ['trousers', [['frontL', 'frontR'], ['backL', 'backR']]],
  ];
  for (const [kind, list] of pairs) {
    it(`${kind}: left and right pieces flatten to mirror images, to a micron`, () => {
      const pieces = flatPieces(kind);
      for (const [l, r] of list) {
        const a = pieces.get(l)!, b = pieces.get(r)!;
        expect(a, l).toBeDefined();
        expect(b.uv.length, r).toBe(a.uv.length);
        expect(b.outline.length, r).toBe(a.outline.length);
        expect(apart(a, b), `${l} / ${r}`).toBeLessThan(EXACT);
      }
    }, 60_000);
  }

  it('a front and back across the middle flatten each their own mirror image, to a micron', () => {
    for (const kind of ['dress', 'tshirt'] as const) {
      const pieces = flatPieces(kind);
      for (const n of ['front', 'back']) expect(apart(pieces.get(n)!, pieces.get(n)!), `${kind} ${n}`).toBeLessThan(EXACT);
    }
  }, 60_000);

  it('a t-shirt with one sleeve longer still builds, its sleeves different', () => {
    const pieces = flatPieces('tshirt', { sleeveL: 0.21 });
    const a = pieces.get('sleeveL')!, b = pieces.get('sleeveR')!;
    expect(a && b).toBeTruthy();
    expect(apart(a, b)).toBeGreaterThan(3e-3);
  }, 60_000);

  // The pattern cuts a pair from one piece only where the model cut them as each other's mirror image.
  const patternOf = (garment: GarmentDraft['garment'], extra: Partial<GarmentDraft> = {}, strip = false) => {
    const pieces: PatternPiece[] = [...flatPieces(garment, extra)].map(([name, f]) => ({ ...f, name, garment: 'g', ...(strip ? { mirror: undefined } : {}) }));
    return { pieces, layout: layoutPattern(pieces, { ...patternLayoutOptions(), fold: true }) };
  };
  it('mirror pairs are cut as one pattern, cut 2, by what the model cut', () => {
    const tee = patternOf('tshirt');
    expect(tee.pieces.find((p) => p.name === 'sleeveL')!.mirror).toBe('sleeveR');
    expect(tee.pieces.find((p) => p.name === 'sleeveR')!.mirror).toBe('sleeveL');
    expect(tee.pieces.find((p) => p.name === 'front')!.mirror).toBeUndefined();
    const sleeves = tee.layout.pieces.find((p) => p.names.includes('sleeveL'))!;
    expect(sleeves.names).toEqual(['sleeveL', 'sleeveR']);
    expect(sleeves.cut).toMatch(/Cut 2/);
    const trousers = patternOf('trousers').layout.pieces;
    expect(trousers.map((p) => p.names.join('+')).sort()).toEqual(['backL+backR', 'frontL+frontR']);
    expect(trousers.every((p) => /Cut 2/.test(p.cut))).toBe(true);
  }, 120_000);

  it('pieces only alike are each cut on their own', () => {
    // Sleeves 5 mm apart: not a pair.
    const near = patternOf('tshirt', { sleeveL: 0.205 });
    expect(near.pieces.some((p) => p.mirror)).toBe(false);
    expect(near.layout.pieces.filter((p) => p.names.some((n) => n.startsWith('sleeve'))).map((p) => p.cut)).toEqual(['Cut 1', 'Cut 1']);
    // The same shape, but nothing says they are each other's mirror image.
    const untold = patternOf('tshirt', {}, true);
    expect(untold.layout.pieces.find((p) => p.names.includes('sleeveL'))!.names).toEqual(['sleeveL']);
  }, 120_000);

  it("the form's arms and hands are each other's mirror images (the thenar on each palm)", () => {
    const geoms = new Map(bodyFormGeoms(form.bodyForm!, 'form').map((g) => [g.name, g]));
    for (const [l, r] of [['form_armL', 'form_armR'], ['form_thumbL', 'form_thumbR'], ['form_legL', 'form_legR']]) {
      const a = geoms.get(l)!.vertices!, b = geoms.get(r)!.vertices!;
      const at = new Set<string>();
      for (let i = 0; i < b.length; i += 3) at.add(`${Math.round(b[i] * 1e5)},${Math.round(b[i + 1] * 1e5)},${Math.round(b[i + 2] * 1e5)}`);
      let miss = 0;
      for (let i = 0; i < a.length; i += 3) if (!at.has(`${Math.round(-a[i] * 1e5)},${Math.round(a[i + 1] * 1e5)},${Math.round(a[i + 2] * 1e5)}`)) miss++;
      // Rounding to 10 microns can split a pair either side of a step: a few, not a hand.
      expect(miss, l).toBeLessThan(0.01 * a.length / 3);
    }
  });
});
