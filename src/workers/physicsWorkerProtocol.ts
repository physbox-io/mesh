// Message protocol shared by the physics worker (src/workers/physicsWorker.ts)
// and its main-thread client (src/store/physicsWorkerClient.ts). Both sides
// import from here so a message can't be posted in one shape and read in
// another.

import type { OverloadCause } from '../utils/breakThresholds';
import type { SceneGraph, ShakeLevel } from '../types/scene';
import type { HydroBodyModel, WaterBasinWorld } from '../utils/hydrostatics';
import type { ClothPatternPrint, FabricName, InterfacingKind, TrimKind } from '../types/cloth';
import type { ClothModel } from '../utils/cloth/clothModel';
import type { FlatEdge } from '../utils/cloth/patternEdges';
import type { CoSimChannel } from '../utils/coSimLink';
import type { ScriptStateMap } from '../utils/scriptState';
import type { ConstraintReport } from '../utils/constraintResiduals';
import type { TrajectorySummary } from '../utils/trajectorySummary';
import type { ScriptLogLine, ScriptProblem, ScriptTimingReport } from './scriptDiagnostics';

/** Full XPBD cloth state snapshot to preserve cloth across proactive worker recycles. */
export interface ClothStateSnapshot {
  x: Float64Array;
  v: Float64Array;
  time: number;
  accumulator?: number;
  floatUntil?: Float64Array;
  boardsQ?: Float64Array;
  stitchSew?: Float64Array;
  stitchGap?: Float64Array;
  stitchOn?: Uint8Array;
  stitchClose?: Float64Array;
  zips?: number[];
  zipWants?: number[];
}

/** Explicit state to seed a freshly built model with (a live mirror's copy). */
export interface SeedState {
  qpos: number[];
  qvel: number[];
  ctrl?: number[];
  time: number;
  /** Every scripted body's api.state, so a recycled worker's scripts carry on. */
  scriptState?: ScriptStateMap;
  /**
   * The document set speeds (ctrlValue by actuator name) of the model `ctrl`
   * came from, so a set speed edited since wins over it. See applyEditedCtrl.
   */
  docCtrl?: Record<string, number>;
  /** Optional XPBD cloth state so a recycled worker preserves cloth drape, velocities, and zips. */
  clothState?: ClothStateSnapshot;
}

export interface DragTarget {
  x: number;
  y: number;
  z: number;
}

/** Name -> id lookups rebuilt on every successful build, plus their inverses. */
export interface IdMaps {
  body: Record<string, number>;
  joint: Record<string, number>;
  geom: Record<string, number>;
  actuator: Record<string, number>;
  bodyRev?: Record<number, string>;
  jointRev?: Record<number, string>;
  geomRev?: Record<number, string>;
  actuatorRev?: Record<number, string>;
}

/**
 * The per-frame MjData mirror. When SharedArrayBuffer is available these are
 * views over shared memory that the worker keeps current in place; otherwise
 * they are fresh copies transferred with each FRAME.
 */
export interface SimBuffers {
  qpos: Float64Array;
  qvel: Float64Array;
  ctrl: Float64Array;
  xfrc_applied: Float64Array;
  qfrc_applied: Float64Array;
  xpos: Float64Array;
  xmat: Float64Array;
  cvel: Float64Array;
  geom_xpos: Float64Array;
  geom_xmat: Float64Array;
  /** Cloth vertices, world frame, 3 each (utils/cloth). Absent or empty without cloth. */
  flexvert_xpos?: Float64Array;
}

