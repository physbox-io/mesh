/**
 * Collider shapes and their distances, in their own frame: the exact
 * primitives and a mesh's signed-distance grid. Free of the scene and of
 * three.js, so the cloth solver's helper threads (clothPool) carry only
 * this; how a scene's geoms become colliders is clothColliders.
 */

export type ColliderShape =
  | { kind: 'sphere'; r: number }
  | { kind: 'capsule'; a: number[]; b: number[]; r: number }
  | { kind: 'cylinder'; a: number[]; b: number[]; r: number }
  | { kind: 'box'; half: number[] }
  | { kind: 'ellipsoid'; r: number[] }
  | { kind: 'plane' }
  | { kind: 'sdf'; grid: SdfGrid };

/** Signed distance and outward normal at a point in the collider's own frame. */
export interface Contact { d: number; n: [number, number, number] }
export interface ContactOut { d: number; nx: number; ny: number; nz: number }

// ---------------------------------------------------------------------------
// Signed-distance grids for meshes.

export class SdfGrid {
  readonly min: number[];
  readonly cell: number;
  readonly dims: [number, number, number];
  readonly d: Float32Array;
  constructor(min: number[], cell: number, dims: [number, number, number], d: Float32Array) {
    this.min = min; this.cell = cell; this.dims = dims; this.d = d;
  }
  private at(i: number, j: number, k: number): number {
    const [nx, ny, nz] = this.dims;
    i = Math.min(nx - 1, Math.max(0, i)); j = Math.min(ny - 1, Math.max(0, j)); k = Math.min(nz - 1, Math.max(0, k));
    return this.d[(k * ny + j) * nx + i];
  }
  /** Trilinear distance; NaN outside the grid. */
  value(x: number, y: number, z: number): number {
    const fx = (x - this.min[0]) / this.cell, fy = (y - this.min[1]) / this.cell, fz = (z - this.min[2]) / this.cell;
    const [nx, ny, nz] = this.dims;
    if (fx < 0 || fy < 0 || fz < 0 || fx > nx - 1 || fy > ny - 1 || fz > nz - 1) return NaN;
    const i = Math.floor(fx), j = Math.floor(fy), k = Math.floor(fz), u = fx - i, v = fy - j, w = fz - k;
    const c00 = this.at(i, j, k) * (1 - u) + this.at(i + 1, j, k) * u;
    const c10 = this.at(i, j + 1, k) * (1 - u) + this.at(i + 1, j + 1, k) * u;
    const c01 = this.at(i, j, k + 1) * (1 - u) + this.at(i + 1, j, k + 1) * u;
    const c11 = this.at(i, j + 1, k + 1) * (1 - u) + this.at(i + 1, j + 1, k + 1) * u;
    return (c00 * (1 - v) + c10 * v) * (1 - w) + (c01 * (1 - v) + c11 * v) * w;
  }
  /** Zero-allocation distance and outward normal into `out`; false outside the grid or at an unresolved interior point. */
  queryInto(x: number, y: number, z: number, out: ContactOut): boolean {
    const fx = (x - this.min[0]) / this.cell, fy = (y - this.min[1]) / this.cell, fz = (z - this.min[2]) / this.cell;
    const [nx, ny, nz] = this.dims;
    if (fx < 0 || fy < 0 || fz < 0 || fx >= nx - 1 || fy >= ny - 1 || fz >= nz - 1) return false;
    const i = Math.floor(fx), j = Math.floor(fy), k = Math.floor(fz), u = fx - i, v = fy - j, w = fz - k;
    const d = this.d, o = (k * ny + j) * nx + i, sy = nx, sz = nx * ny;
    const c000 = d[o], c100 = d[o + 1], c010 = d[o + sy], c110 = d[o + sy + 1];
    const c001 = d[o + sz], c101 = d[o + sz + 1], c011 = d[o + sz + sy], c111 = d[o + sz + sy + 1];
    const x00 = c000 + (c100 - c000) * u, x10 = c010 + (c110 - c010) * u, x01 = c001 + (c101 - c001) * u, x11 = c011 + (c111 - c011) * u;
    const y0 = x00 + (x10 - x00) * v, y1 = x01 + (x11 - x01) * v;
    const dist = y0 + (y1 - y0) * w;
    // Partial derivatives of the trilinear blend.
    const gx = ((c100 - c000) * (1 - v) + (c110 - c010) * v) * (1 - w) + ((c101 - c001) * (1 - v) + (c111 - c011) * v) * w;
    const gy = (x10 - x00) * (1 - w) + (x11 - x01) * w;
    const gz = y1 - y0;
    const l = Math.sqrt(gx * gx + gy * gy + gz * gz);
    if (!(l > 1e-12)) {
      if (dist > 0) { out.d = dist; out.nx = 0; out.ny = 0; out.nz = 1; return true; }
      // Deep interior local minimum where 8 surrounding nodes share the maximum inward BFS depth: push outward from grid centre.
      const cx = this.min[0] + 0.5 * (nx - 1) * this.cell, cy = this.min[1] + 0.5 * (ny - 1) * this.cell, cz = this.min[2] + 0.5 * (nz - 1) * this.cell;
      const rx = x - cx, ry = y - cy, rz = z - cz, rl = Math.hypot(rx, ry, rz);
      out.d = dist;
      if (rl > 1e-12) { out.nx = rx / rl; out.ny = ry / rl; out.nz = rz / rl; }
      else { out.nx = 0; out.ny = 0; out.nz = 1; }
      return true;
    }
    out.d = dist; out.nx = gx / l; out.ny = gy / l; out.nz = gz / l;
    return true;
  }
  private slope = -1;
  /**
   * Most the trilinear distance can change per metre moved, anywhere on the
   * grid: within a cell each partial derivative is a blend of that axis's
   * cell-edge differences, so the gradient is at most the largest of each,
   * over the cell, together.
   */
  lipschitz(): number {
    if (this.slope >= 0) return this.slope;
    const [nx, ny, nz] = this.dims, d = this.d, sy = nx, sz = nx * ny;
    let mx = 0, my = 0, mz = 0;
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) {
      const o = k * sz + j * sy;
      for (let i = 0; i < nx; i++) {
        const v = d[o + i];
        if (i + 1 < nx) { const e = Math.abs(d[o + i + 1] - v); if (e > mx) mx = e; }
        if (j + 1 < ny) { const e = Math.abs(d[o + i + sy] - v); if (e > my) my = e; }
        if (k + 1 < nz) { const e = Math.abs(d[o + i + sz] - v); if (e > mz) mz = e; }
      }
    }
    this.slope = Math.sqrt(mx * mx + my * my + mz * mz) / this.cell;
    return this.slope;
  }
  /** Distance and outward normal from one read of the eight surrounding cells (trilinear and its gradient). */
  query(x: number, y: number, z: number): Contact | null {
    const tmp: ContactOut = { d: 0, nx: 0, ny: 0, nz: 0 };
    return this.queryInto(x, y, z, tmp) ? { d: tmp.d, n: [tmp.nx, tmp.ny, tmp.nz] } : null;
  }
}

