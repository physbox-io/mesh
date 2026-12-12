import type { PaintLayer } from '../utils/vertexPaint';
import type { FaceSplit, SurfaceTexture } from '../utils/surfaceTexture';
import type { PocketSpec } from '../utils/pocketCutter';
import type { PourBoxOptions } from '../utils/siliconeMold';
import type { LinerPairId } from '../utils/linerMaterials';
import type { BrickworkOptions } from '../utils/brickwork';
import type { ClothSpec, BodyFormMeasurements, SceneFabric } from './cloth';
export type GeomType = 'capsule' | 'sphere' | 'box' | 'plane' | 'cylinder' | 'ellipsoid' | 'mesh' | 'hfield';
export type JointType = 'hinge' | 'slide' | 'ball' | 'free';

// How a geom takes part in a body's CSG (boolean) program. Only meaningful on a
// node with csgEnabled — elsewhere every geom is an independent solid, which is
// what 'union' means anyway.
export type CsgOp = 'union' | 'difference' | 'intersection';

// What a geom is FOR. Undefined (the default, and every pre-CSG geom) means
// both: it renders and it collides, as geoms always have.
//   'visual'    — drawn, but contype/conaffinity forced to 0 and carries no mass
//   'acoustic'  — drawn, non-colliding & massless in MuJoCo, but actively read by acoustic solvers (reeds, mouthpieces, snare wires)
//   'collision' — simulated, never drawn
export type GeomRole = 'visual' | 'collision' | 'acoustic';

// How a body's geometry reaches MuJoCo's contact solver. See SceneNode.collision.
export type CollisionMode = 'auto' | 'hull' | 'decompose' | 'primitives' | 'hfield';

/** The hardware features a part can have cut into it; see utils/hardwareCuts.ts. */
export type HardwareCutKind = 'nut_trap' | 'nut_slot' | 'counterbore' | 'insert' | 'insert_boss' | 'bearing' | 'oring' | 'seal_cord'
  | 'rail_seat' | 'rod_clamp' | 'lm_housing' | 'snap_hook' | 'snap_catch'
  | 'magnet_pocket' | 'standoff' | 'threaded_hole';
/**
 * Where an O-ring groove seals: in a face, against a lid pressed onto it; in a
 * bore's wall, around a shaft pushed through; or around a boss, inside the bore
 * it is pushed into.
 */
export type SealType = 'face' | 'bore' | 'piston';
/** What goes into a hardware feature's hole: a screw through it, a thread in it, or a heat-set insert. */
export type HardwareBore = 'clearance' | 'tapped' | 'insert';

/** The moving pieces a bought part can have, each a body of its own on a joint. */
export type HardwarePartPiece = 'inner' | 'carriage' | 'middle' | 'coil';

/** The bought hardware that can be put in a scene; see utils/hardwareParts.ts. */
export type CorePartKind = 'bearing' | 'screw' | 'nut' | 'shaft' | 'oring' | 'insert' | 'washer' | 'magnet';
/**
 * Every kind of bought part. Each family past the core ones lives in a module
 * of its own (utils/linearParts.ts, utils/extrusionParts.ts) and adds its
 * kinds here.
 */
export type LinearPartKind = 'mgn_rail' | 'linear_rod' | 'drawer_runner';
/** What pushes back or drives: see utils/motionParts.ts. */
export type MotionPartKind = 'spring' | 'stepper';
/** Aluminium extrusion and what joins it; see utils/extrusionParts.ts. */
export type ExtrusionPartKind = 'extrusion' | 'tnut' | 'corner_bracket' | 'joint_plate' | 'end_tap' | 'vslot_carriage';
export type HardwarePartKind = CorePartKind | LinearPartKind | ExtrusionPartKind | MotionPartKind;

/**
 * What a body is when it is a piece of bought hardware rather than something
 * made. Bought parts are drawn and simulated but never exported for printing
 * or machining, and never analysed as if they were going to be.
 */
export interface HardwarePart {
  kind: HardwarePartKind;
  /** A bolt size (M3), a bearing number (608), a shaft diameter in mm (8), an O-ring (20×2) or a seal cord's diameter (2). */
  size: string;
  /** Under the head for a screw, overall for a shaft, cut to length for seal cord, mm. */
  lengthMm?: number;
  /**
   * The line an O-ring or a length of cord lies along, a closed loop in the
   * part's own XY plane, metres: the groove it is seated in, as it sits there.
   */
  path?: number[][];
  /** A screw with a plain washer under its head. */
  washer?: boolean;
  /**
   * A body that is one moving piece of a larger part: a bearing's inner race,
   * the carriage on a rail or a bushing on a rod, a runner's middle member.
   */
  piece?: HardwarePartPiece;
  /**
   * The hardware cut in the parent body this sits in. A seated part is rigid to
   * that body, takes no contacts (the cut holds it, not the solver), and follows
   * the cut when the cut is moved or resized.
   */
  seat?: string;
  /** A screw's: the body it fastened to the one it sits in, by a weld on that body. */
  fastens?: string;
  /** For a magnet: 1 = north pole along +Z, -1 = north pole along -Z. */
  polarity?: 1 | -1;
}

