/**
 * Which fields of a cloth and a dress form are lengths: one table per type in
 * types/cloth.ts, every field named (the compiler holds each table to its
 * type, so a new field cannot be added without saying what it is). The MCP
 * boundary reads and writes these in millimetres; the scene stores metres.
 * Fractions, degrees, ratios, counts, directions, indices, moduli and
 * densities are named here as such and left as they are.
 */

import type {
  BodyFormMeasurements, BodyHeight, ClothElastic, ClothFastening, ClothHole, ClothMaterial, ClothPatternPrint, ClothPiece, ClothPlacement,
  ClothPoint, ClothPull, ClothSpec, ClothTie, ClothTurn, EdgeProfile, FabricLook, GarmentAttachment, GarmentInsert, GarmentBelt, GarmentCollar,
  GarmentCord, GarmentCurve, GarmentDart, GarmentDraft, GarmentEdge, GarmentElastic, GarmentFace, GarmentFullness, GarmentInterfacing, GarmentLapels, GarmentLining, GarmentMotif, GarmentOutline, GarmentPieceFabric,
  GarmentPlane, GarmentPlaneSeam, GarmentPocket, GarmentPoint, GarmentQuilting, GarmentRod, GarmentSculpt, GarmentStrap, GarmentTrim, GarmentTrimScatter, SceneFabric,
} from '../../types/cloth';
import { convertByTable, metresToMm, mmToMetres, sub, type UnitTable } from '../unitTable';

const HEIGHT_SPEC: UnitTable<{ z: number | BodyHeight; dz?: number }> = { z: 'len', dz: 'len' };
const GARMENT_HEIGHT = sub(() => HEIGHT_SPEC, 'len');

export const MATERIAL_UNITS: UnitTable<Partial<ClothMaterial>> = {
  arealDensity: 'density', young: 'modulus', weftScale: 'ratio', biasScale: 'ratio', poisson: 'ratio', thickness: 'len', bending: 'flag', bendFactor: 'ratio',
  damping: 'ratio', friction: 'ratio', windCd: 'ratio', give: 'fraction', easeIn: 'fraction',
};

export const FABRIC_LOOK_UNITS: UnitTable<FabricLook> = {
  roughness: 'fraction', clearcoat: 'fraction', sheen: 'fraction',
  metalness: 'fraction', sparkle: 'fraction', transmission: 'fraction', pile: 'fraction',
};

/** A scene's own fabric (SceneGraph.fabrics): its overrides as a cloth's, thickness in millimetres over MCP. */
export const SCENE_FABRIC_UNITS: UnitTable<SceneFabric> = {
  name: 'text', base: 'text', overrides: sub(() => MATERIAL_UNITS), look: sub(() => FABRIC_LOOK_UNITS),
};

const PATTERN: UnitTable<ClothPatternPrint> = {
  svg: 'markup',
  // A tile's width on the cloth when it tiles (the default); a scale factor when it fits each piece once.
  scale: { when: (p) => p.tile !== false, then: 'len' },
  tile: 'flag', angle: 'deg',
};

const TRIM_SCATTER: UnitTable<GarmentTrimScatter> = {
  on: 'text', count: 'count', spacing: 'len', seed: 'count', jitter: 'fraction', z: GARMENT_HEIGHT,
};

const TRIM: UnitTable<GarmentTrim> = {
  kind: 'text', along: 'text', at: sub(() => GARMENT_POINT, 'len'), scatter: sub(() => TRIM_SCATTER), spacing: 'len', size: 'len', height: 'len', rgba: 'rgba',
  fastened: 'fraction', lap: 'text', stand: 'len', offset: 'len',
};

const MOTIF: UnitTable<GarmentMotif> = {
  name: 'text', on: 'text', at: sub(() => GARMENT_POINT, 'len'), size: 'len', kind: 'text',
  rgba: 'rgba', material: 'text', rotation: 'deg', raised: 'len', mirror: 'flag',
};

const QUILTING: UnitTable<GarmentQuilting> = {
  pattern: 'text', spacing: 'len', puff: 'len', stitch: 'flag', panels: 'text',
};

const GIRTH_ROW: UnitTable<{ v: number; centreY: number; radii: number[] }> = { v: 'len', centreY: 'len', radii: 'len' };
const PATH_STATION: UnitTable<{ p: number[]; across: number[] }> = { p: 'len', across: 'dir' };

