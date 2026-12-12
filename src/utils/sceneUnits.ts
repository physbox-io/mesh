/**
 * Which fields of a body, geom, joint and scene are lengths: one table per
 * type in types/scene.ts, every field named (the compiler holds each table to
 * its type, so a new field cannot be added without saying what it is). Every
 * interface an agent or a user types into — MCP and the in-app copilot —
 * reads and writes these in millimetres; the scene stores metres. The same
 * table converts both ways, so what a reply gives, a write takes back as it was.
 *
 * Mesh vertex arrays are lengths like any other and cross in millimetres too.
 * A length stored under a metre name (`boreLengthM`, a texture's `depthM`)
 * crosses renamed (`boreLengthMm`, `depthMm`), the old name still taken as an
 * alias in metres; fields named in another unit (`…Mm`, `…Hz`) cross in it.
 * Speeds, masses, volumes, angles, forces and densities stay SI as named.
 */

import type {
  AcousticBowSpec, AcousticMembraneSpec, AcousticShakerSpec, AcousticStringSpec, BrickworkSource, CastPrep, EdgeRoundFeature,
  FeedRoute, FlexureBend, FlexureSpec, HardwarePart, LoadStrength, NonlinearPlateSpec, ReferenceImage, ResonatorTubeSpec,
  RoundEdge, SceneEnvironment, SceneGeom, SceneGraph, SceneJoint, SceneNode, VentStub, WindInstrumentSpec,
} from '../types/scene';
import type { FaceSplit as FaceSplitT, SurfaceTexture as SurfaceTextureT } from './surfaceTexture';
import type { PocketSpec } from './pocketCutter';
import type { PaintLayer } from './vertexPaint';
import { BODY_FORM_UNITS, CLOTH_UNITS, SCENE_FABRIC_UNITS } from './cloth/clothUnits';
import { convertByTable, metresToMm, mmToMetres, sub, type UnitNode, type UnitTable } from './unitTable';

/** Shorthand a geom may be written with (utils/geom.ts normaliseMeshGeomData), kept on the stored geom. */
interface GeomShorthand {
  radius: number; height: number; width: number; depth: number; majorRadius: number; minorRadius: number;
  tubeRadius: number; innerRadius: number; outerRadius: number; wallThickness: number;
  segments: number; radialSegments: number; tubularSegments: number;
  polygon: number[][]; holes: number[][][]; profile: number[][]; centered: boolean;
  verticesZUp: number[]; color: unknown;
}
/** What physics_get_object adds to a mesh geom. */
interface GeomReplyFields { vertCount: number; faceCount: number; bbox: { min: number[]; max: number[] } }

const THREAD: UnitTable<NonNullable<SceneGeom['thread']>> = { pitch: 'len', left: 'flag', fit: 'len' };
const HARDWARE_CUT: UnitTable<NonNullable<SceneGeom['hardware']>> = {
  group: 'text', kind: 'text', size: 'text', part: 'text', bore: 'text', seal: 'text', length: 'len', turned: 'flag',
  quarter: 'count', fit: 'len', washer: 'flag',
};
const BEND: UnitTable<FlexureBend> = { from: 'len', to: 'len', w0: 'fraction', w1: 'fraction', ease: 'text' };
const HFIELD: UnitTable<NonNullable<SceneGeom['hfield']>> = { nrow: 'count', ncol: 'count', data: 'fraction' };
const POCKET: UnitTable<PocketSpec & { at: number[]; normal: number[] }> = {
  outline: 'text', widthMm: 'named', lengthMm: 'named', depthMm: 'named', cornerRadiusMm: 'named', floor: 'text',
  floorRadiusMm: 'named', at: 'len', normal: 'dir',
};
const TEXTURE: UnitTable<SurfaceTextureT> = {
  // The pattern dialog's own values: every length in them is already millimetres (…Mm keys, text outlines).
  pattern: 'text', options: 'named',
  depthM: { mm: 'depthMm' }, borderM: { mm: 'borderMm' }, cellM: { mm: 'cellMm' }, seedAt: 'len', seedNormal: 'dir',
  creaseDeg: 'deg', maxTiltDeg: 'deg', projection: 'text', twistDeg: 'deg', scale: 'ratio', color: 'rgba',
};
/** Brushed colour: segment counts (or a refined mesh's edge in microns), vertex indices and colours; no metres. */
const PAINT: UnitTable<PaintLayer & { paintedVertices: number; colors: unknown }> = {
  res: 'count', idx: 'index', rgba: 'rgba', paintedVertices: 'count', colors: 'rgba',
};
const FACE_SPLIT: UnitTable<FaceSplitT> = { at: 'len', normal: 'dir', seeds: 'len' };
const BBOX: UnitTable<{ min: number[]; max: number[] }> = { min: 'len', max: 'len' };

