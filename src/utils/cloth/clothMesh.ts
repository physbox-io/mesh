/**
 * Turns a ClothSpec into triangles and stitches: each piece's outline is
 * resampled at the mesh spacing, filled with a triangular lattice,
 * Delaunay-triangulated and clipped to the outline, then placed in 3D. Seams
 * become vertex pairs; ties become vertex lists. Pure, and cached by spec, so
 * the MJCF compiler can call it on every rebuild.
 */

import { delaunay } from './delaunay';
import { bodyFormProfile, clampBodyForm } from './bodyForm';
import type {
  AlongPlacement, ClothEdge, ClothMaterial, ClothMaterialName, ClothPiece, ClothPlacement, ClothSpec, GirthPlacement, PathPlacement, SeamSide, UV, WrapPlacement,
} from '../../types/cloth';

export { CLOTH_MATERIALS } from './clothFabricData';
import { CLOTH_MATERIALS } from './clothFabricData';

/**
 * The stiffest a sheet may be on a mesh this fine, as the square of its wave
 * speed (E*t / areal density, m^2/s^2) per metre of spacing. Stiffer than this
 * and the 4 ms step cannot keep up: measured on a tied sail, shade cloth at
 * 3e7 Pa held at 15 cm spacing and rang loose at 5 cm, and 1e7 held at 3 cm.
 * So cloth on a fine mesh is a little stretchier than the fabric it names.
 */
export const CLOTH_STIFFNESS_PER_SPACING = 1e6;

/** Young's modulus to emit for this material on a mesh of this spacing. */
export function stableYoung(mat: ClothMaterial, spacing: number, scale = 1): number {
  const wanted = mat.young * scale;
  const ceiling = (CLOTH_STIFFNESS_PER_SPACING * spacing * mat.arealDensity) / mat.thickness;
  return Math.min(wanted, ceiling);
}

export const DEFAULT_CLOTH_SPACING = 0.04;
export const DEFAULT_SEW_TIME = 1.5;

/**
 * Merge a base cloth material with optional overrides. When overrides replace
 * `young` or `thickness` (e.g. a stiffened collar or board peak) without an
 * explicit `bendFactor`, reset `bendFactor` to 1 so the solid-plate formula
 * applies directly to the overridden modulus and thickness.
 */
export function resolveClothMaterial(base: ClothMaterial, overrides?: Partial<ClothMaterial>): ClothMaterial {
  if (!overrides) return { ...base };
  const merged: ClothMaterial = { ...base, ...overrides };
  if (overrides.bendFactor === undefined && (overrides.young !== undefined || overrides.thickness !== undefined)) {
    merged.bendFactor = 1;
  }
  return merged;
}

/** Flexural rigidity D (N·m): `bendFactor * E t^3 / 12`. */
export function clothBendRigidity(mat: Pick<ClothMaterial, 'young' | 'thickness' | 'bendFactor'>): number {
  return ((mat.bendFactor ?? 1) * mat.young * mat.thickness ** 3) / 12;
}

/**
 * A fabric's numbers by name: one of the scene's own (`table`, a spec's
 * resolved sceneFabrics) or a built-in one; `fallback`'s for no name. A name
 * that is neither is refused where it comes in (clothValidate) and read as
 * `fallback` here, never off undefined.
 */
export function fabricMaterial(name: string | undefined, table?: Record<string, ClothMaterial>, fallback: ClothMaterialName = 'jersey'): ClothMaterial {
  const own = name != null && table && Object.hasOwn(table, name) ? table[name] : undefined;
  const built = name != null && Object.hasOwn(CLOTH_MATERIALS, name) ? CLOTH_MATERIALS[name as ClothMaterialName] : undefined;
  const { base: _base, ...m } = (own ?? built ?? CLOTH_MATERIALS[fallback]) as ClothMaterial & { base?: string };
  return m;
}

export function clothMaterial(spec: ClothSpec): ClothMaterial {
  return resolveClothMaterial(fabricMaterial(spec.material, spec.sceneFabrics), spec.materialOverrides);
}

// ---------- 2D ----------

export const polyLen = (pts: UV[]) =>
  pts.reduce((s, p, i) => (i ? s + Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) : 0), 0);

/** `n` equal steps along a polyline, both ends included. */
function resample(pts: UV[], step: number, count?: number): UV[] {
  const L = polyLen(pts);
  const n = count ?? Math.max(1, Math.round(L / step));
  const out: UV[] = [];
  let seg = 0, acc = 0;
  for (let i = 0; i <= n; i++) {
    const target = (L * i) / n;
    while (seg < pts.length - 2) {
      const l = Math.hypot(pts[seg + 1][0] - pts[seg][0], pts[seg + 1][1] - pts[seg][1]);
      if (acc + l >= target) break;
      acc += l;
      seg++;
    }
    const a = pts[seg], b = pts[seg + 1] ?? a;
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const t = Math.min(1, Math.max(0, (target - acc) / l));
    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  }
  return out;
}

/**
 * Point-in-outline and clearance tests for many points against one outline, each edge
 * binned once (by row for the crossing count, by cell for the distance): the
 * same tests on the same edges, only those that can matter, where every
 * point tested every edge (a fine sheet's lattice, 25 s of it).
 */
