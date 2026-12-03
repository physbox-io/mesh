/**
 * What an agent reads back about a garment: its draft as the builder reads it
 * (every setting its kind fills in, a collar's and lapels' numbers included),
 * and each piece as cut: its fabric, colour, flat size and how far it had to
 * stretch to lie flat. Without these, lengthening a sleeve meant knowing the
 * kind's defaults, and judging a pattern meant parsing its SVG.
 */

import type { ClothMaterial, GarmentDraft } from '../../types/cloth';
import { garmentPieceInside, garmentSettings, liningSettings, sleeveCut, sleevePieces, type GarmentPieceRole } from './garments';
import { fabricMaterial } from './clothMesh';
import { liningStart } from './garmentLining';
import { COLLAR_DEFAULTS, LAPEL_DEFAULTS } from './garmentCollars';
import { panelHandles } from './pieceOutline';

const given = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v != null)) as Partial<T>;

/** The draft with every setting the builder reads filled in from its kind (and a collar's and lapels' from theirs, and how many pieces its sleeves are cut in); `fabrics` the scene's own, resolved. */
export function resolvedGarmentDraft(draft: GarmentDraft, fabrics?: Record<string, ClothMaterial>): GarmentDraft {
  const s = garmentSettings(draft), lining = liningSettings(draft);
  return {
    ...s,
    // How its sleeves join the body, each side's; how many pieces its set-in sleeves are cut in (one, unset).
    ...sleeveReadBack(draft),
    ...(s.collar ? { collar: { ...COLLAR_DEFAULTS, ...given(s.collar) } } : {}),
    ...(s.lapels ? { lapels: { ...LAPEL_DEFAULTS, ...given(s.lapels) } } : {}),
    ...(lining ? { lining: { ...lining, ease: lining.ease ?? +(2 * Math.PI * liningStart(fabricMaterial(s.material, fabrics).thickness)).toFixed(4) } } : {}),
  };
}

/** A draft's sleeves as built: how each joins the body (both alike, `sleeveCut`), and how many pieces a set-in one is cut in. */
function sleeveReadBack(draft: GarmentDraft): Partial<GarmentDraft> {
  const s = garmentSettings(draft);
  if (s.over || s.top !== 'neck') return {};
  const arms = (['armL', 'armR'] as const).filter((a) => (a === 'armL' ? s.sleeveL ?? s.sleeve : s.sleeveR ?? s.sleeve) > 0.03);
  if (!arms.length) return {};
  const cuts = arms.map((a) => sleeveCut(draft, a));
  const both = arms.length === 2 && cuts[0] !== cuts[1] ? { sleeveCutL: cuts[0], sleeveCutR: cuts[1] } : arms.length === 1 ? { [arms[0] === 'armL' ? 'sleeveCutL' : 'sleeveCutR']: cuts[0] } : { sleeveCut: cuts[0] };
  return { ...both, ...(cuts.includes('setIn') ? { sleevePieces: sleevePieces(draft) } : {}) };
}

export interface PieceDetail {
  name: string;
  material?: string;
  rgba: number[];
  /** Its flat piece's width and height, mm (no seam allowance). */
  flatMm?: [number, number];
  /** How far the 95th-percentile triangle stretched to lie flat, as a fraction. */
  strain95?: number;
  /** 95th-percentile live worn tensile strain (fraction, e.g. 0.042 = 4.2%). */
  wornStrainP95?: number;
  /** Peak live worn tensile strain on this piece (fraction). */
  wornStrainMax?: number;
  /** 95th-percentile compressive strain / bunching (`1 - λ_min`, fraction). */
  compressionP95?: number;
  /** Percentage (0..100) of piece area exceeding fabric `give`. */
  overStretchPct?: number;
  /** A piece of the lining, or a facing. */
  role?: GarmentPieceRole;
  /** Its face toward the body, where drawn otherwise than its outside (two-sided fabric). */
  inside?: { rgba?: number[]; material?: string; print?: boolean };
  /** Its outline as cut, simplified (within 3 mm), [u, v] mm in its flat frame: points `outlines` can move (a panel's `from`). */
  outlineMm?: [number, number][];
  /** What in the draft made it, for a piece sewn on (`collar`, `pockets.0`, `attached.2`): physics_detach_piece takes it. */
  source?: string;
}

/** Each piece of a cloth as last built, from the model's flexes named `<body>__<piece>`. */
export function pieceDetails(flexes: { name: string; rgba: number[]; material?: string; role?: GarmentPieceRole; flat?: { uv: number[][]; outline?: number[]; strain95: number; source?: string } }[], draft?: GarmentDraft): PieceDetail[] {
  return flexes.map((f) => {
    const name = f.name.slice(f.name.lastIndexOf('__') + 2);
    const inside = draft ? garmentPieceInside(draft, name, f.role) : undefined;
    let flatMm: [number, number] | undefined;
    if (f.flat?.uv.length) {
      let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
      for (const [u, v] of f.flat.uv) { u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
      flatMm = [Math.round((u1 - u0) * 1000), Math.round((v1 - v0) * 1000)];
    }
    return {
      name,
      ...(f.material ? { material: f.material } : {}),
      rgba: f.rgba.map((c) => +c.toFixed(3)),
      ...(flatMm ? { flatMm } : {}),
      ...(f.flat ? { strain95: +f.flat.strain95.toFixed(4) } : {}),
      ...(f.role ? { role: f.role } : {}),
      ...(inside ? { inside: { ...(inside.rgba ? { rgba: inside.rgba.map((c) => +c.toFixed(3)) } : {}), ...(inside.material ? { material: inside.material } : {}), ...(inside.pattern ? { print: true } : {}) } } : {}),
      ...(f.flat?.outline?.length ? { outlineMm: panelHandles(f.flat.uv, f.flat.outline).map((q) => [Math.round(q[0] * 10000) / 10, Math.round(q[1] * 10000) / 10] as [number, number]) } : {}),
      ...(f.flat?.source ? { source: f.flat.source } : {}),
    };
  });
}