/** Every kind of placement in one table: a field shared by two kinds has the same unit in both. */
const PLACEMENT: UnitTable<ClothPlacement> = {
  kind: 'text', origin: 'len', uAxis: 'dir', vAxis: 'dir',
  axis: 'dir', ref: 'dir', radius: 'len', taper: 'ratio', startU: 'len', clockwise: 'flag',
  layerOffset: 'len', pitch: 'len', fitTo: 'text', form: sub(() => BODY_FORM_UNITS),
  profile: sub(() => GIRTH_ROW), facing: 'text', gap: 'len',
  path: 'refs', up: 'dir',
  along: 'text', stations: sub(() => PATH_STATION),
};

const PIECE: UnitTable<ClothPiece> = {
  name: 'text', edges: sub(() => EDGE), holes: sub(() => HOLE), placement: sub(() => PLACEMENT), start: sub(() => PLACEMENT),
  rgba: 'rgba', material: 'text', pattern: sub(() => PATTERN), trims: sub(() => TRIM), motifs: sub(() => MOTIF),
  spacingScale: 'ratio', stiffnessScale: 'ratio', grain: 'deg',
};
const EDGE: UnitTable<{ id: string; pts: number[][] }> = { id: 'text', pts: 'len' };
const HOLE: UnitTable<ClothHole> = { id: 'text', pts: 'len' };

const TIE: UnitTable<ClothTie> = {
  name: 'text', piece: 'text', edge: 'text', line: 'text', span: 'fraction', at: 'fraction',
  to: 'text', anchor: 'len', toCloth: 'text', toLine: 'text', toSpan: 'fraction', reverse: 'flag',
};
const ELASTIC: UnitTable<ClothElastic> = { name: 'text', along: 'refs', ratio: 'ratio', length: 'len', stiffness: 'newtons' };
const ARRANGE: UnitTable<ClothPull | ClothTurn> = { piece: 'text', at: 'len', to: 'len', via: 'len', turn: 'deg' };
const POINT: UnitTable<ClothPoint> = { piece: 'text', at: 'len' };
const FASTEN_TRIM: UnitTable<NonNullable<ClothFastening['trim']>> = { kind: 'text', size: 'len', height: 'len', rgba: 'rgba' };
const FASTEN: UnitTable<ClothFastening> = { a: sub(() => POINT), b: sub(() => POINT), trim: sub(() => FASTEN_TRIM) };