/** One cloth piece as MuJoCo built it: where its vertices are in flexvert_xpos, and its triangles. */
export interface FlexInfo {
  name: string;
  vertadr: number;
  vertnum: number;
  /** Triangles as indices local to this flex, three each. */
  elems: number[];
  rgba: number[];
  /** Its colour is its garment's times this, and follows the garment's live; unset, `rgba` is its own. */
  tint?: number;
  /** A piece of the garment's lining, or a facing. */
  role?: 'lining' | 'facing';
  /** Fused to this interfacing: cut in it too. */
  interfacing?: InterfacingKind;
  /** The fabric, for how it is drawn. */
  material?: FabricName;
  /** The piece as it is cut, flat, for a garment modelled on a form (utils/cloth/clothModel FlatPattern). */
  flat?: { uv: [number, number][]; outline: number[]; strain95: number; marks?: ClothTrimInfo[]; lines?: number[][]; darts?: number[][]; ids?: number[]; edges?: FlatEdge[]; mirror?: string; source?: string; parts?: { name: string; source: string; points: number[]; outline: number[]; from: number }[] };
  /** Studs, buttons, buttonholes, beads, zipper teeth riding on its vertices. */
  trims?: ClothTrimInfo[];
  /** Printed SVG pattern on this piece. */
  pattern?: ClothPatternPrint;
  /** Un-draped initial shell positions (Z-up world metres, length `3 * vertnum`) for draped-to-shell back-projection. */
  restPos?: Float32Array;
}

export interface ClothTrimInfo {
  kind: TrimKind;
  /** Local vertex index. */
  particle: number;
  size: number;
  /** Optional explicit height out along the surface normal, metres. */
  height?: number;
  rgba: number[];
  /** Between `particle` and this one (local), `t` of the way: placed finer than the cloth's points. */
  toward?: number;
  t?: number;
  /** Optional barycentric placement inside a local triangle `[a, b, c]` with weights `[w0, w1, w2]` (area scatter, quilting stitches). */
  tri?: [number, number, number];
  bary?: [number, number, number];
  /** Set off across its line, metres (left going along it). */
  offset?: number;
  /** Which run along a line it is in, in order: a zip's tape is drawn through its run. */
  run?: number;
  /** The end of its run where a zip's slider sits. */
  end?: boolean;
  /** A zip's tooth: its index in the garment's trims and how far up its run (0-1 from the bottom); the slider rides to the top tooth done up (FrameSnapshot.clothZips). */
  zip?: { trim: number; at: number };
  /** Drawn on the cloth's back face (its normal is not its outside there: a clasp on a plain piece's flap). */
  flip?: boolean;
}

export interface FrameSnapshot extends Partial<SimBuffers> {
  time: number;
  isShared?: boolean;
  /**
   * WASM linear memory reserved right now.
   *
   * Reported on every frame, not just on a build, because the heap also grows
   * while simply stepping — MuJoCo's contact/constraint arena sizes itself to
   * whatever the scene is doing — and the proactive recycle needs a current
   * figure to decide on during a long run, when no build is happening at all.
   */
  heapBytes?: number;
  /**
   * Every scripted body's api.state as of this frame (absent when all are
   * empty). The main thread keeps the latest beside its qpos mirror, so a
   * worker recycle seeds the new worker with both from the same moment.
   */
  scriptState?: ScriptStateMap;
  /** The pull on each cloth tie this frame, newtons (absent without any). */
  clothTies?: { name: string; newtons: number }[];
  /** How far each zip is done up this frame, 0-1 from the bottom: its cloth (body name), its index in the garment's trims (absent without any). */
  clothZips?: ClothZipState[];
  /**
   * A recent XPBD cloth state, so the main thread can seed a worker that
   * replaces one that died. Sent about once a second, not every frame (up to
   * 735 KB a frame); a planned recycle asks for the current one (GET_CLOTH_STATE).
   */
  clothState?: ClothStateSnapshot;
}

export interface ClothZipState { cloth: string; trim: number; fastened: number }

export interface BuiltResult extends Partial<SimBuffers> {
  ok: boolean;
  error?: string;
  fatal?: boolean;
  nq?: number; nv?: number; nu?: number; ngeom?: number; nbody?: number;
  timestep?: number;
  geom_size?: number[]; body_mass?: number[]; body_inertia?: number[];
  /** Centre of mass and principal-axes frame, in the body frame (3 and 4 per body). */
  body_ipos?: number[]; body_iquat?: number[];
  body_dofnum?: number[]; body_parentid?: number[];
  geom_type?: number[]; geom_bodyid?: number[]; geom_rgba?: number[];
  jnt_qposadr?: number[]; jnt_dofadr?: number[];
  idMaps?: IdMaps;
  flexes?: FlexInfo[];
  /**
   * Which cloth layout `flexes` is (the same number while the cloth's models
   * are the same). Left out of a reply when the build said it holds it
   * already (BUILD's haveClothLayout); the client fills `flexes` back in.
   */
  clothLayoutId?: number;
  /** Cloth stitches as pairs of flexvert_xpos indices, drawn as one point. */
  clothStitches?: number[];
  /** Initial/carried XPBD cloth state snapshot after build. */
  clothState?: ClothStateSnapshot;
  time?: number;
  isShared?: boolean;
  /** As on FrameSnapshot — a build spreads one in, so it carries the figure too. */
  heapBytes?: number;
}