export const GEOM_UNITS: UnitTable<SceneGeom & GeomShorthand & GeomReplyFields> = {
  pocket: sub(() => POCKET), id: 'text', name: 'text', type: 'text', size: 'len', csg: 'text', role: 'text',
  bend: sub(() => BEND), csgDerived: 'text', colliderOf: 'text', internal: 'flag', rgba: 'rgba',
  paint: sub(() => PAINT), textures: sub(() => TEXTURE), faceSplits: sub(() => FACE_SPLIT),
  fromto: 'len', pos: 'len', quat: 'dir', euler: 'deg', mass: 'kg', density: 'density',
  contype: 'flag', conaffinity: 'flag', condim: 'count', friction: 'ratio', glow: 'fraction', wallContactTime: 'seconds',
  solref: 'ratio', solimp: 'ratio', margin: 'len', gap: 'len', maxHullVert: 'count', stableMesh: 'flag',
  vertices: 'len', faces: 'index', dynamic: 'flag',
  dentYieldNs: 'named', dentDepthPerNs: 'len', dentRadius: 'len', dentMaxDepth: 'len', pierceImpulseNs: 'named',
  deformCollision: 'flag',
  cutNormal: 'dir', cutAt: 'len', cutDepth: 'len', cutTwist: 'rad', cutInside: 'flag', cutFace: 'flag',
  cutOutline: 'len', cutHoles: 'len', cutProfile: 'len', cutWidth: 'len', cutWall: 'flag',
  cutAxis: { columns: [0, 1, 2] }, cutBorder: 'len',
  thread: sub(() => THREAD), facets: 'count', ringInner: 'len', hardware: sub(() => HARDWARE_CUT),
  latticeGeom: 'flag', renderVertices: 'len', baseVertices: 'len', baseRenderVertices: 'len', baseColliderVertices: 'len', basePos: 'len',
  contactClass: 'text', contactGroup: 'index', colliderVertices: 'len', colliderFaces: 'index', denseColliderOf: 'text',
  hfield: sub(() => HFIELD),
  radius: 'len', height: 'len', width: 'len', depth: 'len', majorRadius: 'len', minorRadius: 'len',
  tubeRadius: 'len', innerRadius: 'len', outerRadius: 'len', wallThickness: 'len',
  segments: 'count', radialSegments: 'count', tubularSegments: 'count',
  polygon: 'len', holes: 'len', profile: 'len', centered: 'flag', verticesZUp: 'len', color: 'rgba',
  vertCount: 'count', faceCount: 'count', bbox: sub(() => BBOX),
};

const isSlide = (j: Record<string, unknown>) => j.type === 'slide';
const ACTUATOR: UnitTable<NonNullable<SceneJoint['actuator']>> = {
  type: 'text', kv: 'ratio', gear: 'ratio', ctrlValue: 'ratio', forceLimit: 'newtons',
};
export const JOINT_UNITS: UnitTable<SceneJoint & { id: string }> = {
  id: 'text', name: 'text', type: 'text', axis: 'dir', pos: 'len', damping: 'ratio', stiffness: 'ratio',
  // Degrees on a hinge, metres on a slide.
  springref: { when: isSlide, then: 'len' }, range: { when: isSlide, then: 'len' },
  frictionloss: 'newtons', limited: 'flag', hardStop: 'flag', armature: 'inertia', actuator: sub(() => ACTUATOR),
  initialVelocity: 'velocity', crumpleTorqueNm: 'named', crumpleRangeDeg: 'deg', crumpleDampingAfter: 'ratio',
};

