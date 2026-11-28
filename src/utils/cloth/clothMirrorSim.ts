/**
 * Cloth that starts the same either side of the middle (x = 0), settled the
 * same either side. The solver works through its constraints and contacts in
 * order, so a garment built as exact mirror images (shellMirror) came out of
 * its settle one side up to 30 mm from the other's mirror image (a spencer's
 * right sleeve pressed into the arm, its left clear). Read off the cloth as
 * it starts, never off what it is: each particle and its mirror image, where
 * a whole connected piece of cloth is the same either side (where it is, how
 * heavy, every edge's length, every stitch); the settle then holds each pair
 * to mirror images of each other.
 */

/** How near, metres, a particle's mirror image must start to another's to be that one. */
const SAME = 1e-9;
/** Masses and lengths alike but for the order they were summed in. */
const alike = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));

export interface MirrorCloth {
  /** Each particle's mirror image (itself on the middle), or -1: its cloth is not the same either side. */
  mirror: Int32Array;
  /** The particles with a mirror image, each pair once (i < mirror[i], or i itself on the middle). */
  list: Int32Array;
}

/**
 * The particles' mirror images, from where they start (x, 3 per particle),
 * their inverse masses, edges (pairs) and rest lengths, and stitches (pairs).
 * Null where no cloth is the same either side.
 */
export function mirrorCloth(n: number, x: ArrayLike<number>, w: ArrayLike<number>, edges: ArrayLike<number>, rest: ArrayLike<number>, stitches: ArrayLike<number>): MirrorCloth | null {
  const keyOf = (px: number, py: number, pz: number) => `${Math.round(px * 1e6)},${Math.round(py * 1e6)},${Math.round(pz * 1e6)}`;
  const at = new Map<string, number[]>();
  for (let i = 0; i < n; i++) { const k = keyOf(x[3 * i], x[3 * i + 1], x[3 * i + 2]); (at.get(k) ?? at.set(k, []).get(k)!).push(i); }
  const nbr: number[][] = Array.from({ length: n }, () => []);
  const ne = rest.length;
  for (let k = 0; k < ne; k++) { const a = edges[2 * k], b = edges[2 * k + 1]; nbr[a].push(b); nbr[b].push(a); }
  const mirrorOf = (i: number) => [-x[3 * i], x[3 * i + 1], x[3 * i + 2]];
  const near = (j: number, p: number[]) => Math.abs(x[3 * j] - p[0]) <= SAME && Math.abs(x[3 * j + 1] - p[1]) <= SAME && Math.abs(x[3 * j + 2] - p[2]) <= SAME;
  // Where the neighbours of a point start, mirrored or not: what tells apart
  // two particles that start in one place (a jacket's opening, a copy each side).
  const around = (i: number, flip: boolean) => nbr[i].map((j) => keyOf(flip ? -x[3 * j] : x[3 * j], x[3 * j + 1], x[3 * j + 2])).sort().join(';');
  const mirror = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const p = mirrorOf(i);
    const cands = (at.get(keyOf(p[0], p[1], p[2])) ?? []).filter((j) => near(j, p) && alike(w[j], w[i]));
    if (cands.length === 1) { mirror[i] = cands[0]; continue; }
    if (cands.length > 1) {
      const want = around(i, true), fit = cands.filter((j) => around(j, false) === want);
      if (fit.length === 1) mirror[i] = fit[0];
    }
  }
  // Each pair both ways.
  for (let i = 0; i < n; i++) if (mirror[i] >= 0 && mirror[mirror[i]] !== i) mirror[i] = -1;
  // Connected pieces of cloth (by edges and stitches): one is mirrored only if all of it is, its mirror image all of another.
  const root = Int32Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => { while (root[i] !== i) { root[i] = root[root[i]]; i = root[i]; } return i; };
  const join = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) root[ra] = rb; };
  for (let k = 0; k < ne; k++) join(edges[2 * k], edges[2 * k + 1]);
  for (let k = 0; k < stitches.length / 2; k++) join(stitches[2 * k], stitches[2 * k + 1]);
  const bad = new Set<number>();
  for (let i = 0; i < n; i++) if (mirror[i] < 0) bad.add(find(i));
  // Every edge's mirror image an edge as long; every stitch's a stitch.
  const pairKey = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);
  const edgeRest = new Map<string, number>();
  for (let k = 0; k < ne; k++) edgeRest.set(pairKey(edges[2 * k], edges[2 * k + 1]), rest[k]);
  for (let k = 0; k < ne; k++) {
    const a = edges[2 * k], b = edges[2 * k + 1];
    if (mirror[a] < 0 || mirror[b] < 0) continue;
    const r = edgeRest.get(pairKey(mirror[a], mirror[b]));
    if (r === undefined || !alike(r, rest[k])) bad.add(find(a));
  }
  const stitched = new Set<string>();
  for (let k = 0; k < stitches.length / 2; k++) stitched.add(pairKey(stitches[2 * k], stitches[2 * k + 1]));
  for (let k = 0; k < stitches.length / 2; k++) {
    const a = stitches[2 * k], b = stitches[2 * k + 1];
    if (mirror[a] >= 0 && mirror[b] >= 0 && !stitched.has(pairKey(mirror[a], mirror[b]))) bad.add(find(a));
  }
  // A piece is mirrored with its mirror image, or not at all.
  for (let i = 0; i < n; i++) if (mirror[i] >= 0 && (bad.has(find(i)) || bad.has(find(mirror[i])))) { bad.add(find(i)); bad.add(find(mirror[i])); }
  const list: number[] = [];
  for (let i = 0; i < n; i++) {
    if (mirror[i] < 0) continue;
    if (bad.has(find(i))) { mirror[i] = -1; continue; }
    if (mirror[i] >= i) list.push(i);
  }
  return list.length ? { mirror, list: Int32Array.from(list) } : null;
}

/** Each pair held to mirror images of each other, halfway between where the two are (a particle on the middle onto it). */
export function holdMirrored(m: MirrorCloth, ...arrays: Float64Array[]) {
  const { mirror, list } = m;
  for (const a of arrays) {
    for (let k = 0; k < list.length; k++) {
      const i = list[k], j = mirror[i], ia = 3 * i, ja = 3 * j;
      if (i === j) { a[ia] = 0; continue; }
      const px = (a[ia] - a[ja]) / 2, py = (a[ia + 1] + a[ja + 1]) / 2, pz = (a[ia + 2] + a[ja + 2]) / 2;
      a[ia] = px; a[ia + 1] = py; a[ia + 2] = pz;
      a[ja] = -px; a[ja + 1] = py; a[ja + 2] = pz;
    }
  }
}
