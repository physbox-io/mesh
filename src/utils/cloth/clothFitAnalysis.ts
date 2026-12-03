/**
 * Live cloth fit & strain analysis: computes per-triangle principal tensile
 * strain (λ_max - 1), compressive bunching (1 - λ_min), pattern-flattening
 * distortion (`flat.strain95`), and live seam-stitch gap directly from the
 * settled/simulated `flexvert_xpos` and each piece's 2D cut pattern (`flat.uv`).
 *
 * Pure and store-free so both MCP handlers (`clothSummary`, `CHECK_DFM`),
 * the DFM HUD, and the 3D DFM strain heatmap share one source of truth.
 */

import type { SceneFabric } from '../../types/cloth';
import type { SceneNode } from '../../types/scene';
import type { ModelMirror } from '../../types/sceneLayer';
import type { FlexInfo } from '../../workers/physicsWorkerProtocol';
import type { DfmFinding, DfmReport } from '../dfm';
import { sceneFabricMaterial } from './clothFabrics';

const r4 = (v: number) => +v.toFixed(4);
const r1 = (v: number) => +v.toFixed(1);

export interface ClothPieceFitMetrics {
  name: string;
  bodyName: string;
  material?: string;
  /** Fabric's comfortable stretch limit (`give`, clamped >= 0.05 for woven thresholds). */
  strainLimit: number;
  /** 95th-percentile live worn tensile strain (fraction, e.g. 0.042 = 4.2%). */
  wornStrainP95: number;
  /** Peak live worn tensile strain (fraction). */
  wornStrainMax: number;
  /** Area-weighted mean live worn tensile strain (fraction). */
  wornStrainMean: number;
  /** 95th-percentile compressive strain / bunching (`1 - λ_min`, fraction). */
  compressionP95: number;
  /** 2D pattern-flattening 95th-percentile strain from `flat.strain95`, when available. */
  patternStrainP95?: number;
  /** Percentage (0..100) of piece area exceeding `strainLimit`. */
  overStretchPct: number;
  /** World-space position (metres, Z-up) of the peak tensile strain triangle. */
  peakAt: [number, number, number];
}

export interface ClothFitSummary {
  /** 95th-percentile live worn tensile strain across all analysed cloth triangles. */
  wornStrainP95: number;
  /** Peak live worn tensile strain across all analysed cloth triangles. */
  wornStrainMax: number;
  /** Area-weighted mean live worn tensile strain. */
  wornStrainMean: number;
  /** 95th-percentile compressive strain / bunching (`1 - λ_min`). */
  compressionP95: number;
  /** Max 2D pattern-flattening `strain95` across pieces, when available. */
  patternStrainP95?: number;
  /** Percentage (0..100) of total garment area exceeding each piece's fabric stretch limit. */
  overStretchPct: number;
  /** 95th-percentile live separation across sewn seam stitches, mm. */
  seamGapP95Mm?: number;
  /** Maximum live separation across sewn seam stitches, mm. */
  seamGapMaxMm?: number;
  /** World-space position (mm, Z-up) of the peak tensile strain triangle. */
  peakStrainAtMm?: [number, number, number];
  /** World-space position (mm, Z-up) of the widest seam gap, when stitches are present. */
  maxSeamGapAtMm?: [number, number, number];
  /** Per-piece fit & strain breakdown. */
  pieces: ClothPieceFitMetrics[];
}