const SHATTER_FROM: UnitTable<NonNullable<SceneNode['shatterFrom']>> = {
  joint: 'text', pos: 'len', quat: 'dir', vel: 'velocity', angvel: 'velocity',
};
const LOAD_STRENGTH: UnitTable<LoadStrength> = { flexuralMPa: 'named', tensileMPa: 'named', modulusGPa: 'named', ductile: 'flag' };
const HARDWARE_PART: UnitTable<HardwarePart> = {
  kind: 'text', size: 'text', lengthMm: 'named', path: 'len', washer: 'flag', piece: 'text', seat: 'text', fastens: 'text', polarity: 'dir',
};
const FLEXURE: UnitTable<FlexureSpec> = {
  kind: 'text', filament: 'text', thicknessMm: 'named', lengthMm: 'named', widthMm: 'named', folds: 'count', archRiseMm: 'named',
  stiffness: 'ratio', maxTravel: 'named', bridgeNodeId: 'refs',
};
type ToneHole = NonNullable<WindInstrumentSpec['toneholeJoints']>[number];
type Valve = NonNullable<WindInstrumentSpec['valveJoints']>[number];
type SlideJoint = NonNullable<WindInstrumentSpec['slideJoint']>;
const TONE_HOLE: UnitTable<ToneHole> = { jointName: 'text', axialFraction: 'fraction', diameterMm: 'named' };
const VALVE: UnitTable<Valve> = { jointName: 'text', semitones: 'ratio', strokeM: { mm: 'strokeMm' } };
const SLIDE_JOINT: UnitTable<SlideJoint> = {
  jointName: 'text',
  maxExtensionM: { mm: 'maxExtensionMm' },
  direction: 'ratio',
  lengthMultiplier: 'ratio',
};
const WIND: UnitTable<WindInstrumentSpec> = {
  exciter: 'text', breathKPa: 'named', embouchureHz: 'named',
  boreLengthM: { mm: 'boreLengthMm' }, mouthRadiusM: { mm: 'mouthRadiusMm' }, bellRadiusM: { mm: 'bellRadiusMm' },
  flareExponent: 'ratio', toneholeJoints: sub(() => TONE_HOLE), valveJoints: sub(() => VALVE),
  slideJoint: sub(() => SLIDE_JOINT),
  vibratoRateHz: 'named', vibratoDepth: 'fraction', reedStiffness: 'ratio', breathSmoothingMs: 'named',
  freeReedBendCents: 'named', doubleReedNasality: 'ratio',
};
const STRING: UnitTable<AcousticStringSpec> = {
  material: 'text', diameterMm: 'named', tensionN: 'named', pluckPos: 'fraction', resonatorNodeId: 'refs',
  nonlinearPitchDroop: 'ratio', actionHeightMm: 'named', polarizationAngleDeg: 'named',
  feltHardness: 'ratio', feltHysteresis: 'ratio', soundboardBloomMs: 'named', hammerKnockGain: 'ratio',
  unisonDetuneCents: 'named', sympatheticResonance: 'fraction', vibratoRateHz: 'named', vibratoDepthCents: 'named',
};
const MEMBRANE: UnitTable<AcousticMembraneSpec> = {
  material: 'text', tensionNPerM: 'named', thicknessMm: 'named', shape: 'text', shellNodeId: 'refs', kettleCoupling: 'fraction',
  snareBuzz: 'fraction', pitchGlideSemitones: 'named', pitchGlideDecayMs: 'named', nonlinearGlide: 'ratio',
  snareStrainerTension: 'fraction', rimshotSensitivity: 'ratio', coupledMembraneIds: 'refs', bridgeCoupling: 'fraction',
};
const PLATE: UnitTable<NonlinearPlateSpec> = {
  enabled: 'flag', crashSensitivity: 'ratio', bloomDelayMs: 'named', pitchGlideCents: 'named', shimmerMix: 'fraction', archRatio: 'ratio',
  washDecaySec: 'named', sizzleDecaySec: 'named', airRolloffHz: 'named', stickAttackGain: 'ratio', bronzeDamping: 'ratio',
};
const TUBE: UnitTable<ResonatorTubeSpec> = {
  endCondition: 'text', coupledBarNodeId: 'refs', vaneJointName: 'text', vaneMaxOcclusion: 'fraction', tuningHz: 'named',
};
const BOW: UnitTable<AcousticBowSpec> = { rosinGrip: 'ratio', rosinFriction: 'ratio', hairWidthMm: 'named', forceScale: 'ratio' };
const SHAKER: UnitTable<AcousticShakerSpec> = {
  kind: 'text', grainCount: 'count', grainMaterial: 'text', shellMaterial: 'text', fillFraction: 'fraction',
  shellResonanceHz: 'named', shakerSensitivity: 'ratio', shakerBrightness: 'fraction', shakerDamping: 'ratio',
};
const BRICKWORK: UnitTable<BrickworkSource> = {
  shape: sub(() => GEOM_UNITS), standardId: 'text', bond: 'text', jointMm: 'named', toySizes: 'text', toyInventory: 'count',
  hollowStuds: 'count', colour: 'text',
};
const STOP: UnitTable<{ point: number[]; normal: number[] }> = { point: 'len', normal: 'dir' };
const ROUND_EDGE: UnitTable<RoundEdge> = {
  kind: 'text', a: 'len', b: 'len', n1: 'dir', n2: 'dir', t1: 'dir', t2: 'dir', convex: 'flag', stops: sub(() => STOP),
  centre: 'len', axis: 'dir', radius: 'len', ref: 'dir', segments: 'count',
};
const EDGE_ROUND: UnitTable<EdgeRoundFeature> = { mode: 'text', size: 'len', edges: sub(() => ROUND_EDGE) };
const LATTICE_CAGE: UnitTable<NonNullable<SceneNode['latticeCage']>> = {
  unit: 'len', coords: 'count', faces: 'index', faceSizes: 'count', wires: 'index', wireSizes: 'count', creases: 'index',
};
const MM_BOX: UnitTable<{ mm: number; atMm: number[] }> = { mm: 'named', atMm: 'named' };
const PRINT_POSE: UnitTable<NonNullable<SceneNode['printPose']>> = { up: 'dir', spin: 'rad', cutFor: 'named' };
const POUR_BOX: UnitTable<NonNullable<SceneNode['pourBox']>> = {
  pourDepthMm: 'named', silicone: 'text', siliconeMm3: 'named', options: 'named', masterIds: 'refs',
};
const VENT: UnitTable<VentStub> = { at: 'named', r: 'named', z: 'named' };
const FEED: UnitTable<FeedRoute> = { down: 'named', gate: 'named', runnerZ: 'named', r: 'named', gateR: 'named', funnelR: 'named', funnelDepth: 'named' };
type MoldSim = NonNullable<NonNullable<SceneNode['simulation']>['mold']>;
const MOLD: UnitTable<MoldSim> = {
  masterVolumeMm3: 'named', laidOpen: 'flag', partingZMm: 'named', splitOpenShiftMm: 'named', pullDirection: 'text',
  cavityHoldsTop: 'flag', feed: sub(() => FEED), ventStubs: sub(() => VENT), featureLines: 'text', liner: 'text',
};
const SIMULATION: UnitTable<NonNullable<SceneNode['simulation']>> = {
  kind: 'text', material: 'text', createdAt: 'text', cellMm: 'named', toleranceMm: 'named', placement: 'text',
  stage: 'index', stages: 'count', planKey: 'text', source: 'text', mold: sub(() => MOLD),
};

