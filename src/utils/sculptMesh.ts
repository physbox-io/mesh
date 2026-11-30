// ---------------------------------------------------------------------------
// Free-form sculpting
// ---------------------------------------------------------------------------
//
// Everything else in this app that makes a shape makes it from parameters: a
// primitive with a size, a boolean of primitives, a heightmap driven by an
// image. Those all share a limitation that has nothing to do with how they are
// implemented — the shape you get is the shape someone could describe. This
// file is the other kind of modelling, where the shape is whatever you pushed
// it into.
//
// The mesh is a plain indexed triangle soup with a bit of bookkeeping around
// it, and three things make it a sculpting mesh rather than a static one:
//
//   * dynamic topology. A brush that only moves existing vertices can never add
//     detail: sculpt a nose out of a coarse sphere and you get a coarse nose.
//     So the brush refines the triangles it touches down to a target edge length
//     and collapses the ones that have bunched up, and detail follows the tool
//     instead of being decided up front by a subdivision level.
//
//   * a spatial hash. Every brush step asks "which vertices are within r of this
//     point", and answering that by scanning 200 k vertices at 60 Hz is the
//     whole performance budget spent on the question rather than the answer.
//
//   * stroke-granular undo that stores what changed rather than the whole mesh.
//     A stroke that moves 300 vertices should cost 300 vertices of history, not
//     a megabyte, or the undo stack has to be kept short enough to be useless.
//
// Coordinates are Z-up metres — `SceneGeom.renderVertices` convention, matching
// utils/stlParser.ts. `toSceneGeom` emits the Y-up copy the renderer wants
// alongside it, so nothing downstream has to know a mesh was sculpted.
// ---------------------------------------------------------------------------
import { buildVertexFaces, createInwardGuard, keepFromFolding, type InwardGuard, type VertexFaces } from './sculptThickness';

export type BrushType =
  | 'draw'
  | 'clay'
  | 'crease'
  | 'inflate'
  | 'smooth'
  | 'flatten'
  | 'pinch'
  | 'grab'
  /**
   * Not a brush at all: a lasso that cuts straight through the clay. It never
   * reaches the dab code below — see utils/sculptCut.ts.
   */
  | 'scissors'
  /**
   * Not a brush either: a cutter dragged along the surface and subtracted,
   * so its groove has the cutter's own clean walls (utils/sculptCarve.ts).
   */
  | 'carve';

export interface SculptMesh {
  /** xyz per vertex, Z-up metres. Length is capacity; `vertexCount` is truth. */
  positions: Float32Array;
  vertexCount: number;
  /** Three indices per face. Length is capacity; `faceCount` is truth. */
  faces: Uint32Array;
  faceCount: number;
  /** Per-vertex normals, valid after `recomputeNormals`. */
  normals: Float32Array;
  /**
   * Bumped whenever the topology changes, so caches (adjacency, the spatial
   * hash, the render buffer) can tell "the same mesh, moved" from "a different
   * mesh" without comparing anything.
   */
  topologyRevision: number;
  /** Bumped on any change at all, including a pure move. */
  revision: number;
}

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

function grow(array: Float32Array, needed: number): Float32Array {
  if (array.length >= needed) return array;
  let size = Math.max(16, array.length);
  while (size < needed) size *= 2;
  const next = new Float32Array(size);
  next.set(array);
  return next;
}

function growU32(array: Uint32Array, needed: number): Uint32Array {
  if (array.length >= needed) return array;
  let size = Math.max(16, array.length);
  while (size < needed) size *= 2;
  const next = new Uint32Array(size);
  next.set(array);
  return next;
}

export function createSculptMesh(positions: ArrayLike<number>, faces: ArrayLike<number>): SculptMesh {
  const mesh: SculptMesh = {
    positions: Float32Array.from(positions),
    vertexCount: Math.floor(positions.length / 3),
    faces: Uint32Array.from(faces),
    faceCount: Math.floor(faces.length / 3),
    normals: new Float32Array(positions.length),
    topologyRevision: 0,
    revision: 0,
  };
  recomputeNormals(mesh);
  return mesh;
}

/** A deep copy, for snapshots and for handing a mesh across a boundary. */
export function cloneSculptMesh(mesh: SculptMesh): SculptMesh {
  return {
    positions: mesh.positions.slice(),
    vertexCount: mesh.vertexCount,
    faces: mesh.faces.slice(),
    faceCount: mesh.faceCount,
    normals: mesh.normals.slice(),
    topologyRevision: mesh.topologyRevision,
    revision: mesh.revision,
  };
}

function addVertex(mesh: SculptMesh, x: number, y: number, z: number): number {
  const i = mesh.vertexCount;
  mesh.positions = grow(mesh.positions, (i + 1) * 3);
  mesh.normals = grow(mesh.normals, (i + 1) * 3);
  mesh.positions[i * 3] = x;
  mesh.positions[i * 3 + 1] = y;
  mesh.positions[i * 3 + 2] = z;
  mesh.vertexCount = i + 1;
  return i;
}

/**
 * A subdivided icosahedron.
 *
 * The starting shape for a sculpt wants triangles of one size all over it, and
 * the icosahedron is the only platonic solid that gives you that on a sphere —
 * subdividing a UV sphere instead crowds the poles, and the crowding shows up
 * the moment a brush crosses one.
 */
export function icosphere(radius: number, subdivisions: number): SculptMesh {
  const t = (1 + Math.sqrt(5)) / 2;
  const verts: number[][] = [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0],
    [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
    [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
  ];
  let tris: number[][] = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];

  for (let s = 0; s < subdivisions; s++) {
    const midpoints = new Map<string, number>();
    const midpoint = (a: number, b: number): number => {
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      const seen = midpoints.get(key);
      if (seen !== undefined) return seen;
      const va = verts[a];
      const vb = verts[b];
      verts.push([(va[0] + vb[0]) / 2, (va[1] + vb[1]) / 2, (va[2] + vb[2]) / 2]);
      const index = verts.length - 1;
      midpoints.set(key, index);
      return index;
    };

    const next: number[][] = [];
    for (const [a, b, c] of tris) {
      const ab = midpoint(a, b);
      const bc = midpoint(b, c);
      const ca = midpoint(c, a);
      next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    tris = next;
  }

  const positions = new Float32Array(verts.length * 3);
  for (let i = 0; i < verts.length; i++) {
    const [x, y, z] = verts[i];
    const len = Math.hypot(x, y, z) || 1;
    positions[i * 3] = (x / len) * radius;
    positions[i * 3 + 1] = (y / len) * radius;
    positions[i * 3 + 2] = (z / len) * radius;
  }

  return createSculptMesh(positions, tris.flat());
}

// ---------------------------------------------------------------------------
// Normals
// ---------------------------------------------------------------------------

/**
 * Area-weighted vertex normals.
 *
 * The cross product of two triangle edges is already twice the triangle's area
 * in length, so accumulating it unnormalised weights each face by its own area
 * for free — which is what stops a fan of slivers, the thing dynamic topology
 * creates most of, from outvoting the large triangle they sit against.
 */
export function recomputeNormals(mesh: SculptMesh): void {
  const { positions, faces, faceCount, vertexCount } = mesh;
  mesh.normals = grow(mesh.normals, vertexCount * 3);
  const normals = mesh.normals;
  normals.fill(0, 0, vertexCount * 3);

  for (let f = 0; f < faceCount; f++) {
    const a = faces[f * 3] * 3;
    const b = faces[f * 3 + 1] * 3;
    const c = faces[f * 3 + 2] * 3;

    const ux = positions[b] - positions[a];
    const uy = positions[b + 1] - positions[a + 1];
    const uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a];
    const vy = positions[c + 1] - positions[a + 1];
    const vz = positions[c + 2] - positions[a + 2];

    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;

    normals[a] += nx; normals[a + 1] += ny; normals[a + 2] += nz;
    normals[b] += nx; normals[b + 1] += ny; normals[b + 2] += nz;
    normals[c] += nx; normals[c + 1] += ny; normals[c + 2] += nz;
  }

  for (let i = 0; i < vertexCount; i++) {
    const o = i * 3;
    const len = Math.hypot(normals[o], normals[o + 1], normals[o + 2]);
    if (len > 1e-30) {
      normals[o] /= len;
      normals[o + 1] /= len;
      normals[o + 2] /= len;
    } else {
      // Degenerate or 180°-folded vertex whose incident face areas cancelled out:
      // keep a unit fallback so GPU shaders never hit normalize(vec3(0.0)) -> NaN.
      normals[o] = 0;
      normals[o + 1] = 0;
      normals[o + 2] = 1;
    }
  }
}

// ---------------------------------------------------------------------------
// Adjacency
// ---------------------------------------------------------------------------

/** Neighbours per vertex, in the compressed form (offsets + flat list). */
export interface Adjacency {
  offsets: Uint32Array;
  neighbours: Uint32Array;
  topologyRevision: number;
}

/**
 * Builds the vertex-to-vertex neighbour lists the smooth brush reads.
 *
 * Compressed rather than an array of arrays: a 200 k-vertex mesh is 200 k
 * JavaScript arrays otherwise, each with its own header and its own place in
 * the heap, and building that every time the topology changes costs more than
 * the smoothing it exists to serve.
 */
export function buildAdjacency(mesh: SculptMesh): Adjacency {
  const { faces, faceCount, vertexCount } = mesh;
  const counts = new Uint32Array(vertexCount + 1);

  // A neighbour reached from two different faces is counted twice here; the
  // duplicate is squeezed out below rather than paying for a Set per vertex.
  for (let f = 0; f < faceCount; f++) {
    counts[faces[f * 3]] += 2;
    counts[faces[f * 3 + 1]] += 2;
    counts[faces[f * 3 + 2]] += 2;
  }

  const offsets = new Uint32Array(vertexCount + 1);
  let total = 0;
  for (let i = 0; i < vertexCount; i++) {
    offsets[i] = total;
    total += counts[i];
  }
  offsets[vertexCount] = total;

  const scratch = new Uint32Array(total);
  const fill = offsets.slice();
  const push = (v: number, n: number) => { scratch[fill[v]++] = n; };

  for (let f = 0; f < faceCount; f++) {
    const a = faces[f * 3];
    const b = faces[f * 3 + 1];
    const c = faces[f * 3 + 2];
    push(a, b); push(a, c);
    push(b, a); push(b, c);
    push(c, a); push(c, b);
  }

  // Sort each vertex's slice and drop the repeats, compacting as we go.
  const neighbours = new Uint32Array(total);
  const finalOffsets = new Uint32Array(vertexCount + 1);
  let write = 0;
  for (let i = 0; i < vertexCount; i++) {
    finalOffsets[i] = write;
    const from = offsets[i];
    const to = offsets[i + 1];
    if (to > from) {
      const slice = scratch.subarray(from, to);
      slice.sort();
      let prev = -1;
      for (let k = 0; k < slice.length; k++) {
        if (slice[k] !== prev) {
          neighbours[write++] = slice[k];
          prev = slice[k];
        }
      }
    }
  }
  finalOffsets[vertexCount] = write;

  return {
    offsets: finalOffsets,
    neighbours: neighbours.subarray(0, write),
    topologyRevision: mesh.topologyRevision,
  };
}

