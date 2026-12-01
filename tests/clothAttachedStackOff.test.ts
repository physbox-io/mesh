import { describe, expect, it } from 'vitest';
import { attachedPieces, stackLayerOffset } from '../src/utils/cloth/garmentAttached';
import { fabricMaterial } from '../src/utils/cloth/clothMesh';
import type { FabricName, GarmentAttachment } from '../src/types/cloth';

/**
 * Simple flat vertical host panel in the XZ plane (y = 0, outward normal -Y),
 * x in [0, 0.4], z in [0, 0.3], with a free bottom edge (`hem`, z = 0) and an
 * interior horizontal line (`mid`, z = 0.15).
 */
function makeHostPanel() {
  const nx = 16, nz = 12, W = 0.4, H = 0.3;
  const x: number[][] = [];
  for (let j = 0; j <= nz; j++) {
    for (let i = 0; i <= nx; i++) {
      x.push([(W * i) / nx, 0, (H * j) / nz]);
    }
  }
  const idx = (i: number, j: number) => j * (nx + 1) + i;
  const tris: number[] = [];
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const a = idx(i, j), b = idx(i + 1, j), c = idx(i + 1, j + 1), d = idx(i, j + 1);
      tris.push(a, b, c, a, c, d);
    }
  }
  const hemRun = Array.from({ length: nx + 1 }, (_, i) => idx(i, 0));
  const midRun = Array.from({ length: nx + 1 }, (_, i) => idx(i, nz / 2));
  const runsOf = (along: string) => {
    if (along === 'hem') return [{ run: hemRun, closed: false }];
    if (along === 'mid') return [{ run: midRun, closed: false }];
    return [];
  };
  const normalOf = () => [0, -1, 0];
  return { x, tris, runsOf, normalOf };
}

function rectAttachment(name: string, along: string, opts: Partial<GarmentAttachment> = {}): GarmentAttachment {
  return {
    name,
    along,
    outline: [[0, 0], [0.16, 0], [0.16, 0.06], [0, 0.06]],
    sewn: [0, 1],
    ...opts,
  };
}

function meanTackOffset(tacks: { offset: number }[]): number {
  expect(tacks.length).toBeGreaterThan(0);
  return tacks.reduce((s, tk) => s + tk.offset, 0) / tacks.length;
}

