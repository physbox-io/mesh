/**
 * Off-main-thread client for 2D garment pattern nesting and SVG export
 * (workers/patternWorker.ts). Prevents UI stalls when opening the Pattern panel,
 * dragging seam/hem/fabric-width controls, or exporting complex multi-piece
 * patterns over MCP. Falls back synchronously under Node (no Worker).
 */

import type { SceneNode } from '../../types/scene';
import type { SceneFabric } from '../../types/cloth';
import type { ModelMirror } from '../../types/sceneLayer';
import type { PaperFormat } from '../tiledPaperPrint';
import { fabricLabel } from './clothFabricData';
import { layoutPattern, patternSvg, type PatternLayout, type PatternLayoutOptions, type PatternPiece } from './patternSvg';
import {
  cutLayoutSvg,
  DEFAULT_PATTERN_OPTIONS,
  exportClothPatternUnfold,
  fabricLayouts,
  garmentPatternPieces,
  patternLayoutOptions,
  patternTitle,
  printPattern,
  printWidth,
  type ClothPatternUnfoldError,
  type ClothPatternUnfoldResult,
  type FabricLayout,
  type GarmentPatternOptions,
  type PatternPrint,
} from './patternExport';
import type { PatternWorkerRequest, PatternWorkerResponse } from '../../workers/patternProtocol';

const TIMEOUT_MS = 60_000;

interface PendingJob {
  resolve: (res: PatternWorkerResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

let worker: Worker | null = null;
let seq = 0;
const inflight = new Map<number, PendingJob>();

function resetWorker(reason: string) {
  if (worker) {
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
    worker = null;
  }
  for (const [id, job] of inflight) {
    clearTimeout(job.timer);
    inflight.delete(id);
    job.reject(new Error(reason));
  }
}

function getWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (worker) return worker;
  try {
    const w = new Worker(new URL('../../workers/patternWorker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (evt: MessageEvent<PatternWorkerResponse>) => {
      const msg = evt.data;
      const job = inflight.get(msg.id);
      if (!job) return;
      clearTimeout(job.timer);
      inflight.delete(msg.id);
      if (msg.type === 'FAILED') job.reject(new Error(msg.error));
      else job.resolve(msg);
    };
    w.onerror = () => resetWorker('pattern worker error');
    w.onmessageerror = () => resetWorker('pattern worker message error');
    worker = w;
    return w;
  } catch {
    return null;
  }
}

function runWorker<T extends PatternWorkerResponse['type']>(
  buildReq: (id: number) => PatternWorkerRequest,
  expectedType: T,
): Promise<Extract<PatternWorkerResponse, { type: T }> | null> {
  const w = getWorker();
  if (!w) return Promise.resolve(null);
  const id = ++seq;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      inflight.delete(id);
      resetWorker('pattern worker timeout');
      resolve(null);
    }, TIMEOUT_MS);
    inflight.set(id, {
      resolve: (res) => {
        if (res.type === expectedType) resolve(res as Extract<PatternWorkerResponse, { type: T }>);
        else resolve(null);
      },
      reject: () => resolve(null),
      timer,
    });
    try {
      w.postMessage(buildReq(id));
    } catch {
      clearTimeout(timer);
      inflight.delete(id);
      resolve(null);
    }
  });
}

export interface PatternPreviewResult {
  layout: PatternLayout;
  fabrics: FabricLayout[];
  pages: number;
}

/** Computes the Pattern panel's layout, fabric yardage layouts, and print page count off the main thread. */
export async function layoutPatternPreviewAsync(
  pieces: PatternPiece[],
  options: PatternLayoutOptions,
  fabricWidthMm: number,
  byColour: boolean,
  paperFormat: PaperFormat,
): Promise<PatternPreviewResult> {
  if (pieces.length === 0) {
    return { layout: layoutPattern([], options), fabrics: [], pages: 0 };
  }
  const res = await runWorker(
    (id) => ({ type: 'PREVIEW', id, pieces, options, fabricWidthMm, byColour, paperFormat }),
    'PREVIEW_OK',
  );
  if (res) return { layout: res.layout, fabrics: res.fabrics, pages: res.pages };
  return {
    layout: layoutPattern(pieces, options),
    fabrics: fabricLayouts(pieces, options, fabricWidthMm, byColour),
    pages: printWidth(pieces, options, paperFormat).pages,
  };
}

/** Serializes the 1:1 sewing pattern SVG off the main thread. */
export async function patternSvgAsync(
  pieces: PatternPiece[],
  title: string,
  options: PatternLayoutOptions,
): Promise<string> {
  const res = await runWorker((id) => ({ type: 'PATTERN_SVG', id, pieces, title, options }), 'PATTERN_SVG_OK');
  return res ? res.svg : patternSvg(pieces, title, options);
}

