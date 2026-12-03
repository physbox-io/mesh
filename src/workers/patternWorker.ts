/// <reference lib="webworker" />

// Runs 2D garment pattern nesting (layoutPattern, fabricLayouts), SVG serialization,
// and tiled home-print layout off the main UI thread.

import { layoutPattern, patternSvg } from '../utils/cloth/patternSvg';
import { cutLayoutSvg, fabricLayouts, printPattern, printWidth } from '../utils/cloth/patternExport';
import type { PatternWorkerRequest, PatternWorkerResponse } from './patternProtocol';

const post = (msg: PatternWorkerResponse) =>
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg);

self.onmessage = (evt: MessageEvent<PatternWorkerRequest>) => {
  const msg = evt.data;
  try {
    switch (msg.type) {
      case 'PREVIEW': {
        const layout = layoutPattern(msg.pieces, msg.options);
        const fabrics = msg.pieces.length ? fabricLayouts(msg.pieces, msg.options, msg.fabricWidthMm, msg.byColour) : [];
        const pages = msg.pieces.length ? printWidth(msg.pieces, msg.options, msg.paperFormat).pages : 0;
        post({ type: 'PREVIEW_OK', id: msg.id, layout, fabrics, pages });
        break;
      }
      case 'PATTERN_SVG': {
        const svg = patternSvg(msg.pieces, msg.title, msg.options);
        post({ type: 'PATTERN_SVG_OK', id: msg.id, svg });
        break;
      }
      case 'CUT_LAYOUT_SVG': {
        const { svg, sheets } = cutLayoutSvg(msg.pieces, msg.layouts, msg.title, msg.options);
        post({ type: 'CUT_LAYOUT_SVG_OK', id: msg.id, svg, sheets });
        break;
      }
      case 'PRINT_PATTERN': {
        const result = printPattern(msg.pieces, msg.title, msg.options, msg.paper);
        post({ type: 'PRINT_PATTERN_OK', id: msg.id, result });
        break;
      }
      case 'UNFOLD_EXPORT': {
        const opts = { ...msg.baseOptions, titleBlock: msg.titleBlock };
        const layouts = fabricLayouts(msg.pieces, msg.baseOptions, msg.fabricWidthMm, msg.groupByColour);
        const cl = cutLayoutSvg(msg.pieces, layouts, msg.title, msg.baseOptions);
        const cut = {
          layouts,
          svg: cl.svg,
          sheets: cl.sheets.map(({ widthMm, heightMm }) => ({ widthMm, heightMm })),
          fabricWidthMm: msg.fabricWidthMm,
        };
        if (msg.paper) {
          const pr = printPattern(msg.pieces, msg.title, opts, msg.paper);
          const { svg, layout, ...print } = pr;
          post({ type: 'UNFOLD_EXPORT_OK', id: msg.id, result: { svg, layout, print, cut } });
        } else {
          const layout = layoutPattern(msg.pieces, opts);
          const svg = layout.pieces.length > 0 ? patternSvg(msg.pieces, msg.title, opts) : '';
          post({ type: 'UNFOLD_EXPORT_OK', id: msg.id, result: { svg, layout, cut } });
        }
        break;
      }
    }
  } catch (err) {
    post({ type: 'FAILED', id: msg.id, error: err instanceof Error ? err.message : String(err) });
  }
};
