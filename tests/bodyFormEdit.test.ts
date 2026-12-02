// A dress form edited by its measurements: a change of a few fields merges
// into the rest, the geoms are marked internal (the tree lists the form, not
// its primitives), and the background compiler rebuilds a form whose
// measurements no longer match the geoms it has.

import { describe, it, expect, beforeEach } from 'vitest';
import { useStore } from '../src/store/useStore';
import { compileCsgNodes, resolveBodyFormsForBuild } from '../src/hooks/useCsgCompile';
import { bodyFormNode } from '../src/utils/cloth/clothNodes';
import { applySkinTone, bodyFormKey, mergeBodyForm, needsBodyFormBuild } from '../src/utils/cloth/bodyFormEdit';
import { DEFAULT_MANNEQUIN_RGBA, FIGURE_DEFAULTS, SKIN_TONE_CSS_GRADIENT, SKIN_TONE_STOPS, bodyLandmarks, clampBodyForm, skinToneRgba } from '../src/utils/cloth/bodyForm';
import { formHeightMeasurements, LANDMARK_GAPS, proportions } from '../src/utils/cloth/formProportions';
import { defaultLimbGirths, formLimbs } from '../src/utils/cloth/formLimbs';
import { garmentShell } from '../src/utils/cloth/garmentShell';
import { resolveUpdatedGeoms } from '../src/hooks/mcp/bodyDefaults';
import type { SceneNode } from '../src/types/scene';
import type { BodyFormMeasurements } from '../src/types/cloth';

describe('body form measurements', () => {
  it('merges a change, and restarts from the new figure when the figure changes', () => {
    const male = { ...FIGURE_DEFAULTS.male, waist: 0.9 };
    expect(mergeBodyForm(male, { hip: 1.05 })).toMatchObject({ waist: 0.9, hip: 1.05, chest: male.chest });
    const female = mergeBodyForm(male, { figure: 'female', hip: 1.05 });
    expect(female).toMatchObject({ ...FIGURE_DEFAULTS.female, hip: 1.05 });
    // Clamped to the limits the inspector shows.
    expect(mergeBodyForm(male, { waist: 9 }).waist).toBe(1.6);
  });

  it('keys the geoms by measurements alone, whatever the key order or body name', () => {
    const a = { id: 'f', name: 'f', bodyForm: { ...FIGURE_DEFAULTS.male } } as SceneNode;
    const reordered = Object.fromEntries(Object.entries(FIGURE_DEFAULTS.male).reverse());
    const b = { id: 'f', name: 'f', bodyForm: reordered } as unknown as SceneNode;
    expect(bodyFormKey(a)).toBe(bodyFormKey(b));
    expect(bodyFormKey({ ...a, name: 'g' })).toBe(bodyFormKey(a));
    expect(bodyFormKey({ ...a, bodyForm: { ...FIGURE_DEFAULTS.male, waist: 0.9 } })).not.toBe(bodyFormKey(a));
  });

  it('marks a new form built, and every one of its geoms internal', () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    expect(needsBodyFormBuild(form)).toBe(false);
    expect(form.geoms.length).toBeGreaterThan(10);
    expect(form.geoms.every((g) => g.internal)).toBe(true);
  });
});

describe('a body form edited through the store', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: unknown }).window = globalThis;
    useStore.setState({ sceneGraph: { nodes: [bodyFormNode('form', 'form', { figure: 'male' })] }, model: null, data: null, undoStack: [] });
  });

  it('takes a partial update, and is rebuilt to it', async () => {
    const node = () => useStore.getState().sceneGraph.nodes[0];
    const before = node().geoms.find((g) => g.name === 'form_skin')!;
    useStore.getState().updateNode('form', { bodyForm: { waist: 0.7 } } as Partial<SceneNode>);
    expect(node().bodyForm).toMatchObject({ ...FIGURE_DEFAULTS.male, waist: 0.7 });
    expect(needsBodyFormBuild(node())).toBe(true);
    // The old geoms stay until the new ones land.
    expect(node().geoms.find((g) => g.name === 'form_skin')!.vertices).toEqual(before.vertices);

    await compileCsgNodes(true, { colliders: false });
    expect(needsBodyFormBuild(node())).toBe(false);
    const after = node().geoms.find((g) => g.name === 'form_skin')!;
    expect(after.vertices).not.toEqual(before.vertices);
    expect(after.internal).toBe(true);
    expect(after.dynamic).toBe(true);
  }, 60_000);
});