/** Exact 2D->3D principal stretches (λ_max, λ_min) and rest area of one triangle. */
function trianglePrincipalStretch(
  u0: number, v0: number,
  u1: number, v1: number,
  u2: number, v2: number,
  x0: number, y0: number, z0: number,
  x1: number, y1: number, z1: number,
  x2: number, y2: number, z2: number,
): { tensile: number; comp: number; area: number } | null {
  const du1 = u1 - u0, dv1 = v1 - v0;
  const du2 = u2 - u0, dv2 = v2 - v0;
  const det = du1 * dv2 - dv1 * du2;
  const area = 0.5 * Math.abs(det);
  if (area < 1e-10) return null;
  const invDet = 1 / det;

  const e1x = x1 - x0, e1y = y1 - y0, e1z = z1 - z0;
  const e2x = x2 - x0, e2y = y2 - y0, e2z = z2 - z0;

  const fux = (dv2 * e1x - dv1 * e2x) * invDet;
  const fuy = (dv2 * e1y - dv1 * e2y) * invDet;
  const fuz = (dv2 * e1z - dv1 * e2z) * invDet;

  const fvx = (-du2 * e1x + du1 * e2x) * invDet;
  const fvy = (-du2 * e1y + du1 * e2y) * invDet;
  const fvz = (-du2 * e1z + du1 * e2z) * invDet;

  const cuu = fux * fux + fuy * fuy + fuz * fuz;
  const cvv = fvx * fvx + fvy * fvy + fvz * fvz;
  const cuv = fux * fvx + fuy * fvy + fuz * fvz;

  const tr = cuu + cvv;
  const diff = cuu - cvv;
  const disc = Math.sqrt(Math.max(0, diff * diff + 4 * cuv * cuv));
  const lMax = Math.sqrt(Math.max(0, 0.5 * (tr + disc)));
  const lMin = Math.sqrt(Math.max(0, 0.5 * (tr - disc)));

  return {
    tensile: Math.max(0, lMax - 1),
    comp: Math.max(0, 1 - lMin),
    area,
  };
}

/** Area-weighted percentile (0..1) from parallel value & weight arrays. */
function weightedPercentile(values: number[], weights: number[], p: number): number {
  if (!values.length) return 0;
  const idx = Array.from({ length: values.length }, (_, i) => i);
  idx.sort((a, b) => values[a] - values[b]);
  let total = 0;
  for (let i = 0; i < weights.length; i++) total += weights[i];
  if (total <= 0) return values[idx[Math.min(idx.length - 1, Math.floor(idx.length * p))]];
  const target = total * p;
  let acc = 0;
  for (let k = 0; k < idx.length; k++) {
    acc += weights[idx[k]];
    if (acc >= target) return values[idx[k]];
  }
  return values[idx[idx.length - 1]];
}

/** Unweighted percentile (0..1) of a numeric array. */
function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
}

function collectClothNodesFlat(nodes: SceneNode[]): SceneNode[] {
  const out: SceneNode[] = [];
  const visit = (list: SceneNode[]) => {
    for (const n of list) {
      if (n.cloth) out.push(n);
      if (n.children?.length) visit(n.children);
    }
  };
  visit(nodes);
  return out;
}

/** True when `nodes` contains at least one cloth node. */
export function sceneHasCloth(nodes: SceneNode[]): boolean {
  return collectClothNodesFlat(nodes).length > 0;
}

function findNodeFlat(nodes: SceneNode[], id: string): SceneNode | null {
  for (const n of nodes) {
    if (n.id === id) return n;
    if (n.children?.length) {
      const hit = findNodeFlat(n.children, id);
      if (hit) return hit;
    }
  }
  return null;
}

function hasNonFormRigid(nodes: SceneNode[]): boolean {
  for (const n of nodes) {
    if (!n.cloth && !n.bodyForm && (n.geoms?.length ?? 0) > 0) return true;
    if (n.children?.length && hasNonFormRigid(n.children)) return true;
  }
  return false;
}

/**
 * True when the DFM lens should show live garment fit & strain colors rather
 * than rigid print/CNC checks: whenever a cloth node is selected, or when a
 * cloth scene has no rigid non-mannequin parts selected.
 */
export function shouldUseClothDfm(nodes: SceneNode[], selectedNodeId: string | null): boolean {
  if (!sceneHasCloth(nodes)) return false;
  if (selectedNodeId) {
    const sel = findNodeFlat(nodes, selectedNodeId);
    if (sel?.cloth) return true;
    if (sel?.bodyForm) return true;
    return false;
  }
  return !hasNonFormRigid(nodes);
}

/**
 * Computes cloth fit & strain metrics for a set of flexes (either one cloth
 * body or the whole scene) from live `flexvert_xpos`.
 */
