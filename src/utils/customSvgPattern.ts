// ---------------------------------------------------------------------------
// Custom vector SVG as a surface pattern (`pattern: 'custom_svg'`).
//
// Renders an inline `<svg ...>...</svg>` string to an offscreen canvas
// heightmap (reusing `IMAGE_PATTERN`'s luminance grid + summed-area-table
// resampling) while preserving the raw `svg` string in options for future
// unfold SVG etch-layer projection.
// ---------------------------------------------------------------------------

import { str, type PatternSpec } from './patternKit';
import {
  decodeImageGrid,
  IMAGE_MAX_PX,
  IMAGE_PATTERN,
  imageGridOptions,
} from './imagePattern';

/** Ensure an inline SVG string has an XML namespace and explicit high-res pixel dimensions. */
export function normalizeCustomSvg(raw: string): string {
  let svg = raw.trim();
  if (!/<svg[\s>]/i.test(svg)) {
    throw new Error('custom_svg requires a valid <svg ...>...</svg> markup string.');
  }
  const openTagMatch = /<svg\b[^>]*>/i.exec(svg);
  if (!openTagMatch) {
    throw new Error('custom_svg has a malformed <svg> opening tag.');
  }
  let openTag = openTagMatch[0];
  if (!/\bxmlns\s*=/i.test(openTag)) {
    openTag = openTag.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }

  // Determine aspect ratio from viewBox or existing width/height, then set explicit
  // pixel width/height scaled to IMAGE_MAX_PX on the longest side so small viewBoxes
  // (e.g. `viewBox="0 0 100 100"`) rasterize crisply instead of at 100x100 or 0x0.
  let aspectW = 1;
  let aspectH = 1;
  const vbMatch = /\bviewBox\s*=\s*["']\s*[-+\d.eE]+[\s,]+[-+\d.eE]+[\s,]+([\d.eE]+)[\s,]+([\d.eE]+)\s*["']/i.exec(openTag);
  if (vbMatch) {
    const vw = Number(vbMatch[1]);
    const vh = Number(vbMatch[2]);
    if (vw > 0 && vh > 0) {
      aspectW = vw;
      aspectH = vh;
    }
  } else {
    const wMatch = /\bwidth\s*=\s*["']\s*([\d.]+)/i.exec(openTag);
    const hMatch = /\bheight\s*=\s*["']\s*([\d.]+)/i.exec(openTag);
    const w = wMatch ? Number(wMatch[1]) : 0;
    const h = hMatch ? Number(hMatch[1]) : 0;
    if (w > 0 && h > 0) {
      aspectW = w;
      aspectH = h;
    }
  }

  const scale = IMAGE_MAX_PX / Math.max(aspectW, aspectH);
  const pxW = Math.max(1, Math.round(aspectW * scale));
  const pxH = Math.max(1, Math.round(aspectH * scale));

  // Replace or inject width/height attributes on the root <svg> tag.
  if (/\bwidth\s*=\s*["'][^"']*["']/i.test(openTag)) {
    openTag = openTag.replace(/\bwidth\s*=\s*["'][^"']*["']/i, `width="${pxW}"`);
  } else {
    openTag = openTag.replace(/<svg\b/i, `<svg width="${pxW}"`);
  }
  if (/\bheight\s*=\s*["'][^"']*["']/i.test(openTag)) {
    openTag = openTag.replace(/\bheight\s*=\s*["'][^"']*["']/i, `height="${pxH}"`);
  } else {
    openTag = openTag.replace(/<svg\b/i, `<svg height="${pxH}"`);
  }

  svg = svg.slice(0, openTagMatch.index) + openTag + svg.slice(openTagMatch.index + openTagMatch[0].length);
  return svg;
}

/** Encode an SVG string as a UTF-8 base64 data URL safe for `<img>` / `decodeImageUrl`. */
export function svgToDataUrl(svg: string): string {
  const bytes = new TextEncoder().encode(svg);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return `data:image/svg+xml;base64,${btoa(bin)}`;
}

export const CUSTOM_SVG_PATTERN: PatternSpec = {
  id: 'custom_svg',
  label: 'Custom SVG',
  blurb: 'Custom vector filigree, emblem, logo, or tracery from inline <svg> markup, rasterized to a heightmap.',
  group: 'Ornament',
  wraps: true,
  depthFraction: 0.25,
  defaults: {
    svg: '',
    imageGrid: '',
    imageW: 0,
    imageH: 0,
    mapping: 'white-high',
    fit: 'contain',
    widthMm: 40,
    offsetXMm: 0,
    offsetYMm: 0,
    blurPx: 0,
  },
  fields: [
    {
      kind: 'text',
      key: 'svg',
      label: 'SVG markup',
      multiline: true,
      placeholder: '<svg viewBox="0 0 100 100">...</svg>',
      hint: 'Inline <svg> markup. White shapes are raised (or engraved when emboss is false) against a dark/transparent background.',
    },
    {
      kind: 'choice',
      key: 'mapping',
      label: 'Height',
      options: [
        { value: 'white-high', label: 'Light is high' },
        { value: 'white-low', label: 'Dark is high' },
      ],
    },
    {
      kind: 'choice',
      key: 'fit',
      label: 'Size',
      options: [
        { value: 'contain', label: 'Fit, keep its shape' },
        { value: 'stretch', label: 'Fill the face' },
        { value: 'width', label: 'Set width' },
      ],
    },
    { kind: 'number', key: 'widthMm', label: 'Width', min: 1, max: 2000, step: 1, unit: 'mm', when: { key: 'fit', is: ['width'] } },
    { kind: 'number', key: 'offsetXMm', label: 'Move across', min: -2000, max: 2000, step: 0.5, unit: 'mm', when: { key: 'fit', is: ['contain', 'width'] } },
    { kind: 'number', key: 'offsetYMm', label: 'Move up', min: -2000, max: 2000, step: 0.5, unit: 'mm', when: { key: 'fit', is: ['contain', 'width'] } },
    { kind: 'number', key: 'blurPx', label: 'Smooth', min: 0, max: 8, step: 1, unit: 'px', hint: 'Softens sharp vector edges into a sloped relief.' },
  ],
  async prepare(opts) {
    const o = { ...CUSTOM_SVG_PATTERN.defaults, ...opts };
    const rawSvg = str(o, 'svg', '');
    if (!rawSvg) {
      if (!decodeImageGrid(o)) throw new Error('Pass an inline <svg> string in `svg` (or `options.svg`).');
      return o;
    }
    const normalizedSvg = normalizeCustomSvg(rawSvg);
    const { decodeImageUrl } = await import('./decodeImage');
    const img = await decodeImageUrl(svgToDataUrl(normalizedSvg), IMAGE_MAX_PX);
    // Keep normalized `svg` cached alongside the rasterized heightmap grid so
    // future unfold SVG etch-layer projection can reuse the exact vector paths.
    return { ...o, svg: normalizedSvg, ...imageGridOptions(img.data, img.width, img.height) };
  },
  build(cols, rows, extent, opts) {
    return IMAGE_PATTERN.build(cols, rows, extent, opts);
  },
};