// ---------------------------------------------------------------------------
// Spatial hash
// ---------------------------------------------------------------------------

export interface SpatialHash {
  cellSize: number;
  /** Cell key -> vertex indices in that cell. */
  cells: Map<number, number[]>;
  /** Vertex index -> the cell key it is filed under, so a moved vertex can be refiled. */
  keys: Float64Array;
  topologyRevision: number;
  revision: number;
}

const HASH_SPAN = 1024;

function cellKey(ix: number, iy: number, iz: number): number {
  // Three signed cell indices folded into one number. The span is large enough
  // for any sculpt at a sane cell size and small enough to stay well inside the
  // exact-integer range, so distinct cells never collide.
  return ((ix + HASH_SPAN) * (HASH_SPAN * 2) + (iy + HASH_SPAN)) * (HASH_SPAN * 2) + (iz + HASH_SPAN);
}

export function buildSpatialHash(mesh: SculptMesh, cellSize: number): SpatialHash {
  const size = Math.max(1e-6, cellSize);
  const cells = new Map<number, number[]>();
  const { positions, vertexCount } = mesh;
  const keys = new Float64Array(vertexCount);

  for (let i = 0; i < vertexCount; i++) {
    const key = cellKey(
      Math.floor(positions[i * 3] / size),
      Math.floor(positions[i * 3 + 1] / size),
      Math.floor(positions[i * 3 + 2] / size)
    );
    keys[i] = key;
    const bucket = cells.get(key);
    if (bucket) bucket.push(i);
    else cells.set(key, [i]);
  }

  return { cellSize: size, cells, keys, topologyRevision: mesh.topologyRevision, revision: mesh.revision };
}

/**
 * Refiles vertices a dab has just moved.
 *
 * The hash used to be built once per stroke and trusted to stay close enough:
 * queries are padded by a cell to cover drift. But dabs stack, and a few dozen
 * at one spot carry the surface further than a cell — after which the vertices
 * under the brush were filed somewhere the query never looked, it found none of
 * them, and the brush silently stopped working in the middle of a stroke.
 * Refiling just the vertices that moved keeps every query exact, for the price
 * of one division per moved vertex.
 */
export function rehashVertices(mesh: SculptMesh, hash: SpatialHash, indices: ArrayLike<number>): void {
  const { cellSize, cells, keys } = hash;
  const { positions } = mesh;
  for (let k = 0; k < indices.length; k++) {
    const i = indices[k];
    if (i >= keys.length) continue; // added since the hash was built; the next rebuild files it
    const key = cellKey(
      Math.floor(positions[i * 3] / cellSize),
      Math.floor(positions[i * 3 + 1] / cellSize),
      Math.floor(positions[i * 3 + 2] / cellSize)
    );
    const old = keys[i];
    if (key === old) continue;
    const from = cells.get(old);
    if (from) {
      const at = from.indexOf(i);
      if (at !== -1) {
        from[at] = from[from.length - 1];
        from.pop();
      }
    }
    const to = cells.get(key);
    if (to) to.push(i);
    else cells.set(key, [i]);
    keys[i] = key;
  }
}

/**
 * Vertices within `radius` of a point.
 *
 * The hash is built once per stroke and every dab refiles the vertices it
 * moved (rehashVertices), so buckets stay current. The cells searched are still
 * padded by one in every direction, which covers vertices added by a split
 * since the last rebuild, and the exact distance test at the end means a stale
 * bucket costs a few wasted comparisons and never a wrong answer.
 */
export function queryRadius(
  mesh: SculptMesh,
  hash: SpatialHash,
  x: number,
  y: number,
  z: number,
  radius: number,
  out: number[] = []
): number[] {
  out.length = 0;
  const { cellSize, cells } = hash;
  const reach = radius + cellSize;
  const minX = Math.floor((x - reach) / cellSize);
  const maxX = Math.floor((x + reach) / cellSize);
  const minY = Math.floor((y - reach) / cellSize);
  const maxY = Math.floor((y + reach) / cellSize);
  const minZ = Math.floor((z - reach) / cellSize);
  const maxZ = Math.floor((z + reach) / cellSize);
  const r2 = radius * radius;
  const { positions, vertexCount } = mesh;

  for (let ix = minX; ix <= maxX; ix++) {
    for (let iy = minY; iy <= maxY; iy++) {
      for (let iz = minZ; iz <= maxZ; iz++) {
        const bucket = cells.get(cellKey(ix, iy, iz));
        if (!bucket) continue;
        for (const i of bucket) {
          if (i >= vertexCount) continue; // a vertex the last decimation removed
          const dx = positions[i * 3] - x;
          const dy = positions[i * 3 + 1] - y;
          const dz = positions[i * 3 + 2] - z;
          if (dx * dx + dy * dy + dz * dz <= r2) out.push(i);
        }
      }
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Dynamic topology
// ---------------------------------------------------------------------------

function edgeKey(a: number, b: number): number {
  return a < b ? a * 4294967296 + b : b * 4294967296 + a;
}

/**
 * The closest point on triangle (a, b, c) to p, written into `out` as
 * [x, y, z, u, v, w] (the barycentric weights of a, b, c). Ericson, Real-Time
 * Collision Detection, 5.1.5. Returns the squared distance.
 */
export function closestPointOnTriangle(
  p: ArrayLike<number>, a: number, b: number, c: number,
  px: number, py: number, pz: number, out: number[],
): number {
  const ax = p[a * 3], ay = p[a * 3 + 1], az = p[a * 3 + 2];
  const bx = p[b * 3], by = p[b * 3 + 1], bz = p[b * 3 + 2];
  const cx = p[c * 3], cy = p[c * 3 + 1], cz = p[c * 3 + 2];
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  let u = 1, v = 0, w = 0;
  if (!(d1 <= 0 && d2 <= 0)) {
    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
    const d5 = abx * cpx + aby * cpy + abz * cpz;
    const d6 = acx * cpx + acy * cpy + acz * cpz;
    const vc = d1 * d4 - d3 * d2;
    const vb = d5 * d2 - d1 * d6;
    const va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) { u = 0; v = 1; w = 0; }
    else if (d6 >= 0 && d5 <= d6) { u = 0; v = 0; w = 1; }
    else if (vc <= 0 && d1 >= 0 && d3 <= 0) { const t = d1 / (d1 - d3); u = 1 - t; v = t; w = 0; }
    else if (vb <= 0 && d2 >= 0 && d6 <= 0) { const t = d2 / (d2 - d6); u = 1 - t; v = 0; w = t; }
    else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
      const t = (d4 - d3) / ((d4 - d3) + (d5 - d6)); u = 0; v = 1 - t; w = t;
    } else {
      const denom = 1 / (va + vb + vc);
      v = vb * denom; w = vc * denom; u = 1 - v - w;
    }
  }
  const qx = ax * u + bx * v + cx * w;
  const qy = ay * u + by * v + cy * w;
  const qz = az * u + bz * v + cz * w;
  out[0] = qx; out[1] = qy; out[2] = qz; out[3] = u; out[4] = v; out[5] = w;
  const dx = qx - px, dy = qy - py, dz = qz - pz;
  return dx * dx + dy * dy + dz * dz;
}

/**
 * Splits every edge longer than `maxEdge` inside the brush, in one pass.
 *
 * Splitting edges one at a time means rebuilding the edge-to-face map after
 * each one, which is linear in the mesh for a change that touches three
 * triangles. Instead every edge to split is chosen first, its midpoint made,
 * and then the face list is rewritten once: each face emits 1, 2, 3 or 4
 * triangles depending on how many of its own edges were split. Because a split
 * edge is shared through the map, both faces on it agree about the midpoint and
 * the result stays conforming — no T-junctions, no cracks.
 *
 * Returns how many edges were split.
 */
/**
 * Whether any point of a triangle lies within `sqrt(reach2)` of a point.
 *
 * A bounding-box reject first, since nearly every face in the mesh fails it;
 * then the exact closest point on the triangle (Ericson, Real-Time Collision
 * Detection, 5.1.5).
 */
function triangleWithin(
  p: ArrayLike<number>, a: number, b: number, c: number,
  px: number, py: number, pz: number, reach2: number,
): boolean {
  const ax = p[a * 3], ay = p[a * 3 + 1], az = p[a * 3 + 2];
  const bx = p[b * 3], by = p[b * 3 + 1], bz = p[b * 3 + 2];
  const cx = p[c * 3], cy = p[c * 3 + 1], cz = p[c * 3 + 2];
  const reach = Math.sqrt(reach2);
  if (px < Math.min(ax, bx, cx) - reach || px > Math.max(ax, bx, cx) + reach) return false;
  if (py < Math.min(ay, by, cy) - reach || py > Math.max(ay, by, cy) + reach) return false;
  if (pz < Math.min(az, bz, cz) - reach || pz > Math.max(az, bz, cz) + reach) return false;

  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  let qx: number, qy: number, qz: number;
  if (d1 <= 0 && d2 <= 0) { qx = ax; qy = ay; qz = az; }
  else {
    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
    const d5 = abx * cpx + aby * cpy + abz * cpz;
    const d6 = acx * cpx + acy * cpy + acz * cpz;
    const vc = d1 * d4 - d3 * d2;
    const vb = d5 * d2 - d1 * d6;
    const va = d3 * d6 - d5 * d4;
    if (d3 >= 0 && d4 <= d3) { qx = bx; qy = by; qz = bz; }
    else if (d6 >= 0 && d5 <= d6) { qx = cx; qy = cy; qz = cz; }
    else if (vc <= 0 && d1 >= 0 && d3 <= 0) {
      const t = d1 / (d1 - d3); qx = ax + abx * t; qy = ay + aby * t; qz = az + abz * t;
    } else if (vb <= 0 && d2 >= 0 && d6 <= 0) {
      const t = d2 / (d2 - d6); qx = ax + acx * t; qy = ay + acy * t; qz = az + acz * t;
    } else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
      const t = (d4 - d3) / ((d4 - d3) + (d5 - d6));
      qx = bx + (cx - bx) * t; qy = by + (cy - by) * t; qz = bz + (cz - bz) * t;
    } else {
      const denom = 1 / (va + vb + vc);
      const v = vb * denom, w = vc * denom;
      qx = ax + abx * v + acx * w; qy = ay + aby * v + acy * w; qz = az + abz * v + acz * w;
    }
  }
  const dx = qx - px, dy = qy - py, dz = qz - pz;
  return dx * dx + dy * dy + dz * dz <= reach2;
}

