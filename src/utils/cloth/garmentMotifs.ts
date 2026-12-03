/**
 * Area-scattered trims (deterministic Poisson-disk / blue-noise sampling in
 * flat UV space) and placed appliqué motifs sewn onto garment panels or flat
 * cloth pieces via barycentric tacks with 0 crossings.
 */

import type {
  BodyFormMeasurements, GarmentMotif, GarmentTrim, MotifKind, TrimKind,
} from '../../types/cloth';
import { resolveGarmentHeightRange, resolveGarmentPoint } from './garmentPoint';
import {
  flatTack, locateFlat, panelsNamed, placeSurfacePiece, SEWN_OFF,
  type AddOnPiece, type HostPanel,
} from './garmentAddOns';

/** A trim placed at exact barycentric coordinates on a panel/piece triangle. */
export interface BaryTrim {
  kind: TrimKind;
  particle: number;
  tri: [number, number, number];
  bary: [number, number, number];
  size: number;
  height?: number;
  rgba: number[];
}

/** Deterministic 32-bit PRNG (Mulberry32). */
function mulberry32(seed: number): () => number {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function triArea2D(a: number[], b: number[], c: number[]): number {
  return Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) * 0.5;
}

/**
 * Deterministic Bridson Poisson-disk sampling over a single HostPanel's flat
 * UV triangles, guaranteeing pairwise UV separation >= `minDist` and optional
 * 3D height band `z` filtering.
 */