const GARMENT_ELASTIC: UnitTable<GarmentElastic> = { along: 'text', ratio: 'ratio', length: 'len', stiffness: 'newtons' };
const ROD: UnitTable<GarmentRod> = { along: 'text', kind: 'text', stiffness: 'ratio', z: GARMENT_HEIGHT };
const POCKET: UnitTable<GarmentPocket> = { panel: 'text', at: 'fraction', width: 'len', height: 'len', rgba: 'rgba' };
const BELT: UnitTable<GarmentBelt> = { width: 'len', ratio: 'ratio', at: GARMENT_HEIGHT, material: 'text', rgba: 'rgba', buckle: 'flag' };
const STRAP: UnitTable<GarmentStrap> = {
  name: 'text', from: sub(() => GARMENT_POINT, 'len'), to: sub(() => GARMENT_POINT, 'len'), width: 'len',
  over: sub(() => GARMENT_POINT, 'len'), mirror: 'flag', material: 'text', rgba: 'rgba', pattern: sub(() => PATTERN), grain: 'deg',
};
const CORD: UnitTable<GarmentCord> = {
  name: 'text', kind: 'text', along: 'text', span: 'fraction',
  from: sub(() => GARMENT_POINT, 'len'), to: sub(() => GARMENT_POINT, 'len'),
  pairs: 'count', pull: 'fraction', bow: 'flag', radius: 'len', rgba: 'rgba', tail: 'len',
};
const COLLAR: UnitTable<GarmentCollar> = {
  stand: 'len', standFront: 'len', fall: 'len', point: 'len', round: 'len', separateStand: 'flag',
  material: 'text', materialOverrides: sub(() => MATERIAL_UNITS), rgba: 'rgba',
};
const LAPELS: UnitTable<GarmentLapels> = { break: 'len', width: 'len', peak: 'len', rollAt: 'fraction', notch: 'len', shawl: 'flag' };
const PLANE: UnitTable<GarmentPlane & GarmentPlaneSeam> = {
  point: sub(() => GARMENT_POINT, 'len'), normal: 'dir', on: 'text', front: 'flag', z: GARMENT_HEIGHT, x: 'len', mirror: 'flag', name: 'text', open: 'flag',
};
/** A place on the form: a bare [x, y, z], or one of the object forms (a limb's `along` is a fraction of it, 'joint', or 'apex'). */
const GARMENT_POINT: UnitTable<Exclude<GarmentPoint, number[]>> = {
  landmark: 'text', offset: 'len', z: 'len', dz: 'len', x: 'len', back: 'flag',
  limb: 'text', along: 'fraction', dAlong: 'len', face: 'dir',
};
const DART: UnitTable<GarmentDart> = {
  name: 'text', apex: sub(() => GARMENT_POINT, 'len'), direction: 'dir', to: sub(() => GARMENT_POINT, 'len'),
  length: 'len', back: 'len', mirror: 'flag', round: 'flag',
};
const FULLNESS: UnitTable<GarmentFullness> = {
  along: 'text', kind: 'text', ratio: 'ratio', count: 'count', at: 'fraction', from: 'fraction', to: 'fraction',
  stitched: 'len', pressed: 'flag', facing: 'text', side: 'text', panels: 'text',
};
/** A hem's, top's, cuff's or end's profile: [t, metres longer there]. */
const LENGTH_PROFILE: UnitTable<EdgeProfile> = { points: { columns: [1] }, repeat: 'count' };
const GARMENT_EDGE: UnitTable<GarmentEdge> = {
  along: 'text',
  // A neckline's values are fractions of its depth; every other edge's are lengths.
  profile: { when: (e) => e.along !== 'neckline', then: sub(() => LENGTH_PROFILE) },
  side: 'text', width: 'len',
};
const SCULPT: UnitTable<GarmentSculpt> = { at: sub(() => GARMENT_POINT, 'len'), radius: 'len', amount: 'len', mirror: 'flag' };
const CURVE: UnitTable<GarmentCurve> = { name: 'text', kind: 'text', points: sub(() => GARMENT_POINT, 'len'), closed: 'flag', mirror: 'flag', on: 'text' };
const ATTACHED: UnitTable<GarmentAttachment> = {
  name: 'text', outline: 'len', holes: sub(() => HOLE), sewn: 'index', along: 'text', lip: 'text', span: 'fraction', repeat: 'count', joins: 'index',
  material: 'text', rgba: 'rgba', materialOverrides: sub(() => MATERIAL_UNITS), pattern: sub(() => PATTERN), bend: 'len', grain: 'deg',
  tacked: 'index', worn: sub(() => GARMENT_POINT, 'len'), wornTris: 'index', lies: 'flag', pressed: 'flag', fit: 'flag', pushedBack: 'flag', elastics: sub(() => ATTACHED_ELASTIC), trims: sub(() => ATTACHED_TRIM),
};
const ATTACHED_ELASTIC: UnitTable<NonNullable<GarmentAttachment['elastics']>[number]> = { edge: 'index', ratio: 'ratio', stiffness: 'newtons' };
const ATTACHED_TRIM: UnitTable<NonNullable<GarmentAttachment['trims']>[number]> = { kind: 'text', at: 'len', size: 'len', height: 'len', rgba: 'rgba' };
const INSERT: UnitTable<GarmentInsert> = { name: 'text', outline: 'len', ends: 'index', along: 'text', near: sub(() => GARMENT_POINT, 'len'), at: 'fraction', material: 'text', rgba: 'rgba', pattern: sub(() => PATTERN), materialOverrides: sub(() => MATERIAL_UNITS), grain: 'deg' };
const OUTLINE: UnitTable<GarmentOutline> = { piece: 'text', from: 'len', to: 'len', mirror: 'flag' };
const FACE: UnitTable<GarmentFace> = { rgba: 'rgba', pattern: sub(() => PATTERN), material: 'text' };
const INTERFACING: UnitTable<GarmentInterfacing> = { piece: 'text', kind: 'text' };
const PIECE_FABRIC: UnitTable<GarmentPieceFabric> = { piece: 'text', material: 'text', materialOverrides: sub(() => MATERIAL_UNITS), rgba: 'rgba', inside: sub(() => FACE) };
const LINING: UnitTable<GarmentLining> = {
  material: 'text', rgba: 'rgba', pattern: sub(() => PATTERN), ease: 'len', facing: 'len', faced: 'text', turnUp: 'len', jump: 'len',
  quilting: sub(() => QUILTING),
};