export function refineInRadius(
  mesh: SculptMesh,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  maxEdge: number,
  /** Told about each midpoint made, and the two vertices it was made between. */
  onMidpoint?: (mid: number, a: number, b: number) => void,
  /** Optional cap on new vertices created in this pass so we never blow past the mesh budget. */
  maxNewVertices = Infinity,
): number {
  const { faces, faceCount } = mesh;
  const limit2 = maxEdge * maxEdge;
  const reach = radius + maxEdge;
  const reach2 = reach * reach;
  const minBx = cx - reach, maxBx = cx + reach;
  const minBy = cy - reach, maxBy = cy + reach;
  const minBz = cz - reach, maxBz = cz + reach;

  // `mesh.positions`, read afresh each time rather than held: addVertex below
  // can reallocate it, and a held array reads past its end as undefined — which
  // made every diagonal comparison in pass two false, so a two-split face
  // always took the second diagonal whether or not it was the short one.
  const midpoints = new Map<number, number>();
  const nearBrush = (v: number): boolean => {
    const p = mesh.positions;
    const dx = p[v * 3] - cx;
    const dy = p[v * 3 + 1] - cy;
    const dz = p[v * 3 + 2] - cz;
    return dx * dx + dy * dy + dz * dz <= reach2;
  };
  const edgeLen2 = (a: number, b: number): number => {
    const p = mesh.positions;
    const dx = p[a * 3] - p[b * 3];
    const dy = p[a * 3 + 1] - p[b * 3 + 1];
    const dz = p[a * 3 + 2] - p[b * 3 + 2];
    return dx * dx + dy * dy + dz * dz;
  };

  // Pass one: pick the edges, and make each midpoint exactly once. A face is
  // in reach when any point of it is, not just a corner: a brush smaller than
  // the triangle it lands inside has no corner near it, and used to refine
  // nothing, move nothing, and leave small brushes on a base mesh dead.
  for (let f = 0; f < faceCount; f++) {
    if (midpoints.size >= maxNewVertices) break;
    const a0 = faces[f * 3], b0 = faces[f * 3 + 1], c0 = faces[f * 3 + 2];
    const p = mesh.positions;
    const ax = p[a0 * 3], ay = p[a0 * 3 + 1], az = p[a0 * 3 + 2];
    const bx = p[b0 * 3], by = p[b0 * 3 + 1], bz = p[b0 * 3 + 2];
    const cx0 = p[c0 * 3], cy0 = p[c0 * 3 + 1], cz0 = p[c0 * 3 + 2];
    // Fast 3-axis AABB reject skips >99% of triangles on dense meshes before exact sphere-triangle tests.
    if (
      (ax < minBx && bx < minBx && cx0 < minBx) || (ax > maxBx && bx > maxBx && cx0 > maxBx) ||
      (ay < minBy && by < minBy && cy0 < minBy) || (ay > maxBy && by > maxBy && cy0 > maxBy) ||
      (az < minBz && bz < minBz && cz0 < minBz) || (az > maxBz && bz > maxBz && cz0 > maxBz)
    ) continue;
    const v = [a0, b0, c0];
    if (!nearBrush(a0) && !nearBrush(b0) && !nearBrush(c0)
      && !triangleWithin(p, a0, b0, c0, cx, cy, cz, reach2)) continue;

    for (let e = 0; e < 3; e++) {
      if (midpoints.size >= maxNewVertices) break;
      const a = v[e];
      const b = v[(e + 1) % 3];
      if (edgeLen2(a, b) <= limit2) continue;
      const key = edgeKey(a, b);
      if (midpoints.has(key)) continue;
      const mid = addVertex(
        mesh,
        (mesh.positions[a * 3] + mesh.positions[b * 3]) / 2,
        (mesh.positions[a * 3 + 1] + mesh.positions[b * 3 + 1]) / 2,
        (mesh.positions[a * 3 + 2] + mesh.positions[b * 3 + 2]) / 2
      );
      midpoints.set(key, mid);
      onMidpoint?.(mid, a, b);
    }
  }

  if (midpoints.size === 0) return 0;

  // Pass two: rewrite the faces around the midpoints that now exist.
  const out: number[] = [];
  for (let f = 0; f < faceCount; f++) {
    const a = faces[f * 3];
    const b = faces[f * 3 + 1];
    const c = faces[f * 3 + 2];
    const ab = midpoints.get(edgeKey(a, b));
    const bc = midpoints.get(edgeKey(b, c));
    const ca = midpoints.get(edgeKey(c, a));
    const count = (ab !== undefined ? 1 : 0) + (bc !== undefined ? 1 : 0) + (ca !== undefined ? 1 : 0);

    if (count === 0) {
      out.push(a, b, c);
    } else if (count === 3) {
      out.push(a, ab!, ca!, b, bc!, ab!, c, ca!, bc!, ab!, bc!, ca!);
    } else if (count === 1) {
      // One split: the opposite corner is joined to the new midpoint.
      if (ab !== undefined) out.push(a, ab, c, ab, b, c);
      else if (bc !== undefined) out.push(b, bc, a, bc, c, a);
      else out.push(c, ca!, b, ca!, a, b);
    } else {
      // Two splits: rotate so the unsplit edge is c->a, then fan the quad. The
      // diagonal is chosen as the shorter of the two, which keeps the pair of
      // triangles as close to equilateral as the quad allows.
      let p0 = a, p1 = b, p2 = c, m01 = ab, m12 = bc;
      if (ca === undefined) {
        // already oriented
      } else if (ab === undefined) {
        p0 = b; p1 = c; p2 = a; m01 = bc; m12 = ca;
      } else {
        p0 = c; p1 = a; p2 = b; m01 = ca; m12 = ab;
      }
      out.push(p1, m12!, m01!);
      if (edgeLen2(m01!, p2) <= edgeLen2(m12!, p0)) out.push(p0, m01!, p2, m01!, m12!, p2);
      else out.push(p0, m12!, p2, p0, m01!, m12!);
    }
  }

  mesh.faces = growU32(mesh.faces, out.length);
  mesh.faces.set(out);
  mesh.faceCount = out.length / 3;
  mesh.topologyRevision++;
  mesh.revision++;
  return midpoints.size;
}

/**
 * Collapses edges shorter than `minEdge` inside the brush.
 *
 * Without this a sculpt only ever grows: smoothing and deflating pull vertices
 * together, and every one of them stays, so the triangle count climbs while the
 * detail it is spending itself on falls. Collapse is the half of dynamic
 * topology that keeps the density matched to the shape rather than to the
 * history of how it got there.
 *
 * A collapse is refused unless the two endpoints share exactly the vertices
 * opposite the edge — the "link condition". Collapsing across a pair that share
 * anything else pinches the surface into a non-manifold seam, and a mesh with
 * one of those in it will not slice, will not print, and will not compile to a
 * collision shape.
 */
export function decimateInRadius(
  mesh: SculptMesh,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  minEdge: number,
  /**
   * A neighbour list already built for this topology. Building one is linear in
   * the mesh, so a stroke that rebuilt it per dab would spend more time deciding
   * what to collapse than sculpting. Omit it and one is built here.
   */
  prebuilt?: Adjacency
): number {
  const adjacency =
    prebuilt && prebuilt.topologyRevision === mesh.topologyRevision ? prebuilt : buildAdjacency(mesh);
  const { offsets, neighbours } = adjacency;
  const { positions } = mesh;
  const limit2 = minEdge * minEdge;
  const reach = radius + minEdge;
  const reach2 = reach * reach;

  const neighboursOf = (v: number) => neighbours.subarray(offsets[v], offsets[v + 1]);
  const shares = (v: number, target: number) => {
    const list = neighboursOf(v);
    for (let i = 0; i < list.length; i++) if (list[i] === target) return true;
    return false;
  };

  // A vertex may take part in one collapse per pass: chaining them inside a
  // single pass invalidates the adjacency this is reading from.
  const touched = new Uint8Array(mesh.vertexCount);
  const remap = new Int32Array(mesh.vertexCount);
  for (let i = 0; i < remap.length; i++) remap[i] = i;
  let collapses = 0;

  for (let v = 0; v < mesh.vertexCount; v++) {
    if (touched[v]) continue;
    const dx = positions[v * 3] - cx;
    const dy = positions[v * 3 + 1] - cy;
    const dz = positions[v * 3 + 2] - cz;
    if (dx * dx + dy * dy + dz * dz > reach2) continue;

    const list = neighboursOf(v);
    for (let k = 0; k < list.length; k++) {
      const w = list[k];
      if (w <= v || touched[w]) continue;

      const ex = positions[w * 3] - positions[v * 3];
      const ey = positions[w * 3 + 1] - positions[v * 3 + 1];
      const ez = positions[w * 3 + 2] - positions[v * 3 + 2];
      if (ex * ex + ey * ey + ez * ez > limit2) continue;

      // Link condition: the shared neighbours must be exactly the two vertices
      // opposite the edge, and no more.
      const wList = neighboursOf(w);
      let shared = 0;
      let ok = true;
      for (let j = 0; j < wList.length; j++) {
        if (shares(v, wList[j])) {
          shared++;
          if (shared > 2) { ok = false; break; }
          if (touched[wList[j]]) { ok = false; break; }
        }
      }
      if (!ok || shared !== 2) continue;

      // Both endpoints move to the midpoint, which keeps the surface where it
      // was instead of snapping it onto one of the two.
      positions[v * 3] = (positions[v * 3] + positions[w * 3]) / 2;
      positions[v * 3 + 1] = (positions[v * 3 + 1] + positions[w * 3 + 1]) / 2;
      positions[v * 3 + 2] = (positions[v * 3 + 2] + positions[w * 3 + 2]) / 2;

      remap[w] = v;
      touched[v] = 1;
      touched[w] = 1;
      for (let j = 0; j < wList.length; j++) touched[wList[j]] = 1;
      collapses++;
      break;
    }
  }

  if (collapses === 0) return 0;

  // Rewrite the faces through the remap, dropping the ones that collapsed to a
  // line, then compact the vertices that no face refers to any more.
  const faces = mesh.faces;
  const kept: number[] = [];
  for (let f = 0; f < mesh.faceCount; f++) {
    const a = remap[faces[f * 3]];
    const b = remap[faces[f * 3 + 1]];
    const c = remap[faces[f * 3 + 2]];
    if (a === b || b === c || c === a) continue;
    kept.push(a, b, c);
  }

  const used = new Int32Array(mesh.vertexCount).fill(-1);
  for (const index of kept) used[index] = 0;
  let write = 0;
  for (let i = 0; i < mesh.vertexCount; i++) {
    if (used[i] !== 0) continue;
    used[i] = write;
    mesh.positions[write * 3] = mesh.positions[i * 3];
    mesh.positions[write * 3 + 1] = mesh.positions[i * 3 + 1];
    mesh.positions[write * 3 + 2] = mesh.positions[i * 3 + 2];
    write++;
  }
  for (let i = 0; i < kept.length; i++) kept[i] = used[kept[i]];

  mesh.vertexCount = write;
  mesh.faces = growU32(mesh.faces, kept.length);
  mesh.faces.set(kept);
  mesh.faceCount = kept.length / 3;
  mesh.topologyRevision++;
  mesh.revision++;
  return collapses;
}