/**
 * Shorthand a body may be written with: one geom's fields on the body itself,
 * flags, and requests (cuts, rounds, patterns, paint, lattice, sculpt, tuneTo)
 * that their own code reads.
 */
interface NodeShorthand extends Omit<GeomShorthand, 'radius' | 'height' | 'width' | 'depth' | 'majorRadius' | 'tubeRadius' | 'innerRadius' | 'outerRadius'> {
  position: number[]; rgba: number[]; size: number[]; fromto: number[]; vertices: number[]; renderVertices: number[]; faces: number[];
  friction: number[]; contype: number; conaffinity: number; condim: number; solref: number[]; solimp: number[];
  thread: SceneGeom['thread'];
  dynamic: boolean; static: boolean; fixed: boolean;
  tuneTo: unknown; drillNodalHole: boolean; lattice: unknown; sculpt: unknown; cuts: unknown; roundEdges: unknown;
  roundings: unknown; patterns: unknown; pattern: unknown; paint: unknown;
}
/** What the scene-wide and object replies add to a body. */
interface NodeReplyFields { colliderGeoms: number; worldPos: number[]; worldPosSource: string }

export const NODE_UNITS: UnitTable<SceneNode & NodeShorthand & NodeReplyFields> = {
  id: 'text', name: 'text', mass: 'kg', density: 'density', type: 'text', pos: 'len', quat: 'dir', euler: 'deg',
  geoms: sub(() => GEOM_UNITS), joints: sub(() => JOINT_UNITS), children: sub(() => NODE_UNITS),
  allowCoupling: 'flag', isRack: 'flag', coupleTargetId: 'refs', coupleRatio: 'ratio', weldTargetId: 'refs', weldRigid: 'flag',
  connectTargetId: 'refs', connectAnchor: 'len', connectAnchorLocal: 'len',
  weldBreakForceN: 'named', weldBreakTorqueNm: 'named', weldBreakHoldSteps: 'count', shatterImpulseNs: 'named',
  deformMaterial: 'text', shatterThicknessRef: 'len', shatterPieces: 'count', shatterSeed: 'count', shatterPattern: 'text',
  shatterSpread: 'velocity', shatterDepth: 'count', shatterGeneration: 'count', shatterFrom: sub(() => SHATTER_FROM),
  loadStrength: sub(() => LOAD_STRENGTH), joinMaterial: 'text',
  isWedge: 'flag', width: 'len', depth: 'len', height: 'len', wedgeAngle: 'deg', isPyramid: 'flag', isCone: 'flag',
  isTorus: 'flag', isTube: 'flag', radius: 'len', majorRadius: 'len', tubeRadius: 'len', innerRadius: 'len', outerRadius: 'len',
  isCurve: 'flag', curvePoints: 'len', curveWidth: 'len', curveThickness: 'len', curveSegments: 'count', curveClosed: 'flag',
  curveBank: 'deg', isPulleyWheel: 'flag', leftTargetId: 'refs', rightTargetId: 'refs', pulleyRadius: 'len', isPulleyRope: 'flag',
  cloth: sub(() => CLOTH_UNITS), bodyForm: sub(() => BODY_FORM_UNITS), bodyFormBuilt: 'stored', pulleyWheelId: 'refs',
  leftStrands: 'count', rightStrands: 'count', isAerodynamic: 'flag', rot: 'stored', teeth: 'count', toothForm: 'named',
  basePos: 'len', isHardwareComponent: 'flag', hardwareType: 'text', hardwareSpec: 'stored', hardwarePart: sub(() => HARDWARE_PART),
  flexure: sub(() => FLEXURE), tunedPitchHz: 'named', acousticString: sub(() => STRING), windInstrument: sub(() => WIND),
  acousticMembrane: sub(() => MEMBRANE), nonlinearPlate: sub(() => PLATE), resonatorTube: sub(() => TUBE),
  acousticBow: sub(() => BOW), acousticShaker: sub(() => SHAKER), resonatorNodeId: 'refs', waterFill: 'fraction', script: 'text', meshScript: 'text', scad: 'text', scadUnits: 'text',
  brickwork: sub(() => BRICKWORK), laidFrom: 'refs', csgEnabled: 'flag', csgCollision: 'text', csgSectors: 'count',
  csgFn: 'count', csgHoleAxis: 'text', csgMass: 'kg', csgHash: 'stored', csgScad: 'text', csgVolume: 'volume',
  csgHullVolume: 'volume', csgCentroid: 'len', csgWarning: 'text', csgError: 'text', edgeRounds: sub(() => EDGE_ROUND),
  edgeRoundsLost: 'count', collision: 'text', collisionHulls: 'count', collisionResolution: 'count', collisionMass: 'kg',
  collisionHash: 'stored', collisionDecomposed: 'flag', collisionSolidity: 'fraction', collisionCavities: 'named',
  collisionIntrusion: sub(() => MM_BOX), collisionUncovered: sub(() => MM_BOX), collisionWarning: 'text', collisionError: 'text',
  isSculpt: 'flag', sculptBase: 'text', sculptVersion: 'count', sculptEdited: 'flag', isLattice: 'flag',
  latticeCage: sub(() => LATTICE_CAGE), latticeSubdiv: 'count', latticeThickness: 'len', latticeOrigin: 'len',
  latticeVersion: 'count', latticeBaked: 'flag', latticeEdited: 'flag', isComposite: 'flag', compositeType: 'text',
  compositeCount: 'text', compositeSize: 'lenText', compositePrefix: 'text', compositeCurve: 'text', weldLastToId: 'refs',
  printPose: sub(() => PRINT_POSE), printApart: 'flag', pourBox: sub(() => POUR_BOX), slipMold: 'text', simulation: sub(() => SIMULATION),
  // Shorthand and requests.
  position: 'len', rgba: 'rgba', color: 'rgba', size: 'len', fromto: 'len', vertices: 'len', renderVertices: 'len', faces: 'index',
  verticesZUp: 'len', polygon: 'len', holes: 'len', profile: 'len', centered: 'flag', minorRadius: 'len', wallThickness: 'len',
  segments: 'count', radialSegments: 'count', tubularSegments: 'count', thread: sub(() => THREAD),
  friction: 'ratio', contype: 'flag', conaffinity: 'flag', condim: 'count', solref: 'ratio', solimp: 'ratio',
  dynamic: 'flag', static: 'flag', fixed: 'flag', tuneTo: 'request', drillNodalHole: 'flag', lattice: 'request',
  sculpt: 'request', cuts: 'request', roundEdges: 'request', roundings: 'request', patterns: 'request', pattern: 'request',
  paint: 'request',
  colliderGeoms: 'count', worldPos: 'len', worldPosSource: 'text',
};

