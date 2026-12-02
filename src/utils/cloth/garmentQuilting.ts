/**
 * Physical quilting puff between an outer shell and inner backing/lining:
 * computes smooth chamber loft profiles in flat UV space (`diamond`, `channel`,
 * `box`, `grid`) so stitch lines stay tightly tacked at ~thickness while
 * chamber interiors puff outward by `puff` with lofted rest lengths and 0 crossings.
 */

import type { QuiltingPattern } from '../../types/cloth';
import { pieceNamePicks } from './clothNames';
import type { QuiltingSettings } from './garments';
import type { BaryTrim } from './garmentMotifs';

const posMod = (x: number, m: number) => ((x % m) + m) % m;

/** Whether `panelName` is included in `quilting` (all panels when `panels` is unset). */
export function panelQuilted(panelName: string, quilting: QuiltingSettings | null): boolean {
  if (!quilting) return false;
  if (!quilting.panels?.length) return true;
  return quilting.panels.some((want) => pieceNamePicks(panelName, want));
}

/**
 * Smooth cell puff profile in `[0, 1]` at flat pattern coordinates `(u, v)`:
 * - `0` along quilting stitch lines (outer & inner layers pinched tightly together),
 * - `1` at chamber centers (maximum outward loft `puff`).
 */
export function quiltProfile(u: number, v: number, pattern: QuiltingPattern, spacing: number): number {
  const s = Math.max(1e-4, spacing);
  switch (pattern) {
    case 'channel': {
      const fv = posMod(v / s, 1);
      return Math.sin(Math.PI * fv);
    }
    case 'box':
    case 'grid': {
      const fu = posMod(u / s, 1);
      const fv = posMod(v / s, 1);
      return Math.sin(Math.PI * fu) * Math.sin(Math.PI * fv);
    }
    case 'diamond':
    default: {
      const diag = s * Math.SQRT2;
      const f1 = posMod((u + v) / diag, 1);
      const f2 = posMod((u - v) / diag, 1);
      return Math.sin(Math.PI * f1) * Math.sin(Math.PI * f2);
    }
  }
}

/**
 * Per-vertex outward puff height (metres) for a quilted panel.
 * Outline/seam vertices are tapered to 0 so panel seams, openings, hems, and
 * collars stay crisp and flush while chamber interiors puff outward.
 */
export function quiltVertexHeights(
  uv: number[][],
  outline: number[],
  pattern: QuiltingPattern,
  spacing: number,
  puff: number,
): number[] {
  const onEdge = new Set(outline);
  return uv.map(([u, v], i) => (onEdge.has(i) ? 0 : puff * quiltProfile(u, v, pattern, spacing)));
}

/**
 * Emit decorative topstitching trims (`kind: 'stitch'`) along quilting stitch
 * lines crossing a panel's flat triangles, placed via exact barycentric coords.
 */
export function quiltStitchTrims(
  uv: number[][],
  tris: number[],
  pattern: QuiltingPattern,
  spacing: number,
  rgba: number[] = [0.22, 0.22, 0.24, 1],
): BaryTrim[] {
  const s = Math.max(1e-4, spacing);
  const dashStep = 0.009;
  const dashSize = 0.0032;
  const out: BaryTrim[] = [];

  // Linear families `a * u + b * v = k * period` that define the stitch grid.
  const families: { a: number; b: number; period: number }[] =
    pattern === 'channel'
      ? [{ a: 0, b: 1, period: s }]
      : pattern === 'box' || pattern === 'grid'
        ? [{ a: 1, b: 0, period: s }, { a: 0, b: 1, period: s }]
        : [{ a: 1, b: 1, period: s * Math.SQRT2 }, { a: 1, b: -1, period: s * Math.SQRT2 }];

  for (let t = 0; t < tris.length; t += 3) {
    const i0 = tris[t], i1 = tris[t + 1], i2 = tris[t + 2];
    const p0 = uv[i0], p1 = uv[i1], p2 = uv[i2];
    const verts = [p0, p1, p2];
    for (const fam of families) {
      const vals = [
        fam.a * p0[0] + fam.b * p0[1],
        fam.a * p1[0] + fam.b * p1[1],
        fam.a * p2[0] + fam.b * p2[1],
      ];
      const lo = Math.ceil(Math.min(vals[0], vals[1], vals[2]) / fam.period);
      const hi = Math.floor(Math.max(vals[0], vals[1], vals[2]) / fam.period);
      for (let k = lo; k <= hi; k++) {
        const level = k * fam.period;
        // Find intersection points of line = level with triangle edges.
        const hits: { u: number; v: number; bary: [number, number, number] }[] = [];
        for (let e = 0; e < 3; e++) {
          const eNext = (e + 1) % 3;
          const va = vals[e] - level, vb = vals[eNext] - level;
          if ((va <= 0 && vb >= 0) || (va >= 0 && vb <= 0)) {
            const denom = va - vb;
            if (Math.abs(denom) < 1e-12) continue;
            const frac = va / denom;
            if (frac < -1e-9 || frac > 1 + 1e-9) continue;
            const f = Math.max(0, Math.min(1, frac));
            const bary: [number, number, number] = [0, 0, 0];
            bary[e] = 1 - f;
            bary[eNext] = f;
            const u = verts[e][0] + (verts[eNext][0] - verts[e][0]) * f;
            const v = verts[e][1] + (verts[eNext][1] - verts[e][1]) * f;
            // Avoid duplicate hits at shared vertex.
            if (!hits.some((h) => Math.hypot(h.u - u, h.v - v) < 1e-6)) {
              hits.push({ u, v, bary });
            }
          }
        }
        if (hits.length < 2) continue;
        const h0 = hits[0], h1 = hits[1];
        const segLen = Math.hypot(h1.u - h0.u, h1.v - h0.v);
        if (segLen < 1e-4) continue;
        const steps = Math.max(1, Math.round(segLen / dashStep));
        for (let d = 0; d < steps; d++) {
          const frac = (d + 0.5) / steps;
          const b0 = h0.bary[0] + (h1.bary[0] - h0.bary[0]) * frac;
          const b1 = h0.bary[1] + (h1.bary[1] - h0.bary[1]) * frac;
          const b2 = h0.bary[2] + (h1.bary[2] - h0.bary[2]) * frac;
          out.push({
            kind: 'stitch',
            particle: i0,
            tri: [i0, i1, i2],
            bary: [b0, b1, b2],
            size: dashSize,
            rgba,
          });
        }
      }
    }
  }
  return out;
}