// ---------------------------------------------------------------------------
// Brushes
// ---------------------------------------------------------------------------

export interface BrushSettings {
  type: BrushType;
  /** Brush radius in metres. */
  radius: number;
  /** 0..1. Scaled by the radius inside, so a brush behaves the same at any size. */
  strength: number;
  /** Pull in rather than push out — Ctrl, in every sculpting tool ever made. */
  invert: boolean;
  /** Mirror every stroke across a plane through the body's origin. */
  symmetryX: boolean;
  /**
   * Which plane that is: 'x' mirrors the X coordinate, and so on. Defaults to
   * 'x', which is what this setting used to mean and all it used to do.
   *
   * It needs choosing because the figure bases all face +X — see
   * utils/sculptBases.ts — so their left and right lie along Y, and mirroring X
   * on a head reflects front to back: a nose sculpted with it on grows a second
   * nose out of the back of the skull, and a pair of ears cannot be made at all.
   */
  symmetryAxis?: 'x' | 'y' | 'z';
  /**
   * Refine and collapse as the brush passes. Off, the brush only moves the
   * vertices that are already there, which is faster and is what you want when
   * the shape is settled and you are only smoothing it.
   */
  dynamicTopology: boolean;
  /** Target edge length as a fraction of the brush radius. */
  detail: number;
  /**
   * For 'draw': how far one stroke may raise or carve, in metres, measured
   * along the brush normal from where the surface was when the stroke began.
   * 0 or absent is no limit. With a limit, the surface stops at it however
   * long you keep brushing, so a stroke leaves a floor at an exact depth (or a
   * top at an exact height) instead of a bowl that deepens with every pass.
   */
  depth?: number;
  /**
   * 0..1: the share of the radius that gets the full effect before the edge
   * falls away. 0 (the default) is the soft smoothstep across the whole brush;
   * near 1 is a flat-ended punch with a short, steep wall, for sockets and
   * slits with crisp edges.
   */
  hardness?: number;
  /** For 'carve': the cutter's shape (see utils/sculptCarve.ts). The radius is half its width, the depth its depth. */
  carveProfile?: 'round' | 'v' | 'flat';
  /** For 'carve': cut out the whole loop drawn, not just a groove along it. */
  carveFill?: boolean;
  /** For 'carve': the share of the stroke, at each end, over which the cutter narrows to a point (0 to 0.5). */
  carveTaper?: number;
  /** For 'carve': how far the cutter leans sideways, in degrees. */
  carveAngle?: number;
  /** For 'carve': add clay along the stroke (a tube, which may leave the surface) instead of cutting it away. */
  carveAdd?: boolean;
  /**
   * For an Add stroke: its thickness as a share of its width, across the
   * plane it is drawn in. 1 (the default) is a round tube; less is a blade,
   * for a fin, a fluke or an ear.
   */
  carveThickness?: number;
  /**
   * A ceiling on how many vertices dynamic topology may create.
   *
   * Refinement is exponential in the detail setting and quadratic in the brush
   * area, so a large brush at a fine detail on a big model will fill memory in
   * a few seconds of dragging if nothing stops it. Past this the brush keeps
   * working and simply stops adding — a sculpt that gets coarser is a far better
   * failure than a tab that stops responding.
   */
  maxVertices: number;
  /**
   * For the scissors: close the cut with new faces (true), or leave the hole
   * open, so the clay is a shell you can see into.
   */
  capCut?: boolean;
}

export const DEFAULT_BRUSH: BrushSettings = {
  type: 'draw',
  // A sixth of new clay (DEFAULT_SCULPT_SIZE in sculptBases.ts).
  radius: 0.015,
  strength: 0.5,
  invert: false,
  symmetryX: false,
  symmetryAxis: 'x',
  dynamicTopology: true,
  detail: 0.25,
  maxVertices: 250_000,
  capCut: true,
};

export interface BrushStamp {
  /** Where the brush is, on the surface, in mesh space. */
  x: number;
  y: number;
  z: number;
  /** Surface normal under the brush. Direction for 'draw' and 'flatten'. */
  nx: number;
  ny: number;
  nz: number;
  /** How far the cursor moved since the last stamp. 'grab' is the only user. */
  dx?: number;
  dy?: number;
  dz?: number;
}

/**
 * Smoothstep falloff, from full strength at the centre to nothing at the rim.
 *
 * A linear falloff leaves a visible crease at the edge of the brush, because
 * the *slope* of the displacement jumps there even though the displacement
 * itself does not. Smoothstep has zero derivative at both ends, so consecutive
 * stamps blend into a surface instead of a set of overlapping dents.
 */
function falloff(t: number, hardness = 0): number {
  const h = Math.max(0, Math.min(0.95, hardness));
  if (h > 0) t = (t - h) / (1 - h);
  if (t >= 1) return 0;
  if (t <= 0) return 1;
  const s = 1 - t;
  return s * s * (3 - 2 * s);
}

/** Everything a stroke needs to keep between stamps. */
export interface SculptSession {
  mesh: SculptMesh;
  hash: SpatialHash;
  adjacency: Adjacency;
  /** For 'smooth': each vertex's share of the surface, and the topology it was measured on. */
  vertexArea?: Float32Array;
  vertexAreaTopology?: number;
  /** Vertex index -> its position when the stroke began. */
  undoIndices: number[];
  undoPositions: number[];
  undoSeen: Set<number>;
  /** Set once the stroke adds or removes anything, which delta undo cannot express. */
  topologyChanged: boolean;
  /**
   * The mesh as it was when the stroke began.
   *
   * Only taken for a brush that *can* change the topology, because it is a full
   * copy of every vertex and face — several megabytes on a dense sculpt, on
   * every pointer-down. A brush that only moves vertices is undone from the
   * delta below and never needs it.
   */
  before: SculptMesh | null;
  /**
   * For 'grab': the vertices caught at the start, held for the whole drag —
   * one entry per stamp channel.
   *
   * Two channels, because a symmetric stroke lands twice: once where it was
   * aimed and once mirrored. Holding a single set meant the mirrored stamp
   * re-dragged the vertices the FIRST one had caught, in the opposite
   * direction, so a symmetric grab never made a matching pair — it pulled one
   * lump apart down the middle. Two legs, two wings, two horns: none of them
   * could be made with symmetry on, which is exactly when you would want it.
   */
  grabbed: (number[] | null)[];
  grabWeights: (Float32Array | null)[];
  /** For 'grab': where each channel's drag began, so the span can be refined. */
  grabOrigin: ([number, number, number] | null)[];
  /** Dabs so far, so decimation can run on every few rather than every one. */
  stampCount: number;
  /** Set once refinement has been turned away by the vertex budget. */
  hitVertexBudget: boolean;
  /**
   * For a depth-limited 'draw': each vertex's position when the stroke first
   * reached it, and the normal of the dab that reached it, [x, y, z, nx, ny,
   * nz] — the surface the depth is measured from, and the direction it is
   * measured in. Null otherwise.
   */
  layerStart: Map<number, number[]> | null;
  /**
   * For an inward stroke (draw or inflate, inverted): how far each vertex may
   * travel in along its held direction (layerStart), measured once against the
   * surface the stroke started from. See utils/sculptThickness.ts.
   */
  inwardGuard: InwardGuard | null;
  inwardLimit: Map<number, number> | null;
  /** layerStart holds each vertex's own normal at first touch (inflate), not the stamp's. */
  holdsVertexNormal: boolean;
  /** For an inward stroke's fold check: each vertex's faces, rebuilt when the topology changes. */
  vertexFaces?: VertexFaces;
  /** Maximum Euclidean displacement (metres) of any vertex moved during this stroke, even across dynamic-topology refinement. */
  maxDisplacement: number;
  /** Original [x, y, z] per touched vertex index before the first dab moved it (interpolated on edge splits, cleared on decimation). */
  dispOrigin: Map<number, [number, number, number]>;
}

/** A third of the area of every triangle each vertex is a corner of. */
function vertexAreas(mesh: SculptMesh): Float32Array {
  const { positions: p, faces: f } = mesh;
  const area = new Float32Array(mesh.vertexCount);
  for (let t = 0; t < mesh.faceCount; t++) {
    const a = f[t * 3], b = f[t * 3 + 1], c = f[t * 3 + 2];
    const ux = p[b * 3] - p[a * 3], uy = p[b * 3 + 1] - p[a * 3 + 1], uz = p[b * 3 + 2] - p[a * 3 + 2];
    const vx = p[c * 3] - p[a * 3], vy = p[c * 3 + 1] - p[a * 3 + 1], vz = p[c * 3 + 2] - p[a * 3 + 2];
    const third = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 6;
    area[a] += third; area[b] += third; area[c] += third;
  }
  return area;
}

/** The sphere Smooth averages each vertex over, as a fraction of the brush radius. */
const SMOOTH_REACH = 0.6;
/** Taubin's inflating step as a multiple of the shrinking one. Measured: 1.05 left a carved groove 1.9 of 2 mm deep after three passes; 0 filled it to 0.8 but sank a big brush's middle into coarse clay. 0.8 takes it to 1.4 and still smooths coarse clay. */
const TAUBIN_MU_RATIO = 0.8;
/** How many dabs pass between collapse passes. */
const DECIMATE_EVERY = 4;
/** Halvings one dab may make: 2^6 takes a 30 mm base edge under 0.5 mm. */
const MAX_REFINE_PASSES = 6;
/** Fewer vertices than this under a grab's first dab, and the surface is refined first. */
const GRAB_MIN_CAUGHT = 4;