// ---- History / telemetry -------------------------------------------------

export interface AeroDiagnostic {
  relSpeed: number;
  alpha: number;
  CL: number;
  CD: number;
  force: number[];
  torque: number[];
}

export interface BodyHistory {
  pos: number[];
  vel: number[];
  angvel: number[];
  xfrc_applied: number[];
  /** World orientation [w, x, y, z], for the tilt a headless run reports. */
  quat?: number[];
}

/**
 * A joint's state. Hinge and slide: numbers. Free: pos [x,y,z,qw,qx,qy,qz],
 * vel [vx,vy,vz,wx,wy,wz]; ball: pos [qw,qx,qy,qz], vel [wx,wy,wz] (angular
 * rates in the body frame). See readJoint in scriptSensors.ts.
 */
export interface JointHistory {
  /** The scene node (body) the joint belongs to. */
  body?: string;
  pos: number | number[];
  vel: number | number[];
  qfrc_applied: number | number[];
  /** Hinge/slide with an actuator: its control value. */
  ctrl?: number;
  /** Hinge/slide with an actuator: the actuators' force on the joint (qfrc_actuator), N or N*m. */
  actuatorForce?: number;
  /**
   * A torque-limited velocity motor (a slip clutch): the torque or force the
   * clutch puts on the joint, N*m or N. `actuatorForce` is then the motor's effort on its driver.
   */
  clutchTorque?: number;
}

export interface ContactHistory {
  geom1: string;
  geom2: string;
  dist: number;
  /** The scene nodes (bodies) owning geom1 and geom2; 'world' for the floor and other world geoms. */
  body1?: string;
  body2?: string;
}

export interface HistoryEntry {
  time: number;
  bodies: Record<string, BodyHistory>;
  joints: Record<string, JointHistory>;
  contacts: ContactHistory[];
  aeroDiagnostics: Record<string, AeroDiagnostic>;
}

/** A history entry trimmed by a HistoryQuery's `include`: only `time` is certain. */
export type HistoryFrame = Pick<HistoryEntry, 'time'> & Partial<Omit<HistoryEntry, 'time'>>;

/** Which part of the history GET_HISTORY returns. See HistoryRing.query. */
export interface HistoryQuery {
  sinceTime?: number;
  last?: number;
  stride?: number;
  maxFrames?: number;
  bodies?: string[];
  include?: ('bodies' | 'joints' | 'contacts' | 'aero')[];
}

/** What the scripts did in a headless run, returned with it. */
// A type, not an interface: HeadlessResult is passed where an index signature is wanted.
export type HeadlessScriptReport = {
  /** api.log lines, oldest first (the last MAX kept). */
  logs?: ScriptLogLine[];
  /** Lines logged beyond those returned. */
  logsDropped?: number;
  /** Every scripted body's api.state at the end of the run, by node id. */
  scriptState?: ScriptStateMap;
  /** Wall time the run took, ms. */
  wallMs?: number;
  /** Mean wall time all scripts took per step, ms. */
  scriptMsPerStep?: number;
};

export type HeadlessResult =
  | ({
      ok: true; ticksSimulated: number; trajectory: HistoryEntry[]; warnings: string[];
      /** How far each pin, weld and coupling opened, and the stops run through. */
      constraintReport?: ConstraintReport;
      /** Welds, members, blobs and crumple zones that gave way in this run, in order. */
      breaks?: ConstraintBrokenEvent[];
      /** `final`, judged on every tick (not only the kept frames), before any `bodies` filter. */
      summary?: TrajectorySummary | null;
    } & HeadlessScriptReport)
  | { ok: false; error: string; warnings: string[] };