export interface SceneGeom {
  /**
   * A smooth pocket cut (physics_cut shape 'pocket'): the outline, depth and
   * floor it was built from, and where on the body it was placed. The geom
   * itself is the mesh pocketMesh made from these.
   */
  pocket?: PocketSpec & { at: number[]; normal: number[] };
  /**
   * An id of its own, carried by geoms that came from the copilot (see RawGeom
   * in src/utils/sceneNodes.ts) and by the one the SCAD compile creates. Geoms
   * are addressed by `name` everywhere; nothing reads this.
   */
  id?: string;
  name: string;
  type: GeomType;
  size: number[];
  // CSG authoring (source primitives). 'difference' geoms are cut OUT of the
  // union of the body's positive geoms; they are never emitted to MJCF.
  csg?: CsgOp;
  role?: GeomRole;
  /**
   * A compliant flexure leaf (utils/flexure.ts): drawn bent between an end that
   * stays with the parent body and one that follows this body's joint, instead
   * of riding rigidly on the body. Physics never sees it; the joint's spring does.
   */
  bend?: FlexureBend;
  // Set on geoms *generated* by evaluating the body's CSG program — or, for a
  // body that is not a boolean at all, by decomposing its mesh into convex
  // colliders — so a recompile can replace them wholesale and tell them from
  // authored ones.
  csgDerived?: 'visual' | 'collider';
  // On a decomposition's collider: the name of the mesh geom it is a piece
  // of. Only that mesh stops colliding as itself (resolveCsgGeoms); a body's
  // other meshes go on as they were. Absent on older colliders, which stand in
  // for every colliding mesh of the body.
  colliderOf?: string;
  /**
   * Made by a builder from the body's own parameters (a dress form's head,
   * limbs and torso slabs), not authored one by one: the hierarchy and the
   * sub-geometry picker leave it out unless "Show generated parts" is on
   * (store/treeViewStore). UI only: it is compiled, drawn and collides as
   * any other geom.
   */
  internal?: boolean;
  rgba?: number[];
  // Colour brushed onto part of this geom's surface (see utils/vertexPaint).
  // Purely decorative: nothing in the physics, the MJCF emitter or any exporter
  // reads it.
  paint?: PaintLayer;
  /**
   * Surface patterns laid onto faces of this geom (see utils/surfaceTexture),
   * in order. Authoring intent only: the patterned mesh is derived from these
   * and the geom's own surface, cached outside the graph (utils/geomSurface),
   * and drawn and exported in place of the geom. The MJCF emitter never reads
   * it, so the physics is the shape as authored.
   */
  textures?: SurfaceTexture[];
  /**
   * Seams drawn across this geom's faces with the knife (see FaceSplit). Like
   * `textures`, nothing in the physics reads them: they divide a face into
   * faces for the patterns and anything else that grows a region over it.
   */
  faceSplits?: FaceSplit[];
  fromto?: number[];
  pos?: number[];
  quat?: number[];
  euler?: number[];
  mass?: number;
  /**
   * What the geom is made of, in kg/m3. MuJoCo weighs a geom by its volume at
   * a default density of 1000 — water — so a body says how heavy it is either
   * by stating `mass` outright or by saying what it is made of and letting its
   * size do the rest. The second is what survives being rescaled, and it is
   * the only one that can tell a tree from a building of the same shape: oak
   * timber is about 700, concrete about 2400, and a crown of leaves, which is
   * mostly the air between them, is single digits.
   *
   * Ignored when `mass` is set, which wins.
   */
  density?: number;
  contype?: number;
  conaffinity?: number;
  condim?: number;
  friction?: number[];
  /**
   * Neon: 0 to 1, how strongly the geom shines in its own colour, with a halo
   * of light round it. Decorative, like rgba: it never reaches the physics.
   */
  glow?: number;
  /**
   * Contact time constant a convex piece of a thin wall takes when it has no
   * solref of its own and the scene is not in print fidelity (see
   * wallContactTime in convexDecomposition.ts).
   */
  wallContactTime?: number;
  solref?: number[];
  solimp?: number[];
  margin?: number;
  gap?: number;
  /**
   * For type='mesh': the most corners MuJoCo may keep when it hulls this mesh
   * for collision (`<mesh maxhullvert>`). Drawing still uses every vertex.
   * Shards set it, because collision between mesh hulls costs more per corner
   * and nobody can see a chip's hull while it tumbles.
   */
  maxHullVert?: number;
  /**
   * For type='mesh': these vertices will not change for as long as the geom
   * exists, so the mesh may go straight into the physics worker's file cache
   * on its first build instead of waiting to prove it is stable. Shards set it.
   */
  stableMesh?: boolean;
  // For type='mesh': flat array of vertex positions (x0,y0,z0, x1,y1,z1, ...) and
  // Flat array of triangle face indices (i0,j0,k0, i1,j1,k1, ...).
  // `vertices` are in Three.js Y-up space [x, z, -y]; mjcf.ts rotates (x,y,z)->(x,-z,y) for MuJoCo Z-up.
  vertices?: number[];
  faces?: number[];
  // When true, the mesh is drawn inside the Z-up body group and tracks MuJoCo's body transform.
  // REQUIRED pair: every `dynamic: true` mesh MUST also set `renderVertices` (raw Z-up [x, y, z]) —
  // SceneLayer renders dynamic meshes strictly from `renderVertices`, so omitting it makes the mesh invisible!
  // Conversely, omitting `dynamic: true` on Z-up `vertices` draws it flipped 90° vertical in static Y-up space.
  dynamic?: boolean;
  /**
   * How hard this surface has to be struck before it takes a dent, in N*s.
   *
   * Undefined means it is rigid, which is what every geom was before this. A
   * steel plate given a yield of, say, 6 N*s is unmarked by anything soft or
   * slow and cratered by a dropped weight — which is the whole point: the same
   * plate, two different blows, two different outcomes.
   *
   * DENTS ARE COSMETIC. The contact solver keeps using the undented mesh,
   * because re-uploading a collision mesh means rebuilding the model and that
   * cannot happen at the rate contacts arrive. Deformation lives outside the
   * scene graph entirely (see store/dentStore.ts) and is cleared by Reset.
   */
  dentYieldNs?: number;
  /** Metres of depth per newton-second over the yield. The plasticity, near enough. */
  dentDepthPerNs?: number;
  /** Radius of the crater, in metres. Defaults to a fraction of the mesh's size. */
  dentRadius?: number;
  /** Hard cap on how deep one spot can ever be pushed, in metres. */
  dentMaxDepth?: number;
  /**
   * The blow that goes straight through, in N*s.
   *
   * Above this the surface is not dented, it is holed: the material under the
   * striker is gone rather than pushed aside. Should sit well above
   * `dentYieldNs` — a sheet that dents at 6 and pierces at 7 has no range in
   * which it behaves like a sheet.
   *
   * Cosmetic in the same way a dent is. The contact solver keeps using the
   * whole surface, so something can be thrown through a holed plate and still
   * bounce off where the hole is. Undefined means it can never be pierced.
   */
  pierceImpulseNs?: number;
  /**
   * Whether damage to this surface is real to the contact solver, or only seen.
   *
   * Off by default, and that default is not timidity — it is the only way
   * deformation can be free. A dent is a change of geometry, and geometry
   * reaches MuJoCo by compiling the scene to MJCF and building a new model, so
   * every blow that counts costs a rebuild. Off, a hundred impacts cost nothing
   * and the plate collides flat; on, each one costs a rebuild and the hole is
   * somewhere things can fall through.
   *
   * A HOLE ALSO NEEDS DECOMPOSING. MuJoCo collides a mesh as its convex hull,
   * which fills a hole straight back in, so a pierced surface with this set is
   * switched to `collision: 'decompose'` — V-HACD, which is the expensive part
   * and the reason this is a choice rather than the default.
   */
  deformCollision?: boolean;
  /**
   * For a geom that cuts (csg:'difference'): where it goes into the part, and
   * how far.
   *
   * The authoring intent, from which `pos`, `quat` and the length in `size` are
   * DERIVED — see cutGeometry in utils/csg.ts. Stored because those cannot be
   * read back into it: a cylinder from 10 to 22 is a 12 mm cutter centred at 16,
   * and recovering "10 mm in, perpendicular to that face" from it would mean
   * knowing which end was the entry and how much was overshoot.
   *
   * `cutNormal` is the OUTWARD direction of the surface, and it is a direction
   * rather than a choice of six axes on purpose. A lattice vertex is three
   * integers, but a face joining any three of them can point anywhere, and a
   * bevelled, smoothed or imported surface certainly does — snapping to the
   * nearest axis puts the hole at an angle to the face it was asked for,
   * quietly.
   *
   * Nothing downstream reads these. The boolean, the MJCF and every exporter
   * see an ordinary positioned primitive, exactly as they did before.
   */
  cutNormal?: number[];
  /** The point on that surface the cut is centred on, in the body frame. */
  cutAt?: number[];
  /**
   * Depth in metres into the material from `cutAt`. 0 or absent cuts through.
   * On a boss (a `union` geom with a `cutNormal`) it is the height it stands
   * OUT of the surface instead, and is never through.
   */
  cutDepth?: number;
  /**
   * How far a box cut is turned about its own line, in radians. The line alone
   * leaves the turn arbitrary; a face feature sets it so the slot's width and
   * breadth run along the face's own edges rather than at an angle to them.
   */
  cutTwist?: number;
  /**
   * `cutAt` is a point INSIDE the part, where the cut ends, and the cut runs
   * from there out along `cutNormal` to the nearest surface, `cutDepth` past
   * the point. For a pocket buried under the face, such as the slot a nut is
   * slid into from the side: it stays where the nut is when the part changes
   * round it, instead of following the face it happens to come out of.
   */
  cutInside?: boolean;
  /**
   * Made by insetting a face (the I gesture): sized to the flat face it sits
   * on, and re-opened by I on that face rather than joined by another.
   */
  cutFace?: boolean;
  /**
   * A face feature on a face that is neither a rectangle nor a disk: its inset
   * outline, anticlockwise, in metres, in the cut's own frame. The geom is a
   * mesh, and cutGeometry stands this up as a prism.
   */
  cutOutline?: number[][];
  /**
   * Holes in `cutOutline`, each a loop clockwise in the same frame: the prism
   * becomes a ring the shape of the outline, as a groove that follows a rim is.
   */
  cutHoles?: number[][][];
  /**
   * A feature seen from the side rather than from above: its profile in the
   * plane of the cut's own X (along the face) and the normal, [x, z] in
   * metres with z = 0 on the surface, extruded `cutWidth` across the face
   * (the cut's Y). The geom is a mesh; cutGeometry builds it. A snap hook's
   * beam and lip, ramp and catch face.
   */
  cutProfile?: number[][];
  cutWidth?: number;
  /** A cut through only the wall it is on, not on through the part beyond: a snap catch's window. */
  cutWall?: boolean;
  /**
   * A cut that stands on an axis rather than on the face it was put on: a
   * groove round a bore or a boss. [x, y, z, dx, dy, dz] in the body's frame;
   * the cylinder is centred on this line at the height along it of `cutAt`.
   */
  cutAxis?: number[];
  /** How far a face feature is inset from the face's edges, in metres. */
  cutBorder?: number;
  /**
   * A thread on a cylinder. On one marked 'difference' the hole is tapped (an
   * internal thread); on any other the cylinder is a threaded rod (external).
   * `pitch` is the thread pitch in metres; the geom's own radius is the
   * thread's MAJOR radius (the size a bolt is named by — M6 is a 6 mm major
   * diameter), and the minor diameter follows from the pitch by the ISO 60°
   * form. `left` makes it left-handed. `fit` is a diametral clearance in
   * metres, taken off a rod and added to a hole, so that two parts drawn at
   * the same nominal size can be made to turn freely; absent, it is zero.
   * Only the OpenSCAD emitter reads it: the cylinder becomes a helical solid,
   * and everything downstream sees the boolean result as usual. A threaded
   * rod therefore makes its body a boolean one (see hasBooleanOps).
   *
   * One field rather than a `modifiers` list because every modifier a hole can
   * take — a thread, a countersink, a counterbore — is a different thing with
   * different numbers, and they are not stacked in an order that matters. Each
   * gets its own optional field beside this one.
   */
  thread?: { pitch: number; left?: boolean; fit?: number };
  /**
   * A cylinder drawn with this many flat sides instead of round: 6 is a hex
   * prism, which is what a nut pocket is. The radius is to the corners. On a
   * sphere, ellipsoid or capsule it is the facet count round it. Only the
   * OpenSCAD emitter reads it, so it means something on a boolean body.
   */
  facets?: number;
  /**
   * The inside radius of a cylinder that is a ring rather than a disk, metres:
   * the cutter of a round O-ring groove. Only the OpenSCAD emitter reads it.
   */
  ringInner?: number;
  /**
   * This cut is one piece of a hardware feature — a nut trap, a counterbore,
   * an insert hole or boss, a bearing pocket (utils/hardwareCuts.ts). Every
   * piece of one feature carries the same `group` and the feature's numbers,
   * so the panel shows them as one, and a new size rebuilds them all.
   */
  hardware?: {
    group: string;
    kind: HardwareCutKind;
    /** A bolt size ('M3') or a bearing number ('608'). */
    size: string;
    /** Which piece of the feature this is: 'pocket', 'shank', 'head', 'boss', 'bore', 'shaft'. */
    part: string;
    bore?: HardwareBore;
    /** An O-ring groove's: where it seals. */
    seal?: SealType;
    /** A rail seat's: how long the rail is, metres, and whether it runs across the face instead of along it. */
    length?: number;
    turned?: boolean;
    /** A side-entry nut slot's: which way it runs, in quarter turns about the face normal from the face's own X. */
    quarter?: number;
    /** Diametral clearance on the fitting diameter, metres. */
    fit?: number;
    /** Counterbore only: deepened and widened for an ISO 7089 washer under the cap screw head. */
    washer?: boolean;
  };
  /**
   * This is the geom the body's lattice cage owns — the one `applyLattice`
   * rewrites on every edit.
   *
   * It exists so a lattice body can carry OTHER geoms: the moment a cut is
   * added to one, "the body's mesh geom" stops naming one thing, because the
   * boolean evaluator's own output is a mesh too. Picking the first mesh in the
   * list would eventually pick the derived one and overwrite the boolean result
   * with the un-cut cage.
   */
  latticeGeom?: boolean;
  // Raw MuJoCo Z-up vertices [x, y, z] required for rendering any `dynamic: true` mesh
  // (no centroid subtraction; pair with Y-up `vertices` = [x, z, -y]).
  renderVertices?: number[];
  /**
   * The un-rotated mesh, kept so repeated absolute rotations compose from the
   * original rather than from the last result (see rotateMeshGeomsAbsolute in
   * src/store/useStore.ts). Working state: written the first time a mesh geom
   * is rotated, and carried through cloneGeom by reference like the other
   * vertex arrays.
   */
  baseVertices?: number[];
  /** The same, for the Z-up renderVertices of a dynamic mesh. */
  baseRenderVertices?: number[];
  /** The same, for colliderVertices, so the collider turns with the mesh it stands in for. */
  baseColliderVertices?: number[];
  /** The same, for a mesh geom's Z-up offset (e.g. a convex collider piece's centroid). */
  basePos?: number[];
  /**
   * A collider whose shape is known exactly, as opposed to one approximated
   * from a mesh. Split for Print puts these on the sections it makes, in two
   * kinds:
   *
   * - 'pin': what goes INTO a hole — a peg, a dowel.
   * - 'socket': what a pin meets — the lining of a hole, and the face round
   *   it, so a pin that misses its hole lands on the face instead of passing
   *   into the part.
   *
   * Only the 'print' simulation fidelity (SceneGraph.simFidelity) uses them.
   * There a pin meets sockets, other pins and the floor; a socket meets only
   * pins and the floor; and neither meets a body's ordinary hull or convex
   * pieces — so a pin can go into a bore that the body's hull would have
   * filled in. Sockets never meet sockets, because the face plates of two
   * parts that are glued together lie exactly on top of each other, and two
   * stacks of coincident boxes in contact rock and slide where the bodies'
   * own faces sit still.
   *
   * In 'standard' fidelity they are inert, and they never weigh anything, so a
   * scene that has them simulates exactly as one without. They carry role
   * 'collision' as well, which keeps them out of the viewport and out of
   * every export.
   */
  contactClass?: 'pin' | 'socket';
  /**
   * Which joint a pin or socket belongs to. A socket meets only the pins of its
   * own joint: near a corner, one joint's hole can run past another's, and a
   * lining that caught the other joint's dowel would stop it in mid-air where
   * the real hole lets it through. Pins meet every pin, whatever the joint, so
   * two dowels that really would cross still collide.
   */
  contactGroup?: number;
  /**
   * For type='mesh': what the body collides as, when that is not what it looks
   * like. Z-up, body frame, metres — the space of renderVertices.
   *
   * Split for Print stores each section here as it was before its holes and
   * pegs went on. A hull of the drilled section fills its holes back in, and a
   * hull of the pegged one wraps a cone round every peg that the next section's
   * face then collides with; the plain section has neither problem, and the
   * holes and pegs themselves collide as `contactClass` pin and socket geoms.
   * Also what a decomposition of the body works from (convexDecomposition.ts).
   */
  colliderVertices?: number[];
  colliderFaces?: number[];
  /**
   * Set when colliderVertices is the simplified copy a dense import collides
   * as (utils/denseMesh.ts), rather than a Split for Print section: the
   * meshFingerprint of the mesh it was made from. Only such a geom, when it
   * moves, is left out of the physics model as itself (mjcf.ts); a store
   * write that changes the mesh rebuilds the copy (store/denseColliders.ts).
   */
  denseColliderOf?: string;
  /**
   * For type='hfield': MuJoCo heightfield elevation grid, row-major
   * `[row * ncol + col]` with row 0 = -Y, col 0 = -X, normalized in [0, 1].
   * `size` carries `[radius_x, radius_y, elevation_z, base_z]`.
   */
  hfield?: {
    nrow: number;
    ncol: number;
    data: number[];
  };
}

