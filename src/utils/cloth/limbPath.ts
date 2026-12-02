/**
 * The centreline of a limb: straight from its root to a joint, turning there
 * (smoothly, over a short arc) by the joint's bend, and straight on to the
 * next joint or its end. An arm turns forward at the elbow; a leg at the
 * knee, then forward at the ankle into the foot; the head runs straight up.
 * What the form's limb is lofted along and what a garment over it follows,
 * so the two agree.
 *
 * Positions by distance along the line from the root; Z-up, metres.
 */

export interface LimbPath {
  /** Root to end, along the line. */
  length: number;
  /** Distance of the (last) joint along the line. */
  jointAt: number;
  /** How far the line turns at the (last) joint, degrees. */
  bend: number;
  /** Every joint along it, root to end; the last is `jointAt`'s. */
  joints: { at: number; bend: number }[];
  /** Point on the line at distance s (straight on past either end). */
  at(s: number): number[];
  /** Unit direction of the line at distance s. */
  tangent(s: number): number[];
  /** Turns a vector square to the line at s0 into the same vector at s1 (the line's own frame). */
  carry(v: number[], s0: number, s1: number): number[];
  /** The nearest point on the line between 0 and `upTo` (default the whole length). */
  closest(p: number[], upTo?: number): { s: number; p: number[] };
  /**
   * Where a point near the line would be with the joints straight: the same
   * distance along it and the same offset from it, the line run straight on
   * from its root. How a garment over a bent limb is cut.
   */
  straighten(p: number[]): number[];
  /** The same, for a point known to be at distance s along the line and offset `v` from it. */
  straightAt(s: number, v: number[]): number[];
  /**
   * The same line turning on a wider radius at every joint (one for all, or
   * one per joint): what a tube
   * round the limb wider than a joint's own turn follows (the inside of a
   * sleeve's bend would otherwise fold through itself).
   */
  refillet(radius: number | number[]): LimbPath;
  /** The same line turning sharp at every joint (each corner where its two straight lines meet): what each segment of it is, rigid. */
  sharpened(): LimbPath;
}

const STEP = 0.005;

/** A joint along a line: where (distance from the root), which way it turns (unit, square to the line coming in), how far in degrees, and on what radius. */
export interface PathJoint { at: number; forward: number[]; bend: number; fillet: number }

/**
 * `origin` the root, `dir` the direction to the joint, `forward` the way the
 * line turns there (square to `dir`), `bend` in degrees, the joint at
 * `upper` along it, `fillet` the radius the line turns on.
 */
export function makeLimbPath(origin: number[], dir: number[], forward: number[], upper: number, length: number, bend: number, fillet: number): LimbPath {
  return makeJointedPath(origin, dir, [{ at: upper, forward, bend, fillet }], length);
}

/**
 * A line through its joints in turn (a leg through the knee and the ankle),
 * each turning the line coming into it toward its own `forward`.
 */