function outlineIndex(poly: UV[], cell: number) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of poly) { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); }
  const nx = Math.max(1, Math.ceil((maxX - minX) / cell) + 1), ny = Math.max(1, Math.ceil((maxY - minY) / cell) + 1);
  const rows: number[][] = Array.from({ length: ny }, () => []), cells = new Map<number, number[]>();
  const cx = (x: number) => Math.min(nx - 1, Math.max(0, Math.floor((x - minX) / cell)));
  const cy = (y: number) => Math.min(ny - 1, Math.max(0, Math.floor((y - minY) / cell)));
  for (let i = 0; i < poly.length; i++) {
    const [ax, ay] = poly[i], [bx, by] = poly[(i + 1) % poly.length];
    for (let r = cy(Math.min(ay, by)); r <= cy(Math.max(ay, by)); r++) rows[r].push(i);
    for (let r = cy(Math.min(ay, by)); r <= cy(Math.max(ay, by)); r++) for (let c = cx(Math.min(ax, bx)); c <= cx(Math.max(ax, bx)); c++) {
      const k = r * nx + c;
      let list = cells.get(k);
      if (!list) cells.set(k, (list = []));
      list.push(i);
    }
  }
  return {
    inside([x, y]: UV): boolean {
      if (y < minY || y > maxY) return false;
      // Even-odd, along +u: each edge the same test as over the whole outline.
      let c = false;
      for (const i of rows[cy(y)]) {
        const j = (i + 1) % poly.length;
        const [xi, yi] = poly[j], [xj, yj] = poly[i];
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
      }
      return c;
    },
    /** Whether it is farther than `r` from every edge. */
    clearOf([x, y]: UV, r: number): boolean {
      for (let row = cy(y - r); row <= cy(y + r); row++) for (let col = cx(x - r); col <= cx(x + r); col++) {
        for (const i of cells.get(row * nx + col) ?? []) {
          const [ax, ay] = poly[i], [bx, by] = poly[(i + 1) % poly.length];
          const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1;
          const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2));
          if (!(Math.hypot(x - ax - t * dx, y - ay - t * dy) > r)) return false;
        }
      }
      return true;
    },
  };
}

/** Resample a closed interior hole loop: preserve corners when `count` is unset, or resample uniformly around the loop when `count` is matched to a seam. */
export function resampleHole(pts: UV[], step: number, count?: number): UV[] {
  if (pts.length < 3) throw new Error('cloth hole needs at least three points');
  if (count !== undefined) {
    return resample([...pts, pts[0]], step, Math.max(3, count)).slice(0, -1);
  }
  const out: UV[] = [];
  for (let i = 0; i < pts.length; i++) {
    const seg = resample([pts[i], pts[(i + 1) % pts.length]], step);
    for (let k = 0; k < seg.length - 1; k++) out.push(seg[k]);
  }
  return out;
}

export interface PieceMesh {
  /** Pattern-space points; the outline's come first, in order. */
  uv: UV[];
  /** Placed points, body frame: the rest shape. */
  pts: number[][];
  /** Where each point starts, body frame (the piece's `start`, else `pts`). */
  start: number[][];
  /** Triangles, wound counter-clockwise in pattern space. */
  tris: number[];
  /** Point indices along each edge (and named hole loops), first to last; the last is the next edge's first (or the hole's first). */
  edgeVerts: Record<string, number[]>;
  /** Interior cutout hole vertex loops (indices into `uv`, in order round each hole). */
  holeVerts?: number[][];
}

/**
 * Boundary sampled at `step`, interior a triangular lattice, Delaunay, clipped
 * to the outline. `holes`: loops left open inside it (a double-ended dart),
 * their points used as given, after the outline's; `holeVerts` are their
 * points' indices, in the loops' order.
 */
export function meshOutline(edges: ClothEdge[], step: number, counts: Record<string, number> = {}, holes: UV[][] = []): Omit<PieceMesh, 'pts' | 'start'> & { holeVerts: number[][] } {
  if (edges.length === 0) throw new Error('a cloth piece needs at least one edge');
  const uv: UV[] = [];
  const ids: number[][] = [];
  for (const e of edges) {
    if (e.pts.length < 2) throw new Error(`cloth edge "${e.id}" needs at least two points`);
    const r = resample(e.pts, step, counts[e.id]);
    const list: number[] = [];
    for (let i = 0; i < r.length - 1; i++) { list.push(uv.length); uv.push(r[i]); }
    list.push(-1); // the next edge's first point
    ids.push(list);
  }
  for (let k = 0; k < ids.length; k++) ids[k][ids[k].length - 1] = ids[(k + 1) % ids.length][0];
  const outline = uv.slice();
  const holeVerts = holes.map((h) => h.map((q) => { uv.push([q[0], q[1]]); return uv.length - 1; }));
  const holeIndex = holes.map((h) => outlineIndex(h, 2 * step));
  const inHole = (p: UV) => holeIndex.some((h) => h.inside(p));
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const [u, v] of outline) { minU = Math.min(minU, u); maxU = Math.max(maxU, u); minV = Math.min(minV, v); maxV = Math.max(maxV, v); }
  const dv = (step * Math.sqrt(3)) / 2;
  const index = outlineIndex(outline, 2 * step);
  for (let row = 0, v = minV + dv / 2; v < maxV; v += dv, row++) {
    for (let u = minU + (row % 2 ? step / 2 : 0); u < maxU; u += step) {
      const p: UV = [u, v];
      if (index.inside(p) && index.clearOf(p, step * 0.55) && !inHole(p) && holeIndex.every((h) => h.clearOf(p, step * 0.55))) uv.push(p);
    }
  }
  const constraints: [number, number][] | undefined = holes.length > 0 ? (() => {
    const cs: [number, number][] = [];
    for (let i = 0; i < outline.length; i++) cs.push([i, (i + 1) % outline.length]);
    for (const hv of holeVerts) for (let i = 0; i < hv.length; i++) cs.push([hv[i], hv[(i + 1) % hv.length]]);
    return cs;
  })() : undefined;
  const all = delaunay(uv, constraints);
  const tris: number[] = [];
  const minArea = holes.length > 0 ? 1e-10 : 0.05 * step * step;
  for (let t = 0; t < all.length; t += 3) {
    const a = all[t], b = all[t + 1], c = all[t + 2];
    const cx = (uv[a][0] + uv[b][0] + uv[c][0]) / 3, cy = (uv[a][1] + uv[b][1] + uv[c][1]) / 3;
    if (!index.inside([cx, cy]) || inHole([cx, cy])) continue;
    // Three collinear points along a straight edge make a zero-area sliver,
    // and a flex element with no area has no defined stiffness.
    const cross = (uv[b][0] - uv[a][0]) * (uv[c][1] - uv[a][1]) - (uv[c][0] - uv[a][0]) * (uv[b][1] - uv[a][1]);
    if (Math.abs(cross) / 2 < minArea) continue;
    // Counter-clockwise in (u, v), so every piece faces the same way out of its pattern.
    if (cross > 0) tris.push(a, b, c); else tris.push(a, c, b);
  }
  const edgeVerts: Record<string, number[]> = {};
  edges.forEach((e, k) => { edgeVerts[e.id] = ids[k]; });
  return { uv, tris, edgeVerts, holeVerts };
}

