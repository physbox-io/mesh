/**
 * What a cloth spec names that is not one of the things it can be: a garment
 * kind, a fabric, a trim, a rod, a pleat, an edge, a curve, a limb. Every one
 * of these used to go straight to the builder, which read the kind's defaults
 * or the fabric's numbers off `undefined`: a garment of an unknown kind froze
 * the tab and lost the scene. Checked where a spec comes in (MCP, a loaded
 * scene: utils/incomingBodyCheck) and again by the builder (clothModel), so a
 * spec that got past one still fails in words, not in a hang.
 *
 * Only closed lists and numbers are checked here; names of lines, panels and
 * pieces depend on the garment as modelled, and are warned about after the
 * build (clothNames.ts).
 */

import type {
  BodyHeight, ClothMaterialName, ClothSpec, FormLimbName, GarmentCord, GarmentCurve, GarmentEdge, GarmentFullness, GarmentKind, GarmentRod, GarmentTrim, MotifKind, QuiltingPattern,
} from '../../types/cloth';
import { CLOTH_MATERIALS } from './clothMesh';
import { GARMENT_DEFAULTS, SLEEVE_CUTS } from './garments';

/** The keys of a record that must name every member of a union, no more: the compiler keeps these lists in step with the types. */
const all = <T extends string>(r: Record<T, true>) => Object.keys(r) as T[];

export const GARMENT_KINDS = Object.keys(GARMENT_DEFAULTS) as GarmentKind[];
export const CLOTH_MATERIAL_NAMES = Object.keys(CLOTH_MATERIALS) as ClothMaterialName[];
export const TRIM_KINDS = all<GarmentTrim['kind']>({
  stud: true, spike: true, safetyPin: true, button: true, buttonhole: true, bead: true, zipper: true, buckle: true, stitch: true,
  sequin: true, rhinestone: true, pearl: true, eyelet: true, hook: true, pompom: true, tassel: true, piping: true, ribbon: true,
});
export const MOTIF_KINDS = all<MotifKind>({ star: true, heart: true, diamond: true, circle: true, crest: true, flower: true, badge: true, patch: true });
export const QUILTING_PATTERNS = all<QuiltingPattern>({ diamond: true, channel: true, box: true, grid: true });
export const ROD_KINDS = all<NonNullable<GarmentRod['kind']>>({ spiralSteel: true, flatSteel: true, plastic: true, hoopSteel: true });
export const FULLNESS_KINDS = all<NonNullable<GarmentFullness['kind']>>({ ease: true, gather: true, knife: true, box: true, inverted: true });
export const EDGE_ALONG = all<GarmentEdge['along']>({ neckline: true, hem: true, top: true, cuff: true, end: true });
export const CURVE_KINDS = all<GarmentCurve['kind']>({ seam: true, open: true, cut: true, line: true });
export const FORM_LIMBS = all<FormLimbName>({ armL: true, armR: true, legL: true, legR: true, head: true });
export const BODY_HEIGHTS = all<BodyHeight>({ hps: true, shoulder: true, bust: true, waist: true, hip: true, crotch: true });
export const POINT_LANDMARKS = all<'bustPoint' | 'shoulderPoint' | 'armOrigin'>({ bustPoint: true, shoulderPoint: true, armOrigin: true });
export const STRAP_OVERS = all<'shoulder' | 'neck' | 'back' | 'direct'>({ shoulder: true, neck: true, back: true, direct: true });
export const CORD_KINDS = all<GarmentCord['kind']>({ lacing: true, drawstring: true, tie: true });

type Problems = string[];

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** `value` (at `where`) is one of `allowed`, or unset. */
function oneOf(out: Problems, where: string, value: unknown, allowed: readonly string[]): void {
  if (value == null) return;
  if (typeof value === 'string' && allowed.includes(value)) return;
  out.push(`${where} is ${JSON.stringify(value)}, which is not one of: ${allowed.join(', ')}.`);
}