/**
 * The scene a headless run goes on with after a blow broke something: the
 * graph with the body swapped for its pieces, compiled. The run carries every
 * joint across by name and places the shards where the body was.
 */
export interface HeadlessRebuild {
  xml: string;
  sceneGraph: SceneGraph;
  meshFiles?: { name: string; bytes: Uint8Array }[];
  dropMeshes?: string[];
}

// ---- Main thread -> worker -----------------------------------------------

export type MainToWorkerMessage =
  | {
      type: 'BUILD'; id: string; xml: string; sceneGraph: SceneGraph; preserveState: boolean; seedState?: SeedState; brokenConstraints?: string[];
      /**
       * Mesh files to put in the worker's VFS before compiling, and names it
       * may delete. The client tracks what the worker holds, so each file
       * crosses once per worker. See utils/meshVfs.ts.
       */
      meshFiles?: { name: string; bytes: Uint8Array }[];
      dropMeshes?: string[];
      /** Cloth models made on the main thread's pool (clothModelClient), by clothInputs' `exact` key: each sent once per worker. */
      clothModels?: [string, ClothModel][];
      /** The cloth layout (BuiltResult.clothLayoutId) the client holds from this worker's last build: not sent again if unchanged. */
      haveClothLayout?: number;
      /**
       * Do not step the new model until RESUME: the main thread is still
       * drawing the old one, and anything simulated before it swaps is
       * simulated off screen and shows up as a jump. See `holdUntil`.
       */
      holdForInstall?: boolean;
      hydroModels?: HydroBodyModel[];
    }
  | {
      type: 'SET_ENV';
      windX?: number;
      windY?: number;
      windGusting?: boolean;
      density?: number;
      waterLevel?: number | null;
      gravityZ?: number;
      hydroModels?: HydroBodyModel[];
      waterBasins?: WaterBasinWorld[];
      shake?: ShakeLevel;
    }
  | { type: 'SET_SOUND'; enabled: boolean }
  | { type: 'SET_PLAYING'; isPlaying: boolean }
  | { type: 'TICK'; delta: number; /** Date.now() when posted, so a backlog can be told apart. */ sentAt?: number }
  | { type: 'RESUME' }
  | { type: 'SET_DRAG'; nodeId: string | null; target: DragTarget | null }
  /** The point of cloth the drag holds, by its index as drawn (flex vertadr + vertex); null for none. */
  | { type: 'SET_CLOTH_GRAB'; vertex: number | null; /** Where it was pressed (world, m): a zip's slider or pull there is taken instead, and moved along its zip. */ point?: number[] }
  | { type: 'SET_KEYS'; keys: string[] }
  | { type: 'SET_QPOS'; jointName: string; axis: number; value: number | readonly number[] }
  | { type: 'SET_CTRL'; actuatorName: string; value: number }
  | { type: 'UPDATE_SCRIPT'; nodeId: string; script: string }
  | {
      type: 'RUN_HEADLESS'; id: string; xml: string; sceneGraph: SceneGraph; ticks: number; stride?: number;
      /** Whether kept frames carry their contacts (default true). */
      contacts?: boolean;
      /** As BUILD's: the headless XML is compiled against the same ledger. */
      meshFiles?: { name: string; bytes: Uint8Array }[];
      dropMeshes?: string[];
      /**
       * Stop at every blow and ask (HEADLESS_IMPACT) what it did, as the live
       * run asks the store. Without it a headless run never shatters.
       */
      judgeImpacts?: boolean;
      waterLevel?: number | null;
      gravityZ?: number;
      hydroModels?: HydroBodyModel[];
      waterBasins?: WaterBasinWorld[];
      shake?: ShakeLevel;
    }
  /** The answer to a HEADLESS_IMPACT: the model to go on with, or nothing to change. */
  | { type: 'HEADLESS_IMPACT_REPLY'; id: string; rebuild?: HeadlessRebuild }
  | { type: 'GET_HISTORY'; id: string; query?: HistoryQuery }
  | { type: 'GET_TELEMETRY'; id: string }
  /** The cloth's state now, to seed a worker about to replace this one. */
  | { type: 'GET_CLOTH_STATE'; id: string }
  | { type: 'CLEAR_HISTORY' }
  /** A linked Volt's slice; see utils/coSimLink.ts. */
  | { type: 'STEP_FOR'; id: string; dtMs: number; inputs: Record<string, number>; outputs: string[] }
  | { type: 'GET_CHANNELS'; id: string };