// ---------- 3D ----------

const norm = (v: number[]) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
const cross3 = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** Half the u-extent of an outline's row at height v (its widest point either side of u = 0). */
function rowHalfWidth(outline: UV[], v: number): number {
  let h = 0;
  for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
    const [ui, vi] = outline[i], [uj, vj] = outline[j];
    if ((vi > v) !== (vj > v)) h = Math.max(h, Math.abs(ui + ((v - vi) * (uj - ui)) / (vj - vi)));
  }
  return h;
}

export interface PlacerOpts {
  /** Cloth thickness in metres, used for default spiral layer separation when wrapping > 1 turn. */
  thickness?: number;
  /** Mesh spacing in metres, used for mesh sagitta allowance in spiral layer separation. */
  spacing?: number;
}

/** Thickness- and curvature-derived radial clearance per full 2π wrap turn (metres). */
export function wrapSpiralStep(thickness = 0.0007, spacing = DEFAULT_CLOTH_SPACING, minRadius = 0.06): number {
  // Diagonal mesh edges have length sqrt(2)*spacing; two opposing curved sheets need 2 * (2*L^2)/(8*R) = 0.5*L^2/R.
  const sagitta = minRadius > 1e-3 ? (0.5 * spacing * spacing) / minRadius : 0;
  return Math.max(0.006, 2 * thickness + 0.004 + sagitta);
}

/** Linearly interpolate section radius at arbitrary angle `th` (radians, 0 at +x, pi/2 at +y). */
function sectionRadiusAt(radii: number[], th: number): number {
  const n = radii.length;
  const tau = 2 * Math.PI;
  const u = ((((th % tau) + tau) % tau) / tau) * n;
  const i0 = Math.floor(u) % n, i1 = (i0 + 1) % n, f = u - Math.floor(u);
  return radii[i0] + (radii[i1] - radii[i0]) * f;
}

/** Resolve a girth placement's profile from explicit `profile` or `form` measurements. */
function resolveGirthProfile(p: GirthPlacement, outline: UV[]): { v: number; centreY: number; radii: number[] }[] {
  if (p.profile?.length) return p.profile.slice().sort((x, y) => x.v - y.v);
  if (!p.form) throw new Error('a girth placement needs a profile, fitTo, or form');
  const m = clampBodyForm(p.form);
  const zRef = p.origin?.[2] ?? 0;
  let vMin = 0, vMax = 0;
  if (outline.length) {
    vMin = Infinity; vMax = -Infinity;
    for (const [, v] of outline) { vMin = Math.min(vMin, v); vMax = Math.max(vMax, v); }
  }
  const pitchPad = Math.abs(p.pitch ?? 0) * 4;
  const z0 = Math.max(0.4, zRef + vMin - pitchPad - 0.04);
  const z1 = Math.min(m.height, zRef + vMax + pitchPad + 0.04);
  return bodyFormProfile(m, Math.min(z0, z1), Math.max(z0, z1), zRef, 0.015);
}

