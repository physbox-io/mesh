/**
 * Pattern piece edge labeling and live seam-length matching:
 * - Groups consecutive outline edges by `line` / `sewnTo` into named edge runs
 *   (`neckline`, `armhole`, `side`, `hem`, etc.)
 * - Computes arc lengths in mm and compares sewn edge pairs against their mate
 *   piece so the 2D pattern editor can highlight length deltas in real time.
 */
import type { FlexInfo } from '../../workers/physicsWorkerProtocol';

type V2 = [number, number];

export interface PatternEdgeRun {
  /** Human-readable edge label (e.g. 'neckline', 'armhole', 'side', 'hem'). */
  label: string;
  /** Raw `line` identifier from `FlatEdge`. */
  line?: string;
  /** Name of the mate piece this edge is sewn to, if sewn. */
  sewnTo?: string;
  /** Polyline coordinates in flat pattern metres. */
  points: V2[];
  /** Midpoint for label placement. */
  midpoint: V2;
  /** Arc length along this edge run, in millimetres. */
  lengthMm: number;
  /** Matching edge length on the sewn mate piece, in mm (if found). */
  mateLengthMm?: number;
  /** Signed difference `lengthMm - mateLengthMm` in mm. */
  deltaMm?: number;
}

function polylineLengthMm(pts: readonly V2[]): number {
  let len = 0;
  for (let i = 1; i < pts.length; i++) {
    len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  return len * 1000;
}

function polylineMidpoint(pts: readonly V2[]): V2 {
  if (!pts.length) return [0, 0];
  if (pts.length === 1) return pts[0];
  const half = polylineLengthMm(pts) * 0.5 / 1000;
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const seg = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    if (acc + seg >= half && seg > 1e-9) {
      const t = (half - acc) / seg;
      return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t];
    }
    acc += seg;
  }
  return pts[Math.floor(pts.length / 2)];
}

/**
 * Extracts labeled edge runs from a `FlexInfo['flat']`.
 * Optionally accepts `overrideOutline` (e.g. during live handle drag) of the same length as `flat.outline`.
 */
export function extractPieceEdgeRuns(
  flat: NonNullable<FlexInfo['flat']>,
  overrideOutline?: readonly V2[],
): PatternEdgeRun[] {
  const { uv, outline, edges } = flat;
  const n = outline.length;
  if (!edges || edges.length !== n || n < 3) return [];

  const ptAt = (k: number): V2 => {
    const idx = ((k % n) + n) % n;
    if (overrideOutline && overrideOutline.length === n) return overrideOutline[idx];
    const v = uv[outline[idx]];
    return [v[0], v[1]];
  };

  const keyOf = (k: number) => {
    const e = edges[k];
    const l = e.line ?? '';
    const s = e.to?.[0] ?? '';
    return l || s ? `${l}|${s}` : '';
  };

  // Find a run boundary so we don't split a wrap-around run at index 0
  let start = 0;
  const firstKey = keyOf(0);
  if (firstKey) {
    for (let k = 1; k < n; k++) {
      if (keyOf(k) !== firstKey) { start = k; break; }
    }
  }

  const runs: PatternEdgeRun[] = [];
  let k = 0;
  while (k < n) {
    const idx = (start + k) % n;
    const key = keyOf(idx);
    if (!key) { k++; continue; }
    const e0 = edges[idx];
    const pts: V2[] = [ptAt(idx)];
    let j = k;
    while (j < n && keyOf((start + j) % n) === key) {
      pts.push(ptAt(start + j + 1));
      j++;
    }
    const mateName = e0.to?.[0];
    const label = e0.line || (mateName ? `seam→${mateName}` : 'edge');
    const lengthMm = polylineLengthMm(pts);
    if (lengthMm >= 4) {
      runs.push({
        label,
        line: e0.line,
        sewnTo: mateName,
        points: pts,
        midpoint: polylineMidpoint(pts),
        lengthMm,
      });
    }
    k = j;
  }
  return runs;
}

/**
 * Computes edge runs for `pieceName` and pairs every sewn edge with its mate piece's
 * corresponding edge to report live `mateLengthMm` and `deltaMm`.
 */
export function computeSeamMatches(
  pieceName: string,
  pieces: readonly { piece: string; flat?: FlexInfo['flat'] }[],
  overrideOutline?: readonly V2[],
): PatternEdgeRun[] {
  const self = pieces.find((p) => p.piece === pieceName);
  if (!self?.flat) return [];
  const runs = extractPieceEdgeRuns(self.flat, overrideOutline);
  const mateCache = new Map<string, PatternEdgeRun[]>();
  const getMateRuns = (name: string) => {
    let cached = mateCache.get(name);
    if (!cached) {
      const m = pieces.find((p) => p.piece === name);
      cached = m?.flat ? extractPieceEdgeRuns(m.flat) : [];
      mateCache.set(name, cached);
    }
    return cached;
  };

  for (const run of runs) {
    if (!run.sewnTo) continue;
    const mateRuns = getMateRuns(run.sewnTo);
    const match = mateRuns.find((mr) => mr.sewnTo === pieceName && (!run.line || !mr.line || mr.line === run.line))
      ?? mateRuns.find((mr) => mr.sewnTo === pieceName);
    if (match) {
      run.mateLengthMm = match.lengthMm;
      run.deltaMm = run.lengthMm - match.lengthMm;
    }
  }
  return runs;
}