/** A body's own fields, not its geoms, joints or children (each of which its own filling converts). */
export const NODE_OWN_UNITS: Record<string, UnitNode> = { ...NODE_UNITS, geoms: 'refs', joints: 'refs', children: 'refs' };

const REFERENCE_IMAGE: UnitTable<ReferenceImage> = {
  id: 'text', name: 'text', src: 'markup', aspect: 'ratio', plane: 'text', pos: 'len', width: 'len', opacity: 'fraction',
  overlay: 'flag', hidden: 'flag',
};
const ENVIRONMENT: UnitTable<SceneEnvironment> = {
  gravityZ: 'velocity', windX: 'velocity', windY: 'velocity', windGusting: 'flag', density: 'density',
  floorFriction: 'ratio', floorBounce: 'fraction', background: 'text', waterLevel: 'len', shake: 'text',
};
const CAST_ORIGINAL: UnitTable<CastPrep['originals'][string]> = { shape: sub(() => NODE_UNITS), signature: 'stored' };
const CAST_PREP: UnitTable<CastPrep> = {
  draftDeg: 'deg', draftMode: 'text', partingZ: 'len', edges: 'named', originals: { each: sub(() => CAST_ORIGINAL) },
  skipped: 'text', sharpEdges: 'count',
};
/** A scene as get_scene gives it: the graph, and the environment and note cards beside it. */
export const GRAPH_UNITS: UnitTable<SceneGraph & { noteCards: unknown }> = {
  nodes: sub(() => NODE_UNITS), name: 'text', castPrep: sub(() => CAST_PREP), simFidelity: 'text',
  badlyMade: 'text', badlyMadeSeed: 'count',
  referenceImages: sub(() => REFERENCE_IMAGE), environment: sub(() => ENVIRONMENT), brickwork: 'named', noteCards: 'markup',
  fabrics: sub(() => SCENE_FABRIC_UNITS),
};