function girthPlacer(p: GirthPlacement, outline: UV[], opts: PlacerOpts = {}): (q: UV) => number[] {
  const prof = resolveGirthProfile(p, outline);
  const n = prof[0].radii.length;
  if (n < 8 || n % 4) throw new Error('a girth profile needs radii at a multiple of four even angles');
  const origin = p.origin ?? [0, 0, 0];
  const gap = p.gap ?? 0.008;
  const facing = p.facing ?? 'front';
  const at = (v: number) => {
    if (v <= prof[0].v) return prof[0];
    for (let i = 1; i < prof.length; i++) {
      if (v <= prof[i].v) {
        const a = prof[i - 1], b = prof[i], t = (v - a.v) / (b.v - a.v || 1);
        return { v, centreY: a.centreY + (b.centreY - a.centreY) * t, radii: a.radii.map((r, k) => r + (b.radii[k] - r) * t) };
      }
    }
    return prof[prof.length - 1];
  };
  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
  for (const [u, v] of outline) { uMin = Math.min(uMin, u); uMax = Math.max(uMax, u); vMin = Math.min(vMin, v); vMax = Math.max(vMax, v); }
  const hasOutline = Number.isFinite(uMin);
  const uSpan = hasOutline ? uMax - uMin : 0;
  const vMid = hasOutline ? 0.5 * (vMin + vMax) : 0;
  const midSec = at(vMid);
  let midCircum = 0;
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n, b = (2 * Math.PI * ((i + 1) % n)) / n;
    const ra = midSec.radii[i] + gap, rb = midSec.radii[(i + 1) % n] + gap;
    midCircum += Math.hypot(rb * Math.cos(b) - ra * Math.cos(a), rb * Math.sin(b) - ra * Math.sin(a));
  }
  const useFullWrap =
    (hasOutline && uSpan > 0.65 * midCircum) ||
    p.layerOffset !== undefined ||
    p.pitch !== undefined ||
    p.startU !== undefined ||
    p.clockwise !== undefined ||
    facing === 'left' ||
    facing === 'right';

  if (useFullWrap) {
    const thStart = facing === 'front' ? -Math.PI / 2 : facing === 'back' ? Math.PI / 2 : facing === 'left' ? 0 : Math.PI;
    const dir = p.clockwise ? -1 : 1;
    const pitch = p.pitch ?? 0;
    const minSecR = Math.max(0.02, Math.min(...midSec.radii) + gap);
    const maxSecR = Math.max(minSecR, Math.max(...midSec.radii) + gap);
    // Minimum radius of curvature of an elliptical section (b^2 / a) sets the true mesh sagitta at the sides.
    const curvR = Math.max(0.035, (minSecR * minSecR) / maxSecR);
    const wrapsOver = hasOutline && uSpan > midCircum * 0.99;
    const spiralStep = p.layerOffset !== undefined ? Math.max(0, p.layerOffset) : (wrapsOver ? wrapSpiralStep(opts.thickness, opts.spacing, curvR) : 0);
    const u0 = hasOutline ? uMin : (p.startU ?? 0);
    // If startU is provided and differs from uMin, shift starting angle so u = startU lands at thStart.
    const thBase = p.startU !== undefined && hasOutline ? thStart + dir * ((uMin - p.startU) / Math.max(0.02, midCircum / (2 * Math.PI))) : thStart;
    const maxDu = Math.max(1e-4, uSpan);
    const dPhi = (2 * Math.PI) / Math.max(64, n * 2);
    // Build ONE unified angle schedule phi(u) at vMid so all rows v share the same angle th(u)
    // and never twist into a corkscrew when body radius varies with height (e.g. neck-to-shoulder).
    const phiSamples: number[] = [0];
    const cumArc: number[] = [0];
    let prevX = (sectionRadiusAt(midSec.radii, thBase) + gap) * Math.cos(thBase);
    let prevY = midSec.centreY + (sectionRadiusAt(midSec.radii, thBase) + gap) * Math.sin(thBase);
    let prevZ = vMid;
    const maxSteps = Math.max(128, Math.ceil(((maxDu / Math.max(0.02, minSecR)) + 2 * Math.PI) / dPhi));
    for (let k = 1; k <= maxSteps; k++) {
      const phi = k * dPhi;
      const th = thBase + dir * phi;
      const zCur = vMid + (pitch / (2 * Math.PI)) * phi;
      const sec = at(zCur);
      const r = sectionRadiusAt(sec.radii, th) + gap + (spiralStep / (2 * Math.PI)) * phi;
      const x = r * Math.cos(th), y = sec.centreY + r * Math.sin(th);
      cumArc.push(cumArc[k - 1] + Math.hypot(x - prevX, y - prevY, zCur - prevZ));
      phiSamples.push(phi);
      prevX = x; prevY = y; prevZ = zCur;
      if (cumArc[k] >= maxDu + 0.05) break;
    }
    const phiOfU = (u: number) => {
      const sArc = Math.max(0, u - u0);
      let lo = 0, hi = cumArc.length - 1;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (cumArc[mid] < sArc) lo = mid; else hi = mid;
      }
      const t = Math.max(0, Math.min(1, (sArc - cumArc[lo]) / (cumArc[hi] - cumArc[lo] || 1)));
      return phiSamples[lo] + (phiSamples[hi] - phiSamples[lo]) * t;
    };
    return ([u, v]) => {
      const phi = phiOfU(u);
      const th = thBase + dir * phi;
      const zCur = v + (pitch / (2 * Math.PI)) * phi;
      const sec = at(zCur);
      const rBase = sectionRadiusAt(sec.radii, th) + gap;
      let slope = 1;
      if (spiralStep > 0 && phi > 1e-6) {
        const dz = 0.015, dth = (2 * Math.PI) / n;
        const dRdz = (sectionRadiusAt(at(zCur + dz).radii, th) - sectionRadiusAt(at(zCur - dz).radii, th)) / (2 * dz);
        const dRdth = (sectionRadiusAt(sec.radii, th + dth) - sectionRadiusAt(sec.radii, th - dth)) / (2 * dth);
        slope = Math.min(4, Math.hypot(1, dRdz, dRdth / Math.max(0.03, rBase)));
      }
      const r = rBase + (spiralStep / (2 * Math.PI)) * phi * slope;
      return [origin[0] + r * Math.cos(th), origin[1] + sec.centreY + r * Math.sin(th), origin[2] + zCur];
    };
  }

  // Legacy symmetric half-panel placement (centre front or back out to ±x side seams).
  // Indices round the section: the side at 0 (+x), the back at n/4, the
  // other side at n/2, the front at 3n/4. Each half of a piece runs from its
  // centre to one side.
  const centre = facing === 'front' ? (3 * n) / 4 : n / 4;
  const pathTo = (sideIdx: number) => {
    const out: number[] = [];
    const step = ((sideIdx - centre + n) % n) <= n / 2 ? 1 : -1;
    for (let i = centre; ; i = (i + step + n) % n) { out.push(i); if (i === sideIdx % n) break; }
    return out;
  };
  const toPlus = pathTo(0), toMinus = pathTo(n / 2);
  const rows = new Map<number, (u: number) => [number, number]>();
  const row = (v: number) => {
    const key = Math.round(v * 1e4);
    let f = rows.get(key);
    if (f) return f;
    const sec = at(v), h = Math.max(1e-4, rowHalfWidth(outline, v));
    const pt = (i: number, off: number): [number, number] => {
      const th = (2 * Math.PI * i) / n, r = sec.radii[i] + off;
      return [r * Math.cos(th), sec.centreY + r * Math.sin(th)];
    };
    const arc = (path: number[], off: number) => {
      const pts = path.map((i) => pt(i, off)), cum = [0];
      for (let k = 1; k < pts.length; k++) cum.push(cum[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
      return { pts, cum, len: cum[cum.length - 1] };
    };
    // Stood off by the gap, and further where the row is longer than the body
    // is round to the side: a quarter turn adds about pi/2 per metre off.
    const side = (path: number[]) => {
      let off = gap, a = arc(path, off);
      for (let it = 0; it < 4 && a.len < h; it++) { off += (h - a.len) / (Math.PI / 2); a = arc(path, off); }
      return a;
    };
    const plus = side(toPlus), minus = side(toMinus);
    f = (u: number) => {
      const a = u >= 0 ? plus : minus;
      // At its true length round the body; a row as long as the body is round
      // ends exactly at the side seam. One shorter (above the underarm, where
      // the armhole is cut away) stops short, leaving the armhole open where
      // the arm comes through: stretched round to the side it lay inside the arm.
      const sArc = h >= a.len - 1e-9 ? (Math.abs(u) / h) * a.len : Math.abs(u);
      let k = 1;
      while (k < a.cum.length - 1 && a.cum[k] < sArc) k++;
      const t = Math.min(1, (sArc - a.cum[k - 1]) / (a.cum[k] - a.cum[k - 1] || 1));
      return [a.pts[k - 1][0] + (a.pts[k][0] - a.pts[k - 1][0]) * t, a.pts[k - 1][1] + (a.pts[k][1] - a.pts[k - 1][1]) * t];
    };
    rows.set(key, f);
    return f;
  };
  return ([u, v]) => {
    const [x, y] = row(v)(u);
    return [origin[0] + x, origin[1] + y, origin[2] + v];
  };
}

export function samplePathStations(stations: PathPlacement['stations'], stepsPerSeg = 16) {
  const m = stations.length;
  if (m < 2) throw new Error('a path placement needs at least two stations');
  const get = (i: number) => stations[Math.max(0, Math.min(m - 1, i))];
  const catmull = (a: number, b: number, c: number, d: number, t: number) => {
    const t2 = t * t, t3 = t2 * t;
    return 0.5 * ((2 * b) + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
  };
  const pos: number[][] = [], rawAcross: number[][] = [], cum: number[] = [0], stationS: number[] = [0];
  for (let seg = 0; seg < m - 1; seg++) {
    const s0 = get(seg - 1), s1 = get(seg), s2 = get(seg + 1), s3 = get(seg + 2);
    const nSteps = stepsPerSeg;
    for (let j = seg === 0 ? 0 : 1; j <= nSteps; j++) {
      const t = j / nSteps;
      const p = [0, 1, 2].map((k) => catmull(s0.p[k], s1.p[k], s2.p[k], s3.p[k], t));
      const ac = norm([0, 1, 2].map((k) => s1.across[k] * (1 - t) + s2.across[k] * t));
      if (pos.length > 0) {
        const prev = pos[pos.length - 1];
        cum.push(cum[cum.length - 1] + Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]));
      }
      pos.push(p); rawAcross.push(ac);
    }
    stationS.push(cum[cum.length - 1]);
  }
  const across: number[][] = [], nrm: number[][] = [];
  for (let i = 0; i < pos.length; i++) {
    const prev = pos[Math.max(0, i - 1)], next = pos[Math.min(pos.length - 1, i + 1)];
    const t = norm([next[0] - prev[0], next[1] - prev[1], next[2] - prev[2]]);
    const a = rawAcross[i], d = a[0] * t[0] + a[1] * t[1] + a[2] * t[2];
    const b = norm([a[0] - d * t[0], a[1] - d * t[1], a[2] - d * t[2]]);
    across.push(b);
    nrm.push(cross3(t, b));
  }
  return { pos, across, nrm, cum, stationS, totalLen: cum[cum.length - 1] || 1 };
}

