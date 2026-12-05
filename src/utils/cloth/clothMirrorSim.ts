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
  /** Symmetry-plane X coordinate for each entry in `list` (`x = centreX[k]`). */
  centreX: Float64Array;
}

/**
 * The particles' mirror images, from where they start (x, 3 per particle),
 * their inverse masses, edges (pairs) and rest lengths, and stitches (pairs).
 * `links` are optional extra connectivity pairs (such as tacks) so tacked
 * sub-pieces share their host garment's symmetry plane.
 * Null where no cloth is the same either side.
 */
export function mirrorCloth(
  n: number,
  x: ArrayLike<number>,
  w: ArrayLike<number>,
  edges: ArrayLike<number>,
  rest: ArrayLike<number>,
  stitches: ArrayLike<number>,
  links?: ArrayLike<number>,
): MirrorCloth | null {
  if (n <= 0) return null;
  const nbr: number[][] = Array.from({ length: n }, () => []);
  const ne = rest.length;
  for (let k = 0; k < ne; k++) {
    const a = edges[2 * k], b = edges[2 * k + 1];
    nbr[a].push(b); nbr[b].push(a);
  }
  const root = Int32Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => {
    while (root[i] !== i) { root[i] = root[root[i]]; i = root[i]; }
    return i;
  };
  const join = (a: number, b: number) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) root[ra] = rb;
  };
  for (let k = 0; k < ne; k++) join(edges[2 * k], edges[2 * k + 1]);
  for (let k = 0; k + 1 < stitches.length; k += 2) join(stitches[k], stitches[k + 1]);
  if (links) for (let k = 0; k + 1 < links.length; k += 2) join(links[k], links[k + 1]);

  interface Comp {
    id: number;
    pts: number[];
    minX: number; maxX: number;
    minY: number; maxY: number;
    minZ: number; maxZ: number;
    sumW: number;
  }
  const compMap = new Map<number, Comp>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    let c = compMap.get(r);
    if (!c) {
      c = {
        id: r, pts: [],
        minX: Infinity, maxX: -Infinity,
        minY: Infinity, maxY: -Infinity,
        minZ: Infinity, maxZ: -Infinity,
        sumW: 0,
      };
      compMap.set(r, c);
    }
    c.pts.push(i);
    const px = x[3 * i], py = x[3 * i + 1], pz = x[3 * i + 2];
    if (px < c.minX) c.minX = px; if (px > c.maxX) c.maxX = px;
    if (py < c.minY) c.minY = py; if (py > c.maxY) c.maxY = py;
    if (pz < c.minZ) c.minZ = pz; if (pz > c.maxZ) c.maxZ = pz;
    c.sumW += w[i];
  }

  const pairKey = (a: number, b: number) => (a < b ? a * n + b : b * n + a);
  const edgeRest = new Map<number, number>();
  const compEdges = new Map<number, number[]>();
  for (let k = 0; k < ne; k++) {
    const a = edges[2 * k], b = edges[2 * k + 1];
    edgeRest.set(pairKey(a, b), rest[k]);
    const r = find(a);
    let arr = compEdges.get(r);
    if (!arr) { arr = []; compEdges.set(r, arr); }
    arr.push(k);
  }
  const stitched = new Set<number>();
  const compStitches = new Map<number, number[]>();
  for (let k = 0; k < Math.floor(stitches.length / 2); k++) {
    const a = stitches[2 * k], b = stitches[2 * k + 1];
    stitched.add(pairKey(a, b));
    const r = find(a);
    let arr = compStitches.get(r);
    if (!arr) { arr = []; compStitches.set(r, arr); }
    arr.push(k);
  }

  const sameNeighbours = (i: number, j: number, cx: number): boolean => {
    const ni = nbr[i], nj = nbr[j];
    if (ni.length !== nj.length) return false;
    const m = ni.length;
    if (m === 0) return true;
    const ai = ni.map((q) => [2 * cx - x[3 * q], x[3 * q + 1], x[3 * q + 2]]);
    const aj = nj.map((q) => [x[3 * q], x[3 * q + 1], x[3 * q + 2]]);
    const cmp = (p: number[], q: number[]) =>
      Math.abs(p[0] - q[0]) > SAME ? p[0] - q[0]
        : Math.abs(p[1] - q[1]) > SAME ? p[1] - q[1]
          : Math.abs(p[2] - q[2]) > SAME ? p[2] - q[2] : 0;
    ai.sort(cmp);
    aj.sort(cmp);
    for (let k = 0; k < m; k++) {
      if (
        Math.abs(ai[k][0] - aj[k][0]) > SAME ||
        Math.abs(ai[k][1] - aj[k][1]) > SAME ||
        Math.abs(ai[k][2] - aj[k][2]) > SAME
      ) return false;
    }
    return true;
  };

  const mirror = new Int32Array(n).fill(-1);
  const particleCx = new Float64Array(n);

  const cellHash = (ix: number, iy: number, iz: number) => ((ix * 73856093) ^ (iy * 19349663) ^ (iz * 83492791)) | 0;

  /** Attempts to mirror `srcPts` onto `dstPts` (which may be identical for self-mirroring) across `x = cx`. */
  const tryMatchGroup = (ptsAll: number[], compIds: number[], cxRaw: number, crossOnly: boolean): boolean => {
    const cx = Math.abs(cxRaw) < 1e-14 ? 0 : cxRaw;
    const buckets = new Map<number, number[]>();
    for (const j of ptsAll) {
      const ix = Math.round(x[3 * j] * 1e5);
      const iy = Math.round(x[3 * j + 1] * 1e5);
      const iz = Math.round(x[3 * j + 2] * 1e5);
      const key = cellHash(ix, iy, iz);
      let b = buckets.get(key);
      if (!b) { b = []; buckets.set(key, b); }
      b.push(j);
    }
    const candMap = new Map<number, number>();
    for (const i of ptsAll) {
      const tx = 2 * cx - x[3 * i], ty = x[3 * i + 1], tz = x[3 * i + 2];
      const bx = Math.round(tx * 1e5), by = Math.round(ty * 1e5), bz = Math.round(tz * 1e5);
      const cands: number[] = [];
      const ri = find(i);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const cell = buckets.get(cellHash(bx + dx, by + dy, bz + dz));
            if (!cell) continue;
            for (const j of cell) {
              if (crossOnly && find(j) === ri) continue;
              if (
                Math.abs(x[3 * j] - tx) <= SAME &&
                Math.abs(x[3 * j + 1] - ty) <= SAME &&
                Math.abs(x[3 * j + 2] - tz) <= SAME &&
                alike(w[j], w[i])
              ) cands.push(j);
            }
          }
        }
      }
      if (cands.length === 1) {
        candMap.set(i, cands[0]);
      } else if (cands.length > 1) {
        const fit = cands.filter((j) => sameNeighbours(i, j, cx));
        if (fit.length === 1) candMap.set(i, fit[0]);
        else return false;
      } else {
        return false;
      }
    }
    for (const i of ptsAll) {
      const j = candMap.get(i);
      if (j === undefined || candMap.get(j) !== i) return false;
    }
    for (const cid of compIds) {
      for (const k of compEdges.get(cid) ?? []) {
        const a = edges[2 * k], b = edges[2 * k + 1];
        const ma = candMap.get(a)!, mb = candMap.get(b)!;
        const r = edgeRest.get(pairKey(ma, mb));
        if (r === undefined || !alike(r, rest[k])) return false;
      }
      for (const k of compStitches.get(cid) ?? []) {
        const a = stitches[2 * k], b = stitches[2 * k + 1];
        const ma = candMap.get(a)!, mb = candMap.get(b)!;
        if (!stitched.has(pairKey(ma, mb))) return false;
      }
    }
    for (const i of ptsAll) {
      mirror[i] = candMap.get(i)!;
      particleCx[i] = cx;
    }
    return true;
  };

  const comps = [...compMap.values()];
  const matched = new Set<number>();

  // 1. Pair distinct left/right components that mirror onto each other across their shared midpoint
  //    (e.g. separate left/right sleeves, socks, or panels not yet joined by edges/stitches),
  //    provided they are close enough (< 0.8 m) to belong to the same form rather than two separate mannequins.
  for (let a = 0; a < comps.length; a++) {
    const ca = comps[a];
    if (matched.has(ca.id)) continue;
    for (let b = a + 1; b < comps.length; b++) {
      const cb = comps[b];
      if (matched.has(cb.id)) continue;
      if (ca.pts.length !== cb.pts.length || !alike(ca.sumW, cb.sumW)) continue;
      if (
        Math.abs(ca.minY - cb.minY) > 1e-6 || Math.abs(ca.maxY - cb.maxY) > 1e-6 ||
        Math.abs(ca.minZ - cb.minZ) > 1e-6 || Math.abs(ca.maxZ - cb.maxZ) > 1e-6 ||
        Math.abs((ca.maxX - ca.minX) - (cb.maxX - cb.minX)) > 1e-6 ||
        Math.abs((ca.minX + cb.maxX) - (ca.maxX + cb.minX)) > 1e-6
      ) continue;
      const cxa = 0.5 * (ca.minX + ca.maxX), cxb = 0.5 * (cb.minX + cb.maxX);
      if (Math.abs(cxa - cxb) > 0.8) continue;
      const cxPair = 0.25 * (ca.minX + ca.maxX + cb.minX + cb.maxX);
      if (tryMatchGroup([...ca.pts, ...cb.pts], [ca.id, cb.id], cxPair, true)) {
        matched.add(ca.id);
        matched.add(cb.id);
        break;
      }
    }
  }

  // 2. Self-symmetric connected components (e.g. any garment stitched across its midline, at any form X).
  for (const c of comps) {
    if (matched.has(c.id)) continue;
    const cx = 0.5 * (c.minX + c.maxX);
    if (tryMatchGroup(c.pts, [c.id], cx, false)) {
      matched.add(c.id);
    }
  }

  const list: number[] = [];
  const centres: number[] = [];
  for (let i = 0; i < n; i++) {
    if (mirror[i] >= i) {
      list.push(i);
      centres.push(particleCx[i]);
    }
  }
  return list.length ? { mirror, list: Int32Array.from(list), centreX: Float64Array.from(centres) } : null;
}