function finite(out: Problems, where: string, value: unknown): void {
  if (value == null) return;
  if (typeof value !== 'number' || !Number.isFinite(value)) out.push(`${where} is ${JSON.stringify(value)}, not a finite number.`);
}

const isVec3 = (v: unknown): boolean => Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'number' && Number.isFinite(x));

/** A GarmentHeight: a finite number (metres), a named BodyHeight, or `{ z: number | BodyHeight, dz?: number }`. */
export function checkGarmentHeight(out: Problems, where: string, value: unknown, allowNeck = false): void {
  if (value == null) return;
  if (allowNeck && value === 'neck') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value === 'string' && (BODY_HEIGHTS as readonly string[]).includes(value)) return;
  if (isObj(value) && 'z' in value) {
    const z = value.z;
    if (!(typeof z === 'number' && Number.isFinite(z)) && !(typeof z === 'string' && (BODY_HEIGHTS as readonly string[]).includes(z))) {
      out.push(`${where}.z is ${JSON.stringify(z)}: use a height or one of: ${BODY_HEIGHTS.join(', ')}.`);
    }
    finite(out, `${where}.dz`, value.dz);
    return;
  }
  const extra = allowNeck ? "'neck', " : '';
  out.push(`${where} is ${JSON.stringify(value)}: use ${extra}one of ${BODY_HEIGHTS.join(', ')}, { z, dz }, or a height above the floor.`);
}

/** A `[zMin, zMax]` pair of GarmentHeights. */
export function checkHeightRange(out: Problems, where: string, value: unknown): void {
  if (value == null) return;
  if (!Array.isArray(value) || value.length !== 2) {
    out.push(`${where} must be [zMin, zMax].`);
    return;
  }
  checkGarmentHeight(out, `${where}[0]`, value[0]);
  checkGarmentHeight(out, `${where}[1]`, value[1]);
}

/** A GarmentPoint: [x, y, z] or one of the body-relative place objects ({ landmark }, { z }, { limb, along, face }). */
function checkGarmentPoint(out: Problems, where: string, value: unknown): void {
  if (value == null) return;
  if (Array.isArray(value)) {
    if (!isVec3(value)) out.push(`${where} must be [x, y, z] or a place on the body ({ z }, { landmark }, or { limb, along, face }).`);
    return;
  }
  if (!isObj(value)) {
    out.push(`${where} must be [x, y, z] or a place on the body ({ z }, { landmark }, or { limb, along, face }).`);
    return;
  }
  if ('landmark' in value) {
    oneOf(out, `${where}.landmark`, value.landmark, POINT_LANDMARKS);
    if (value.offset != null && !isVec3(value.offset)) out.push(`${where}.offset must be [dx, dy, dz].`);
    return;
  }
  if ('limb' in value) {
    oneOf(out, `${where}.limb`, value.limb, FORM_LIMBS);
    if (value.along !== 'joint' && value.along !== 'apex' && (typeof value.along !== 'number' || !Number.isFinite(value.along))) {
      out.push(`${where}.along must be a fraction (0..1), 'joint', or 'apex'.`);
    }
    finite(out, `${where}.dAlong`, value.dAlong);
    if (value.along === 'apex') {
      if (value.face != null && !isVec3(value.face)) out.push(`${where}.face must be a direction [x, y, z].`);
    } else if (!isVec3(value.face)) {
      out.push(`${where}.face must be a direction [x, y, z].`);
    }
    return;
  }
  if ('z' in value) {
    const z = value.z;
    if (!(typeof z === 'number' && Number.isFinite(z)) && !(typeof z === 'string' && (BODY_HEIGHTS as readonly string[]).includes(z))) {
      out.push(`${where}.z is ${JSON.stringify(z)}: use a height or one of: ${BODY_HEIGHTS.join(', ')}.`);
    }
    finite(out, `${where}.dz`, value.dz);
    finite(out, `${where}.x`, value.x);
    if (value.back != null && typeof value.back !== 'boolean') out.push(`${where}.back must be true or false.`);
    return;
  }
  out.push(`${where} must be [x, y, z] or a place on the body ({ z }, { landmark }, or { limb, along, face }).`);
}