export function beginStroke(mesh: SculptMesh, settings: BrushSettings): SculptSession {
  /*
   * Grab used to be excluded from dynamic topology: it drags the vertices it
   * caught and nothing else, so refining the disc under the brush before the
   * drag adds nothing the drag will use.
   *
   * But that left the app with no way to draw a limb out of a body. Pulling a
   * leg 5 cm out of a belly stretched the forty-odd vertices it started with
   * across the whole distance, and forty vertices spread over 5 cm is not a leg,
   * it is a fin — thin, sparse and flat, however carefully you pull it. Every
   * other sculpting tool solves this by refining the surface as it is stretched
   * (the snake-hook brush), and refineInRadius only ever appends, so the held
   * grab indices survive it.
   *
   * So grab refines too now — not under the brush, but along the span it has
   * dragged, which is where the new surface actually is.
   */
  const canChangeTopology = settings.dynamicTopology;
  return {
    mesh,
    hash: buildSpatialHash(mesh, Math.max(settings.radius * 0.5, 1e-4)),
    adjacency: buildAdjacency(mesh),
    undoIndices: [],
    undoPositions: [],
    undoSeen: new Set(),
    topologyChanged: false,
    before: canChangeTopology ? cloneSculptMesh(mesh) : null,
    grabbed: [null, null],
    grabWeights: [null, null],
    grabOrigin: [null, null],
    stampCount: 0,
    hitVertexBudget: false,
    layerStart: isLayered(settings) || isInward(settings) ? new Map() : null,
    inwardGuard: isInward(settings)
      ? createInwardGuard(mesh.positions, mesh.vertexCount, mesh.faces, mesh.faceCount, settings.radius * INWARD_MIN_GAP_RADII)
      : null,
    inwardLimit: isInward(settings) ? new Map() : null,
    holdsVertexNormal: isInward(settings) && settings.type === 'inflate',
    maxDisplacement: 0,
    dispOrigin: new Map(),
  };
}

/** Of the brush radius, the clay an inward stroke always leaves behind a vertex. */
const INWARD_MIN_GAP_RADII = 0.1;

/** A stroke that pushes the surface in, and so could push it through the other side. */
function isInward(settings: BrushSettings): boolean {
  return (
    (settings.invert && (settings.type === 'draw' || settings.type === 'inflate' || settings.type === 'clay')) ||
    (!settings.invert && settings.type === 'crease')
  );
}

/** How far vertex `i` may go in this stroke, measured the first time it is asked. */
function inwardLimitOf(session: SculptSession, i: number, start: number[]): number {
  const limits = session.inwardLimit!;
  let limit = limits.get(i);
  if (limit === undefined) {
    limit = session.inwardGuard!.limitFrom(start, [start[3], start[4], start[5]]);
    limits.set(i, limit);
  }
  return limit;
}

/**
 * Takes back whatever part of this dab carried a vertex further in than its
 * limit, along the direction the limit is measured in. Mutates positions.
 */
function holdInwardLimit(session: SculptSession, indices: number[], stamp: BrushStamp): void {
  const q = session.mesh.positions;
  for (const i of indices) {
    const p0 = layerStartOf(session, i, stamp);
    const limit = inwardLimitOf(session, i, p0);
    if (limit === Infinity) continue;
    // How far in (against the held normal) it has gone since the stroke reached it.
    const gone = -((q[i * 3] - p0[0]) * p0[3] + (q[i * 3 + 1] - p0[1]) * p0[4] + (q[i * 3 + 2] - p0[2]) * p0[5]);
    if (gone <= limit) continue;
    const back = gone - limit;
    q[i * 3] += p0[3] * back;
    q[i * 3 + 1] += p0[4] * back;
    q[i * 3 + 2] += p0[5] * back;
  }
}

function isLayered(settings: BrushSettings): boolean {
  return (settings.type === 'draw' || settings.type === 'clay') && (settings.depth ?? 0) > 0;
}

/**
 * Where a vertex was when the stroke reached it, and the direction its depth
 * is measured in: now and this dab's normal, if it is new to the stroke.
 *
 * The first dab's normal, held, rather than each dab's own or the vertex's.
 * Each dab's own: a dab landing on the wall of the pit it is carving has a
 * tilted normal, and the floor sank a quarter further than asked. The vertex's
 * own: a second stroke into a pit measured its walls along their slope, and
 * they sank below the floor.
 */
function layerStartOf(session: SculptSession, i: number, stamp: BrushStamp): number[] {
  const start = session.layerStart!;
  let p = start.get(i);
  if (!p) {
    const q = session.mesh.positions;
    // Inflate pushes each vertex along its OWN normal, so that is the direction
    // it is held to; draw pushes the whole dab along the stamp's.
    if (session.holdsVertexNormal) {
      const n = session.mesh.normals;
      p = [q[i * 3], q[i * 3 + 1], q[i * 3 + 2], n[i * 3], n[i * 3 + 1], n[i * 3 + 2]];
    } else {
      p = [q[i * 3], q[i * 3 + 1], q[i * 3 + 2], stamp.nx, stamp.ny, stamp.nz];
    }
    start.set(i, p);
  }
  return p;
}

function recordUndo(session: SculptSession, indices: number[]): void {
  const { positions } = session.mesh;
  for (const i of indices) {
    if (session.undoSeen.has(i)) continue;
    session.undoSeen.add(i);
    session.undoIndices.push(i);
    session.undoPositions.push(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]);
  }
}

/**
 * One dab of the brush.
 *
 * A stroke is many of these, one per pointer move, interpolated by the caller
 * so that a fast drag does not leave a dotted line. Everything here is
 * deliberately incremental: the displacement per stamp is small, and the shape
 * comes from stacking them, which is why the brushes have no notion of how long
 * a stroke has been going on.
 */
export function applyBrush(session: SculptSession, settings: BrushSettings, stamp: BrushStamp): void {
  if (settings.type === 'scissors' || settings.type === 'carve') return;
  stampOnce(session, settings, stamp);

  if (settings.symmetryX) {
    const axis = settings.symmetryAxis ?? 'x';
    const flip = (value: number, on: boolean) => (on ? -value : value);
    const fx = axis === 'x', fy = axis === 'y', fz = axis === 'z';
    stampOnce(session, settings, {
      x: flip(stamp.x, fx),
      y: flip(stamp.y, fy),
      z: flip(stamp.z, fz),
      nx: flip(stamp.nx, fx),
      ny: flip(stamp.ny, fy),
      nz: flip(stamp.nz, fz),
      dx: stamp.dx === undefined ? undefined : flip(stamp.dx, fx),
      dy: stamp.dy === undefined ? undefined : flip(stamp.dy, fy),
      dz: stamp.dz === undefined ? undefined : flip(stamp.dz, fz),
    }, 1);
  }
}

