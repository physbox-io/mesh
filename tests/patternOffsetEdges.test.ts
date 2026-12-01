// A cutting line grown by its allowances (offsetEdges) stays within the
// allowance of the piece at any turn. Where a seam's allowance changes to a
// hem's along edges all but in line, turning a hair inward, the two offsets
// met where their lines crossed, metres off: a lining's back was laid out
// 15.4 m long (its seam 10 mm, its hem 25 mm, the turn 0.056 degrees).

import { describe, expect, it } from 'vitest';
import { offsetEdges, type Pt } from '../src/utils/cloth/patternGeometry';

const extent = (pts: Pt[]) => {
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};

describe('a cutting line grown by its allowances', () => {
  it('reaches no further than the largest allowance (and its mitre) off the piece, at any turn either way', () => {
    for (const turn of [-1e-3, -1e-2, -0.1, -1, 0, 1e-3, 0.1, 1]) {
      for (const flip of [false, true]) {
        // A square whose top edge bends by `turn` degrees halfway along, its right half a hem.
        const a = (turn * Math.PI) / 180, mid = { x: 50, y: 100 };
        let loop: Pt[] = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 + 50 * Math.tan(a) }, mid, { x: 0, y: 100 }];
        let d = [10, 10, 25, 10, 10];
        if (flip) { loop = loop.slice().reverse(); d = loop.map((_, j) => d[(((5 - 2 - j) % 5) + 5) % 5]); }
        const out = offsetEdges(loop, d);
        expect(out.length).toBe(1);
        const [x0, y0, x1, y1] = extent(out[0]), [px0, py0, px1, py1] = extent(loop), most = 2 * 25;
        expect(px0 - x0, `${turn} ${flip}`).toBeLessThanOrEqual(most);
        expect(py0 - y0, `${turn} ${flip}`).toBeLessThanOrEqual(most);
        expect(x1 - px1, `${turn} ${flip}`).toBeLessThanOrEqual(most);
        expect(y1 - py1, `${turn} ${flip}`).toBeLessThanOrEqual(most);
        // And it still holds the piece with its full allowance on the hem.
        expect(y1 - py1, `${turn} ${flip}`).toBeGreaterThanOrEqual(24);
      }
    }
  });
});