/** Serializes the fabric cut layout SVG off the main thread. */
export async function cutLayoutSvgAsync(
  pieces: PatternPiece[],
  layouts: FabricLayout[],
  title: string,
  options: PatternLayoutOptions,
): Promise<{ svg: string; sheets: { widthMm: number; heightMm: number; y: number }[] }> {
  const res = await runWorker(
    (id) => ({ type: 'CUT_LAYOUT_SVG', id, pieces, layouts, title, options }),
    'CUT_LAYOUT_SVG_OK',
  );
  return res ? { svg: res.svg, sheets: res.sheets } : cutLayoutSvg(pieces, layouts, title, options);
}

/** Lays out and tiles the pattern for home printing off the main thread. */
export async function printPatternAsync(
  pieces: PatternPiece[],
  title: string,
  options: PatternLayoutOptions,
  paper: PaperFormat,
): Promise<PatternPrint & { svg: string; layout: PatternLayout }> {
  const res = await runWorker(
    (id) => ({ type: 'PRINT_PATTERN', id, pieces, title, options, paper }),
    'PRINT_PATTERN_OK',
  );
  return res ? res.result : printPattern(pieces, title, options, paper);
}

/**
 * Async version of `exportClothPatternUnfold`: extracts pieces on the caller
 * (cheap, from compiled flexes or cached ClothModel) and runs nesting + SVG +
 * tiled print serialization inside `patternWorker`.
 */
export async function exportClothPatternUnfoldAsync(
  clothNodes: SceneNode[],
  allSceneNodes: SceneNode[],
  modelFlexes: ModelMirror['flexes'] | undefined,
  options?: GarmentPatternOptions & { title?: string; stale?: Set<string>; paper?: PaperFormat; fabrics?: readonly SceneFabric[] },
): Promise<ClothPatternUnfoldResult | ClothPatternUnfoldError> {
  if (typeof Worker === 'undefined') {
    return exportClothPatternUnfold(clothNodes, allSceneNodes, modelFlexes, options);
  }
  const base = patternLayoutOptions(options);
  const seamAllowanceMm = base.seamAllowanceMm!;
  const { pieces, warnings } = garmentPatternPieces(clothNodes, allSceneNodes, modelFlexes, { stale: options?.stale, fabrics: options?.fabrics });
  if (pieces.length === 0) {
    return { ok: false, error: 'No flat 2D garment pattern pieces could be extracted from the selected cloth bodies.', warnings };
  }
  const title = options?.title ?? (clothNodes.length === 1 ? `${clothNodes[0].name || clothNodes[0].id} pattern` : 'garment pattern');
  const fabrics = [...new Set(pieces.map((p) => (p.fabric ? `${p.fabric}${p.use ? ` ${p.use}` : ''}` : undefined)).filter((f): f is string => !!f))];
  const titleBlock = patternTitle(clothNodes, allSceneNodes, pieces, base);
  const opts: PatternLayoutOptions = { ...base, titleBlock };
  const fabricWidthMm = options?.fabricWidthMm ?? DEFAULT_PATTERN_OPTIONS.fabricWidthMm;
  const res = await runWorker(
    (id) => ({
      type: 'UNFOLD_EXPORT',
      id,
      pieces,
      title,
      baseOptions: base,
      titleBlock,
      fabricWidthMm,
      groupByColour: !!options?.groupByColour,
      paper: options?.paper,
    }),
    'UNFOLD_EXPORT_OK',
  );
  if (!res) {
    return exportClothPatternUnfold(clothNodes, allSceneNodes, modelFlexes, options);
  }
  const { svg, layout, print, cut } = res.result;
  for (const l of cut.layouts) {
    if (l.tooWide.length) {
      warnings.push(`${l.tooWide.join(', ')} ${l.tooWide.length === 1 ? 'is' : 'are'} wider than ${Math.round(fabricWidthMm / 10)} cm ${fabricLabel(l.fabric)}: choose a wider fabric or add a seam.`);
    }
  }
  if (layout.pieces.length === 0) {
    return { ok: false, error: 'Cloth pattern pieces had degenerate outlines (fewer than 3 points).', warnings };
  }
  return {
    ok: true,
    svg,
    layout,
    seamAllowanceMm,
    pieceNames: pieces.map((p) => p.name),
    warnings,
    ...(print ? { print } : {}),
    fabrics,
    pieces,
    options: opts,
    cut,
  };
}