function stampOnce(session: SculptSession, settings: BrushSettings, stamp: BrushStamp, channel = 0): void {
  const { mesh } = session;
  const radius = Math.max(1e-5, settings.radius);

  // A hard brush leaves a wall as steep as its edge is short, and a wall is
  // only as straight as the triangles across it: at the usual detail a 3 mm
  // brush's rim zigzagged with its 0.75 mm edges. So harder is finer, down to
  // a third of the usual edge.
  const edgeScale = Math.max(0.35, 1 - (settings.hardness ?? 0));
  const target = Math.max(1e-5, radius * Math.max(0.05, settings.detail) * edgeScale);
  const budget = settings.maxVertices ?? DEFAULT_BRUSH.maxVertices;
  // A midpoint made mid-stroke starts where its parents started, so a depth
  // limit and displacement tracking stay continuous across edge splits.
  const onMidpoint = (mid: number, a: number, b: number) => {
    const oa = session.dispOrigin.get(a);
    const ob = session.dispOrigin.get(b);
    if (oa || ob) {
      const p = mesh.positions;
      const ax = oa ? oa[0] : p[a * 3], ay = oa ? oa[1] : p[a * 3 + 1], az = oa ? oa[2] : p[a * 3 + 2];
      const bx = ob ? ob[0] : p[b * 3], by = ob ? ob[1] : p[b * 3 + 1], bz = ob ? ob[2] : p[b * 3 + 2];
      session.dispOrigin.set(mid, [(ax + bx) / 2, (ay + by) / 2, (az + bz) / 2]);
    }
    if (session.layerStart) {
      const pa = layerStartOf(session, a, stamp), pb = layerStartOf(session, b, stamp);
      const nx = pa[3] + pb[3], ny = pa[4] + pb[4], nz = pa[5] + pb[5];
      const nl = Math.hypot(nx, ny, nz) || 1;
      session.layerStart.set(mid, [
        (pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2, (pa[2] + pb[2]) / 2, nx / nl, ny / nl, nz / nl,
      ]);
      // Between two vertices that may each go so far in, the surface may too.
      if (session.inwardLimit) {
        const la = inwardLimitOf(session, a, pa), lb = inwardLimitOf(session, b, pb);
        session.inwardLimit.set(mid, Math.min(la, lb));
      }
    }
  };

  // Smooth takes detail away and has none to add: refining under it to the
  // usual target turned a rim pass on a carved pumpkin from 23 k vertices
  // into 57 k and held the page for 48 s. It still collapses what it bunches
  // up. But a face left by a cut has no vertex inside it, and with nothing
  // there to bend the rim stayed a hard edge however often it was smoothed;
  // so Smooth splits only edges longer than a quarter of the brush, which
  // the long fan of a cut has and clay at any working density does not.
  const refineEdge = settings.type === 'smooth' ? Math.max(target * 1.5, radius * 0.25) : target * 1.5;
  /*
   * Grab refines along its drag (refineAlongDrag), not under the brush — except
   * when it starts somewhere with next to nothing to hold. A face left by
   * Scissors is one fan of long triangles with no vertex inside it, so a grab
   * on it caught nothing and reported the point as missed. Refining first gives
   * it surface to pull; the vertices it then catches survive later refinement,
   * which only ever appends.
   */
  const grabStartsBare = settings.type === 'grab' && !session.grabbed[channel]
    && queryRadius(mesh, session.hash, stamp.x, stamp.y, stamp.z, radius).length < GRAB_MIN_CAUGHT;
  if (settings.dynamicTopology && (settings.type !== 'grab' || grabStartsBare)) {
    // Down to the target before anything moves, not one halving a dab. A pass
    // halves only the edges in reach, so a 3 mm brush landing on new clay's
    // 6 mm edges found a few corners in its radius and drove them in alone:
    // the ragged, crumpled patch small features came out as. Passes stop as
    // soon as one splits nothing, so clay that is already fine pays one scan.
    let split = 0;
    for (let pass = 0; pass < MAX_REFINE_PASSES && mesh.vertexCount < budget; pass++) {
      const n = refineInRadius(mesh, stamp.x, stamp.y, stamp.z, radius, refineEdge, onMidpoint, budget - mesh.vertexCount);
      split += n;
      if (n === 0) break;
    }
    if (mesh.vertexCount >= budget) session.hitVertexBudget = true;

    // Collapsing is a tidy-up, not a correctness step, and it costs a pass over
    // the whole mesh. Every few dabs keeps the density in check without paying
    // for it on each one. Not under a depth limit: a collapse renumbers the
    // vertices, and layerStart is keyed by number.
    session.stampCount++;
    const merged =
      !session.layerStart && session.stampCount % DECIMATE_EVERY === 0
        ? decimateInRadius(mesh, stamp.x, stamp.y, stamp.z, radius, target * 0.4, session.adjacency)
        : 0;

    if (merged > 0) {
      // Decimation renumbers vertices; clear per-index origins while retaining maxDisplacement already measured.
      session.dispOrigin.clear();
    }
    if (split > 0 || merged > 0) {
      session.topologyChanged = true;
      // Both invalidate the caches, and the hash is what the query below reads.
      session.hash = buildSpatialHash(mesh, Math.max(radius * 0.5, 1e-4));
      session.adjacency = buildAdjacency(mesh);
      recomputeNormals(mesh);
    }
  }

  // 'grab' holds the vertices it caught at the start of the drag, so the lump
  // travels with the cursor instead of the brush picking up whatever it happens
  // to be over — which is what makes it feel like pulling clay rather than
  // sanding it.
  let indices: number[];
  let weights: Float32Array;

  const held = session.grabbed[channel];
  const heldWeights = session.grabWeights[channel];
  if (settings.type === 'grab' && held && heldWeights) {
    indices = held;
    weights = heldWeights;
  } else {
    indices = queryRadius(mesh, session.hash, stamp.x, stamp.y, stamp.z, radius);
    weights = new Float32Array(indices.length);
    for (let k = 0; k < indices.length; k++) {
      const i = indices[k];
      const dx = mesh.positions[i * 3] - stamp.x;
      const dy = mesh.positions[i * 3 + 1] - stamp.y;
      const dz = mesh.positions[i * 3 + 2] - stamp.z;
      weights[k] = falloff(Math.hypot(dx, dy, dz) / radius, settings.hardness);
    }
    if (settings.type === 'grab') {
      session.grabbed[channel] = indices;
      session.grabWeights[channel] = weights;
      // Where the drag began, so refineAlongDrag knows which stretch of surface
      // is the new one.
      session.grabOrigin[channel] = [stamp.x, stamp.y, stamp.z];
    }
  }

  if (indices.length === 0) return;
  recordUndo(session, indices);
  for (let k = 0; k < indices.length; k++) {
    const i = indices[k];
    if (!session.dispOrigin.has(i)) {
      session.dispOrigin.set(i, [mesh.positions[i * 3], mesh.positions[i * 3 + 1], mesh.positions[i * 3 + 2]]);
    }
  }
  // Where this dab found them, for an inward stroke to take back a fold.
  let dabStart: Float32Array | null = null;
  if (session.inwardGuard) {
    dabStart = new Float32Array(indices.length * 3);
    indices.forEach((v, k) => {
      dabStart![k * 3] = mesh.positions[v * 3];
      dabStart![k * 3 + 1] = mesh.positions[v * 3 + 1];
      dabStart![k * 3 + 2] = mesh.positions[v * 3 + 2];
    });
  }

  const sign = settings.invert ? -1 : 1;
  const strength = Math.max(0, Math.min(1, settings.strength));
  // Displacement scales with the brush, so a small brush cannot punch a hole
  // through a shape that a large one only dents.
  // Under a depth limit a dab may go further, since the limit stops it: two or
  // three dabs reach the floor, where the unlimited brush took a dozen passes
  // to get a few millimetres down.
  const depth = isLayered(settings) ? settings.depth! : 0;
  const amplitude = Math.max(radius * 0.18, depth * 0.5) * strength * sign;
  const positions = mesh.positions;
  const normals = mesh.normals;

  switch (settings.type) {
    case 'draw': {
      // Along the surface normal under the cursor, not each vertex's own: a
      // single direction for the whole dab is what makes a ridge rather than a
      // blister that follows every wobble already in the surface.
      for (let k = 0; k < indices.length; k++) {
        const i = indices[k];
        const w = weights[k] * amplitude;
        if (depth > 0) {
          // Along the vertex's held direction only, never the dab's: a dab
          // tilted on the wall of its own groove pushed a little sideways each
          // time, the limit took back only the depth, and the sideways part
          // built up over a stroke into a crumpled, folded floor.
          const p0 = layerStartOf(session, i, stamp);
          const gone =
            ((positions[i * 3] - p0[0]) * p0[3] +
              (positions[i * 3 + 1] - p0[1]) * p0[4] +
              (positions[i * 3 + 2] - p0[2]) * p0[5]) * sign;
          const step = Math.min(Math.abs(w), Math.max(0, depth - gone)) * sign;
          positions[i * 3] += p0[3] * step;
          positions[i * 3 + 1] += p0[4] * step;
          positions[i * 3 + 2] += p0[5] * step;
          continue;
        }
        positions[i * 3] += stamp.nx * w;
        positions[i * 3 + 1] += stamp.ny * w;
        positions[i * 3 + 2] += stamp.nz * w;
      }
      if (session.inwardGuard) holdInwardLimit(session, indices, stamp);
      break;
    }

    case 'clay': {
      // Flat-topped additive clay buildup (or flat-bottomed carve when inverted):
      // computes the weighted average surface plane under the brush, offsets it
      // along the brush normal, and fills/levels vertices toward that target plane.
      let px = 0, py = 0, pz = 0, total = 0;
      for (let k = 0; k < indices.length; k++) {
        const i = indices[k];
        const w = weights[k];
        px += positions[i * 3] * w;
        py += positions[i * 3 + 1] * w;
        pz += positions[i * 3 + 2] * w;
        total += w;
      }
      if (total < 1e-9) break;
      px /= total; py /= total; pz /= total;
      const tx = px + stamp.nx * amplitude;
      const ty = py + stamp.ny * amplitude;
      const tz = pz + stamp.nz * amplitude;

      for (let k = 0; k < indices.length; k++) {
        const i = indices[k];
        const d =
          (tx - positions[i * 3]) * stamp.nx +
          (ty - positions[i * 3 + 1]) * stamp.ny +
          (tz - positions[i * 3 + 2]) * stamp.nz;
        if (d * sign <= 0) continue;
        let step = d * weights[k] * strength;
        if (depth > 0) {
          const p0 = layerStartOf(session, i, stamp);
          const gone =
            ((positions[i * 3] - p0[0]) * p0[3] +
              (positions[i * 3 + 1] - p0[1]) * p0[4] +
              (positions[i * 3 + 2] - p0[2]) * p0[5]) * sign;
          step = Math.min(Math.abs(step), Math.max(0, depth - gone)) * sign;
          positions[i * 3] += p0[3] * step;
          positions[i * 3 + 1] += p0[4] * step;
          positions[i * 3 + 2] += p0[5] * step;
          continue;
        }
        positions[i * 3] += stamp.nx * step;
        positions[i * 3 + 1] += stamp.ny * step;
        positions[i * 3 + 2] += stamp.nz * step;
      }
      if (session.inwardGuard) holdInwardLimit(session, indices, stamp);
      break;
    }

    case 'crease': {
      // Sharp V-indent (or sharp ridge when inverted): combines a concentrated
      // normal push with tangential pinch toward the stroke centre.
      for (let k = 0; k < indices.length; k++) {
        const i = indices[k];
        const w = weights[k];
        const indent = -w * w * amplitude;
        let vx = stamp.x - positions[i * 3];
        let vy = stamp.y - positions[i * 3 + 1];
        let vz = stamp.z - positions[i * 3 + 2];
        const along = vx * stamp.nx + vy * stamp.ny + vz * stamp.nz;
        vx -= stamp.nx * along;
        vy -= stamp.ny * along;
        vz -= stamp.nz * along;
        const pinchW = w * strength * 0.45;
        positions[i * 3] += stamp.nx * indent + vx * pinchW;
        positions[i * 3 + 1] += stamp.ny * indent + vy * pinchW;
        positions[i * 3 + 2] += stamp.nz * indent + vz * pinchW;
      }
      if (session.inwardGuard) holdInwardLimit(session, indices, stamp);
      break;
    }

    case 'inflate': {
      for (let k = 0; k < indices.length; k++) {
        const i = indices[k];
        const w = weights[k] * amplitude;
        // Inward, along the normal the vertex had when the stroke reached it:
        // its current normal, inside the pit the stroke is digging, turns to
        // face the opposite wall and then under the rim, and the walls folded
        // through each other.
        const n = session.inwardGuard ? layerStartOf(session, i, stamp).slice(3) : null;
        positions[i * 3] += (n ? n[0] : normals[i * 3]) * w;
        positions[i * 3 + 1] += (n ? n[1] : normals[i * 3 + 1]) * w;
        positions[i * 3 + 2] += (n ? n[2] : normals[i * 3 + 2]) * w;
      }
      if (session.inwardGuard) holdInwardLimit(session, indices, stamp);
      break;
    }

    case 'smooth': {
      // Towards the average of the clay within a sphere a fraction of the
      // brush across, not of the vertex's own neighbours. Those are one edge
      // away, so a dab moved a vertex a fraction of an edge: on clay that
      // dynamic topology had refined to half a millimetre, three passes along
      // a 2 mm groove left it deeper than they found it. A fixed fraction of
      // the radius smooths what is the brush's size whatever the mesh is.
      // Read from a copy, because smoothing in place would let a vertex
      // already moved this pass drag the others further than asked.
      // Each vertex counts for the area it stands for, not one each. A carve
      // leaves its groove thick with vertices and the clay beside it with a
      // few big triangles, and counted one each the groove outvoted the clay:
      // the average sat inside the groove, and smoothing stopped a third of
      // the way to filling it.
      if (!session.vertexArea || session.vertexAreaTopology !== mesh.topologyRevision) {
        session.vertexArea = vertexAreas(mesh);
        session.vertexAreaTopology = mesh.topologyRevision;
      }
      const area = session.vertexArea;
      const reach = radius * SMOOTH_REACH;
      const reach2 = reach * reach;
      const deltas = new Float32Array(indices.length * 3);
      const near: number[] = [];
      // One step of averaging, scaled by `factor`. Taubin's pair below: a
      // step towards the average, then a slightly larger one away from it.
      // Averaging alone also pulls a curved surface in towards its centre,
      // and only under the brush, so on coarse clay each dab dug a dent and
      // the surface got rougher, not smoother. The second step puts the broad
      // curve back while bumps and grooves narrower than the sphere stay gone.
      const step = (factor: number) => {
        for (let k = 0; k < indices.length; k++) {
          const i = indices[k];
          const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
          near.length = 0;
          queryRadius(mesh, session.hash, x, y, z, reach, near);
          let ax = 0, ay = 0, az = 0, total = 0;
          for (const n of near) {
            const dx = positions[n * 3] - x, dy = positions[n * 3 + 1] - y, dz = positions[n * 3 + 2] - z;
            const t = 1 - (dx * dx + dy * dy + dz * dz) / reach2;
            if (t <= 0) continue;
            const w = t * t * area[n];
            ax += positions[n * 3] * w; ay += positions[n * 3 + 1] * w; az += positions[n * 3 + 2] * w;
            total += w;
          }
          const w = total > 0 ? weights[k] * factor : 0;
          deltas[k * 3] = total > 0 ? (ax / total - x) * w : 0;
          deltas[k * 3 + 1] = total > 0 ? (ay / total - y) * w : 0;
          deltas[k * 3 + 2] = total > 0 ? (az / total - z) * w : 0;
        }
        for (let k = 0; k < indices.length; k++) {
          const i = indices[k];
          positions[i * 3] += deltas[k * 3];
          positions[i * 3 + 1] += deltas[k * 3 + 1];
          positions[i * 3 + 2] += deltas[k * 3 + 2];
        }
      };
      const lambda = 0.6 * strength;
      step(lambda);
      step(-lambda * TAUBIN_MU_RATIO);
      break;
    }

    case 'flatten': {
      // The plane is the weighted average position under the brush, with the
      // brush normal — so it flattens onto the surface's own local plane rather
      // than onto whatever plane the camera happens to be looking down.
      let px = 0, py = 0, pz = 0, total = 0;
      for (let k = 0; k < indices.length; k++) {
        const i = indices[k];
        const w = weights[k];
        px += positions[i * 3] * w;
        py += positions[i * 3 + 1] * w;
        pz += positions[i * 3 + 2] * w;
        total += w;
      }
      if (total < 1e-9) break;
      px /= total; py /= total; pz /= total;

      for (let k = 0; k < indices.length; k++) {
        const i = indices[k];
        const d =
          (px - positions[i * 3]) * stamp.nx +
          (py - positions[i * 3 + 1]) * stamp.ny +
          (pz - positions[i * 3 + 2]) * stamp.nz;
        const w = weights[k] * strength;
        positions[i * 3] += stamp.nx * d * w;
        positions[i * 3 + 1] += stamp.ny * d * w;
        positions[i * 3 + 2] += stamp.nz * d * w;
      }
      break;
    }

    case 'pinch': {
      // Towards the brush axis, in the plane of the surface. Pulling along the
      // normal as well would just be a dent; what sharpens an edge is bringing
      // material in sideways.
      for (let k = 0; k < indices.length; k++) {
        const i = indices[k];
        let vx = stamp.x - positions[i * 3];
        let vy = stamp.y - positions[i * 3 + 1];
        let vz = stamp.z - positions[i * 3 + 2];
        const along = vx * stamp.nx + vy * stamp.ny + vz * stamp.nz;
        vx -= stamp.nx * along;
        vy -= stamp.ny * along;
        vz -= stamp.nz * along;
        const w = weights[k] * strength * 0.5 * sign;
        positions[i * 3] += vx * w;
        positions[i * 3 + 1] += vy * w;
        positions[i * 3 + 2] += vz * w;
      }
      break;
    }

    case 'grab': {
      const gx = stamp.dx ?? 0;
      const gy = stamp.dy ?? 0;
      const gz = stamp.dz ?? 0;
      for (let k = 0; k < indices.length; k++) {
        const i = indices[k];
        const w = weights[k];
        positions[i * 3] += gx * w;
        positions[i * 3 + 1] += gy * w;
        positions[i * 3 + 2] += gz * w;
      }
      // The surface has just been stretched between where the grab started and
      // where it is now, and that is the part with too few vertices in it. See
      // beginStroke: this is what makes a pulled limb a limb.
      if (settings.dynamicTopology && session.grabOrigin[channel]) {
        refineAlongDrag(session, settings, stamp, radius, channel);
      }
      break;
    }
  }

  if (dabStart) {
    if (!session.vertexFaces || session.vertexFaces.topologyRevision !== mesh.topologyRevision) {
      session.vertexFaces = buildVertexFaces(mesh.faces, mesh.faceCount, mesh.vertexCount, mesh.topologyRevision);
    }
    keepFromFolding(mesh.positions, mesh.faces, session.vertexFaces, indices, dabStart, [stamp.nx, stamp.ny, stamp.nz]);
  }

  for (let k = 0; k < indices.length; k++) {
    const i = indices[k];
    const o = session.dispOrigin.get(i);
    if (!o) continue;
    const d = Math.hypot(
      mesh.positions[i * 3] - o[0],
      mesh.positions[i * 3 + 1] - o[1],
      mesh.positions[i * 3 + 2] - o[2],
    );
    if (d > session.maxDisplacement) session.maxDisplacement = d;
  }

  // A depth-limited dab stretches the edges that cross its wall, from the rim
  // down to the floor; split those too, so the next dab has a wall to shape
  // instead of a few long slivers. Refining only appends, so layerStart holds.
  if (session.layerStart && settings.dynamicTopology && mesh.vertexCount < budget) {
    const split = refineInRadius(mesh, stamp.x, stamp.y, stamp.z, radius, target * 1.5, onMidpoint);
    if (split > 0) {
      session.topologyChanged = true;
      session.hash = buildSpatialHash(mesh, Math.max(radius * 0.5, 1e-4));
      session.adjacency = buildAdjacency(mesh);
      recomputeNormals(mesh);
      mesh.revision++;
      return;
    }
  }

  rehashVertices(mesh, session.hash, indices);
  mesh.revision++;
}

/**
 * Subdivide the surface a grab has drawn out, along the span it was dragged.
 *
 * Refining under the brush (what every other brush does) is no use here: the
 * vertices that need company are the ones strung out behind the tip. Walking the
 * segment in brush-sized steps covers the whole neck of the limb, and refining
 * appends, so the indices the drag is holding stay valid.
 *
 * Refine only, never collapse: decimation removes vertices, and the grab is
 * holding a list of indices that would no longer mean what it thinks.
 */
function refineAlongDrag(
  session: SculptSession,
  settings: BrushSettings,
  stamp: BrushStamp,
  radius: number,
  channel: number,
): void {
  const { mesh } = session;
  const origin = session.grabOrigin[channel]!;
  const budget = settings.maxVertices ?? DEFAULT_BRUSH.maxVertices;
  if (mesh.vertexCount >= budget) {
    session.hitVertexBudget = true;
    return;
  }

  const tipX = stamp.x + (stamp.dx ?? 0);
  const tipY = stamp.y + (stamp.dy ?? 0);
  const tipZ = stamp.z + (stamp.dz ?? 0);
  const spanX = tipX - origin[0];
  const spanY = tipY - origin[1];
  const spanZ = tipZ - origin[2];
  const span = Math.hypot(spanX, spanY, spanZ);

  const target = Math.max(1e-5, radius * Math.max(0.05, settings.detail));
  // One sample per brush-width along the span, so consecutive spheres overlap;
  // capped because a very long drag should not cost an unbounded number of
  // passes over the mesh.
  const steps = Math.min(8, Math.max(1, Math.ceil(span / Math.max(radius, 1e-6))));

  /*
   * The new vertices join the grab. A midpoint between two held vertices that
   * was left behind stayed at the root while its parents travelled on with the
   * cursor, and the faces between them folded back through the limb — faces
   * the renderer culls, so the pulled limb went see-through in patches. Each
   * midpoint is held with the average of its parents' weights (an unheld
   * parent counting as zero), which is where it would be had it been there
   * from the start.
   */
  const held = session.grabbed[channel];
  const heldWeights = session.grabWeights[channel];
  const weightOf = new Map<number, number>();
  if (held && heldWeights) for (let k = 0; k < held.length; k++) weightOf.set(held[k], heldWeights[k]);
  const joined: number[] = [];
  const joinedWeights: number[] = [];
  const onMidpoint = (mid: number, a: number, b: number) => {
    const wa = weightOf.get(a);
    const wb = weightOf.get(b);
    if (wa === undefined && wb === undefined) return;
    const w = ((wa ?? 0) + (wb ?? 0)) / 2;
    weightOf.set(mid, w);
    joined.push(mid);
    joinedWeights.push(w);
  };

  let split = 0;
  for (let step = 0; step <= steps; step++) {
    if (mesh.vertexCount >= budget) {
      session.hitVertexBudget = true;
      break;
    }
    const t = step / steps;
    split += refineInRadius(
      mesh,
      origin[0] + spanX * t,
      origin[1] + spanY * t,
      origin[2] + spanZ * t,
      radius,
      target * 1.5,
      onMidpoint,
    );
  }

  if (joined.length > 0 && held && heldWeights) {
    session.grabbed[channel] = held.concat(joined);
    const grown = new Float32Array(heldWeights.length + joinedWeights.length);
    grown.set(heldWeights);
    grown.set(joinedWeights, heldWeights.length);
    session.grabWeights[channel] = grown;
  }

  if (split > 0) {
    session.topologyChanged = true;
    session.hash = buildSpatialHash(mesh, Math.max(radius * 0.5, 1e-4));
    session.adjacency = buildAdjacency(mesh);
  }
}

/**
 * A stroke's worth of history.
 *
 * `positions` is the delta form — the vertices the stroke moved, and where they
 * were — which is what a stroke costs when nothing was added or removed.
 * `mesh` is the fallback for a stroke that changed the topology, where there is
 * no index to move back to.
 */
export interface SculptUndoEntry {
  indices: Int32Array | null;
  positions: Float32Array | null;
  mesh: SculptMesh | null;
}

/** Closes a stroke and returns what it would take to put the mesh back. */
export function endStroke(session: SculptSession): SculptUndoEntry | null {
  recomputeNormals(session.mesh);

  if (session.topologyChanged && session.before) {
    return { indices: null, positions: null, mesh: session.before };
  }
  if (session.undoIndices.length === 0) return null;

  return {
    indices: Int32Array.from(session.undoIndices),
    positions: Float32Array.from(session.undoPositions),
    mesh: null,
  };
}

/** Puts a mesh back to before a stroke, and returns the entry that redoes it. */
export function applyUndo(mesh: SculptMesh, entry: SculptUndoEntry): SculptUndoEntry {
  if (entry.mesh) {
    const redo: SculptUndoEntry = { indices: null, positions: null, mesh: cloneSculptMesh(mesh) };
    mesh.positions = entry.mesh.positions.slice();
    mesh.vertexCount = entry.mesh.vertexCount;
    mesh.faces = entry.mesh.faces.slice();
    mesh.faceCount = entry.mesh.faceCount;
    mesh.topologyRevision++;
    mesh.revision++;
    recomputeNormals(mesh);
    return redo;
  }

  const indices = entry.indices!;
  const positions = entry.positions!;
  const redoPositions = new Float32Array(positions.length);
  for (let k = 0; k < indices.length; k++) {
    const i = indices[k];
    redoPositions[k * 3] = mesh.positions[i * 3];
    redoPositions[k * 3 + 1] = mesh.positions[i * 3 + 1];
    redoPositions[k * 3 + 2] = mesh.positions[i * 3 + 2];
    mesh.positions[i * 3] = positions[k * 3];
    mesh.positions[i * 3 + 1] = positions[k * 3 + 1];
    mesh.positions[i * 3 + 2] = positions[k * 3 + 2];
  }
  mesh.revision++;
  recomputeNormals(mesh);
  return { indices, positions: redoPositions, mesh: null };
}

// ---------------------------------------------------------------------------
// Picking
// ---------------------------------------------------------------------------

export interface RayHit {
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
  face: number;
  distance: number;
}

/**
 * The nearest front-facing triangle a ray enters.
 *
 * The renderer's own raycaster could answer this, but it answers it against the
 * buffer geometry it was handed, which during a stroke is a frame behind the
 * mesh. Asking the mesh directly is what keeps the brush landing where the
 * cursor is rather than where it was.
 */
export function raycastMesh(
  mesh: SculptMesh,
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number
): RayHit | null {
  const { positions, faces, faceCount } = mesh;
  let best: RayHit | null = null;

  for (let f = 0; f < faceCount; f++) {
    const a = faces[f * 3] * 3;
    const b = faces[f * 3 + 1] * 3;
    const c = faces[f * 3 + 2] * 3;

    const e1x = positions[b] - positions[a];
    const e1y = positions[b + 1] - positions[a + 1];
    const e1z = positions[b + 2] - positions[a + 2];
    const e2x = positions[c] - positions[a];
    const e2y = positions[c + 1] - positions[a + 1];
    const e2z = positions[c + 2] - positions[a + 2];

    // Möller-Trumbore.
    const px = dy * e2z - dz * e2y;
    const py = dz * e2x - dx * e2z;
    const pz = dx * e2y - dy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(det) < 1e-12) continue;

    const inv = 1 / det;
    const tx = ox - positions[a];
    const ty = oy - positions[a + 1];
    const tz = oz - positions[a + 2];
    const u = (tx * px + ty * py + tz * pz) * inv;
    if (u < 0 || u > 1) continue;

    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * inv;
    if (v < 0 || u + v > 1) continue;

    const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
    if (t <= 1e-7) continue;
    if (best && t >= best.distance) continue;

    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;

    best = {
      x: ox + dx * t,
      y: oy + dy * t,
      z: oz + dz * t,
      nx, ny, nz,
      face: f,
      distance: t,
    };
  }

  return best;
}