export interface SceneJoint {
  name: string;
  type: JointType;
  axis?: number[];
  pos?: number[];
  damping?: number;
  stiffness?: number;
  springref?: number;
  /**
   * Dry friction: the torque (N*m, hinge) or force (N, slide) the joint holds
   * against before it moves, and resists with once it does. Damping fades as
   * the joint slows, so it can only delay a lid falling shut; this stops it.
   */
  frictionloss?: number;
  limited?: boolean;
  range?: number[];
  /**
   * The ends of the range are steel stops, not MuJoCo's soft default limit:
   * a rail carriage or a drawer runner stops at its end instead of sinking
   * a centimetre past it. Only emitted when set.
   */
  hardStop?: boolean;
  /**
   * Inertia added to the joint itself, kg·m² (or kg on a slide): a motor's
   * rotor as the joint feels it, without the mass. Only emitted when set.
   */
  armature?: number;
  actuator?: {
    type: 'velocity' | 'motor';
    kv?: number; // For velocity actuators
    gear?: number; // Optional gear ratio
    ctrlValue?: number; // Target speed or force from UI
    /** The most torque (N*m, hinge) or force (N, slide) it can put out: a stepper's holding torque. */
    forceLimit?: number;
  };
  initialVelocity?: number[]; // [lin_x, lin_y, lin_z, ang_x, ang_y, ang_z]
  /**
   * The torque, in N*m, past which this joint stops being rigid and folds.
   *
   * A crumple zone: the joint is held still by an equality constraint until
   * something overloads it, and then it gives and STAYS given. That is the
   * difference between a hinge and a dent — a spring comes back, a crumpled
   * wing does not.
   *
   * Cheap because it reuses the breakable weld: the lock is an ordinary weld
   * equality between this body and its parent, emitted by the MJCF builder, and
   * releasing it is the same one-byte write to `eq_active`. Undefined means the
   * joint behaves as it always has.
   */
  crumpleTorqueNm?: number;
  /** How far it may fold once it has given, in degrees. Emitted as the joint's range. */
  crumpleRangeDeg?: [number, number];
  /**
   * Damping written into the joint at the moment it gives, in N*m*s.
   *
   * High, normally. Without it the released joint swings freely and the part
   * flaps about, which reads as a hinge coming undone rather than as metal
   * taking a permanent set.
   */
  crumpleDampingAfter?: number;
}

/**
 * A gear's data, in mm and degrees, in the body's own frame: a gear or pulley
 * turns about the body's Z through its origin, a rack's pitch line runs along
 * its X at y = 0 over its length.
 */
export type ToothForm =
  | {
      kind: 'involute';
      teeth: number;
      moduleMm: number;
      pressureAngleDeg: number;
      /** x, in modules: the tooth moved out from the standard pitch line. */
      profileShift: number;
      pitchDiameterMm: number;
      tipDiameterMm: number;
      rootDiameterMm: number;
      /** Taken off each tooth's thickness at the pitch circle. */
      backlashMm: number;
    }
  | { kind: 'rack'; teeth: number; moduleMm: number; pressureAngleDeg: number; pitchMm: number; lengthMm: number; backlashMm: number }
  | { kind: 'gt2'; teeth: number; pitchMm: number; pitchDiameterMm: number; outsideDiameterMm: number };

/** A material's strength under steady load. See SceneNode.loadStrength. */
export interface LoadStrength {
  /** Bending stress at which it breaks (brittle) or yields (ductile), MPa. */
  flexuralMPa: number;
  /** Pulling stress it survives, MPa. */
  tensileMPa: number;
  /** Young's modulus, GPa: how stiff it is, and so how soon a long one buckles. */
  modulusGPa: number;
  /** True: bends and stays bent (metals, most plastics). False: snaps. */
  ductile?: boolean;
}

/**
 * How a flexure leaf deforms with its body's first hinge/slide joint. Points are
 * in the body frame at rest; a point's share of the joint's travel runs from
 * `w0` at `from` to `w1` at `to` (eased when `ease` is 'smooth', the S of a
 * guided beam). Share 0 stays with the parent, 1 moves with the body.
 */
export interface FlexureBend {
  from: number[];
  to: number[];
  w0: number;
  w1: number;
  ease?: 'smooth' | 'linear';
}

/** Monolithic compliant mechanism family replacing a rigid hinge or slide joint. */
export type FlexureKind = 'blade' | 'cross_pivot' | 'serpentine' | 'bistable';

export type StringMaterialId = 'steel' | 'bronze' | 'nylon' | 'gut';

export type WindExciterKind = 'reed' | 'brass_lip' | 'flute_jet' | 'flap_valve' | 'free_reed' | 'double_reed';

export type MembraneMaterialId = 'mylar' | 'coated_film' | 'calfskin' | 'kevlar';

export type MembraneShapeKind = 'circular' | 'rectangular';

export type ResonatorTubeEndCondition = 'open_closed' | 'open_open';

/** Continuous MuJoCo slide joint modulating a wind bore's acoustic length (e.g. trombone slide, slide whistle). */
export interface WindSlideJointSpec {
  /** MuJoCo slide joint name. */
  jointName: string;
  /** Optional maximum acoustic bore extension in metres (clamps travel * lengthMultiplier). */
  maxExtensionM?: number;
  /** Sign convention: +1 = positive qpos extends bore, -1 = negative qpos extends bore (auto-inferred from joint range when omitted). */
  direction?: 1 | -1;
  /** Acoustic length multiplier per metre of joint travel (default 1.0; use 2.0 for folded U-slides such as trombones). */
  lengthMultiplier?: number;
}

