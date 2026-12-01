/**
 * Boards: pieces stiff enough to keep their shape (a cap's peak, a plastic
 * stiffener), held rigid in their plane by lattice shape matching (Rivers &
 * James, "FastLSM", 2007). Each point's neighbourhood (the ring of its
 * triangles), and the whole board, are matched to the flat pattern by the
 * best rotation, and each point goes to the average of where they put it.
 * Points held by something else (tacked where the board is sewn on) are
 * moved with what holds them: the board far stiffer than the cloth it is
 * sewn to, the seam's cloth follows it (seams()). Moved alone, the tacks
 * pulled them back and it went unstable; matched to and never moved, the
 * board's sewn edge went wherever the soft cloth took it, and a cap's band,
 * a millimetre uneven, kinked its peak's corner (minAdjDot 0.57).
 *
 * Why: the solver passes over the cloth a few times a step, point to point,
 * which holds a soft cloth but not a board. A peak sewn level to a cap's band
 * swung down 55 deg as a cone, its outer edge crushed a fifth shorter, however
 * stiff its material was set (a hundred times stiffer changed nothing): each
 * pass undid only a row's worth of what its weight did. Matched as a whole
 * and in small neighbourhoods each substep, it keeps its flat shape: a board
 * here rests flat as cut, or as it is set in a curve (a pre-curved peak).
 *
 * Pure: positions in, positions out.
 */

/** A board as the model hands it over: its particles, its shape at rest (metres: its flat pattern, or 3D where it is set in a curve), its triangles (local). */
export interface Board {
  particles: number[];
  rest: number[][];
  tris: number[];
  /** Points held by something else (tacked where it is sewn on): matched to, not moved. */
  held?: number[];
}

/** Bending stiffness (E t^3 / 12, N m) from which a piece is a board: a peak's board is ~0.3, a buckram crown ~0.01. */
export const BOARD_STIFFNESS = 0.05;

/** Each point's neighbourhood: this many rings of triangles round it. */
const RINGS = 1;

interface Cluster { ids: Int32Array; /** Rest offsets from its centre, 3 per point. */ rest: Float64Array; /** Its rest shape is flat (z 0 throughout): its third axis made square to the other two. */ flat: boolean; /** Blend weight of this cluster when averaging goals (higher for the whole-board cluster). */ blend: number; /** Index of this board's whole-piece cluster, for cold-start orientation seeding. */ root: number; /** Whether `q` has been converged at least once from the 3D pose. */ warm: boolean; weight?: Float64Array; /** Its last rotation, a unit quaternion (w, x, y, z): where the next fit starts. */ q: Float64Array }

export class BoardShapes {
  private clusters: Cluster[] = [];
  private goal: Float64Array;
  private count: Float64Array;
  private members: Int32Array;
  private held: Uint8Array;
  private A = new Float64Array(9);
  private R = new Float64Array(9);
  /** Each held point's tacks into cloth: [host a, b, c] and their weights (seams()). */
  private seamOf = new Map<number, { tri: number[]; bary: number[] }[]>();
  private carry: Float64Array | null = null;
  private carryW: Float64Array | null = null;
  private carried: number[] = [];

  constructor(boards: Board[], n: number) {
    const members = new Set<number>();
    this.held = new Uint8Array(n);
    for (const b of boards) {
      for (const h of b.held ?? []) this.held[b.particles[h]] = 1;
      const m = b.particles.length, nbr: Set<number>[] = Array.from({ length: m }, () => new Set<number>());
      for (let t = 0; t < b.tris.length; t += 3) for (let e = 0; e < 3; e++) for (let f = 0; f < 3; f++) if (e !== f) nbr[b.tris[t + e]].add(b.tris[t + f]);
      // The whole board as one, too: rigid across it at once (by small
      // neighbourhoods alone its weight still swung it down, a little each
      // pass; by the whole alone, as much as with nothing).
      // Given dominant blend weight (~75% vs ~25% across ~7 local 1-ring clusters)
      // so board stiffness stays independent of mesh valence/refinement.
      const flat = b.rest.every((q) => !q[2]);
      const restOf = (ids: number[]) => {
        const c = [0, 1, 2].map((k) => ids.reduce((acc, j) => acc + (b.rest[j][k] ?? 0), 0) / ids.length), rest = new Float64Array(3 * ids.length);
        ids.forEach((j, k) => { for (let d = 0; d < 3; d++) rest[3 * k + d] = (b.rest[j][d] ?? 0) - c[d]; });
        return rest;
      };
      let root = -1;
      if (m >= 3) {
        root = this.clusters.length;
        this.clusters.push({ ids: Int32Array.from(b.particles), rest: restOf(b.particles.map((_, k) => k)), flat, blend: 21, root, warm: false, q: Float64Array.of(1, 0, 0, 0) });
      }
      for (let i = 0; i < m; i++) {
        let ring = new Set<number>([i]);
        for (let r = 0; r < RINGS; r++) { const next = new Set(ring); for (const j of ring) for (const k of nbr[j]) next.add(k); ring = next; }
        const ids = [...ring];
        if (ids.length < 3) continue;
        this.clusters.push({ ids: Int32Array.from(ids, (j) => b.particles[j]), rest: restOf(ids), flat, blend: 1, root, warm: false, q: Float64Array.of(1, 0, 0, 0) });
        for (const j of ids) members.add(b.particles[j]);
      }
    }
    this.goal = new Float64Array(3 * n);
    this.count = new Float64Array(n);
    this.members = Int32Array.from(members);
  }