/**
 * A constraint that has just given way, on its way up to the main thread.
 *
 * The worker breaks the weld itself, the instant it happens, by clearing the
 * equality's `eq_active` row — waiting for a round trip would let the scene step
 * on with a weld the model has already decided is gone. This message is the
 * worker telling the main thread what it did, so the break survives the next
 * rebuild: a worker recycle spawns a process with no memory of it, so the main
 * thread has to be the one that remembers. See `brokenConstraints` on BUILD.
 */
export interface ConstraintBrokenEvent {
  /** Stable across rebuilds — see weldKey()/crumpleKey() in utils/breakThresholds.ts. */
  key: string;
  nodeId: string;
  /** The welded-to body for a weld; the joint's own name for a crumple. */
  targetId: string;
  /**
   * 'crumple' is a joint that has folded and stayed folded, not a part coming
   * off. 'member' is a part that broke (or, ductile, bent) under load at
   * mid-span; 'joint' is a part letting go of, or turning in, a join blob.
   */
  kind: 'weld' | 'crumple' | 'member' | 'joint';
  /** Which limit it went over, for member and joint breaks. */
  cause?: OverloadCause;
  /** Simulated seconds when it let go, for the "broken at 1.34 s" readout. */
  time: number;
  /** What it was carrying when it went, in N and N*m. */
  forceN: number;
  torqueNm: number;
}

/**
 * A body has been hit hard enough that something should happen to it.
 *
 * One message for two features: above the body's shatter threshold it comes
 * apart, above a geom's dent threshold the surface takes a dent. The worker
 * reports the blow and lets the main thread decide which, because only the main
 * thread owns the geometry.
 *
 * `pos`/`xmat`/`vel`/`angvel` are the body's state at the instant of the hit,
 * not at the next frame. A shard's position and spin are derived from them, and
 * a frame's worth of drift is the difference between a vase bursting where it
 * was struck and a vase bursting a few centimetres away.
 */
export interface ImpactEvent {
  nodeId: string;
  /**
   * The body on the other end of the collision, if there was one.
   *
   * A blow is between two things, and which of them is the useful witness
   * depends on what is being asked. The striker feels the whole of it; a plate
   * lying on the ground does not, because the ground reaction rises to meet the
   * load and its net constraint force hardly moves. So the impulse is measured
   * on whichever body reported it and attributed to both.
   */
  otherNodeId?: string;
  /** Where the blow landed on that other body, in ITS frame. */
  otherLocalPoint?: number[];
  otherLocalNormal?: number[];
  time: number;
  /** Momentum absorbed over the detection window, in N*s. */
  impulseNs: number;
  /** Where it was hit, in the body's own frame. */
  localPoint: number[];
  /** Inward surface normal at that point, in the body's own frame. */
  localNormal: number[];
  pos: number[];
  /** Row-major 3x3, straight from `data.xmat`. */
  xmat: number[];
  vel: number[];
  angvel: number[];
}

// ---- Worker -> main thread -----------------------------------------------

export interface AudioImpactEvent {
  nodeId: string;
  impulseNs: number;
  otherNodeId?: string;
  selfGeomName?: string;
  otherGeomName?: string;
  localPoint?: [number, number, number];
}

export interface BowedStringContactEvent {
  stringNodeId: string;
  bowNodeId: string;
  bowGeomName?: string;
  bowVelocityMps: number;
  bowForceN: number;
  localPoint: [number, number, number];
  contactDurationSec: number;
  stoppedLengthFraction?: number;
}