/** 1D Kelly–Lochbaum bore waveguide + reed / double-reed / free-reed / lip-reed / jet / flap-valve wind instrument spec; see utils/windAcoustics.ts. */
export interface WindInstrumentSpec {
  exciter: WindExciterKind;
  /** Mouth / bellows blowing pressure in kPa (typical playing range 1.5–7.0 kPa; 0 = silent). */
  breathKPa: number;
  /** Reed natural frequency, brass player lip tension frequency, free-reed tongue pitch, or compliant flap-valve frequency (Hz, e.g. 24–1100 Hz). */
  embouchureHz: number;
  /** Optional unwrapped acoustic bore length (m) for coiled/folded brass horns (inferred from 3D span when omitted). */
  boreLengthM?: number;
  /** Optional mouthpiece inner radius (m) for coiled/folded horns. */
  mouthRadiusM?: number;
  /** Optional bell inner radius (m) for coiled/folded horns. */
  bellRadiusM?: number;
  /** Optional radial flare exponent p in r(u) = r0 + (r1 - r0) * u^p (1 = linear cone, ~2.7 = Bessel horn flare). */
  flareExponent?: number;
  /** Optional MuJoCo joint names of hinged/sliding key pads covering toneholes along the bore. */
  toneholeJoints?: { jointName: string; axialFraction: number; diameterMm: number }[];
  /** Optional MuJoCo piston/rotary brass valve joints that switch in extra semitone tubing loops when depressed. */
  valveJoints?: { jointName: string; semitones: number; strokeM?: number }[];
  /** Optional MuJoCo slide joint continuously varying the bore's acoustic length (e.g. slide trombone, slide whistle). */
  slideJoint?: WindSlideJointSpec;
  /** Optional VST voicing: performer vibrato rate in Hz [0.5, 10] (default 5.05 Hz). */
  vibratoRateHz?: number;
  /** Optional VST voicing: performer vibrato depth fraction [0, 0.06] (default 0.014; 0 = straight tone). */
  vibratoDepth?: number;
  /** Optional VST voicing: single/double-reed stiffness/strength multiplier [0.5, 2.0] (default 1.0; <1 soft cane, >1 hard cane). */
  reedStiffness?: number;
  /** Optional VST voicing: breath attack/release smoothing time in ms [3, 60] (default 14 ms). */
  breathSmoothingMs?: number;
  /** Optional VST voicing: maximum breath-pressure pitch bend in cents for free-reed winds [0, 300] (default 120 ¢). */
  freeReedBendCents?: number;
  /** Optional VST voicing: nasal formant prominence multiplier for double-reed winds [0.3, 2.0] (default 1.0; <1 darker bassoon, >1 brighter oboe). */
  doubleReedNasality?: number;
}

/** Taut musical string mounted across a body or frame; see utils/stringAcoustics.ts. */
export interface AcousticStringSpec {
  material: StringMaterialId;
  /** Wire / monofilament diameter in mm (e.g. 0.28–1.30 mm). */
  diameterMm: number;
  /** Axial tension T in Newtons (Mersenne's law: f0 = sqrt(T / mu) / (2 * L)). */
  tensionN: number;
  /** Normalised pluck point x/L in [0.05, 0.5] (0.12 = bright ponticello, 0.45 = warm sul tasto). */
  pluckPos?: number;
  /** Optional explicit soundbox body id for bridge -> Helmholtz/plate resonance coupling. */
  resonatorNodeId?: string;
  /** Optional Kirchhoff–Carrier nonlinear high-amplitude pluck pitch droop (false/0 = linear; true/1 = physical (A/L)^2 default; >1 = exaggerated). */
  nonlinearPitchDroop?: boolean | number;
  /** Optional fretboard / fingerboard string action clearance in mm (low action e.g. 0.4–1.5 mm produces physical fret buzz on hard plucks; default 3.5 mm). */
  actionHeightMm?: number;
  /** Optional pluck polarization angle from soundboard normal in degrees (0° = pure vertical fast decay, 90° = pure horizontal slow decay; default ~35.5°). */
  polarizationAngleDeg?: number;
  /** Optional VST voicing: felt hammer hardness multiplier in [0.3, 2.2] (1.0 = concert grand wool felt; <1 warmer, >1 brighter). */
  feltHardness?: number;
  /** Optional VST voicing: Hunt–Crossley wool-felt hysteresis loss in [0, 0.003] (default 0.00050). */
  feltHysteresis?: number;
  /** Optional VST voicing: soundboard modal attack bloom time in ms [2, 45] (default 20 ms for hammered strings). */
  soundboardBloomMs?: number;
  /** Optional VST voicing: subtle wooden soundboard hammer-thump level in [0, 0.05] (default 0.007). */
  hammerKnockGain?: number;
  /** Optional VST voicing: unison / companion-polarization detune in cents [0, 15] (default ~1.6¢ piano, ~2.4¢ plucked). */
  unisonDetuneCents?: number;
  /** Optional VST voicing: sympathetic bridge resonance coupling depth in [0, 1] (default 0.16). */
  sympatheticResonance?: number;
  /** Optional VST voicing: bowed string vibrato rate in Hz [0.5, 10] (default 5.22 Hz). */
  vibratoRateHz?: number;
  /** Optional VST voicing: bowed string vibrato depth in cents [0, 40] (default ~12¢). */
  vibratoDepthCents?: number;
}

/** Tensioned 2D drumhead / membrane specification (Bessel circular or rectangular head + kettle/snare coupling); see utils/membraneAcoustics.ts. */
export interface AcousticMembraneSpec {
  material: MembraneMaterialId;
  /** Isotropic membrane line tension T_s in N/m (e.g. 400–6500 N/m). */
  tensionNPerM: number;
  /** Film / hide thickness in mm (e.g. 0.12–0.50 mm -> areal density sigma = rho * h). */
  thicknessMm: number;
  /** Explicit head planform ('circular' | 'rectangular'); inferred from 3D geometry when omitted. */
  shape?: MembraneShapeKind;
  /** Optional kettle / drum shell body id for enclosed air-cavity or Helmholtz coupling (auto-detected when omitted). */
  shellNodeId?: string;
  /** Enclosed kettle / shell air-cavity coupling strength in [0, 1] (shifts circular modes toward 1 : 1.50 : 2.00 timpani harmonicity). */
  kettleCoupling?: number;
  /** Sympathetic bottom-head snare-wire rattle intensity in [0, 1] (0 = off). */
  snareBuzz?: number;
  /** Maximum hard-strike nonlinear tension-modulation upward pitch drop in semitones (derived from T(t) = T_0 + dT * A(t)^2 when omitted). */
  pitchGlideSemitones?: number;
  /** Decay time constant (ms) of the hard-strike nonlinear pitch drop (e.g. 35–160 ms). */
  pitchGlideDecayMs?: number;
  /** Optional dimensionless multiplier (0..2, default 1.0) scaling physical hard-strike tension modulation. */
  nonlinearGlide?: number;
  /** Optional VST voicing: snare strainer throw-off tension in [0, 1] (0 = loose ghost-note buzz, 1 = tight backbeat-only; default 0.5). */
  snareStrainerTension?: number;
  /** Optional VST voicing: rimshot transient sensitivity multiplier in [0, 2] (default 1.0). */
  rimshotSensitivity?: number;
  /** Optional IDs of companion drumheads structurally joined via a shared wooden bridge (e.g. twin Macho/Hembra bongos) for sympathetic excitation. */
  coupledMembraneIds?: string[];
  /** Optional VST voicing: wooden-bridge sympathetic coupling depth in [0, 1] between bridged drums (default 0.14 when bridged, 0 otherwise). */
  bridgeCoupling?: number;
}

/** von Kármán geometric nonlinearity specification for thin metal plates, cymbals, and gongs; see utils/nonlinearPlateAcoustics.ts. */
export interface NonlinearPlateSpec {
  /** Explicitly enable or disable nonlinear plate energy cascade (default true when present, or auto-inferred on thin high-Q plates). */
  enabled?: boolean;
  /** Dimensionless von Kármán coupling sensitivity multiplier (0 = linear, 1.0 = physical default, >1 = dramatic tam-tam crash). */
  crashSensitivity?: number;
  /** Upward modal energy cascade bloom time in ms (typical 50–250 ms). */
  bloomDelayMs?: number;
  /** Peak high-energy strike pitch glide in cents (positive for flat-plate tension stiffening, negative-to-positive for arched gongs). */
  pitchGlideCents?: number;
  /** High-frequency wave-turbulence shimmer wash mix in [0, 1]. */
  shimmerMix?: number;
  /** Shallow dome / arch rise ratio h_dome / h_plate (models downward-then-upward opera-gong pitch glide when > 0.3). */
  archRatio?: number;
  /** Optional VST voicing: lower bronze shimmer wash decay time constant in seconds [0.015, 1.5] (default ~0.42 s; ~0.035 s for closed hi-hat). */
  washDecaySec?: number;
  /** Optional VST voicing: upper bronze sizzle decay time constant in seconds [0.010, 0.8] (default ~0.22 s; ~0.024 s for closed hi-hat). */
  sizzleDecaySec?: number;
  /** Optional VST voicing: high-frequency bronze air/sheen lowpass cutoff in Hz [5000, 18000] (default 11600 Hz). */
  airRolloffHz?: number;
  /** Optional VST voicing: stick-tip metallic impact transient gain multiplier [0, 2] (default 1.0). */
  stickAttackGain?: number;
  /** Optional VST voicing: alloy/rim-contact modal damping scale [0.4, 25] (default 1.0; ~12–18 for clamped closed hi-hat). */
  bronzeDamping?: number;
}

/** External acoustic tube resonator + optional rotating vibraphone tremolo fan; see utils/resonatorAcoustics.ts. */
export interface ResonatorTubeSpec {
  /** Acoustic boundary condition: 'open_closed' (quarter-wave closed-bottom tube) or 'open_open' (half-wave open pipe); auto-detected when omitted. */
  endCondition?: ResonatorTubeEndCondition;
  /** Optional explicit suspended bar/plate SceneNode id coupled above this resonator's mouth (auto-discovered spatially when omitted). */
  coupledBarNodeId?: string;
  /** Optional MuJoCo hinge joint name of a motor-driven rotating vibraphone fan/vane disk inside the tube mouth. */
  vaneJointName?: string;
  /** Maximum mouth occlusion fraction in [0, 1] when the tremolo vane lies flat across the bore (default 0.88). */
  vaneMaxOcclusion?: number;
  /** Optional target fundamental air-column resonance frequency in Hz. */
  tuningHz?: number;
}