type Table = UnitTable<object>;
/**
 * OpenSCAD source is millimetres at every interface. A body written there
 * without `scadUnits` is marked 'mm'; a stored body whose source predates the
 * flag (metres) is given back marked 'm', so writing it back keeps it right.
 */
type ScadMarked = { scad?: unknown; scadUnits?: string; children?: unknown };
const hasScad = (n: ScadMarked) => typeof n.scad === 'string' && n.scad.trim() !== '';
function markScadOut<N>(n: N): N {
  if (!n || typeof n !== 'object') return n;
  const m = n as ScadMarked;
  const out: ScadMarked = hasScad(m) && m.scadUnits === undefined ? { ...m, scadUnits: 'm' } : { ...m };
  if (Array.isArray(m.children)) out.children = m.children.map(markScadOut);
  return out as N;
}
function markScadIn<N>(n: N, deep: boolean): N {
  if (!n || typeof n !== 'object') return n;
  const m = n as ScadMarked;
  const out: ScadMarked = hasScad(m) && m.scadUnits === undefined ? { ...m, scadUnits: 'mm' } : { ...m };
  if (deep && Array.isArray(m.children)) out.children = m.children.map((c) => markScadIn(c, true));
  return out as N;
}

/** A body (with its geoms, joints and children) as stored, in millimetres. */
export const nodeToMcp = <N>(n: N): N => markScadOut(convertByTable(n, NODE_UNITS as Table, metresToMm));
/** A body given in millimetres, with its geoms, joints and children, as stored. */
export const nodeFromMcp = <N>(n: N): N => markScadIn(convertByTable(n, NODE_UNITS as Table, mmToMetres), true);
/** Only a body's own fields, from millimetres. */
export const nodeOwnFromMcp = <N>(n: N): N => markScadIn(convertByTable(n, NODE_OWN_UNITS as Table, mmToMetres), false);
export const geomToMcp = <G>(g: G): G => convertByTable(g, GEOM_UNITS as Table, metresToMm);
export const geomFromMcp = <G>(g: G): G => convertByTable(g, GEOM_UNITS as Table, mmToMetres);
/** A joint from millimetres; `type` decides whether range and springref are lengths. */
export const jointFromMcp = <J extends { type?: string }>(j: J, type?: string): J => {
  const typed = type !== undefined && j.type === undefined ? { ...j, type } : j;
  const out = convertByTable(typed, JOINT_UNITS as Table, mmToMetres);
  if (typed !== j) delete (out as { type?: string }).type;
  return out;
};
export const graphToMcp = <G>(g: G): G => {
  const out = convertByTable(g, GRAPH_UNITS as Table, metresToMm) as G & { nodes?: unknown[] };
  return Array.isArray(out.nodes) ? { ...out, nodes: out.nodes.map(markScadOut) } : out;
};
export const graphFromMcp = <G>(g: G): G => convertByTable(g, GRAPH_UNITS as Table, mmToMetres);
export const referenceImageToMcp = <R>(r: R): R => convertByTable(r, REFERENCE_IMAGE as Table, metresToMm);
