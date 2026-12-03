/**
 * Summaries and 2D pattern-unfold export helpers for `cloth` and `bodyForm`
 * bodies. Pure and store-free so both MCP handlers and tests can call them
 * directly without pulling Zustand into workers.
 */

import type { BodyFormMeasurements, GarmentDraft, SceneFabric } from '../../types/cloth';
import type { SceneNode } from '../../types/scene';
import type { ModelMirror } from '../../types/sceneLayer';
import { bodyLandmarks } from './bodyForm';
import { legPose, proportions } from './formProportions';
import { modelForReadBack } from './clothReadBack';
import { pieceDetails, resolvedGarmentDraft, type PieceDetail } from './garmentReadBack';
import { fabricTable } from './clothFabrics';
import { computeClothFitSummary, type ClothFitSummary } from './clothFitAnalysis';

const r1 = (v: number) => +v.toFixed(1);

export interface BodyFormLandmarksReport {
  /** Anatomical landmark Z-heights in millimetres (Z-up from the floor), the units garment `cuts`/`seams` take over MCP. */
  landmarksMm: {
    crownZ: number;
    hpsZ: number;
    shoulderZ: number;
    bustZ: number;
    waistZ: number;
    hipZ: number;
    crotchZ: number;
    kneeZ: number;
    ankleZ: number;
    drop?: number;
  };
}

/** Computes anatomical landmark Z-heights for a `bodyForm` node from its measurements. */
export function bodyFormLandmarksSummary(m: BodyFormMeasurements): BodyFormLandmarksReport {
  const L = bodyLandmarks(m);
  const P = proportions(m);
  const leg = legPose(m);
  const kneeZ = leg.knee ? leg.knee[2] : leg.kneeZ;
  const ankleZ = leg.footZ;
  const crownZ = P.crown;
  const raw = {
    crownZ,
    hpsZ: L.hpsZ,
    shoulderZ: L.shoulderZ,
    bustZ: L.bustZ,
    waistZ: L.waistZ,
    hipZ: L.hipZ,
    crotchZ: L.crotchZ,
    kneeZ,
    ankleZ,
  };
  return {
    landmarksMm: {
      crownZ: r1(raw.crownZ * 1000),
      hpsZ: r1(raw.hpsZ * 1000),
      shoulderZ: r1(raw.shoulderZ * 1000),
      bustZ: r1(raw.bustZ * 1000),
      waistZ: r1(raw.waistZ * 1000),
      hipZ: r1(raw.hipZ * 1000),
      crotchZ: r1(raw.crotchZ * 1000),
      kneeZ: r1(raw.kneeZ * 1000),
      ankleZ: r1(raw.ankleZ * 1000),
      ...(L.drop > 1e-5 ? { drop: r1(L.drop * 1000) } : {}),
    },
  };
}

export interface ClothSummaryReport {
  pieceCount: number;
  pieces: string[];
  /** Each piece as cut: fabric, colour, flat size, strain to lie flat. */
  pieceDetails?: PieceDetail[];
  /** A garment's draft as the builder reads it, every setting its kind fills in (metres here; physics_get_object gives it in mm). */
  draftResolved?: GarmentDraft;
  /** Live worn fit & strain metrics (p95/max tensile strain, compression, pattern distortion, seam gap). */
  fitMetrics?: Omit<ClothFitSummary, 'pieces'>;
  vertCount: number;
  triCount: number;
  bboxMm?: {
    min: [number, number, number];
    max: [number, number, number];
    size: [number, number, number];
  };
}

function bboxFromCoords(pts: Iterable<[number, number, number]>): ClothSummaryReport['bboxMm'] | undefined {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let any = false;
  for (const [x, y, z] of pts) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    any = true;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!any) return undefined;
  return {
    min: [r1(minX * 1000), r1(minY * 1000), r1(minZ * 1000)],
    max: [r1(maxX * 1000), r1(maxY * 1000), r1(maxZ * 1000)],
    size: [r1((maxX - minX) * 1000), r1((maxY - minY) * 1000), r1((maxZ - minZ) * 1000)],
  };
}


