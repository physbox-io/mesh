import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('mcp-docs.json cloth schema invariants', () => {
  const docsPath = resolve(__dirname, '../mcp-docs.json');

  it('parses as valid JSON and keeps schema.cloth.editing <= 1700 chars', () => {
    const raw = readFileSync(docsPath, 'utf8');
    const docs = JSON.parse(raw) as {
      schema?: { cloth?: Record<string, string> };
    };
    const editing = docs.schema?.cloth?.editing;
    expect(typeof editing).toBe('string');
    expect(editing!.length, 'schema.cloth.editing exceeds 1700 char cap').toBeLessThanOrEqual(1700);
  });

  it('retains essential cloth editing terms, parameters, and units', () => {
    const docs = JSON.parse(readFileSync(docsPath, 'utf8')) as {
      schema: { cloth: { editing: string } };
    };
    const editing = docs.schema.cloth.editing;
    const requiredTerms = [
      'attached',
      'outline',
      'mm',
      'along?',
      'sewn?',
      'span?',
      'repeat?',
      'joins?',
      'tacked?',
      'worn?',
      'wornTris?',
      'lies?',
      'pressed?',
      'trims?',
      'material?',
      'materialOverrides?',
      'rgba?',
      'pattern?',
      'bend?',
      'fit?',
      'pushedBack?',
      'elastics?',
      'physics_detach_piece',
      'round: true',
      'outlines',
      'pieceDetails',
      'mirror?',
      'pieceFabrics',
    ];
    for (const term of requiredTerms) {
      expect(editing, `missing term: ${term}`).toContain(term);
    }
  });
});