// ---------------------------------------------------------------------------
// Primitives, in their own frame.

export function primitiveInto(shape: ColliderShape, x: number, y: number, z: number, out: ContactOut): boolean {
  switch (shape.kind) {
    case 'sphere': {
      const l = Math.sqrt(x * x + y * y + z * z);
      if (l < 1e-12) { out.d = -shape.r; out.nx = 0; out.ny = 0; out.nz = 1; return true; }
      out.d = l - shape.r; out.nx = x / l; out.ny = y / l; out.nz = z / l;
      return true;
    }
    case 'plane':
      out.d = z; out.nx = 0; out.ny = 0; out.nz = 1;
      return true;
    case 'capsule': {
      const { a, b, r } = shape;
      const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
      const L2 = abx * abx + aby * aby + abz * abz || 1e-12;
      const t = Math.min(1, Math.max(0, ((x - a[0]) * abx + (y - a[1]) * aby + (z - a[2]) * abz) / L2));
      const vx = x - (a[0] + abx * t), vy = y - (a[1] + aby * t), vz = z - (a[2] + abz * t);
      const l = Math.sqrt(vx * vx + vy * vy + vz * vz);
      out.d = l - r;
      if (l > 1e-12) { out.nx = vx / l; out.ny = vy / l; out.nz = vz / l; }
      else perpendicularInto(abx, aby, abz, out);
      return true;
    }
    case 'cylinder': {
      // Exact distance to a capped cylinder: the radial and axial excesses,
      // inside the larger of them, outside their length (to the nearest rim
      // point where both are positive).
      const { a, b, r } = shape;
      const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
      const L = Math.sqrt(abx * abx + aby * aby + abz * abz) || 1e-12;
      const ux = abx / L, uy = aby / L, uz = abz / L;
      const t = (x - a[0]) * ux + (y - a[1]) * uy + (z - a[2]) * uz;
      const rx = x - a[0] - ux * t, ry = y - a[1] - uy * t, rz = z - a[2] - uz * t;
      const rl = Math.sqrt(rx * rx + ry * ry + rz * rz);
      const sgn = t < L / 2 ? -1 : 1;
      const dAx = sgn < 0 ? -t : t - L, dR = rl - r;
      if (rl > 1e-12) { out.nx = rx / rl; out.ny = ry / rl; out.nz = rz / rl; }
      else perpendicularInto(ux, uy, uz, out);
      if (dAx > 0 && dR > 0) {
        const d = Math.sqrt(dAx * dAx + dR * dR);
        out.d = d;
        out.nx = (out.nx * dR + ux * sgn * dAx) / d; out.ny = (out.ny * dR + uy * sgn * dAx) / d; out.nz = (out.nz * dR + uz * sgn * dAx) / d;
      } else if (dAx > dR) {
        out.d = dAx; out.nx = ux * sgn; out.ny = uy * sgn; out.nz = uz * sgn;
      } else {
        out.d = dR;
      }
      return true;
    }
    case 'box': {
      const h = shape.half;
      const q0 = Math.abs(x) - h[0], q1 = Math.abs(y) - h[1], q2 = Math.abs(z) - h[2];
      const o0 = Math.max(q0, 0), o1 = Math.max(q1, 0), o2 = Math.max(q2, 0);
      const ol = Math.sqrt(o0 * o0 + o1 * o1 + o2 * o2);
      if (ol > 0) {
        out.d = ol; out.nx = (Math.sign(x) * o0) / ol; out.ny = (Math.sign(y) * o1) / ol; out.nz = (Math.sign(z) * o2) / ol;
        return true;
      }
      if (q0 >= q1 && q0 >= q2) { out.d = q0; out.nx = Math.sign(x) || 1; out.ny = 0; out.nz = 0; }
      else if (q1 >= q2) { out.d = q1; out.nx = 0; out.ny = Math.sign(y) || 1; out.nz = 0; }
      else { out.d = q2; out.nx = 0; out.ny = 0; out.nz = Math.sign(z) || 1; }
      return true;
    }
    case 'ellipsoid': {
      // Inigo Quilez's bound, with the gradient of the scaled sphere.
      const rx = Math.max(1e-9, shape.r[0]), ry = Math.max(1e-9, shape.r[1]), rz = Math.max(1e-9, shape.r[2]);
      const ux = x / rx, uy = y / ry, uz = z / rz;
      const k0 = Math.sqrt(ux * ux + uy * uy + uz * uz);
      if (k0 < 1e-9) {
        const minR = Math.min(rx, ry, rz);
        out.d = -minR;
        out.nx = rx === minR ? 1 : 0; out.ny = rx !== minR && ry === minR ? 1 : 0; out.nz = rx !== minR && ry !== minR ? 1 : 0;
        return true;
      }
      const gx = x / (rx * rx), gy = y / (ry * ry), gz = z / (rz * rz);
      const gl = Math.sqrt(gx * gx + gy * gy + gz * gz) || 1e-12;
      out.d = (k0 * (k0 - 1)) / gl;
      out.nx = gx / gl; out.ny = gy / gl; out.nz = gz / gl;
      return true;
    }
    case 'sdf':
      return shape.grid.queryInto(x, y, z, out);
  }
}

/** A unit vector perpendicular to (ax, ay, az), into out's normal. */
function perpendicularInto(ax: number, ay: number, az: number, out: ContactOut) {
  // Cross with whichever world axis the vector is least along.
  const fx = Math.abs(ax), fy = Math.abs(ay), fz = Math.abs(az);
  let px: number, py: number, pz: number;
  if (fx <= fy && fx <= fz) { px = 0; py = az; pz = -ay; }
  else if (fy <= fz) { px = -az; py = 0; pz = ax; }
  else { px = ay; py = -ax; pz = 0; }
  const l = Math.sqrt(px * px + py * py + pz * pz) || 1;
  out.nx = px / l; out.ny = py / l; out.nz = pz / l;
}