/** Computes a concise cloth/garment summary for `physics_get_object`. */
export function clothNodeSummary(
  node: SceneNode,
  opts?: {
    model?: ModelMirror | null;
    data?: { flexvert_xpos?: ArrayLike<number> } | null;
    scene?: SceneNode[];
    /** The scene's own fabrics (SceneGraph.fabrics). */
    fabrics?: readonly SceneFabric[];
  },
): ClothSummaryReport | null {
  if (!node.cloth) return null;
  const bodyName = node.name || node.id;
  const flexes = (opts?.model?.flexes ?? []).filter((f) => {
    const sep = f.name.lastIndexOf('__');
    return sep > 0 && f.name.slice(0, sep) === bodyName;
  });

  if (flexes.length > 0) {
    const pieces = flexes.map((f) => f.name.slice(f.name.lastIndexOf('__') + 2));
    const vertCount = flexes.reduce((sum, f) => sum + f.vertnum, 0);
    const triCount = flexes.reduce((sum, f) => sum + Math.floor(f.elems.length / 3), 0);
    let bboxMm: ClothSummaryReport['bboxMm'];
    const xpos = opts?.data?.flexvert_xpos;
    let fitMetrics: ClothSummaryReport['fitMetrics'];
    const details = pieceDetails(flexes, node.cloth.garment);
    if (xpos && xpos.length >= 3) {
      const coords: [number, number, number][] = [];
      for (const f of flexes) {
        for (let i = 0; i < f.vertnum; i++) {
          const base = (f.vertadr + i) * 3;
          if (base + 2 < xpos.length) coords.push([xpos[base], xpos[base + 1], xpos[base + 2]]);
        }
      }
      bboxMm = bboxFromCoords(coords);
      const fit = computeClothFitSummary(flexes, xpos, {
        fabrics: opts?.fabrics,
        stitches: opts?.model?.clothStitches,
      });
      if (fit) {
        const { pieces: fitPieces, ...overall } = fit.summary;
        fitMetrics = overall;
        const byName = new Map(fitPieces.map((p) => [p.name, p]));
        for (const d of details) {
          const fp = byName.get(d.name);
          if (fp) {
            d.wornStrainP95 = fp.wornStrainP95;
            d.wornStrainMax = fp.wornStrainMax;
            d.compressionP95 = fp.compressionP95;
            d.overStretchPct = fp.overStretchPct;
          }
        }
      }
    }
    return {
      pieceCount: pieces.length,
      pieces,
      pieceDetails: details,
      ...(fitMetrics ? { fitMetrics } : {}),
      ...(node.cloth.garment ? { draftResolved: resolvedGarmentDraft(node.cloth.garment, fabricTable(opts?.fabrics)) } : {}),
      vertCount,
      triCount,
      ...(bboxMm ? { bboxMm } : {}),
    };
  }

  // Fallback when physics model flexes aren't populated yet (e.g. headless/unit calls):
  // build the cloth model directly from the scene graph.
  try {
    const built = modelForReadBack(node, opts?.scene ?? [node], opts?.fabrics);
    if (!built) throw new Error('not modelled yet');
    const pieces = built.groups.map((g) => {
      const sep = g.name.lastIndexOf('__');
      return sep > 0 ? g.name.slice(sep + 2) : g.name;
    });
    const vertCount = Math.floor(built.x0.length / 3);
    const triCount = Math.floor(built.tris.length / 3);
    const coords: [number, number, number][] = [];
    for (let i = 0; i + 2 < built.x0.length; i += 3) {
      coords.push([built.x0[i], built.x0[i + 1], built.x0[i + 2]]);
    }
    const bboxMm = bboxFromCoords(coords);
    return {
      pieceCount: pieces.length,
      pieces,
      pieceDetails: pieceDetails(built.groups, node.cloth.garment),
      ...(node.cloth.garment ? { draftResolved: resolvedGarmentDraft(node.cloth.garment, fabricTable(opts?.fabrics)) } : {}),
      vertCount,
      triCount,
      ...(bboxMm ? { bboxMm } : {}),
    };
  } catch {
    const fallbackPieces = (node.cloth.pieces ?? []).map((p) => p.name);
    return {
      pieceCount: fallbackPieces.length,
      pieces: fallbackPieces,
      vertCount: 0,
      triCount: 0,
    };
  }
}

// The sewing-pattern export lives in patternExport; re-exported for older callers.
export { collectClothNodes, exportClothPatternUnfold, type ClothPatternUnfoldError, type ClothPatternUnfoldResult } from './patternExport';