  get active() { return this.clusters.length > 0; }

  /**
   * The tacks holding boards' points to cloth (point, then the host
   * triangle's three and their weights): a held point the board moves takes
   * its host's points with it, so the tack still holds and the cloth there
   * follows the board. Hosts on a board themselves are left to their own.
   */
  seams(p: ArrayLike<number>, a: ArrayLike<number>, b: ArrayLike<number>, c: ArrayLike<number>, w0: ArrayLike<number>, w1: ArrayLike<number>, w2: ArrayLike<number>) {
    const onBoard = new Uint8Array(this.held.length);
    for (const cl of this.clusters) for (const i of cl.ids) onBoard[i] = 1;
    this.seamOf.clear();
    for (let k = 0; k < p.length; k++) {
      if (!this.held[p[k]]) continue;
      const tri = [a[k], b[k], c[k]];
      if (tri.some((v) => onBoard[v])) continue;
      (this.seamOf.get(p[k]) ?? this.seamOf.set(p[k], []).get(p[k])!).push({ tri, bary: [w0[k], w1[k], w2[k]] });
    }
    this.carry = new Float64Array(3 * this.held.length);
    this.carryW = new Float64Array(this.held.length);
  }

  /** Snapshot cluster quaternions for state preservation across worker rebuilds. */
  quats(): Float64Array {
    const out = new Float64Array(4 * this.clusters.length);
    this.clusters.forEach((c, i) => out.set(c.q, 4 * i));
    return out;
  }

  /** Restore cluster quaternions from a snapshot. */
  restoreQuats(q: ArrayLike<number>) {
    if (q.length !== 4 * this.clusters.length) return;
    for (let i = 0; i < this.clusters.length; i++) {
      const c = this.clusters[i], cq = c.q, o = 4 * i;
      cq[0] = q[o]; cq[1] = q[o + 1]; cq[2] = q[o + 2]; cq[3] = q[o + 3];
      c.warm = true;
    }
  }

  /** Mark clusters cold so the next solve re-picks the best initial orientation from positions. */
  resetWarm() {
    for (let i = 0; i < this.clusters.length; i++) this.clusters[i].warm = false;
  }

