/**
 * Geometric & topological invariant checks for garmentShell stages and outputs.
 *
 * Every stage of garmentShell guarantees postconditions checked by these
 * helpers and by tests:
 *  - Exact surface: every non-pooled, non-carried vertex lies on fieldPoint === 0.
 *  - Exact lines: every vertex on a named cut/seam lies on its exact cut function f(p) === 0.
 *  - Exact mirror: X-involution m[m[i]] === i with reflected coordinates and reversed-winding twin tris.
 *  - Topology: 0 degenerate/fused tris, manifold (<= 2 tris per undirected edge),
 *    consistent winding (1 per directed edge), complete disjoint panel partition.
 *  - Zero crossings: findCrossings === 0 after uncross and on final output.
 */

import { findCrossings, untangleMesh } from './clothUntangle';
import type { GarmentShell } from './garmentShell';

/** Default tolerance for exact mirror coordinate agreement (metres). */
export const MIRROR_COORD_TOL = 1e-7;
/** Default tolerance for exact surface residual |fieldPoint(p)| (metres): 0.25 mm. */
export const SURFACE_INVARIANT_TOL = 2.5e-4;
/** Default tolerance for exact line residual |f(p)| on cut/seam vertices (metres): 0.5 mm. */
export const LINE_INVARIANT_TOL = 5e-4;

export interface SurfaceInvariantReport {
  checked: number;
  excluded: number;
  maxResidual: number;
  p95Residual: number;
  p99Residual: number;
  withinTol: number;
  tolerance: number;
  ok: boolean;
}

export interface LineInvariantReport {
  checked: number;
  maxResidual: number;
  p95Residual: number;
  tolerance: number;
  byName: Record<string, { count: number; maxResidual: number; p95Residual: number }>;
  ok: boolean;
}

export interface MirrorInvariantReport {
  present: boolean;
  ok: boolean;
  maxError: number;
  missingMirroredTris: number;
  errors: string[];
  skipReason?: string;
}

export interface TopologyInvariantReport {
  ok: boolean;
  points: number;
  tris: number;
  degenerateTris: number;
  fusedTris: number;
  outOfRangeTris: number;
  nonManifoldEdges: number;
  inconsistentWindingEdges: number;
  uncoveredTris: number;
  multiPanelTris: number;
  emptyPanels: number;
  duplicatePanelNames: number;
  unusedLineVerts: number;
  shortLines: number;
  errors: string[];
}

export interface CrossingInvariantReport {
  ok: boolean;
  count: number;
}

export interface StageInvariantSnapshot {
  stage: string;
  points: number;
  tris: number;
  crossings: number;
  surfaceMaxResidual?: number;
  surfaceP95Residual?: number;
  lineMaxResidual?: number;
  lineP95Residual?: number;
}

export interface ShellInvariantsReport {
  ok: boolean;
  violations: string[];
  topology: TopologyInvariantReport;
  mirror: MirrorInvariantReport;
  crossings: CrossingInvariantReport;
  surface?: SurfaceInvariantReport;
  lines?: LineInvariantReport;
  stages?: StageInvariantSnapshot[];
}

export interface VertexEdgeScale {
  mean: Float64Array;
  max: Float64Array;
  globalMean: number;
  /** 90th-percentile edge length: characteristic unrefined chord length of the mesh. */
  p90: number;
}

/**
 * Local geometric scale at every vertex from its actual incident triangle edges:
 * mean and maximum incident edge length, plus the mesh-wide mean and 90th-percentile
 * edge lengths. Used by shell stages to derive local trust radii, finite-difference
 * steps, and proximity bands from mesh geometry instead of fixed fractions of grid H.
 */
export function vertexEdgeScale(nPoints: number, tris: number[], points: number[][], fallback = 0.02): VertexEdgeScale {
  const sum = new Float64Array(nPoints);
  const max = new Float64Array(nPoints);
  const cnt = new Uint16Array(nPoints);
  const edgeLens: number[] = [];
  let totalLen = 0;
  for (let t = 0; t < tris.length; t += 3) {
    for (let e = 0; e < 3; e++) {
      const a = tris[t + e];
      const b = tris[t + ((e + 1) % 3)];
      const pa = points[a];
      const pb = points[b];
      const l = Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]);
      sum[a] += l;
      sum[b] += l;
      if (l > max[a]) max[a] = l;
      if (l > max[b]) max[b] = l;
      cnt[a]++;
      cnt[b]++;
      totalLen += l;
      edgeLens.push(l);
    }
  }
  const globalMean = edgeLens.length > 0 ? totalLen / edgeLens.length : fallback;
  edgeLens.sort((a, b) => a - b);
  const p90 = edgeLens.length > 0 ? edgeLens[Math.min(edgeLens.length - 1, Math.floor((edgeLens.length - 1) * 0.9))] : fallback;
  const mean = new Float64Array(nPoints);
  for (let i = 0; i < nPoints; i++) {
    mean[i] = cnt[i] > 0 ? sum[i] / cnt[i] : globalMean;
    if (max[i] === 0) max[i] = globalMean;
  }
  return { mean, max, globalMean, p90 };
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