export const BODY_FORM_UNITS: UnitTable<BodyFormMeasurements> = {
  figure: 'text', height: 'len', chest: 'len', underbust: 'len', waist: 'len', hip: 'len', neck: 'len',
  shoulderWidth: 'len', armLength: 'len', upperArm: 'len',
  armAngle: 'deg', elbowBend: 'deg', stance: 'deg', kneeBend: 'deg',
  inseam: 'len', rise: 'len', waistToHip: 'len', backLength: 'len', shoulderToBust: 'len', bustSpan: 'len',
  wrist: 'len', thigh: 'len', knee: 'len', calf: 'len', ankle: 'len',
  skinTone: 'fraction', size: 'text',
};
/** As the Measurements card and physics_get_object's bodyFormAsBuilt show it: the outseam too. */
const BODY_FORM_AS_BUILT: UnitTable<BodyFormMeasurements & { outseam: number }> = { ...BODY_FORM_UNITS, outseam: 'len' };

export const GARMENT_DRAFT_UNITS: UnitTable<GarmentDraft> = {
  garment: 'text', fitTo: 'text', form: sub(() => BODY_FORM_UNITS), top: GARMENT_HEIGHT, legs: 'flag',
  ease: 'len', waistEase: 'len', length: 'len', flare: 'ratio', train: 'len',
  sleeve: 'len', sleeveL: 'len', sleeveR: 'len', cuff: 'len', sleevePieces: 'count', sleeveCut: 'text', sleeveCutL: 'text', sleeveCutR: 'text', armhole: 'len', neckline: 'len', opening: 'flag',
  cuts: sub(() => PLANE), seams: sub(() => PLANE), trims: sub(() => TRIM), motifs: sub(() => MOTIF), rods: sub(() => ROD),
  fullness: sub(() => FULLNESS), elastics: sub(() => GARMENT_ELASTIC), pockets: sub(() => POCKET),
  beltLoops: 'count', belt: sub(() => BELT), straps: sub(() => STRAP), cords: sub(() => CORD), pattern: sub(() => PATTERN), collar: sub(() => COLLAR), lapels: sub(() => LAPELS),
  over: 'text', from: 'fraction', to: 'fraction', cap: 'flag', gores: 'count', fitted: 'flag', pressed: 'flag',
  darts: sub(() => DART), edges: sub(() => GARMENT_EDGE), sculpt: sub(() => SCULPT), sculptAutoDarts: 'flag', curves: sub(() => CURVE),
  attached: sub(() => ATTACHED), inserts: sub(() => INSERT), pieceFabrics: sub(() => PIECE_FABRIC), pieceGrains: 'deg', interfacing: sub(() => INTERFACING), inside: sub(() => FACE), lining: sub(() => LINING), quilting: sub(() => QUILTING), outlines: sub(() => OUTLINE),
  material: 'text', rgba: 'rgba',
};

export const CLOTH_UNITS: UnitTable<ClothSpec> = {
  garment: sub(() => GARMENT_DRAFT_UNITS), pieces: sub(() => PIECE), seams: 'refs', ties: sub(() => TIE),
  arrange: sub(() => ARRANGE), fasten: sub(() => FASTEN), elastics: sub(() => ELASTIC), pattern: sub(() => PATTERN),
  material: 'text', materialOverrides: sub(() => MATERIAL_UNITS), grain: 'deg', spacing: 'len', sewTime: 'seconds', selfCollide: 'flag',
  layer: 'count', draft: sub(() => GARMENT_DRAFT_UNITS), layout: 'text',
  // Filled in where the cloth is built (clothInputs), never stored or sent.
  sceneFabrics: 'stored',
};

/** A cloth spec given over MCP (millimetres), as stored (metres). */
export const clothFromMcp = (c: ClothSpec): ClothSpec => convertByTable(c, CLOTH_UNITS, mmToMetres);
/** A stored cloth spec (metres), as MCP gives it (millimetres). */
export const clothToMcp = (c: ClothSpec): ClothSpec => convertByTable(c, CLOTH_UNITS, metresToMm);
export const bodyFormFromMcp = <T extends Partial<BodyFormMeasurements>>(m: T): T => convertByTable(m, BODY_FORM_UNITS, mmToMetres);
export const bodyFormToMcp = <T extends Partial<BodyFormMeasurements>>(m: T): T => convertByTable(m, BODY_FORM_UNITS, metresToMm);
export const formAsBuiltToMcp = <T extends Partial<BodyFormMeasurements & { outseam: number }>>(m: T): T => convertByTable(m, BODY_FORM_AS_BUILT, metresToMm);
export const draftToMcp = (d: GarmentDraft): GarmentDraft => convertByTable(d, GARMENT_DRAFT_UNITS, metresToMm);
