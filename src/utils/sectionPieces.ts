// ---------------------------------------------------------------------------
// Taking a cross-section apart without running the engine out of stack
// ---------------------------------------------------------------------------
//
// manifold-3d's CrossSection.decompose() recurses once per island, and nothing
// bounds it. The wasm has 64 KB of stack of its own, which about 4,100 islands
// use up ("memory access out of bounds"), and a browser worker's stack goes
// first, at about 3,000 ("Maximum call stack size exceeded"). A slice of a
// detailed organic part has thousands: the thin-gap check's slices of an 87k
// triangle koi came to 3,300 and no mold could be made of it. Either error also
// leaves the engine's stack pointer where it stopped, so everything asked of it
// afterwards is wrong.
//
// Past a safe count the islands are grouped here instead. loadManifold puts this
// in place of the engine's own decompose, so every caller has it.
// ---------------------------------------------------------------------------

import type { CrossSection, ManifoldToplevel, SimplePolygon } from 'manifold-3d';

/** Contours the engine's own decompose is trusted with: a third of what a worker's stack holds. */
export const ENGINE_DECOMPOSE_MAX = 1000;

interface Outer { loop: SimplePolygon; area: number; box: Box; holes: SimplePolygon[] }
type Box = [number, number, number, number];

function areaOf(loop: SimplePolygon): number {
  let a = 0;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) a += loop[j][0] * loop[i][1] - loop[i][0] * loop[j][1];
  return a / 2;
}

function boxOf(loop: SimplePolygon): Box {
  const b: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of loop) {
    if (x < b[0]) b[0] = x;
    if (y < b[1]) b[1] = y;
    if (x > b[2]) b[2] = x;
    if (y > b[3]) b[3] = y;
  }
  return b;
}

function contains(loop: SimplePolygon, x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const [xi, yi] = loop[i], [xj, yj] = loop[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Whether `hole` lies in `outer`. It may touch it at a corner, so its edges are asked, not one point. */
function holds(outer: SimplePolygon, hole: SimplePolygon): boolean {
  const asked = Math.min(5, hole.length);
  let yes = 0;
  for (let k = 0; k < asked; k++) {
    const i = Math.floor((k * hole.length) / asked);
    const p = hole[i], q = hole[(i + 1) % hole.length];
    if (contains(outer, (p[0] + q[0]) / 2, (p[1] + q[1]) / 2)) yes++;
  }
  return yes * 2 > asked;
}

/** Contours as islands: each outer boundary with the holes directly inside it. */
export function groupIslands(loops: SimplePolygon[]): SimplePolygon[][] {
  const outers: Outer[] = [];
  const holes: SimplePolygon[] = [];
  for (const loop of loops) {
    const area = areaOf(loop);
    if (area > 0) outers.push({ loop, area, box: boxOf(loop), holes: [] });
    else if (area < 0) holes.push(loop);
  }
  // Smallest first: the first that holds a hole is the one directly round it.
  const bySize = [...outers].sort((a, b) => a.area - b.area);
  for (const hole of holes) {
    const [x0, y0, x1, y1] = boxOf(hole);
    const size = -areaOf(hole);
    for (const o of bySize) {
      if (o.area < size || o.box[0] > x0 || o.box[1] > y0 || o.box[2] < x1 || o.box[3] < y1) continue;
      if (holds(o.loop, hole)) {
        o.holes.push(hole);
        break;
      }
    }
  }
  return outers.map((o) => [o.loop, ...o.holes]);
}

/**
 * A section's islands, each its own CrossSection, leaving out those under
 * `minAreaMm2` before the engine is asked to build them: the slices of a
 * detailed part hold a million specks and a few hundred islands.
 */
export function sectionPieces(wasm: ManifoldToplevel, section: CrossSection, minAreaMm2 = 0): CrossSection[] {
  const out: CrossSection[] = [];
  try {
    for (const island of groupIslands(section.toPolygons())) {
      if (island.reduce((a, loop) => a + areaOf(loop), 0) < minAreaMm2) continue;
      const cs = new wasm.CrossSection(island, 'Positive');
      if (cs.isEmpty()) cs.delete();
      else out.push(cs);
    }
    return out;
  } catch (e) {
    for (const cs of out) cs.delete();
    throw e;
  }
}

/** Puts a decompose that no part can overflow in place of the engine's, on this module only. */
export function installSafeDecompose(wasm: ManifoldToplevel): void {
  // `wasm.CrossSection` is a wrapper whose prototype no instance has.
  const sample = new wasm.CrossSection([[0, 0], [1, 0], [0, 1]]);
  const proto = Object.getPrototypeOf(sample) as CrossSection;
  sample.delete();
  const engineDecompose = proto.decompose;
  proto.decompose = function (this: CrossSection): CrossSection[] {
    return this.numContour() <= ENGINE_DECOMPOSE_MAX ? engineDecompose.call(this) : sectionPieces(wasm, this);
  };
}