export function computeClothFitSummary(
  flexes: readonly FlexInfo[],
  xpos: ArrayLike<number>,
  opts?: {
    fabrics?: readonly SceneFabric[];
    stitches?: ArrayLike<number>;
    /** Optional per-triangle outputs (world tris + normalized strain heat 0..1) for 3D DFM heatmap. */
    emitGeometry?: boolean;
  },
): {
  summary: ClothFitSummary;
  tris?: Float64Array;
  heat?: Float32Array;
  peakAtM: [number, number, number];
  maxSeamGapAtM?: [number, number, number];
} | null {
  if (!flexes.length || xpos.length < 3) return null;

  let totalTriCount = 0;
  for (const f of flexes) totalTriCount += Math.floor(f.elems.length / 3);
  if (totalTriCount === 0) return null;

  const emitGeom = Boolean(opts?.emitGeometry);
  const trisOut = emitGeom ? new Float64Array(totalTriCount * 9) : undefined;
  const heatOut = emitGeom ? new Float32Array(totalTriCount) : undefined;
  let triWrite = 0;

  const allTensile: number[] = [];
  const allComp: number[] = [];
  const allArea: number[] = [];
  let totalArea = 0;
  let totalOverArea = 0;
  let totalWeightedStrain = 0;
  let globalMaxStrain = 0;
  let globalPeakAt: [number, number, number] = [0, 0, 0];
  let maxPatternStrain: number | undefined;

  const pieceMetrics: ClothPieceFitMetrics[] = [];
  const vertRanges: [number, number][] = [];

  for (const f of flexes) {
    const sep = f.name.lastIndexOf('__');
    const bodyName = sep > 0 ? f.name.slice(0, sep) : f.name;
    const pieceName = sep > 0 ? f.name.slice(sep + 2) : f.name;
    const mat = sceneFabricMaterial(f.material, opts?.fabrics);
    const strainLimit = Math.max(0.05, mat.give ?? 0.04);
    const uv = f.flat?.uv;
    const nT = Math.floor(f.elems.length / 3);
    vertRanges.push([f.vertadr, f.vertadr + f.vertnum]);

    if (f.flat && Number.isFinite(f.flat.strain95)) {
      maxPatternStrain = maxPatternStrain === undefined
        ? f.flat.strain95
        : Math.max(maxPatternStrain, f.flat.strain95);
    }

    const pTensile: number[] = [];
    const pComp: number[] = [];
    const pArea: number[] = [];
    let pieceArea = 0;
    let pieceOverArea = 0;
    let pieceWeightedStrain = 0;
    let pieceMaxStrain = 0;
    let piecePeakAt: [number, number, number] = [0, 0, 0];

    for (let t = 0; t < nT; t++) {
      const l0 = f.elems[3 * t], l1 = f.elems[3 * t + 1], l2 = f.elems[3 * t + 2];
      const g0 = (f.vertadr + l0) * 3;
      const g1 = (f.vertadr + l1) * 3;
      const g2 = (f.vertadr + l2) * 3;
      if (g0 + 2 >= xpos.length || g1 + 2 >= xpos.length || g2 + 2 >= xpos.length) continue;

      const x0 = xpos[g0], y0 = xpos[g0 + 1], z0 = xpos[g0 + 2];
      const x1 = xpos[g1], y1 = xpos[g1 + 1], z1 = xpos[g1 + 2];
      const x2 = xpos[g2], y2 = xpos[g2 + 1], z2 = xpos[g2 + 2];

      let h = 0;
      if (uv && l0 < uv.length && l1 < uv.length && l2 < uv.length) {
        const res = trianglePrincipalStretch(
          uv[l0][0], uv[l0][1],
          uv[l1][0], uv[l1][1],
          uv[l2][0], uv[l2][1],
          x0, y0, z0, x1, y1, z1, x2, y2, z2,
        );
        if (res) {
          pTensile.push(res.tensile);
          pComp.push(res.comp);
          pArea.push(res.area);
          allTensile.push(res.tensile);
          allComp.push(res.comp);
          allArea.push(res.area);

          pieceArea += res.area;
          totalArea += res.area;
          pieceWeightedStrain += res.tensile * res.area;
          totalWeightedStrain += res.tensile * res.area;

          if (res.tensile > strainLimit) {
            pieceOverArea += res.area;
            totalOverArea += res.area;
          }
          if (res.tensile > pieceMaxStrain) {
            pieceMaxStrain = res.tensile;
            piecePeakAt = [(x0 + x1 + x2) / 3, (y0 + y1 + y2) / 3, (z0 + z1 + z2) / 3];
          }
          if (res.tensile > globalMaxStrain) {
            globalMaxStrain = res.tensile;
            globalPeakAt = [(x0 + x1 + x2) / 3, (y0 + y1 + y2) / 3, (z0 + z1 + z2) / 3];
          }
          // Map tensile strain onto [0, 1] where 0.5 == strainLimit and 1.0 == 2 * strainLimit.
          h = Math.min(1, res.tensile / (2 * strainLimit));
        }
      }

      if (emitGeom && trisOut && heatOut) {
        const dst = triWrite * 9;
        trisOut[dst] = x0; trisOut[dst + 1] = y0; trisOut[dst + 2] = z0;
        trisOut[dst + 3] = x1; trisOut[dst + 4] = y1; trisOut[dst + 5] = z1;
        trisOut[dst + 6] = x2; trisOut[dst + 7] = y2; trisOut[dst + 8] = z2;
        heatOut[triWrite] = h;
        triWrite++;
      }
    }

    if (pTensile.length > 0) {
      pieceMetrics.push({
        name: pieceName,
        bodyName,
        ...(f.material ? { material: f.material } : {}),
        strainLimit: r4(strainLimit),
        wornStrainP95: r4(weightedPercentile(pTensile, pArea, 0.95)),
        wornStrainMax: r4(pieceMaxStrain),
        wornStrainMean: r4(pieceArea > 0 ? pieceWeightedStrain / pieceArea : 0),
        compressionP95: r4(weightedPercentile(pComp, pArea, 0.95)),
        ...(f.flat && Number.isFinite(f.flat.strain95) ? { patternStrainP95: r4(f.flat.strain95) } : {}),
        overStretchPct: r1(pieceArea > 0 ? (pieceOverArea / pieceArea) * 100 : 0),
        peakAt: piecePeakAt,
      });
    }
  }

  if (!allTensile.length) return null;

  // Live seam stitch separation (mm) for stitches whose vertices lie in these flexes.
  let seamGapP95Mm: number | undefined;
  let seamGapMaxMm: number | undefined;
  let maxSeamGapAtM: [number, number, number] | undefined;
  const stitches = opts?.stitches;
  if (stitches && stitches.length >= 2) {
    const inRange = (v: number) => {
      for (let i = 0; i < vertRanges.length; i++) {
        if (v >= vertRanges[i][0] && v < vertRanges[i][1]) return true;
      }
      return false;
    };
    const gapsMm: number[] = [];
    let maxGap = 0;
    for (let k = 0; k + 1 < stitches.length; k += 2) {
      const a = stitches[k], b = stitches[k + 1];
      if (!inRange(a) && !inRange(b)) continue;
      const oa = a * 3, ob = b * 3;
      if (oa + 2 >= xpos.length || ob + 2 >= xpos.length) continue;
      const dMm = Math.hypot(xpos[oa] - xpos[ob], xpos[oa + 1] - xpos[ob + 1], xpos[oa + 2] - xpos[ob + 2]) * 1000;
      gapsMm.push(dMm);
      if (dMm > maxGap) {
        maxGap = dMm;
        maxSeamGapAtM = [
          (xpos[oa] + xpos[ob]) * 0.5,
          (xpos[oa + 1] + xpos[ob + 1]) * 0.5,
          (xpos[oa + 2] + xpos[ob + 2]) * 0.5,
        ];
      }
    }
    if (gapsMm.length > 0) {
      seamGapP95Mm = r1(percentile(gapsMm, 0.95));
      seamGapMaxMm = r1(maxGap);
    }
  }

  const wornStrainP95 = r4(weightedPercentile(allTensile, allArea, 0.95));
  const wornStrainMax = r4(globalMaxStrain);
  const wornStrainMean = r4(totalArea > 0 ? totalWeightedStrain / totalArea : 0);
  const compressionP95 = r4(weightedPercentile(allComp, allArea, 0.95));
  const overStretchPct = r1(totalArea > 0 ? (totalOverArea / totalArea) * 100 : 0);

  return {
    summary: {
      wornStrainP95,
      wornStrainMax,
      wornStrainMean,
      compressionP95,
      ...(maxPatternStrain !== undefined ? { patternStrainP95: r4(maxPatternStrain) } : {}),
      overStretchPct,
      ...(seamGapP95Mm !== undefined ? { seamGapP95Mm } : {}),
      ...(seamGapMaxMm !== undefined ? { seamGapMaxMm } : {}),
      peakStrainAtMm: [r1(globalPeakAt[0] * 1000), r1(globalPeakAt[1] * 1000), r1(globalPeakAt[2] * 1000)],
      ...(maxSeamGapAtM ? { maxSeamGapAtMm: [r1(maxSeamGapAtM[0] * 1000), r1(maxSeamGapAtM[1] * 1000), r1(maxSeamGapAtM[2] * 1000)] } : {}),
      pieces: pieceMetrics,
    },
    ...(emitGeom && trisOut && heatOut ? {
      tris: triWrite === totalTriCount ? trisOut : trisOut.subarray(0, triWrite * 9),
      heat: triWrite === totalTriCount ? heatOut : heatOut.subarray(0, triWrite),
    } : {}),
    peakAtM: globalPeakAt,
    ...(maxSeamGapAtM ? { maxSeamGapAtM } : {}),
  };
}