/** Rosined horsehair bow / friction exciter specification; see utils/stringAcoustics.ts. */
export interface AcousticBowSpec {
  /** Rosin stick-slip grip multiplier (0.2–2.0, default 1.0). */
  rosinGrip?: number;
  /** Rosined horsehair sliding friction coefficient mu_s (0.20–0.65, default 0.38). */
  rosinFriction?: number;
  /** Effective horsehair ribbon contact width in mm (3–18 mm, default 9 mm). */
  hairWidthMm?: number;
  /** Optional normal-force scaling multiplier into the Schelleng bow-force wedge (default 1.0). */
  forceScale?: number;
}

/** Supported granular percussion / shaker idiophone kinds; see utils/shakerAcoustics.ts. */
export type AcousticShakerKind = 'maraca' | 'rainstick' | 'tambourine' | 'cabasa' | 'guiro' | 'sleigh_bells';

/** Internal bead, pellet, jingle, or ridge material for shaker idiophones. */
export type ShakerGrainMaterial = 'seed' | 'shot' | 'sand' | 'wood' | 'brass' | 'steel';

/** Resonating shell / cavity wall material for shaker idiophones. */
export type ShakerShellMaterial = 'gourd' | 'wood' | 'plastic' | 'bamboo' | 'metal';

/** Shaker & granular idiophone specification (PhISEM micro-impact synthesis); see utils/shakerAcoustics.ts. */
export interface AcousticShakerSpec {
  /** Granular instrument physics archetype. */
  kind: AcousticShakerKind;
  /** Number of internal beads, pellets, jingles, or ratchet teeth (12–400). */
  grainCount?: number;
  /** Grain / jingle impact material ('seed' | 'shot' | 'sand' | 'wood' | 'brass' | 'steel'). */
  grainMaterial?: ShakerGrainMaterial;
  /** Resonating shell / cavity wall material ('gourd' | 'wood' | 'plastic' | 'bamboo' | 'metal'). */
  shellMaterial?: ShakerShellMaterial;
  /** Fraction of internal cavity filled by grains [0.05..0.85] (affects collision density & travel). */
  fillFraction?: number;
  /** Optional shell Helmholtz/cavity resonance frequency override in Hz (derived from 3D geometry when omitted). */
  shellResonanceHz?: number;
  /** Lumped VST voicing: kinematic excitation sensitivity multiplier [0.2..3.0] (default 1.0). */
  shakerSensitivity?: number;
  /** Lumped VST voicing: high-frequency grain/jingle spectral brightness [0..1] (default 0.5). */
  shakerBrightness?: number;
  /** Lumped VST voicing: cavity & grain energy decay damping scale [0.2..3.0] (default 1.0). */
  shakerDamping?: number;
}

/**
 * Authoring parameters & derived pseudo-rigid-body mechanics for a monolithic
 * compliant flexure joint (see utils/flexure.ts).
 */
export interface FlexureSpec {
  kind: FlexureKind;
  /** Filament id ('pla' | 'petg' | 'abs' | 'asa' | 'tpu'). */
  filament: string;
  /** Compliant leaf thickness, mm. */
  thicknessMm: number;
  /** Active leaf span, mm. */
  lengthMm: number;
  /** Out-of-plane leaf width, mm. */
  widthMm: number;
  /** Meander count for serpentine slide springs (2..8). */
  folds?: number;
  /** Initial arch apex rise (mm) for a Von Mises bistable snap toggle; full stroke is ~2 * archRiseMm. */
  archRiseMm?: number;
  /** Calibrated pseudo-rigid-body stiffness (N·m/rad on hinge, N/m initial slope on slide). */
  stiffness: number;
  /** Maximum safe deflection before material yield (deg on hinge, mm on slide). */
  maxTravel: number;
  /** Generated visual/printable bridge node id connecting parent/anchor to the moving body. */
  bridgeNodeId?: string;
}

