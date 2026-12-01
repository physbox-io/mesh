/**
 * Shapes to sew on, as data: each writes ordinary `attached` entries
 * (GarmentAttachment), sized from the line they go on and the part of the
 * body that line goes round (if any), which are then edited like any other
 * piece sewn on. The builder knows nothing of them.
 *
 *  - A tube: one piece as wide as its line, tapering to its end, its two
 *    sides sewn together (a sleeve, a leg, a sock, a tube on any line).
 *  - A hood: two sides, each sewn along its share of the line and up a
 *    seam round the back and over the crown to the face, or with a centre
 *    panel between them along that seam; the rest of the outline the face
 *    opening.
 *
 * Pure and store-free.
 */

import type { GarmentAttachment } from '../../types/cloth';

/** The line a shape goes on, as measured on the garment, and the part of the body it goes round (if it does). */
export interface SewOnLine {
  /** Its name, as `along` takes it. */
  along: string;
  /** Its length round, metres. */
  length: number;
  closed: boolean;
  part?: {
    name: string;
    /** From the line on along the part to where a covering of it ends (a wrist, an ankle) and to its very end (a crown, a fingertip), metres. */
    toEnd: number;
    reach: number;
    /** Round the part, `d` on from the line, metres. */
    girthAt: (d: number) => number;
  };
}

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const pt = (u: number, v: number): [number, number] => [r4(u), r4(v)];

export interface TubeShape {
  name?: string;
  /** From the line to its end, metres (default: to the end of what it covers; 0.45 off the body). */
  length?: number;
  /** Round its end, metres (default: the part's girth there with `ease`; off the body, 0.8 of its line). */
  end?: number;
  /** Room round the part at its end, metres (default 0.06). */
  ease?: number;
  /** Starts worn round the part its line goes round, or straight out from a line round none (default true); off, it hangs from the line. */
  fit?: boolean;
}

export const TUBE_DEFAULTS = { length: 0.45, ease: 0.06, endRatio: 0.8 };

/** A tube sewn round the line: its top edge the line's length, its sides joined. */
export function tubeShape(line: SewOnLine, o: TubeShape = {}): GarmentAttachment[] {
  const W = line.length, part = line.part;
  const L = Math.max(0.02, o.length ?? (part ? Math.max(0.05, part.toEnd) : TUBE_DEFAULTS.length));
  const end = Math.min(W, Math.max(0.05, o.end ?? (part ? part.girthAt(L) + (o.ease ?? TUBE_DEFAULTS.ease) : TUBE_DEFAULTS.endRatio * W)));
  const inset = (W - end) / 2;
  return [{
    name: o.name ?? 'tube', along: line.along, sewn: [0, 1],
    outline: [pt(0, 0), pt(W, 0), pt(W - inset, -L), pt(inset, -L)],
    joins: [{ a: [1, 2], b: [3, 0], reversed: true }],
    ...((o.fit ?? true) && line.closed ? { fit: true } : {}),
  }];
}

export interface HoodShape {
  name?: string;
  /** From the line up over the part to the top of the crown seam, metres (default: the part's reach with `ease`; 0.34 off the body). */
  height?: number;
  /** Front to back across its top, from the face opening to the crown seam, metres (default from the part's girth at mid height). */
  depth?: number;
  /** A centre panel this wide between the two sides, along the crown seam, metres (default 0: the sides seamed to each other). */
  panel?: number;
  /** Across the face opening at its widest, metres (default 0.24). */
  face?: number;
  /** Room round the part, metres (default 0.03). */
  ease?: number;
  /** Worn up over the part its line goes round (default true); off, put on up and pushed back over the line before the scene starts. Round no part, it hangs from the line. */
  up?: boolean;
  /** The face opening drawn in by elastic or a drawstring in a channel round it, to this share of its length (default 1: neither). */
  drawn?: number;
  /** On a closed line, the share of it left between the sides' front corners (default 0.01). */
  gap?: number;
}

export const HOOD_DEFAULTS = { height: 0.34, ease: 0.03, gap: 0.01, panel: 0, face: 0.24 };

/**
 * A hood on the line: two sides (`<name>L` on the wearer's left, `<name>R`)
 * and, with `panel`, `<name>Panel` between them. Round a closed line the
 * sides meet near its front middle; along an open one (an opening's
 * neckline) they run from its ends.
 */