export interface ContinuousContactEvent {
  /** Stable pair key (e.g. `${minBody}:${maxBody}`) for voice-slot continuity across frames. */
  pairId?: string;
  /** Primary resonating scene node id receiving continuous friction excitation. */
  nodeId: string;
  /** Colliding partner scene node id, or 'world' when rolling/sliding on the floor plane. */
  otherNodeId?: string;
  selfGeomName?: string;
  otherGeomName?: string;
  /** Tangential slip/rolling patch speed at the contact point (m/s). */
  tangentSpeed: number;
  /** Pure rolling contact-patch traversal speed R * ||omega_perp|| (m/s), when applicable. */
  rollSpeedMps?: number;
  /** Summed normal contact force across the contact patch (N). */
  normalForce: number;
  /** Effective Coulomb tangential friction coefficient mu. */
  muFriction: number;
  /** Ratio in [0, 1] of rolling motion to total patch motion (1 = pure rolling marble/wheel, 0 = pure sliding/scraping). */
  rollingRatio: number;
  /** Effective surface roughness proxy in [0, 1] (0.06 = smooth glass, 0.85 = rough stone). */
  roughness: number;
  /** Local reduced Hertzian curvature radius R* (m) at the contact patch. */
  contactRadiusM?: number;
  /** Sustained continuous contact duration (s) for this body pair. */
  contactDurationSec?: number;
  /** Force-weighted contact point in MuJoCo Z-up world coordinates [x, y, z] (m), for spatial panning. */
  contactPointWorld?: [number, number, number];
  /** Contact point in `nodeId`'s local body frame [x, y, z] (m), for modal participation & rim radius. */
  localPoint?: [number, number, number];
  /** True (or [0..1] alignment) when tangential slip runs circumferentially around an axisymmetric rim (singing bowl / wineglass). */
  circumferentialRub?: boolean | number;
}

export type ContinuousContactFrictionItem = ContinuousContactEvent;

export interface AudioDampingEvent {
  /** Ringing scene node id being damped by sustained contact. */
  nodeId: string;
  /** Touching / resting damper scene node id (or 'world'). */
  dampingNodeId?: string;
  dampingGeomName?: string;
  /** Sustained normal contact force (N). */
  normalForce: number;
  /** Additional physical modal decay rate delta_alpha (1/s) induced by the contact. */
  dampingRate: number;
  /** Viscoelastic softness factor in [0, 1] of the damper surface (high for rubber/felt/flesh, low for hard metal). */
  softness?: number;
  /** Sustained contact duration (s). */
  contactDurationSec?: number;
  /** Contact point in `nodeId`'s local body frame [x, y, z] (m), for spatial nodal selectivity (e.g. natural harmonics). */
  localPoint?: [number, number, number];
}

export type AudioDampingItem = AudioDampingEvent;

export interface AeroVoiceTelemetry {
  hubOrBodyId: string;
  bladeCount: number;
  omegaRadPerSec: number;
  tipSpeedMps: number;
  relSpeedMps: number;
  alphaDeg: number;
  areaM2: number;
  chordM: number;
  thicknessM: number;
  aeroForceN: number;
  arealDensityKgM2: number;
  bendRateRadPerSec: number;
  /** True when air density was explicitly set to vacuum (< 0 or explicit vacuum flag), otherwise false. */
  isVacuum?: boolean;
  /** True when this voice represents a flexible cloth/grid/membrane sheet. */
  isCloth?: boolean;
  /** Optional gain scale factor (e.g. 0.28 for subtle static cylindrical Aeolian wind hum). */
  gainScale?: number;
  /** Live 3D centroid in MuJoCo Z-up world coordinates [x, y, z] (m), for spatial panning on non-body nodes like XPBD cloth. */
  worldPos?: [number, number, number];
}

export interface AeroSnapEvent {
  nodeId: string;
  impulseNs: number;
  arealDensityKgM2: number;
  relSpeedMps: number;
  /** Live 3D snap point in MuJoCo Z-up world coordinates [x, y, z] (m), for exact corner whip-snap spatial panning. */
  worldPos?: [number, number, number];
  /** Monotonic event sequence number for deterministic non-repeating DSP white-noise phase seeding. */
  seq?: number;
}

export interface ClothTieImpactEvent {
  bodyName: string;
  anchorLocal: [number, number, number] | null;
  impulseNs: number;
  isGrommetClink: boolean;
}