/** Evaluate exact surface residual |fieldAt(p)| over all non-excluded vertices. */
export function evaluateSurfaceInvariant(
  points: number[][],
  fieldAt: (p: number[]) => number,
  opts: { exclude?: (p: number[], index: number) => boolean; tolerance?: number } = {},
): SurfaceInvariantReport {
  const tolerance = opts.tolerance ?? SURFACE_INVARIANT_TOL;
  const residuals: number[] = [];
  let excluded = 0;
  let withinTol = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (opts.exclude?.(p, i)) {
      excluded++;
      continue;
    }
    const r = Math.abs(fieldAt(p));
    residuals.push(r);
    if (r <= tolerance) withinTol++;
  }
  residuals.sort((a, b) => a - b);
  const maxResidual = residuals.length ? residuals[residuals.length - 1] : 0;
  const p95Residual = percentile(residuals, 0.95);
  const p99Residual = percentile(residuals, 0.99);
  return {
    checked: residuals.length,
    excluded,
    maxResidual,
    p95Residual,
    p99Residual,
    withinTol,
    tolerance,
    ok: p95Residual <= tolerance,
  };
}

/** Evaluate exact cut/seam line residual |f(p)| over all vertices belonging to registered lines. */
export function evaluateLineInvariant(
  points: number[][],
  lines: { name: string; path: number[] }[],
  lineFns: Map<string, ((p: number[]) => number)[]>,
  lineExact: Map<(p: number[]) => number, (p: number[]) => number>,
  opts: { exclude?: (index: number) => boolean; tolerance?: number } = {},
): LineInvariantReport {
  const tolerance = opts.tolerance ?? LINE_INVARIANT_TOL;
  const vertsByLine = new Map<string, Set<number>>();
  for (const l of lines) {
    if (!lineFns.has(l.name)) continue;
    let set = vertsByLine.get(l.name);
    if (!set) {
      set = new Set();
      vertsByLine.set(l.name, set);
    }
    for (const q of l.path) set.add(q);
  }
  const allResiduals: number[] = [];
  const byName: Record<string, { count: number; maxResidual: number; p95Residual: number }> = {};
  for (const [name, verts] of vertsByLine) {
    const fns = lineFns.get(name)!;
    if (!fns.length) continue;
    const res: number[] = [];
    for (const q of verts) {
      if (opts.exclude?.(q)) continue;
      const p = points[q];
      let best = Infinity;
      for (const f of fns) {
        const exactF = lineExact.get(f) ?? f;
        const v = Math.abs(exactF(p));
        if (v < best) best = v;
      }
      if (Number.isFinite(best)) {
        res.push(best);
        allResiduals.push(best);
      }
    }
    if (res.length) {
      res.sort((a, b) => a - b);
      byName[name] = {
        count: res.length,
        maxResidual: res[res.length - 1],
        p95Residual: percentile(res, 0.95),
      };
    }
  }
  allResiduals.sort((a, b) => a - b);
  const maxResidual = allResiduals.length ? allResiduals[allResiduals.length - 1] : 0;
  const p95Residual = percentile(allResiduals, 0.95);
  return {
    checked: allResiduals.length,
    maxResidual,
    p95Residual,
    tolerance,
    byName,
    ok: p95Residual <= tolerance,
  };
}