export interface SceneNode {
  id: string;
  name: string;
  /**
   * The body's total mass in kg, shared over its solid geoms in proportion to
   * what each would weigh on its own (utils/bodyMass). A boolean body's is
   * csgMass instead.
   */
  mass?: number;
  /** Density in kg/m³ for every solid geom that states neither mass nor density. */
  density?: number;
  /**
   * Optional because the scene has always contained bodies without it: the STL
   * import and the MCP bridge build nodes straight, and nothing downstream —
   * the MJCF emitter included — reads it. It marks a body where something hands
   * back a mixed bag of objects (see AICopilotPanel).
   */
  type?: 'body';
  pos: number[];
  quat?: number[];
  euler?: number[];
  geoms: SceneGeom[];
  joints: SceneJoint[];
  children: SceneNode[];
  allowCoupling?: boolean;
  /**
   * A slide body with teeth: coupled to a hinged wheel that meshes with it
   * (utils/rackMeshing.ts). A cut rack (toothForm kind 'rack') is one already.
   */
  isRack?: boolean;
  coupleTargetId?: string;
  coupleRatio?: number;
  weldTargetId?: string;
  /**
   * The weld is a bolted or screwed joint — hardware holding two parts — and
   * is emitted stiff rather than at MuJoCo's soft default. Only when set.
   */
  weldRigid?: boolean;
  connectTargetId?: string;
  /** Where the connect pins this body, in world space as the scene stands. */
  connectAnchor?: number[];
  /**
   * The same point in this body's own frame, kept by the store so the pin
   * moves with the body (utils/connectAnchors). Derived; write connectAnchor.
   */
  connectAnchorLocal?: number[];
  /**
   * What it takes to shear this body's weld off, in newtons.
   *
   * MuJoCo holds a weld with an equality constraint and reports the force it is
   * spending to do so, so "the handle snaps off when you load it hard enough"
   * is a threshold on a number the solver already computes. Six constraint rows
   * per weld: the first three are force in N, the last three torque in N*m.
   *
   * Undefined means the weld never lets go, which is what every weld did before
   * this existed. Breaking is a SIMULATION event and never touches the saved
   * scene: the document still says the handle is welded on, and Reset puts it
   * back. See utils/breakThresholds.ts for the decision itself.
   */
  weldBreakForceN?: number;
  /** The same, for the torque trying to twist the weld apart, in N*m. */
  weldBreakTorqueNm?: number;
  /**
   * How many consecutive steps the overload has to last before it counts.
   *
   * Not polish. A hard contact makes the solver spike for a single step as it
   * resolves the penetration, and a threshold read one step at a time snaps
   * welds that were never really loaded. Three steps is 3 ms and is enough to
   * tell a real load from a solver transient.
   */
  weldBreakHoldSteps?: number;
  /**
   * How hard this body has to be hit before it comes apart, in newton-seconds.
   *
   * IMPULSE rather than force, because contact force in a hard solver is a
   * spike whose height depends on the timestep as much as on the collision.
   * Momentum does not care: 0.2 kg arriving at 5 m/s and stopping dead is
   * 1 N*s, and that is a figure somebody can reason about.
   *
   * Undefined means it never shatters. Like a broken weld, shattering is a
   * SIMULATION event: the shards live in the store's runtime overlay and the
   * saved scene still holds the whole body, so Reset makes it whole again.
   */
  shatterImpulseNs?: number;
  /**
   * The material preset chosen in the Physical Material card (e.g. 'steel',
   * 'softMetal', 'hardwood', 'plastic', 'ceramic', 'glass'), or 'custom'.
   * Drives modal sound synthesis (Young's modulus E, Q, brightness) and
   * fills in default density, contact, and deformation numbers. See utils/deformMaterials.ts.
   */
  deformMaterial?: string;
  /**
   * The wall thickness `shatterImpulseNs` is rated for, in metres.
   *
   * Set, and the threshold follows how thick the body is WHERE IT WAS HIT: a
   * wall half this thick breaks at half the blow, one twice as thick needs
   * twice it, within limits (see shatterLimit in utils/breakThresholds.ts). So
   * a wine glass struck on the bowl breaks where the same blow on its foot
   * would not. Unset, the threshold is the same everywhere. Brittle materials
   * set it; wood and plastic, which fail by splitting rather than by a flaw
   * opening, do not.
   */
  shatterThicknessRef?: number;
  /** How many pieces to break into. 2..24, default 8. See utils/fracture.ts. */
  shatterPieces?: number;
  /** Fixes which pieces, so a scene breaks the same way twice. */
  shatterSeed?: number;
  /**
   * 'radial' crowds the pieces toward the point of impact, which is both what
   * really happens and what reads as a blow rather than as a dissolve.
   */
  shatterPattern?: 'uniform' | 'radial';
  /** Extra outward speed given to each shard, m/s. Sells the burst. */
  shatterSpread?: number;
  /**
   * How many times over the pieces may break again.
   *
   * 0, the default, means a body shatters once and its shards are final. 1 lets
   * the shards break when they land, which is what really happens to porcelain
   * and looks it.
   *
   * Kept small deliberately. Every generation multiplies the body count —
   * fourteen pieces breaking into four each is fifty-six free bodies and their
   * contact pairs — and each break is a rebuild of the MuJoCo model, so a scene
   * set to cascade will hitch its way down. Two is the ceiling.
   */
  shatterDepth?: number;
  /**
   * Which generation this body is: absent or 0 for something authored, 1 for a
   * shard of it, and so on. Written by the shatter, never by hand.
   */
  shatterGeneration?: number;
  /**
   * For a shard: the body it came from, and that body's pose and velocity at
   * the instant it broke (MuJoCo Z-up, world frame). `pos`/`quat` and the free
   * joint's initialVelocity are only right for that instant. The model the
   * shard lives in is built some while later, and by then the broken body has
   * gone on moving in the old model, so the worker re-bases the shard onto
   * where `joint`'s body actually is when the build lands. Written by the
   * shatter, never by hand.
   */
  shatterFrom?: {
    joint: string;
    pos: [number, number, number];
    quat: [number, number, number, number];
    vel: [number, number, number];
    angvel: [number, number, number];
  };
  /**
   * What it takes to break this body by LOADING it rather than by hitting it:
   * the material's strength, which the body's own cross-section turns into a
   * bending moment, a pull and a buckling load. Undefined means it never
   * breaks under load.
   *
   * Only a long, thin part — a rod, a strut, a plank — can use it (see
   * utils/memberStrength.ts). The compiler builds such a part as two halves
   * welded at the middle, and the weld gives way at the limits the section
   * can carry. A brittle material snaps there; a ductile one bends and stays
   * bent. Like shattering, breaking is a SIMULATION event: the saved scene
   * keeps the whole part and Reset puts it back.
   */
  loadStrength?: LoadStrength;
  /**
   * This body is a joint: a blob of putty, glue or the like. At compile time
   * every other part that reaches into it is welded to it, as strongly as this
   * material and the blob's size allow. See utils/joinMaterials.ts.
   */
  joinMaterial?: string;
  isWedge?: boolean;
  width?: number;
  depth?: number;
  height?: number;
  wedgeAngle?: number;
  isPyramid?: boolean;
  isCone?: boolean;
  isTorus?: boolean;
  isTube?: boolean;
  radius?: number;
  majorRadius?: number;
  tubeRadius?: number;
  innerRadius?: number;
  outerRadius?: number;
  isCurve?: boolean;
  curvePoints?: number[][]; // body-local Z-up control points; spline = rolling surface
  curveWidth?: number;
  curveThickness?: number;
  curveSegments?: number;
  curveClosed?: boolean; // wrap the spline into a seamless loop
  curveBank?: number; // bank (roll) angle in degrees; positive raises the left-of-travel edge
  isPulleyWheel?: boolean;
  leftTargetId?: string;
  rightTargetId?: string;
  pulleyRadius?: number;
  isPulleyRope?: boolean;
  /**
   * Fabric: this body is cloth cut from these pieces (see types/cloth.ts),
   * not its geoms. It has no joints of its own and does not move; its
   * vertices do. utils/cloth/.
   */
  cloth?: ClothSpec;
  /**
   * A dress form: this body's geoms are generated from these measurements
   * (utils/cloth/bodyForm.ts) and regenerated when they change, along with
   * any garment drafted for it.
   */
  bodyForm?: BodyFormMeasurements;
  /**
   * The measurements (and name) the geoms were last built from
   * (utils/cloth/bodyFormEdit.ts, bodyFormKey). When bodyForm no longer
   * matches, the background compiler rebuilds the geoms in a worker.
   */
  bodyFormBuilt?: string;
  pulleyWheelId?: string;
  /**
   * A rope's strands holding each end (default 1): 2 for a load hung in a
   * movable pulley, 4 for a four-fall block and tackle. utils/pulleyRope.ts.
   */
  leftStrands?: number;
  rightStrands?: number;
  isAerodynamic?: boolean;
  rot?: number[];
  /**
   * Tooth count of a generated gear. A gear is defined by this rather than by
   * its size, so the scale controls hide themselves when it is set: scaling one
   * gear would put it out of step with whatever it runs against.
   */
  teeth?: number;
  /**
   * The tooth form a generated gear, rack or pulley was cut to, which its
   * drawing has to state for it to be made again: a flank is not a size that
   * can be read off the outline. Written by the builder that cut the teeth;
   * the Dims overlay prints it as the gear data.
   */
  toothForm?: ToothForm;
  /**
   * The body's position before the current absolute-rotation gesture, so the
   * gesture composes from where it started instead of from its own last result.
   * Working state, like SceneGeom.baseVertices.
   */
  basePos?: number[];
  isHardwareComponent?: boolean;
  hardwareType?: string;
  hardwareSpec?: Record<string, number | string>;
  hardwarePart?: HardwarePart;
  /** Monolithic compliant flexure replacing a rigid pin or slider; see utils/flexure.ts. */
  flexure?: FlexureSpec;
  /** Concert fundamental frequency (Hz) when tuned by utils/acousticTuning.ts. */
  tunedPitchHz?: number;
  /** Taut musical string specification (Mersenne tension + soundbox coupling); see utils/stringAcoustics.ts. */
  acousticString?: AcousticStringSpec;
  /** Continuous bore waveguide wind/brass/reed/flap-valve instrument specification; see utils/windAcoustics.ts. */
  windInstrument?: WindInstrumentSpec;
  /** Tensioned 2D drumhead / membrane specification (Bessel / rectangular + kettle/snare); see utils/membraneAcoustics.ts. */
  acousticMembrane?: AcousticMembraneSpec;
  /** von Kármán geometric nonlinearity specification for thin metal plates, cymbals, and gongs; see utils/nonlinearPlateAcoustics.ts. */
  nonlinearPlate?: NonlinearPlateSpec;
  /** External acoustic tube resonator + optional rotating vibraphone tremolo fan; see utils/resonatorAcoustics.ts. */
  resonatorTube?: ResonatorTubeSpec;
  /** Rosined horsehair bow / friction exciter specification; see utils/stringAcoustics.ts. */
  acousticBow?: AcousticBowSpec;
  /** Shaker & granular idiophone specification (maraca, rainstick, tambourine, cabasa, guiro, sleigh bells); see utils/shakerAcoustics.ts. */
  acousticShaker?: AcousticShakerSpec;
  /** Optional explicit coupled resonator / tube / soundbox SceneNode id for suspended bars, plates, or membranes. */
  resonatorNodeId?: string;
  /** Fraction (0..1) of an open-top container's interior basin filled with freshwater; see utils/hydrostatics.ts. */
  waterFill?: number;
  script?: string;
  /** Sandboxed JS procedural mesh script (mm Z-up) evaluated in proceduralMeshWorker. */
  meshScript?: string;
  scad?: string;
  /**
   * What `scad` is written in. 'mm' (OpenSCAD's own convention, and what MCP,
   * the copilot, the editor and every importer write): the compiled mesh is
   * scaled to metres. Absent or 'm': metres, as scenes saved before were.
   */
  scadUnits?: 'mm' | 'm';
  /**
   * A body laid in brick from a shape: the shape and how to lay it. Like
   * `scad`, the source; the bricks are its geoms, laid off the main thread by
   * the compile pass (hooks/useCsgCompile.ts) when the body has none, so a
   * preset or an MCP-built body arrives as source and is built on load.
   * Box geoms in the body's frame; see utils/brickwork.ts.
   */
  brickwork?: BrickworkSource;
  /**
   * On a course Make > Brick laid beside its model: the body it was laid from
   * ('*' for the whole scene). Laying the same again replaces these courses.
   */
  laidFrom?: string;
  // --- CSG (boolean modifiers) ---------------------------------------------
  // When true, the body's geoms are treated as a CSG program rather than as a
  // set of independent solids: positives are unioned, geoms marked
  // csg:'difference' are subtracted, csg:'intersection' geoms intersect. The
  // result is compiled to a mesh via OpenSCAD; see src/utils/csg.ts.
  csgEnabled?: boolean;
  // How the boolean result collides:
  //   'auto'       — decompose into convex angular sectors around the hole axis
  //                  when one can be found, else fall back to 'primitives'
  //   'decompose'  — force sector decomposition
  //   'primitives' — the positive source primitives are the colliders; the
  //                  boolean mesh is visual only (holes don't collide)
  //   'hull'       — the boolean mesh itself collides, i.e. as its convex hull
  //
  // @deprecated Superseded by `collision`, which says the same things for ANY
  // body with a mesh geom rather than only for a boolean one. Never written by
  // new code; read it through collisionModeOf() so old saves keep their
  // behaviour.
  csgCollision?: 'auto' | 'decompose' | 'primitives' | 'hull';
  csgSectors?: number;      // sector count for decomposition (default 16)
  csgFn?: number;           // OpenSCAD $fn for generated primitives (default: from each one's radius, 32-96)
  csgHoleAxis?: 'x' | 'y' | 'z' | 'auto'; // hole axis for decomposition
  csgMass?: number;         // total mass of the boolean solid, split across colliders
  // Set by the evaluator, read by the UI. csgHash fingerprints the inputs the
  // derived geoms were built from, so the auto-compiler knows when they're stale.
  csgHash?: string;
  csgScad?: string;         // the generated OpenSCAD source (read-only, for inspection)
  csgVolume?: number;       // true volume of the boolean solid (m³)
  csgHullVolume?: number;   // volume of its convex hull (m³) — the 'hull' mode figure
  csgCentroid?: number[];   // centroid offset applied to the compiled body frame
  csgWarning?: string;      // e.g. "no hole axis found, colliding as primitives"
  csgError?: string;
  /**
   * Rounded (fillet) and bevelled (chamfer) edges, each a feature: one size,
   * one kind, the edges it was applied to. Realised in the boolean program —
   * convex edges become cutters, concave ones fillers — so the drawn mesh, the
   * colliders, the mass and every exporter get the rounded shape for free.
   * Any body with rounds is a boolean body. See utils/edgeRound.ts.
   */
  edgeRounds?: EdgeRoundFeature[];
  /**
   * How many rounded edges were dropped the last time the part changed shape
   * under them (see keepFoundEdges). Shown on the Edges card; cleared by the
   * next change to the roundings.
   */
  edgeRoundsLost?: number;
  /**
   * How this body's geometry is presented to MuJoCo for contact. Applies to any
   * body with a mesh geom, boolean or not — an imported STL, a sculpt, a lattice
   * part and a relief all reach MuJoCo as one mesh, and MuJoCo takes the convex
   * hull of every one of them. That is why a cup is solid to a ball.
   *
   *   'auto'       — decide from the mesh: convex enough, or too coarse or too
   *                  dense to be worth it, and it collides as its hull; static
   *                  2.5D reliefs/terrains collide as a native MuJoCo <hfield>;
   *                  other concave shapes are decomposed into convex pieces.
   *   'hull'       — one convex hull. MuJoCo's own behaviour; cavities fill in.
   *   'decompose'  — force decomposition even when 'auto' would decline.
   *   'hfield'     — force native MuJoCo <hfield> collision on a static mesh.
   *   'primitives' — CSG only: the authored positives collide, mesh is visual.
   *
   * Absent means 'auto'. See utils/convexDecomposition.ts.
   */
  collision?: CollisionMode;
  /** The most convex pieces a decomposition may come out as. Absent = up to 512, as the shape needs. */
  collisionHulls?: number;
  /**
   * V-HACD voxel count per chunk of a decomposition: higher sees narrower
   * slots. Absent = enough for a wall two voxels thick, up to 25,000. The
   * mesh is cut into chunks first, until none is long and thin or fills a
   * cavity (utils/chunkedDecomposition.ts).
   */
  collisionResolution?: number;
  /** Total mass split across the derived colliders, as csgMass is for a boolean. */
  collisionMass?: number;
  /**
   * Fingerprints the inputs the colliders on this node were built from, so the
   * auto-compiler knows when they are stale. The non-boolean counterpart of
   * csgHash; a boolean body uses csgHash and leaves this unset.
   */
  collisionHash?: string;
  /**
   * Whether the last decomposition actually produced colliders. Read by the
   * staleness check so it can tell "this body collides as a hull, correctly"
   * from "this body's colliders went missing" — which is what a share link does
   * on purpose, since the pieces are regenerable and the budget is 64 kB.
   */
  collisionDecomposed?: boolean;
  /**
   * True volume over convex-hull volume, as the last decomposition measured it.
   * 1 is convex; a cup is nearer 0.3. Shown in the panel because it is the whole
   * basis of the 'auto' decision, and a number a user can act on.
   */
  collisionSolidity?: number;
  /** Cavities the last decomposition still fills in, and the collider covering each. */
  collisionCavities?: Array<{ centerMm: number[]; extentMm: number[]; volumeMm3: number; coveredBy: string }>;
  /**
   * How far the last decomposition's pieces stand proud of the surface into
   * the air, at most, and near where: how much an opening is narrowed, which
   * is what jams a close fit.
   */
  collisionIntrusion?: { mm: number; atMm?: [number, number, number] };
  /**
   * How far the surface lies outside every piece of the last decomposition,
   * at most, and near where: material no piece covers, which contact sinks
   * into (utils/pieceCoverage.ts).
   */
  collisionUncovered?: { mm: number; atMm?: [number, number, number] };
  collisionWarning?: string;
  collisionError?: string;
  /**
   * A free-form sculpted body: its mesh geom is not derived from parameters, so
   * nothing may regenerate it. The sculpt tools own it, and the primitive
   * sliders in the inspector have nothing to act on.
   */
  isSculpt?: boolean;
  /** Which base shape it was started from. See utils/sculptBases.ts. */
  sculptBase?: string;
  /**
   * Bumped whenever the mesh is replaced wholesale rather than edited — picking
   * a different base. The viewport keys its sculpting surface on this, so the
   * new mesh is loaded instead of the old one being carried on with.
   */
  sculptVersion?: number;
  /** Set once a stroke has landed, so switching base can warn before discarding it. */
  sculptEdited?: boolean;