export function scatterTrimsOnPanel(
  panel: HostPanel,
  x: number[][],
  trim: GarmentTrim,
  size: number,
  rgba: number[],
  minDist: number,
  seed: number,
  jitter: number,
  maxCount?: number,
  zBand?: [number, number],
): BaryTrim[] {
  const nTris = panel.tris.length / 3;
  if (nTris === 0 || minDist <= 0) return [];
  if (maxCount !== undefined && maxCount <= 0) return [];

  // Precompute eligible triangles and cumulative area for weighted seeding.
  const eligTris: number[] = [];
  const cumArea: number[] = [];
  let totalArea = 0;
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (let t = 0; t < panel.tris.length; t += 3) {
    const i0 = panel.tris[t], i1 = panel.tris[t + 1], i2 = panel.tris[t + 2];
    const p0 = x[panel.particles[i0]], p1 = x[panel.particles[i1]], p2 = x[panel.particles[i2]];
    if (zBand) {
      const zMinT = Math.min(p0[2], p1[2], p2[2]);
      const zMaxT = Math.max(p0[2], p1[2], p2[2]);
      if (zMaxT < zBand[0] || zMinT > zBand[1]) continue;
    }
    const a = panel.uv[i0], b = panel.uv[i1], c = panel.uv[i2];
    const area = triArea2D(a, b, c);
    if (area < 1e-10) continue;
    totalArea += area;
    eligTris.push(t);
    cumArea.push(totalArea);
    u0 = Math.min(u0, a[0], b[0], c[0]); u1 = Math.max(u1, a[0], b[0], c[0]);
    v0 = Math.min(v0, a[1], b[1], c[1]); v1 = Math.max(v1, a[1], b[1], c[1]);
  }
  if (!eligTris.length || totalArea <= 0) return [];

  const rng = mulberry32(seed);
  const r = Math.max(minDist, size * 1.05);
  const r2 = r * r;
  const cell = r / Math.SQRT2;
  const cols = Math.max(1, Math.ceil((u1 - u0) / cell) + 1);
  const rows = Math.max(1, Math.ceil((v1 - v0) / cell) + 1);
  const grid = new Int32Array(cols * rows).fill(-1);
  const pts: [number, number][] = [];
  const results: BaryTrim[] = [];
  const active: number[] = [];

  const gridIdx = (u: number, v: number): [number, number] => [
    Math.floor((u - u0) / cell),
    Math.floor((v - v0) / cell),
  ];

  const fits = (u: number, v: number): boolean => {
    const [gi, gj] = gridIdx(u, v);
    if (gi < 0 || gi >= cols || gj < 0 || gj >= rows) return false;
    const iLo = Math.max(0, gi - 2), iHi = Math.min(cols - 1, gi + 2);
    const jLo = Math.max(0, gj - 2), jHi = Math.min(rows - 1, gj + 2);
    for (let i = iLo; i <= iHi; i++) {
      for (let j = jLo; j <= jHi; j++) {
        const idx = grid[j * cols + i];
        if (idx < 0) continue;
        const du = pts[idx][0] - u, dv = pts[idx][1] - v;
        if (du * du + dv * dv < r2 - 1e-12) return false;
      }
    }
    return true;
  };

  const tryAccept = (u: number, v: number): boolean => {
    if (!fits(u, v)) return false;
    const loc = locateFlat(panel, [u, v]);
    if (!loc.inside) return false;
    const t0 = panel.tris[loc.t], t1 = panel.tris[loc.t + 1], t2 = panel.tris[loc.t + 2];
    if (zBand) {
      const zVal = loc.bary[0] * x[panel.particles[t0]][2]
        + loc.bary[1] * x[panel.particles[t1]][2]
        + loc.bary[2] * x[panel.particles[t2]][2];
      if (zVal < zBand[0] || zVal > zBand[1]) return false;
    }
    const [gi, gj] = gridIdx(u, v);
    const idx = pts.length;
    pts.push([u, v]);
    grid[gj * cols + gi] = idx;
    active.push(idx);
    results.push({
      kind: trim.kind,
      particle: t0,
      tri: [t0, t1, t2],
      bary: loc.bary,
      size,
      ...(trim.height !== undefined ? { height: trim.height } : {}),
      rgba,
    });
    return true;
  };

  const sampleRandomInPanel = (): [number, number] => {
    const target = rng() * totalArea;
    let lo = 0, hi = cumArea.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumArea[mid] < target) lo = mid + 1; else hi = mid;
    }
    const t = eligTris[lo];
    const a = panel.uv[panel.tris[t]], b = panel.uv[panel.tris[t + 1]], c = panel.uv[panel.tris[t + 2]];
    let r1 = rng(), r2s = rng();
    if (r1 + r2s > 1) { r1 = 1 - r1; r2s = 1 - r2s; }
    const r0 = 1 - r1 - r2s;
    return [r0 * a[0] + r1 * b[0] + r2s * c[0], r0 * a[1] + r1 * b[1] + r2s * c[1]];
  };

  const limit = maxCount ?? Math.min(2000, Math.max(1, Math.ceil((totalArea / (r * r)) * 1.5)));
  const jClamp = Math.max(0, Math.min(1, jitter));
  const kAttempts = 24;

  // Seed across disconnected islands / multiple starting regions if needed.
  const seedTries = Math.min(40, Math.max(8, Math.ceil(limit * 0.25)));
  for (let s = 0; s < seedTries && results.length < limit; s++) {
    const [su, sv] = sampleRandomInPanel();
    if (!tryAccept(su, sv)) continue;
    while (active.length > 0 && results.length < limit) {
      const ai = Math.floor(rng() * active.length);
      const base = pts[active[ai]];
      let found = false;
      for (let k = 0; k < kAttempts; k++) {
        const angle = rng() * Math.PI * 2;
        const dist = r * (1 + rng() * jClamp);
        const nu = base[0] + Math.cos(angle) * dist;
        const nv = base[1] + Math.sin(angle) * dist;
        if (tryAccept(nu, nv)) {
          found = true;
          if (results.length >= limit) break;
        }
      }
      if (!found) {
        active[ai] = active[active.length - 1];
        active.pop();
      }
    }
  }

  return results;
}

/**
 * Scatter all trims with `trim.scatter` across matching HostPanels.
 * Returns a map from panel index to its scattered `BaryTrim[]`.
 */