function checkWornPoint(out: Problems, where: string, q: unknown): boolean {
  if (!Array.isArray(q)) return false;
  if (q.length === 5 && q.every((v) => typeof v === 'number' && Number.isFinite(v))) return true;
  if (q.length === 3 && typeof q[0] === 'number' && Number.isFinite(q[0]) && typeof q[1] === 'number' && Number.isFinite(q[1])) {
    const before = out.length;
    checkGarmentPoint(out, `${where}[2]`, q[2]);
    return out.length === before;
  }
  return false;
}

function checkHoles(out: Problems, where: string, value: unknown): void {
  list(out, where, value, (h, hw) => {
    if (h.id != null && (typeof h.id !== 'string' || !h.id)) out.push(`${hw}.id must be a non-empty edge name.`);
    const pts = Array.isArray(h.pts) && h.pts.length >= 3 && h.pts.every((q) => Array.isArray(q) && q.length === 2 && q.every((c) => typeof c === 'number' && Number.isFinite(c)));
    if (!pts) out.push(`${hw}.pts must be 3 or more points [u, v].`);
  });
}

/** A list field: unset, or an array of plain objects, each checked by `each`. */
function list(out: Problems, where: string, value: unknown, each: (item: Record<string, unknown>, at: string) => void): void {
  if (value == null) return;
  if (!Array.isArray(value)) { out.push(`${where} must be a list.`); return; }
  value.forEach((item, i) => {
    if (!isObj(item)) out.push(`${where}[${i}] must be an object.`);
    else each(item, `${where}[${i}]`);
  });
}

/** The fabrics a spec may name: the built-in ones and the scene's own (SceneGraph.fabrics), as the check is run. */
let known: readonly string[] = CLOTH_MATERIAL_NAMES;
const material = (out: Problems, where: string, v: unknown) => oneOf(out, `${where}.material`, v, known);

const DRAFT_NUMBERS = ['ease', 'waistEase', 'length', 'flare', 'train', 'sleeve', 'sleeveL', 'sleeveR', 'cuff', 'armhole', 'neckline', 'from', 'to', 'gores'] as const;

function checkTrimScatter(out: Problems, where: string, value: unknown): void {
  if (value == null) return;
  if (!isObj(value)) { out.push(`${where} must be an object.`); return; }
  if (value.on != null && typeof value.on !== 'string' && !(Array.isArray(value.on) && value.on.every((s) => typeof s === 'string'))) {
    out.push(`${where}.on must be a panel name or list of panel names.`);
  }
  finite(out, `${where}.count`, value.count);
  if (typeof value.count === 'number' && value.count < 0) out.push(`${where}.count must be 0 or more.`);
  finite(out, `${where}.spacing`, value.spacing);
  if (typeof value.spacing === 'number' && value.spacing <= 0) out.push(`${where}.spacing must be more than 0.`);
  finite(out, `${where}.seed`, value.seed);
  finite(out, `${where}.jitter`, value.jitter);
  if (typeof value.jitter === 'number' && (value.jitter < 0 || value.jitter > 1)) out.push(`${where}.jitter must be between 0 and 1.`);
  checkHeightRange(out, `${where}.z`, value.z);
}

function checkMotif(out: Problems, m: Record<string, unknown>, w: string, allowUv2: boolean): void {
  oneOf(out, `${w}.kind`, m.kind, MOTIF_KINDS);
  material(out, w, m.material);
  if (m.at == null) out.push(`${w}.at is missing.`);
  else if (allowUv2 && Array.isArray(m.at) && m.at.length === 2 && m.at.every((c) => typeof c === 'number' && Number.isFinite(c))) {
    // Valid 2D [u, v] point on a flat ClothPiece.
  } else {
    checkGarmentPoint(out, `${w}.at`, m.at);
  }
  finite(out, `${w}.size`, m.size);
  if (typeof m.size === 'number' && m.size <= 0) out.push(`${w}.size must be more than 0.`);
  finite(out, `${w}.rotation`, m.rotation);
  finite(out, `${w}.raised`, m.raised);
  if (typeof m.raised === 'number' && m.raised < 0) out.push(`${w}.raised must be 0 or more.`);
  if (m.mirror != null && typeof m.mirror !== 'boolean') out.push(`${w}.mirror must be true or false.`);
}

