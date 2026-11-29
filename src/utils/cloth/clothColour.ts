/**
 * Constraints coloured so that no two of one colour share a particle: every
 * constraint of a colour can be solved at once (one GPU dispatch, a thread
 * each) and the result is exactly Gauss-Seidel in colour order, since none
 * of them reads what another of its colour writes.
 *
 * Greedy, in the constraints' own order: each takes the lowest colour none of
 * its particles has yet. On a cloth mesh that is about one more colour than
 * the most constraints any particle has of the kind.
 */

export interface Colouring {
  /** The constraints in colour order (indices into the kind's own arrays). */
  order: Int32Array;
  /** Colour c is order[start[c]] .. order[start[c + 1]] - 1. */
  start: Int32Array;
}

/** Colours `count` constraints of `stride` particles each (`P[stride * k + q]`) over `n` particles. */
export function colourConstraints(P: ArrayLike<number>, stride: number, n: number): Colouring {
  const count = Math.floor(P.length / stride);
  const colour = new Int32Array(count);
  let words = 2;
  for (;;) {
    const used = new Uint32Array(n * words);
    let most = 0, fits = true;
    for (let k = 0; k < count && fits; k++) {
      let c = -1;
      for (let wd = 0; wd < words && c < 0; wd++) {
        let taken = 0;
        for (let q = 0; q < stride; q++) taken |= used[P[stride * k + q] * words + wd];
        const free = ~taken >>> 0;
        if (free) c = 32 * wd + (31 - Math.clz32(free & -free));
      }
      if (c < 0) { fits = false; break; }
      colour[k] = c;
      for (let q = 0; q < stride; q++) used[P[stride * k + q] * words + (c >> 5)] |= 1 << (c & 31);
      if (c + 1 > most) most = c + 1;
    }
    if (!fits) { words *= 2; continue; }
    // Counting sort by colour, stable: each colour keeps the constraints' own order.
    const start = new Int32Array(most + 1);
    for (let k = 0; k < count; k++) start[colour[k] + 1]++;
    for (let c = 0; c < most; c++) start[c + 1] += start[c];
    const cursor = start.slice(0, most), order = new Int32Array(count);
    for (let k = 0; k < count; k++) order[cursor[colour[k]]++] = k;
    return { order, start };
  }
}