export function scatterTrimsOnPanels(
  panels: HostPanel[],
  x: number[][],
  trims: GarmentTrim[],
  defaults: Record<TrimKind, { size: number; spacing: number; rgba: number[] }>,
  form?: BodyFormMeasurements,
  toWorld?: (p: number[]) => number[],
): Map<number, BaryTrim[]> {
  const out = new Map<number, BaryTrim[]>();
  const resolveBand = (z: NonNullable<GarmentTrim['scatter']>['z']): [number, number] | undefined => {
    if (!z) return undefined;
    const raw: [number, number] = form
      ? resolveGarmentHeightRange(z, form)
      : [typeof z[0] === 'number' ? z[0] : 0, typeof z[1] === 'number' ? z[1] : 3];
    const lo = Math.min(raw[0], raw[1]), hi = Math.max(raw[0], raw[1]);
    if (!toWorld) return [lo, hi];
    const z0 = toWorld([0, 0, lo])[2], z1 = toWorld([0, 0, hi])[2];
    return [Math.min(z0, z1), Math.max(z0, z1)];
  };
  const panelArea = (panel: HostPanel, zBand?: [number, number]): number => {
    let area = 0;
    for (let t = 0; t < panel.tris.length; t += 3) {
      const i0 = panel.tris[t], i1 = panel.tris[t + 1], i2 = panel.tris[t + 2];
      if (zBand) {
        const p0 = x[panel.particles[i0]], p1 = x[panel.particles[i1]], p2 = x[panel.particles[i2]];
        if (Math.max(p0[2], p1[2], p2[2]) < zBand[0] || Math.min(p0[2], p1[2], p2[2]) > zBand[1]) continue;
      }
      area += triArea2D(panel.uv[i0], panel.uv[i1], panel.uv[i2]);
    }
    return area;
  };

  trims.forEach((trim, ti) => {
    const sc = trim.scatter;
    if (!sc) return;
    const def = defaults[trim.kind];
    const size = trim.size ?? def.size;
    const rgba = trim.rgba ?? def.rgba;
    const targets: number[] = [];
    if (sc.on) {
      const names = Array.isArray(sc.on) ? sc.on : [sc.on];
      const matched = new Set<HostPanel>();
      for (const nm of names) for (const p of panelsNamed(panels, nm)) matched.add(p);
      panels.forEach((p, idx) => { if (matched.has(p)) targets.push(idx); });
    } else {
      panels.forEach((_, idx) => targets.push(idx));
    }
    if (!targets.length) return;

    const zBand = resolveBand(sc.z);
    const areas = targets.map((idx) => panelArea(panels[idx], zBand));
    const totalArea = areas.reduce((a, b) => a + b, 0);
    if (totalArea <= 0) return;

    const minDist = sc.spacing
      ?? (sc.count && sc.count > 0
        ? Math.max(size * 1.15, Math.sqrt(totalArea / (sc.count * 1.2)))
        : (trim.spacing ?? Math.max(def.spacing, size * 2.5)));
    const baseSeed = sc.seed ?? (ti + 1) * 1337;
    const jitter = sc.jitter ?? 0.85;

    // Distribute count proportionally across target panels if count is specified.
    let remaining = sc.count;
    targets.forEach((pIdx, k) => {
      let budget: number | undefined;
      if (remaining !== undefined) {
        if (k === targets.length - 1) {
          budget = Math.max(0, remaining);
        } else {
          budget = Math.round((areas[k] / totalArea) * sc.count!);
          budget = Math.min(budget, remaining);
        }
        remaining = Math.max(0, remaining - budget);
      }
      const placed = scatterTrimsOnPanel(
        panels[pIdx], x, trim, size, rgba, minDist,
        baseSeed + pIdx * 7919 + ti * 101,
        jitter, budget, zBand,
      );
      if (placed.length) {
        const list = out.get(pIdx);
        if (list) list.push(...placed); else out.set(pIdx, placed);
      }
    });
  });
  return out;
}