function checkQuilting(out: Problems, where: string, value: unknown): void {
  if (value == null || typeof value === 'boolean') return;
  if (!isObj(value)) { out.push(`${where} must be true, false or an object.`); return; }
  oneOf(out, `${where}.pattern`, value.pattern, QUILTING_PATTERNS);
  finite(out, `${where}.spacing`, value.spacing);
  if (typeof value.spacing === 'number' && value.spacing <= 0) out.push(`${where}.spacing must be more than 0.`);
  finite(out, `${where}.puff`, value.puff);
  if (typeof value.puff === 'number' && value.puff < 0) out.push(`${where}.puff must be 0 or more.`);
  if (value.stitch != null && typeof value.stitch !== 'boolean') out.push(`${where}.stitch must be true or false.`);
  if (value.panels != null && (!Array.isArray(value.panels) || value.panels.some((p) => typeof p !== 'string'))) {
    out.push(`${where}.panels must be a list of panel names.`);
  }
}

function checkDraft(out: Problems, g: Record<string, unknown>, at: string): void {
  if (g.garment == null) out.push(`${at}.garment is missing: give the kind, one of: ${GARMENT_KINDS.join(', ')}.`);
  else oneOf(out, `${at}.garment`, g.garment, GARMENT_KINDS);
  material(out, at, g.material);
  for (const k of DRAFT_NUMBERS) finite(out, `${at}.${k}`, g[k]);
  checkGarmentHeight(out, `${at}.top`, g.top, true);
  oneOf(out, `${at}.over`, g.over, FORM_LIMBS);
  for (const k of ['sleeveCut', 'sleeveCutL', 'sleeveCutR']) oneOf(out, `${at}.${k}`, g[k], SLEEVE_CUTS);
  if (g.sleevePieces != null && g.sleevePieces !== 1 && g.sleevePieces !== 2) out.push(`${at}.sleevePieces is ${JSON.stringify(g.sleevePieces)}: use 1 (one piece, an underarm seam) or 2 (a top and under sleeve), or leave it unset.`);
  list(out, `${at}.trims`, g.trims, (t, w) => {
    oneOf(out, `${w}.kind`, t.kind, TRIM_KINDS);
    if (t.kind == null) out.push(`${w}.kind is missing (one of: ${TRIM_KINDS.join(', ')}).`);
    oneOf(out, `${w}.lap`, t.lap, ['left', 'right']);
    finite(out, `${w}.spacing`, t.spacing);
    finite(out, `${w}.size`, t.size);
    finite(out, `${w}.height`, t.height);
    if (typeof t.height === 'number' && t.height <= 0) out.push(`${w}.height must be more than 0.`);
    checkGarmentPoint(out, `${w}.at`, t.at);
    checkTrimScatter(out, `${w}.scatter`, t.scatter);
  });
  list(out, `${at}.motifs`, g.motifs, (m, w) => checkMotif(out, m, w, false));
  list(out, `${at}.rods`, g.rods, (r, w) => { oneOf(out, `${w}.kind`, r.kind, ROD_KINDS); checkHeightRange(out, `${w}.z`, r.z); });
  list(out, `${at}.fullness`, g.fullness, (f, w) => {
    oneOf(out, `${w}.kind`, f.kind, FULLNESS_KINDS);
    oneOf(out, `${w}.facing`, f.facing, ['left', 'right']);
    oneOf(out, `${w}.side`, f.side, ['below', 'above']);
    finite(out, `${w}.ratio`, f.ratio);
  });
  list(out, `${at}.edges`, g.edges, (e, w) => { oneOf(out, `${w}.along`, e.along, EDGE_ALONG); oneOf(out, `${w}.side`, e.side, ['front', 'back']); });
  list(out, `${at}.curves`, g.curves, (c, w) => {
    oneOf(out, `${w}.kind`, c.kind, CURVE_KINDS);
    if (Array.isArray(c.points)) c.points.forEach((pt, i) => checkGarmentPoint(out, `${w}.points[${i}]`, pt));
  });
  list(out, `${at}.attached`, g.attached, (a, w) => {
    material(out, w, a.material);
    finite(out, `${w}.grain`, a.grain);
    if (a.along == null && a.worn == null) out.push(`${w} needs \`along\` (the line it is sewn along) or \`worn\` (where it lies, sewn on there).`);
    if (a.worn != null) {
      if (!Array.isArray(a.worn)) {
        out.push(`${w}.worn must be points [u, v, x, y, z] or [u, v, place].`);
      } else {
        let bad = false;
        a.worn.forEach((q, i) => {
          const before = out.length;
          if (!checkWornPoint(out, `${w}.worn[${i}]`, q) && out.length === before) bad = true;
        });
        if (bad) out.push(`${w}.worn must be points [u, v, x, y, z] or [u, v, place].`);
      }
    }
    if (a.wornTris != null && (!Array.isArray(a.worn) || !Array.isArray(a.wornTris) || a.wornTris.length % 3 !== 0 || a.wornTris.some((i) => !Number.isInteger(i) || i < 0 || i >= (a.worn as unknown[]).length))) out.push(`${w}.wornTris must be triangles of its worn points, three indices each.`);
    checkHoles(out, `${w}.holes`, a.holes);
    list(out, `${w}.trims`, a.trims, (t, tw) => { oneOf(out, `${tw}.kind`, t.kind, TRIM_KINDS); if (t.kind == null) out.push(`${tw}.kind is missing (one of: ${TRIM_KINDS.join(', ')}).`); finite(out, `${tw}.size`, t.size); finite(out, `${tw}.height`, t.height); if (typeof t.height === 'number' && t.height <= 0) out.push(`${tw}.height must be more than 0.`); });
  });
  if (g.inserts != null && typeof g.inserts !== 'boolean') list(out, `${at}.inserts`, g.inserts, (a, w) => {
    material(out, w, a.material);
    if (typeof a.name !== 'string' || !a.name) out.push(`${w}.name must name it.`);
    if (typeof a.along !== 'string' || !a.along) out.push(`${w}.along must name the line its slit runs along (a seam, an edge, a drawn curve).`);
    const pts = Array.isArray(a.outline) && a.outline.length >= 3 && a.outline.every((q) => Array.isArray(q) && q.length === 2 && q.every((c) => typeof c === 'number' && Number.isFinite(c)));
    if (!pts) out.push(`${w}.outline must be 3 or more points [u, v], metres.`);
    if (a.ends != null && (!Array.isArray(a.ends) || a.ends.length !== 2 || a.ends.some((i) => !Number.isInteger(i)) || a.ends[0] === a.ends[1])) out.push(`${w}.ends must be two different outline point indices.`);
    checkGarmentPoint(out, `${w}.near`, a.near);
    finite(out, `${w}.at`, a.at);
    finite(out, `${w}.grain`, a.grain);
  });
  list(out, `${at}.outlines`, g.outlines, (o, w) => {
    if (typeof o.piece !== 'string' || !o.piece) out.push(`${w}.piece must name a piece of the garment.`);
    const pts = (v: unknown) => Array.isArray(v) && v.every((q) => Array.isArray(q) && q.length === 2 && q.every((c) => typeof c === 'number' && Number.isFinite(c)));
    if (!pts(o.from) || !pts(o.to) || (o.from as unknown[]).length !== (o.to as unknown[]).length || (o.from as unknown[]).length < 2) out.push(`${w}.from and .to must be as many [u, v] points as each other, at least 2.`);
  });
  const face = (v: unknown, w: string) => { if (v == null) return; if (!isObj(v)) out.push(`${w} must be an object.`); else material(out, w, v.material); };
  face(g.inside, `${at}.inside`);
  if (g.lining != null && typeof g.lining !== 'boolean') {
    if (!isObj(g.lining)) out.push(`${at}.lining must be true, false or an object.`);
    else {
      material(out, `${at}.lining`, g.lining.material);
      for (const k of ['ease', 'facing', 'turnUp', 'jump']) {
        finite(out, `${at}.lining.${k}`, g.lining[k]);
        if (k !== 'ease' && typeof g.lining[k] === 'number' && (g.lining[k] as number) < 0) out.push(`${at}.lining.${k} must be 0 or more.`);
      }
      if (g.lining.faced != null && (!Array.isArray(g.lining.faced) || g.lining.faced.some((l) => typeof l !== 'string'))) out.push(`${at}.lining.faced must be a list of line names.`);
      checkQuilting(out, `${at}.lining.quilting`, g.lining.quilting);
    }
  }
  checkQuilting(out, `${at}.quilting`, g.quilting);
  list(out, `${at}.interfacing`, g.interfacing, (f, w) => { oneOf(out, `${w}.kind`, f.kind, ['woven', 'knit']); if (typeof f.piece !== 'string' || !f.piece) out.push(`${w}.piece must name a piece (a panel, or a piece sewn on).`); });
  list(out, `${at}.pieceFabrics`, g.pieceFabrics, (f, w) => { material(out, w, f.material); face(f.inside, `${w}.inside`); if (typeof f.piece !== 'string' || !f.piece) out.push(`${w}.piece must name a piece (a panel, or a piece sewn on).`); });
  if (g.pieceGrains != null) {
    if (!isObj(g.pieceGrains)) out.push(`${at}.pieceGrains must be an object mapping piece names to grain angles in degrees.`);
    else for (const [k, v] of Object.entries(g.pieceGrains)) finite(out, `${at}.pieceGrains.${k}`, v);
  }
  list(out, `${at}.pockets`, g.pockets, () => {});
  list(out, `${at}.elastics`, g.elastics, () => {});
  list(out, `${at}.sculpt`, g.sculpt, (d, w) => checkGarmentPoint(out, `${w}.at`, d.at));
  list(out, `${at}.cuts`, g.cuts, (pl, w) => { checkGarmentPoint(out, `${w}.point`, pl.point); checkHeightRange(out, `${w}.z`, pl.z); });
  list(out, `${at}.seams`, g.seams, (pl, w) => { checkGarmentPoint(out, `${w}.point`, pl.point); checkHeightRange(out, `${w}.z`, pl.z); });
  if (g.darts != null && typeof g.darts !== 'boolean') list(out, `${at}.darts`, g.darts, (d, w) => { checkGarmentPoint(out, `${w}.apex`, d.apex); checkGarmentPoint(out, `${w}.to`, d.to); });
  if (g.collar != null) {
    if (!isObj(g.collar)) out.push(`${at}.collar must be an object.`);
    else { material(out, `${at}.collar`, g.collar.material); for (const k of ['stand', 'standFront', 'fall', 'point', 'round']) finite(out, `${at}.collar.${k}`, g.collar[k]); }
  }
  if (g.lapels != null) {
    if (!isObj(g.lapels)) out.push(`${at}.lapels must be an object.`);
    else for (const k of ['break', 'width', 'peak', 'rollAt', 'notch']) finite(out, `${at}.lapels.${k}`, g.lapels[k]);
  }
  if (isObj(g.belt)) { material(out, `${at}.belt`, g.belt.material); checkGarmentHeight(out, `${at}.belt.at`, g.belt.at); }
  list(out, `${at}.straps`, g.straps, (st, w) => {
    if (st.from == null) out.push(`${w}.from is missing.`);
    else checkGarmentPoint(out, `${w}.from`, st.from);
    if (st.to == null) out.push(`${w}.to is missing.`);
    else checkGarmentPoint(out, `${w}.to`, st.to);
    finite(out, `${w}.width`, st.width);
    if (typeof st.width === 'number' && st.width <= 0) out.push(`${w}.width must be more than 0.`);
    if (st.over != null) {
      if (typeof st.over === 'string') oneOf(out, `${w}.over`, st.over, STRAP_OVERS);
      else if (Array.isArray(st.over)) st.over.forEach((pt, i) => checkGarmentPoint(out, `${w}.over[${i}]`, pt));
      else out.push(`${w}.over must be one of ${STRAP_OVERS.join(', ')} or a list of via-points.`);
    }
    if (st.mirror != null && typeof st.mirror !== 'boolean') out.push(`${w}.mirror must be true or false.`);
    material(out, w, st.material);
    finite(out, `${w}.grain`, st.grain);
  });
  list(out, `${at}.cords`, g.cords, (cd, w) => {
    if (cd.kind == null) out.push(`${w}.kind is missing (one of: ${CORD_KINDS.join(', ')}).`);
    else oneOf(out, `${w}.kind`, cd.kind, CORD_KINDS);
    if (cd.along != null && (typeof cd.along !== 'string' || !cd.along)) out.push(`${w}.along must be a non-empty line name.`);
    if (cd.span != null && (!Array.isArray(cd.span) || cd.span.length !== 2 || cd.span.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1))) {
      out.push(`${w}.span must be [from, to] fractions between 0 and 1.`);
    }
    checkGarmentPoint(out, `${w}.from`, cd.from);
    checkGarmentPoint(out, `${w}.to`, cd.to);
    if (cd.kind === 'drawstring' && cd.along == null) out.push(`${w}.along is required for a drawstring cord.`);
    if (cd.kind === 'tie' && cd.from == null && cd.along == null) out.push(`${w} needs \`from\` or \`along\` for a tie cord.`);
    finite(out, `${w}.pairs`, cd.pairs);
    if (typeof cd.pairs === 'number' && cd.pairs < 1) out.push(`${w}.pairs must be at least 1.`);
    finite(out, `${w}.pull`, cd.pull);
    if (typeof cd.pull === 'number' && (cd.pull < 0 || cd.pull > 1)) out.push(`${w}.pull must be between 0 and 1.`);
    if (cd.bow != null && typeof cd.bow !== 'boolean') out.push(`${w}.bow must be true or false.`);
    finite(out, `${w}.radius`, cd.radius);
    if (typeof cd.radius === 'number' && cd.radius <= 0) out.push(`${w}.radius must be more than 0.`);
    finite(out, `${w}.tail`, cd.tail);
    if (typeof cd.tail === 'number' && cd.tail < 0) out.push(`${w}.tail must be 0 or more.`);
  });
}