function pathPlacer(p: PathPlacement, outline: UV[]): (q: UV) => number[] {
  const { pos, across, cum, totalLen } = samplePathStations(p.stations);
  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
  for (const [u, v] of outline) { uMin = Math.min(uMin, u); uMax = Math.max(uMax, u); vMin = Math.min(vMin, v); vMax = Math.max(vMax, v); }
  if (!Number.isFinite(uMin)) { uMin = 0; uMax = totalLen; vMin = -0.05; vMax = 0.05; }
  const alongV = p.along === 'v';
  const aMin = alongV ? vMin : uMin, aMax = alongV ? vMax : uMax;
  const xMid = alongV ? (uMin + uMax) / 2 : (vMin + vMax) / 2;
  return ([u, v]) => {
    const a = alongV ? v : u, x = alongV ? u : v;
    const s = Math.max(0, Math.min(totalLen, ((a - aMin) / (aMax - aMin || 1)) * totalLen));
    let i = 1;
    while (i < cum.length - 1 && cum[i] < s) i++;
    const f = (s - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
    const P = [0, 1, 2].map((k) => pos[i - 1][k] + (pos[i][k] - pos[i - 1][k]) * f);
    const B = norm([0, 1, 2].map((k) => across[i - 1][k] + (across[i][k] - across[i - 1][k]) * f));
    const dx = x - xMid;
    return [0, 1, 2].map((k) => P[k] + dx * B[k]);
  };
}

function wrapPlacer(p: WrapPlacement, outline: UV[], opts: PlacerOpts = {}): (q: UV) => number[] {
  const axis = norm(p.axis);
  // Make `ref` square to the axis, so a careless one still rolls a true tube.
  const d = p.ref[0] * axis[0] + p.ref[1] * axis[1] + p.ref[2] * axis[2];
  const ref = norm([p.ref[0] - d * axis[0], p.ref[1] - d * axis[1], p.ref[2] - d * axis[2]]);
  const turn = cross3(axis, ref);
  const side = p.clockwise ? turn.map((x) => -x) : turn;
  const r0 = Math.max(1e-3, p.radius), taper = p.taper ?? 0, u0 = p.startU ?? 0, pitch = p.pitch ?? 0;

  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
  for (const [u, v] of outline) { uMin = Math.min(uMin, u); uMax = Math.max(uMax, u); vMin = Math.min(vMin, v); vMax = Math.max(vMax, v); }
  const hasOutline = Number.isFinite(uMin);
  const uSpan = hasOutline ? uMax - uMin : 0;
  const minR = hasOutline ? Math.max(1e-3, r0 + Math.min(taper * vMin, taper * vMax)) : r0;

  // When wrapping around a body form along a vertical axis, conform to actual body section radii (at least `gap` clear, or `r0 + taper * v` if larger).
  if (p.form && Math.abs(axis[2]) > 0.95) {
    const m = clampBodyForm(p.form);
    const gap = p.gap ?? 0.008;
    const axisSign = axis[2] >= 0 ? 1 : -1;
    const zRef = p.origin[2];
    const pitchPad = Math.abs(pitch) * 4;
    const vLo = hasOutline ? Math.min(vMin * axisSign, vMax * axisSign) : -0.1;
    const vHi = hasOutline ? Math.max(vMin * axisSign, vMax * axisSign) : 0.1;
    const z0 = Math.max(0.4, zRef + vLo - pitchPad - 0.04);
    const z1 = Math.min(m.height, zRef + vHi + pitchPad + 0.04);
    const prof = bodyFormProfile(m, Math.min(z0, z1), Math.max(z0, z1), zRef, 0.015);
    const n = prof[0].radii.length;
    const atZ = (dz: number) => {
      if (dz <= prof[0].v) return prof[0];
      for (let i = 1; i < prof.length; i++) {
        if (dz <= prof[i].v) {
          const a = prof[i - 1], b = prof[i], t = (dz - a.v) / (b.v - a.v || 1);
          return { v: dz, centreY: a.centreY + (b.centreY - a.centreY) * t, radii: a.radii.map((r, k) => r + (b.radii[k] - r) * t) };
        }
      }
      return prof[prof.length - 1];
    };
    const vMid = hasOutline ? 0.5 * (vMin + vMax) : 0;
    const midSec = atZ(vMid * axisSign);
    let midCircum = 0;
    for (let i = 0; i < n; i++) {
      const a = (2 * Math.PI * i) / n, b = (2 * Math.PI * ((i + 1) % n)) / n;
      const ra = Math.max(r0 + taper * vMid, midSec.radii[i] + gap);
      const rb = Math.max(r0 + taper * vMid, midSec.radii[(i + 1) % n] + gap);
      midCircum += Math.hypot(rb * Math.cos(b) - ra * Math.cos(a), rb * Math.sin(b) - ra * Math.sin(a));
    }
    const minSecR = Math.max(0.02, Math.min(...midSec.radii) + gap);
    const maxSecR = Math.max(minSecR, Math.max(...midSec.radii) + gap);
    const curvR = Math.max(0.035, (minSecR * minSecR) / maxSecR);
    const wrapsOver = hasOutline && uSpan > midCircum * 1.01;
    const spiralStep = p.layerOffset !== undefined ? Math.max(0, p.layerOffset) : (wrapsOver ? wrapSpiralStep(opts.thickness, opts.spacing, curvR) : 0);
    const thRef = Math.atan2(ref[1], ref[0]);
    const dir = (p.clockwise ? -1 : 1) * axisSign;
    const uStart = hasOutline ? uMin : u0;
    const thBase = thRef + dir * ((uStart - u0) / Math.max(0.02, midCircum / (2 * Math.PI)));
    const maxDu = Math.max(1e-4, uSpan);
    const dPhi = (2 * Math.PI) / Math.max(64, n * 2);
    // Unified angle schedule phi(u) at vMid so all rows v stay aligned in angle (no corkscrew twist).
    const phiSamples: number[] = [0];
    const cumArc: number[] = [0];
    const rStart0 = Math.max(r0 + taper * vMid, sectionRadiusAt(midSec.radii, thBase) + gap);
    let prevX = rStart0 * Math.cos(thBase), prevY = midSec.centreY + rStart0 * Math.sin(thBase), prevZ = vMid * axisSign;
    const maxSteps = Math.max(128, Math.ceil(((maxDu / Math.max(0.02, minSecR)) + 2 * Math.PI) / dPhi));
    for (let k = 1; k <= maxSteps; k++) {
      const phi = k * dPhi;
      const th = thBase + dir * phi;
      const dz = (vMid + (pitch / (2 * Math.PI)) * phi) * axisSign;
      const sec = atZ(dz);
      const r = Math.max(r0 + taper * vMid, sectionRadiusAt(sec.radii, th) + gap) + (spiralStep / (2 * Math.PI)) * phi;
      const x = r * Math.cos(th), y = sec.centreY + r * Math.sin(th);
      cumArc.push(cumArc[k - 1] + Math.hypot(x - prevX, y - prevY, dz - prevZ));
      phiSamples.push(phi);
      prevX = x; prevY = y; prevZ = dz;
      if (cumArc[k] >= maxDu + 0.05) break;
    }
    const phiOfU = (u: number) => {
      const sArc = Math.max(0, u - uStart);
      let lo = 0, hi = cumArc.length - 1;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (cumArc[mid] < sArc) lo = mid; else hi = mid;
      }
      const t = Math.max(0, Math.min(1, (sArc - cumArc[lo]) / (cumArc[hi] - cumArc[lo] || 1)));
      return phiSamples[lo] + (phiSamples[hi] - phiSamples[lo]) * t;
    };
    return ([u, v]) => {
      const phi = phiOfU(u);
      const th = thBase + dir * phi;
      const dz = (v + (pitch / (2 * Math.PI)) * phi) * axisSign;
      const sec = atZ(dz);
      const rBase = Math.max(r0 + taper * v, sectionRadiusAt(sec.radii, th) + gap);
      let slope = 1;
      if (spiralStep > 0 && phi > 1e-6) {
        const stepZ = 0.015, dth = (2 * Math.PI) / n;
        const dRdz = (sectionRadiusAt(atZ(dz + stepZ).radii, th) - sectionRadiusAt(atZ(dz - stepZ).radii, th)) / (2 * stepZ);
        const dRdth = (sectionRadiusAt(sec.radii, th + dth) - sectionRadiusAt(sec.radii, th - dth)) / (2 * dth);
        slope = Math.min(4, Math.hypot(1, dRdz, dRdth / Math.max(0.03, rBase)));
      }
      const r = rBase + (spiralStep / (2 * Math.PI)) * phi * slope;
      return [p.origin[0] + r * Math.cos(th), p.origin[1] + sec.centreY + r * Math.sin(th), zRef + dz];
    };
  }

  const wrapsOver = hasOutline && uSpan > 2 * Math.PI * minR * 1.01;
  const spiralStep = p.layerOffset !== undefined ? Math.max(0, p.layerOffset) : (wrapsOver ? wrapSpiralStep(opts.thickness, opts.spacing, minR) : 0);
  if (spiralStep <= 1e-9 && Math.abs(pitch) <= 1e-9) {
    return ([u, v]) => {
      const th = (u - u0) / r0, r = Math.max(1e-3, r0 + taper * v), c = Math.cos(th), s = Math.sin(th);
      return [0, 1, 2].map((k) => p.origin[k] + v * axis[k] + r * (c * ref[k] + s * side[k]));
    };
  }
  const uStart = hasOutline ? uMin : u0;
  const th0 = (uStart - u0) / r0;
  const a = spiralStep / (2 * Math.PI);
  return ([u, v]) => {
    const rBase = Math.max(1e-3, r0 + taper * v);
    const du = u - uStart;
    let r: number, dTh: number;
    if (a > 1e-9 && du > 0) {
      // Exact isometric Archimedean spiral: ds = r(theta) dtheta => du = rBase*dTh + 0.5*a*dTh^2.
      r = Math.sqrt(rBase * rBase + 2 * a * du);
      dTh = (r - rBase) / a;
    } else {
      r = rBase;
      dTh = du / rBase;
    }
    const th = th0 + dTh;
    const zAlong = v + (pitch / (2 * Math.PI)) * dTh;
    const c = Math.cos(th), s = Math.sin(th);
    return [0, 1, 2].map((k) => p.origin[k] + zAlong * axis[k] + r * (c * ref[k] + s * side[k]));
  };
}

