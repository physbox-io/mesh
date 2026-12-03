// Messages between utils/cloth/patternWorkerClient.ts and workers/patternWorker.ts.
// Keeps 2D pattern nesting (layoutPattern, fabricLayouts) and SVG/print serialization off the UI thread.

import type { PatternLayout, PatternLayoutOptions, PatternPiece } from '../utils/cloth/patternSvg';
import type { FabricLayout, PatternPrint } from '../utils/cloth/patternExport';
import type { PaperFormat } from '../utils/tiledPaperPrint';

export interface PatternUnfoldWorkerResult {
  svg: string;
  layout: PatternLayout;
  print?: PatternPrint;
  cut: {
    layouts: FabricLayout[];
    svg: string;
    sheets: { widthMm: number; heightMm: number }[];
    fabricWidthMm: number;
  };
}

export type PatternWorkerRequest =
  | {
      type: 'PREVIEW';
      id: number;
      pieces: PatternPiece[];
      options: PatternLayoutOptions;
      fabricWidthMm: number;
      byColour: boolean;
      paperFormat: PaperFormat;
    }
  | {
      type: 'PATTERN_SVG';
      id: number;
      pieces: PatternPiece[];
      title: string;
      options: PatternLayoutOptions;
    }
  | {
      type: 'CUT_LAYOUT_SVG';
      id: number;
      pieces: PatternPiece[];
      layouts: FabricLayout[];
      title: string;
      options: PatternLayoutOptions;
    }
  | {
      type: 'PRINT_PATTERN';
      id: number;
      pieces: PatternPiece[];
      title: string;
      options: PatternLayoutOptions;
      paper: PaperFormat;
    }
  | {
      type: 'UNFOLD_EXPORT';
      id: number;
      pieces: PatternPiece[];
      title: string;
      baseOptions: PatternLayoutOptions;
      titleBlock: string[];
      fabricWidthMm: number;
      groupByColour: boolean;
      paper?: PaperFormat;
    };

export type PatternWorkerResponse =
  | { type: 'PREVIEW_OK'; id: number; layout: PatternLayout; fabrics: FabricLayout[]; pages: number }
  | { type: 'PATTERN_SVG_OK'; id: number; svg: string }
  | { type: 'CUT_LAYOUT_SVG_OK'; id: number; svg: string; sheets: { widthMm: number; heightMm: number; y: number }[] }
  | { type: 'PRINT_PATTERN_OK'; id: number; result: PatternPrint & { svg: string; layout: PatternLayout } }
  | { type: 'UNFOLD_EXPORT_OK'; id: number; result: PatternUnfoldWorkerResult }
  | { type: 'FAILED'; id: number; error: string };