describe('attachedPieces thickness-derived stack offset', () => {
  it('scales stackLayerOffset monotonically with fabric thickness', () => {
    const tSilk = fabricMaterial('silkCharmeuse').thickness;
    const tJersey = fabricMaterial('jersey').thickness;
    const tDenim = fabricMaterial('denim').thickness;
    const tWool = fabricMaterial('woolMelton').thickness;
    const tQuilted = fabricMaterial('quilted').thickness;

    expect(stackLayerOffset(tSilk)).toBeCloseTo(2 * tSilk + 0.002, 6);
    expect(stackLayerOffset(tJersey)).toBeCloseTo(2 * tJersey + 0.002, 6);
    expect(stackLayerOffset(tSilk, tWool)).toBeCloseTo(tSilk + tWool + 0.002, 6);

    expect(stackLayerOffset(tSilk)).toBeLessThan(stackLayerOffset(tJersey));
    expect(stackLayerOffset(tJersey)).toBeLessThan(stackLayerOffset(tDenim));
    expect(stackLayerOffset(tDenim)).toBeLessThan(stackLayerOffset(tWool));
    expect(stackLayerOffset(tWool)).toBeLessThan(stackLayerOffset(tQuilted));
  });

  it('separates stacked sewn-on pieces by host fabric thickness while leaving single pieces unaffected', () => {
    const host = makeHostPanel();
    const runWith = (mat: FabricName) =>
      attachedPieces(
        [rectAttachment('layer1', 'mid'), rectAttachment('layer2', 'mid')],
        host.runsOf,
        host.x,
        host.tris,
        host.normalOf,
        0.02,
        [0.8, 0.8, 0.8, 1],
        [],
        [],
        new Map(),
        mat,
      );

    const silk = runWith('silkCharmeuse');
    const jersey = runWith('jersey');
    const wool = runWith('woolMelton');

    const offBaseSilk = meanTackOffset(silk[0].tacks);
    const offBaseJersey = meanTackOffset(jersey[0].tacks);
    const offBaseWool = meanTackOffset(wool[0].tacks);
    // Single / first piece is unaffected by fabric thickness.
    expect(offBaseSilk).toBeCloseTo(offBaseJersey, 6);
    expect(offBaseJersey).toBeCloseTo(offBaseWool, 6);

    const stepSilk = meanTackOffset(silk[1].tacks) - offBaseSilk;
    const stepJersey = meanTackOffset(jersey[1].tacks) - offBaseJersey;
    const stepWool = meanTackOffset(wool[1].tacks) - offBaseWool;

    expect(stepSilk).toBeCloseTo(stackLayerOffset(fabricMaterial('silkCharmeuse').thickness), 5);
    expect(stepJersey).toBeCloseTo(stackLayerOffset(fabricMaterial('jersey').thickness), 5);
    expect(stepWool).toBeCloseTo(stackLayerOffset(fabricMaterial('woolMelton').thickness), 5);

    expect(stepSilk).toBeLessThan(stepJersey);
    expect(stepJersey).toBeLessThan(stepWool);
  });

  it('stacks three thick layers cleanly even when the second layer exceeds STACK_NEAR', () => {
    const host = makeHostPanel();
    const tWool = fabricMaterial('woolMelton').thickness;
    const pieces = attachedPieces(
      [rectAttachment('a', 'mid'), rectAttachment('b', 'mid'), rectAttachment('c', 'mid')],
      host.runsOf,
      host.x,
      host.tris,
      host.normalOf,
      0.02,
      [0.8, 0.8, 0.8, 1],
      [],
      [],
      new Map(),
      'woolMelton',
    );

    const o0 = meanTackOffset(pieces[0].tacks);
    const o1 = meanTackOffset(pieces[1].tacks);
    const o2 = meanTackOffset(pieces[2].tacks);
    const expectedStep = stackLayerOffset(tWool, tWool);

    expect(o1 - o0).toBeCloseTo(expectedStep, 5);
    expect(o2 - o1).toBeCloseTo(expectedStep, 5);
  });

  it('does not add stack offset for non-overlapping stretches along the same line', () => {
    const host = makeHostPanel();
    const pieces = attachedPieces(
      [
        rectAttachment('left', 'mid', { outline: [[0, 0], [0.1, 0], [0.1, 0.06], [0, 0.06]], span: [0, 0.35] }),
        rectAttachment('right', 'mid', { outline: [[0, 0], [0.1, 0], [0.1, 0.06], [0, 0.06]], span: [0.65, 1] }),
      ],
      host.runsOf,
      host.x,
      host.tris,
      host.normalOf,
      0.02,
      [0.8, 0.8, 0.8, 1],
      [],
      [],
      new Map(),
      'woolMelton',
    );

    expect(meanTackOffset(pieces[1].tacks)).toBeCloseTo(meanTackOffset(pieces[0].tacks), 6);
  });

  it('accounts for attached piece material and materialOverrides.thickness', () => {
    const host = makeHostPanel();
    const tSilk = fabricMaterial('silkCharmeuse').thickness;
    const tWool = fabricMaterial('woolMelton').thickness;

    // Second piece overrides material to woolMelton on a silk host.
    const matOverride = attachedPieces(
      [rectAttachment('base', 'hem'), rectAttachment('top', 'hem', { material: 'woolMelton' })],
      host.runsOf,
      host.x,
      host.tris,
      host.normalOf,
      0.02,
      [0.8, 0.8, 0.8, 1],
      [],
      [],
      new Map(),
      'silkCharmeuse',
    );
    const stepMatOverride = meanTackOffset(matOverride[1].tacks) - meanTackOffset(matOverride[0].tacks);
    expect(stepMatOverride).toBeCloseTo(stackLayerOffset(tSilk, tWool), 5);

    // Second piece overrides thickness directly via materialOverrides.
    const customThickness = 0.004;
    const thickOverride = attachedPieces(
      [rectAttachment('base', 'hem'), rectAttachment('top', 'hem', { materialOverrides: { thickness: customThickness } })],
      host.runsOf,
      host.x,
      host.tris,
      host.normalOf,
      0.02,
      [0.8, 0.8, 0.8, 1],
      [],
      [],
      new Map(),
      'silkCharmeuse',
    );
    const stepThickOverride = meanTackOffset(thickOverride[1].tacks) - meanTackOffset(thickOverride[0].tacks);
    expect(stepThickOverride).toBeCloseTo(stackLayerOffset(tSilk, customThickness), 5);

    // First piece overrides material to woolMelton; second piece inherits silk host.
    const priorOverride = attachedPieces(
      [rectAttachment('base', 'hem', { material: 'woolMelton' }), rectAttachment('top', 'hem')],
      host.runsOf,
      host.x,
      host.tris,
      host.normalOf,
      0.02,
      [0.8, 0.8, 0.8, 1],
      [],
      [],
      new Map(),
      'silkCharmeuse',
    );
    const stepPriorOverride = meanTackOffset(priorOverride[1].tacks) - meanTackOffset(priorOverride[0].tacks);
    expect(stepPriorOverride).toBeCloseTo(stackLayerOffset(tWool, tSilk), 5);
    expect(stepPriorOverride).toBeGreaterThan(stackLayerOffset(tSilk, tSilk));
  });
});