  /** Each board's points moved to where their neighbourhoods, each turned rigidly to fit, put them (points with no weight stay). */
  solve(x: Float64Array, w: Float64Array) {
    if (!this.clusters.length) return;
    const { goal, count } = this;
    const members = this.members, A = this.A, R = this.R;
    for (let k = 0; k < members.length; k++) { const i = members[k]; goal[3 * i] = goal[3 * i + 1] = goal[3 * i + 2] = 0; count[i] = 0; }
    for (let ci = 0; ci < this.clusters.length; ci++) {
      const cluster = this.clusters[ci];
      const { ids, rest, weight, q, flat, blend, root } = cluster;
      const m = ids.length;
      const held = this.held;
      let cx = 0, cy = 0, cz = 0, ws = 0;
      for (let k = 0; k < m; k++) {
        const pt = ids[k], i = 3 * pt;
        const mw = (w[pt] > 0 ? 1 / w[pt] : 1) * (held[pt] ? 4 : 1);
        const wk = weight ? weight[k] * mw : mw;
        cx += wk * x[i]; cy += wk * x[i + 1]; cz += wk * x[i + 2]; ws += wk;
      }
      if (ws <= 0) continue;
      cx /= ws; cy /= ws; cz /= ws;
      // The flat pattern's centre weighted by the same mass weights.
      let ru = 0, rv = 0, rw = 0;
      for (let k = 0; k < m; k++) {
        const pt = ids[k], mw = (w[pt] > 0 ? 1 / w[pt] : 1) * (held[pt] ? 4 : 1);
        const wk = weight ? weight[k] * mw : mw;
        ru += wk * rest[3 * k]; rv += wk * rest[3 * k + 1]; rw += wk * rest[3 * k + 2];
      }
      ru /= ws; rv /= ws; rw /= ws;
      // A = sum w_k (x - c) r^T.
      A.fill(0);
      for (let k = 0; k < m; k++) {
        const pt = ids[k], mw = (w[pt] > 0 ? 1 / w[pt] : 1) * (held[pt] ? 4 : 1);
        const wk = weight ? weight[k] * mw : mw;
        const i = 3 * pt, dx = wk * (x[i] - cx), dy = wk * (x[i + 1] - cy), dz = wk * (x[i + 2] - cz), u = rest[3 * k] - ru, v = rest[3 * k + 1] - rv, t = rest[3 * k + 2] - rw;
        A[0] += dx * u; A[1] += dx * v; A[2] += dx * t; A[3] += dy * u; A[4] += dy * v; A[5] += dy * t; A[6] += dz * u; A[7] += dz * v; A[8] += dz * t;
      }
      if (flat) {
        // Flat at rest: the third column square to the other two, so the fit is a rotation, not a reflection.
        A[2] = A[3] * A[7] - A[6] * A[4]; A[5] = A[6] * A[1] - A[0] * A[7]; A[8] = A[0] * A[4] - A[3] * A[1];
        const s3 = Math.sqrt(Math.sqrt((A[0] * A[0] + A[3] * A[3] + A[6] * A[6]) * (A[1] * A[1] + A[4] * A[4] + A[7] * A[7])));
        const l3 = Math.sqrt(A[2] * A[2] + A[5] * A[5] + A[8] * A[8]);
        if (l3 < 1e-18 || s3 < 1e-12) continue;
        A[2] *= s3 / l3; A[5] *= s3 / l3; A[8] *= s3 / l3;
      }
      let iters = 4;
      if (!cluster.warm) {
        if (root >= 0 && root !== ci && this.clusters[root].warm) {
          q.set(this.clusters[root].q);
          iters = 12;
        } else {
          // Avoid 180-degree saddle points on cold start (e.g. a visor rotated ~180 deg around X from pattern space):
          // pick whichever Klein four-group quaternion {1, i, j, k} maximizes tr(R(q)^T A), guaranteeing <= 90 deg initial error.
          const t0 = A[0] + A[4] + A[8], tx = A[0] - A[4] - A[8], ty = -A[0] + A[4] - A[8], tz = -A[0] - A[4] + A[8];
          if (tx >= t0 && tx >= ty && tx >= tz) { q[0] = 0; q[1] = 1; q[2] = 0; q[3] = 0; }
          else if (ty >= t0 && ty >= tx && ty >= tz) { q[0] = 0; q[1] = 0; q[2] = 1; q[3] = 0; }
          else if (tz >= t0 && tz >= tx && tz >= ty) { q[0] = 0; q[1] = 0; q[2] = 0; q[3] = 1; }
          else { q[0] = 1; q[1] = 0; q[2] = 0; q[3] = 0; }
          iters = 20;
        }
        cluster.warm = true;
      }
      rotationOf(A, q, R, iters);
      for (let k = 0; k < m; k++) {
        const i = ids[k], u = rest[3 * k] - ru, v = rest[3 * k + 1] - rv, t = rest[3 * k + 2] - rw;
        goal[3 * i] += blend * (cx + R[0] * u + R[1] * v + R[2] * t);
        goal[3 * i + 1] += blend * (cy + R[3] * u + R[4] * v + R[5] * t);
        goal[3 * i + 2] += blend * (cz + R[6] * u + R[7] * v + R[8] * t);
        count[i] += blend;
      }
    }
    const { seamOf, carry, carryW, carried } = this;
    for (let k = 0; k < members.length; k++) {
      const i = members[k];
      if (!w[i] || !count[i]) continue;
      const gx = goal[3 * i] / count[i], gy = goal[3 * i + 1] / count[i], gz = goal[3 * i + 2] / count[i];
      if (this.held[i]) {
        // Sewn into cloth: moved, and its host's points by as much, each by
        // the share of it the tacks give them (none, it stays as held).
        const sm = seamOf.get(i);
        if (!sm || !carry || !carryW) continue;
        const dx = gx - x[3 * i], dy = gy - x[3 * i + 1], dz = gz - x[3 * i + 2];
        let moved = false;
        for (const { tri, bary } of sm) for (let e = 0; e < 3; e++) {
          const v = tri[e], bw = bary[e];
          if (!w[v] || bw <= 0) continue;
          if (!carryW[v]) carried.push(v);
          carry[3 * v] += bw * dx; carry[3 * v + 1] += bw * dy; carry[3 * v + 2] += bw * dz; carryW[v] += bw;
          moved = true;
        }
        if (moved) { x[3 * i] = gx; x[3 * i + 1] = gy; x[3 * i + 2] = gz; }
        continue;
      }
      x[3 * i] = gx; x[3 * i + 1] = gy; x[3 * i + 2] = gz;
    }
    if (carry && carryW) {
      for (const v of carried) {
        const f = 1 / carryW[v];
        x[3 * v] += carry[3 * v] * f; x[3 * v + 1] += carry[3 * v + 1] * f; x[3 * v + 2] += carry[3 * v + 2] * f;
        carry[3 * v] = carry[3 * v + 1] = carry[3 * v + 2] = 0; carryW[v] = 0;
      }
      carried.length = 0;
    }
  }
}