export function placer(p: ClothPlacement | undefined, outline: UV[] = [], opts: PlacerOpts = {}): (q: UV) => number[] {
  if (p?.kind === 'girth') return girthPlacer(p, outline, opts);
  if (p?.kind === 'path') return pathPlacer(p, outline);
  if (p?.kind === 'along') throw new Error('an along placement is placed after the pieces it follows');
  if (!p || p.kind === 'plane') {
    const o = p?.origin ?? [0, 0, 0], V = norm(p?.vAxis ?? [0, 1, 0]), u0 = p?.uAxis ?? [1, 0, 0];
    // Make `uAxis` square to `vAxis`, so a tilted plane placement starts free of shear.
    const d = u0[0] * V[0] + u0[1] * V[1] + u0[2] * V[2];
    const U = norm([u0[0] - d * V[0], u0[1] - d * V[1], u0[2] - d * V[2]]);
    return ([u, v]) => [0, 1, 2].map((k) => o[k] + u * U[k] + v * V[k]);
  }
  return wrapPlacer(p, outline, opts);
}

export interface ClothMesh {
  spacing: number;
  pieces: Record<string, PieceMesh>;
  /** Stitches: [pieceA, vertA, pieceB, vertB, seam index]. */
  stitches: { a: [string, number]; b: [string, number]; seam: number }[];
  /** Per tie, the vertices it holds and, when anchored, where each should end. */
  ties: { tie: number; piece: string; verts: number[] }[];
}

