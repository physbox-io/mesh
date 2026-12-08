import { describe, expect, it } from 'vitest';
import { appendLathe, generateCastPattern, splitLooseColumn } from '../src/utils/castPatternExporter';
import { metalChain } from '../src/utils/castChain';
import type { SceneGraph } from '../src/types/scene';

/** A block, metres, standing on z = 0. */
function block(w = 0.04, d = 0.03, h = 0.02): SceneGraph {
  return {
    nodes: [{
      id: 'blk', name: 'block', type: 'body', pos: [0, 0, 0],
      geoms: [{ name: 'g', type: 'box', size: [w / 2, d / 2, h / 2], pos: [0, 0, h / 2] }],
      joints: [], children: [],
    }],
  } as unknown as SceneGraph;
}

function stlTris(stl: Uint8Array): number[][] {
  const view = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
  const out: number[][] = [];
  for (let t = 0; t < view.getUint32(80, true); t++) {
    const tri: number[] = [];
    for (let k = 0; k < 9; k++) tri.push(view.getFloat32(84 + t * 50 + 12 + k * 4, true));
    out.push(tri);
  }
  return out;
}

function bounds(tris: number[][]) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const t of tris) for (let k = 0; k < 9; k++) {
    lo[k % 3] = Math.min(lo[k % 3], t[k]);
    hi[k % 3] = Math.max(hi[k % 3], t[k]);
  }
  return { lo, hi };
}

function signedVolume(tris: number[][]): number {
  let v = 0;
  for (const [ax, ay, az, bx, by, bz, cx, cy, cz] of tris) v += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  return v / 6;
}

/** Every edge used once each way: a closed, consistently wound shell. */
function closedAndWound(tris: number[][]): boolean {
  const key = (t: number[], i: number) => [0, 1, 2].map((k) => Math.round(t[i * 3 + k] * 1e4)).join(',');
  const edges = new Map<string, number>();
  for (const t of tris) {
    const v = [key(t, 0), key(t, 1), key(t, 2)];
    for (let i = 0; i < 3; i++) {
      const e = `${v[i]}>${v[(i + 1) % 3]}`;
      edges.set(e, (edges.get(e) ?? 0) + 1);
    }
  }
  for (const [e, n] of edges) {
    const [a, b] = e.split('>');
    if (n !== 1 || edges.get(`${b}>${a}`) !== 1) return false;
  }
  return true;
}