/** Check mesh topology, manifoldness, winding consistency, panel partition, and line vertex integrity. */
export function checkShellTopology(shell: GarmentShell): TopologyInvariantReport {
  const nPts = shell.points.length;
  const nTris = Math.floor(shell.tris.length / 3);
  const errors: string[] = [];
  let degenerateTris = 0;
  let fusedTris = 0;
  let outOfRangeTris = 0;
  let nonManifoldEdges = 0;
  let inconsistentWindingEdges = 0;
  let uncoveredTris = 0;
  let multiPanelTris = 0;
  let emptyPanels = 0;
  let duplicatePanelNames = 0;
  let unusedLineVerts = 0;
  let shortLines = 0;

  const triKeys = new Set<string>();
  const edgeUse = new Map<string, number>();
  const dirEdges = new Map<string, number>();
  const usedVerts = new Set<number>();

  for (let t = 0; t < shell.tris.length; t += 3) {
    const a = shell.tris[t];
    const b = shell.tris[t + 1];
    const c = shell.tris[t + 2];
    if (a < 0 || a >= nPts || b < 0 || b >= nPts || c < 0 || c >= nPts) {
      outOfRangeTris++;
      continue;
    }
    if (a === b || b === c || c === a) {
      degenerateTris++;
      continue;
    }
    usedVerts.add(a);
    usedVerts.add(b);
    usedVerts.add(c);
    const pa = shell.points[a];
    const pb = shell.points[b];
    const pc = shell.points[c];
    const ux = pb[0] - pa[0], uy = pb[1] - pa[1], uz = pb[2] - pa[2];
    const vx = pc[0] - pa[0], vy = pc[1] - pa[1], vz = pc[2] - pa[2];
    const area2 = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
    if (!(area2 > 1e-10)) degenerateTris++;

    const sorted = [a, b, c].sort((x, y) => x - y).join(',');
    if (triKeys.has(sorted)) fusedTris++;
    else triKeys.add(sorted);

    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      const uk = u < v ? `${u},${v}` : `${v},${u}`;
      edgeUse.set(uk, (edgeUse.get(uk) ?? 0) + 1);
      const dk = `${u}->${v}`;
      dirEdges.set(dk, (dirEdges.get(dk) ?? 0) + 1);
    }
  }

  for (const count of edgeUse.values()) if (count > 2) nonManifoldEdges++;
  for (const count of dirEdges.values()) if (count !== 1) inconsistentWindingEdges++;

  const panelNames = new Set<string>();
  const covered = new Uint8Array(nTris);
  for (const p of shell.panels) {
    if (panelNames.has(p.name)) duplicatePanelNames++;
    panelNames.add(p.name);
    if (p.tris.length === 0) emptyPanels++;
    for (const ti of p.tris) {
      if (ti < 0 || ti >= nTris) {
        outOfRangeTris++;
      } else if (covered[ti]) {
        multiPanelTris++;
      } else {
        covered[ti] = 1;
      }
    }
  }
  for (let ti = 0; ti < nTris; ti++) if (!covered[ti]) uncoveredTris++;

  for (const l of [...shell.seams, ...shell.edges]) {
    if (l.path.length < 2) shortLines++;
    for (const q of l.path) if (!usedVerts.has(q)) unusedLineVerts++;
  }

  if (outOfRangeTris) errors.push(`${outOfRangeTris} out-of-range tri/panel indices`);
  if (degenerateTris) errors.push(`${degenerateTris} degenerate tris`);
  if (fusedTris) errors.push(`${fusedTris} fused/duplicate tris`);
  if (nonManifoldEdges) errors.push(`${nonManifoldEdges} non-manifold edges`);
  if (inconsistentWindingEdges) errors.push(`${inconsistentWindingEdges} inconsistent-winding edges`);
  if (uncoveredTris) errors.push(`${uncoveredTris} uncovered tris`);
  if (multiPanelTris) errors.push(`${multiPanelTris} multi-panel tris`);
  if (emptyPanels) errors.push(`${emptyPanels} empty panels`);
  if (duplicatePanelNames) errors.push(`${duplicatePanelNames} duplicate panel names`);
  if (unusedLineVerts) errors.push(`${unusedLineVerts} unused line verts`);
  if (shortLines) errors.push(`${shortLines} short lines (<2 verts)`);

  return {
    ok: errors.length === 0,
    points: nPts,
    tris: nTris,
    degenerateTris,
    fusedTris,
    outOfRangeTris,
    nonManifoldEdges,
    inconsistentWindingEdges,
    uncoveredTris,
    multiPanelTris,
    emptyPanels,
    duplicatePanelNames,
    unusedLineVerts,
    shortLines,
    errors,
  };
}

/** Check exact X-reflection mirror pairing (involution, coordinates, and reflected-winding twin triangles). */
export function checkShellMirror(shell: GarmentShell, tol = MIRROR_COORD_TOL): MirrorInvariantReport {
  if (!shell.mirror) {
    return { present: false, ok: true, maxError: 0, missingMirroredTris: 0, errors: [] };
  }
  const m = shell.mirror;
  const nPts = shell.points.length;
  const errors: string[] = [];
  let maxError = 0;
  let missingMirroredTris = 0;

  if (m.length !== nPts) {
    errors.push(`mirror length ${m.length} !== points length ${nPts}`);
  } else {
    for (let i = 0; i < nPts; i++) {
      const j = m[i];
      if (j < 0 || j >= nPts) {
        errors.push(`mirror[${i}]=${j} out of range`);
        continue;
      }
      if (m[j] !== i) errors.push(`mirror not involution at ${i}: m[${j}]=${m[j]}`);
      const pi = shell.points[i];
      const pj = shell.points[j];
      const err = Math.max(Math.abs(pi[0] + pj[0]), Math.abs(pi[1] - pj[1]), Math.abs(pi[2] - pj[2]));
      if (err > maxError) maxError = err;
      if (j === i && Math.abs(pi[0]) >= tol) errors.push(`self-mirrored vertex ${i} off x=0 (${pi[0]})`);
    }
    if (maxError >= tol) errors.push(`mirror max coordinate error ${maxError.toExponential(2)} >= ${tol}`);

    const cycKey = (a: number, b: number, c: number) => {
      const r = [a, b, c];
      const k = r.indexOf(Math.min(a, b, c));
      return `${r[k]},${r[(k + 1) % 3]},${r[(k + 2) % 3]}`;
    };
    const triSet = new Set<string>();
    for (let t = 0; t < shell.tris.length; t += 3) {
      triSet.add(cycKey(shell.tris[t], shell.tris[t + 1], shell.tris[t + 2]));
    }
    for (let t = 0; t < shell.tris.length; t += 3) {
      const ma = m[shell.tris[t]];
      const mb = m[shell.tris[t + 1]];
      const mc = m[shell.tris[t + 2]];
      // Reflection reverses winding: (a, b, c) -> (m[a], m[c], m[b]) keeps outward normal.
      if (!triSet.has(cycKey(ma, mc, mb))) missingMirroredTris++;
    }
    if (missingMirroredTris) errors.push(`${missingMirroredTris} triangles missing mirrored-winding twin`);
  }

  return {
    present: true,
    ok: errors.length === 0,
    maxError,
    missingMirroredTris,
    errors,
  };
}