/** Vertex chain along one seam side, with arc-length fractions measured flat. */
export function chain(side: SeamSide, pieces: Record<string, PieceMesh>) {
  const out: { piece: string; id: number; t: number }[] = [];
  for (const { piece, edge, reversed } of side) {
    const m = pieces[piece];
    if (!m) throw new Error(`seam names piece "${piece}", which this cloth does not have`);
    const ev = m.edgeVerts[edge];
    if (!ev) throw new Error(`seam names edge "${edge}" of "${piece}", which it does not have`);
    const ids = reversed ? ev.slice().reverse() : ev;
    for (const id of out.length ? ids.slice(1) : ids) out.push({ piece, id, t: 0 });
  }
  let f = 0;
  for (let i = 1; i < out.length; i++) {
    const p = pieces[out[i].piece].uv[out[i].id], q = pieces[out[i - 1].piece].uv[out[i - 1].id];
    // Successive edges of different pieces meet at a seam corner: no length between them.
    if (out[i].piece === out[i - 1].piece) f += Math.hypot(p[0] - q[0], p[1] - q[1]);
    out[i].t = f;
  }
  for (const q of out) q.t = f ? q.t / f : 0;
  return out;
}

type ChainPoint = { piece: string; id: number; t: number };

/**
 * One stitch per point of the shorter side, to the point at the nearest
 * fraction of the longer, each used once: the longer side's spare points
 * gather between stitches, which is what easing is. Stitching every point of
 * the longer side instead put two neighbours onto one point, asking the cloth
 * between them to shrink to nothing; it never could, and the seam fought it
 * forever, jittering and holding the seam open. Pairs come back as [a, b].
 */
function pairChains(a: ChainPoint[], b: ChainPoint[]): [ChainPoint, ChainPoint][] {
  const [long, short, swap] = a.length >= b.length ? [a, b, false] : [b, a, true];
  const out: [ChainPoint, ChainPoint][] = [];
  let from = 0;
  short.forEach((r, k) => {
    // Leave enough of the longer side for the points still to come.
    const last = long.length - (short.length - k);
    let best = from;
    for (let i = from; i <= last; i++) {
      if (Math.abs(long[i].t - r.t) < Math.abs(long[best].t - r.t)) best = i;
      else if (long[i].t > r.t) break;
    }
    from = best + 1;
    out.push(swap ? [r, long[best]] : [long[best], r]);
  });
  return out;
}

/**
 * Segment counts for edges sewn edge to edge at nearly the same length (within
 * 10%): both sides of such a pair get the same number, so every point has a
 * partner. Resampled independently, a dart's two legs came out at 5 and 4
 * points, and the one left over puckered open. Edges sewn at different
 * lengths on purpose (a sleeve cap eased into its armhole) keep theirs.
 */
function matchedCounts(spec: ClothSpec, spacing: number): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  const piece = (name: string) => (spec.pieces ?? []).find((p) => p.name === name);
  const len = (side: SeamSide[number]) => {
    const pc = piece(side.piece);
    const e = pc?.edges.find((x) => x.id === side.edge);
    if (e) return polyLen(e.pts);
    const h = pc?.holes?.find((x) => x.id === side.edge);
    return h && h.pts.length >= 3 ? polyLen([...h.pts, h.pts[0]]) : 0;
  };
  const step = (side: SeamSide[number]) => spacing * (piece(side.piece)?.spacingScale ?? 1);
  for (const s of spec.seams ?? []) {
    const parts: [SeamSide[number], SeamSide[number]][] = s.a.length === s.b.length ? s.a.map((e, k) => [e, s.b[k]]) : [];
    for (const [a, b] of parts) {
      const la = len(a), lb = len(b);
      if (!la || !lb || Math.abs(la - lb) > 0.1 * Math.max(la, lb)) continue;
      const n = Math.max(1, Math.round(la / step(a)), Math.round(lb / step(b)));
      for (const side of [a, b]) {
        const prev = out[side.piece]?.[side.edge];
        (out[side.piece] ??= {})[side.edge] = Math.max(prev ?? 0, n);
      }
    }
  }
  return out;
}

const cache = new Map<string, ClothMesh>();
const CACHE_MAX = 32;

