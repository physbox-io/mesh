import type { GarmentInsert } from '../../../types/cloth';
import { diamondOutline, godetOutline } from '../../../utils/cloth/garmentInserts';

/** Symmetric 4-point diamond about its slit (ends 0 and 2), whether anchored at [0..L] or [-L/2..L/2]. */
export function isDiamond(ins: GarmentInsert): { length: number; width: number; centred: boolean } | null {
  const o = ins.outline;
  if (o.length !== 4 || (ins.ends && (ins.ends[0] !== 0 || ins.ends[1] !== 2))) return null;
  const mx = (o[0][0] + o[2][0]) / 2, my = (o[0][1] + o[2][1]) / 2;
  if (Math.hypot((o[1][0] + o[3][0]) / 2 - mx, (o[1][1] + o[3][1]) / 2 - my) > 1e-5) return null;
  const dx = o[2][0] - o[0][0], dy = o[2][1] - o[0][1];
  const wx = o[3][0] - o[1][0], wy = o[3][1] - o[1][1];
  const length = Math.hypot(dx, dy), width = Math.hypot(wx, wy);
  if (length < 1e-6 || width < 1e-6 || Math.abs(dx * wx + dy * wy) > 1e-5 * length * width) return null;
  const centred = Math.hypot(mx, my) < 1e-5;
  return { length, width, centred };
}

/** Triangular, kite, or curved-base hem-slit godet (`[0,0], [L, -W/2], [L, 0], [L, W/2]` with `ends: [0, 2]`). */
export function isGodet(ins: GarmentInsert): { length: number; width: number; curve: number } | null {
  if (isDiamond(ins)) return null;
  const o = ins.outline;
  if (o.length === 3 && !ins.ends) {
    const length = (o[1][0] + o[2][0]) / 2 - o[0][0];
    const width = Math.abs(o[2][1] - o[1][1]);
    if (Math.hypot(o[0][0], o[0][1]) < 1e-5 && length > 1e-5 && width > 1e-5 && Math.abs(o[1][1] + o[2][1]) < 1e-5) {
      return { length, width, curve: 0 };
    }
  }
  if (o.length === 4 && (!ins.ends || (ins.ends[0] === 0 && ins.ends[1] === 2))) {
    const length = o[2][0] - o[0][0], width = Math.abs(o[3][1] - o[1][1]);
    if (
      Math.hypot(o[0][0], o[0][1]) < 1e-5 &&
      Math.abs(o[2][1]) < 1e-5 &&
      length > 1e-5 &&
      width > 1e-5 &&
      Math.abs(o[1][0] - o[3][0]) < 1e-5 &&
      Math.abs(o[1][1] + o[3][1]) < 1e-5
    ) {
      return { length, width, curve: 0 };
    }
  }
  if (o.length === 6 && (!ins.ends || (ins.ends[0] === 0 && ins.ends[1] === 3))) {
    const baseLen = o[1][0], curve = o[3][0] - baseLen, width = Math.abs(o[5][1] - o[1][1]);
    const same = godetOutline(baseLen, width, curve);
    if (baseLen > 1e-5 && width > 1e-5 && o.every((q, i) => Math.hypot(q[0] - same[i][0], q[1] - same[i][1]) < 1e-5)) {
      return { length, width, curve };
    }
  }
  return null;
}

export const buildDiamond = (length: number, width: number, centred: boolean): [number, number][] =>
  centred ? [[-length / 2, 0], [0, -width / 2], [length / 2, 0], [0, width / 2]] : diamondOutline(length, width);