export function hoodShape(line: SewOnLine, o: HoodShape = {}): GarmentAttachment[] {
  const base = o.name ?? 'hood', part = line.part, ease = o.ease ?? HOOD_DEFAULTS.ease;
  const N = line.length, P = Math.max(0, Math.min(0.5 * N, o.panel ?? HOOD_DEFAULTS.panel));
  const gap = line.closed ? Math.max(0, Math.min(0.2, o.gap ?? HOOD_DEFAULTS.gap)) : 0;
  const n = (N * (1 - gap) - P) / 2;
  const h = Math.max(0.1, o.height ?? (part ? part.reach + ease : HOOD_DEFAULTS.height));
  const girth = part ? part.girthAt(0.6 * part.reach) : 2 * N;
  const d = Math.max(0.04, Math.min(n - 0.02, o.depth ?? 0.38 * girth + ease - P / 2));
  // One side, its neck edge from the front (u = 0) back to the seam (u = n),
  // then up the back, round the crown and forward over the top to the face:
  // the crown seam; then down the face to the front again.
  const rc = Math.min(0.6 * d, 0.45 * h), hb = h - rc;
  const side: [number, number][] = [pt(0, 0), pt(n, 0)];
  for (let k = 1; k <= 3; k++) side.push(pt(n, (-hb * k) / 3));
  for (let k = 1; k <= 5; k++) { const a = (k / 5) * (Math.PI / 2); side.push(pt(n - rc + rc * Math.cos(a), -hb - rc * Math.sin(a))); }
  if (d > rc + 1e-3) side.push(pt(n - d, -h));
  const top = side.length - 1;
  // Down the face: back beside it at its widest (half the opening round the
  // part from its front, as a share of the side's neck edge, which runs from
  // the front to the back), forward again to the throat.
  const r = girth / (2 * Math.PI) + ease, back = Math.min(0.6, (Math.max(0.02, o.face ?? HOOD_DEFAULTS.face) / 2 / r) / Math.PI);
  const uc = Math.min(n * back, Math.max(0, n - d) + 0.6 * (n - Math.max(0, n - d)));
  side.push(pt(Math.max(uc, n - d) * 0.9 + uc * 0.1, -0.72 * h), pt(uc, -0.45 * h), pt(0.6 * uc, -0.18 * h));
  const m = side.length;
  // Sides laid along the line by fractions of it: round a closed line from
  // its front middle toward the wearer's left; along an open one from its
  // right-hand end. Each side's neck edge runs the way its share does.
  const g = gap / 2, mid = 0.5, p = P / N / 2;
  const leftSpan: [number, number] = line.closed ? [g, mid - p] : [mid + p, 1];
  const rightSpan: [number, number] = line.closed ? [mid + p, 1 - g] : [0, mid - p];
  // Front first along its share: the outline as drawn (mirrored on the right). Back first: run the other way.
  const drawIn = o.drawn !== undefined && o.drawn < 0.999 ? Math.max(0.25, o.drawn) : 0;
  const make = (name: string, span: [number, number], mirror: boolean, frontFirst: boolean) => {
    const drawn = side.map(([u, v]) => pt(mirror ? -u : u, v));
    const outline = frontFirst ? drawn : drawn.slice().reverse();
    const at = (k: number) => (frontFirst ? k : m - 1 - k);
    // Its seam from the nape to the top, as a stretch of its outline (which runs round from a to b).
    const seam: [number, number] = frontFirst ? [at(1), at(top)] : [at(top), at(1)];
    const face: [number, number] = frontFirst ? [top, 0] : [m - 1, m - 1 - top];
    return { entry: { name, along: line.along, span, sewn: (frontFirst ? [at(0), at(1)] : [at(1), at(0)]) as [number, number], outline, ...(drawIn ? { elastics: [{ edge: face, ratio: drawIn }] } : {}) } as GarmentAttachment, seam, upward: frontFirst };
  };
  const leftFrontFirst = line.closed, rightFrontFirst = !line.closed;
  const L = make(`${base}L`, leftSpan, false, leftFrontFirst), R = make(`${base}R`, rightSpan, true, rightFrontFirst);
  // Which side comes first along the line: at the start of the middle share.
  const [first, second] = line.closed ? [L, R] : [R, L];
  const out: GarmentAttachment[] = [];
  if (P > 1e-4) {
    let seamLen = 0;
    for (let k = 1; k < top; k++) seamLen += Math.hypot(side[k + 1][0] - side[k][0], side[k + 1][1] - side[k][1]);
    const panel: GarmentAttachment = {
      name: `${base}Panel`, along: line.along, span: [mid - p, mid + p], sewn: [0, 1],
      outline: [pt(-P / 2, 0), pt(P / 2, 0), pt(P / 2, -seamLen), pt(-P / 2, -seamLen)],
      ...(drawIn ? { elastics: [{ edge: [2, 3] as [number, number], ratio: drawIn }] } : {}),
      // Its side at its start (top to nape: 3 round to 0) to the first side's seam, its other (nape to top: 1 to 2) to the second's.
      joins: [
        { a: [3, 0], b: first.seam, reversed: first.upward, with: first.entry.name },
        { a: [1, 2], b: second.seam, reversed: !second.upward, with: second.entry.name },
      ],
    };
    out.push(first.entry, second.entry, panel);
  } else {
    // The sides' seams together, nape to nape.
    first.entry.joins = [{ a: first.seam, b: second.seam, reversed: first.upward !== second.upward, with: second.entry.name }];
    out.push(first.entry, second.entry);
  }
  // Down: put on up, then pushed back over the line, as a hood is taken down.
  return part ? out.map((e) => ({ ...e, fit: true, ...((o.up ?? true) ? {} : { pushedBack: true }) })) : out;
}
