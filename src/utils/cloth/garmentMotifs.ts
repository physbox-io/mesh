/**
 * Area-scattered trims (deterministic Poisson-disk / blue-noise sampling in
 * flat UV space) and placed appliqué motifs sewn onto garment panels or flat
 * cloth pieces via barycentric tacks with 0 crossings.
 */

import type {
  BodyFormMeasurements, GarmentMotif, GarmentTrim, MotifKind, TrimKind,
} from '../../types/cloth';
import { meshOutline } from './clothMesh';
import { resolveGarmentPoint } from './garmentPoint';
import {
  flatTack, heightOver, hostEdge, locateFlat, panelsNamed, patchSag, SEWN_OFF,
  type AddOnPiece, type AddOnTack, type HostPanel,
} from './garmentAddOns';

/** A trim placed at exact barycentric coordinates on a panel/piece triangle. */
export interface BaryTrim {
  kind: TrimKind;
  particle: number;
  tri: [number, number, number];
  bary: [number, number, number];
  size: number;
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
): Map<number, BaryTrim[]> {
  const out = new Map<number, BaryTrim[]>();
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

    const areas = targets.map((idx) => panelArea(panels[idx], sc.z));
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
        jitter, budget, sc.z,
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

function panelBbox(uv: number[][]) {
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (const [u, v] of uv) {
    u0 = Math.min(u0, u); u1 = Math.max(u1, u);
    v0 = Math.min(v0, v); v1 = Math.max(v1, v);
  }
  return { u0, u1, v0, v1 };
}

/** Build a single placed appliqué motif on a HostPanel with 0 crossings. */
export function buildMotifOnPanel(
  name: string,
  panel: HostPanel,
  centre: number[],
  motif: GarmentMotif,
  x: number[][],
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
  const box = panelBbox(panel.uv);
  const mid = [(box.u0 + box.u1) / 2, (box.v0 + box.v1) / 2];
  const r = size * 0.5;

  const onePass = (step: number) => {
    const m = meshOutline(edges, step);
    let c = centre.slice();
    for (let k = 0; k < 12; k++) {
      if (m.uv.every(([u, v]) => locateFlat(panel, [c[0] + u, c[1] + v]).inside)) break;
      c = [c[0] + (mid[0] - c[0]) * 0.15, c[1] + (mid[1] - c[1]) * 0.15];
    }
    const onBoundary = new Set<number>();
    for (const e of edges) for (const vi of m.edgeVerts[e.id] ?? []) onBoundary.add(vi);
    const tacks: AddOnTack[] = [], start: number[][] = [];
    m.uv.forEach(([u, v], i) => {
      const q = [c[0] + u, c[1] + v];
      const isEdge = onBoundary.has(i);
      const radial = Math.min(1, Math.hypot(u, v) / Math.max(1e-6, r));
      const dome = isEdge ? 0 : raised * Math.cos(radial * Math.PI * 0.5);
      let off = SEWN_OFF + dome;
      if (below.length) {
        const pos = flatTack(panel, q, x, 0, false, i).at;
        const p1 = flatTack(panel, q, x, 1, false, i).at;
        const nl = Math.hypot(p1[0] - pos[0], p1[1] - pos[1], p1[2] - pos[2]) || 1;
        const n = [(p1[0] - pos[0]) / nl, (p1[1] - pos[1]) / nl, (p1[2] - pos[2]) / nl];
        off = Math.max(off, heightOver(pos, n, below) + SEWN_OFF + dome);
      }
      const { tack, at } = flatTack(panel, q, x, off, false, i);
      tacks.push(tack);
      start.push(at);
    });
    return { m, c, tacks, start };
  };

  let step = Math.min(spacing, size / 4, hostEdge(panel, centre[0] - r, centre[1] - r, centre[0] + r, centre[1] + r));
  step = Math.max(0.003, step);
  let made = onePass(step);
  for (let k = 0; k < 6 && patchSag(panel, x, made.m.uv, made.m.tris, made.c, made.start, made.tacks) > 0; k++) {
    made = onePass((step *= 0.75));
  }
  const { m, tacks, start } = made;
  const outline = edges.flatMap((e) => m.edgeVerts[e.id].slice(0, -1));
  return {
    name,
    rgba: motif.rgba ?? [0.85, 0.2, 0.22, 1],
    ...(motif.material ? { material: motif.material } : {}),
    uv: m.uv,
    tris: m.tris,
    outline,
    start,
    tacks,
    ...(raised > 0 ? { pressed: true } : {}),
    ...(source ? { source } : {}),
  };
}

/** Find the HostPanel and flat UV nearest to a 3D world-space point `target`. */
function nearestPanelUv(
  target: number[],
  panels: HostPanel[],
  x: number[][],
): { panel: HostPanel; uv: [number, number] } | null {
  let bestPanel: HostPanel | null = null;
  let bestUv: [number, number] = [0, 0];
  let bestD2 = Infinity;
  for (const panel of panels) {
    for (let i = 0; i < panel.particles.length; i++) {
      const p = x[panel.particles[i]];
      const d2 = (p[0] - target[0]) ** 2 + (p[1] - target[1]) ** 2 + (p[2] - target[2]) ** 2;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestPanel = panel;
        bestUv = [panel.uv[i][0], panel.uv[i][1]];
      }
    }
  }
  return bestPanel ? { panel: bestPanel, uv: bestUv } : null;
}

/** Build placed motifs for a garment from `GarmentDraft.motifs`. */
export function motifPieces(
  motifs: GarmentMotif[],
  panels: HostPanel[],
  x: number[][],
  spacing: number,
  form: BodyFormMeasurements | undefined,
  toWorld: (p: number[]) => number[],
  below: AddOnPiece[],
): AddOnPiece[] {
  const out: AddOnPiece[] = [];
  const stacked = [...below];
  motifs.forEach((motif, idx) => {
    const candidates = motif.on ? panelsNamed(panels, motif.on) : panels;
    if (!candidates.length) return;
    const localPt = resolveGarmentPoint(motif.at, form);
    const targets: { pt: number[]; suffix: string }[] = [{ pt: localPt, suffix: motif.mirror ? '_L' : '' }];
    if (motif.mirror) {
      targets.push({ pt: [-localPt[0], localPt[1], localPt[2]], suffix: '_R' });
    }
    const baseName = motif.name ?? `motif_${idx}`;
    for (const { pt, suffix } of targets) {
      const worldPt = toWorld(pt);
      const hit = nearestPanelUv(worldPt, candidates, x);
      if (!hit) continue;
      const piece = buildMotifOnPanel(
        `${baseName}${suffix}`,
        hit.panel,
        hit.uv,
        motif,
        x,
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
  motifs.forEach((motif, idx) => {
    let uv: [number, number];
    if (Array.isArray(motif.at) && motif.at.length === 2) {
      uv = [motif.at[0], motif.at[1]];
    } else {
      const worldPt = toWorld(resolveGarmentPoint(motif.at));
      const hit = nearestPanelUv(worldPt, [panel], x);
      if (!hit) return;
      uv = hit.uv;
    }
    const name = motif.name ?? `${panel.name}_motif_${idx}`;
    const piece = buildMotifOnPanel(name, panel, uv, motif, x, spacing, out, `motifs.${idx}`);
    out.push(piece);
  });
  return out;
}