export function makeJointedPath(origin: number[], dir: number[], joints: PathJoint[], length: number): LimbPath {
  // Each joint: the line coming in, the way it turns, by how much, and where
  // its arc starts. The turn is a circular arc tangent to both lines, meeting
  // each a tangent length from the joint; s stays the distance along the
  // lines, so over the arc (shorter than the two tangents it replaces) the
  // point moves slower. An arc of its own length centred on the joint left
  // the line past it off the next line: a foot 1.7 cm lower than meant.
  // A turn starts no sooner than the line does, or the last turn ends: its
  // radius is drawn in to fit.
  const J: { d: number[]; f: number[]; b: number; tl: number; arc: number; s0: number }[] = [];
  let d = dir, free = 0;
  for (const jt of joints) {
    const b = (jt.bend * Math.PI) / 180, half = Math.tan(b / 2), din = d, f = jt.forward;
    const fillet = half > 1e-9 ? Math.min(jt.fillet, Math.max(0, jt.at - free) / half) : jt.fillet;
    const tl = fillet * half;
    J.push({ d: din, f, b, tl, arc: fillet * b, s0: jt.at - tl });
    free = jt.at + tl;
    d = [0, 1, 2].map((k) => din[k] * Math.cos(b) + f[k] * Math.sin(b));
  }
  const last = J.length - 1;
  const ox = origin[0], oy = origin[1], oz = origin[2];
  const dx0 = dir[0], dy0 = dir[1], dz0 = dir[2];
  const invStep = 1 / STEP;
  // Which joint's turn the line is in or past at s (the first, before any).
  const jointOf = (s: number) => { let j = 0; for (let i = 1; i <= last; i++) if (s >= J[i].s0) j = i; return j; };
  // How far the line has turned at s through joint j, 0..b.
  const turnAt = (j: number, s: number) => {
    const q = J[j];
    if (q.b <= 1e-9) return 0;
    const u = (s - q.s0) / (2 * q.tl > 1e-9 ? 2 * q.tl : 1e-9);
    return u <= 0 ? 0 : u >= 1 ? q.b : q.b * u;
  };
  const speed = (s: number) => { for (let i = 0; i <= last; i++) { const q = J[i]; if (q.b > 1e-9 && s > q.s0 && s < q.s0 + 2 * q.tl) return q.arc / (2 * q.tl); } return 1; };
  const dirAt = (j: number, a: number) => {
    const q = J[j], ca = Math.cos(a), sa = Math.sin(a);
    return [q.d[0] * ca + q.f[0] * sa, q.d[1] * ca + q.f[1] * sa, q.d[2] * ca + q.f[2] * sa];
  };
  const tangent = (s: number) => { const j = jointOf(s); return dirAt(j, turnAt(j, s)); };
  // The line sampled, integrating its direction.
  const n = Math.ceil((length + 0.4) / STEP) + 1;
  const ptsFlat = new Float64Array(n * 3);
  ptsFlat[0] = ox; ptsFlat[1] = oy; ptsFlat[2] = oz;
  for (let i = 1; i < n; i++) {
    const sm = (i - 0.5) * STEP, t = tangent(sm), v = speed(sm) * STEP;
    const pOff = (i - 1) * 3, cOff = i * 3;
    ptsFlat[cOff] = ptsFlat[pOff] + t[0] * v;
    ptsFlat[cOff + 1] = ptsFlat[pOff + 1] + t[1] * v;
    ptsFlat[cOff + 2] = ptsFlat[pOff + 2] + t[2] * v;
  }
  const endDir = dirAt(last, J[last].b);
  const endS = (n - 1) * STEP;
  const endOff = (n - 1) * 3;
  // Block AABBs (16 samples per block) for exact branch-and-bound in closest().
  const BLOCK = 16;
  const nBlocks = Math.ceil(n / BLOCK);
  const blockBox = new Float64Array(nBlocks * 6);
  for (let b = 0; b < nBlocks; b++) {
    const i0 = b * BLOCK, i1 = Math.min(n - 1, i0 + BLOCK - 1);
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = i0, o = i0 * 3; i <= i1; i++, o += 3) {
      const x = ptsFlat[o], y = ptsFlat[o + 1], z = ptsFlat[o + 2];
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
    const bo = b * 6;
    blockBox[bo] = x0; blockBox[bo + 1] = y0; blockBox[bo + 2] = z0;
    blockBox[bo + 3] = x1; blockBox[bo + 4] = y1; blockBox[bo + 5] = z1;
  }
  let lastBest = 0;
  // Each joint's axis (unit: its line in and its forward are unit and square).
  const axes = J.map((q) => [q.d[1] * q.f[2] - q.d[2] * q.f[1], q.d[2] * q.f[0] - q.d[0] * q.f[2], q.d[0] * q.f[1] - q.d[1] * q.f[0]]);
  const rotate = (v: number[], a: number, axis: number[]) => {
    if (a === 0) return [v[0], v[1], v[2]];
    // Rodrigues, about `axis`.
    const c = Math.cos(a), sn = Math.sin(a), omc = 1 - c;
    const vx = v[0], vy = v[1], vz = v[2];
    const ax = axis[0], ay = axis[1], az = axis[2];
    const dv = (ax * vx + ay * vy + az * vz) * omc;
    const xx = ay * vz - az * vy, xy = az * vx - ax * vz, xz = ax * vy - ay * vx;
    return [vx * c + xx * sn + ax * dv, vy * c + xy * sn + ay * dv, vz * c + xz * sn + az * dv];
  };
  // Back through each joint's turn at s0, then on through each one's at s1.
  const carry = (v: number[], s0: number, s1: number) => {
    if (!last) return rotate(v, turnAt(0, s1) - turnAt(0, s0), axes[0]);
    let r = v;
    for (let j = last; j >= 0; j--) r = rotate(r, -turnAt(j, s0), axes[j]);
    for (let j = 0; j <= last; j++) r = rotate(r, turnAt(j, s1), axes[j]);
    return r;
  };
  const at = (s: number) => {
    if (s <= 0) return [ox + dx0 * s, oy + dy0 * s, oz + dz0 * s];
    const f = s * invStep, i = Math.floor(f);
    if (i >= n - 1) {
      const ds = s - endS;
      return [ptsFlat[endOff] + endDir[0] * ds, ptsFlat[endOff + 1] + endDir[1] * ds, ptsFlat[endOff + 2] + endDir[2] * ds];
    }
    const u = f - i, o = i * 3;
    const a0 = ptsFlat[o], a1 = ptsFlat[o + 1], a2 = ptsFlat[o + 2];
    return [a0 + (ptsFlat[o + 3] - a0) * u, a1 + (ptsFlat[o + 4] - a1) * u, a2 + (ptsFlat[o + 5] - a2) * u];
  };
  return {
    refillet: (radius) => makeJointedPath(origin, dir, joints.map((jt, i) => ({ ...jt, fillet: Math.max(jt.fillet, typeof radius === 'number' ? radius : radius[i] ?? 0) })), length),
    sharpened: () => makeJointedPath(origin, dir, joints.map((jt) => ({ ...jt, fillet: 0 })), length),
    length,
    jointAt: joints[last].at,
    bend: joints[last].bend,
    joints: joints.map((jt) => ({ at: jt.at, bend: jt.bend })),
    at,
    tangent,
    carry,
    straighten(p) {
      const { s, p: c } = this.closest(p, length + 0.3);
      return this.straightAt(s, [p[0] - c[0], p[1] - c[1], p[2] - c[2]]);
    },
    straightAt(s, v) {
      const r = carry(v, s, 0);
      return [ox + dx0 * s + r[0], oy + dy0 * s + r[1], oz + dz0 * s + r[2]];
    },
    closest(p, upTo = length) {
      const px = p[0], py = p[1], pz = p[2];
      let maxLoop = Math.min(n - 1, Math.floor(upTo * invStep));
      while (maxLoop + 1 < n && (maxLoop + 1) * STEP <= upTo) maxLoop++;
      // Seed best from lastBest (clamped) for tight initial bound via spatial coherence.
      let best = lastBest <= maxLoop ? lastBest : maxLoop;
      const sOff = best * 3;
      const sdx = ptsFlat[sOff] - px, sdy = ptsFlat[sOff + 1] - py, sdz = ptsFlat[sOff + 2] - pz;
      let bd = sdx * sdx + sdy * sdy + sdz * sdz;
      const maxBlock = (maxLoop / BLOCK) | 0;
      for (let b = 0, bo = 0; b <= maxBlock; b++, bo += 6) {
        const bx = px < blockBox[bo] ? blockBox[bo] - px : px > blockBox[bo + 3] ? px - blockBox[bo + 3] : 0;
        const by = py < blockBox[bo + 1] ? blockBox[bo + 1] - py : py > blockBox[bo + 4] ? py - blockBox[bo + 4] : 0;
        const bz = pz < blockBox[bo + 2] ? blockBox[bo + 2] - pz : pz > blockBox[bo + 5] ? pz - blockBox[bo + 5] : 0;
        if (bx * bx + by * by + bz * bz > bd) continue;
        const i0 = b * BLOCK, i1 = i0 + BLOCK - 1 < maxLoop ? i0 + BLOCK - 1 : maxLoop;
        for (let i = i0, o = i0 * 3; i <= i1; i++, o += 3) {
          const dx = ptsFlat[o] - px, dy = ptsFlat[o + 1] - py, dz = ptsFlat[o + 2] - pz;
          const d = dx * dx + dy * dy + dz * dz;
          if (d < bd || (d === bd && i < best)) { bd = d; best = i; }
        }
      }
      lastBest = best;
      // Before the root, on along its straight line.
      if (best === 0) {
        const s = Math.min(0, (px - ox) * dx0 + (py - oy) * dy0 + (pz - oz) * dz0);
        if (s < 0) return { s, p: [ox + dx0 * s, oy + dy0 * s, oz + dz0 * s] };
      }
      const maxI = Math.min(n - 1, Math.floor(upTo * invStep));
      const bOff = best * 3;
      let bestS = best * STEP;
      let bestPx = ptsFlat[bOff], bestPy = ptsFlat[bOff + 1], bestPz = ptsFlat[bOff + 2];
      for (let step = 0; step < 2; step++) {
        const i = step === 0 ? best - 1 : best;
        if (i < 0 || i >= maxI) continue;
        const o = i * 3;
        const ax = ptsFlat[o], ay = ptsFlat[o + 1], az = ptsFlat[o + 2];
        const ux = ptsFlat[o + 3] - ax, uy = ptsFlat[o + 4] - ay, uz = ptsFlat[o + 5] - az;
        const l2 = ux * ux + uy * uy + uz * uz;
        if (l2 < 1e-16) continue;
        let t = ((px - ax) * ux + (py - ay) * uy + (pz - az) * uz) / l2;
        if (t < 0) t = 0; else if (t > 1) t = 1;
        const qx = ax + t * ux, qy = ay + t * uy, qz = az + t * uz;
        const dx = qx - px, dy = qy - py, dz = qz - pz;
        const d = dx * dx + dy * dy + dz * dz;
        if (d < bd) {
          bd = d;
          const s = (i + t) * STEP;
          bestS = s < upTo ? s : upTo;
          bestPx = qx; bestPy = qy; bestPz = qz;
        }
      }
      return { s: bestS, p: [bestPx, bestPy, bestPz] };
    },
  };
}