describe('tailoring measurements', () => {
  const female = (extra: Partial<BodyFormMeasurements> = {}) => clampBodyForm({ figure: 'female', ...extra });
  const ordered = (m: BodyFormMeasurements) => {
    const P = proportions(m), g = LANDMARK_GAPS.map((x) => x * P.s - 1e-9);
    return P.hipZ - P.crotchZ >= g[0] && P.waistZ - P.hipZ >= g[1] && P.bustZ - P.waistZ >= g[2] && P.shoulderZ - P.bustZ >= g[3];
  };

  it('leaves every optional measurement unset on a typical form, at the usual fractions', () => {
    for (const figure of ['male', 'female'] as const) {
      const m = clampBodyForm({ figure });
      expect(Object.keys(m).sort()).toEqual(Object.keys(FIGURE_DEFAULTS[figure]).sort());
      const P = proportions(m);
      expect(P.crotchZ).toBe(0.47 * m.height);
      expect(P.shoulderZ).toBe(0.817 * m.height);
      expect(P.waistZ).toBe((figure === 'female' ? 0.625 : 0.6) * m.height);
    }
  });

  it('puts the crotch at the inseam, and moves the legs and knees with it', () => {
    const base = female(), long = female({ inseam: 0.85 });
    expect(bodyLandmarks(long).crotchZ).toBeCloseTo(0.85, 9);
    expect(bodyLandmarks(long).waistZ).toBe(bodyLandmarks(base).waistZ);
    // The calf, the widest the leg is below the knee, rises with the crotch.
    const calfZ = (m: BodyFormMeasurements) => {
      const leg = formLimbs(m).legL, top = 0.6 * bodyLandmarks(m).crotchZ;
      let z = 0, w = 0;
      for (let i = 0; i <= 600; i++) {
        const s = (leg.length * i) / 600, p = leg.path.at(s);
        if (p[2] > 0.15 && p[2] < top && leg.section(s).w > w) { w = leg.section(s).w; z = p[2]; }
      }
      return z;
    };
    expect(calfZ(long) - calfZ(base)).toBeGreaterThan(0.02);
    expect(ordered(long)).toBe(true);
  });

  it('places the waist by the rise, the hip by waist-to-hip, the shoulders by back length, the bust from the shoulder', () => {
    const m = female({ inseam: 0.8, rise: 0.28, waistToHip: 0.2, backLength: 0.35, shoulderToBust: 0.25 });
    const P = proportions(m), h = formHeightMeasurements(m);
    expect(P.waistZ).toBeCloseTo(1.08, 9);
    expect(P.hipZ).toBeCloseTo(0.88, 9);
    expect(P.shoulderZ + P.shoulderR).toBeCloseTo(1.43, 9);
    expect(P.bustZ).toBeCloseTo(1.18, 9);
    expect(h.outseam).toBeCloseTo(1.08, 9);
  });

  it('keeps the heights in order, storing a set one where it had to go', () => {
    // A long rise and back on a short form: the shoulders would be over the head.
    const m = female({ rise: 0.4, backLength: 0.6, shoulderToBust: 0.4 });
    expect(ordered(m)).toBe(true);
    expect(m.backLength!).toBeLessThan(0.6);
    expect(formHeightMeasurements(m).backLength).toBeCloseTo(m.backLength!, 5);
    // Stored where it went, it resolves to the same form again.
    expect(proportions(clampBodyForm(m))).toEqual(proportions(m));
    // An inseam past what the height allows is held to it.
    expect(female({ inseam: 1.05 }).inseam!).toBeLessThan(0.55 * 1.68);
    for (const extra of [{ inseam: 1.0, rise: 0.4 }, { waistToHip: 0.3, rise: 0.15 }, { height: 0.9, backLength: 0.6 }] as Partial<BodyFormMeasurements>[]) {
      expect(ordered(clampBodyForm({ figure: 'male', ...extra }))).toBe(true);
    }
  });

  it('unsets a measurement given as null', () => {
    const m = mergeBodyForm(female({ inseam: 0.85 }), { inseam: null } as unknown as Partial<BodyFormMeasurements>);
    expect(m.inseam).toBeUndefined();
    expect(proportions(m).crotchZ).toBe(0.47 * m.height);
  });

  it('scales the leg and wrist sections to the girths given', () => {
    const base = female(), d = defaultLimbGirths(base);
    const thick = female({ thigh: d.thigh * 1.2, calf: d.calf * 1.1, wrist: d.wrist * 0.9 });
    const P = proportions(base);
    const widthAt = (m: BodyFormMeasurements, z: number) => {
      const leg = formLimbs(m).legL;
      let best = 0, bestD = Infinity;
      for (let i = 0; i <= 400; i++) { const s = (leg.length * i) / 400, dz = Math.abs(leg.path.at(s)[2] - z); if (dz < bestD) { bestD = dz; best = s; } }
      return leg.section(best).w;
    };
    const thighZ = P.crotchZ - (P.crotchZ - 0.285 * base.height) * 0.45;
    expect(widthAt(thick, thighZ) / widthAt(base, thighZ)).toBeCloseTo(1.2, 1);
    const arm = (m: BodyFormMeasurements) => formLimbs(m).armL.section(m.armLength).w;
    expect(arm(thick) / arm(base)).toBeCloseTo(0.9, 6);
  });
});

