import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { bodyFormNode, garmentNode } from '../src/utils/cloth/clothNodes';
import { chainLineRuns, clothModel } from '../src/utils/cloth/clothModel';
import { clothSpecProblems } from '../src/utils/cloth/clothValidate';
import { clothFromMcp, clothToMcp } from '../src/utils/cloth/clothUnits';
import { ClothSim } from '../src/utils/cloth/xpbd';
import { clothRun } from './clothSimHarness';
import type { ClothSpec } from '../src/types/cloth';

const I = new THREE.Matrix4();

function makeTopAndSkirt(tie: NonNullable<ClothSpec['ties']>[number]) {
  const form = bodyFormNode('form', 'form', { figure: 'female' });
  const skirt = garmentNode('skirt', 'skirt', { garment: 'skirt', length: 0.45 }, form, { layer: 0 });
  // length is metres below the waist: 0.01 puts the top's hem right at the skirt's waist line.
  const top = garmentNode('top', 'top', { garment: 'tshirt', length: 0.01, ease: 0.04 }, form, { layer: 0 });
  top.cloth = { ...top.cloth!, ties: [tie] };
  return { form, top, skirt };
}

describe('Cross-garment sewing along named lines', () => {
  it('sews a top hem to a skirt top/waist along named lines and holds the seam closed in simulation', async () => {
    const { form, top, skirt } = makeTopAndSkirt({
      name: 'waist_join',
      line: 'hem',
      toCloth: 'skirt',
      toLine: 'top',
    });

    const mTop = clothModel(top, I, [form, skirt, top]);
    const mSkirt = clothModel(skirt, I, [form, skirt, top]);
    expect(mTop.warnings ?? []).toEqual([]);
    expect(mSkirt.warnings ?? []).toEqual([]);

    const topHemVerts = new Set(chainLineRuns(mTop.lines ?? [], 'hem').flatMap((r) => r.run));
    const skirtTopVerts = new Set(chainLineRuns(mSkirt.lines ?? [], 'top').flatMap((r) => r.run));
    expect(topHemVerts.size).toBeGreaterThan(8);
    expect(skirtTopVerts.size).toBeGreaterThan(8);

    // Every generated tie spec sits on top's hem and targets skirt's top line.
    expect(mTop.ties.length).toBe(topHemVerts.size);
    for (const t of mTop.ties) {
      expect(topHemVerts.has(t.particle)).toBe(true);
      expect(t.cloth).toBe('skirt');
      expect(t.toLine).toBe('top');
    }

    // Run full ClothWorld + MuJoCo simulation and inspect bound stitches and settled gap.
    const r = await clothRun([form, skirt, top]);
    expect(r.world.warnings).toEqual([]);

    const simAny = r.sim as unknown as {
      pieces: { model: { name: string }; base: number }[];
      stitches: Int32Array;
      tieStitches: { k: number; from: number; to: number }[];
      x: Float64Array;
    };
    const topPiece = simAny.pieces.find((p) => p.model.name === 'top')!;
    const skirtPiece = simAny.pieces.find((p) => p.model.name === 'skirt')!;
    expect(simAny.tieStitches.length).toBe(Math.min(topHemVerts.size, skirtTopVerts.size));

    // Every cross-garment stitch connects a top hem particle to a skirt top/waist particle.
    for (const ts of simAny.tieStitches) {
      const a = simAny.stitches[2 * ts.k] - topPiece.base;
      const b = simAny.stitches[2 * ts.k + 1] - skirtPiece.base;
      expect(topHemVerts.has(a)).toBe(true);
      expect(skirtTopVerts.has(b)).toBe(true);
    }

    // Step forward under gravity and verify the seam stays cleanly joined.
    r.run(0.3);
    let maxGap = 0, sumGap = 0;
    for (const ts of simAny.tieStitches) {
      const ia = 3 * simAny.stitches[2 * ts.k];
      const ib = 3 * simAny.stitches[2 * ts.k + 1];
      const gap = Math.hypot(
        simAny.x[ia] - simAny.x[ib],
        simAny.x[ia + 1] - simAny.x[ib + 1],
        simAny.x[ia + 2] - simAny.x[ib + 2],
      );
      if (gap > maxGap) maxGap = gap;
      sumGap += gap;
    }
    const meanGap = sumGap / simAny.tieStitches.length;
    expect(meanGap).toBeLessThan(0.004);
    expect(maxGap).toBeLessThan(0.008);
  }, 120_000);

  it('respects span, wrapping closed-line span, toSpan, auto-orientation, and explicit reverse', () => {
    // Partial span selects a strict subset of the full hem.
    const full = makeTopAndSkirt({ line: 'hem', toCloth: 'skirt', toLine: 'waist' });
    const partial = makeTopAndSkirt({
      line: 'hem',
      span: [0.15, 0.45],
      toCloth: 'skirt',
      toLine: 'waist',
      toSpan: [0.15, 0.45],
    });
    const mFull = clothModel(full.top, I, [full.form, full.skirt, full.top]);
    const mPart = clothModel(partial.top, I, [partial.form, partial.skirt, partial.top]);
    expect(mPart.ties.length).toBeGreaterThan(2);
    expect(mPart.ties.length).toBeLessThan(mFull.ties.length);

    // Wrapping span [0.9, 0.1] selects vertices across the front (-y side).
    const wrap = makeTopAndSkirt({
      line: 'hem',
      span: [0.9, 0.1],
      toCloth: 'skirt',
      toLine: 'waist',
      toSpan: [0.9, 0.1],
    });
    const mWrap = clothModel(wrap.top, I, [wrap.form, wrap.skirt, wrap.top]);
    expect(mWrap.ties.length).toBeGreaterThan(2);
    expect(mWrap.ties.length).toBeLessThan(mFull.ties.length);
    const avgY = mWrap.ties.reduce((acc, t) => acc + mWrap.x0[3 * t.particle + 1], 0) / mWrap.ties.length;
    expect(avgY).toBeLessThan(0);

    // Auto-orientation minimizes initial stitch length; explicit reverse flips it and increases length.
    const mSkirt = clothModel(partial.skirt, I, [partial.form, partial.skirt, partial.top]);
    const reversed = makeTopAndSkirt({
      line: 'hem',
      span: [0.15, 0.45],
      toCloth: 'skirt',
      toLine: 'waist',
      toSpan: [0.15, 0.45],
      reverse: true,
    });
    const mRev = clothModel(reversed.top, I, [reversed.form, reversed.skirt, reversed.top]);

    const meanInitialGap = (sim: ClothSim) => {
      const s = sim as unknown as {
        stitches: Int32Array;
        tieStitches: { k: number }[];
        x: Float64Array;
      };
      let sum = 0;
      for (const ts of s.tieStitches) {
        const ia = 3 * s.stitches[2 * ts.k];
        const ib = 3 * s.stitches[2 * ts.k + 1];
        sum += Math.hypot(s.x[ia] - s.x[ib], s.x[ia + 1] - s.x[ib + 1], s.x[ia + 2] - s.x[ib + 2]);
      }
      return sum / Math.max(1, s.tieStitches.length);
    };

    const simAuto = new ClothSim([mSkirt, mPart], []);
    const simRev = new ClothSim([mSkirt, mRev], []);
    expect(meanInitialGap(simAuto)).toBeLessThan(meanInitialGap(simRev));
  });

  it('validates tie fields and emits warnings when line or toLine does not exist', () => {
    // Validation errors
    expect(clothSpecProblems({ ties: [{}] }).length).toBeGreaterThan(0);
    expect(clothSpecProblems({ ties: [{ line: 'hem', toLine: 'waist' }] }).some((p) => p.includes('toCloth'))).toBe(true);
    expect(clothSpecProblems({ ties: [{ line: 'hem', span: [-0.1, 0.5] }] }).some((p) => p.includes('span'))).toBe(true);
    expect(clothSpecProblems({ ties: [{ line: 'hem', toCloth: 'skirt', toLine: 'top', toSpan: [0, 1.5] }] }).some((p) => p.includes('toSpan'))).toBe(true);
    expect(clothSpecProblems({ ties: [{ line: 'hem', toCloth: 'skirt', toLine: 'top', reverse: 'yes' }] }).some((p) => p.includes('reverse'))).toBe(true);

    // Valid named-line tie
    expect(clothSpecProblems({
      ties: [{ line: 'hem', span: [0.1, 0.9], toCloth: 'skirt', toLine: 'waist', toSpan: [0.1, 0.9], reverse: false }],
    })).toEqual([]);

    // Runtime warning for nonexistent source `line`
    const badSrc = makeTopAndSkirt({ line: 'no_such_line', toCloth: 'skirt', toLine: 'top' });
    const mBadSrc = clothModel(badSrc.top, I, [badSrc.form, badSrc.skirt, badSrc.top]);
    expect(mBadSrc.ties).toEqual([]);
    expect((mBadSrc.warnings ?? []).some((w) => w.includes('no_such_line'))).toBe(true);

    // Runtime warning for nonexistent target `toLine`
    const badTgt = makeTopAndSkirt({ line: 'hem', toCloth: 'skirt', toLine: 'no_such_target_line' });
    const mTop = clothModel(badTgt.top, I, [badTgt.form, badTgt.skirt, badTgt.top]);
    const mSkirt = clothModel(badTgt.skirt, I, [badTgt.form, badTgt.skirt, badTgt.top]);
    const sim = new ClothSim([mSkirt, mTop], []);
    expect(sim.warnings.some((w) => w.includes('no_such_target_line'))).toBe(true);
    expect((sim as unknown as { tieStitches: unknown[] }).tieStitches).toHaveLength(0);
  });

  it('round-trips new ClothTie fields through clothFromMcp and clothToMcp', () => {
    const mcpSpec: ClothSpec = {
      ties: [{
        name: 'join',
        line: 'hem',
        span: [0.2, 0.8],
        at: 0.5,
        anchor: [100, 200, 1000],
        toCloth: 'skirt',
        toLine: 'waist',
        toSpan: [0.1, 0.9],
        reverse: true,
      }],
    };
    const stored = clothFromMcp(mcpSpec);
    expect(stored.ties![0]).toEqual({
      name: 'join',
      line: 'hem',
      span: [0.2, 0.8],
      at: 0.5,
      anchor: [0.1, 0.2, 1],
      toCloth: 'skirt',
      toLine: 'waist',
      toSpan: [0.1, 0.9],
      reverse: true,
    });
    expect(clothToMcp(stored)).toEqual(mcpSpec);
  });
});