describe('loose sand pins', () => {
  // A column like the downsprue: a well below the parting plane at 10 mm,
  // widening 1.5° from there to the cope top at 60 mm.
  const sprue = [{ z: 0, r: 5 }, { z: 10, r: 5 }, { z: 60, r: 6.3 }];
  const split = splitLooseColumn('sprue', 0, 0, sprue, 10, 14)!;

  it('leaves a stub that narrows toward the cope, its top the bore of the pin', () => {
    expect(split).not.toBeNull();
    const outer = split.stay.filter((s) => s.z >= 10 && s.r > 5);
    const base = outer.find((s) => Math.abs(s.z - 10) < 1e-9)!;
    const top = outer[outer.length - 1];
    // Rises 4 mm clear of the runner top at 14 mm.
    expect(top.z).toBeCloseTo(18, 6);
    expect(top.r).toBeLessThan(base.r);
    // The choke is not narrowed: the stub top is the column's own radius there.
    const columnAtTop = 5 + ((18 - 10) / 50) * 1.3;
    expect(top.r).toBeCloseTo(columnAtTop, 6);
    // The pin goes on with that bore and widens upward from it.
    const pinOuter = split.pin.profile.filter((s) => s.r >= top.r - 1e-9);
    expect(pinOuter[0].r).toBeCloseTo(top.r, 6);
    for (let i = 1; i < pinOuter.length; i++) expect(pinOuter[i].r).toBeGreaterThanOrEqual(pinOuter[i - 1].r - 1e-9);
  });

  it('cuts a socket the spigot fits, with a printable wall round it', () => {
    const socketR = Math.min(...split.stay.filter((s) => s.z > 10 && s.r > 0).map((s) => s.r));
    const spigotR = Math.min(...split.pin.profile.filter((s) => s.r > 0).map((s) => s.r));
    expect(socketR - spigotR).toBeGreaterThanOrEqual(0.15 - 1e-9);
    const stubTopR = split.stay.filter((s) => s.z >= 10).reduce((m, s) => Math.max(m, s.r), 0);
    expect(stubTopR - socketR).toBeGreaterThan(1.2);
    const socketFloor = Math.min(...split.stay.filter((s) => s.z > 10 && s.r === 0).map((s) => s.z));
    const spigotFoot = split.pin.profile[0].z;
    // The spigot bottoms out short of the socket floor, and the socket stays clear of the runner.
    expect(spigotFoot).toBeGreaterThan(socketFloor);
    expect(socketFloor).toBeGreaterThanOrEqual(14);
  });

  it('builds both pieces as closed, outward-wound shells', () => {
    for (const profile of [split.stay, split.pin.profile]) {
      const out: number[] = [];
      appendLathe(out, 3, -2, profile, 24);
      const tris: number[][] = [];
      for (let i = 0; i < out.length; i += 9) tris.push(out.slice(i, i + 9));
      expect(closedAndWound(tris)).toBe(true);
      expect(signedVolume(tris)).toBeGreaterThan(0);
    }
  });

  it('keeps a column too short for a pin fused', () => {
    expect(splitLooseColumn('sprue', 0, 0, [{ z: 0, r: 5 }, { z: 20, r: 5 }], 10, 14)).toBeNull();
  });

  it('is the default: the sprue prints beside the pattern, upside down, its own piece', () => {
    const r = generateCastPattern(block(), { method: 'sand', metalId: 'aluminium' });
    expect(r.success, r.error).toBe(true);
    expect(r.summary.loosePins?.map((p) => p.name)).toEqual(['sprue']);
    expect(r.pinsStl).toBeDefined();
    expect(r.rigStl).toBeDefined();
    const rig = bounds(stlTris(r.rigStl!));
    const plate = bounds(stlTris(r.patternStl));
    const pins = stlTris(r.pinsStl!);
    expect(closedAndWound(pins)).toBe(true);
    expect(signedVolume(pins)).toBeGreaterThan(0);
    // On the plate the pattern is shorter than the rig by the pin, and the pin lies clear of it.
    const patternOnPlate = bounds(stlTris(r.patternStl).filter((t) => Math.max(t[0], t[3], t[6]) <= rig.hi[0] + 1e-3));
    expect(patternOnPlate.hi[2]).toBeLessThan(rig.hi[2] - 10);
    expect(plate.hi[0]).toBeGreaterThan(rig.hi[0] + 10);
    // The pin's wide top is on the bed.
    const pin = bounds(pins);
    expect(pin.lo[2]).toBeCloseTo(0, 4);
    expect(pin.hi[2]).toBeCloseTo(r.summary.loosePins![0].heightMm, 0);
  });

  it('fuses them when asked, as before', () => {
    const r = generateCastPattern(block(), { method: 'sand', metalId: 'aluminium', sandPins: 'fused' });
    expect(r.success, r.error).toBe(true);
    expect(r.pinsStl).toBeUndefined();
    expect(r.rigStl).toBeUndefined();
    expect(r.summary.loosePins).toEqual([]);
    expect(bounds(stlTris(r.patternStl)).hi[2]).toBeCloseTo(r.summary.sprueHeightMm, 1);
  });

  it('makes an open riser a pin too, and leaves a blind one on the pattern', () => {
    const open = generateCastPattern(block(0.06, 0.03, 0.02), { method: 'sand', metalId: 'aluminium', riserDiaMm: 14, riserType: 'open' });
    expect(open.summary.loosePins?.map((p) => p.name)).toEqual(['sprue', 'riser']);
    const blind = generateCastPattern(block(0.06, 0.03, 0.02), { method: 'sand', metalId: 'aluminium', riserDiaMm: 14, riserType: 'blind' });
    expect(blind.summary.loosePins?.map((p) => p.name)).toEqual(['sprue']);
  });

  it('keeps the pin metal in the pour: gating volume close to the fused rig', () => {
    const loose = generateCastPattern(block(), { method: 'sand', metalId: 'aluminium' });
    const fused = generateCastPattern(block(), { method: 'sand', metalId: 'aluminium', sandPins: 'fused' });
    expect(loose.summary.gatingVolumeMm3).toBeGreaterThanOrEqual(fused.summary.gatingVolumeMm3);
    expect(loose.summary.gatingVolumeMm3).toBeLessThan(fused.summary.gatingVolumeMm3 * 1.1);
  });

  it('leaves only the stub on a split cope half', () => {
    const tall = block(0.04, 0.03, 0.03);
    const loose = generateCastPattern(tall, { method: 'sand', metalId: 'aluminium', partingFromBaseMm: 15, splitPattern: true, addRiser: false });
    const fused = generateCastPattern(tall, { method: 'sand', metalId: 'aluminium', partingFromBaseMm: 15, splitPattern: true, addRiser: false, sandPins: 'fused' });
    expect(loose.copeStl && fused.copeStl).toBeTruthy();
    expect(bounds(stlTris(loose.copeStl!)).hi[2]).toBeLessThan(bounds(stlTris(fused.copeStl!)).hi[2] - 10);
    expect(loose.pinsStl).toBeDefined();
  });

  it('pours round loose pins standing on their stubs, an open riser too', async () => {
    for (const partingFromBaseMm of ['auto', 10] as const) {
      const r = await metalChain(block(0.06, 0.03, 0.02), {
        method: 'sand', metalId: 'aluminium', riserDiaMm: 14, riserType: 'open', partingFromBaseMm,
      });
      expect(r.ok, r.ok ? '' : r.error).toBe(true);
    }
  }, 60_000);

  it('is refused as a sand-only option on lost PLA', () => {
    const r = generateCastPattern(block(), { method: 'lost-pla', metalId: 'aluminium', sandPins: 'loose' });
    expect(r.warnings.join(' ')).toMatch(/sand_pins/);
    expect(r.pinsStl).toBeUndefined();
  });
});
