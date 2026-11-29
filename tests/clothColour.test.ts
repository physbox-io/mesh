// Constraint colouring for the GPU solver (utils/cloth/clothColour): no two
// constraints of one colour share a particle, every constraint is coloured
// once, and a cloth mesh needs few colours.

import { describe, expect, it } from 'vitest';
import { colourConstraints } from '../src/utils/cloth/clothColour';

/** A g x g grid's edges (rows, columns, one diagonal) and its hinges across each diagonal. */
function grid(g: number) {
  const id = (i: number, j: number) => i * g + j;
  const edges: number[] = [], hinges: number[] = [];
  for (let i = 0; i < g; i++) for (let j = 0; j < g; j++) {
    if (j + 1 < g) edges.push(id(i, j), id(i, j + 1));
    if (i + 1 < g) edges.push(id(i, j), id(i + 1, j));
    if (i + 1 < g && j + 1 < g) { edges.push(id(i, j), id(i + 1, j + 1)); hinges.push(id(i, j), id(i + 1, j + 1), id(i, j + 1), id(i + 1, j)); }
  }
  return { n: g * g, edges, hinges };
}

function check(P: number[], stride: number, n: number) {
  const { order, start } = colourConstraints(P, stride, n);
  const count = P.length / stride;
  expect(order.length).toBe(count);
  expect(new Set(order).size).toBe(count);
  for (let c = 0; c + 1 < start.length; c++) {
    const seen = new Set<number>();
    for (let r = start[c]; r < start[c + 1]; r++) for (let q = 0; q < stride; q++) {
      const p = P[stride * order[r] + q];
      expect(seen.has(p)).toBe(false);
      seen.add(p);
    }
  }
  return start.length - 1;
}

describe('constraint colouring', () => {
  it('colours a grid cloth\'s edges with none of a colour sharing a particle, in few colours', () => {
    const { n, edges } = grid(40);
    expect(check(edges, 2, n)).toBeLessThanOrEqual(8);
  });

  it('colours four-particle hinges the same way', () => {
    const { n, hinges } = grid(40);
    expect(check(hinges, 4, n)).toBeLessThanOrEqual(12);
  });

  it('takes more than 64 colours where one particle is in that many constraints', () => {
    const P: number[] = [];
    for (let k = 1; k <= 100; k++) P.push(0, k);
    expect(check(P, 2, 101)).toBe(100);
  });

  it('keeps each colour in the constraints\' own order', () => {
    const { n, edges } = grid(10);
    const { order, start } = colourConstraints(edges, 2, n);
    for (let c = 0; c + 1 < start.length; c++) for (let r = start[c] + 1; r < start[c + 1]; r++) expect(order[r]).toBeGreaterThan(order[r - 1]);
  });
});