// ---------------------------------------------------------------------------
// Handing the mesh back to the app
// ---------------------------------------------------------------------------

/**
 * The two vertex arrays a `SceneGeom` of type 'mesh' carries.
 *
 * `renderVertices` is the Z-up sculpting space itself; `vertices` is the
 * Three.js Y-up copy (x, z, -y) that the MJCF builder and the static render
 * path expect. Keeping both in step here is what lets a sculpted body go
 * through export, simulation and machining without any of them knowing.
 */
export function toSceneGeom(mesh: SculptMesh): { vertices: number[]; renderVertices: number[]; faces: number[] } {
  const renderVertices: number[] = new Array(mesh.vertexCount * 3);
  const vertices: number[] = new Array(mesh.vertexCount * 3);

  for (let i = 0; i < mesh.vertexCount; i++) {
    const x = mesh.positions[i * 3];
    const y = mesh.positions[i * 3 + 1];
    const z = mesh.positions[i * 3 + 2];
    renderVertices[i * 3] = x;
    renderVertices[i * 3 + 1] = y;
    renderVertices[i * 3 + 2] = z;
    vertices[i * 3] = x;
    vertices[i * 3 + 1] = z;
    vertices[i * 3 + 2] = -y;
  }

  const faces: number[] = new Array(mesh.faceCount * 3);
  for (let i = 0; i < mesh.faceCount * 3; i++) faces[i] = mesh.faces[i];

  return { vertices, renderVertices, faces };
}