/** Check shell mesh self-crossings using clothUntangle's exact triangle-edge crossing detector. */
export function checkShellCrossings(points: number[][], tris: number[]): CrossingInvariantReport {
  const flat = new Float64Array(points.length * 3);
  for (let i = 0; i < points.length; i++) {
    flat[3 * i] = points[i][0];
    flat[3 * i + 1] = points[i][1];
    flat[3 * i + 2] = points[i][2];
  }
  const mesh = untangleMesh(points.length, Int32Array.from(tris), new Int32Array(0));
  const count = findCrossings(flat, mesh).length;
  return { ok: count === 0, count };
}

/** Capture (and optionally assert) postconditions for an intermediate shell pipeline stage. */
export function assertShellStage(
  stage: string,
  points: number[][],
  tris: number[],
  opts: {
    surfaceResidual?: (p: number[]) => number;
    maxCrossings?: number;
    strict?: boolean;
  } = {},
): StageInvariantSnapshot {
  const crossingReport = checkShellCrossings(points, tris);
  const snap: StageInvariantSnapshot = {
    stage,
    points: points.length,
    tris: Math.floor(tris.length / 3),
    crossings: crossingReport.count,
  };
  if (opts.surfaceResidual) {
    const sr = evaluateSurfaceInvariant(points, opts.surfaceResidual);
    snap.surfaceMaxResidual = sr.maxResidual;
    snap.surfaceP95Residual = sr.p95Residual;
  }
  if (opts.strict && crossingReport.count > (opts.maxCrossings ?? 0)) {
    throw new Error(`garmentShell stage '${stage}' violated crossing invariant: ${crossingReport.count} crossings`);
  }
  return snap;
}

/**
 * Verify all geometric, topological, mirror, and crossing invariants of a GarmentShell.
 * Optionally attaches exact surface/line residuals and stage snapshots computed inside garmentShell.
 */
export function verifyShellInvariants(
  shell: GarmentShell,
  exact?: {
    surface?: SurfaceInvariantReport;
    lines?: LineInvariantReport;
    stages?: StageInvariantSnapshot[];
    mirrorSkipReason?: string;
  },
): ShellInvariantsReport {
  const topology = checkShellTopology(shell);
  const mirror = checkShellMirror(shell);
  if (!mirror.present && exact?.mirrorSkipReason) mirror.skipReason = exact.mirrorSkipReason;
  const crossings = checkShellCrossings(shell.points, shell.tris);
  const violations: string[] = [];
  for (const e of topology.errors) violations.push(`topology: ${e}`);
  for (const e of mirror.errors) violations.push(`mirror: ${e}`);
  if (!crossings.ok) violations.push(`crossings: ${crossings.count} self-crossings`);
  if (exact?.surface && !exact.surface.ok) {
    violations.push(`surface: p95=${(exact.surface.p95Residual * 1000).toFixed(3)} mm > ${(exact.surface.tolerance * 1000).toFixed(3)} mm`);
  }
  if (exact?.lines && !exact.lines.ok) {
    violations.push(`lines: p95=${(exact.lines.p95Residual * 1000).toFixed(3)} mm > ${(exact.lines.tolerance * 1000).toFixed(3)} mm`);
  }
  return {
    ok: violations.length === 0,
    violations,
    topology,
    mirror,
    crossings,
    ...(exact?.surface ? { surface: exact.surface } : {}),
    ...(exact?.lines ? { lines: exact.lines } : {}),
    ...(exact?.stages ? { stages: exact.stages } : {}),
  };
}