/**
 * Everything wrong with `cloth` that no build could get past, each in words
 * with what would do instead; empty when there is nothing. A null is an unset
 * field, as everywhere in a body. `sceneFabrics` are the names of the scene's
 * own fabrics, good as any built-in one; a spec built with them filled in
 * (ClothSpec.sceneFabrics) takes those too.
 */
export function clothSpecProblems(cloth: unknown, at = 'cloth', sceneFabrics: readonly string[] = []): string[] {
  if (!isObj(cloth)) return [`${at} must be an object.`];
  const own = [...sceneFabrics, ...(isObj(cloth.sceneFabrics) ? Object.keys(cloth.sceneFabrics) : [])];
  const was = known;
  known = own.length ? [...CLOTH_MATERIAL_NAMES, ...own.filter((n) => !CLOTH_MATERIAL_NAMES.includes(n as ClothMaterialName))] : CLOTH_MATERIAL_NAMES;
  try {
    return specProblems(cloth, at);
  } finally {
    known = was;
  }
}

function specProblems(cloth: Record<string, unknown>, at: string): string[] {
  const out: Problems = [];
  material(out, at, cloth.material);
  oneOf(out, `${at}.layout`, cloth.layout, ['worn', 'pieces']);
  finite(out, `${at}.layer`, cloth.layer);
  finite(out, `${at}.grain`, cloth.grain);
  finite(out, `${at}.spacing`, cloth.spacing);
  if (typeof cloth.spacing === 'number' && cloth.spacing <= 0) out.push(`${at}.spacing must be more than 0.`);
  finite(out, `${at}.sewTime`, cloth.sewTime);
  list(out, `${at}.pieces`, cloth.pieces, (p, w) => {
    material(out, w, p.material);
    finite(out, `${w}.grain`, p.grain);
    checkHoles(out, `${w}.holes`, p.holes);
    list(out, `${w}.trims`, p.trims, (t, tw) => { oneOf(out, `${tw}.kind`, t.kind, TRIM_KINDS); finite(out, `${tw}.size`, t.size); finite(out, `${tw}.height`, t.height); if (typeof t.height === 'number' && t.height <= 0) out.push(`${tw}.height must be more than 0.`); checkTrimScatter(out, `${tw}.scatter`, t.scatter); });
    list(out, `${w}.motifs`, p.motifs, (m, mw) => checkMotif(out, m, mw, true));
  });
  list(out, `${at}.fasten`, cloth.fasten, (f, w) => { if (isObj(f.trim)) { oneOf(out, `${w}.trim.kind`, f.trim.kind, TRIM_KINDS); finite(out, `${w}.trim.size`, f.trim.size); finite(out, `${w}.trim.height`, f.trim.height); if (typeof f.trim.height === 'number' && f.trim.height <= 0) out.push(`${w}.trim.height must be more than 0.`); } });
  list(out, `${at}.ties`, cloth.ties, (t, w) => {
    const hasPiece = typeof t.piece === 'string' && t.piece.length > 0;
    const hasEdge = typeof t.edge === 'string' && t.edge.length > 0;
    const hasLine = typeof t.line === 'string' && t.line.length > 0;
    if (!hasLine && (!hasPiece || !hasEdge)) {
      out.push(`${w} needs either \`line\` (named line on this cloth) or both \`piece\` and \`edge\`.`);
    }
    if (t.line != null && (typeof t.line !== 'string' || !t.line)) out.push(`${w}.line must be a non-empty line name.`);
    if (t.toLine != null && (typeof t.toLine !== 'string' || !t.toLine)) out.push(`${w}.toLine must be a non-empty line name.`);
    if (t.toLine != null && (typeof t.toCloth !== 'string' || !t.toCloth)) out.push(`${w}.toLine requires \`toCloth\` naming the target cloth.`);
    for (const k of ['span', 'toSpan'] as const) {
      const s = t[k];
      if (s != null && (!Array.isArray(s) || s.length !== 2 || s.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1))) {
        out.push(`${w}.${k} must be [from, to] fractions between 0 and 1.`);
      }
    }
    if (t.reverse != null && typeof t.reverse !== 'boolean') out.push(`${w}.reverse must be a boolean.`);
    finite(out, `${w}.at`, t.at);
  });
  for (const k of ['garment', 'draft'] as const) {
    const g = cloth[k];
    if (g == null) continue;
    if (!isObj(g)) out.push(`${at}.${k} must be an object.`);
    else checkDraft(out, g, `${at}.${k}`);
  }
  return out;
}

/** Throws one error naming every problem with `cloth` (of body `body`), or does nothing; `sceneFabrics` as clothSpecProblems. */
export function assertClothSpec(cloth: ClothSpec | unknown, body: string, sceneFabrics: readonly string[] = []): void {
  const problems = clothSpecProblems(cloth, 'cloth', sceneFabrics);
  if (problems.length) throw new Error(`Body '${body}': ${problems.join(' ')}`);
}