/** Rebuilds a sculpting mesh from what a `SceneGeom` stored. */
export function fromSceneGeom(renderVertices: ArrayLike<number>, faces: ArrayLike<number>): SculptMesh {
  return createSculptMesh(renderVertices, faces);
}

/** Axis-aligned bounds, for framing the camera and for reporting size. */
export function meshBounds(mesh: SculptMesh): { min: [number, number, number]; max: [number, number, number] } {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.vertexCount; i++) {
    for (let k = 0; k < 3; k++) {
      const value = mesh.positions[i * 3 + k];
      if (value < min[k]) min[k] = value;
      if (value > max[k]) max[k] = value;
    }
  }
  if (mesh.vertexCount === 0) return { min: [0, 0, 0], max: [0, 0, 0] };
  return { min, max };
}

/**
 * Whether the surface is closed — every edge shared by exactly two triangles.
 *
 * A sculpt that fails this cannot be printed or machined from, and the failure
 * is silent everywhere else: the renderer draws an open mesh quite happily, and
 * the first anyone hears of it is a slicer refusing the file. Cheap to check
 * here, so it is checked here.
 */
export function isWatertight(mesh: SculptMesh): boolean {
  return facesWatertight(mesh.faces, mesh.faceCount);
}

/** isWatertight on a bare index list, for a mesh that is not a SculptMesh. */
export function facesWatertight(faces: ArrayLike<number>, faceCount = Math.floor(faces.length / 3)): boolean {
  const counts = new Map<number, number>();
  for (let f = 0; f < faceCount; f++) {
    for (let e = 0; e < 3; e++) {
      const a = faces[f * 3 + e];
      const b = faces[f * 3 + ((e + 1) % 3)];
      const key = edgeKey(a, b);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  for (const count of counts.values()) if (count !== 2) return false;
  return true;
}

/**
 * The separate pieces of a mesh — its connected components, joined through
 * shared vertices — largest first by surface area, each renumbered into a
 * mesh of its own.
 *
 * A mesh the scissors have cut in two is still one mesh, and one body, until
 * this splits it: nothing can be deleted or moved on its own, and a brush
 * reaches across the gap and pulls both pieces at once.
 */
export function splitComponents(mesh: SculptMesh): SculptMesh[] {
  const { faces, faceCount, vertexCount, positions } = mesh;
  const parent = new Int32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) parent[i] = i;
  const find = (v: number): number => {
    while (parent[v] !== v) { parent[v] = parent[parent[v]]; v = parent[v]; }
    return v;
  };
  for (let f = 0; f < faceCount; f++) {
    const a = find(faces[f * 3]);
    const b = find(faces[f * 3 + 1]);
    const c = find(faces[f * 3 + 2]);
    if (a !== b) parent[b] = a;
    const ra = find(a);
    if (ra !== c) parent[c] = ra;
  }

  // Faces per root, in the order first met.
  const byRoot = new Map<number, number[]>();
  for (let f = 0; f < faceCount; f++) {
    const root = find(faces[f * 3]);
    let list = byRoot.get(root);
    if (!list) { list = []; byRoot.set(root, list); }
    list.push(f);
  }
  if (byRoot.size < 2) return [mesh];

  const pieces: SculptMesh[] = [];
  const remap = new Int32Array(vertexCount).fill(-1);
  for (const list of byRoot.values()) {
    const piecePositions: number[] = [];
    const pieceFaces = new Uint32Array(list.length * 3);
    const used: number[] = [];
    list.forEach((f, k) => {
      for (let e = 0; e < 3; e++) {
        const v = faces[f * 3 + e];
        if (remap[v] < 0) {
          remap[v] = used.length;
          used.push(v);
          piecePositions.push(positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]);
        }
        pieceFaces[k * 3 + e] = remap[v];
      }
    });
    for (const v of used) remap[v] = -1;
    pieces.push(createSculptMesh(piecePositions, pieceFaces));
  }
  // By surface area, not face count: dynamic topology makes density follow
  // the brush, so a small piece that was worked on can have more triangles
  // than a large one that was not.
  const area = new Map(pieces.map((p) => [p, surfaceArea(p)]));
  return pieces.sort((a, b) => area.get(b)! - area.get(a)!);
}

function surfaceArea(mesh: SculptMesh): number {
  const { positions: p, faces, faceCount } = mesh;
  let total = 0;
  for (let f = 0; f < faceCount; f++) {
    const a = faces[f * 3] * 3, b = faces[f * 3 + 1] * 3, c = faces[f * 3 + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    total += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
  }
  return total;
}

/** How many separate pieces a mesh is in, without building them. */
export function countComponents(mesh: SculptMesh): number {
  const { faces, faceCount, vertexCount } = mesh;
  const parent = new Int32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) parent[i] = i;
  const find = (v: number): number => {
    while (parent[v] !== v) { parent[v] = parent[parent[v]]; v = parent[v]; }
    return v;
  };
  const used = new Uint8Array(vertexCount);
  for (let f = 0; f < faceCount * 3; f += 3) {
    const a = find(faces[f]), b = find(faces[f + 1]);
    if (a !== b) parent[b] = a;
    const r = find(a), c = find(faces[f + 2]);
    if (r !== c) parent[c] = r;
    used[faces[f]] = used[faces[f + 1]] = used[faces[f + 2]] = 1;
  }
  let count = 0;
  for (let i = 0; i < vertexCount; i++) if (used[i] && find(i) === i) count++;
  return count;
}