export interface ShakerVoiceTelemetry {
  nodeId: string;
  /** Live linear speed magnitude |v| (m/s). */
  linearSpeedMps: number;
  /** Live linear acceleration magnitude |dv/dt| (m/s²). */
  linearAccelMps2: number;
  /** Peak linear acceleration observed since last telemetry emit (m/s²). */
  peakAccelMps2: number;
  /** Live linear jerk magnitude |da/dt| (m/s³). */
  jerkMps3: number;
  /** Peak jerk observed since last telemetry emit (m/s³). */
  peakJerkMps3: number;
  /** Live angular speed magnitude |ω| (rad/s). */
  angularSpeedRadPerSec: number;
  /** Unsigned projection |ê_long · ê_g| in [0, 1] (|sin(tilt)| from horizontal). */
  gravityAxisProj: number;
  /** Signed projection ê_long · ê_g in [-1, 1]. */
  signedGravityProj: number;
  /** Live 3D body position in MuJoCo Z-up world coordinates [x, y, z] (m). */
  worldPos?: [number, number, number];
}

export type WorkerToMainMessage =
  | ({ type: 'BUILT'; id: string } & BuiltResult)
  | ({ type: 'FRAME' } & FrameSnapshot)
  | { type: 'ERROR'; message: string; fatal: boolean; lastState?: SeedState }
  | ({ type: 'CONSTRAINT_BROKEN' } & ConstraintBrokenEvent)
  | ({ type: 'IMPACT' } & ImpactEvent)
  | { type: 'AUDIO_IMPACTS'; events: AudioImpactEvent[] }
  | { type: 'BOWED_STRINGS'; contacts: BowedStringContactEvent[] }
  | { type: 'CONTACT_FRICTION'; contacts: ContinuousContactEvent[] }
  | { type: 'AUDIO_DAMPING'; contacts: AudioDampingEvent[] }
  | { type: 'AERO_AUDIO'; voices: AeroVoiceTelemetry[]; snaps: AeroSnapEvent[] }
  | { type: 'SHAKER_AUDIO'; voices: ShakerVoiceTelemetry[] }
  /** A zip's slider let go: how far it is now done up, for the graph. */
  | ({ type: 'CLOTH_ZIP' } & ClothZipState)
  | ({ type: 'HEADLESS_RESULT'; id: string } & HeadlessResult)
  /** A headless run (`judgeImpacts`) has stopped at a blow and waits for HEADLESS_IMPACT_REPLY. */
  | { type: 'HEADLESS_IMPACT'; id: string; event: ImpactEvent }
  | { type: 'HISTORY_RESULT'; id: string; history: HistoryFrame[]; total: number; stride: number }
  | { type: 'TELEMETRY_RESULT'; id: string; telemetry: TelemetryReply | null }
  | { type: 'CLOTH_STATE'; id: string; clothState?: ClothStateSnapshot }
  | ({ type: 'SCRIPT_STATUS' } & ScriptStatus)
  /** After each build: what the cloth's specs name that is not in them (ClothWorld.warnings). */
  | { type: 'CLOTH_STATUS'; warnings: string[] }
  | ({ type: 'STEPPED'; id: string } & StepForResult)
  | { type: 'CHANNELS'; id: string; channels: CoSimChannel[]; timestepMs: number };

/** The latest history frame, with what the scripts hold and said. */
export type TelemetryReply = Partial<HistoryEntry> & {
  /** Every scripted body's api.state now, by node id. */
  scriptState?: ScriptStateMap;
  /** The most recent api.log lines, oldest first. */
  scriptLogs?: ScriptLogLine[];
  /** Lines logged since the build that are no longer held. */
  scriptLogsDropped?: number;
};

/**
 * What the live scripts are getting wrong and costing, pushed by the worker
 * (at most twice a second while playing, and after every build) so
 * physics_get_state can say so without a round trip to a worker that may be
 * busy or dead.
 */
export interface ScriptStatus {
  problems: ScriptProblem[];
  /** Problems beyond those listed. */
  moreProblems: number;
  /** The last second-long measurement of play, or null before one. */
  timing: ScriptTimingReport | null;
  timestepMs: number;
}

/** What a STEP_FOR did. `unknown` lists the input and output names the model has no channel for. */
export type StepForResult =
  | { ok: true; t: number; steps: number; outputs: Record<string, number>; unknown: string[] }
  | { ok: false; error: string };