export function meshCloth(spec: ClothSpec): ClothMesh {
  const spacing = spec.spacing ?? DEFAULT_CLOTH_SPACING;
  const baseMat = resolveClothMaterial(fabricMaterial(spec.material, spec.sceneFabrics), spec.materialOverrides);
  const key = JSON.stringify([spec.pieces, spec.seams, spec.ties, spacing, baseMat.thickness]);
  const hit = cache.get(key);
  if (hit) return hit;
  if (!(spacing > 0.002)) throw new Error('cloth spacing must be over 2 mm');
  const pieces: Record<string, PieceMesh> = {};
  const counts = matchedCounts(spec, spacing);
  for (const p of spec.pieces ?? []) {
    if (pieces[p.name]) throw new Error(`two cloth pieces are called "${p.name}"`);
    const pieceStep = spacing * (p.spacingScale ?? 1);
    const holeLoops = (p.holes ?? []).map((h) => resampleHole(h.pts, pieceStep, h.id ? counts[p.name]?.[h.id] : undefined));
    const m = meshOutline(p.edges, pieceStep, counts[p.name], holeLoops);
    (p.holes ?? []).forEach((h, hi) => {
      if (!h.id) return;
      if (m.edgeVerts[h.id]) throw new Error(`cloth piece "${p.name}" has duplicate edge/hole id "${h.id}"`);
      const hv = m.holeVerts[hi];
      if (hv.length >= 3) m.edgeVerts[h.id] = [...hv, hv[0]];
    });
    const outline = p.edges.flatMap((e) => e.pts.slice(0, -1));
    const pieceThickness = p.material ? fabricMaterial(p.material, spec.sceneFabrics).thickness : baseMat.thickness;
    const opts: PlacerOpts = { thickness: pieceThickness, spacing: pieceStep };
    const pts = m.uv.map(placer(p.placement, outline, opts));
    const start = p.start && p.start.kind !== 'along' ? m.uv.map(placer(p.start, outline, opts)) : pts;
    pieces[p.name] = { ...m, pts, start };
  }
  // Then whatever starts along the others, now they are placed.
  for (const p of spec.pieces ?? []) {
    if (p.start?.kind === 'along') pieces[p.name].start = placeAlong(p.start, pieces[p.name], pieces);
  }
  const stitches: ClothMesh['stitches'] = [];
  (spec.seams ?? []).forEach((s, seam) => {
    // Notches. When both sides are walked over the same number of edges, each
    // edge is sewn to its counterpart, so every place one edge gives way to
    // the next is a mark the two sides must meet at: a sleeve's crown at the
    // shoulder seam, say. Sewn by fraction of the whole length instead, the
    // shoulder point slid past the crown wherever the front and back armholes
    // differed, and left a hole at the top of the sleeve.
    const parts: [SeamSide, SeamSide][] = s.a.length === s.b.length && s.a.length > 1
      ? s.a.map((e, k) => [[e], [s.b[k]]])
      : [[s.a, s.b]];
    const seen = new Set<string>();
    for (const [sa, sb] of parts) {
      for (const [x, y] of pairChains(chain(sa, pieces), chain(sb, pieces))) {
        const key = `${x.piece}:${x.id}|${y.piece}:${y.id}`;
        if (seen.has(key) || (x.piece === y.piece && x.id === y.id)) continue;
        seen.add(key);
        stitches.push({ a: [x.piece, x.id], b: [y.piece, y.id], seam });
      }
    }
  });
  const ties: ClothMesh['ties'] = [];
  (spec.ties ?? []).forEach((t, tie) => {
    if (t.line !== undefined && (!t.piece || !t.edge)) return;
    if (!t.piece || !t.edge) throw new Error(`tie ${tie + 1} needs piece and edge (or line)`);
    const m = pieces[t.piece];
    if (!m) throw new Error(`tie names piece "${t.piece}", which this cloth does not have`);
    const ev = m.edgeVerts[t.edge];
    if (!ev) throw new Error(`tie names edge "${t.edge}" of "${t.piece}", which it does not have`);
    if (t.at === undefined) { ties.push({ tie, piece: t.piece, verts: ev.slice() }); return; }
    // The vertex nearest that fraction of the edge's length.
    const uv = ev.map((i) => m.uv[i]);
    const target = Math.min(1, Math.max(0, t.at)) * polyLen(uv);
    let acc = 0, best = 0, bestD = Infinity;
    for (let i = 0; i < uv.length; i++) {
      if (i) acc += Math.hypot(uv[i][0] - uv[i - 1][0], uv[i][1] - uv[i - 1][1]);
      if (Math.abs(acc - target) < bestD) { bestD = Math.abs(acc - target); best = i; }
    }
    ties.push({ tie, piece: t.piece, verts: [ev[best]] });
  });
  const out = { spacing, pieces, stitches, ties };
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(key, out);
  return out;
}

/** A piece's start along the 3D path of others' edges: u by fraction of its extent, v along `up`. */
function placeAlong(p: AlongPlacement, m: PieceMesh, pieces: Record<string, PieceMesh>): number[][] {
  const path: number[][] = [];
  for (const { piece, edge, reversed } of p.path) {
    const pm = pieces[piece];
    const ev = pm?.edgeVerts[edge];
    if (!ev) throw new Error(`along names edge "${edge}" of "${piece}", which is not there`);
    for (const i of reversed ? ev.slice().reverse() : ev) path.push(pm.start[i]);
  }
  const cum = [0];
  for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1], path[i][2] - path[i - 1][2]));
  const total = cum[cum.length - 1] || 1;
  let uMin = Infinity, uMax = -Infinity, vMin = Infinity;
  for (const [u, v] of m.uv) { uMin = Math.min(uMin, u); uMax = Math.max(uMax, u); vMin = Math.min(vMin, v); }
  const up = norm(p.up);
  return m.uv.map(([u, v]) => {
    const s = ((u - uMin) / (uMax - uMin || 1)) * total;
    let i = 1;
    while (i < cum.length - 1 && cum[i] < s) i++;
    const f = (s - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
    return [0, 1, 2].map((k) => path[i - 1][k] + (path[i][k] - path[i - 1][k]) * f + (v - vMin) * up[k]);
  });
}

/** Fabric area of one piece, m^2, measured flat. */
export function pieceArea(m: PieceMesh): number {
  let a = 0;
  for (let t = 0; t < m.tris.length; t += 3) {
    const [p, q, r] = [m.uv[m.tris[t]], m.uv[m.tris[t + 1]], m.uv[m.tris[t + 2]]];
    a += Math.abs((q[0] - p[0]) * (r[1] - p[1]) - (r[0] - p[0]) * (q[1] - p[1])) / 2;
  }
  return a;
}

export type { ClothPiece };