/** Each pair held to mirror-image positions across its component's symmetry plane `x = centreX[k]`. */
export function holdMirrored(m: MirrorCloth, ...arrays: Float64Array[]) {
  const { mirror, list, centreX } = m;
  for (const a of arrays) {
    for (let k = 0; k < list.length; k++) {
      const i = list[k], j = mirror[i], cx = centreX[k], ia = 3 * i, ja = 3 * j;
      if (i === j) { a[ia] = cx; continue; }
      const px = (a[ia] - a[ja]) / 2, py = (a[ia + 1] + a[ja + 1]) / 2, pz = (a[ia + 2] + a[ja + 2]) / 2;
      a[ia] = cx + px; a[ia + 1] = py; a[ia + 2] = pz;
      a[ja] = cx - px; a[ja + 1] = py; a[ja + 2] = pz;
    }
  }
}

/** Each pair's velocities held to mirror images (`vx = 0` on the symmetry plane, `±vx` off it). */
export function holdMirroredVel(m: MirrorCloth, ...arrays: Float64Array[]) {
  const { mirror, list } = m;
  for (const a of arrays) {
    for (let k = 0; k < list.length; k++) {
      const i = list[k], j = mirror[i], ia = 3 * i, ja = 3 * j;
      if (i === j) { a[ia] = 0; continue; }
      const vx = (a[ia] - a[ja]) / 2, vy = (a[ia + 1] + a[ja + 1]) / 2, vz = (a[ia + 2] + a[ja + 2]) / 2;
      a[ia] = vx; a[ia + 1] = vy; a[ia + 2] = vz;
      a[ja] = -vx; a[ja + 1] = vy; a[ja + 2] = vz;
    }
  }
}