  /**
   * A lattice body: built by connecting points on a grid rather than by
   * describing it or by brushing it. See utils/latticeMesh.ts.
   *
   * Its mesh geom holds the SUBDIVIDED result, which cannot be turned back into
   * the cage that produced it — so `latticeCage` is the real document and the
   * geom is output. Without the cage stored, a saved lattice would reopen as
   * something that can be looked at and never edited again.
   */
  isLattice?: boolean;
  latticeCage?: {
    unit: number; coords: number[]; faces: number[]; faceSizes: number[];
    /** Open strokes (wires), back to back like `faces`; `wireSizes` says where each ends. Absent on cages saved before wires. */
    wires?: number[]; wireSizes?: number[];
    /** Sharp edges, as pairs of vertex indices back to back. */
    creases?: number[];
  };
  /** How many Catmull-Clark passes the mesh geom was built with (0, 1 or 2). */
  latticeSubdiv?: number;
  /**
   * Wall thickness in metres, or 0 for none. A lattice is drawn as a surface,
   * and a surface has no inside for a slicer or a CAM job to fill; this is what
   * turns one into a shell. Applied when the mesh is built, never to the cage,
   * so it can be changed or taken off without the shape remembering it.
   */
  latticeThickness?: number;
  /**
   * How far the mesh geom was shifted to put its centre of mass on the body
   * origin, in the body's own axes. Bodies rotate about their origin and MuJoCo
   * moves a mesh asset onto its own centre of mass, so a shape built off to one
   * side has to be recentred and the body moved to compensate; this is what was
   * compensated for last time, so the next commit can apply the difference.
   */
  latticeOrigin?: number[];
  /** Bumped when the cage is replaced wholesale, to remount the editor on it. */
  latticeVersion?: number;
  /**
   * The cage has been APPLIED: this body's mesh is now its own document, and
   * the lattice tools are closed on it for good.
   *
   * Sculpting is what asks for this. The two cannot both own the same mesh —
   * the cage regenerates it from scratch on every edit, so a sculpted lattice
   * body loses its sculpting the moment a face is moved, silently and much
   * later. So sculpting a lattice body bakes it: `isLattice` goes off, this
   * goes on, and the cage stays in the file. Undo puts all three back.
   */
  latticeBaked?: boolean;
  /** Set once a face has been drawn, so a reset can warn before discarding it. */
  latticeEdited?: boolean;
  isComposite?: boolean;
  /**
   * 'cable' and 'rope' (the same thing) are all MuJoCo 3.17 still accepts:
   * its 'cloth' and 'grid' composites are gone, replaced by flex. Old scenes
   * may still carry those two values; the compiler emits them as a cable so
   * they load. Cloth is the `cloth` field on a body now.
   */
  compositeType?: 'cable' | 'rope';
  compositeCount?: string;
  compositeSize?: string;
  compositePrefix?: string;
  compositeCurve?: string;
  weldLastToId?: string;
  /**
   * How this body is printed, when Split for Print made it: `up` is the
   * body-local direction that points up off the bed, and `spin` the turn about
   * the vertical after that, in radians. The 3MF export stands the body that
   * way and lays it on the plate. The physics and the viewport ignore it.
   * `cutFor` is the bed and margin the split was made for, which the plate
   * keeps to.
   */
  printPose?: { up: [number, number, number]; spin: number; cutFor?: { bedMm: [number, number, number]; marginMm: number } };
  /**
   * Print this body as an object of its own in a 3MF, even where its
   * footprint overlaps another body's: a loose pin standing on a pattern, which
   * would otherwise go in as a volume of the pattern's object. Bodies nested
   * under it print in its object.
   */
  printApart?: boolean;
  /**
   * Set on a silicone pour box's base and sleeve: printed tooling, never
   * molded itself, and where the silicone fills to, so a pour into the master
   * and its box fills to that line, not to the rim.
   */
  pourBox?: {
    /** The fill as a pour measures it, from the lowest point the silicone reaches, mm. */
    pourDepthMm: number;
    /** The silicone it was planned for: what a pour into the box pours. */
    silicone?: 'platinum' | 'tin';
    /** The silicone a full pour takes, mm³: a pour well under it stopped short. */
    siliconeMm3?: number;
    /** What it was planned with, and round which bodies, so the Silicone chain plans this box again. */
    options?: Partial<PourBoxOptions>;
    masterIds?: string[];
  };
  /**
   * Set on what the Slip Cast tab adds: a plaster piece of the mold, in place
   * round the part, or the printed case that casts it. Tooling, never molded
   * or exported as part of the design.
   */
  slipMold?: { piece: string; role: 'plaster' | 'case'; slip: string; /** The bodies it was made round: making it again replaces it. */ partIds?: string[] };
  /**
   * Set on a body Add Simulation made: the part a machining program will leave,
   * cut back out of the stock, not part of the design. The exporters leave it
   * out of what they plan, so simulating a job does not change the next one.
   * A casting pattern or mold halves added to the scene are marked the same
   * way, for the same reason.
   */
  simulation?: {
    kind: 'relief' | 'machining' | 'laser' | 'contour' | 'cast' | 'mold' | 'sheet' | 'tube' | 'timber';
    /** What a cast was poured in (a CastMaterialId): a silicone one is a mold that silicone sticks to. */
    material?: string;
    /** When it was simulated, ISO 8601. */
    createdAt: string;
    /** Simulation grid, mm. */
    cellMm: number;
    /** How far the drawn surface may stray from the grid, mm. */
    toleranceMm: number;
    placement: 'beside' | 'overlay';
    /** A step of a machining job: 0 the stock as it goes on, k after setup k, of `stages`. */
    stage?: number;
    stages?: number;
    /** The plan the step was simulated from, so a re-plan starts the steps over. */
    planKey?: string;
    /** What made it (a chain and its part): made again, it replaces this body. */
    source?: string;
    /**
     * A generated mold's master, so a pour into it can say when it came up
     * short: the master's volume, and whether the mold lies open as it prints
     * (a clamshell's halves side by side). A pour into one that lies open
     * closes it first (moldCastSimulation.ts): the lid, every geom named
     * "lid half", turned over onto the cavity half, parting face to parting
     * face. `partingZMm` says where those faces are on the plate, and
     * `pullDirection` / `cavityHoldsTop` stand the casting back the way the
     * part stood.
     */
    mold?: {
      masterVolumeMm3: number;
      laidOpen: boolean;
      partingZMm?: { cavity: number; lid: number };
      /** For a separable open mold spaced apart on the plate: shift (mm) closing Half 1 (+shift) and Half 2 (-shift) before pouring. */
      splitOpenShiftMm?: [number, number];
      pullDirection?: '+z' | '-z' | '+y' | '-y' | '+x' | '-x';
      cavityHoldsTop?: boolean;
      /** A bottom-filled mold's route, mm in the cavity half's frame (parting face at 0), so trimming takes it off the casting. */
      feed?: FeedRoute;
      /** Where its vents meet the cavity, same frame, so trimming takes their stubs off too. */
      ventStubs?: VentStub[];
      /** What every hole and peg is, in words (moldFeatureLines), for the mold's inspector card. */
      featureLines?: string[];
      /** When the mold has a dissolvable liner: its filament pair, solvent solubility, softening limit, and how it prints. */
      liner?: {
        pair: LinerPairId;
        label: string;
        shellMaterial: string;
        linerMaterial: string;
        solvent: string;
        waterSoluble: boolean;
        softenC: number;
        construction: 'combined' | 'insert';
      };
    };
  };
}