/** Generate a clean closed CCW 2D polygon for a motif silhouette centered at [0, 0]. */
export function motifOutline(kind: MotifKind, size: number, rotationDeg = 0): [number, number][] {
  const R = Math.max(0.004, size * 0.5);
  let pts: [number, number][] = [];
  switch (kind) {
    case 'star': {
      const spikes = 5, inner = R * 0.42;
      for (let i = 0; i < spikes * 2; i++) {
        const a = Math.PI / 2 + (i * Math.PI) / spikes;
        const rad = i % 2 === 0 ? R : inner;
        pts.push([Math.cos(a) * rad, Math.sin(a) * rad]);
      }
      break;
    }
    case 'heart': {
      const n = 18;
      // Parametric heart scaled to fit within [-R, R].
      for (let i = 0; i < n; i++) {
        const t = (i / n) * Math.PI * 2;
        const hx = 16 * Math.sin(t) ** 3;
        const hy = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
        pts.push([(hx / 17) * R, (hy / 17) * R]);
      }
      // Ensure CCW winding
      pts.reverse();
      break;
    }
    case 'diamond': {
      pts = [
        [0, -R],
        [R * 0.72, 0],
        [0, R],
        [-R * 0.72, 0],
      ];
      break;
    }
    case 'circle': {
      const n = 16;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        pts.push([Math.cos(a) * R, Math.sin(a) * R]);
      }
      break;
    }
    case 'crest': {
      // Classic heraldic shield
      pts = [
        [0, -R],
        [R * 0.55, -R * 0.55],
        [R * 0.82, -R * 0.05],
        [R * 0.85, R * 0.65],
        [R * 0.45, R * 0.85],
        [0, R * 0.92],
        [-R * 0.45, R * 0.85],
        [-R * 0.85, R * 0.65],
        [-R * 0.82, -R * 0.05],
        [-R * 0.55, -R * 0.55],
      ];
      break;
    }
    case 'flower': {
      const petals = 5, n = petals * 4;
      for (let i = 0; i < n; i++) {
        const a = Math.PI / 2 + (i / n) * Math.PI * 2;
        const rad = R * (0.58 + 0.42 * Math.abs(Math.sin((petals * (a - Math.PI / 2)) / 2)));
        pts.push([Math.cos(a) * rad, Math.sin(a) * rad]);
      }
      break;
    }
    case 'badge': {
      // Chamfered octagon / shield badge
      const w = R * 0.95, h = R * 0.72, c = R * 0.25;
      pts = [
        [-w + c, -h], [w - c, -h], [w, -h + c], [w, h - c],
        [w - c, h], [-w + c, h], [-w, h - c], [-w, -h + c],
      ];
      break;
    }
    case 'patch': {
      // Rounded square appliqué patch
      const w = R * 0.9, c = R * 0.18;
      pts = [
        [-w + c, -w], [w - c, -w], [w, -w + c], [w, w - c],
        [w - c, w], [-w + c, w], [-w, w - c], [-w, -w + c],
      ];
      break;
    }
  }
  if (rotationDeg) {
    const rad = (rotationDeg * Math.PI) / 180;
    const cs = Math.cos(rad), sn = Math.sin(rad);
    pts = pts.map(([u, v]) => [u * cs - v * sn, u * sn + v * cs]);
  }
  return pts;
}

function buildMotifSurfacePiece(
  name: string,
  origin: [number, number, number],
  upHint: [number, number, number],
  motif: GarmentMotif,
  hostTris: number[],
  x: number[][],
  normalOf: (p: number) => number[],
  spacing: number,
  below: AddOnPiece[],
  source?: string,
): AddOnPiece {
  const kind: MotifKind = motif.kind ?? 'star';
  const size = Math.max(0.008, motif.size ?? 0.06);
  const raised = Math.max(0, motif.raised ?? 0);
  const poly = motifOutline(kind, size, motif.rotation ?? 0);
  const edges = poly.map((p, i) => ({
    id: `e${i}`,
    pts: [p, poly[(i + 1) % poly.length]] as [number, number][],
  }));
  const r = Math.max(1e-6, size * 0.5);
  const piece = placeSurfacePiece(
    {
      name,
      edges,
      origin,
      upHint,
      sewnEdges: new Set(edges.map((e) => e.id)),
      tackInterior: true,
      freeOff: SEWN_OFF,
      domeAt: raised > 0
        ? (u, v, onBoundary) => (onBoundary ? 0 : raised * Math.cos(Math.min(1, Math.hypot(u, v) / r) * Math.PI * 0.5))
        : undefined,
      spacing,
      below,
    },
    hostTris,
    x,
    normalOf,
  );
  piece.rgba = motif.rgba ?? [0.85, 0.2, 0.22, 1];
  if (motif.material) piece.material = motif.material;
  if (raised > 0) piece.pressed = true;
  if (source) piece.source = source;
  return piece;
}