/**
 * The rotation part of a 3x3 (row-major) into R, by Mueller et al., "A Robust
 * Method to Extract the Rotational Part of Deformations" (2016): turned from
 * `q` (the last one, a quaternion, updated) a few times toward it. Warm, two
 * turns do; started afresh each time, the polar decomposition took a cluster
 * twenty and the boards half a second a simulated second.
 */
function rotationOf(A: Float64Array, q: Float64Array, R: Float64Array, iters = 4) {
  for (let it = 0; it < iters; it++) {
    const w = q[0], x = q[1], y = q[2], z = q[3];
    R[0] = 1 - 2 * (y * y + z * z); R[1] = 2 * (x * y - w * z); R[2] = 2 * (x * z + w * y);
    R[3] = 2 * (x * y + w * z); R[4] = 1 - 2 * (x * x + z * z); R[5] = 2 * (y * z - w * x);
    R[6] = 2 * (x * z - w * y); R[7] = 2 * (y * z + w * x); R[8] = 1 - 2 * (x * x + y * y);
    // Sum over columns i of R_i x A_i, over |sum R_i . A_i|.
    let ox = 0, oy = 0, oz = 0, d = 0;
    for (let c = 0; c < 3; c++) {
      const rx = R[c], ry = R[3 + c], rz = R[6 + c], ax = A[c], ay = A[3 + c], az = A[6 + c];
      ox += ry * az - rz * ay; oy += rz * ax - rx * az; oz += rx * ay - ry * ax;
      d += rx * ax + ry * ay + rz * az;
    }
    const inv = 1 / (Math.abs(d) + 1e-12);
    ox *= inv; oy *= inv; oz *= inv;
    const ang = Math.sqrt(ox * ox + oy * oy + oz * oz);
    if (ang < 1e-9) break;
    const sn = Math.sin(ang / 2) / ang, cw = Math.cos(ang / 2), ux = ox * sn, uy = oy * sn, uz = oz * sn;
    // q = turn * q
    const nw = cw * w - ux * x - uy * y - uz * z, nx = cw * x + ux * w + uy * z - uz * y, ny = cw * y - ux * z + uy * w + uz * x, nz = cw * z + ux * y - uy * x + uz * w;
    const l = Math.sqrt(nw * nw + nx * nx + ny * ny + nz * nz);
    q[0] = nw / l; q[1] = nx / l; q[2] = ny / l; q[3] = nz / l;
  }
  const w = q[0], x = q[1], y = q[2], z = q[3];
  R[0] = 1 - 2 * (y * y + z * z); R[1] = 2 * (x * y - w * z); R[2] = 2 * (x * z + w * y);
  R[3] = 2 * (x * y + w * z); R[4] = 1 - 2 * (x * x + z * z); R[5] = 2 * (y * z - w * x);
  R[6] = 2 * (x * z - w * y); R[7] = 2 * (y * z + w * x); R[8] = 1 - 2 * (x * x + y * y);
}