/** A bottom-fill route: down-sprue at `down`, runner at height `runnerZ`, gate up into the lowest point at `gate` (z its top). */
/** A vent's stub on a casting: from the mold's outer face down to `z`, where its radius is `r`. */
export interface VentStub {
  at: [number, number];
  r: number;
  z: number;
}

export interface FeedRoute {
  down: [number, number];
  gate: [number, number, number];
  runnerZ: number;
  r: number;
  gateR: number;
  /** The funnel over the down-sprue, in the lid's outer face: mouth radius and depth, mm. */
  funnelR?: number;
  funnelDepth?: number;
}

export interface SceneGraph {
  nodes: SceneNode[];
  /**
   * What to call the scene. Optional because nothing sets it on the live store
   * graph; a saved user preset carries one, and the export dialogs use it to
   * name the file they write.
   */
  name?: string;
  /**
   * Set while "Prepare for casting" is on (see utils/castPrep.ts): every part
   * has had its edges broken and, for sand, its walls drafted. Kept on the
   * graph so undo, save and reload all carry the originals with the change.
   */
  castPrep?: CastPrep;
  /**
   * How finely contact is resolved. 'standard' (or absent) is what every scene
   * has always had. 'print' is for parts at the millimetre scale that have to
   * fit together — pins in holes, pegs in sockets: contact as stiff as MuJoCo
   * allows at the timestep, so resting penetration is hundredths of a
   * millimetre rather than millimetres, and `contactClass` pins and sockets
   * come alive (see SceneGeom.contactClass).
   *
   * A property of the scene rather than of the session, so it is saved, shared
   * and undone with the scene it describes.
   */
  simFidelity?: 'standard' | 'print';
  /**
   * How imperfectly this scene is built when simulated: from 'off' (exact CAD
   * perfection, the default) through workshop tolerances to 'poorly_handmade'
   * (crooked joints, flimsy welds, misshapen parts, material flaws, and weak
   * garment seams). Applied non-destructively at compile/sim time; authored
   * geometry and fabrication exports are never modified.
   */
  badlyMade?: BadlyMadeLevel;
  /** Deterministic RNG seed for `badlyMade` perturbations (default 1). */
  badlyMadeSeed?: number;
  /**
   * Pictures pinned in the viewport to model from - a photo of the thing being
   * copied, a drawing, a sketch. Drawn only: they take no part in the physics,
   * any export, the DFM checks or picking. See utils/referenceImages.ts.
   */
  referenceImages?: ReferenceImage[];
  /**
   * Gravity, wind, air and floor, as the scene was saved with them. Written
   * into a saved preset, a file, a share link and get_scene's answer, and read
   * back on load (store/sceneEnvironment.ts). Never on the live store graph:
   * the store's own fields hold the environment there, and are what compiles.
   */
  environment?: Partial<SceneEnvironment>;
  /**
   * How Make → Brick lays this scene (which brick, bond, joint, or toy-brick
   * inventory and wall thickness), saved with the scene and presets.
   */
  brickwork?: Partial<BrickworkOptions>;
  /**
   * Fabrics of the scene's own: built-in ones with their numbers changed,
   * each under a name any cloth or piece of the scene can use as its
   * `material` (utils/cloth/clothFabrics). Saved, shared and undone with it.
   */
  fabrics?: SceneFabric[];
}

/** Realistic-scale visual background environment for the 3D viewport and renders. */
export type BackgroundId =
  | 'studio'
  | 'meadow'
  | 'mountains'
  | 'urban'
  | 'workbench'
  | 'coffee_table';

/** Spectrum of dynamic base-excitation shaking applied to the world. */
export type ShakeLevel =
  | 'off'
  | 'symmetry'
  | 'tremor'
  | 'bump'
  | 'quake_minor'
  | 'quake_strong'
  | 'richter_max';

/** Spectrum of build imperfection ("badly-madeness") applied non-destructively. */
export type BadlyMadeLevel =
  | 'off'
  | 'workshop'
  | 'handbuilt'
  | 'sloppy'
  | 'poorly_handmade';

/** The world a scene runs in. Metres, seconds, kg/m³. */
export interface SceneEnvironment {
  gravityZ: number;
  windX: number;
  windY: number;
  /** Whether wind applies turbulent gusts and crosswind variation (false = steady constant wind). */
  windGusting: boolean;
  density: number;
  floorFriction: number;
  floorBounce: number;
  background: BackgroundId;
  /** World Z height (m) of the free water surface, or null when dry (default). */
  waterLevel: number | null;
  /** Base-excitation shake level ('off' by default). */
  shake: ShakeLevel;
}

/** Which drawing view a reference image faces, and so which plane it lies in. */
export type ReferencePlane = 'front' | 'side' | 'top';

/** A picture to model from. World units are MuJoCo's: metres, Z up. */
export interface ReferenceImage {
  id: string;
  name: string;
  /** The picture as a data URL, already downscaled (see utils/referenceImages.ts). */
  src: string;
  /** Width over height of the picture, so the plane is never stretched. */
  aspect: number;
  /** 'front' stands in the XZ plane facing -Y, 'side' in YZ facing +X, 'top' in XY facing +Z. */
  plane: ReferencePlane;
  /** Centre of the picture, world metres. */
  pos: [number, number, number];
  /** Width of the picture in the world, metres. */
  width: number;
  /** 0..1. */
  opacity: number;
  /** Drawn over the model rather than hidden behind it, so it can be traced. */
  overlay: boolean;
  hidden?: boolean;
}

/**
 * What "Prepare for casting" did to the scene, and what it overwrote.
 *
 * Edges go on as ordinary parametric roundings. Draft cannot be parametric, so
 * when there is any the drafted shape is BAKED into each body as mesh geoms,
 * and the scene is guarded against edits until it is switched off or baked in.
 */
export interface CastPrep {
  /** Taper on the walls, degrees. 0 when there is none (lost PLA, or draft off). */
  draftDeg: number;
  /** 'add' grows walls toward the parting plane; 'remove' shrinks them away from it. */
  draftMode: 'add' | 'remove' | 'centre';
  /** World height (m) of the parting plane the draft tapers from. */
  partingZ: number;
  /** The edge sizes asked for, mm; null when edges were left alone. */
  edges: { chamferMm: number; filletMm: number } | null;
  /**
   * Per touched body: its shape fields as they were, and a signature of what
   * prep left there, so switching off puts back only bodies nobody has since
   * changed.
   */
  originals: Record<string, { shape: Partial<SceneNode>; signature: string }>;
  /** Bodies prep could not treat, and why. */
  skipped: { nodeId: string; name: string; reason: string }[];
  /** Edges left sharp across the scene because they were too short to take a break. */
  sharpEdges: number;
}

/**
 * One edge a fillet or chamfer was applied to, in the body's SOURCE frame
 * (Z-up, the frame the primitives and the boolean program are written in —
 * not the compiled frame, which is re-origined on the centroid; see
 * csgFrameOffset).
 *
 * At a point on the edge, `n1`/`n2` are the outward normals of the two faces
 * that meet there and `t1`/`t2` the directions ALONG each face, square to the
 * edge, pointing away from it. That is everything the cross-section needs, so
 * nothing has to be re-derived from the mesh when the program is emitted.
 * `convex` is true where the faces meet as the outside of a corner (material
 * is taken away) and false in an inside corner (material is added).
 */
export type RoundEdge =
  | {
      kind: 'line';
      a: number[];
      b: number[];
      n1: number[]; n2: number[];
      t1: number[]; t2: number[];
      convex: boolean;
      /**
       * Planes the edge's rounding must stop at: the flat faces it runs away
       * from at either end, as a gusset's edge runs up off the floor it stands
       * on. Keep the side where (x - point)·normal >= 0. Without them the
       * rounding's square end would dig a notch into that face.
       */
      stops?: { point: number[]; normal: number[] }[];
    }
  | {
      kind: 'circle';
      centre: number[];
      /** Unit normal of the circle's plane. */
      axis: number[];
      radius: number;
      /**
       * Unit direction from the centre to the point the normals are given at —
       * a vertex of the rim, so the cutter's facets line up with the hole's.
       */
      ref: number[];
      /** Facets round the rim, matched by the cutter for the same reason. */
      segments: number;
      n1: number[]; n2: number[];
      t1: number[]; t2: number[];
      convex: boolean;
    };

export interface EdgeRoundFeature {
  /** 'fillet' rounds the edge; 'chamfer' cuts it off flat. */
  mode: 'fillet' | 'chamfer';
  /** Metres. A fillet's radius; a chamfer's leg — how far back along each face it starts. */
  size: number;
  edges: RoundEdge[];
}

/** What a brickwork body is laid from: see SceneNode.brickwork. */
export interface BrickworkSource {
  /** The shape, as geoms in the body's frame (metres). Never drawn or simulated itself. */
  shape: SceneGeom[];
  /** A BrickStandardId: 'uk', 'toy', ... */
  standardId: string;
  /** A BrickBond, for bricks that take one. */
  bond?: string;
  jointMm?: number;
  /** Toy bricks: the sizes to build with ('2x4', ...). */
  toySizes?: string[];
  /** Toy bricks: size → how many the builder has (null: any number). Wins over toySizes. */
  toyInventory?: Record<string, number | null>;
  /** Toy bricks: hollow, walls this many studs thick. */
  hollowStuds?: number;
  /** 'clay' (default for bricks), 'toy' (default for toy bricks) or 'stone'. */
  colour?: 'clay' | 'toy' | 'stone';
}
