// ---------------------------------------------------------------------------
// Pull-axis orthonormal rotations (+Z canonical pull frame)
// ---------------------------------------------------------------------------
//
// Sand, Silicone, Slip Cast, and Draft all analyse and build along +Z. When a
// caller asks for another pull axis ('+x', '-x', '+y', '-y', '-z'), we apply a
// proper right-handed 90°/180° rotation (det = +1, so triangle winding and
// signed volumes are strictly preserved) that maps `axis` onto +Z.

export type CardinalPullDirection = '+z' | '-z' | '+x' | '-x' | '+y' | '-y';

export const CARDINAL_PULL_DIRECTIONS: readonly CardinalPullDirection[] = [
  '+z', '-z', '+x', '-x', '+y', '-y',
] as const;

export function isCardinalPullDirection(v: unknown): v is CardinalPullDirection {
  return typeof v === 'string' && (CARDINAL_PULL_DIRECTIONS as readonly string[]).includes(v);
}

/**
 * Right-handed rotation mapping `axis` -> `+z`:
 *   +z: (x, y, z) -> ( x,  y,  z)
 *   -z: (x, y, z) -> ( x, -y, -z)   (180° around X)
 *   +x: (x, y, z) -> (-z,  y,  x)   (-90° around Y)
 *   -x: (x, y, z) -> ( z,  y, -x)   (+90° around Y)
 *   +y: (x, y, z) -> ( x, -z,  y)   (+90° around X)
 *   -y: (x, y, z) -> ( x,  z, -y)   (-90° around X)
 */
export function toPullZ(x: number, y: number, z: number, axis: CardinalPullDirection): [number, number, number] {
  switch (axis) {
    case '+z': return [x, y, z];
    case '-z': return [x, -y, -z];
    case '+x': return [-z, y, x];
    case '-x': return [z, y, -x];
    case '+y': return [x, -z, y];
    case '-y': return [x, z, -y];
  }
}

/** Inverse of `toPullZ`: maps canonical +Z pull frame back to world axes. */
export function fromPullZ(x: number, y: number, z: number, axis: CardinalPullDirection): [number, number, number] {
  switch (axis) {
    case '+z': return [x, y, z];
    case '-z': return [x, -y, -z];
    case '+x': return [z, y, -x];
    case '-x': return [-z, y, x];
    case '+y': return [x, z, -y];
    case '-y': return [x, -z, y];
  }
}

/** Rotates a flat triangle soup (x,y,z triples) in-place or into a new Float64Array. */
export function rotateTrisToPullZ(tris: ArrayLike<number>, axis: CardinalPullDirection): Float64Array {
  const out = new Float64Array(tris.length);
  if (axis === '+z') {
    for (let i = 0; i < tris.length; i++) out[i] = tris[i];
    return out;
  }
  for (let i = 0; i + 2 < tris.length; i += 3) {
    const [rx, ry, rz] = toPullZ(tris[i], tris[i + 1], tris[i + 2], axis);
    out[i] = rx;
    out[i + 1] = ry;
    out[i + 2] = rz;
  }
  return out;
}