describe('a geom marked internal over MCP', () => {
  it('takes internal true and false as a geom patch', () => {
    const form = bodyFormNode('form', 'form', { figure: 'female' });
    const name = form.geoms.find((g) => g.role !== 'collision')!.name;
    const r = resolveUpdatedGeoms(form, [{ name, internal: false }]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.geoms.find((g) => g.name === name)!.internal).toBe(false);
  });
});

describe('human-inclusive skinTone spectrum and O(1) zero-rebuild updates', () => {
  it('sweeps a smooth C1 Oklab gradient through human complexions and ends continuously at studio plaster (t = 1)', () => {
    expect(skinToneRgba(undefined)).toEqual(DEFAULT_MANNEQUIN_RGBA);
    expect(skinToneRgba(null)).toEqual(DEFAULT_MANNEQUIN_RGBA);
    expect(skinToneRgba(1)).toEqual(DEFAULT_MANNEQUIN_RGBA);
    expect(SKIN_TONE_STOPS.length).toBeGreaterThanOrEqual(12);
    expect(SKIN_TONE_CSS_GRADIENT.split('#').length - 1).toBeGreaterThanOrEqual(32);
    expect(SKIN_TONE_CSS_GRADIENT).toContain('#ede3d1 100.00%');

    // Continuous C1 Oklab spline: monotonically increasing luminance from deep ebony (0) all the way
    // through rosy porcelain (~0.89) into neutral studio plaster (1.0), with zero discrete step jumps.
    const dense = Array.from({ length: 201 }, (_, i) => skinToneRgba(i / 200));
    const lum = ([r, g, b]: number[]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
    expect(lum(dense[0])).toBeLessThan(0.14);
    expect(lum(dense[dense.length - 1])).toBeCloseTo(lum(DEFAULT_MANNEQUIN_RGBA), 4);
    for (let i = 1; i < dense.length; i++) {
      expect(lum(dense[i])).toBeGreaterThan(lum(dense[i - 1]) - 1e-5);
      const stepDist = Math.hypot(
        dense[i][0] - dense[i - 1][0],
        dense[i][1] - dense[i - 1][1],
        dense[i][2] - dense[i - 1][2],
      );
      expect(stepDist).toBeLessThan(0.015);
    }

    // Verify chromaticity (r/(r+g+b), g/(r+g+b)) curves across reddish mahogany, warm olive, rosy porcelain, and plaster:
    const chrom = ([r, g, b]: number[]) => {
      const s = r + g + b;
      return [r / s, g / s] as const;
    };
    const cMahogany = chrom(skinToneRgba(0.17));
    const cOlive = chrom(skinToneRgba(0.62));
    const cRosy = chrom(skinToneRgba(0.89));
    const cPlaster = chrom(skinToneRgba(1));
    const area2 = Math.abs(
      (cOlive[0] - cMahogany[0]) * (cRosy[1] - cMahogany[1]) -
      (cOlive[1] - cMahogany[1]) * (cRosy[0] - cMahogany[0]),
    );
    expect(area2).toBeGreaterThan(1e-3);
    expect(Math.hypot(cPlaster[0] - cRosy[0], cPlaster[1] - cRosy[1])).toBeGreaterThan(0.01);

    // Preserves skinTone across figure switches and unsets on null.
    const m1 = mergeBodyForm(FIGURE_DEFAULTS.male, { skinTone: 0.35 });
    expect(m1.skinTone).toBeCloseTo(0.35, 4);
    const m2 = mergeBodyForm(m1, { figure: 'female' });
    expect(m2.figure).toBe('female');
    expect(m2.skinTone).toBeCloseTo(0.35, 4);
    expect(mergeBodyForm(m2, { skinTone: null } as unknown as Partial<BodyFormMeasurements>).skinTone).toBeUndefined();
  });

  it('updates skinTone in O(1) sharing mesh buffers without invalidating bodyFormKey or triggering compileCsgNodes', async () => {
    const initial = bodyFormNode('form', 'form', { figure: 'female' });
    expect(initial.geoms.every((g) => g.rgba?.slice(0, 3).every((v, k) => Math.abs(v - DEFAULT_MANNEQUIN_RGBA[k]) < 1e-4))).toBe(true);
    useStore.setState({ sceneGraph: { nodes: [initial] }, model: null, data: null, undoStack: [] });

    const beforeSkin = useStore.getState().sceneGraph.nodes[0].geoms.find((g) => g.name === 'form_skin')!;
    const beforeKey = bodyFormKey(initial);

    // Simulate dragging the Skin Tone slider in BodyFormCard (skipRecompile = true, O(1) applySkinTone).
    for (const tone of [0.18, 0.48, 0.66, 0.92]) {
      const cur = useStore.getState().sceneGraph.nodes[0];
      useStore.getState().updateNode(
        'form',
        { bodyForm: { skinTone: tone }, geoms: applySkinTone(cur.geoms, tone) } as Partial<SceneNode>,
        true,
      );
    }

    const updated = useStore.getState().sceneGraph.nodes[0];
    expect(updated.bodyForm?.skinTone).toBeCloseTo(0.92, 4);
    expect(bodyFormKey(updated)).toBe(beforeKey);
    expect(needsBodyFormBuild(updated)).toBe(false);

    const afterSkin = updated.geoms.find((g) => g.name === 'form_skin')!;
    expect(afterSkin.rgba).toEqual(skinToneRgba(0.92));
    // Vertex and face buffers are shared by reference — zero re-meshing or array copying!
    expect(afterSkin.vertices).toBe(beforeSkin.vertices);
    expect(afterSkin.faces).toBe(beforeSkin.faces);

    // Background compiler must perform 0 rebuilds when only skinTone changed.
    const builtCount = await compileCsgNodes(true, { colliders: false });
    expect(builtCount).toBe(0);

    // Fresh builds also emit skinToneRgba directly.
    const fresh = bodyFormNode('f2', 'f2', { figure: 'male', skinTone: 0.28 });
    expect(fresh.geoms.find((g) => g.name === 'f2_headSkin')!.rgba).toEqual(skinToneRgba(0.28));
  });

  it('resolveBodyFormsForBuild populates lazy preset geoms and re-posed form geoms without mutating store sceneGraph prematurely', async () => {
    const lazyPresetForm: SceneNode = {
      id: 'form',
      name: 'form',
      type: 'body',
      pos: [-0.48, 0, 0],
      bodyForm: clampBodyForm({ figure: 'female', skinTone: 0.48 }),
      geoms: [],
      joints: [],
      children: [],
    };
    const inputGraph = { nodes: [lazyPresetForm] };
    useStore.setState({ sceneGraph: inputGraph });

    const resolved = await resolveBodyFormsForBuild(inputGraph);
    // Live store sceneGraph stays untouched until recompile's atomic applyBuilt frame!
    expect(useStore.getState().sceneGraph.nodes[0].geoms).toEqual([]);
    // Resolved build graph has all 40+ dynamic/internal form geoms with skinTone applied and bodyFormBuilt set!
    const builtForm = resolved.nodes[0];
    expect(builtForm.geoms.length).toBeGreaterThan(20);
    expect(needsBodyFormBuild(builtForm)).toBe(false);
    expect(builtForm.geoms.find((g) => g.name === 'form_skin')!.rgba).toEqual(skinToneRgba(0.48));
    expect(builtForm.geoms.find((g) => g.name === 'form_skin')!.dynamic).toBe(true);

    // Calling again on an up-to-date graph is an O(1) identity return.
    expect(await resolveBodyFormsForBuild(resolved)).toBe(resolved);
  });
});

describe('head-to-neck continuity, sculpted ears, and articulated hand fingers', () => {
  const inspectMesh = (vertices: number[], faces: number[]) => {
    const pts: [number, number, number][] = [];
    for (let i = 0; i < vertices.length; i += 3) pts.push([vertices[i], -vertices[i + 2], vertices[i + 1]]);
    let vol6 = 0;
    const normals: [number, number, number][] = [];
    const edgeTris = new Map<string, number[]>();
    for (let t = 0; t < faces.length; t += 3) {
      const ia = faces[t], ib = faces[t + 1], ic = faces[t + 2];
      const a = pts[ia], b = pts[ib], c = pts[ic];
      const cx = b[1] * c[2] - b[2] * c[1], cy = b[2] * c[0] - b[0] * c[2], cz = b[0] * c[1] - b[1] * c[0];
      vol6 += a[0] * cx + a[1] * cy + a[2] * cz;
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const nl = Math.hypot(nx, ny, nz) || 1e-12;
      normals.push([nx / nl, ny / nl, nz / nl]);
      for (const [p, q] of [[ia, ib], [ib, ic], [ic, ia]]) {
        const k = p < q ? `${p},${q}` : `${q},${p}`;
        let list = edgeTris.get(k);
        if (!list) { list = []; edgeTris.set(k, list); }
        list.push(t / 3);
      }
    }
    let nonManifold = 0, over30 = 0;
    for (const [, ts] of edgeTris) {
      if (ts.length !== 2) { nonManifold++; continue; }
      const n0 = normals[ts[0]], n1 = normals[ts[1]];
      const d = Math.max(-1, Math.min(1, n0[0] * n1[0] + n0[1] * n1[1] + n0[2] * n1[2]));
      if ((Math.acos(d) * 180) / Math.PI >= 30) over30++;
    }
    return { pts, volume: vol6 / 6, nonManifold, over30 };
  };

  const mirrorMissRatio = (a: number[], b: number[]) => {
    const at = new Set<string>();
    for (let i = 0; i < b.length; i += 3) at.add(`${Math.round(b[i] * 1e5)},${Math.round(b[i + 1] * 1e5)},${Math.round(b[i + 2] * 1e5)}`);
    let miss = 0;
    for (let i = 0; i < a.length; i += 3) if (!at.has(`${Math.round(-a[i] * 1e5)},${Math.round(a[i + 1] * 1e5)},${Math.round(a[i + 2] * 1e5)}`)) miss++;
    return miss / (a.length / 3);
  };

  const minPointDist = (p: [number, number, number], targetPts: [number, number, number][]) => {
    let best = Infinity;
    for (const q of targetPts) {
      const d = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
      if (d < best) best = d;
    }
    return best;
  };

  it('extends the head limb continuously down to the base of the neck and supports neck-to-crown garments', () => {
    for (const figure of ['male', 'female'] as const) {
      const m = clampBodyForm({ figure });
      const P = proportions(m), L = bodyLandmarks(m);
      const head = formLimbs(m).head;
      const zStart = head.path.at(0)[2];
      const zEnd = head.path.at(head.length)[2];

      // Head limb starts at the base of the neck (at or below shoulderZ/hpsZ), well below neckTop.
      expect(zStart, `${figure} head start <= shoulderZ`).toBeLessThanOrEqual(P.shoulderZ + 1e-6);
      expect(zStart, `${figure} head start < hpsZ`).toBeLessThan(L.hpsZ - 0.02 * P.s);
      expect(zStart, `${figure} head start < neckTop`).toBeLessThan(P.neckTop - 0.06 * P.s);
      expect(zEnd + (head.endCap ?? 0), `${figure} head reaches crown`).toBeCloseTo(P.crown, 3);

      // Continuous non-degenerate neck cross-sections all the way from base of neck to jaw.
      for (let f = 0; f <= 0.35; f += 0.05) {
        const sec = head.section(f * head.length);
        expect(sec.w).toBeGreaterThan(0.04 * P.s);
        expect(sec.h).toBeGreaterThan(0.04 * P.s);
      }

      // Visual headSkin overlaps torso skin continuously through the neck.
      const form = bodyFormNode('form', 'form', m);
      const headSkin = inspectMesh(
        form.geoms.find((g) => g.name === 'form_headSkin')!.vertices!,
        form.geoms.find((g) => g.name === 'form_headSkin')!.faces!,
      );
      expect(headSkin.nonManifold).toBe(0);
      expect(headSkin.volume).toBeGreaterThan(0);
      expect(Math.min(...headSkin.pts.map((p) => p[2]))).toBeLessThan(P.shoulderZ);
      expect(Math.max(...headSkin.pts.map((p) => p[2]))).toBeCloseTo(P.crown, 3);
    }

    // A full hood/balaclava tube from base of neck to crown and a mitten/glove over armL both build cleanly.
    const femaleM = clampBodyForm({ figure: 'female' });
    const balaclava = garmentShell({ garment: 'tube', over: 'head', from: 0.1, to: 1, cap: true, gores: 4 }, femaleM);
    expect(balaclava.points.length).toBeGreaterThan(50);
    expect(balaclava.panels.length).toBeGreaterThanOrEqual(2);
    const glove = garmentShell({ garment: 'tube', over: 'armL', from: 0.78, to: 1, cap: true, gores: 2 }, femaleM);
    expect(glove.points.length).toBeGreaterThan(40);
    expect(glove.panels.length).toBeGreaterThanOrEqual(2);
  });

  it('adds smooth, manifold, mirrored 3D ears anchored to the head in standing and squatting poses', () => {
    for (const cfg of [
      { figure: 'male' as const },
      { figure: 'female' as const },
      { figure: 'female' as const, kneeBend: 95, stance: 10 },
    ]) {
      const m = clampBodyForm(cfg);
      const P = proportions(m), s = P.s;
      const form = bodyFormNode('form', 'form', m);
      const headSkin = inspectMesh(
        form.geoms.find((g) => g.name === 'form_headSkin')!.vertices!,
        form.geoms.find((g) => g.name === 'form_headSkin')!.faces!,
      );
      const earLGeom = form.geoms.find((g) => g.name === 'form_earL')!;
      const earRGeom = form.geoms.find((g) => g.name === 'form_earR')!;
      expect(earLGeom.type).toBe('mesh');
      expect(earLGeom.role).toBe('visual');
      expect(earRGeom.type).toBe('mesh');
      expect(earRGeom.role).toBe('visual');
      expect(mirrorMissRatio(earLGeom.vertices!, earRGeom.vertices!)).toBeLessThan(0.01);

      for (const [tag, g, sign] of [['L', earLGeom, 1], ['R', earRGeom, -1]] as const) {
        const ear = inspectMesh(g.vertices!, g.faces!);
        expect(ear.nonManifold, `${cfg.figure} ear${tag} manifold`).toBe(0);
        expect(ear.volume, `${cfg.figure} ear${tag} outward winding`).toBeGreaterThan(0);
        expect(ear.over30, `${cfg.figure} ear${tag} smooth (<30°)`).toBe(0);

        const zs = ear.pts.map((p) => p[2]);
        const minZ = Math.min(...zs), maxZ = Math.max(...zs);
        // Sits between nasal base and brow, following P.crown in both standing and squatting poses.
        expect(minZ).toBeGreaterThan(P.crown - 0.175 * s);
        expect(maxZ).toBeLessThan(P.crown - 0.095 * s);
        expect(maxZ - minZ).toBeGreaterThan(0.045 * s);

        // Medial side anchored into headSkin; lateral helix protrudes proud of the skull.
        const xs = ear.pts.map((p) => sign * p[0]);
        const outerX = Math.max(...xs);
        expect(outerX).toBeGreaterThan(0.078 * s);
        expect(outerX).toBeLessThan(0.095 * s);
        const midPt = ear.pts[Math.floor(ear.pts.length / 2)];
        expect(minPointDist(midPt, headSkin.pts)).toBeLessThan(0.016 * s);
      }
    }
  });

  it('adds smooth, manifold, mirrored articulated fingers on both hands anchored in standing, bent, and squatting poses', () => {
    const fingerNames = ['index', 'middle', 'ring', 'pinky'] as const;
    for (const cfg of [
      { figure: 'male' as const },
      { figure: 'female' as const },
      { figure: 'male' as const, armAngle: 70, elbowBend: 120 },
      { figure: 'female' as const, kneeBend: 95, stance: 10 },
    ]) {
      const m = clampBodyForm(cfg);
      const s = m.height / 1.75;
      const form = bodyFormNode('form', 'form', m);

      for (const fName of fingerNames) {
        const gL = form.geoms.find((g) => g.name === `form_${fName}L`)!;
        const gR = form.geoms.find((g) => g.name === `form_${fName}R`)!;
        expect(gL, `${fName}L exists`).toBeDefined();
        expect(gR, `${fName}R exists`).toBeDefined();
        expect(gL.type).toBe('mesh');
        expect(gL.role).toBe('visual');
        expect(mirrorMissRatio(gL.vertices!, gR.vertices!)).toBeLessThan(0.01);
      }

      for (const side of ['L', 'R'] as const) {
        const arm = inspectMesh(
          form.geoms.find((g) => g.name === `form_arm${side}`)!.vertices!,
          form.geoms.find((g) => g.name === `form_arm${side}`)!.faces!,
        );
        const limb = formLimbs(m)[side === 'L' ? 'armL' : 'armR'];
        const tw = limb.path.tangent(m.armLength);
        const wrist = limb.path.at(m.armLength);
        const sideSign = side === 'L' ? 1 : -1;
        const toBodyRaw = [-sideSign, 0, 0].map((v, k) => v - tw[k] * -sideSign * tw[0]);
        const toBodyLen = Math.hypot(...toBodyRaw) || 1;
        const inward = toBodyRaw.map((v) => v / toBodyLen);
        const reaches: Record<string, number> = {};

        for (const fName of fingerNames) {
          const g = form.geoms.find((q) => q.name === `form_${fName}${side}`)!;
          const fm = inspectMesh(g.vertices!, g.faces!);
          expect(fm.nonManifold, `${fName}${side} manifold`).toBe(0);
          expect(fm.volume, `${fName}${side} outward winding`).toBeGreaterThan(0);
          expect(fm.over30, `${fName}${side} smooth (<30°)`).toBe(0);

          // Finger base is anchored directly inside the palm mesh (within 14 mm of palm skin).
          const basePt = fm.pts[0];
          expect(minPointDist(basePt, arm.pts), `${fName}${side} anchored to palm`).toBeLessThan(0.014 * s);

          // Fingertip curls palmarly (inward toward the body), never backward/dorsally.
          const tipPt = fm.pts[fm.pts.length - 1];
          const curlDot = (tipPt[0] - basePt[0]) * inward[0] + (tipPt[1] - basePt[1]) * inward[1] + (tipPt[2] - basePt[2]) * inward[2];
          expect(curlDot, `${fName}${side} curls palmarly toward body`).toBeGreaterThan(0.005 * s);

          // Max projection along the hand axis from the wrist.
          reaches[fName] = Math.max(
            ...fm.pts.map((p) => (p[0] - wrist[0]) * tw[0] + (p[1] - wrist[1]) * tw[1] + (p[2] - wrist[2]) * tw[2]),
          );
        }
        // Natural anatomical finger length order: middle longest, pinky shortest.
        expect(reaches.middle).toBeGreaterThan(reaches.index);
        expect(reaches.middle).toBeGreaterThan(reaches.ring);
        expect(reaches.index).toBeGreaterThan(reaches.pinky);
        expect(reaches.ring).toBeGreaterThan(reaches.pinky);
      }
    }
  });
});