/**
 * Produces a full `DfmReport` with `process: 'cloth'` and `heatMode: 'strain'`
 * for the selected cloth node(s) (or all cloth nodes in the scene), ready for
 * both `DfmHeatmap` (3D strain colors), `DfmHUD`, and MCP `physics_check_dfm`.
 */
export function analyseClothDfm(
  nodes: SceneNode[],
  model: ModelMirror | null | undefined,
  data: { flexvert_xpos?: ArrayLike<number> } | null | undefined,
  opts?: {
    nodeId?: string | null;
    fabrics?: readonly SceneFabric[];
  },
): DfmReport | null {
  const flexesAll = model?.flexes ?? [];
  const xpos = data?.flexvert_xpos;
  if (!flexesAll.length || !xpos || xpos.length < 3) return null;

  const clothNodes = collectClothNodesFlat(nodes);
  if (!clothNodes.length) return null;

  const targetNode = opts?.nodeId ? clothNodes.find((n) => n.id === opts.nodeId || n.name === opts.nodeId) : null;
  const activeNodes = targetNode ? [targetNode] : clothNodes;
  const bodyNames = new Set(activeNodes.map((n) => n.name || n.id));
  const nodeIdByBody = new Map(activeNodes.map((n) => [n.name || n.id, n.id]));

  const flexes = flexesAll.filter((f) => {
    const sep = f.name.lastIndexOf('__');
    return sep > 0 && bodyNames.has(f.name.slice(0, sep));
  });
  if (!flexes.length) return null;

  const computed = computeClothFitSummary(flexes, xpos, {
    fabrics: opts?.fabrics,
    stitches: model?.clothStitches,
    emitGeometry: true,
  });
  if (!computed || !computed.tris || !computed.heat) return null;

  const { summary, tris, heat, peakAtM, maxSeamGapAtM } = computed;
  const findings: DfmFinding[] = [];
  let score = 100;

  // 1. Worn tensile strain check (tight spots / over-stretching).
  const worstPiece = summary.pieces.reduce((a, b) => (b.wornStrainP95 > a.wornStrainP95 ? b : a), summary.pieces[0]);
  const limit = worstPiece?.strainLimit ?? 0.05;
  const worstNodeId = worstPiece ? nodeIdByBody.get(worstPiece.bodyName) : activeNodes[0]?.id;
  if (summary.wornStrainP95 > limit * 1.6 || summary.overStretchPct > 15 || (worstPiece && worstPiece.wornStrainP95 > limit * 3 && worstPiece.overStretchPct > 20)) {
    score -= 35;
    findings.push({
      id: 'cloth-strain-critical',
      process: 'cloth',
      severity: 'critical',
      title: `Tight fit: ${(worstPiece.wornStrainP95 * 100).toFixed(1)}% p95 strain on ${worstPiece.name}`,
      detail: `${worstPiece.bodyName}.${worstPiece.name} reaches ${(worstPiece.wornStrainP95 * 100).toFixed(1)}% p95 strain (overall ${(summary.wornStrainP95 * 100).toFixed(1)}%, peak ${(summary.wornStrainMax * 100).toFixed(1)}%), exceeding the ${(limit * 100).toFixed(0)}% fabric give.`,
      fix: 'Increase garment ease, add darts/gussets, or switch to a higher-give knit fabric.',
      position: worstPiece.peakAt ?? peakAtM,
      nodeId: worstNodeId,
    });
  } else if (summary.wornStrainP95 > limit || summary.overStretchPct > 5 || (worstPiece && worstPiece.wornStrainP95 > limit * 1.6 && worstPiece.overStretchPct > 10)) {
    score -= 15;
    findings.push({
      id: 'cloth-strain-warning',
      process: 'cloth',
      severity: 'warning',
      title: `Snug fit: ${(worstPiece.wornStrainP95 * 100).toFixed(1)}% p95 strain on ${worstPiece.name}`,
      detail: `${worstPiece.bodyName}.${worstPiece.name} sits at ${(worstPiece.wornStrainP95 * 100).toFixed(1)}% p95 strain (overall ${(summary.wornStrainP95 * 100).toFixed(1)}%, peak ${(summary.wornStrainMax * 100).toFixed(1)}%).`,
      fix: 'Add 10–25 mm of ease in the tight zone or review seam/dart placement.',
      position: worstPiece.peakAt ?? peakAtM,
      nodeId: worstNodeId,
    });
  } else {
    findings.push({
      id: 'cloth-strain-ok',
      process: 'cloth',
      severity: 'info',
      title: `Comfortable fit (${(summary.wornStrainP95 * 100).toFixed(1)}% p95 strain)`,
      detail: `All pieces stay within fabric stretch limits (peak ${(summary.wornStrainMax * 100).toFixed(1)}%).`,
      fix: '',
      position: peakAtM,
      nodeId: worstNodeId,
      passed: true,
    });
  }

  // 2. Pattern flattening distortion (`flat.strain95`).
  if (summary.patternStrainP95 !== undefined) {
    const worstPat = summary.pieces
      .filter((p) => p.patternStrainP95 !== undefined)
      .reduce<ClothPieceFitMetrics | null>((best, p) => (!best || (p.patternStrainP95 ?? 0) > (best.patternStrainP95 ?? 0) ? p : best), null);
    const patPct = summary.patternStrainP95 * 100;
    if (patPct > 8) {
      score -= 20;
      findings.push({
        id: 'cloth-pattern-strain-critical',
        process: 'cloth',
        severity: 'critical',
        title: `High pattern distortion (${patPct.toFixed(1)}% p95)`,
        detail: `${worstPat?.name ?? 'A panel'} had to distort ${patPct.toFixed(1)}% to flatten into a 2D cut piece.`,
        fix: 'Add a bust/waist/elbow dart or split the curved panel with a princess seam.',
        position: worstPat?.peakAt ?? peakAtM,
        nodeId: worstPat ? nodeIdByBody.get(worstPat.bodyName) : worstNodeId,
      });
    } else if (patPct > 5) {
      score -= 10;
      findings.push({
        id: 'cloth-pattern-strain-warning',
        process: 'cloth',
        severity: 'warning',
        title: `Moderate pattern distortion (${patPct.toFixed(1)}% p95)`,
        detail: `${worstPat?.name ?? 'A panel'} distorted ${patPct.toFixed(1)}% when flattened to 2D.`,
        fix: 'Consider adding a dart or easing seam if cutting in a crisp woven fabric.',
        position: worstPat?.peakAt ?? peakAtM,
        nodeId: worstPat ? nodeIdByBody.get(worstPat.bodyName) : worstNodeId,
      });
    } else {
      findings.push({
        id: 'cloth-pattern-strain-ok',
        process: 'cloth',
        severity: 'info',
        title: `Clean 2D pattern (${patPct.toFixed(1)}% p95)`,
        detail: 'Every piece flattens cleanly to 2D with low geometric distortion.',
        fix: '',
        position: peakAtM,
        nodeId: worstNodeId,
        passed: true,
      });
    }
  }

  // 3. Live seam gap check.
  if (summary.seamGapMaxMm !== undefined) {
    if (summary.seamGapMaxMm > 10) {
      score -= 20;
      findings.push({
        id: 'cloth-seam-gap-critical',
        process: 'cloth',
        severity: 'critical',
        title: `Seam pulling open (${summary.seamGapMaxMm.toFixed(1)} mm max gap)`,
        detail: `Sewn seam vertices separated up to ${summary.seamGapMaxMm.toFixed(1)} mm (p95 ${summary.seamGapP95Mm?.toFixed(1) ?? 0} mm).`,
        fix: 'Add ease across the pulling seam or verify seam mating lengths.',
        position: maxSeamGapAtM ?? peakAtM,
        nodeId: worstNodeId,
      });
    } else if (summary.seamGapMaxMm > 4) {
      score -= 8;
      findings.push({
        id: 'cloth-seam-gap-warning',
        process: 'cloth',
        severity: 'warning',
        title: `Seam tension (${summary.seamGapMaxMm.toFixed(1)} mm max gap)`,
        detail: `Minor seam separation up to ${summary.seamGapMaxMm.toFixed(1)} mm (p95 ${summary.seamGapP95Mm?.toFixed(1) ?? 0} mm).`,
        fix: 'Slightly increase ease near the tensioned seam if unwanted.',
        position: maxSeamGapAtM ?? peakAtM,
        nodeId: worstNodeId,
      });
    } else {
      findings.push({
        id: 'cloth-seam-gap-ok',
        process: 'cloth',
        severity: 'info',
        title: `Seams closed (${summary.seamGapMaxMm.toFixed(1)} mm max gap)`,
        detail: 'All sewn seams remain tightly closed under drape.',
        fix: '',
        position: maxSeamGapAtM ?? peakAtM,
        nodeId: worstNodeId,
        passed: true,
      });
    }
  }

  // 4. Compression / bunching diagnostic (informational / warning if extreme).
  if (summary.compressionP95 > 0.45) {
    score -= 8;
    findings.push({
      id: 'cloth-compression-warning',
      process: 'cloth',
      severity: 'warning',
      title: `Heavy bunching (${(summary.compressionP95 * 100).toFixed(1)}% p95 compression)`,
      detail: `Excess fabric is compressed by ${(summary.compressionP95 * 100).toFixed(1)}% (p95) in folds, gathers, or joint crooks.`,
      fix: 'Reduce fullness/ease or check joint crease clearance if folds are unintended.',
      position: peakAtM,
      nodeId: worstNodeId,
    });
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const failing = findings.filter((f) => !f.passed);
  const summaryText = failing.length === 0
    ? `Good fit — ${(summary.wornStrainP95 * 100).toFixed(1)}% p95 worn strain, peak ${(summary.wornStrainMax * 100).toFixed(1)}%.`
    : `${failing.length} fit ${failing.length === 1 ? 'issue' : 'issues'} — ${(summary.wornStrainP95 * 100).toFixed(1)}% p95 worn strain, ${summary.overStretchPct.toFixed(1)}% area over limit.`;

  return {
    process: 'cloth',
    heatMode: 'strain',
    legend: 'Worn tensile strain (blue = relaxed, green = snug, amber = fabric give limit, red = over-stretched)',
    score,
    summary: summaryText,
    findings,
    tris,
    heat,
    warnings: [],
    clothFit: summary,
  };
}
