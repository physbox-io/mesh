/**
 * The colliders as the GPU's body contact reads them (clothContactWgsl):
 * each shape's constants once, every mesh's distance grid in one buffer,
 * and each step the poses (into the collider's frame, its world matrix,
 * how far it moved this step) and world boxes, as ClothSim's setPoses
 * leaves them in its ContactArrays.
 *
 * Shape record (SHAPE_WORDS words, `Shape` in the WGSL):
 *   kind, grid offset, grid dims x y z, pad x3   a: vec4f   b: vec4f   mu, pad x3
 * a/b by kind: sphere a.x = r; capsule, cylinder a.xyz, b.xyz the ends, b.w = r; box a.xyz half;
 * ellipsoid a.xyz radii; sdf a.xyz grid min, a.w cell.
 * Pose record (POSE_WORDS floats, `Pose`): inv, world, delta (3 mat4, column-major), box lo (w: posed?), box hi.
 *
 * Pure data, no WebGPU.
 */

import type { Collider } from '../clothColliders';
import type { ContactArrays } from '../clothKernels';
import type { SdfGrid } from '../clothShapes';

export const SHAPE_WORDS = 20;
export const POSE_WORDS = 56;
export const SHAPE_KIND = { sphere: 0, capsule: 1, cylinder: 2, box: 3, ellipsoid: 4, plane: 5, sdf: 6 } as const;

export interface GpuColliders {
  count: number;
  shapes: ArrayBuffer;
  /** Every mesh's grid, one after another (a grid shared by colliders is stored once). */
  grids: Float32Array;
}

export function packColliders(colliders: Collider[]): GpuColliders {
  const shapes = new ArrayBuffer(4 * SHAPE_WORDS * Math.max(1, colliders.length)), U = new Uint32Array(shapes), F = new Float32Array(shapes);
  const gridAt = new Map<SdfGrid, number>(), grids: Float32Array[] = [];
  let gridWords = 0;
  colliders.forEach((c, i) => {
    const o = SHAPE_WORDS * i, s = c.shape;
    U[o] = SHAPE_KIND[s.kind];
    const a = o + 8, b = o + 12;
    switch (s.kind) {
      case 'sphere': F[a] = s.r; break;
      case 'capsule': case 'cylinder':
        F[a] = s.a[0]; F[a + 1] = s.a[1]; F[a + 2] = s.a[2]; F[b] = s.b[0]; F[b + 1] = s.b[1]; F[b + 2] = s.b[2]; F[b + 3] = s.r; break;
      case 'box': F[a] = s.half[0]; F[a + 1] = s.half[1]; F[a + 2] = s.half[2]; break;
      case 'ellipsoid': F[a] = s.r[0]; F[a + 1] = s.r[1]; F[a + 2] = s.r[2]; break;
      case 'plane': break;
      case 'sdf': {
        const g = s.grid;
        let at = gridAt.get(g);
        if (at === undefined) { at = gridWords; gridAt.set(g, at); grids.push(g.d); gridWords += g.d.length; }
        U[o + 1] = at; U[o + 2] = g.dims[0]; U[o + 3] = g.dims[1]; U[o + 4] = g.dims[2];
        F[a] = g.min[0]; F[a + 1] = g.min[1]; F[a + 2] = g.min[2]; F[a + 3] = g.cell;
      }
    }
    F[o + 16] = c.friction;
  });
  const all = new Float32Array(Math.max(4, gridWords));
  let p = 0;
  for (const g of grids) { all.set(g, p); p += g.length; }
  return { count: colliders.length, shapes, grids: all };
}

/**
 * This step's poses, from the sim's contact arrays after setPoses: `moveScale`
 * is the share of the step's motion a substep takes (ClothSim.substepMoveScale).
 */
export function packPoses(S: ContactArrays, count: number, moveScale: number, out = new Float32Array(POSE_WORDS * Math.max(1, count))): Float32Array {
  for (let ci = 0; ci < count; ci++) {
    const o = POSE_WORDS * ci, m = 16 * ci;
    for (let q = 0; q < 16; q++) {
      out[o + q] = S.poseInv[m + q];
      out[o + 16 + q] = S.poseWorld[m + q];
      out[o + 32 + q] = (S.poseWorld[m + q] - S.posePrev[m + q]) * moveScale;
    }
    const b = 6 * ci;
    out[o + 48] = S.worldBox[b]; out[o + 49] = S.worldBox[b + 1]; out[o + 50] = S.worldBox[b + 2]; out[o + 51] = S.worldInit[ci] ? 1 : 0;
    out[o + 52] = S.worldBox[b + 3]; out[o + 53] = S.worldBox[b + 4]; out[o + 54] = S.worldBox[b + 5]; out[o + 55] = 0;
  }
  return out;
}