/** Build placed motifs for a garment from `GarmentDraft.motifs` onto the continuous 3D surface. */
export function motifPieces(
  motifs: GarmentMotif[],
  panels: HostPanel[],
  x: number[][],
  spacing: number,
  form: BodyFormMeasurements | undefined,
  toWorld: (p: number[]) => number[],
  below: AddOnPiece[],
  allHostTris?: number[],
  allNormalOf?: (p: number) => number[],
): AddOnPiece[] {
  const out: AddOnPiece[] = [];
  if (!motifs.length) return out;
  const stacked = [...below];
  const normMap = allNormalOf ? null : (() => {
    const mp = new Map<number, number[]>();
    for (const hp of panels) hp.particles.forEach((p, l) => { if (!mp.has(p)) mp.set(p, hp.normal(l)); });
    return mp;
  })();
  const normFn = allNormalOf ?? ((p: number) => normMap!.get(p) ?? [0, 0, 1]);
  const o0 = toWorld([0, 0, 0]), o1 = toWorld([0, 0, 1]);
  const worldUp: [number, number, number] = [o1[0] - o0[0], o1[1] - o0[1], o1[2] - o0[2]];

  motifs.forEach((motif, idx) => {
    const candidates = motif.on ? panelsNamed(panels, motif.on) : panels;
    if (!candidates.length) return;
    const targetTris = motif.on || !allHostTris
      ? candidates.flatMap((hp) => hp.tris.map((l) => hp.particles[l]))
      : allHostTris;
    if (!targetTris.length) return;
    const localPt = resolveGarmentPoint(motif.at, form);
    const targets: { pt: number[]; suffix: string }[] = [{ pt: localPt, suffix: motif.mirror ? '_L' : '' }];
    if (motif.mirror) {
      targets.push({ pt: [-localPt[0], localPt[1], localPt[2]], suffix: '_R' });
    }
    const baseName = motif.name ?? `motif_${idx}`;
    for (const { pt, suffix } of targets) {
      const worldPt = toWorld(pt) as [number, number, number];
      const piece = buildMotifSurfacePiece(
        `${baseName}${suffix}`,
        worldPt,
        worldUp,
        motif,
        targetTris,
        x,
        normFn,
        spacing,
        stacked,
        `motifs.${idx}`,
      );
      out.push(piece);
      stacked.push(piece);
    }
  });
  return out;
}

/** Build placed motifs for a flat `ClothPiece` (supports 2D [u, v] or 3D [x, y, z] `at`). */
export function pieceMotifPieces(
  motifs: GarmentMotif[],
  panel: HostPanel,
  x: number[][],
  spacing: number,
  toWorld: (p: number[]) => number[],
): AddOnPiece[] {
  const out: AddOnPiece[] = [];
  if (!motifs.length) return out;
  const panelTris = panel.tris.map((l) => panel.particles[l]);
  if (!panelTris.length) return out;
  const normMap = new Map<number, number[]>();
  panel.particles.forEach((p, l) => { if (!normMap.has(p)) normMap.set(p, panel.normal(l)); });
  const normFn = (p: number) => normMap.get(p) ?? [0, 0, 1];
  const o0 = toWorld([0, 0, 0]), o1 = toWorld([0, 0, 1]);
  const worldUp: [number, number, number] = [o1[0] - o0[0], o1[1] - o0[1], o1[2] - o0[2]];

  motifs.forEach((motif, idx) => {
    let origin: [number, number, number];
    let upHint: [number, number, number] = worldUp;
    if (Array.isArray(motif.at) && motif.at.length === 2) {
      const uv: [number, number] = [motif.at[0], motif.at[1]];
      origin = flatTack(panel, uv, x, 0, false, 0).at as [number, number, number];
      const upPt = flatTack(panel, [uv[0], uv[1] + 0.02], x, 0, false, 0).at;
      const du = [upPt[0] - origin[0], upPt[1] - origin[1], upPt[2] - origin[2]];
      const dl = Math.hypot(du[0], du[1], du[2]);
      if (dl > 1e-5) upHint = [du[0] / dl, du[1] / dl, du[2] / dl];
    } else {
      const worldPt = toWorld(resolveGarmentPoint(motif.at));
      origin = [worldPt[0], worldPt[1], worldPt[2]];
    }
    const name = motif.name ?? `${panel.name}_motif_${idx}`;
    const piece = buildMotifSurfacePiece(name, origin, upHint, motif, panelTris, x, normFn, spacing, out, `motifs.${idx}`);
    out.push(piece);
  });
  return out;
}
