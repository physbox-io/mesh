/**
 * Cloth, simulated by extended position-based dynamics (XPBD): particles
 * moved by gravity and the wind, then pulled back to the lengths the cloth
 * was cut at, bent toward flat, sewn and tied, and kept clear of what they
 * lie on. Small fixed substeps with one pass of the constraints each, which
 * is what makes XPBD both stable and true to its stiffnesses.
 *
 * It replaces MuJoCo's flex for cloth, which collided softly, vertex by
 * vertex, against convex pieces only, and sewed with springs: cloth sank into
 * the form's hollows, leaked between its pieces, never quite closed a seam,
 * and had to step at 1 ms. Here cloth lies on the real surface (an SDF of a
 * mesh), seams are exact, and the step is free of MuJoCo's. The two are
 * coupled one way: cloth reads where every body is each step.
 *
 * World frame, Z-up, metres, seconds.
 */

import { holdMirrored, holdMirroredVel, mirrorCloth, type MirrorCloth } from './clothMirrorSim';
import * as THREE from 'three';
import { chainLineRuns, sampleLineRun, type ClothModel, type ClothTieSpec, type ClothTrim, type FlatPattern } from './clothModel';
import type { ClothPatternPrint, FabricName, InterfacingKind } from '../../types/cloth';
import type { GarmentPieceRole } from './garments';
import type { AeroSnapEvent, AeroVoiceTelemetry, ClothTieImpactEvent } from '../../workers/physicsWorkerProtocol';
import { LayerContacts, layerRange, type LayerLook } from './clothLayers';
import { listRange, searchRange, SelfContacts, type SelfGroup, type SelfSearch, type SelfSplit } from './clothSelf';
import { BoardShapes, type Board } from './clothBoards';
import { contourStep, edgeStep, findCrossings, regionStep, trianglesNear, untangleMesh, type UntangleMesh } from './clothUntangle';
import { ClothCcd, edgeCount, edgeFill, triCount, triFill, type CcdFillSplit, type CcdSplit, type Hit } from './clothCcd';
import { colliderLipschitz, type Collider, type ContactOut, type SdfGrid } from './clothColliders';
import { type KinematicBendPlan } from './kinematicArmRig';
import {
  airPlan, airRange, boxHashCount, boxHashFill, collideRange, islandPlans, syncBendCurC,
  wholePlan, type AirArrays, type BoxHash, type BoxHashSplit, type AirLook, type ConstraintArrays, type ContactArrays, type PassPlan,
} from './clothKernels';
import {
  clothPool, clothPoolWanted, shareArray, CMD_AIR, CMD_CCD_COUNT, CMD_CCD_EE, CMD_CCD_FILL, CMD_CCD_PT, CMD_COLLIDE, CMD_HASH_COUNT, CMD_HASH_FILL, CMD_LAYER, CMD_SELF_LIST, CMD_SELF_SEARCH, CTL_HITS, CTL_I0, CTL_I1, CTL_I2, CTL_I3, CTL_I4, CTL_I5, CTL_I6,
  HIT_CAP, HIT_SIZE, PAR_AIR, PAR_INV_CELL, PAR_INV_COARSE, PAR_MARGIN, PAR_MAX_DEPTH, PAR_MOVE_SCALE, PAR_R0, PAR_REACH, PAR_REACH2, PAR_REACH_HAIR, PAR_THICK, type ClothPool, type HelperLists, type HelperState,
} from './clothPool';
import { clothBendRigidity } from './clothMesh';
import { clothBackend, type ClothSolveBackend } from './clothBackend';
import { buildColouredConstraints, ColouredBackend, type ColouredData } from './clothColoured';
import { getClothGpuDevice } from './gpu/clothGpuDevice';
import { packAirData } from './gpu/clothGpuAir';
import { packCcdData } from './gpu/clothGpuCcd';
import { packColliders, packPoses } from './gpu/clothGpuColliders';
import { packLayerGroups } from './gpu/clothGpuLayers';
import { packConstraints } from './gpu/clothGpuPack';
import { ClothGpuRunner } from './gpu/clothGpuRunner';
import { packSelfData } from './gpu/clothGpuSelf';

/** Each mesh grid's distances in shared memory, once, for the helper threads (clothPool). */
const sharedGrids = new WeakMap<SdfGrid, Float32Array>();

/** Substep, seconds. */
/**
 * Substep, seconds. Stiffness in XPBD comes from substeps, not passes: a
 * hanging 3 cm sheet held to 0.1% at 2000 a second, 10% at 300; with strain
 * limits (below), 600 holds a draped shirt to ~1.5% at the 95th percentile
 * for about a second of compute per second simulated.
 */
export const CLOTH_SUBSTEP = 1 / 600;
/** How fast a held point of cloth follows the hand pulling it, m/s. */
const GRAB_SPEED = 1.5;
/**
 * How much heavier a held point is than it was: it leads, and is still pushed
 * by what it meets. Pulling a hood down over the head: 20x could not move it;
 * fixed (no weight), 57 crossings; 200x, 10 over the cloth's own 4.
 */
const GRAB_HEAVY = 200;
/**
 * A zip's slider (ClothModel.zips): how far it reaches up its run from where
 * the teeth meet, holding the two sides apart to its throat at the top, m;
 * how fast teeth it has run together close, m/s; and how near its slider or
 * the pull hanging below it a press takes hold of it, and how far down the
 * pull hangs, m (clothTrims draws the slider about 3 cm long, its pull 5 cm).
 */
const SLIDER_LONG = 0.03, SLIDER_THROAT = 0.01, ZIP_CLOSE_SPEED = 0.5, ZIP_REACH = 0.015, PULL_HANGS = 0.055;
/** After its sew time, how long cloth sewn at the start is let hang before it is first drawn, seconds. */
const PRESEW_REST = 0.5;
/** Its step meanwhile, seconds. */
const PRESEW_STEP = 1 / 200;
/** How near (m, box to box) a cloth carried over a rebuild must be to one that changed to be let move as that settles (carryCloths). */
const CARRY_REACH = 0.03;
/**
 * The most wall-clock time the sewing and settling before the first frame may
 * take, ms. A garment built badly through itself (a ruffle sewn in a spiral
 * tighter than it is wide, every turn hanging through the next) kept
 * continuous collision busy for 25 minutes and the worker answered nothing;
 * past this, what is not yet sewn finishes sewing as the scene runs.
 */
let SETTLE_BUDGET_MS = 20000;

/**
 * How long the settle before the first frame may run, in wall-clock ms. The
 * browser keeps 20 s so a tab stays responsive; the tests set Infinity, because
 * a wall-clock cut makes what they measure depend on how busy the machine is
 * (urban_collection settled on an idle machine and not on a loaded CI runner).
 */
export function setSettleBudgetMs(ms: number): void {
  SETTLE_BUDGET_MS = ms;
}

/**
 * How long the untangle after the settle may run, in wall-clock ms (it also
 * stops at UNTANGLE_MAX passes). Tests set Infinity for the same reason as the
 * settle: a 3 s cut gave a CI runner fewer passes than a desk machine, and
 * collar and dart measures landed either side of their bounds.
 */
export function setUntangleBudgetMs(ms: number): void {
  UNTANGLE_BUDGET = ms;
}
/** How long cloth that starts lifted is let fall, seconds, more. */
const DROP_TIME = 0.6;
/** An arrangement: after sewing, how long until points are pulled, how long the pull takes, how long they are held, seconds. */
const PULL_WAIT = 0.2, PULL_TIME = 1.2, PULL_HOLD = 0.4;
/** How far cloth keeps its middle from what it lies on: half its thickness and a little air. */
export const CLOTH_THICKNESS = 0.004;

/** Passes over the stretch constraints each substep (see substep). */
const STRETCH_PASSES = 3;
/** Position-only constraint passes before the first substep, so cut-vs-3D pre-strain does not become velocity. */
const SETTLE_PASSES = 15;
/** Untangling (clothUntangle): how far a contour moves a step, and how near a crossing is re-tested. */
const UNTANGLE_STEP = 0.0005;
const UNTANGLE_REACH = 0.05;
/** Untangling at the build: at most this many steps, the whole checked again every so many, stopping when global crossings stop falling for `UNTANGLE_STALL` steps. */
const UNTANGLE_MAX = 1500, UNTANGLE_CHECK = 25, UNTANGLE_STALL = 150;
/** And for no longer than this at the build, ms: what is left stays free of continuous collision, to come apart as it runs. */
let UNTANGLE_BUDGET = 3000;
/**
 * Continuous collision over this many substeps at a time (each stretch's end
 * is what is kept), and whatever is left before the cloth is drawn or read
 * (collidePending), so no state is shown that it has not passed. Read between looks, a
 * pleated skirt showed up to 16 crossings that the next look then undid.
 * (An unpressed pleated skirt once blew up at 8: its panels' unused shell
 * points, fixed and on no triangle, were taken for cloth and held impact
 * zones still; clothCcd now looks at cloth points only.)
 */
const CCD_EVERY = 8;

/**
 * Force square to a sheet, over dynamic pressure times area, with the flow at
 * `alpha` to its plane: smooth monotonic Kirchhoff/Hoerner normal force rising
 * linearly like a thin membrane at small angles and saturating smoothly to the
 * bluff-plate `cd * sin(alpha)` at 90 degrees without a negative-slope stall kink.
 * `cd` below a solid sheet's 1.2 is an open weave, and scales the whole curve.
 */
export function clothNormalCoefficient(alpha: number, cd: number): number {
  const s = Math.sin(Math.max(0, Math.min(Math.PI / 2, alpha)));
  // Smooth Hoerner/Rayleigh flat-plate normal coefficient: ~2*pi*alpha/(1 + ...)
  // monotonically rising from 0 to cd at 90 deg with zero negative slope.
  return cd * ((2.2 * s) / (1 + 1.2 * s));
}

export interface ClothEnv {
  gravity: [number, number, number];
  wind: [number, number, number];
  airDensity: number;
  /** Optional spatially varying gust wind sampler `(wx, wy, x, y, z, t) => [gx, gy, gz]`. */
  gustAt?: (wx: number, wy: number, x: number, y: number, z: number, timeSec: number) => [number, number, number];
  /** True when cloth aero audio is listening (keeps aero telemetry & snap/tie-impact events live on CPU). */
  needAeroTelemetry?: boolean;
  /** Garment seam/tie rip fragility in [0..1] from badly-madeness (0/undefined = off). */
  garmentFragility?: number;
  /** Deterministic seed for per-stitch strength scatter. */
  garmentSeed?: number;
  /** True when gravity varies per frame (e.g. Shake is active), bypassing cached-gravity WebGPU batches. */
  dynamicGravity?: boolean;
}

interface Piece {
  model: ClothModel;
  base: number; // first particle
}

interface SlenderWakeCylinder {
  ci: number;
  diam: number;
  axLocal: [number, number, number];
  bxLocal: [number, number, number];
  ax: number; ay: number; az: number;
  bx: number; by: number; bz: number;
}

export class ClothSim {
  readonly n: number;
  readonly x: Float64Array;
  private prev: Float64Array;
  private v: Float64Array;
  private w: Float64Array;
  private ext: Float64Array;
  private pieces: Piece[];
  private edges: Int32Array; private edgeRest: Float64Array; private edgeMin: Float64Array; private edgeAlpha: Float64Array; private edgeLambda: Float64Array;
  private elastics: Int32Array; private elasticFlat: Float64Array; private elasticRest: Float64Array; private elasticAlpha: Float64Array; private elasticLambda: Float64Array;
  private boards: BoardShapes;
  private grabbed = -1; private grabTo: number[] | null = null;
  private grabPatch: { p: number; origW: number; wt: number }[] = [];
  private bends: Int32Array; private bendWeights: Float64Array; private bendAlpha: Float64Array; private bendRest: Float64Array; private bendSign: Int8Array;
  /** Each bend's Lagrange multiplier over a substep's passes (XPBD), so passes converge on its compliance instead of each adding its own correction. */
  private bendLambda: Float64Array;
  private limits: Int32Array; private limitRest: Float64Array;
  /** While it settles: each particle's mirror image, where cloth starts the same either side (clothMirrorSim). */
  private mirrored: MirrorCloth | null = null;
  private stitches: Int32Array; private stitchGap: Float64Array; private stitchSew: Float64Array;
  /** Whether each stitch holds (a zip's pair, only where it is done up), and the gap a zip's pair is closing from (m, down to 0 at ZIP_CLOSE_SPEED). */
  private stitchOn: Uint8Array; private stitchClose: Float64Array;
  private stitchOverload: Uint8Array | null = null;
  /** Each cloth's own stitches, [from, to) in `stitches`; and the stitches of ties from one cloth to another, which come after them. */
  private pieceStitchFrom: Int32Array; private pieceStitchTo: Int32Array;
  private tieStitches: { k: number; from: number; to: number }[] = [];
  /**
   * Set by `carryCloths`: which particles were carried over as they were
   * (held still while the rest is sewn and settled unless `carryFree`), and
   * the clock and accumulator the carried cloth was at.
   */
  private carryHeld: Uint8Array | null = null;
  private carryFree: Uint8Array | null = null;
  private carryPiece: Uint8Array | null = null;
  private carryStitch: Uint8Array | null = null;
  /** Which cloths a settle after carrying (carryCloths) needs: what moves, and what it can meet. */
  private carryInvolved: boolean[] | null = null;
  /** The lookups the colliders and ties were last posed from (setPoses), to pose a sim of some of this cloth alike. */
  private posedBy: [(body: string) => THREE.Matrix4 | null, (geom: number) => THREE.Matrix4 | null] | null = null;
  private carryClock = 0; private carryAccumulator = 0;
  /** Each zip: its cloth, its trim, its pairs' stitches and places up the run (0-1), its length (m), how far it is done up and where its slider is being moved to. */
  private zips: { cloth: string; trim: number; stitch: Int32Array; at: Float64Array; length: number; fastened: number; want: number; selfFastened: number }[] = [];
  private zipStitchStart = 0;
  private zipGrabbed = -1;
  private rodLinks: Int32Array; private rodLinkRest: Float64Array; private rodBends: Int32Array; private rodBendRest: Float64Array; private rodBendAlpha: Float64Array; private rodBendLambda: Float64Array; private rodBendDir: Float64Array;
  private tackP: Int32Array; private tackA: Int32Array; private tackB: Int32Array; private tackC: Int32Array;
  private tackW0: Float64Array; private tackW1: Float64Array; private tackW2: Float64Array; private tackOff: Float64Array; private tackLift: Uint8Array;
  private tackSewGap: Float64Array | null = null;
  private tackSewEnd: Float64Array | null = null;
  private activeTackMask: Uint8Array | null = null;
  private dampRate: Float64Array;
  private invHDampFine: Float64Array;
  private invHDampPresew: Float64Array;
  private ties: { name: string; p: number; body: string | null; anchor: number[] | null; anchorWorld: number[] | null; from: number[]; sew: number; lambda: number; broken?: boolean }[];
  private tris: Int32Array; private triCd: Float64Array; private triPiece: Int32Array;
  private edgePiece: Int32Array; private edgePrevLen: Float64Array;
  private bendPiece: Int32Array; private bendPrevC: Float64Array; private bendCurC: Float64Array;
  private wakeCylinders: SlenderWakeCylinder[] = [];
  private pieceFlatArea: Float64Array;
  private pieceChord: Float64Array;
  private pieceAccForceSum: Float64Array;
  private pieceAccRelSpeedAreaSum: Float64Array;
  private pieceAccAlphaAreaSum: Float64Array;
  private pieceAccAreaSum: Float64Array;
  private pieceAccTipMax: Float64Array;
  private pieceAccBendRateSum: Float64Array;
  private pieceAccBendCount: Int32Array;
  private pieceAccStrainRateSum: Float64Array;
  private pieceAccStrainCount: Int32Array;
  private pieceSubstepsCounted: Int32Array;
  private witnessParticles: Int32Array;
  private witnessPiece: Int32Array;
  private witnessEffMass: Float64Array;
  private witnessTris: Int32Array;
  private witnessTriOffsets: Int32Array;
  private witnessEdges: Int32Array;
  private witnessEdgeOffsets: Int32Array;
  private witnessPrevVNorm: Float64Array;
  private witnessPrevSpeedSq: Float64Array;
  private witnessPrevTension: Float64Array;
  private witnessPrevRelSpeed: Float64Array;
  private witnessLastSnapTime: Float64Array;
  private witnessInit: Uint8Array;
  private snapSeqCounter = 0;
  private pendingSnaps: AeroSnapEvent[] = [];
  private tiePrevLambda: Float64Array;
  private tieFastLambda: Float64Array;
  private tieAvgLambda: Float64Array;
  private tieMinLambdaWindow: Float64Array;
  private tieLastImpactTime: Float64Array;
  private tieInit: Uint8Array;
  private pendingTieImpacts: ClothTieImpactEvent[] = [];
  private floatUntil: Float64Array;
  private maxFloatUntil = 0;
  private colliders: Collider[];
  private contactN: Float64Array; private contactPush: Float64Array; private contactMu: Float64Array; private contactHeld: Float64Array; private contactDisp: Float64Array;
  private world: THREE.Matrix4[]; private inv: THREE.Matrix4[];
  private prevWorld: THREE.Matrix4[]; private worldInit: Uint8Array;
  private substepMoveScale = 1;
  private worldBox: Float64Array;
  private poseCorner = new THREE.Vector3();
  private posePoint = new THREE.Vector3();
  private poseIdentity = new THREE.Matrix4();
  private hitScratch: ContactOut = { d: 0, nx: 0, ny: 0, nz: 0 };
  private layers: LayerContacts;
  private self: SelfContacts;
  private layerTick = 0;
  /**
   * How far each particle can move before it could reach a body, from its
   * nearest at the last look; until it has, it is not looked at again. Most
   * of a garment hangs clear of the form most of the time.
   */
  private clearBudget: Float64Array;
  private nearest: Float64Array;
  private skip: Uint8Array;
  private activeCollideIdx: Int32Array;
  /**
   * Per particle and collider, the distance it read last, where the particle
   * was, and the collider's pose then (colGen; -1 none): a point that cannot
   * have come within the margin since (the distance changes no faster than
   * colLip per metre) is not asked again in a pass that only pushes. Null
   * where the table would be too large.
   */
  private colD: Float64Array | null = null;
  private colP: Float64Array | null = null;
  private colAt: Int32Array | null = null;
  private colGen: Int32Array;
  private colLip: Float64Array;
  private accumulator = 0;
  /** Cloth against cloth along each stretch of substeps (clothCcd): where the stretch began, and how many substeps it is. */
  private ccd: ClothCcd | null = null;
  private ccdFrom: Float64Array | null = null;
  private ccdBefore: Float64Array;
  private ccdSince = 0;
  /** What continuous collision has done since the build: checks, pairs met, rounds of pushing, checks that needed impact zones, and that fell back to holding. */
  ccdTotals = { calls: 0, met: 0, pushes: 0, zoneCalls: 0, zonePoints: 0, frozen: 0 };
  time = 0;
  /** The arrays the solver's loops run over (clothKernels), and each collider's pose and friction as they read them. */
  private ks: ConstraintArrays & ContactArrays;
  private air: AirArrays;
  private poseInv: Float64Array; private poseWorld: Float64Array; private posePrev: Float64Array; private colMu: Float64Array;
  /** A stretch pass's constraints: all of them, or one share per thread (null: one island, nothing to share). */
  private passPlan: PassPlan;
  private islandShares: PassPlan[] | null = null;
  /** Graph-coloured constraints for single-island CPU parallelization on helper threads. */
  private colouredData: ColouredData | null = null;
  /** Where the constraint passes run (clothBackend). */
  private backend: ClothSolveBackend;
  /** The helper threads, once they hold this cloth (clothPool). */
  private pool: ClothPool | null = null;
  /** Fewest points in contact worth splitting over the helpers (a share costs about a microsecond to hand out). */
  static splitFrom = 512;
  private poolTried = false;
  /** Optional WebGPU solver runner (used during interactive playback when an adapter is available). */
  private gpuRunner: ClothGpuRunner | null = null;
  private gpuTried = false;
  private gpuStepsPending = 0;
  private gpuCcdPending = false;
  private kinematicBend: KinematicBendPlan | null = null;
  private kinematicBendDone = false;

  constructor(models: ClothModel[], colliders: Collider[], kinematicBend: KinematicBendPlan | null = null) {
    this.kinematicBend = kinematicBend;
    this.pieces = [];
    let n = 0;
    for (const m of models) { this.pieces.push({ model: m, base: n }); n += m.x0.length / 3; }
    this.n = n;
    // In shared memory if helper threads may run its loops (clothPool).
    const share = clothPoolWanted();
    const sh = <T extends Float64Array | Int32Array | Int8Array | Uint8Array>(a: T): T => (share ? shareArray(a) : a);
    this.x = sh(new Float64Array(3 * n)); this.prev = sh(new Float64Array(3 * n)); this.v = sh(new Float64Array(3 * n));
    this.w = sh(new Float64Array(n)); this.ext = sh(new Float64Array(3 * n)); this.floatUntil = new Float64Array(n);
    this.dampRate = new Float64Array(n);
    this.invHDampFine = new Float64Array(n);
    this.invHDampPresew = new Float64Array(n);
    const E: number[] = [], ER: number[] = [], EM: number[] = [], EA: number[] = [], EP: number[] = [];
    const B: number[] = [], BR: number[] = [], BA: number[] = [], BC: number[] = [], BS: (number | undefined)[] = [], BP: number[] = [];
    const EL: number[] = [], ELF: number[] = [], ELR: number[] = [], ELA: number[] = [];
    const RL: number[] = [], RLR: number[] = [], RB: number[] = [], RBR: number[] = [], RBA: number[] = [];
    const S: number[] = [], SS: number[] = [], T: number[] = [], TC: number[] = [], TP: number[] = [], LP: number[] = [], LR: number[] = [];
    const tacksList: { p: number; a: number; b: number; c: number; w0: number; w1: number; w2: number; offset: number; lift: boolean; laidOut: boolean; sewTime: number }[] = [];
    this.ties = [];
    const nPieces = this.pieces.length;
    this.pieceStitchFrom = new Int32Array(nPieces); this.pieceStitchTo = new Int32Array(nPieces);
    this.pieceFlatArea = new Float64Array(nPieces);
    this.pieceChord = sh(new Float64Array(nPieces));
    this.pieceAccForceSum = sh(new Float64Array(nPieces));
    this.pieceAccRelSpeedAreaSum = sh(new Float64Array(nPieces));
    this.pieceAccAlphaAreaSum = sh(new Float64Array(nPieces));
    this.pieceAccAreaSum = sh(new Float64Array(nPieces));
    this.pieceAccTipMax = sh(new Float64Array(nPieces));
    this.pieceAccBendRateSum = new Float64Array(nPieces);
    this.pieceAccBendCount = new Int32Array(nPieces);
    this.pieceAccStrainRateSum = new Float64Array(nPieces);
    this.pieceAccStrainCount = new Int32Array(nPieces);
    this.pieceSubstepsCounted = new Int32Array(nPieces);

    for (let pi = 0; pi < nPieces; pi++) {
      const { model: m, base } = this.pieces[pi];
      this.x.set(m.x0, 3 * base);
      this.w.set(m.invMass, base);
      const mat = m.material;
      const nvPiece = m.x0.length / 3;
      const baseDamp = mat.damping ?? 0.2;
      const pDamp = m.particleDamping;
      for (let lv = 0; lv < nvPiece; lv++) {
        const rawRate = Math.max(0, 5 * (pDamp ? pDamp[lv] : baseDamp));
        const rate = Math.abs(rawRate - 1) < 1e-12 ? 1 : rawRate;
        const gi = base + lv;
        this.dampRate[gi] = rate;
        this.invHDampFine[gi] = Math.exp(-rate * CLOTH_SUBSTEP) / CLOTH_SUBSTEP;
        this.invHDampPresew[gi] = Math.exp(-rate * PRESEW_STEP) / PRESEW_STEP;
      }
      // Stretch: an edge's compliance is the inverse of the sheet's stiffness
      // (E t, N/m). Bending: the sheet's flexural rigidity (N m).
      const stretchAlpha = 1 / Math.max(1, mat.young * mat.thickness);
      const bendK = clothBendRigidity(mat);
      for (let k = 0; k < m.edges.length; k += 2) {
        const rest = m.edgeRest[k / 2];
        E.push(base + m.edges[k], base + m.edges[k + 1]);
        ER.push(rest);
        EM.push(m.edgeMin ? m.edgeMin[k / 2] : rest);
        EA.push(stretchAlpha / (m.edgeStiffness?.[k / 2] ?? 1));
        EP.push(pi);
      }
      if (m.elastics && m.elasticRest && m.elasticAlpha) {
        for (let k = 0; k < m.elastics.length; k += 2) {
          EL.push(base + m.elastics[k], base + m.elastics[k + 1]);
          ELF.push(m.elasticFlat ? m.elasticFlat[k / 2] : m.elasticRest[k / 2]);
          ELR.push(m.elasticRest[k / 2]);
          ELA.push(m.elasticAlpha[k / 2]);
        }
      }
      if (m.rods) {
        for (let k = 0; k < m.rods.links.length; k++) RL.push(base + m.rods.links[k]);
        for (const v of m.rods.linkRest) RLR.push(v);
        for (let k = 0; k < m.rods.bends.length; k++) RB.push(base + m.rods.bends[k]);
        for (const v of m.rods.bendRest) RBR.push(v);
        for (const v of m.rods.bendAlpha) RBA.push(v);
      }
      if (m.tacks) {
        for (const tk of m.tacks) {
          tacksList.push({
            p: base + tk.particle,
            a: base + tk.tri[0],
            b: base + tk.tri[1],
            c: base + tk.tri[2],
            w0: tk.bary[0],
            w1: tk.bary[1],
            w2: tk.bary[2],
            offset: tk.offset,
            lift: Boolean(tk.lift),
            laidOut: Boolean(m.laidOut),
            sewTime: m.sewTime,
          });
        }
      }
      // Dihedral bending energy (3 B L^2 / A) * (theta - theta0)^2 / 2 over a
      // stencil of area A and shared edge length L, so XPBD compliance A / (3 B L^2)
      // matches isometric quadratic bending (3 B / A) |sum K_i x_i|^2 / 2 identically at small angles.
      for (let k = 0; k < m.bends.length; k++) { B.push(base + m.bends[k]); BR.push(m.bendWeights[k]); }
      m.bendArea.forEach((A, k) => {
        const q0 = m.bends[4 * k], q1 = m.bends[4 * k + 1];
        const edgeL = m.bendEdgeLen ? m.bendEdgeLen[k] : Math.hypot(
          m.x0[3 * q1] - m.x0[3 * q0],
          m.x0[3 * q1 + 1] - m.x0[3 * q0 + 1],
          m.x0[3 * q1 + 2] - m.x0[3 * q0 + 2],
        );
        const l2 = Math.max(1e-12, edgeL * edgeL);
        BA.push(A / (3 * l2 * Math.max(1e-12, bendK * (m.bendStiffness?.[k] ?? 1))));
        BP.push(pi);
      });
      // Not spread: a gown has more stencils than a worker's stack has room for arguments.
      for (let k = 0; k < m.bendRest.length; k++) {
        BC.push(m.bendRest[k]);
        BS.push(m.bendSign ? m.bendSign[k] : undefined);
      }
      for (let k = 0; k < m.limits.length; k += 2) { LP.push(base + m.limits[k], base + m.limits[k + 1]); LR.push(m.limitRest[k / 2]); }
      this.pieceStitchFrom[pi] = S.length / 2;
      for (let k = 0; k < m.stitches.length; k += 2) {
        S.push(base + m.stitches[k], base + m.stitches[k + 1]);
        SS.push(m.stitchSew ? m.stitchSew[k / 2] : m.sewTime);
      }
      this.pieceStitchTo[pi] = S.length / 2;
      let flatArea = 0;
      let minX0 = Infinity, maxX0 = -Infinity, minY0 = Infinity, maxY0 = -Infinity, minZ0 = Infinity, maxZ0 = -Infinity;
      for (let vp = 0; vp < m.x0.length; vp += 3) {
        const px = m.x0[vp], py = m.x0[vp + 1], pz = m.x0[vp + 2];
        if (px < minX0) minX0 = px; if (px > maxX0) maxX0 = px;
        if (py < minY0) minY0 = py; if (py > maxY0) maxY0 = py;
        if (pz < minZ0) minZ0 = pz; if (pz > maxZ0) maxZ0 = pz;
      }
      for (let k = 0; k < m.tris.length; k += 3) {
        const ia = m.tris[k], ib = m.tris[k + 1], ic = m.tris[k + 2];
        T.push(base + ia, base + ib, base + ic);
        TC.push(mat.windCd);
        TP.push(pi);
        const ux = m.x0[3 * ib] - m.x0[3 * ia], uy = m.x0[3 * ib + 1] - m.x0[3 * ia + 1], uz = m.x0[3 * ib + 2] - m.x0[3 * ia + 2];
        const vx = m.x0[3 * ic] - m.x0[3 * ia], vy = m.x0[3 * ic + 1] - m.x0[3 * ia + 1], vz = m.x0[3 * ic + 2] - m.x0[3 * ia + 2];
        flatArea += 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
      }
      this.pieceFlatArea[pi] = Math.max(1e-5, flatArea);
      const spanHoriz = Math.hypot(maxX0 - minX0, maxY0 - minY0);
      const spanMax = Math.max(spanHoriz, maxZ0 - minZ0);
      this.pieceChord[pi] = Math.max(0.04, spanHoriz > 0.05 ? spanHoriz : Math.sqrt(Math.max(1e-4, flatArea)) || spanMax);
      for (const t of m.ties) if (!t.cloth) this.ties.push({ name: t.name, p: base + t.particle, body: t.body, anchor: t.anchor, anchorWorld: null, from: [], sew: m.sewTime, lambda: 0 });
      // Held weightless while its stitches close, as garment CAD sews: falling
      // meanwhile would drop the pieces before they meet.
      const hasClosingStitches = m.stitches.length > 0 && (!m.stitchSew || m.stitchSew.some((st) => st > 0));
      if (hasClosingStitches) {
        this.floatUntil.fill(m.sewTime, base, base + m.x0.length / 3);
        if (m.sewTime > this.maxFloatUntil) this.maxFloatUntil = m.sewTime;
      }
    }
    const nTacks = tacksList.length;
    this.tackP = new Int32Array(nTacks); this.tackA = new Int32Array(nTacks); this.tackB = new Int32Array(nTacks); this.tackC = new Int32Array(nTacks);
    this.tackW0 = new Float64Array(nTacks); this.tackW1 = new Float64Array(nTacks); this.tackW2 = new Float64Array(nTacks);
    this.tackOff = new Float64Array(nTacks); this.tackLift = new Uint8Array(nTacks);
    let anyDeferredTack = false;
    const deferredGap = new Float64Array(nTacks), deferredEnd = new Float64Array(nTacks);
    for (let i = 0; i < nTacks; i++) {
      const tk = tacksList[i];
      this.tackP[i] = tk.p; this.tackA[i] = tk.a; this.tackB[i] = tk.b; this.tackC[i] = tk.c;
      this.tackW0[i] = tk.w0; this.tackW1[i] = tk.w1; this.tackW2[i] = tk.w2;
      this.tackOff[i] = tk.offset; this.tackLift[i] = tk.lift ? 1 : 0;
      if (tk.laidOut && tk.sewTime > 0) {
        const ia = 3 * tk.a, ib = 3 * tk.b, ic = 3 * tk.c, ip = 3 * tk.p;
        const ux = this.x[ib] - this.x[ia], uy = this.x[ib + 1] - this.x[ia + 1], uz = this.x[ib + 2] - this.x[ia + 2];
        const vx = this.x[ic] - this.x[ia], vy = this.x[ic + 1] - this.x[ia + 1], vz = this.x[ic + 2] - this.x[ia + 2];
        let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const nl = Math.hypot(nx, ny, nz);
        if (nl > 1e-12) { nx /= nl; ny /= nl; nz /= nl; }
        const tx = tk.w0 * this.x[ia] + tk.w1 * this.x[ib] + tk.w2 * this.x[ic] + nx * tk.offset;
        const ty = tk.w0 * this.x[ia + 1] + tk.w1 * this.x[ib + 1] + tk.w2 * this.x[ic + 1] + ny * tk.offset;
        const tz = tk.w0 * this.x[ia + 2] + tk.w1 * this.x[ib + 2] + tk.w2 * this.x[ic + 2] + nz * tk.offset;
        const d0 = Math.hypot(this.x[ip] - tx, this.x[ip + 1] - ty, this.x[ip + 2] - tz);
        if (d0 > 0.015) {
          anyDeferredTack = true;
          deferredGap[i] = d0;
          deferredEnd[i] = tk.sewTime;
        }
      }
    }
    if (anyDeferredTack) {
      this.tackSewGap = deferredGap;
      this.tackSewEnd = deferredEnd;
      const mask = new Uint8Array(n).fill(1);
      for (let i = 0; i < nTacks; i++) if (deferredEnd[i] > 0) mask[this.tackP[i]] = 0;
      this.activeTackMask = mask;
    }
    // Ties to another cloth: either matched along a named line (`toLine`) by arc-length
    // correspondence, or sewn to its nearest point where the two start, closing over sewTime.
    for (const [pi, { model: m, base }] of this.pieces.entries()) {
      const lineGroups = new Map<string, ClothTieSpec[]>();
      for (const t of m.ties) {
        if (!t.cloth) continue;
        if (t.toLine !== undefined) {
          const gk = t.lineGroup ?? `${t.cloth}|${t.toLine}`;
          const grp = lineGroups.get(gk);
          if (grp) grp.push(t); else lineGroups.set(gk, [t]);
          continue;
        }
        const target = this.pieces.find((q) => q.model.name === t.cloth);
        if (!target) continue;
        const i = 3 * (base + t.particle);
        let best = -1, bd = Infinity;
        for (let j = 0; j < target.model.invMass.length; j++) {
          const k = 3 * (target.base + j);
          const d = (this.x[k] - this.x[i]) ** 2 + (this.x[k + 1] - this.x[i + 1]) ** 2 + (this.x[k + 2] - this.x[i + 2]) ** 2;
          if (d < bd && target.model.invMass[j] > 0) { bd = d; best = j; }
        }
        if (best >= 0) { this.tieStitches.push({ k: S.length / 2, from: pi, to: this.pieces.indexOf(target) }); S.push(base + t.particle, target.base + best); SS.push(m.sewTime); }
      }
      for (const srcGroup of lineGroups.values()) {
        const head = srcGroup[0];
        const targetIdx = this.pieces.findIndex((q) => q.model.name === head.cloth);
        if (targetIdx < 0) continue;
        const target = this.pieces[targetIdx];
        const targetLines = target.model.lines;
        if (!targetLines?.length) {
          this.warnings.push(`${m.name}: tie toLine '${head.toLine}' cannot bind to '${target.model.name}' (target cloth has no named lines).`);
          continue;
        }
        const targetRuns = chainLineRuns(targetLines, head.toLine!);
        if (!targetRuns.length) {
          const available = [...new Set(targetLines.map((l) => l.name))].sort().join(', ');
          this.warnings.push(`${m.name}: tie toLine '${head.toLine}' names no line of '${target.model.name}' (its lines: ${available}).`);
          continue;
        }
        // When `toLine` matches multiple runs (e.g. `cuff` -> `cuffL`, `cuffR`), pick the run nearest the source centroid.
        let bestRun = targetRuns[0];
        if (targetRuns.length > 1) {
          let sx = 0, sy = 0, sz = 0;
          for (const t of srcGroup) { const o = 3 * (base + t.particle); sx += this.x[o]; sy += this.x[o + 1]; sz += this.x[o + 2]; }
          sx /= srcGroup.length; sy /= srcGroup.length; sz /= srcGroup.length;
          let bestDist = Infinity;
          for (const tr of targetRuns) {
            let tx = 0, ty = 0, tz = 0;
            for (const p of tr.run) { const o = 3 * (target.base + p); tx += this.x[o]; ty += this.x[o + 1]; tz += this.x[o + 2]; }
            tx /= tr.run.length; ty /= tr.run.length; tz /= tr.run.length;
            const d = (tx - sx) ** 2 + (ty - sy) ** 2 + (tz - sz) ** 2;
            if (d < bestDist) { bestDist = d; bestRun = tr; }
          }
        }
        const targetPos = (p: number): [number, number, number] => {
          const o = 3 * (target.base + p);
          return [this.x[o], this.x[o + 1], this.x[o + 2]];
        };
        const tgtSamples = sampleLineRun(bestRun.run, bestRun.closed, targetPos, head.toSpan).filter((s) => target.model.invMass[s.particle] > 0);
        if (!tgtSamples.length) continue;
        const srcClosed = !!head.lineClosed;
        const tgtClosed = bestRun.closed && (!head.toSpan || (head.toSpan[1] - head.toSpan[0] >= 1 - 1e-9));
        const bothClosed = srcClosed && tgtClosed;
        const fracDist = (a: number, b: number) => {
          const d = Math.abs(a - b);
          return bothClosed ? Math.min(d, 1 - d) : d;
        };
        const mapU = (u: number, rev: boolean) => (rev ? (bothClosed ? ((1 - u) % 1 + 1) % 1 : 1 - u) : u);
        const closestTgt = (u: number) => {
          let best = tgtSamples[0], bd = Infinity;
          for (const s of tgtSamples) { const d = fracDist(s.u, u); if (d < bd) { bd = d; best = s; } }
          return best;
        };
        const distCost = (rev: boolean) => {
          let sum = 0;
          for (const t of srcGroup) {
            const hit = closestTgt(mapU(t.lineFraction ?? 0, rev));
            const i = 3 * (base + t.particle), k = 3 * (target.base + hit.particle);
            sum += (this.x[k] - this.x[i]) ** 2 + (this.x[k + 1] - this.x[i + 1]) ** 2 + (this.x[k + 2] - this.x[i + 2]) ** 2;
          }
          return sum;
        };
        const rev = head.reverse !== undefined ? head.reverse : distCost(true) < distCost(false);
        // 1-to-1 monotonic pairing by arc-length fraction (as pairChains in clothMesh.ts):
        // avoids 2-to-1 stitches that fight inextensible cloth edges along the seam.
        const srcOrd = srcGroup.map((t) => ({ p: base + t.particle, u: t.lineFraction ?? 0 })).sort((a, b) => a.u - b.u);
        const tgtOrd = tgtSamples.map((s) => ({ p: target.base + s.particle, u: mapU(s.u, rev) })).sort((a, b) => a.u - b.u);
        const [longSide, shortSide, swap] = srcOrd.length >= tgtOrd.length ? [srcOrd, tgtOrd, false] : [tgtOrd, srcOrd, true];
        let from = 0;
        for (let k = 0; k < shortSide.length; k++) {
          const r = shortSide[k];
          const last = longSide.length - (shortSide.length - k);
          let best = from;
          for (let i = from; i <= last; i++) {
            if (fracDist(longSide[i].u, r.u) < fracDist(longSide[best].u, r.u)) best = i;
          }
          from = best + 1;
          const pa = swap ? r.p : longSide[best].p;
          const pb = swap ? longSide[best].p : r.p;
          this.tieStitches.push({ k: S.length / 2, from: pi, to: targetIdx });
          S.push(pa, pb);
          SS.push(m.sewTime);
        }
      }
    }
    // Zips: every pair along each, held only where it is done up.
    this.zipStitchStart = S.length / 2;
    for (const { model: m, base } of this.pieces) for (const z of m.zips ?? []) {
      const first = S.length / 2, count = z.at.length;
      let length = 0;
      for (let k = 0; k < count; k++) {
        S.push(base + z.pairs[2 * k], base + z.pairs[2 * k + 1]); SS.push(z.sew[k]);
        if (k) {
          const a = 3 * (base + z.pairs[2 * k]), b = 3 * (base + z.pairs[2 * k - 2]);
          length += Math.hypot(this.x[a] - this.x[b], this.x[a + 1] - this.x[b + 1], this.x[a + 2] - this.x[b + 2]);
        }
      }
      this.zips.push({ cloth: m.name, trim: z.trim, stitch: Int32Array.from({ length: count }, (_, k) => first + k), at: Float64Array.from(z.at), length, fastened: z.fastened, want: z.fastened, selfFastened: z.fastened });
    }
    this.edges = Int32Array.from(E); this.edgeRest = Float64Array.from(ER); this.edgeMin = Float64Array.from(EM); this.edgeAlpha = Float64Array.from(EA); this.edgeLambda = new Float64Array(ER.length);
    this.edgePiece = Int32Array.from(EP); this.edgePrevLen = Float64Array.from(ER);
    this.rodLinks = Int32Array.from(RL); this.rodLinkRest = Float64Array.from(RLR); this.rodBends = Int32Array.from(RB); this.rodBendRest = Float64Array.from(RBR); this.rodBendAlpha = Float64Array.from(RBA); this.rodBendLambda = new Float64Array(RBR.length);
    this.rodBendDir = new Float64Array(3 * RBR.length);
    for (let k = 0; k < RBR.length; k++) {
      if (RBR[k] <= 1e-9) continue;
      const ia = 3 * this.rodBends[3 * k], ib = 3 * this.rodBends[3 * k + 1], ic = 3 * this.rodBends[3 * k + 2];
      const vx = this.x[ia] + this.x[ic] - 2 * this.x[ib], vy = this.x[ia + 1] + this.x[ic + 1] - 2 * this.x[ib + 1], vz = this.x[ia + 2] + this.x[ic + 2] - 2 * this.x[ib + 2];
      const l = Math.hypot(vx, vy, vz);
      if (l > 1e-12) { this.rodBendDir[3 * k] = vx / l; this.rodBendDir[3 * k + 1] = vy / l; this.rodBendDir[3 * k + 2] = vz / l; }
    }
    this.elastics = Int32Array.from(EL); this.elasticFlat = Float64Array.from(ELF); this.elasticRest = Float64Array.from(ELR); this.elasticAlpha = Float64Array.from(ELA); this.elasticLambda = new Float64Array(ELR.length);
    this.bends = Int32Array.from(B); this.bendWeights = Float64Array.from(BR); this.bendAlpha = Float64Array.from(BA); this.bendRest = Float64Array.from(BC); this.bendLambda = new Float64Array(BA.length);
    this.bendPiece = Int32Array.from(BP);
    this.bendPrevC = Float64Array.from(BC); this.bendCurC = Float64Array.from(BC);
    this.bendSign = new Int8Array(BA.length);
    for (let s = 0; s < BA.length; s++) {
      if (Math.abs(this.bendRest[s]) <= 1e-9) continue;
      this.bendSign[s] = BS[s] !== undefined ? BS[s]! : (this.bendRest[s] >= 0 ? 1 : -1);
    }
    this.limits = Int32Array.from(LP); this.limitRest = Float64Array.from(LR);
    this.stitches = Int32Array.from(S); this.stitchSew = Float64Array.from(SS); this.stitchGap = new Float64Array(S.length / 2);
    this.stitchOn = new Uint8Array(S.length / 2).fill(1); this.stitchClose = new Float64Array(S.length / 2);
    for (const z of this.zips) z.stitch.forEach((k, j) => { this.stitchOn[k] = z.at[j] <= z.fastened + 1e-9 ? 1 : 0; });
    this.tris = sh(Int32Array.from(T)); this.triCd = sh(Float64Array.from(TC)); this.triPiece = sh(Int32Array.from(TP));
    this.colliders = colliders;
    this.wakeCylinders = [];
    for (let ci = 0; ci < colliders.length; ci++) {
      const sh = colliders[ci].shape;
      if (sh.kind !== 'cylinder' && sh.kind !== 'capsule') continue;
      const diam = 2 * sh.r;
      if (diam < 0.01 || diam > 0.25) continue;
      const lenAxis = Math.hypot(sh.b[0] - sh.a[0], sh.b[1] - sh.a[1], sh.b[2] - sh.a[2]);
      const fullLen = sh.kind === 'capsule' ? lenAxis + diam : lenAxis;
      if (fullLen / diam < 5) continue;
      this.wakeCylinders.push({
        ci,
        diam,
        axLocal: [sh.a[0], sh.a[1], sh.a[2]],
        bxLocal: [sh.b[0], sh.b[1], sh.b[2]],
        ax: sh.a[0], ay: sh.a[1], az: sh.a[2],
        bx: sh.b[0], by: sh.b[1], bz: sh.b[2],
      });
    }
    if (share) {
      this.edges = sh(this.edges); this.edgeRest = sh(this.edgeRest); this.edgeMin = sh(this.edgeMin); this.edgeAlpha = sh(this.edgeAlpha); this.edgeLambda = sh(this.edgeLambda);
      this.elastics = sh(this.elastics); this.elasticFlat = sh(this.elasticFlat); this.elasticRest = sh(this.elasticRest); this.elasticAlpha = sh(this.elasticAlpha); this.elasticLambda = sh(this.elasticLambda);
      this.limits = sh(this.limits); this.limitRest = sh(this.limitRest);
      this.rodLinks = sh(this.rodLinks); this.rodLinkRest = sh(this.rodLinkRest);
      this.rodBends = sh(this.rodBends); this.rodBendRest = sh(this.rodBendRest); this.rodBendAlpha = sh(this.rodBendAlpha); this.rodBendLambda = sh(this.rodBendLambda); this.rodBendDir = sh(this.rodBendDir);
      this.bends = sh(this.bends); this.bendWeights = sh(this.bendWeights); this.bendAlpha = sh(this.bendAlpha); this.bendRest = sh(this.bendRest); this.bendSign = sh(this.bendSign); this.bendLambda = sh(this.bendLambda); this.bendCurC = sh(this.bendCurC);
    }
    this.contactN = sh(new Float64Array(3 * n)); this.contactPush = sh(new Float64Array(n)); this.contactMu = sh(new Float64Array(n)); this.contactHeld = new Float64Array(n); this.contactDisp = sh(new Float64Array(3 * n));
    this.world = colliders.map(() => new THREE.Matrix4());
    this.prevWorld = colliders.map(() => new THREE.Matrix4());
    this.worldInit = sh(new Uint8Array(colliders.length));
    this.inv = colliders.map(() => new THREE.Matrix4());
    this.worldBox = sh(new Float64Array(6 * colliders.length));
    this.ccdBefore = new Float64Array(3 * n);
    this.layers = new LayerContacts(this.pieces, this.w, share ? shareArray : undefined);
    this.layers.split = this.layerSplit;
    this.self = new SelfContacts(this.pieces, this.w, this.activeSelfLinks(), this.x, share ? shareArray : undefined);
    this.self.split = this.selfSplit;
    this.self.search = this.selfSearch;
    this.self.hashSplit = this.hashSplit;
    this.layers.hashSplit = this.hashSplit;
    const boards: Board[] = [];
    for (const pc of this.pieces) for (const b of pc.model.boards ?? []) boards.push({ ...b, particles: b.particles.map((q) => pc.base + q) });
    this.boards = new BoardShapes(boards, this.n);
    this.boards.seams(this.tackP, this.tackA, this.tackB, this.tackC, this.tackW0, this.tackW1, this.tackW2);
    this.clearBudget = new Float64Array(n); this.nearest = sh(new Float64Array(n)); this.skip = new Uint8Array(n); this.activeCollideIdx = sh(new Int32Array(n));
    this.colGen = sh(new Int32Array(colliders.length));
    this.colLip = sh(Float64Array.from(colliders, (c) => colliderLipschitz(c)));
    if (n * colliders.length <= 4_000_000) {
      this.colD = sh(new Float64Array(n * colliders.length));
      this.colP = sh(new Float64Array(3 * n * colliders.length));
      this.colAt = sh(new Int32Array(n * colliders.length).fill(-1));
    }
    this.poseInv = sh(new Float64Array(16 * colliders.length)); this.poseWorld = sh(new Float64Array(16 * colliders.length)); this.posePrev = sh(new Float64Array(16 * colliders.length));
    this.colMu = sh(Float64Array.from(colliders, (c) => c.friction));
    this.tiePrevLambda = new Float64Array(this.ties.length);
    this.tieFastLambda = new Float64Array(this.ties.length);
    this.tieAvgLambda = new Float64Array(this.ties.length);
    this.tieMinLambdaWindow = new Float64Array(this.ties.length);
    this.tieLastImpactTime = new Float64Array(this.ties.length).fill(-1);
    this.tieInit = new Uint8Array(this.ties.length);
    this.witnessParticles = new Int32Array(0);
    this.witnessPiece = new Int32Array(0);
    this.witnessEffMass = new Float64Array(0);
    this.witnessTris = new Int32Array(0);
    this.witnessTriOffsets = new Int32Array(1);
    this.witnessEdges = new Int32Array(0);
    this.witnessEdgeOffsets = new Int32Array(1);
    this.witnessPrevVNorm = new Float64Array(0);
    this.witnessPrevSpeedSq = new Float64Array(0);
    this.witnessPrevTension = new Float64Array(0);
    this.witnessPrevRelSpeed = new Float64Array(0);
    this.witnessLastSnapTime = new Float64Array(0);
    this.witnessInit = new Uint8Array(0);
    this.initAeroWitnesses();
    this.prev.set(this.x);
    this.aim();
    this.ks = {
      x: this.x, w: this.w,
      edges: this.edges, edgeRest: this.edgeRest, edgeMin: this.edgeMin, edgeAlpha: this.edgeAlpha, edgeLambda: this.edgeLambda,
      elastics: this.elastics, elasticFlat: this.elasticFlat, elasticRest: this.elasticRest, elasticAlpha: this.elasticAlpha, elasticLambda: this.elasticLambda,
      limits: this.limits, limitRest: this.limitRest,
      rodLinks: this.rodLinks, rodLinkRest: this.rodLinkRest,
      rodBends: this.rodBends, rodBendRest: this.rodBendRest, rodBendAlpha: this.rodBendAlpha, rodBendLambda: this.rodBendLambda, rodBendDir: this.rodBendDir,
      bends: this.bends, bendWeights: this.bendWeights, bendAlpha: this.bendAlpha, bendRest: this.bendRest, bendSign: this.bendSign, bendLambda: this.bendLambda, bendCurC: this.bendCurC,
      prev: this.prev, nearest: this.nearest, activeIdx: this.activeCollideIdx,
      contactN: this.contactN, contactDisp: this.contactDisp, contactPush: this.contactPush, contactMu: this.contactMu,
      colD: this.colD, colP: this.colP, colAt: this.colAt, colLip: this.colLip, colGen: this.colGen, colMu: this.colMu,
      worldBox: this.worldBox, worldInit: this.worldInit,
      poseInv: this.poseInv, poseWorld: this.poseWorld, posePrev: this.posePrev,
      colliders,
    };
    this.air = {
      x: this.x, v: this.v, w: this.w, ext: this.ext, tris: this.tris, triCd: this.triCd, triPiece: this.triPiece, pieceChord: this.pieceChord, worldInit: this.worldInit,
      pieceAccForceSum: this.pieceAccForceSum, pieceAccRelSpeedAreaSum: this.pieceAccRelSpeedAreaSum, pieceAccAlphaAreaSum: this.pieceAccAlphaAreaSum,
      pieceAccAreaSum: this.pieceAccAreaSum, pieceAccTipMax: this.pieceAccTipMax,
    };
    this.passPlan = wholePlan(this.ks);
    this.backend = clothBackend(this.ks, this.n, this.passPlan, {
      x: this.x, w: this.w, extra: this.self.extra,
      tackP: this.tackP, tackA: this.tackA, tackB: this.tackB, tackC: this.tackC,
      tackW0: this.tackW0, tackW1: this.tackW1, tackW2: this.tackW2, tackOff: this.tackOff, tackLift: this.tackLift,
    }, () => {
      const pool = this.islandShares ? this.helpers() : null;
      return pool ? { pool, mine: this.islandShares![0] } : null;
    }, () => {
      const data = this.backend instanceof ColouredBackend ? this.backend.data : this.colouredData;
      const pool = data ? this.helpers() : null;
      return pool && data ? { pool, data, minSplit: Math.min(64, ClothSim.splitFrom) } : null;
    }, share);
    if (share) this.joinPool();
  }

  /**
   * Hands this cloth to the helper threads (clothPool), if there are and
   * they are ready: from then on the work that splits is split. Tried again
   * at each advance until they are.
   */
  private joinPool() {
    const pool = clothPool();
    if (!pool || !pool.ready || !(this.x.buffer instanceof SharedArrayBuffer)) return;
    this.poolTried = true;
    this.islandShares = islandPlans(this.ks, this.n, this.joins(), pool.helpers + 1, this.tris);
    let coloured: ConstraintArrays | undefined;
    if (this.backend instanceof ColouredBackend) {
      coloured = this.backend.data.C;
    } else if (!this.islandShares) {
      const minC = Math.min(64, ClothSim.splitFrom);
      if (this.ks.edgeRest.length >= minC || this.ks.bendAlpha.length >= minC) {
        this.colouredData ??= buildColouredConstraints(this.ks, this.n, true);
        coloured = this.colouredData.C;
      }
    }
    const shareGrid = (g: SdfGrid) => {
      let d = sharedGrids.get(g);
      if (!d) { d = shareArray(g.d); sharedGrids.set(g, d); }
      return { min: g.min, cell: g.cell, dims: g.dims, d };
    };
    const colliders = this.colliders.map((c) => ({
      body: c.body, geom: c.geom, friction: c.friction, bounds: c.bounds, local: null,
      shape: c.shape.kind === 'sdf' ? { kind: 'sdf', grid: shareGrid(c.shape.grid) } : c.shape,
    })) as unknown as Collider[];
    const state: HelperState = { ...this.ks, colliders, plans: this.islandShares ?? [], air: this.air, ...(coloured ? { coloured } : {}) };
    if (pool.attach(this, state)) this.pool = pool;
  }

  /** What joins particles into one island besides the pass's own constraints: stitches, tacks, boards (solved between its kinds, on one thread). */
  private joins(): ArrayLike<number>[] {
    const joins: ArrayLike<number>[] = [this.stitches];
    const tk: number[] = [];
    for (let i = 0; i < this.tackP.length; i++) tk.push(this.tackP[i], this.tackA[i], this.tackP[i], this.tackB[i], this.tackP[i], this.tackC[i]);
    joins.push(tk);
    for (const pc of this.pieces) for (const b of pc.model.boards ?? []) { const bj: number[] = []; for (let q = 1; q < b.particles.length; q++) bj.push(pc.base + b.particles[0], pc.base + b.particles[q]); joins.push(bj); }
    return joins;
  }

  /** The helper threads, if they hold this cloth now (null: it runs alone; once let go, for good). */
  private helpers(): ClothPool | null {
    if (this.pool) {
      if (this.pool.serves(this)) return this.pool;
      this.pool = null;
      return null;
    }
    if (!this.poolTried && this.x.buffer instanceof SharedArrayBuffer) this.joinPool();
    return this.pool;
  }

  /** Returns non-zip stitches plus only fastened/throat zip pairs (`at <= fastened + 0.05`) for `SelfContacts`. */
  private activeSelfLinks(): Int32Array {
    if (!this.zips.length) return this.stitches;
    const out: number[] = [];
    const nonZipLen = 2 * this.zipStitchStart;
    for (let i = 0; i < nonZipLen; i++) out.push(this.stitches[i]);
    for (const z of this.zips) {
      for (let j = 0; j < z.stitch.length; j++) {
        if (z.at[j] <= z.fastened + 0.05) {
          const k = z.stitch[j];
          out.push(this.stitches[2 * k], this.stitches[2 * k + 1]);
        }
      }
    }
    return Int32Array.from(out);
  }

  private rebuildSelfContacts() {
    const zipMap = new Map<string, number>();
    for (const z of this.zips) {
      zipMap.set(`${z.cloth}#${z.trim}`, z.fastened);
      z.selfFastened = z.fastened;
    }
    this.self.rebuild(this.pieces, this.activeSelfLinks(), this.x, zipMap);
  }

  /** Each stitch's gap and each tie's start, from where the cloth is now. */
  private aim() {
    const x = this.x;
    for (let k = 0; k < this.stitchGap.length; k++) {
      const a = 3 * this.stitches[2 * k], b = 3 * this.stitches[2 * k + 1];
      this.stitchGap[k] = Math.hypot(x[a] - x[b], x[a + 1] - x[b + 1], x[a + 2] - x[b + 2]);
    }
    for (const t of this.ties) t.from = [x[3 * t.p], x[3 * t.p + 1], x[3 * t.p + 2]];
  }

  /** Whether adding `dt` will trigger at least one substep in `advance(dt)`. */
  willSubstep(dt: number): boolean {
    return this.accumulator + dt >= CLOTH_SUBSTEP;
  }

  private static poseNext = new THREE.Matrix4();

  /**
   * Where each collider's body is, as a world matrix (null: where it was).
   * Call before advancing; static bodies need it only once.
   */
  setPoses(bodyWorld: (body: string) => THREE.Matrix4 | null, geomWorld: (geom: number) => THREE.Matrix4 | null = () => null) {
    this.posedBy = [bodyWorld, geomWorld];
    const corner = this.poseCorner;
    const nextMat = ClothSim.poseNext;
    let maxStepDisp = 0;
    for (let i = 0; i < this.colliders.length; i++) {
      const c = this.colliders[i];
      if (c.kinematicOnly) continue;
      const bw = c.geom !== undefined ? geomWorld(c.geom) : c.body ? bodyWorld(c.body) : this.poseIdentity;
      if (!bw) continue;
      nextMat.multiplyMatrices(bw, c.local);
      const ne = nextMat.elements, cur = this.world[i].elements;
      if (this.worldInit[i]) {
        let changed = false;
        for (let k = 0; k < 16; k++) {
          if (Math.abs(ne[k] - cur[k]) > 1e-9) { changed = true; break; }
        }
        if (!changed) continue;
        // Upper bound on point displacement inside c.bounds from ΔM = next - cur.
        const { min, max } = c.bounds;
        const rx = Math.max(Math.abs(min[0]), Math.abs(max[0]));
        const ry = Math.max(Math.abs(min[1]), Math.abs(max[1]));
        const rz = Math.max(Math.abs(min[2]), Math.abs(max[2]));
        if (rx < 1e6 && ry < 1e6 && rz < 1e6) {
          const dtx = Math.hypot(ne[12] - cur[12], ne[13] - cur[13], ne[14] - cur[14]);
          const drx = Math.hypot(ne[0] - cur[0], ne[1] - cur[1], ne[2] - cur[2]) * rx;
          const dry = Math.hypot(ne[4] - cur[4], ne[5] - cur[5], ne[6] - cur[6]) * ry;
          const drz = Math.hypot(ne[8] - cur[8], ne[9] - cur[9], ne[10] - cur[10]) * rz;
          const disp = dtx + drx + dry + drz;
          if (disp > maxStepDisp) maxStepDisp = disp;
        } else {
          maxStepDisp = 1;
        }
      } else {
        this.worldInit[i] = 1;
        this.prevWorld[i].copy(nextMat);
      }
      this.world[i].copy(nextMat);
      this.inv[i].copy(nextMat).invert();
      // A new pose: what each point read of it before no longer holds.
      this.colGen[i]++;
      // Its bounds in the world, grown by the cloth's thickness: most points
      // are turned away by six comparisons, not a transform and a distance.
      let lo0 = Infinity, lo1 = Infinity, lo2 = Infinity, hi0 = -Infinity, hi1 = -Infinity, hi2 = -Infinity;
      const { min, max } = c.bounds;
      const huge = min[0] < -1e8 || min[1] < -1e8 || min[2] < -1e8 || max[0] > 1e8 || max[1] > 1e8 || max[2] > 1e8;
      for (let k = 0; k < 8 && !huge; k++) {
        corner.set(k & 1 ? max[0] : min[0], k & 2 ? max[1] : min[1], k & 4 ? max[2] : min[2]).applyMatrix4(nextMat);
        if (corner.x < lo0) lo0 = corner.x; if (corner.y < lo1) lo1 = corner.y; if (corner.z < lo2) lo2 = corner.z;
        if (corner.x > hi0) hi0 = corner.x; if (corner.y > hi1) hi1 = corner.y; if (corner.z > hi2) hi2 = corner.z;
      }
      const t = CLOTH_THICKNESS, bo = 6 * i, B = this.worldBox;
      if (huge) {
        B[bo] = -1e9; B[bo + 1] = -1e9; B[bo + 2] = -1e9; B[bo + 3] = 1e9; B[bo + 4] = 1e9; B[bo + 5] = 1e9;
      } else {
        B[bo] = lo0 - t; B[bo + 1] = lo1 - t; B[bo + 2] = lo2 - t; B[bo + 3] = hi0 + t; B[bo + 4] = hi1 + t; B[bo + 5] = hi2 + t;
      }
    }
    if (maxStepDisp > 0) {
      const cb = this.clearBudget;
      for (let i = 0; i < this.n; i++) cb[i] -= maxStepDisp;
    }
    // Where each tie is drawn to, for this pose.
    const p = this.posePoint;
    for (let ti = 0; ti < this.ties.length; ti++) {
      const tie = this.ties[ti];
      if (!tie.anchor) continue;
      const bw = tie.body ? bodyWorld(tie.body) : null;
      p.set(tie.anchor[0], tie.anchor[1], tie.anchor[2]);
      if (bw) p.applyMatrix4(bw);
      if (tie.anchorWorld) { tie.anchorWorld[0] = p.x; tie.anchorWorld[1] = p.y; tie.anchorWorld[2] = p.z; }
      else tie.anchorWorld = [p.x, p.y, p.z];
    }
    // Update cached world endpoints for slender cylindrical/capsule colliders (Kármán wake street).
    for (let wi = 0; wi < this.wakeCylinders.length; wi++) {
      const wc = this.wakeCylinders[wi];
      if (!this.worldInit[wc.ci]) continue;
      const we = this.world[wc.ci].elements;
      const a0 = wc.axLocal[0], a1 = wc.axLocal[1], a2 = wc.axLocal[2];
      const b0 = wc.bxLocal[0], b1 = wc.bxLocal[1], b2 = wc.bxLocal[2];
      wc.ax = we[0] * a0 + we[4] * a1 + we[8] * a2 + we[12];
      wc.ay = we[1] * a0 + we[5] * a1 + we[9] * a2 + we[13];
      wc.az = we[2] * a0 + we[6] * a1 + we[10] * a2 + we[14];
      wc.bx = we[0] * b0 + we[4] * b1 + we[8] * b2 + we[12];
      wc.by = we[1] * b0 + we[5] * b1 + we[9] * b2 + we[13];
      wc.bz = we[2] * b0 + we[6] * b1 + we[10] * b2 + we[14];
    }
  }

  /** Disable any pending kinematic bend (e.g. when sleeved garments were carried over already settled). */
  clearKinematicBend() {
    this.kinematicBend = null;
    this.kinematicBendDone = true;
  }

  /**
   * Explicitly pose (or deactivate) a single collider by index, preserving `prevWorld`
   * for frictional carry and updating `inv`, `colGen`, `worldBox`, `worldInit`, and `clearBudget`.
   */
  setColliderPose(ci: number, worldMat: THREE.Matrix4 | null, active: boolean) {
    if (ci < 0 || ci >= this.colliders.length) return;
    if (!active || !worldMat) {
      if (this.worldInit[ci]) {
        this.worldInit[ci] = 0;
        this.colGen[ci]++;
        this.clearBudget.fill(0);
      }
      return;
    }
    const c = this.colliders[ci];
    const ne = worldMat.elements, cur = this.world[ci].elements;
    if (this.worldInit[ci]) {
      let changed = false;
      for (let k = 0; k < 16; k++) {
        if (Math.abs(ne[k] - cur[k]) > 1e-9) { changed = true; break; }
      }
      this.prevWorld[ci].copy(this.world[ci]);
      if (!changed) return;
      const { min, max } = c.bounds;
      const rx = Math.max(Math.abs(min[0]), Math.abs(max[0]));
      const ry = Math.max(Math.abs(min[1]), Math.abs(max[1]));
      const rz = Math.max(Math.abs(min[2]), Math.abs(max[2]));
      let disp = 1;
      if (rx < 1e6 && ry < 1e6 && rz < 1e6) {
        const dtx = Math.hypot(ne[12] - cur[12], ne[13] - cur[13], ne[14] - cur[14]);
        const drx = Math.hypot(ne[0] - cur[0], ne[1] - cur[1], ne[2] - cur[2]) * rx;
        const dry = Math.hypot(ne[4] - cur[4], ne[5] - cur[5], ne[6] - cur[6]) * ry;
        const drz = Math.hypot(ne[8] - cur[8], ne[9] - cur[9], ne[10] - cur[10]) * rz;
        disp = dtx + drx + dry + drz;
      }
      if (disp > 0) {
        const cb = this.clearBudget;
        for (let i = 0; i < this.n; i++) cb[i] -= disp;
      }
    } else {
      this.worldInit[ci] = 1;
      this.prevWorld[ci].copy(worldMat);
      this.clearBudget.fill(0);
    }
    this.world[ci].copy(worldMat);
    this.inv[ci].copy(worldMat).invert();
    this.colGen[ci]++;
    const corner = this.poseCorner;
    let lo0 = Infinity, lo1 = Infinity, lo2 = Infinity, hi0 = -Infinity, hi1 = -Infinity, hi2 = -Infinity;
    const { min, max } = c.bounds;
    const huge = min[0] < -1e8 || min[1] < -1e8 || min[2] < -1e8 || max[0] > 1e8 || max[1] > 1e8 || max[2] > 1e8;
    for (let k = 0; k < 8 && !huge; k++) {
      corner.set(k & 1 ? max[0] : min[0], k & 2 ? max[1] : min[1], k & 4 ? max[2] : min[2]).applyMatrix4(worldMat);
      if (corner.x < lo0) lo0 = corner.x; if (corner.y < lo1) lo1 = corner.y; if (corner.z < lo2) lo2 = corner.z;
      if (corner.x > hi0) hi0 = corner.x; if (corner.y > hi1) hi1 = corner.y; if (corner.z > hi2) hi2 = corner.z;
    }
    const t = CLOTH_THICKNESS, bo = 6 * ci, B = this.worldBox;
    if (huge) {
      B[bo] = -1e9; B[bo + 1] = -1e9; B[bo + 2] = -1e9; B[bo + 3] = 1e9; B[bo + 4] = 1e9; B[bo + 5] = 1e9;
    } else {
      B[bo] = lo0 - t; B[bo + 1] = lo1 - t; B[bo + 2] = lo2 - t; B[bo + 3] = hi0 + t; B[bo + 4] = hi1 + t; B[bo + 5] = hi2 + t;
    }
  }

  /** Stashed Stage-2 (final-pose, non-body-fitted) cloths while Stage-1 A-pose bend runs. */
  private stagedFinalPose: {
    mask: Uint8Array;
    x: Float64Array;
    w: Float64Array;
  } | null = null;

  /**
   * Moves independent higher-layer cloths (`layer > maxSleevedLayer`, not stitched/tied/tacked
   * to Stage-1, and overlapping a moving forearm/hand final-pose AABB — e.g. a layer-2 handbag
   * hung on a bent arm over a layer-1 hoodie) out of the Stage-1 A-pose world while sleeved
   * garments bend `15° → target`, then `restoreFinalPoseCloths()` brings them in once the
   * mannequin reaches its final pose.
   */
  private stashFinalPoseCloths() {
    if (this.stagedFinalPose || !this.kinematicBend || this.kinematicBendDone || !this.posedBy) return;
    let maxSleevedLayer = -Infinity;
    for (const pc of this.pieces) {
      if (pc.model.parts?.some((p) => p === 'armL' || p === 'armR')) {
        if (pc.model.layer > maxSleevedLayer) maxSleevedLayer = pc.model.layer;
      }
    }
    if (maxSleevedLayer === -Infinity) return;
    const candidates = this.pieces.filter((pc) => pc.model.layer > maxSleevedLayer);
    if (!candidates.length) return;
    // Never stash a cloth connected to Stage-1 by stitches, ties, or tacks (e.g. a bow tied to a gown).
    const isHigher = new Uint8Array(this.n);
    for (const pc of candidates) isHigher.fill(1, pc.base, pc.base + pc.model.invMass.length);
    const linkedPiece = new Set<number>();
    const pieceOf = new Int32Array(this.n);
    this.pieces.forEach((pc, pi) => pieceOf.fill(pi, pc.base, pc.base + pc.model.invMass.length));
    for (let k = 0; k < this.stitchGap.length; k++) {
      const a = this.stitches[2 * k], b = this.stitches[2 * k + 1];
      if (isHigher[a] !== isHigher[b]) { linkedPiece.add(pieceOf[a]); linkedPiece.add(pieceOf[b]); }
    }
    for (let i = 0; i < this.tackP.length; i++) {
      const a = this.tackP[i], b = this.tackA[i];
      if (isHigher[a] !== isHigher[b]) { linkedPiece.add(pieceOf[a]); linkedPiece.add(pieceOf[b]); }
    }
    for (const t of this.ties) {
      if (isHigher[t.p]) linkedPiece.add(pieceOf[t.p]);
    }
    // Compute final-pose (`u = 1`) forearm/hand AABBs padded by 6 cm; only stage higher-layer
    // cloths that actually occupy the final-pose arm space.
    const plan = this.kinematicBend;
    const [bodyWorld, geomWorld] = this.posedBy;
    const setPose = (ci: number, mat: THREE.Matrix4 | null, active: boolean) => this.setColliderPose(ci, mat, active);
    const finalArmBoxes: [number, number, number, number, number, number][] = [];
    for (const e of plan.entries) {
      plan.applyProgress(1, bodyWorld, setPose, geomWorld);
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      for (const ci of [e.forearmIndex, ...e.handIndices]) {
        if (!this.worldInit[ci]) continue;
        const bo = 6 * ci, B = this.worldBox;
        if (B[bo] < x0) x0 = B[bo]; if (B[bo + 1] < y0) y0 = B[bo + 1]; if (B[bo + 2] < z0) z0 = B[bo + 2];
        if (B[bo + 3] > x1) x1 = B[bo + 3]; if (B[bo + 4] > y1) y1 = B[bo + 4]; if (B[bo + 5] > z1) z1 = B[bo + 5];
      }
      const pad = 0.06;
      if (x0 < x1) finalArmBoxes.push([x0 - pad, y0 - pad, z0 - pad, x1 + pad, y1 + pad, z1 + pad]);
    }
    if (!finalArmBoxes.length) return;
    const mask = new Uint8Array(this.n);
    let count = 0;
    this.pieces.forEach((pc, pi) => {
      if (pc.model.layer <= maxSleevedLayer || linkedPiece.has(pi)) return;
      const end = pc.base + pc.model.invMass.length;
      let touchesArm = false;
      for (let i = pc.base; i < end; i++) {
        const px = this.x[3 * i], py = this.x[3 * i + 1], pz = this.x[3 * i + 2];
        for (const b of finalArmBoxes) {
          if (px >= b[0] && px <= b[3] && py >= b[1] && py <= b[4] && pz >= b[2] && pz <= b[5]) { touchesArm = true; break; }
        }
        if (touchesArm) break;
      }
      if (!touchesArm) return;
      mask.fill(1, pc.base, end);
      count += end - pc.base;
    });
    if (count === 0) return;
    const x = Float64Array.from(this.x);
    const w = Float64Array.from(this.w);
    for (let i = 0; i < this.n; i++) {
      if (!mask[i]) continue;
      const k = 3 * i;
      this.x[k + 2] += 100;
      this.prev[k] = this.x[k];
      this.prev[k + 1] = this.x[k + 1];
      this.prev[k + 2] = this.x[k + 2];
      this.v[k] = 0;
      this.v[k + 1] = 0;
      this.v[k + 2] = 0;
      this.w[i] = 0;
    }
    this.stagedFinalPose = { mask, x, w };
  }

  /**
   * Restores Stage-2 final-pose cloths once the mannequin reaches its target pose,
   * optionally registering any as-placed crossings with `onRestored` before running
   * their initial 15-pass settle with Stage-1 garments pinned.
   */
  private restoreFinalPoseCloths(onRestored?: () => void) {
    const staged = this.stagedFinalPose;
    if (!staged) return;
    this.stagedFinalPose = null;
    const { mask, x, w } = staged;
    for (let i = 0; i < this.n; i++) {
      if (!mask[i]) continue;
      const k = 3 * i;
      this.x[k] = x[k];
      this.x[k + 1] = x[k + 1];
      this.x[k + 2] = x[k + 2];
      this.prev[k] = x[k];
      this.prev[k + 1] = x[k + 1];
      this.prev[k + 2] = x[k + 2];
      this.v[k] = 0;
      this.v[k + 1] = 0;
      this.v[k + 2] = 0;
      this.w[i] = w[i];
    }
    onRestored?.();
    // Settle Stage-2 cloths against the posed body & Stage-1 garments (Stage-1 pinned).
    const fullW = this.w.slice();
    for (let i = 0; i < this.n; i++) if (!mask[i]) this.w[i] = 0;
    this.settle(CLOTH_SUBSTEP);
    this.w.set(fullW);
    this.prev.set(this.x);
    this.v.fill(0);
    this.ccdFrom = Float64Array.from(this.x);
    this.ccdSince = 0;
  }

  /** Poses articulated arm colliders at `DRAFT_ELBOW` (and deactivates monolithic posed arms) with zero initial velocity. */
  private prepareKinematicBend() {
    if (!this.kinematicBend || this.kinematicBendDone || !this.posedBy) return;
    this.stashFinalPoseCloths();
    const [bodyWorld, geomWorld] = this.posedBy;
    this.kinematicBend.applyAngle(
      this.kinematicBend.startDeg,
      bodyWorld,
      (ci, mat, active) => this.setColliderPose(ci, mat, active),
      geomWorld,
    );
    for (let ci = 0; ci < this.colliders.length; ci++) {
      if (this.worldInit[ci]) this.prevWorld[ci].copy(this.world[ci]);
    }
  }

  /** Packs current collider poses into a GPU buffer array with `moveScale`. */
  private packCurrentPoses(moveScale: number): Float32Array {
    const nc = this.colliders.length;
    for (let ci = 0; ci < nc; ci++) {
      this.ks.poseInv.set(this.inv[ci].elements, 16 * ci);
      this.ks.poseWorld.set(this.world[ci].elements, 16 * ci);
      this.ks.posePrev.set(this.prevWorld[ci].elements, 16 * ci);
    }
    return packPoses(this.ks, nc, moveScale);
  }

  /**
   * Computes a per-particle inverse-mass mask that unlocks only render groups
   * belonging to `15°`-drafted sleeved garments that overlap the moving forearm/hand
   * collider AABBs across `u ∈ {0, 0.5, 1}` (padded 6 cm). Non-arm garments (pants,
   * handbags, hats, torso/collar/lapel panels) stay pinned (`w = 0`) during the bend.
   */
  private computeKinematicBendMask(): Float64Array {
    const plan = this.kinematicBend;
    if (!plan || !this.posedBy) return this.w.slice();
    const [bodyWorld, geomWorld] = this.posedBy;
    const setPose = (ci: number, mat: THREE.Matrix4 | null, active: boolean) => this.setColliderPose(ci, mat, active);
    const movingArmBoxes: [number, number, number, number, number, number][] = [];
    for (const e of plan.entries) {
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      for (const uSample of [0, 0.5, 1]) {
        plan.applyProgress(uSample, bodyWorld, setPose, geomWorld);
        for (const ci of [e.forearmIndex, ...e.handIndices]) {
          if (!this.worldInit[ci]) continue;
          const bo = 6 * ci, B = this.worldBox;
          if (B[bo] < x0) x0 = B[bo]; if (B[bo + 1] < y0) y0 = B[bo + 1]; if (B[bo + 2] < z0) z0 = B[bo + 2];
          if (B[bo + 3] > x1) x1 = B[bo + 3]; if (B[bo + 4] > y1) y1 = B[bo + 4]; if (B[bo + 5] > z1) z1 = B[bo + 5];
        }
      }
      const pad = 0.06;
      if (x0 < x1) movingArmBoxes.push([x0 - pad, y0 - pad, z0 - pad, x1 + pad, y1 + pad, z1 + pad]);
    }
    plan.applyProgress(0, bodyWorld, setPose, geomWorld);
    for (let ci = 0; ci < this.colliders.length; ci++) {
      if (this.worldInit[ci]) this.prevWorld[ci].copy(this.world[ci]);
    }
    if (!movingArmBoxes.length) return this.w.slice();
    const bendW = new Float64Array(this.n);
    for (const pc of this.pieces) {
      if (!pc.model.parts?.some((p) => p === 'armL' || p === 'armR')) continue;
      for (const gr of pc.model.groups) {
        let touchesArm = false;
        for (const li of gr.particles) {
          const gi = pc.base + li;
          const px = this.x[3 * gi], py = this.x[3 * gi + 1], pz = this.x[3 * gi + 2];
          for (const b of movingArmBoxes) {
            if (px >= b[0] && px <= b[3] && py >= b[1] && py <= b[4] && pz >= b[2] && pz <= b[5]) { touchesArm = true; break; }
          }
          if (touchesArm) break;
        }
        if (touchesArm) {
          for (const li of gr.particles) bendW[pc.base + li] = this.w[pc.base + li];
        }
      }
    }
    return bendW;
  }

  /**
   * Smoothly bends articulated arm colliders from `DRAFT_ELBOW` to each form's target `elbowBend`
   * inside XPBD, then swaps to the final posed monolithic `armL/R` SDFs and relaxes creases.
   */
  private runKinematicBendCpu(holdApart: () => void) {
    const plan = this.kinematicBend;
    if (!plan || this.kinematicBendDone || !this.posedBy) return;
    const [bodyWorld, geomWorld] = this.posedBy;
    const setPose = (ci: number, mat: THREE.Matrix4 | null, active: boolean) => this.setColliderPose(ci, mat, active);
    const heldW = this.w.slice();
    const bendW = this.computeKinematicBendMask();
    this.w.set(bendW);
    // Match GPU kinematicBendAsync(): step linearly at <= 0.4° per CLOTH_SUBSTEP (1/600 s)
    // so palm/fingers move <= 2 mm per substep at full stiffness with zero sleeve slip-off.
    const K = Math.max(40, Math.min(220, Math.ceil(plan.maxDeltaDeg / 0.4)));
    const env: ClothEnv = { gravity: [0, 0, -9.81], wind: [0, 0, 0], airDensity: 1.2 };
    this.externalForces(env);
    const prevMoveScale = this.substepMoveScale;
    this.substepMoveScale = 1;
    let span = 0;
    const started = performance.now();
    for (let k = 1; k <= K; k++) {
      if (performance.now() - started > SETTLE_BUDGET_MS) break;
      const u = k / K;
      plan.applyProgress(u, bodyWorld, setPose, geomWorld);
      this.substep(CLOTH_SUBSTEP, env, true);
      if (this.mirrored) {
        holdMirrored(this.mirrored, this.x, this.prev);
        holdMirroredVel(this.mirrored, this.v);
      }
      span += CLOTH_SUBSTEP;
      if (span >= CCD_EVERY * CLOTH_SUBSTEP - 1e-9) {
        this.collideAlong(span);
        span = 0;
        holdApart();
        if (this.mirrored) {
          holdMirrored(this.mirrored, this.x, this.prev);
          holdMirroredVel(this.mirrored, this.v);
        }
      }
    }
    if (span > 0) {
      this.collideAlong(span);
      span = 0;
      holdApart();
      if (this.mirrored) {
        holdMirrored(this.mirrored, this.x, this.prev);
        holdMirroredVel(this.mirrored, this.v);
      }
    }
    plan.finishToMonolithic(bodyWorld, setPose, geomWorld);
    for (let ci = 0; ci < this.colliders.length; ci++) {
      if (this.worldInit[ci]) this.prevWorld[ci].copy(this.world[ci]);
    }
    this.kinematicBendDone = true;
    const fineSteps = Math.round(0.06 / CLOTH_SUBSTEP);
    for (let s = 0; s < fineSteps; s++) {
      if (performance.now() - started > SETTLE_BUDGET_MS) break;
      this.substep(CLOTH_SUBSTEP, env, true);
      if (this.mirrored) {
        holdMirrored(this.mirrored, this.x, this.prev);
        holdMirroredVel(this.mirrored, this.v);
      }
      span += CLOTH_SUBSTEP;
      if (span >= CCD_EVERY * CLOTH_SUBSTEP - 1e-9) {
        this.collideAlong(span);
        span = 0;
        holdApart();
        if (this.mirrored) {
          holdMirrored(this.mirrored, this.x, this.prev);
          holdMirroredVel(this.mirrored, this.v);
        }
      }
    }
    if (span > 0) {
      this.collideAlong(span);
      holdApart();
      if (this.mirrored) {
        holdMirrored(this.mirrored, this.x, this.prev);
        holdMirroredVel(this.mirrored, this.v);
      }
    }
    this.w.set(heldW);
    this.substepMoveScale = prevMoveScale;
    this.time = 0;
    this.accumulator = 0;
    this.v.fill(0);
    this.prev.set(this.x);
  }

  /** The env of an advance not yet finished (`finish`), and whether its continuous collision is due before its next substep. */
  private owedEnv: ClothEnv | null = null;
  private ccdOwed = false;

  /** Releases GPU buffers held by this simulation, if any. */
  private gpuExtraUploaded = false;

  disposeGpu() {
    this.gpuRunner?.destroy();
    this.gpuRunner = null;
    this.gpuStepsPending = 0;
    this.gpuCcdPending = false;
    this.gpuExtraUploaded = false;
  }

  private getGpuRunner(gravity: number[], mirrorPairs: Uint32Array | null = null, allowZips = false): ClothGpuRunner | null {
    if (this.gpuTried) return this.gpuRunner;
    this.gpuTried = true;
    if (this.n === 0 || this.boards.active || (!allowZips && this.zips.length > 0)) return null;
    const dev = getClothGpuDevice();
    if (!dev) return null;
    try {
      const pack = packConstraints(this.ks, this.n, {
        stitches: this.stitches, stitchGap: this.stitchGap, stitchSew: this.stitchSew,
        stitchClose: this.stitchClose, stitchOn: this.stitchOn,
        tackP: this.tackP, tackA: this.tackA, tackB: this.tackB, tackC: this.tackC,
        tackW0: this.tackW0, tackW1: this.tackW1, tackW2: this.tackW2, tackOff: this.tackOff, tackLift: this.tackLift,
      });
      const cols = packColliders(this.colliders);
      const sg = this.self.gpuInput();
      const selfData = sg ? packSelfData(sg, this.n) : null;
      const layersData = this.layers.active ? packLayerGroups(this.layers.arrays().groups) : null;
      const ccd = this.ccdOf();
      const ccdData = this.tris.length ? packCcdData(this.n, ccd.arrays().tris, ccd.arrays().root, undefined, ccd.tangledPoint) : null;
      const airData = this.tris.length ? packAirData(this.tris, this.triCd, this.triPiece, this.pieceChord) : null;
      const ties = this.ties.map((t) => ({ p: t.p, from: t.from, anchorWorld: t.anchorWorld, sew: t.sew }));
      this.gpuRunner = new ClothGpuRunner(dev, {
        n: this.n, pack, colliders: cols, ties,
        h: CLOTH_SUBSTEP, passes: STRETCH_PASSES, iterations: 2, thickness: CLOTH_THICKNESS, gravity,
        self: selfData, layers: layersData, ccd: ccdData, air: airData, mirrorPairs,
      });
      return this.gpuRunner;
    } catch {
      return null;
    }
  }

  /** Whether an advance stopped at its deadline with work left (`finish` runs it). */
  get busy() { return this.owedEnv !== null; }

  /**
   * Moves the cloth on by `dt`, in whole substeps (the remainder carries
   * over). Past `deadline` (performance.now() ms) it stops between two pieces
   * of work (a substep, a continuous-collision pass) and returns false, for
   * `finish` to run the rest exactly as it would have: same poses, same env,
   * same order. One piece always runs.
   */
  advance(dt: number, env: ClothEnv, deadline = Infinity): boolean {
    // One owed still: done first, so nothing runs out of order.
    if (this.owedEnv) this.finish();
    this.accumulator += dt;
    if (this.accumulator < CLOTH_SUBSTEP) return true;
    const h = CLOTH_SUBSTEP;
    let steps = 0;
    let total = this.accumulator;
    while (total >= h) { steps++; total -= h; }
    this.substepMoveScale = 1 / steps;
    this.owedEnv = env;

    // Interactive playback with WebGPU available: run the frame's substeps as one async GPU batch.
    // Falls back to CPU when grabbed, gusting, or when aero acoustics telemetry is actively listening.
    const aeroAudioActive = Boolean(env.needAeroTelemetry && env.airDensity > 0);
    const dynamicOrFragile = Boolean(env.dynamicGravity || (env.garmentFragility && env.garmentFragility > 0));
    if (deadline !== Infinity && this.settled && this.grabbed < 0 && !env.gustAt && !aeroAudioActive && !dynamicOrFragile && getClothGpuDevice() !== null) {
      const runner = this.getGpuRunner(env.gravity);
      if (runner && !runner.isFailed) {
        const nc = this.colliders.length;
        for (let ci = 0; ci < nc; ci++) {
          this.ks.poseInv.set(this.inv[ci].elements, 16 * ci);
          this.ks.poseWorld.set(this.world[ci].elements, 16 * ci);
          this.ks.posePrev.set(this.prevWorld[ci].elements, 16 * ci);
        }
        const poses = packPoses(this.ks, nc, this.substepMoveScale);
        const ties = this.ties.map((t) => ({ p: t.p, from: t.from, anchorWorld: t.anchorWorld, sew: t.sew }));
        const wakes = this.wakeCylinders.map((w) => ({
          ax: w.ax, ay: w.ay, az: w.az, bx: w.bx, by: w.by, bz: w.bz,
          diam: w.diam, active: !!this.worldInit[w.ci],
        }));
        const doCcd = this.ccdSince + steps >= CCD_EVERY;
        const hasTangled = doCcd && this.ccdOf().tangledPoint.some((v) => v !== 0);
        const ok = hasTangled ? false : runner.startBatch({
          steps, doCcd, poses, ties,
          wind: env.wind, gravity: env.gravity, airDensity: env.airDensity, settled: this.settled, wakes,
          stateIfUnsynced: () => {
            const firstUpload = !this.gpuExtraUploaded;
            this.gpuExtraUploaded = true;
            return {
              x: this.x, prev: this.prev, v: this.v, w: this.w,
              floatUntil: this.floatUntil, extra: firstUpload ? this.self.extra : null, time: this.time,
              dampRate: this.dampRate, tangled: this.ccdOf().tangledPoint,
            };
          },
          xOut: this.x, vOut: this.v,
          onTieLambdas: this.ties.length ? (lams) => { for (let k = 0; k < this.ties.length; k++) this.ties[k].lambda = lams[k]; } : undefined,
          onCcdHit: (x0) => {
            const before = this.ccdBefore;
            before.set(this.x);
            const stats = this.ccdOf().resolve(x0, this.x, this.w);
            this.ccdTotals.calls++;
            this.ccdTotals.met += stats.met;
            this.ccdTotals.pushes += stats.pushes;
            if (stats.zones) { this.ccdTotals.zoneCalls++; this.ccdTotals.zonePoints += stats.zonePoints; }
            if (stats.frozen) this.ccdTotals.frozen++;
            if (stats.met) {
              const span = Math.max(CLOTH_SUBSTEP, (this.ccdSince + steps) * CLOTH_SUBSTEP);
              const v = this.v;
              for (let i = 0; i < this.n; i++) {
                const k = 3 * i;
                if (this.x[k] === before[k] && this.x[k + 1] === before[k + 1] && this.x[k + 2] === before[k + 2]) continue;
                for (let c = 0; c < 3; c++) v[k + c] = 0.5 * ((this.x[k + c] - x0[k + c]) / span);
              }
              x0.set(this.x);
              this.skip.fill(0);
              this.clearBudget.fill(0);
              this.collide(CLOTH_THICKNESS, false);
              const again = this.ccdOf().resolve(x0, this.x, this.w);
              this.ccdTotals.met += again.met;
              this.ccdTotals.pushes += again.pushes;
            }
            this.prev.set(this.x);
          },
        });
        if (ok) {
          this.gpuStepsPending = steps;
          this.gpuCcdPending = doCcd;
          return false;
        }
      }
    } else if (this.gpuRunner) {
      this.gpuRunner.invalidate();
    }
    return this.finish(deadline);
  }

  /** Runs what an advance stopped at its deadline left; true once it is all done. */
  finish(deadline = Infinity): boolean {
    const env = this.owedEnv;
    if (!env) return true;
    if (this.gpuRunner && this.gpuStepsPending > 0) {
      if (!this.gpuRunner.pollDone()) {
        if (deadline !== Infinity) return false;
        // Synchronous caller (e.g. headless STEP): cancel in-flight GPU batch and finish on CPU.
        this.gpuRunner.invalidate();
        this.gpuStepsPending = 0;
        this.gpuCcdPending = false;
      } else if (this.gpuRunner.isFailed) {
        this.disposeGpu();
      } else {
        this.time += this.gpuStepsPending * CLOTH_SUBSTEP;
        this.accumulator -= this.gpuStepsPending * CLOTH_SUBSTEP;
        this.prev.set(this.x);
        if (this.gpuCcdPending) {
          this.ccdSince = 0;
          if (this.ccdFrom) this.ccdFrom.set(this.x);
        } else {
          this.ccdSince += this.gpuStepsPending;
        }
        this.gpuStepsPending = 0;
        this.gpuCcdPending = false;
        this.owedEnv = null;
        this.substepMoveScale = 1;
        for (let ci = 0; ci < this.colliders.length; ci++) {
          if (this.worldInit[ci]) this.prevWorld[ci].copy(this.world[ci]);
        }
        return true;
      }
    }
    const h = CLOTH_SUBSTEP, timed = deadline !== Infinity;
    let worked = false;
    for (;;) {
      if (this.ccdOwed) {
        if (worked && timed && performance.now() > deadline) return false;
        this.collideAlong(this.ccdSince * h);
        worked = true;
      }
      if (this.accumulator < h) break;
      if (worked && timed && performance.now() > deadline) return false;
      this.externalForces(env);
      this.substep(h, env);
      this.accumulator -= h;
      worked = true;
      if (++this.ccdSince >= CCD_EVERY) this.ccdOwed = true;
    }
    this.owedEnv = null;
    this.substepMoveScale = 1;
    for (let ci = 0; ci < this.colliders.length; ci++) {
      if (this.worldInit[ci]) this.prevWorld[ci].copy(this.world[ci]);
    }
    return true;
  }

  /** The continuous collision, built once: every cloth triangle, sewn points joined. */
  private ccdOf(): ClothCcd {
    if (!this.ccd) {
      const m = (this.tangleMesh ??= untangleMesh(this.n, this.tris, this.stitches));
      // Tacked points get no exception: one tacked flat onto a triangle (no offset) and let pass it went through it by millimetres, and its edges with it.
      this.ccd = new ClothCcd(this.n, this.tris, m.root, this.x.buffer instanceof SharedArrayBuffer ? shareArray : undefined);
      this.ccd.split = this.ccdSplit;
      this.ccd.fillSplit = this.ccdFillSplit;
    }
    return this.ccd;
  }

  /** The ccd arrays as the helpers hold them (clothCcd's version), and the step's ends and meeting buffers they read. */
  private ccdHeld = -1;
  private ccdX0: Float64Array | null = null;
  private ccdX1: Float64Array | null = null;
  private ccdHits: Float64Array[] = [];

  /** The self-contact group as the helpers hold it (SelfContacts' version), and their list buffers. */
  private selfHeld = -1;
  private selfLists: HelperLists[] = [];

  /** Self contact's lists made by point over the helper threads (SelfContacts.split). */
  private selfSplit: SelfSplit = (g, x, L) => {
    const count = g.particles.length;
    const pool = count >= ClothSim.splitFrom && x === this.x ? this.helpers() : null;
    if (!pool) return false;
    const S = this.self;
    if (this.selfLists.length !== pool.helpers) {
      this.selfLists = Array.from({ length: pool.helpers }, () => ({ active: shareArray(new Int32Array(count)), ends: shareArray(new Int32Array(count + 1)), cand: shareArray(new Int32Array(1 << 16)), candD: shareArray(new Float64Array(1 << 16)) }));
      this.selfHeld = -1;
    }
    if (this.selfHeld !== S.version) {
      if (!pool.update(this, { self: { group: S.group()!, lists: this.selfLists, moved: S.movedSince } })) return false;
      this.selfHeld = S.version;
    }
    const ctl = pool.ctl, parts = pool.helpers + 1;
    ctl[CTL_I0] = count; ctl[CTL_I1] = parts;
    pool.start(CMD_SELF_LIST);
    const full = g as SelfGroup & { triStamp: Int32Array; stampGen: number };
    full.stampGen = listRange(g, x, 0, Math.floor(count / parts), full.triStamp, full.stampGen, L, true);
    pool.join();
    // In order: each helper's lists after this thread's (one whose lists outgrew its buffers is listed again here, and given more room).
    let grow = false;
    for (let h = 0; h < pool.helpers; h++) {
      const found = ctl[CTL_HITS + h];
      if (found < 0) {
        full.stampGen = listRange(g, x, Math.floor(((h + 1) * count) / parts), Math.floor(((h + 2) * count) / parts), full.triStamp, full.stampGen, L, true);
        grow = true;
        continue;
      }
      const hl = this.selfLists[h], base = L.candStart[L.count], n = hl.ends[found];
      if (base + n > L.cand.length) {
        const len = Math.max(2 * L.cand.length, base + n);
        const c = new Int32Array(len); c.set(L.cand.subarray(0, base)); L.cand = c;
        const d = new Float64Array(len); d.set(L.candD.subarray(0, base)); L.candD = d;
      }
      L.cand.set(hl.cand.subarray(0, n), base); L.candD.set(hl.candD.subarray(0, n), base);
      for (let q = 0; q < found; q++) { L.active[L.count + q] = hl.active[q]; L.candStart[L.count + q + 1] = base + hl.ends[q + 1]; }
      L.count += found;
    }
    if (grow) for (const hl of this.selfLists) {
      if (hl.cand.length >= L.candStart[L.count]) continue;
      hl.cand = shareArray(new Int32Array(2 * L.candStart[L.count])); hl.candD = shareArray(new Float64Array(hl.cand.length));
      this.selfHeld = -1;
    }
    return true;
  };

  /** Self contact's look ahead split by active point over the helper threads (SelfContacts.search). */
  private selfSearch: SelfSearch = (g, x, mv, reach2, reachHair, F) => {
    const count = g.activeCount;
    const pool = count >= ClothSim.splitFrom && x === this.x ? this.helpers() : null;
    if (!pool) return false;
    const S = this.self;
    if (this.selfHeld !== S.version || this.selfLists.length !== pool.helpers) {
      if (this.selfLists.length !== pool.helpers) {
        const np = S.group()!.particles.length;
        this.selfLists = Array.from({ length: pool.helpers }, () => ({ active: shareArray(new Int32Array(np)), ends: shareArray(new Int32Array(np + 1)), cand: shareArray(new Int32Array(1 << 16)), candD: shareArray(new Float64Array(1 << 16)) }));
      }
      if (!pool.update(this, { self: { group: S.group()!, lists: this.selfLists, moved: S.movedSince } })) return false;
      this.selfHeld = S.version;
    }
    const ctl = pool.ctl, parts = pool.helpers + 1;
    ctl[CTL_I0] = count; ctl[CTL_I1] = parts;
    pool.params[PAR_REACH2] = reach2; pool.params[PAR_REACH_HAIR] = reachHair;
    pool.start(CMD_SELF_SEARCH);
    searchRange(g, x, mv, 0, Math.floor(count / parts), reach2, reachHair, F);
    pool.join();
    return true;
  };

  /** The triangle hashes the helpers hold (by id), the entries each was handed with, and each thread's counts and cursors. */
  private hashIds = new Map<BoxHash, number>();
  private hashList: (BoxHash & { entries: Int32Array })[] = [];
  private hashSent: Int32Array[] = [];
  private hashCounts: Int32Array[] = [];
  private hashCursors: Int32Array[] = [];
  private hashesHeld = false;

  /** A triangle hash built over the helper threads (clothKernels.buildBoxHash). */
  private hashSplit: BoxHashSplit = (H, x, nt, reach, invCell, start, entries) => {
    const pool = nt >= ClothSim.splitFrom && x === this.x ? this.helpers() : null;
    if (!pool) return false;
    const buckets = start.length - 1, threads = pool.helpers + 1;
    let id = this.hashIds.get(H);
    if (id === undefined) { id = this.hashList.length; this.hashIds.set(H, id); this.hashList.push(H as BoxHash & { entries: Int32Array }); this.hashesHeld = false; }
    if (!this.hashCounts.length || this.hashCounts[0].length < buckets + 1) {
      this.hashCounts = Array.from({ length: threads }, () => shareArray(new Int32Array(buckets + 1)));
      this.hashCursors = Array.from({ length: threads }, () => shareArray(new Int32Array(buckets)));
      this.hashesHeld = false;
    }
    const held = () => {
      if (this.hashesHeld) return true;
      const list = this.hashList.map((h) => ({ tris: h.tris, box: h.box, range: h.range, mask: h.mask, entries: h.entries }));
      this.hashSent = list.map((h) => h.entries);
      if (!pool.update(this, { hashes: { list, counts: this.hashCounts, cursors: this.hashCursors } })) return false;
      this.hashesHeld = true;
      return true;
    };
    if (!held()) return false;
    const ctl = pool.ctl;
    ctl[CTL_I0] = id; ctl[CTL_I1] = nt; ctl[CTL_I2] = threads;
    pool.params[PAR_REACH] = reach; pool.params[PAR_INV_CELL] = invCell;
    pool.start(CMD_HASH_COUNT);
    const c0 = this.hashCounts[0];
    c0.fill(0, 0, buckets + 1);
    boxHashCount(H, x, 0, Math.floor(nt / threads), reach, invCell, c0);
    pool.join();
    // Each bucket's entries: this thread's triangles, then each helper's, in order.
    start[0] = 0;
    for (let b = 0; b < buckets; b++) {
      let at = start[b];
      for (let j = 0; j < threads; j++) { this.hashCursors[j][b] = at; at += this.hashCounts[j][b + 1]; }
      start[b + 1] = at;
    }
    const E = entries(start[buckets]);
    // Entries made anew for this build: the helpers are handed them (if they cannot be, this thread fills alone).
    if (E !== this.hashSent[id]) { this.hashesHeld = false; if (!held()) { boxHashFill(H, 0, nt, start.slice(0, buckets), E); return true; } }
    pool.start(CMD_HASH_FILL);
    boxHashFill(H, 0, Math.floor(nt / threads), this.hashCursors[0], E);
    pool.join();
    return true;
  };

  /** The layer groups as the helpers hold them (LayerContacts' version). */
  private layersHeld = -1;

  /** A layer group's loop split by particle over the helper threads (LayerContacts.split). */
  private layerSplit = (gi: number, count: number, look: LayerLook): boolean => {
    const pool = count >= ClothSim.splitFrom ? this.helpers() : null;
    if (!pool) return false;
    const L = this.layers;
    if (this.layersHeld !== L.version) {
      if (!pool.update(this, { layers: { ...L.arrays(), contactN: this.contactN, contactPush: this.contactPush, contactMu: this.contactMu, contactDisp: this.contactDisp } })) return false;
      this.layersHeld = L.version;
    }
    const ctl = pool.ctl, par = pool.params, parts = pool.helpers + 1;
    ctl[CTL_I0] = count; ctl[CTL_I1] = parts; ctl[CTL_I2] = gi; ctl[CTL_I3] = look.settled ? 1 : 0;
    par[PAR_REACH] = look.reach; par[PAR_MAX_DEPTH] = look.maxDepth; par[PAR_THICK] = look.thick;
    pool.start(CMD_LAYER);
    layerRange(L.arrays().groups[gi], L.buffers(this.x, this.prev, this.contactN, this.contactPush, this.contactMu, this.contactDisp), look, 0, Math.floor(count / parts));
    pool.join();
    return true;
  };

  /** Hands the helpers continuous collision's arrays if they do not hold these (its version) yet. */
  private ccdHand(pool: ClothPool, ccd: ClothCcd): boolean {
    if (!this.ccdX0) {
      this.ccdX0 = shareArray(new Float64Array(3 * this.n)); this.ccdX1 = shareArray(new Float64Array(3 * this.n));
      this.ccdHits = Array.from({ length: pool.helpers }, () => shareArray(new Float64Array(HIT_CAP * HIT_SIZE)));
      this.ccdCounts = Array.from({ length: pool.helpers + 1 }, () => shareArray(new Int32Array(ccd.arrays().start.length)));
      this.ccdCursors = Array.from({ length: pool.helpers + 1 }, () => shareArray(new Int32Array(ccd.arrays().start.length)));
      this.ccdHeld = -1;
    }
    if (this.ccdHeld === ccd.version) return true;
    if (!pool.update(this, { ccd: { ...ccd.arrays(), x0: this.ccdX0, x1: this.ccdX1!, hits: this.ccdHits, counts: this.ccdCounts, cursors: this.ccdCursors } })) return false;
    this.ccdHeld = ccd.version;
    return true;
  }

  private ccdCounts: Int32Array[] = [];
  private ccdCursors: Int32Array[] = [];

  /** A continuous-collision look's hash counted and filled over the helper threads (clothCcd.CcdFillSplit). */
  private ccdFillSplit: CcdFillSplit = (kind, count, look, start, entries) => {
    const pool = count >= ClothSim.splitFrom * 4 ? this.helpers() : null;
    const ccd = this.ccd;
    if (!pool || !ccd || !this.ccdHand(pool, ccd)) return false;
    const ctl = pool.ctl, par = pool.params, threads = pool.helpers + 1, buckets = start.length - 1;
    ctl[CTL_I0] = kind === 't' ? 0 : 1; ctl[CTL_I1] = count; ctl[CTL_I2] = threads; ctl[CTL_I3] = look.mask; ctl[CTL_I4] = look.useNear ? 1 : 0;
    par[PAR_R0] = look.r0; par[PAR_R0 + 1] = look.r1; par[PAR_R0 + 2] = look.r2; par[PAR_R0 + 3] = look.r3; par[PAR_R0 + 4] = look.r4; par[PAR_R0 + 5] = look.r5;
    par[PAR_INV_CELL] = look.invCell; par[PAR_INV_COARSE] = look.invCoarse;
    pool.start(CMD_CCD_COUNT);
    const A = ccd.arrays(), c0 = this.ccdCounts[0], mine = Math.floor(count / threads);
    c0.fill(0);
    if (kind === 't') triCount(A, look, 0, mine, c0); else edgeCount(A, look, 0, mine, c0);
    pool.join();
    start[0] = 0;
    for (let b = 0; b < buckets; b++) {
      let at = start[b];
      for (let j = 0; j < threads; j++) { this.ccdCursors[j][b] = at; at += this.ccdCounts[j][b + 1]; }
      start[b + 1] = at;
    }
    const E = entries(start[buckets]);
    // Entries made anew for this look: the helpers are handed them (if they cannot be, this thread fills alone).
    if (!this.ccdHand(pool, ccd)) { if (kind === 't') triFill(ccd.arrays(), look, 0, count, start.slice(0, buckets), E); else edgeFill(ccd.arrays(), look, 0, count, start.slice(0, buckets), E); return true; }
    pool.start(CMD_CCD_FILL);
    if (kind === 't') triFill(A, look, 0, mine, this.ccdCursors[0], E); else edgeFill(A, look, 0, mine, this.ccdCursors[0], E);
    pool.join();
    return true;
  };

  /** A continuous-collision look's loop split over the helper threads (clothCcd.CcdSplit). */
  private ccdSplit: CcdSplit = (kind, count, look, x0, x1, own) => {
    const pool = count >= ClothSim.splitFrom * 4 ? this.helpers() : null;
    const ccd = this.ccd;
    if (!pool || !ccd) return null;
    if (!this.ccdHand(pool, ccd)) return null;
    this.ccdX0!.set(x0);
    const ownX1 = x1 === this.x;
    if (!ownX1) this.ccdX1!.set(x1);
    const ctl = pool.ctl, par = pool.params, parts = pool.helpers + 1;
    ctl[CTL_I0] = count; ctl[CTL_I1] = parts; ctl[CTL_I3] = look.mask; ctl[CTL_I4] = look.useNear ? 1 : 0; ctl[CTL_I5] = look.anyTangled ? 1 : 0; ctl[CTL_I6] = ownX1 ? 0 : 1;
    par[PAR_R0] = look.r0; par[PAR_R0 + 1] = look.r1; par[PAR_R0 + 2] = look.r2; par[PAR_R0 + 3] = look.r3; par[PAR_R0 + 4] = look.r4; par[PAR_R0 + 5] = look.r5;
    par[PAR_INV_CELL] = look.invCell; par[PAR_INV_COARSE] = look.invCoarse;
    pool.start(kind === 'pt' ? CMD_CCD_PT : CMD_CCD_EE);
    const out: Hit[] = [];
    own(0, Math.floor(count / parts), out);
    pool.join();
    // In order: this thread's share first, then each helper's (one that found more than its buffer holds is looked at again here).
    for (let h = 0; h < pool.helpers; h++) {
      const found = ctl[CTL_HITS + h];
      if (found < 0) { own(Math.floor(((h + 1) * count) / parts), Math.floor(((h + 2) * count) / parts), out); continue; }
      const buf = this.ccdHits[h];
      for (let q = 0; q < found; q++) {
        const o = HIT_SIZE * q;
        out.push({ v0: buf[o], v1: buf[o + 1], v2: buf[o + 2], v3: buf[o + 3], c0: buf[o + 4], c1: buf[o + 5], c2: buf[o + 6], c3: buf[o + 7], nx: buf[o + 8], ny: buf[o + 9], nz: buf[o + 10] });
      }
    }
    return out;
  };

  /**
   * Nothing through cloth over the substeps since the last look: what met is
   * moved back (clothCcd), and what it moved goes on at the speed of where it
   * ended up from where the stretch began.
   */
  private collideAlong(span: number) {
    const x = this.x, from = this.ccdFrom;
    this.ccdSince = 0;
    this.ccdOwed = false;
    if (!from) { this.ccdFrom = Float64Array.from(x); return; }
    const before = this.ccdBefore;
    before.set(x);
    const st = this.ccdOf().resolve(from, x, this.w);
    this.ccdTotals.calls++; this.ccdTotals.met += st.met; this.ccdTotals.pushes += st.pushes; this.ccdTotals.zoneCalls += st.zones ? 1 : 0; this.ccdTotals.frozen += st.frozen ? 1 : 0; this.ccdTotals.zonePoints += st.zonePoints;
    if (st.met) {
      const v = this.v;
      for (let i = 0; i < this.n; i++) {
        const k = 3 * i;
        if (x[k] === before[k] && x[k + 1] === before[k + 1] && x[k + 2] === before[k + 2]) continue;
        // Damp velocity derived from CCD pushbacks (0.5x) so post-contact/tack re-projections
        // and CCD impact responses never pump energy into a permanent limit cycle.
        for (let c = 0; c < 3; c++) v[k + c] = 0.5 * ((x[k + c] - from[k + c]) / span);
        this.prev[k] = x[k]; this.prev[k + 1] = x[k + 1]; this.prev[k + 2] = x[k + 2];
        this.skip[i] = 0;
      }
      // What it moved back off other cloth, back out of the bodies: one layer
      // pushed off another went into the body under it (a shirt's sleeve under
      // a jacket's, 1.4 mm into the elbow), and a look reads the state straight
      // after this pass, before any substep collides it again. That move is a
      // move of the cloth too, and the next look starts from where this one
      // ends: so it is looked along as well, from the uncrossed state this
      // pass left, or a point pushed out of a body through the cloth over it
      // stays through it.
      from.set(x);
      this.collide(CLOTH_THICKNESS, false);
      const again = this.ccdOf().resolve(from, x, this.w);
      this.ccdTotals.met += again.met; this.ccdTotals.pushes += again.pushes;
    }
    from.set(x);
  }

  /** Wind and still-air aerodynamic drag on each triangle, as an acceleration of its corners. */
  private externalForces(env: ClothEnv) {
    this.ext.fill(0);
    if (env.airDensity <= 0) return;
    const [wx0, wy0, wz0] = env.wind;
    const meanSpeed = Math.hypot(wx0, wy0, wz0);
    const hasMeanWind = meanSpeed > 0;
    const horizSpeed = Math.hypot(wx0, wy0);
    const doTurbulence = this.settled && meanSpeed >= 0.5 && horizSpeed >= 1e-4;
    const uxWind = horizSpeed >= 1e-4 ? wx0 / horizSpeed : 1;
    const uyWind = horizSpeed >= 1e-4 ? wy0 / horizSpeed : 0;
    const gustAt = hasMeanWind ? env.gustAt : undefined;
    const wakeCyls = doTurbulence ? this.wakeCylinders : null;
    const nWake = wakeCyls ? wakeCyls.length : 0;
    const simTime = this.time;
    const kaimalMod = doTurbulence
      ? 1.0 +
        0.14 * Math.sin(2 * Math.PI * 0.33 * simTime + 0.4) +
        0.08 * Math.sin(2 * Math.PI * 0.79 * simTime + 1.9)
      : 1.0;
    const recordAero = this.settled;
    if (recordAero) {
      for (let pi = 0; pi < this.pieces.length; pi++) this.pieceSubstepsCounted[pi]++;
    }
    const look: AirLook = { wx0, wy0, wz0, meanSpeed, hasMeanWind, doTurbulence, uxWind, uyWind, kaimalMod, simTime, recordAero, airDensity: env.airDensity, maxAccelPerSpeed: 0.35 / CLOTH_SUBSTEP };
    const nt = this.tris.length / 3;
    // Gusts and wakes are read here alone; without them, split by island over the helper threads if there are.
    const pool = !gustAt && nWake === 0 && this.islandShares ? this.helpers() : null;
    if (!pool) { airRange(this.air, look, 0, nt, gustAt, wakeCyls); return; }
    const par = pool.params;
    par[PAR_AIR] = wx0; par[PAR_AIR + 1] = wy0; par[PAR_AIR + 2] = wz0; par[PAR_AIR + 3] = meanSpeed; par[PAR_AIR + 4] = uxWind; par[PAR_AIR + 5] = uyWind;
    par[PAR_AIR + 6] = kaimalMod; par[PAR_AIR + 7] = simTime; par[PAR_AIR + 8] = env.airDensity; par[PAR_AIR + 9] = look.maxAccelPerSpeed;
    pool.ctl[CTL_I0] = (hasMeanWind ? 1 : 0) | (doTurbulence ? 2 : 0) | (recordAero ? 4 : 0);
    pool.start(CMD_AIR);
    airPlan(this.air, look, this.islandShares![0]);
    pool.join();
  }

  private settled = false;
  /** Warnings emitted while binding cross-cloth ties (e.g. a `toLine` naming no line on the target cloth). */
  readonly warnings: string[] = [];
  /** Set when the settle before the first frame ran out of time (SETTLE_BUDGET_MS): why, for the cloth's warnings. */
  settleCut: string | null = null;
  private buildPieceIds(): { piece: Int32Array; nPieces: number } {
    const piece = new Int32Array(this.n);
    let nPieces = 0;
    for (const pc of this.pieces) {
      for (const g of pc.model.groups) { for (const i of g.particles) piece[pc.base + i] = nPieces; nPieces++; }
    }
    return { piece, nPieces };
  }

  private buildTackLinks(): Int32Array | undefined {
    const nt = this.tackP.length;
    if (!nt) return undefined;
    const links = new Int32Array(2 * nt);
    for (let i = 0; i < nt; i++) { links[2 * i] = this.tackP[i]; links[2 * i + 1] = this.tackA[i]; }
    return links;
  }

  private packMirrorPairs(mir: MirrorCloth | null): Uint32Array | null {
    if (!mir) return null;
    const buf = new ArrayBuffer(12 * mir.list.length);
    const u = new Uint32Array(buf), f = new Float32Array(buf);
    for (let k = 0; k < mir.list.length; k++) {
      const i = mir.list[k];
      u[3 * k] = i;
      u[3 * k + 1] = mir.mirror[i];
      f[3 * k + 2] = mir.centreX[k];
    }
    return u;
  }

  /**
   * Async settle for interactive scene load: runs the 15-pass initial relaxation
   * on WebGPU when available, then finishes crossing/sewing checks via `settleNow`.
   */
  async settleNowAsync() {
    if (this.settled) return;
    if (
      this.time !== 0 ||
      this.carryHeld ||
      this.carryInvolved ||
      this.boards.active ||
      this.activeTackMask !== null ||
      !getClothGpuDevice()
    ) {
      this.settleNow();
      return;
    }
    this.prepareKinematicBend();
    const built = Float64Array.from(this.x);
    // Exempt genuinely as-built crossed piece pairs during GPU settle just like CPU settleNow().
    const tangle = (this.tangleMesh ??= untangleMesh(this.n, this.tris, this.stitches));
    const builtCrossed = findCrossings(built, tangle);
    if (builtCrossed.length > 0) {
      const { piece } = this.buildPieceIds();
      const freePairs = builtCrossed.map((c) => [piece[c.a], piece[this.tris[3 * c.t]]] as [number, number]).filter(([a, b]) => a !== b);
      // GpuSelf does not support per-pair freePairs exemptions during settle; fall back to CPU settle.
      if (freePairs.length > 0) {
        this.settleNow();
        return;
      }
      this.ccdOf().setFreePieces(null, []);
      this.self.setFreePieces(null, []);
    }
    const mir = mirrorCloth(this.n, this.x, this.w, this.edges, this.edgeRest, this.stitches, this.buildTackLinks());
    const mirrorPairs = this.packMirrorPairs(mir);
    const runner = this.getGpuRunner([0, 0, -9.81], mirrorPairs, true);
    if (!runner) {
      this.settleNow();
      return;
    }
    const poses = this.packCurrentPoses(1);
    const gpuState = {
      x: this.x, prev: this.prev, v: this.v, w: this.w,
      floatUntil: this.floatUntil, extra: this.self.extra, time: this.time,
      dampRate: this.dampRate, tangled: this.ccdOf().tangledPoint,
    };
    const ok = await runner.settleAsync(
      SETTLE_PASSES,
      poses,
      gpuState,
      this.x, this.prev, this.v,
    );
    if (!ok) {
      this.x.set(built);
      this.settleNow();
      return;
    }
    // Mirror CPU settleNow(): immediately rewind any crossing created by the unguarded
    // 15-pass settle before kinematic bending or sewing begins.
    this.ccdOf().setTangled(builtCrossed);
    const postSettleCcd = this.ccdOf().resolve(built, this.x, this.w);
    if (postSettleCcd.met) {
      if (mir) holdMirrored(mir, this.x);
      this.prev.set(this.x);
      this.v.fill(0);
      runner.invalidate();
    }
    // If a kinematic bend is pending, run any 15° collar/sew-on sewing first, then
    // run the entire smoothstep bend + fine settle on WebGPU with a single readback.
    if (this.kinematicBend && !this.kinematicBendDone && this.posedBy) {
      const stagedMask = this.stagedFinalPose?.mask ?? null;
      let hasSewingOrDrop = false;
      for (let k = 0; k < this.stitchGap.length; k++) {
        if (this.stitchOn[k] && this.stitchSew[k] > 0 && this.stitchGap[k] > 0.002) {
          if (stagedMask && (stagedMask[this.stitches[2 * k]] || stagedMask[this.stitches[2 * k + 1]])) continue;
          hasSewingOrDrop = true;
          break;
        }
      }
      if (!hasSewingOrDrop && this.tackSewEnd) {
        for (let i = 0; i < this.tackSewEnd.length; i++) {
          if (this.tackSewEnd[i] > 0 && !(stagedMask && stagedMask[this.tackP[i]])) { hasSewingOrDrop = true; break; }
        }
      }
      if (!hasSewingOrDrop) {
        for (const pc of this.pieces) {
          if (pc.model.drop?.length && !(stagedMask && stagedMask[pc.base])) { hasSewingOrDrop = true; break; }
        }
      }
      let bendRunner: ClothGpuRunner | null = runner;
      let bendGpuState = gpuState;
      let bendMirror = mir;
      if (hasSewingOrDrop) {
        // Sew collars / add-ons at 15° on CPU (only moving pieces simulate), then
        // rebuild the GPU runner with the closed stitches for fast WebGPU bending.
        const nc0 = this.colliders.length;
        for (let ci = 0; ci < nc0; ci++) {
          if (this.worldInit[ci]) this.prevWorld[ci].copy(this.world[ci]);
        }
        this.aim();
        this.settleNow(built, true);
        this.disposeGpu();
        this.gpuTried = false;
        const postMir = this.mirrored;
        const r2 = this.getGpuRunner([0, 0, -9.81], this.packMirrorPairs(postMir), true);
        if (r2) {
          bendRunner = r2;
          bendMirror = postMir;
          bendGpuState = {
            x: this.x, prev: this.prev, v: this.v, w: this.w,
            floatUntil: this.floatUntil, extra: this.self.extra, time: 0,
            dampRate: this.dampRate, tangled: this.ccdOf().tangledPoint,
          };
        } else {
          bendRunner = null;
        }
      }
      if (bendRunner) {
        const plan = this.kinematicBend;
        const [bodyWorld, geomWorld] = this.posedBy;
        const setPose = (ci: number, mat: THREE.Matrix4 | null, active: boolean) => this.setColliderPose(ci, mat, active);
        const bendW = this.computeKinematicBendMask();
        // Step linearly at <= 0.4° per single-substep pose update so the palm/fingers
        // move <= 2 mm per substep (well below palm half-thickness, preventing slicing
        // through the sleeve wall) and inner-crook folds move < 0.5 mm per substep.
        const K = Math.max(40, Math.min(220, Math.ceil(plan.maxDeltaDeg / 0.4)));
        const frames: { poses: Float32Array; steps: number; mirror: boolean }[] = [];
        const doMirror = bendMirror !== null;
        for (let k = 1; k <= K; k++) {
          const u = k / K;
          plan.applyProgress(u, bodyWorld, setPose, geomWorld);
          frames.push({ poses: this.packCurrentPoses(1), steps: 1, mirror: doMirror });
        }
        plan.finishToMonolithic(bodyWorld, setPose, geomWorld);
        for (let ci = 0; ci < this.colliders.length; ci++) {
          if (this.worldInit[ci]) this.prevWorld[ci].copy(this.world[ci]);
        }
        frames.push({ poses: this.packCurrentPoses(1), steps: Math.round(0.06 / CLOTH_SUBSTEP), mirror: doMirror });
        bendRunner.invalidate();
        const bendOk = await bendRunner.kinematicBendAsync(frames, { ...bendGpuState, w: bendW }, this.x, this.prev, this.v);
        if (bendOk) {
          this.kinematicBendDone = true;
          this.v.fill(0);
          this.prev.set(this.x);
          syncBendCurC(this.ks);
          this.restoreFinalPoseCloths();
        } else {
          // Restore drafted start and fall back cleanly to CPU settleNow().
          this.x.set(built);
          this.prev.set(built);
          this.v.fill(0);
          this.prepareKinematicBend();
          this.settleNow();
          this.disposeGpu();
          this.gpuTried = false;
          return;
        }
      }
    }
    const nc = this.colliders.length;
    for (let ci = 0; ci < nc; ci++) {
      if (this.worldInit[ci]) this.prevWorld[ci].copy(this.world[ci]);
    }
    this.aim();
    // When GPU kinematic bending already moved sleeves from 15° -> target pose,
    // pass the post-bend `this.x` as `preRelaxedBuilt` so `settleNow`'s initial
    // CCD resolve doesn't sweep 15° -> 80° in one step and snap sleeves back to 15°!
    this.settleNow(this.kinematicBendDone ? Float64Array.from(this.x) : built);
    // Destroy the pre-settle runner so Play rebuilds packed stitches/tacks/ties/self/ccd from post-settle state.
    this.disposeGpu();
    this.gpuTried = false;
  }

  /**
   * The settle, now: once the colliders are posed, so the cloth is first drawn
   * where it rests rather than where it was modelled (a bow's tails started
   * inside the gown and were drawn there until it played).
   */
  settleNow(preRelaxedBuilt?: Float64Array, skipKinematicBend = false) {
    if (this.settled) return;
    if (this.time !== 0) {
      this.settled = true;
      return;
    }
    if (this.settleInvolved()) return;
    // Cloth carried over a rebuild (carryCloths) as it was: held still while
    // the rest is sewn and settled, its seams as sewn as they were.
    const carryHeld = this.carryHeld, carryFree = this.carryFree, carryStitch = this.carryStitch;
    const isCarried = (i: number) => Boolean(carryHeld?.[i] || carryFree?.[i]);
    const fullW = carryHeld ? this.w.slice() : null;
    const carriedSew = carryStitch ? this.stitchSew.slice() : null, carriedGap = carryStitch ? this.stitchGap.slice() : null;
    const carriedV = carryHeld ? this.v.slice() : null;
    if (carryHeld) for (let i = 0; i < this.n; i++) if (carryHeld[i]) this.w[i] = 0;
    // Cloth that starts the same either side settles the same either side (clothMirrorSim).
    this.mirrored = carryHeld ? null : mirrorCloth(this.n, this.x, this.w, this.edges, this.edgeRest, this.stitches, this.buildTackLinks());
    // Untangling (clothUntangle) is not run yet: on garments the tacks, which
    // hold layers a fabric's thickness apart, pull back what it parts, and the
    // crossings grew (gathers and pleats 129 -> 711 over 300 steps; with tacks
    // left out of the steps, 129 -> 22). See plans/cloth-garment-rebuild.md.
    // Nothing passes through cloth from here on, not while it settles and is
    // sewn either (continuous collision, clothCcd): only where it was built
    // crossed is it free to move back through. Unguarded, a collar's end
    // pulled open by the wearer was dragged through the neckerchief under
    // it, and a knot's ends falling into place through the collar over them.
    if (!preRelaxedBuilt) this.prepareKinematicBend();
    const tangle = (this.tangleMesh ??= untangleMesh(this.n, this.tris, this.stitches));
    const builtCrossed = findCrossings(preRelaxedBuilt ?? this.x, tangle);
    this.ccdOf().setTangled(builtCrossed);
    // And while it is sewn into place, two pieces a builder made through each
    // other free of each other wholly: being sewn on is what carries a piece
    // out (a bow modelled through a gown's back).
    const { piece, nPieces } = this.buildPieceIds();
    const setFree = (pairs: [number, number][]) => { this.ccdOf().setFreePieces(pairs.length ? piece : null, pairs); this.self.setFreePieces(pairs.length ? piece : null, pairs); };
    // Two pieces, not a piece and itself: a pleat folded through itself is held at its crossings, as running.
    let freePairs = builtCrossed.map((c) => [piece[c.a], piece[this.tris[3 * c.t]]] as [number, number]).filter(([a, b]) => a !== b);
    setFree(freePairs);
    // Two pieces carried out of each other are held apart from then on, as
    // any other two: left free till the sewing was done, a handle carried out
    // of a sleeve fell back in through it, and the sleeve's folds held it there.
    let freeTris: Int32Array | null = null;
    const holdApart = () => {
      if (!freePairs.length) return;
      if (!freeTris) {
        const on = new Uint8Array(nPieces), T = this.tris, out: number[] = [];
        for (const [a, b] of freePairs) { on[a] = 1; on[b] = 1; }
        for (let t = 0; t < T.length / 3; t++) if (on[piece[T[3 * t]]]) out.push(t);
        freeTris = Int32Array.from(out);
      }
      const still = new Set<number>();
      for (const c of findCrossings(this.x, tangle, freeTris)) { const a = piece[c.a], b = piece[this.tris[3 * c.t]]; still.add(a * nPieces + b); still.add(b * nPieces + a); }
      const kept = freePairs.filter(([a, b]) => still.has(a * nPieces + b));
      if (kept.length === freePairs.length) return;
      freePairs = kept; freeTris = null;
      setFree(kept);
      // And what they crossed at is no longer left free either.
      this.ccdOf().setTangled(findCrossings(this.x, tangle));
    };
    const built = preRelaxedBuilt ?? Float64Array.from(this.x);
    if (!preRelaxedBuilt) {
      this.settle(CLOTH_SUBSTEP);
    }
    this.ccdOf().resolve(built, this.x, this.w);
    holdApart();
    // Held the same either side after collision too (the order it resolves contacts in is not).
    if (this.mirrored) holdMirrored(this.mirrored, this.x);
    this.ccdFrom = Float64Array.from(this.x);
    this.ccdSince = 0;
    // Cloth that starts apart and is sewn together (a piece sewn on, plain
    // cloth sewn up) is sewn before it is first drawn, as a paused scene
    // shows its cloth at rest: run through its sew time and a moment more,
    // then the clock starts with every stitch closed.
    const willBend = Boolean(this.kinematicBend && !this.kinematicBendDone);
    // Higher-layer cloths (`stagedFinalPose`, e.g. a layer-2 handbag over a layer-1
    // hoodie) are stashed during Stage 1 and sew/drop/pull in Stage 2 once the final pose is active.
    const stagedMask = willBend ? (this.stagedFinalPose?.mask ?? null) : null;
    const isStage1 = (i: number) => !stagedMask || stagedMask[i] === 0;
    let sewing = 0;
    // Not what was carried over still closing: it goes on closing as the scene runs, as it was.
    const openAll = (k: number) => this.stitchOn[k] && this.stitchSew[k] > 0 && this.stitchGap[k] > 0.002 && !carryStitch?.[k];
    const open = (k: number) => openAll(k) && isStage1(this.stitches[2 * k]) && isStage1(this.stitches[2 * k + 1]);
    for (let k = 0; k < this.stitchGap.length; k++) if (open(k)) sewing = Math.max(sewing, this.stitchSew[k]);
    if (this.tackSewEnd && !carryHeld) {
      for (let i = 0; i < this.tackSewEnd.length; i++) {
        if (this.tackSewEnd[i] > 0 && isStage1(this.tackP[i])) sewing = Math.max(sewing, this.tackSewEnd[i]);
      }
    }
    const dropped: number[] = [], deferredDropped: number[] = [];
    const activePulls: { p: number; route: number[][]; started: boolean }[] = [];
    const deferredPulls: { p: number; route: number[][]; started: boolean }[] = [];
    // Not what was carried over: dropped and pulled into place already.
    this.pieces.forEach((pc, pi) => {
      if (this.carryPiece?.[pi]) return;
      const stage1Piece = isStage1(pc.base);
      for (const i of pc.model.drop ?? []) (stage1Piece ? dropped : deferredDropped).push(pc.base + i);
      for (const pl of pc.model.pulls ?? []) {
        (stage1Piece ? activePulls : deferredPulls).push({ p: pc.base + pl.particle, route: [...(pl.via ?? []), pl.to], started: false });
      }
    });
    const deferPulls = deferredPulls.length > 0;
    // A point pulled or dropped into place is moved on its own, not with its mirror image.
    if (activePulls.length || dropped.length) this.mirrored = null;
    if (sewing > 0 || dropped.length || activePulls.length) {
      // Only what is being sewn on moves meanwhile: of the two pieces each
      // open stitch joins, the smaller (a piece onto a garment's panel, a
      // bag's side onto its other side); the rest is held still, so the
      // solver passes over it (sewn with all of it free, a scene's start
      // took a minute). But cloth laid out apart as cut pieces to be sewn up
      // (ClothModel.laidOut) is all sewn together, every piece moving: held,
      // its largest panel (a jacket's back) stayed where it was laid, 18 cm
      // behind the form, while the rest was sewn to it, and fell into place
      // once let go, its seams to it still open (a lined skirt's 12 cm) and
      // closing as the scene ran, through other cloth (a jacket's sleeves
      // through themselves at the underarm, 26 crossings).
      const n = this.n, root = Int32Array.from({ length: n }, (_, i) => i);
      const find = (i: number): number => { while (root[i] !== i) { root[i] = root[root[i]]; i = root[i]; } return i; };
      const T = this.tris;
      for (let t = 0; t < T.length; t += 3) { const a = find(T[t]), b = find(T[t + 1]), c = find(T[t + 2]); root[b] = a; root[c] = a; }
      const size = new Map<number, number>();
      for (let i = 0; i < n; i++) { const r = find(i); size.set(r, (size.get(r) ?? 0) + 1); }
      const moving = new Set<number>(), laidOut = new Uint8Array(n);
      for (const pc of this.pieces) if (pc.model.laidOut) laidOut.fill(1, pc.base, pc.base + pc.model.invMass.length);
      for (let k = 0; k < this.stitchGap.length; k++) {
        if (!open(k)) continue;
        const pa = this.stitches[2 * k], pb = this.stitches[2 * k + 1], a = find(pa), b = find(pb);
        // Never what was carried over, sewn already: what is sewn onto it moves.
        const ca = isCarried(pa), cb = isCarried(pb);
        if (ca === cb && laidOut[pa] && laidOut[pb]) { moving.add(a); moving.add(b); continue; }
        moving.add(ca !== cb ? (ca ? b : a) : (size.get(a) ?? 0) <= (size.get(b) ?? 0) ? a : b);
      }
      for (const i of dropped) moving.add(find(i));
      for (const pl of activePulls) moving.add(find(pl.p));
      if (this.tackSewEnd && !carryHeld) {
        for (let i = 0; i < this.tackSewEnd.length; i++) {
          if (this.tackSewEnd[i] > 0 && isStage1(this.tackP[i])) {
            if (!isCarried(this.tackP[i])) moving.add(find(this.tackP[i]));
            if (!isCarried(this.tackA[i])) moving.add(find(this.tackA[i]));
          }
        }
      }
      // Laid out as pieces, a piece's seams to itself (a sleeve's underarm, a
      // dart) are sewn once its seams to the others are: sewn all at once, a
      // sleeve laid out beside the arm closed into a tube there, over the top
      // of the arm by the armpit, which came out through its underarm seam
      // (left 46 mm open). Its cap set into the armhole first, as a tailor
      // sets a sleeve in flat, the seam then closes round the arm from the
      // armpit down. And a piece held to another (tacked: a lining inside its
      // shell) closes once that one has, inside it: closed together, a
      // sleeve's lining and the sleeve crossed in the crook of the elbow.
      const phases: { from: number; ks: number[] }[] = [];
      {
        const rank = new Map<number, number>(), hosts = new Map<number, Set<number>>();
        for (let i = 0; i < this.tackP.length; i++) {
          const a = find(this.tackP[i]), b = find(this.tackA[i]);
          if (a !== b) (hosts.get(a) ?? hosts.set(a, new Set()).get(a)!).add(b);
        }
        // Each piece one past the deepest it is held to (a guard on how deep, against a loop).
        const rankOf = (c: number, depth = 0): number => {
          const have = rank.get(c);
          if (have !== undefined) return have;
          let r = 0;
          if (depth < 8) for (const h of hosts.get(c) ?? []) r = Math.max(r, rankOf(h, depth + 1) + 1);
          rank.set(c, r);
          return r;
        };
        const selfByRank: number[][] = [];
        const interSeed: number[] = [];
        let first = 0;
        for (let k = 0; k < this.stitchGap.length; k++) {
          if (!open(k)) continue;
          const pa = this.stitches[2 * k], pb = this.stitches[2 * k + 1];
          if (laidOut[pa] && laidOut[pb] && find(pa) === find(pb)) (selfByRank[rankOf(find(pa))] ??= []).push(k);
          else { first = Math.max(first, this.stitchSew[k]); interSeed.push(pa, pb); }
        }
        // Nothing sewn first: its seams to itself from the start, as before.
        let from = first;
        if (from > 0 && selfByRank.some((ks) => ks?.length)) {
          // Mesh adjacency (for topological dart detection and geodesic zipping from sewn seams).
          const adj: [number, number][][] = Array.from({ length: n }, () => []);
          const nbr: Set<number>[] = Array.from({ length: n }, () => new Set<number>());
          const E = this.edges, ER = this.edgeRest;
          for (let e = 0; e < ER.length; e++) {
            const a = E[2 * e], b = E[2 * e + 1], l = ER[e];
            adj[a].push([b, l]); adj[b].push([a, l]);
            nbr[a].add(b); nbr[b].add(a);
          }
          // Identify dart chains: self-stitches whose endpoints are joined by parallel mesh edges
          // into a chain that meets at a dart tip (endpoints sharing a mesh neighbor, or a mesh edge).
          // Darts shape a piece (e.g. an elbow bend or shoulder cap) without closing it into a tube,
          // so sewing them in phase 0 (as a tailor sews darts flat) pre-shapes the piece before its
          // tube-closing seam zips around the limb.
          const isDartStitch = new Uint8Array(this.stitchGap.length);
          for (const ks of selfByRank) {
            if (!ks?.length) continue;
            const m = ks.length;
            const byVert = new Map<number, number[]>();
            for (let i = 0; i < m; i++) {
              const pa = this.stitches[2 * ks[i]], pb = this.stitches[2 * ks[i] + 1];
              (byVert.get(pa) ?? byVert.set(pa, []).get(pa)!).push(i);
              (byVert.get(pb) ?? byVert.set(pb, []).get(pb)!).push(i);
            }
            const chainAdj: number[][] = Array.from({ length: m }, () => []);
            const isTip = new Uint8Array(m);
            for (let i = 0; i < m; i++) {
              const a1 = this.stitches[2 * ks[i]], b1 = this.stitches[2 * ks[i] + 1];
              if (nbr[a1].has(b1)) isTip[i] = 1;
              else for (const v of nbr[a1]) if (nbr[b1].has(v)) { isTip[i] = 1; break; }
              const cand = new Set<number>();
              for (const v of nbr[a1]) for (const j of byVert.get(v) ?? []) if (j > i) cand.add(j);
              for (const j of cand) {
                const a2 = this.stitches[2 * ks[j]], b2 = this.stitches[2 * ks[j] + 1];
                if ((nbr[a1].has(a2) && nbr[b1].has(b2)) || (nbr[a1].has(b2) && nbr[b1].has(a2))) {
                  chainAdj[i].push(j); chainAdj[j].push(i);
                }
              }
            }
            const seen = new Uint8Array(m);
            for (let i = 0; i < m; i++) {
              if (seen[i]) continue;
              const comp: number[] = [];
              let hasTip = false;
              const q = [i]; seen[i] = 1;
              while (q.length) {
                const u = q.pop()!; comp.push(u);
                if (isTip[u]) hasTip = true;
                for (const v of chainAdj[u]) if (!seen[v]) { seen[v] = 1; q.push(v); }
              }
              if (hasTip) for (const u of comp) isDartStitch[ks[u]] = 1;
            }
          }
          // Geodesic distance along each piece's mesh from its already-sewn inter-panel seams,
          // so a tube-closing self-seam (a sleeve's underarm) zips closed progressively from the
          // sewn boundary outward instead of pulling the far end shut across a bent limb.
          const dist = new Float64Array(n).fill(Infinity);
          const heap: [number, number][] = [];
          const push = (d: number, u: number) => {
            heap.push([d, u]);
            let i = heap.length - 1;
            while (i > 0) {
              const p = (i - 1) >> 1;
              if (heap[p][0] <= heap[i][0]) break;
              const tmp = heap[p]; heap[p] = heap[i]; heap[i] = tmp; i = p;
            }
          };
          const pop = (): [number, number] => {
            const top = heap[0], last = heap.pop()!;
            if (heap.length) {
              heap[0] = last;
              let i = 0;
              for (;;) {
                const l = 2 * i + 1, r = l + 1;
                let s = i;
                if (l < heap.length && heap[l][0] < heap[s][0]) s = l;
                if (r < heap.length && heap[r][0] < heap[s][0]) s = r;
                if (s === i) break;
                const tmp = heap[i]; heap[i] = heap[s]; heap[s] = tmp; i = s;
              }
            }
            return top;
          };
          for (const u of interSeed) if (dist[u] > 0) { dist[u] = 0; push(0, u); }
          while (heap.length) {
            const [d, u] = pop();
            if (d > dist[u]) continue;
            for (const [v, l] of adj[u]) {
              const nd = d + l;
              if (nd < dist[v]) { dist[v] = nd; push(nd, v); }
            }
          }
          const WAVES = 12;
          for (const rawKs of selfByRank) {
            const ks = rawKs?.filter((k) => !isDartStitch[k]);
            if (!ks?.length) continue;
            let longest = 0;
            const compMax = new Map<number, number>();
            for (const k of ks) {
              this.stitchOn[k] = 0;
              longest = Math.max(longest, this.stitchSew[k]);
              const pa = this.stitches[2 * k], pb = this.stitches[2 * k + 1], c = find(pa);
              const dk = Math.min(dist[pa], dist[pb]);
              if (Number.isFinite(dk)) compMax.set(c, Math.max(compMax.get(c) ?? 0, dk));
            }
            const stagger = longest;
            const buckets: number[][] = Array.from({ length: WAVES }, () => []);
            let usedWaves = 1;
            for (const k of ks) {
              const pa = this.stitches[2 * k], pb = this.stitches[2 * k + 1], c = find(pa);
              const dm = compMax.get(c) ?? 0, dk = Math.min(dist[pa], dist[pb]);
              const u = dm > 1e-6 && Number.isFinite(dk) ? Math.min(1, dk / dm) : 0;
              const b = Math.min(WAVES - 1, Math.floor(u * WAVES));
              buckets[b].push(k);
              if (b + 1 > usedWaves) usedWaves = b + 1;
            }
            let maxEnd = from + longest;
            for (let b = 0; b < WAVES; b++) {
              if (!buckets[b].length) continue;
              const start = from + (usedWaves > 1 ? (b / (WAVES - 1)) * stagger : 0);
              for (const k of buckets[b]) {
                if (usedWaves > 1) this.stitchSew[k] *= 0.4;
                maxEnd = Math.max(maxEnd, start + this.stitchSew[k]);
              }
              phases.push({ from: start, ks: buckets[b] });
            }
            from = maxEnd;
          }
          phases.sort((a, b) => a.from - b.from);
        }
        sewing = Math.max(sewing, from);
      }
      const held = this.w.slice(), floats = this.floatUntil.slice();
      for (let i = 0; i < n; i++) if (!moving.has(find(i)) && !carryFree?.[i]) this.w[i] = 0;
      // In longer steps than a running scene's: only drawn together and let hang here.
      const env: ClothEnv = { gravity: [0, 0, -9.81], wind: [0, 0, 0], airDensity: 1.2 };
      this.externalForces(env);
      // What moves meanwhile floats until its seams are closed, then falls
      // into place: a hood's crown sewn round the head before it settles on
      // it (falling while sewn, it tipped off backwards).
      for (let i = 0; i < n; i++) if (moving.has(find(i))) this.floatUntil[i] = sewing;
      this.recomputeMaxFloatUntil();
      // No faster than a step's travel under the cloth's thickness, so what
      // falls into place in these long steps cannot pass through cloth (a
      // neckerchief dropped onto a puffer fell in behind its front).
      const vMax = (0.8 * CLOTH_THICKNESS) / PRESEW_STEP, v = this.v;
      // Arranged once it is sewn: each pulled point drawn to its place, held,
      // let go, and the cloth left to settle.
      const pullFrom = sewing + PULL_WAIT, pullTo = pullFrom + PULL_TIME, letGo = pullTo + PULL_HOLD;
      const end = activePulls.length ? letGo + PRESEW_REST : sewing + PRESEW_REST + (dropped.length ? DROP_TIME : 0);
      // Its last rest in the running scene's own steps: in long ones a stiff
      // piece is held softer (a cap's peak sagged, and rose again once the
      // scene ran), so it settles here where the scene will hold it.
      const fineFrom = end - PRESEW_REST;
      let span = 0;
      const started = performance.now();
      for (let t = 0; t < end;) {
        if (performance.now() - started > SETTLE_BUDGET_MS) {
          this.settleCut = `sewing and settling stopped after ${SETTLE_BUDGET_MS / 1000} s, ${t.toFixed(2)} of ${end.toFixed(2)} s in; the rest is sewn as the scene runs. It starts through itself or other cloth in ${builtCrossed.length} places: pieces sewn on placed through each other, or layers drawn inside one another.`;
          break;
        }
        const h = t >= fineFrom ? CLOTH_SUBSTEP : PRESEW_STEP;
        // Then each from where it is to nothing over its own sew time, as gap' (1 - time / sew').
        while (phases.length && t >= phases[0].from) {
          const T0 = this.time;
          for (const k of phases.shift()!.ks) {
            const a = 3 * this.stitches[2 * k], b = 3 * this.stitches[2 * k + 1], S = this.stitchSew[k];
            this.stitchOn[k] = 1; this.stitchSew[k] = T0 + S;
            this.stitchGap[k] = (Math.hypot(this.x[a] - this.x[b], this.x[a + 1] - this.x[b + 1], this.x[a + 2] - this.x[b + 2]) * (T0 + S)) / S;
          }
        }
        this.substep(h, env, true);
        if (this.mirrored) { holdMirrored(this.mirrored, this.x, this.prev); holdMirroredVel(this.mirrored, this.v); }
        if (activePulls.length && t >= letGo && t < letGo + h) for (const pl of activePulls) this.w[pl.p] = held[pl.p];
        if (activePulls.length && t >= pullFrom && t < letGo) {
          const f = Math.min(1, (t - pullFrom) / PULL_TIME), e = f * f * (3 - 2 * f);
          for (const pl of activePulls) {
            const k = 3 * pl.p;
            // Held as a hand holds it: the cloth gives, not the hand (moved
            // with its own mass, the cloth pulled it most of the way back).
            this.w[pl.p] = 0;
            // From where it is, through its route, by length.
            if (!pl.started) { pl.route.unshift([this.x[k], this.x[k + 1], this.x[k + 2]]); pl.started = true; }
            const R = pl.route, cum = [0];
            for (let q = 1; q < R.length; q++) cum.push(cum[q - 1] + Math.hypot(R[q][0] - R[q - 1][0], R[q][1] - R[q - 1][1], R[q][2] - R[q - 1][2]));
            const want = e * cum[cum.length - 1];
            let q = 1;
            while (q < R.length - 1 && cum[q] < want) q++;
            const u = cum[q] > cum[q - 1] ? (want - cum[q - 1]) / (cum[q] - cum[q - 1]) : 1;
            for (let c = 0; c < 3; c++) this.x[k + c] = R[q - 1][c] + (R[q][c] - R[q - 1][c]) * u;
          }
        }
        // Only in the long steps (in the scene's own, as it settles, held back so it was still falling when the scene began).
        if (h === PRESEW_STEP) for (let i = 0; i < n; i++) {
          const k = 3 * i, sp = Math.hypot(v[k], v[k + 1], v[k + 2]);
          if (sp > vMax) { const f = vMax / sp; v[k] *= f; v[k + 1] *= f; v[k + 2] *= f; }
        }
        // Over several of these long steps at a time (CCD_EVERY of them, in
        // the fine ones as long a while): the guarantee is the same at any.
        span += h;
        // Collision too is held the same either side (the order it resolves
        // contacts in is not): cloth sewn into a crease (an armpit) touched
        // there, and one side settled a micron off the other's mirror image.
        if (span >= CCD_EVERY * PRESEW_STEP - 1e-9) { this.collideAlong(span); span = 0; holdApart(); if (this.mirrored) { holdMirrored(this.mirrored, this.x, this.prev); holdMirroredVel(this.mirrored, this.v); } }
        t += h;
      }
      if (span > 0) { this.collideAlong(span); if (this.mirrored) { holdMirrored(this.mirrored, this.x, this.prev); holdMirroredVel(this.mirrored, this.v); } }
      // Never leave an arrange pull frozen mid-air if SETTLE_BUDGET_MS cut the loop before `letGo`.
      if (activePulls.length && activePulls.some((pl) => pl.started && this.w[pl.p] === 0 && held[pl.p] > 0)) {
        for (const pl of activePulls) this.w[pl.p] = held[pl.p];
        for (let r = 0; r < 24; r++) this.substep(CLOTH_SUBSTEP, env, true);
        this.collideAlong(24 * CLOTH_SUBSTEP);
      }
      this.activeTackMask = null;
      if (stagedMask && this.tackSewEnd) {
        let anyLeft = false;
        for (let i = 0; i < this.tackSewEnd.length; i++) {
          if (isStage1(this.tackP[i])) this.tackSewEnd[i] = 0;
          else if (this.tackSewEnd[i] > 0) anyLeft = true;
        }
        if (!anyLeft) { this.tackSewGap = null; this.tackSewEnd = null; }
      } else {
        this.tackSewGap = null; this.tackSewEnd = null;
      }
      // Let go: what was held weighs again.
      this.w.set(held);
      this.time = 0; this.accumulator = 0;
      // Sewn now: what moved. What was held still (a zip that closes as the
      // scene starts) closes over its sew time from where it is, as before;
      // marked closed too, it snapped shut on the first step and flung what
      // was sewn on beside it.
      const x = this.x;
      // What the time allowed stopped before it was begun closes over its own sew time as the scene runs.
      const unbegun = new Uint8Array(this.stitchGap.length);
      for (const ph of phases) for (const k of ph.ks) { unbegun[k] = 1; this.stitchOn[k] = 1; }
      for (let k = 0; k < this.stitchGap.length; k++) {
        const a = this.stitches[2 * k], b = this.stitches[2 * k + 1];
        const gap = Math.hypot(x[3 * a] - x[3 * b], x[3 * a + 1] - x[3 * b + 1], x[3 * a + 2] - x[3 * b + 2]);
        if (gap < 0.002 || (!unbegun[k] && moving.has(find(a)) && moving.has(find(b)))) { this.stitchSew[k] = 0; this.stitchGap[k] = 0; } else this.stitchGap[k] = gap;
      }
      for (let i = 0; i < n; i++) this.floatUntil[i] = moving.has(find(i)) ? 0 : floats[i];
      this.recomputeMaxFloatUntil();
      this.v.fill(0); this.prev.set(this.x);
    }
    // Articulated-bone kinematic pose draping (after 15° relaxation & sewing, before arrange pulls / 80°-posed cloths).
    if (skipKinematicBend) return;
    if (this.kinematicBend && !this.kinematicBendDone) {
      this.runKinematicBendCpu(holdApart);
      this.restoreFinalPoseCloths(() => {
        // Re-detect crossings BEFORE Stage-2 settle/sewing so cloths modelled through
        // a sleeve (e.g. clothUntangleSleeve) are free of it while sewing carries them out.
        const postCrossed = findCrossings(this.x, tangle);
        this.ccdOf().setTangled(postCrossed);
        freePairs = postCrossed.map((c) => [piece[c.a], piece[this.tris[3 * c.t]]] as [number, number]).filter(([a, b]) => a !== b);
        freeTris = null;
        setFree(freePairs);
      });
    }
    // Sew/drop/pull Stage-2 higher-layer cloths (e.g. a layer-2 handbag over a layer-1 hoodie)
    // once monolithic target-pose arms are active, pinning all non-moving garments so they do not sag.
    let postSew = 0;
    for (let k = 0; k < this.stitchGap.length; k++) if (openAll(k)) postSew = Math.max(postSew, this.stitchSew[k]);
    if (postSew > 0 || deferredDropped.length || (deferPulls && deferredPulls.length)) {
      this.mirrored = null;
      const n = this.n, held = this.w.slice(), floats = this.floatUntil.slice();
      const root = Int32Array.from({ length: n }, (_, i) => i);
      const find = (i: number): number => { while (root[i] !== i) { root[i] = root[root[i]]; i = root[i]; } return i; };
      const T = this.tris;
      for (let t = 0; t < T.length; t += 3) { const a = find(T[t]), b = find(T[t + 1]), c = find(T[t + 2]); root[b] = a; root[c] = a; }
      const size = new Map<number, number>();
      for (let i = 0; i < n; i++) { const r = find(i); size.set(r, (size.get(r) ?? 0) + 1); }
      const postMoving = new Set<number>();
      for (let k = 0; k < this.stitchGap.length; k++) {
        if (!openAll(k)) continue;
        const pa = this.stitches[2 * k], pb = this.stitches[2 * k + 1], a = find(pa), b = find(pb);
        const ca = isCarried(pa), cb = isCarried(pb);
        postMoving.add(ca !== cb ? (ca ? b : a) : (size.get(a) ?? 0) <= (size.get(b) ?? 0) ? a : b);
      }
      for (const i of deferredDropped) postMoving.add(find(i));
      if (deferPulls) for (const pl of deferredPulls) postMoving.add(find(pl.p));
      for (let i = 0; i < n; i++) if (!postMoving.has(find(i))) this.w[i] = 0;
      const env: ClothEnv = { gravity: [0, 0, -9.81], wind: [0, 0, 0], airDensity: 1.2 };
      this.externalForces(env);
      const vMax = (0.8 * CLOTH_THICKNESS) / PRESEW_STEP, v = this.v;
      const hasPulls = deferPulls && deferredPulls.length > 0;
      const pullFrom = postSew + PULL_WAIT, pullTo = pullFrom + PULL_TIME, letGo = pullTo + PULL_HOLD;
      const baseEnd = Math.max(postSew > 0 ? postSew + PRESEW_REST : 0, deferredDropped.length ? DROP_TIME : 0);
      const end = hasPulls ? Math.max(baseEnd, letGo + PRESEW_REST) : baseEnd;
      const fineFrom = end - PRESEW_REST;
      let span = 0;
      const started = performance.now();
      for (let t = 0; t < end;) {
        if (performance.now() - started > SETTLE_BUDGET_MS) break;
        const h = t >= fineFrom ? CLOTH_SUBSTEP : PRESEW_STEP;
        this.substep(h, env, true);
        if (hasPulls && t >= letGo && t < letGo + h) for (const pl of deferredPulls) this.w[pl.p] = held[pl.p];
        if (hasPulls && t >= pullFrom && t < letGo) {
          const f = Math.min(1, (t - pullFrom) / PULL_TIME), e = f * f * (3 - 2 * f);
          for (const pl of deferredPulls) {
            const k = 3 * pl.p;
            this.w[pl.p] = 0;
            if (!pl.started) { pl.route.unshift([this.x[k], this.x[k + 1], this.x[k + 2]]); pl.started = true; }
            const R = pl.route, cum = [0];
            for (let q = 1; q < R.length; q++) cum.push(cum[q - 1] + Math.hypot(R[q][0] - R[q - 1][0], R[q][1] - R[q - 1][1], R[q][2] - R[q - 1][2]));
            const want = e * cum[cum.length - 1];
            let q = 1;
            while (q < R.length - 1 && cum[q] < want) q++;
            const u = cum[q] > cum[q - 1] ? (want - cum[q - 1]) / (cum[q] - cum[q - 1]) : 1;
            for (let c = 0; c < 3; c++) this.x[k + c] = R[q - 1][c] + (R[q][c] - R[q - 1][c]) * u;
          }
        }
        if (h === PRESEW_STEP) for (let i = 0; i < n; i++) {
          const k = 3 * i, sp = Math.hypot(v[k], v[k + 1], v[k + 2]);
          if (sp > vMax) { const f = vMax / sp; v[k] *= f; v[k + 1] *= f; v[k + 2] *= f; }
        }
        span += h;
        if (span >= CCD_EVERY * PRESEW_STEP - 1e-9) { this.collideAlong(span); span = 0; holdApart(); }
        t += h;
      }
      if (span > 0) this.collideAlong(span);
      this.w.set(held);
      const x = this.x;
      for (let k = 0; k < this.stitchGap.length; k++) {
        if (!openAll(k)) continue;
        const a = this.stitches[2 * k], b = this.stitches[2 * k + 1];
        const gap = Math.hypot(x[3 * a] - x[3 * b], x[3 * a + 1] - x[3 * b + 1], x[3 * a + 2] - x[3 * b + 2]);
        if (gap < 0.002 || (postMoving.has(find(a)) && postMoving.has(find(b)))) { this.stitchSew[k] = 0; this.stitchGap[k] = 0; } else this.stitchGap[k] = gap;
      }
      for (let i = 0; i < n; i++) this.floatUntil[i] = postMoving.has(find(i)) ? 0 : floats[i];
      this.recomputeMaxFloatUntil();
      this.time = 0; this.accumulator = 0;
      this.v.fill(0); this.prev.set(this.x);
    }
    this.ccdOf().setFreePieces(null);
    this.self.setFreePieces(null);
    this.activeTackMask = null; this.tackSewGap = null; this.tackSewEnd = null;
    // Then nothing through cloth before it is first drawn: whatever its
    // builders modelled crossed, untangled, and from here kept so.
    this.untangle();
    this.mirrored = null;
    this.ccdFrom = Float64Array.from(this.x);
    this.ccdSince = 0;
    if (fullW) this.w.set(fullW);
    // Moving as it was, if it was: held still here, it was not stopped.
    if (carryHeld && carriedV) for (let i = 0; i < this.n; i++) if (carryHeld[i]) for (let c = 0; c < 3; c++) this.v[3 * i + c] = carriedV[3 * i + c];
    if (carryStitch && carriedSew && carriedGap) for (let k = 0; k < carryStitch.length; k++) if (carryStitch[k]) { this.stitchSew[k] = carriedSew[k]; this.stitchGap[k] = carriedGap[k]; }
    if (carryHeld) this.rebaseCarried();
    this.syncAeroBaselines();
    this.settled = true;
    // If a laid-out garment still has a closed-phase seam finishing its last few mm
    // (e.g. a lining shoulder corner), give it a brief live-cadence finish so the
    // scene starts with every seam shut.
    if (!carryHeld && this.pieces.some((pc) => pc.model.laidOut)) {
      const x = this.x;
      const stillOpen = () => {
        for (let k = 0; k < this.stitchGap.length; k++) {
          if (!this.stitchOn[k] || this.stitchSew[k] > 0) continue;
          const a = this.stitches[2 * k], b = this.stitches[2 * k + 1];
          if (Math.hypot(x[3 * a] - x[3 * b], x[3 * a + 1] - x[3 * b + 1], x[3 * a + 2] - x[3 * b + 2]) > 0.007) return true;
        }
        return false;
      };
      if (stillOpen()) {
        const env: ClothEnv = { gravity: [0, 0, -9.81], wind: [0, 0, 0], airDensity: 1.225 };
        const started = performance.now();
        for (let s = 0; s < 30 && stillOpen() && performance.now() - started <= SETTLE_BUDGET_MS; s++) {
          this.advance(0.02, env);
          this.collidePending();
        }
        this.time = 0; this.accumulator = 0;
        this.v.fill(0); this.prev.set(this.x);
        this.ccdFrom = Float64Array.from(this.x);
        this.ccdSince = 0;
      }
    }
  }

  /**
   * After a settle that carried cloth over (carryCloths): the clock goes on
   * from where the carried cloth was, and what was sewn and settled new has
   * its sewing, floating and ties put off by as long, so it carries on from
   * where it is as it would have from 0.
   */
  private rebaseCarried() {
    const T = this.carryClock, held = this.carryHeld!, free = this.carryFree!, carriedStitch = this.carryStitch!;
    this.carryHeld = this.carryFree = this.carryPiece = this.carryStitch = null; this.carryInvolved = null;
    if (T <= 0) return;
    for (let i = 0; i < this.n; i++) if (!held[i] && !free[i] && this.floatUntil[i] > 0) this.floatUntil[i] += T;
    for (let k = 0; k < carriedStitch.length; k++) {
      const sew = this.stitchSew[k];
      if (carriedStitch[k] || sew <= 0) continue;
      // gap (1 - (t - T) / sew) as gap' (1 - t / sew').
      this.stitchGap[k] *= (sew + T) / sew; this.stitchSew[k] = sew + T;
    }
    for (const tie of this.ties) {
      if (held[tie.p] || free[tie.p]) continue;
      const aw = tie.anchorWorld, sew = Math.max(1e-6, tie.sew);
      if (aw) tie.from = tie.from.map((f, c) => (f * (sew + T) - aw[c] * T) / sew);
      tie.sew = sew + T;
    }
    this.time = T; this.accumulator = this.carryAccumulator;
    this.recomputeMaxFloatUntil();
  }

  /** Synchronizes rest/current bend & edge baselines after settle/untangle/restore so frame 1 reports zero false strain jump. */
  private syncAeroBaselines() {
    const x = this.x;
    for (let k = 0; k < this.edgeRest.length; k++) {
      const a = 3 * this.edges[2 * k], b = 3 * this.edges[2 * k + 1];
      this.edgePrevLen[k] = Math.hypot(x[a] - x[b], x[a + 1] - x[b + 1], x[a + 2] - x[b + 2]);
    }
    this.bendPrevC.set(this.bendCurC);
    this.witnessInit.fill(0);
    this.witnessLastSnapTime.fill(-1);
    this.tieInit.fill(0);
    this.tieLastImpactTime.fill(-1);
    this.consumeAeroTelemetry(0, true);
  }

  /** What the last untangle found and left: crossings before, after, and steps taken. */
  untangled = { before: 0, after: 0, steps: 0 };
  private tangleMesh: UntangleMesh | null = null;

  /**
   * Shrinks every contour where cloth crosses cloth until none is left
   * (clothUntangle), each step guarded by continuous collision (clothCcd) so
   * it makes no new crossing elsewhere: only what lies near a crossing is left
   * free to come back through. Unguarded, a step that parted two sheets in one
   * place pushed them through each other in the next (tailored 11 crossings
   * to 874). The cloth's edges, tacks and closed stitches are held between
   * steps so it keeps its shape (Baraff, Witkin and Kass, "Untangling Cloth", 2003).
   */
  untangle() {
    const m = (this.tangleMesh ??= untangleMesh(this.n, this.tris, this.stitches)), was = Float64Array.from(this.x);
    const before = findCrossings(this.x, m).length;
    const r = this.untangleFor(UNTANGLE_BUDGET);
    // Kept only if it is better: on a pleated skirt and a boned gown's
    // spencer it left more than it found (56 to 70, 196 to 212).
    if (r.left > before) {
      this.x.set(was);
      const back = findCrossings(this.x, m);
      this.ccdOf().setTangled(back);
      r.left = back.length;
    }
    this.prev.set(this.x);
    this.v.fill(0);
    this.untangled = { before, after: r.left, steps: r.steps };
  }


  /**
   * Untangling steps for up to `budget` ms (see untangle): returns the
   * crossings left and the steps taken, and leaves what is near those free of
   * continuous collision.
   */
  private untangleFor(budget: number): { left: number; steps: number } {
    const m = (this.tangleMesh ??= untangleMesh(this.n, this.tris, this.stitches));
    const ccd = this.ccdOf();
    let crossings = findCrossings(this.x, m);
    let best = crossings.length;
    const bestX = Float64Array.from(this.x);
    let sinceBest = 0;
    let steps = 0;
    const dx = new Float64Array(3 * this.n), count = new Float64Array(this.n), x0 = new Float64Array(3 * this.n);
    // Its shape is held as it is now, not drawn to its cut lengths: the
    // modelled shape is not at them (the settle relaxes that), and hundreds of
    // passes toward them with no contact moved cloth through cloth themselves.
    const E = this.edges, X = this.x, held = new Float64Array(E.length / 2);
    for (let k = 0; k < held.length; k++) {
      const a = 3 * E[2 * k], b = 3 * E[2 * k + 1];
      held[k] = Math.hypot(X[a] - X[b], X[a + 1] - X[b + 1], X[a + 2] - X[b + 2]);
    }
    let near = crossings.length ? trianglesNear(this.x, m, crossings, UNTANGLE_REACH) : null;
    const region = new Uint8Array(this.n);
    const markRegion = () => { region.fill(0); if (near) for (const t of near) for (let q = 0; q < 3; q++) region[this.tris[3 * t + q]] = 1; };
    markRegion();
    const until = performance.now() + budget;
    // Contours shrunk first; where that stalls, regions moved through
    // (regionStep): a strap through a sleeve meets it along lines ending at
    // the strap's edges, which have no inside to shrink toward; then edges
    // drawn out of what they went into (edgeStep): a strap's edge pushed
    // through a sleeve's fold, at its crease.
    // Non-lift tacks are pinned to their host surface by `solveTacks` every pass;
    // mark them immovable during untangle displacement so `regionStep` moves the
    // free side of a crossing out to the tacked seam side instead of fighting `solveTacks`.
    const wUntangle = Float64Array.from(this.w);
    for (let ti = 0; ti < this.tackP.length; ti++) {
      if (!this.tackLift[ti]) wUntangle[this.tackP[ti]] = 0;
    }
    const modes = [contourStep, regionStep, edgeStep];
    let mode = 0;
    let cycleStartBest = best;
    const nextMode = (): boolean => {
      if (++mode < modes.length) return true;
      if (best < cycleStartBest) {
        cycleStartBest = best;
        mode = 0;
        return true;
      }
      return false;
    };
    for (let it = 0; it < UNTANGLE_MAX && crossings.length && performance.now() < until; it++) {
      ccd.setTangled(crossings);
      x0.set(this.x);
      if (!modes[mode](this.x, wUntangle, m, crossings, UNTANGLE_STEP, dx, count)) {
        if (!nextMode()) break;
        sinceBest = 0;
        continue;
      }
      for (let k = 0; k < dx.length; k++) this.x[k] += dx[k];
      // Held where it is untangling only: held everywhere, tacks not quite at
      // their places pulled thousands of points each step, all of which then
      // had to be checked for collision (most of a step's cost).
      for (let sp = 0; sp < 2; sp++) {
        for (let k = 0; k < held.length; k++) if (region[E[2 * k]] || region[E[2 * k + 1]]) this.project(E[2 * k], E[2 * k + 1], held[k], 0);
        for (let k = 0; k < this.stitchGap.length; k++) if (this.stitchOn[k] && this.stitchSew[k] <= 0 && (region[this.stitches[2 * k]] || region[this.stitches[2 * k + 1]])) this.project(this.stitches[2 * k], this.stitches[2 * k + 1], 0, 0);
        this.solveTacks(region);
        if (this.colliders.length) this.collide(CLOTH_THICKNESS, false, region);
      }
      // What the holding nudged by no more than rounding, put back: else all of it reads as moved, and the collision check below looked over the whole scene each step.
      for (let i = 0; i < this.n; i++) { const k = 3 * i; if (Math.abs(this.x[k] - x0[k]) + Math.abs(this.x[k + 1] - x0[k + 1]) + Math.abs(this.x[k + 2] - x0[k + 2]) < 1e-8) { this.x[k] = x0[k]; this.x[k + 1] = x0[k + 1]; this.x[k + 2] = x0[k + 2]; } }
      ccd.resolve(x0, this.x, this.w);
      steps++;
      // Re-tested near where it crossed; the whole every so often, and the near ones found again.
      if (steps % UNTANGLE_CHECK === 0) {
        crossings = findCrossings(this.x, m);
        if (crossings.length < best) {
          best = crossings.length;
          bestX.set(this.x);
          sinceBest = 0;
        } else {
          sinceBest += UNTANGLE_CHECK;
          if (sinceBest >= UNTANGLE_STALL) {
            this.x.set(bestX);
            if (!nextMode()) break;
            sinceBest = 0;
            crossings = findCrossings(this.x, m);
            near = crossings.length ? trianglesNear(this.x, m, crossings, UNTANGLE_REACH) : null;
            markRegion();
            continue;
          }
        }
        near = crossings.length ? trianglesNear(this.x, m, crossings, UNTANGLE_REACH) : null;
        markRegion();
      } else {
        crossings = findCrossings(this.x, m, near);
      }
    }
    crossings = findCrossings(this.x, m);
    // What could not be untangled stays free of continuous collision, to come apart as it runs.
    ccd.setTangled(crossings);
    return { left: crossings.length, steps };
  }

  /**
   * Relaxes initial 3D-vs-2D rest-length mismatches and contact penetrations
   * in place before the first substep, without turning those corrections into
   * particle velocity.
   */
  private settle(h: number) {
    const h2 = h * h;
    const doLayers = this.layers.active;
    for (let pass = 0; pass < SETTLE_PASSES; pass++) {
      this.prev.set(this.x);
      this.backend.resetLambdas();
      this.contactPush.fill(0);
      this.contactMu.fill(0);
      this.contactN.fill(0);
      this.contactDisp.fill(0);
      this.contactHeld.fill(0);
      for (let i = 0; i < this.n; i++) this.skip[i] = !this.w[i] ? 1 : 0;
      for (let sp = 0; sp < STRETCH_PASSES; sp++) {
        this.backend.settlePass(h2, sp === STRETCH_PASSES - 1);
        this.boards.solve(this.x, this.w);
        for (let k = 0; k < this.stitchGap.length; k++) {
          if (this.stitchOn[k] && this.stitchSew[k] <= 0) this.project(this.stitches[2 * k], this.stitches[2 * k + 1], 0, 0);
        }
        this.solveTacks();
        this.collide(CLOTH_THICKNESS, false);
      }
      this.collide(CLOTH_THICKNESS, true);
      if (doLayers) {
        this.layers.collide(this.x, this.prev, CLOTH_THICKNESS, this.contactN, this.contactPush, this.contactMu, this.contactDisp, pass === 0, true);
      }
      if (this.self.active) this.self.collide(this.x, this.prev, pass === 0);
      this.solveTacks();
      if (this.mirrored) holdMirrored(this.mirrored, this.x);
    }
    this.prev.set(this.x);
    this.v.fill(0);
    for (let ci = 0; ci < this.colliders.length; ci++) {
      if (this.worldInit[ci]) this.prevWorld[ci].copy(this.world[ci]);
    }
    this.aim();
  }

  private applyFriction() {
    const { x, prev, n, contactPush, contactN, contactMu, contactDisp, contactHeld } = this;
    for (let i = 0; i < n; i++) {
      const push = contactPush[i];
      if (push <= 0) continue;
      const k = 3 * i;
      let nx = contactN[k], ny = contactN[k + 1], nz = contactN[k + 2];
      const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (nl < 1e-12) continue;
      nx /= nl; ny /= nl; nz /= nl;
      // Relative slip against impulse-weighted collider/layer surface displacement.
      const invPush = 1 / push;
      const dx = (x[k] - prev[k]) - contactDisp[k] * invPush;
      const dy = (x[k + 1] - prev[k + 1]) - contactDisp[k + 1] * invPush;
      const dz = (x[k + 2] - prev[k + 2]) - contactDisp[k + 2] * invPush;
      const dn = dx * nx + dy * ny + dz * nz;
      const tx = dx - dn * nx, ty = dy - dn * ny, tz = dz - dn * nz;
      const tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
      // contactMu[i] holds sum(mu * depth), so total Coulomb tangential budget is contactMu[i].
      const rem = contactMu[i] - contactHeld[i];
      if (tl > 1e-12 && rem > 0) {
        const take = Math.min(tl, rem), s = take / tl;
        x[k] -= tx * s; x[k + 1] -= ty * s; x[k + 2] -= tz * s;
        contactHeld[i] += take;
      }
    }
  }

  private substep(h: number, env: ClothEnv, skipSettleCheck = false) {
    if (!skipSettleCheck && !this.settled) this.settleNow();
    const { x, prev, v, w, ext, n } = this;
    const [gx, gy, gz] = env.gravity;
    this.time += h;
    const t = this.time;
    // Held by a hand: drawn toward where it is pulled, no faster than a hand
    // pulls cloth, and made heavy rather than fixed, so what it meets still
    // pushes it (fixed, it went through the head and dragged a hood's folds
    // through each other; on a spring, friction on the head held it still).
    if (this.grabbed >= 0 && this.grabTo) {
      const k = 3 * this.grabbed, dx = this.grabTo[0] - x[k], dy = this.grabTo[1] - x[k + 1], dz = this.grabTo[2] - x[k + 2];
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz), step = Math.min(1, (GRAB_SPEED * h) / Math.max(d, 1e-12));
      for (let gi = 0; gi < this.grabPatch.length; gi++) {
        const gp = this.grabPatch[gi], gk = 3 * gp.p, s = step * gp.wt;
        x[gk] += dx * s; x[gk + 1] += dy * s; x[gk + 2] += dz * s;
        const keep = 1 - gp.wt;
        v[gk] *= keep; v[gk + 1] *= keep; v[gk + 2] *= keep;
      }
    }
    if (this.zips.length) this.runZips(h);
    // Predict.
    for (let i = 0; i < n; i++) {
      if (!w[i]) continue;
      const g = t < this.floatUntil[i] ? 0 : 1;
      const k = 3 * i;
      v[k] += h * (g * gx + ext[k]); v[k + 1] += h * (g * gy + ext[k + 1]); v[k + 2] += h * (g * gz + ext[k + 2]);
      prev[k] = x[k]; prev[k + 1] = x[k + 1]; prev[k + 2] = x[k + 2];
      x[k] += h * v[k]; x[k + 1] += h * v[k + 1]; x[k + 2] += h * v[k + 2];
    }
    const h2 = h * h;
    this.contactPush.fill(0);
    this.contactMu.fill(0);
    this.contactN.fill(0);
    this.contactDisp.fill(0);
    this.contactHeld.fill(0);
    for (let i = 0; i < n; i++) this.skip[i] = !w[i] ? 1 : this.clearBudget[i] <= 0 ? 0 : 1;
    const doLayers = this.layers.active;
    this.layerTick = (this.layerTick + 1) % 2;
    // Stretch, then bend: distance constraints with compliance, coupled with
    // contact and Coulomb friction each pass so points held by friction pull
    // their neighbours in subsequent passes rather than stretching the edges
    // between them at the end of the substep.
    this.backend.resetLambdas();
    for (let ti = 0; ti < this.ties.length; ti++) this.ties[ti].lambda = 0;
    for (let pass = 0; pass < STRETCH_PASSES; pass++) {
      // Distances, elastics, limits, boning, then bends. Bends every pass:
      // once a substep, a stiff piece (a board, heavy leather) bent however
      // stiff its material, held to what one pass could do.
      this.backend.pass(h2, this.time, pass === STRETCH_PASSES - 1);
      // Boards held to their shape in their plane, once a substep (a few
      // passes of the rest hold a cloth, not a board; every pass cost a cap
      // a sixth of a second a simulated second and held it no better).
      if (pass === STRETCH_PASSES - 1 && this.boards.active) { this.solveTacks(); this.boards.solve(x, w); }
      // Stitches close from their starting gap to nothing over the sew time.
      // A zip's pairs only where it is done up, those its slider has just
      // run together closing from where they were.
      for (let k = 0; k < this.stitchGap.length; k++) {
        if (!this.stitchOn[k]) continue;
        const sew = this.stitchSew[k];
        this.project(this.stitches[2 * k], this.stitches[2 * k + 1], sew <= 0 ? this.stitchClose[k] : this.stitchGap[k] * (1 - Math.min(1, t / sew)), 0);
      }
      if (this.zips.length) this.sliderThroats();
      // Ties: project inside each pass so incident edges converge against the
      // true anchored position without inflating tieLoads() by STRETCH_PASSES.
      for (let ti = 0; ti < this.ties.length; ti++) {
        const tie = this.ties[ti];
        if (tie.broken) continue;
        const i = tie.p, k = 3 * i, f = tie.from, aw = tie.anchorWorld;
        const s = aw ? Math.min(1, t / Math.max(1e-6, tie.sew)) : 0;
        const tx = aw ? f[0] + (aw[0] - f[0]) * s : f[0], ty = aw ? f[1] + (aw[1] - f[1]) * s : f[1], tz = aw ? f[2] + (aw[2] - f[2]) * s : f[2];
        const dx = tx - x[k], dy = ty - x[k + 1], dz = tz - x[k + 2];
        x[k] += dx; x[k + 1] += dy; x[k + 2] += dz;
        tie.lambda += Math.sqrt(dx * dx + dy * dy + dz * dz) / (h2 * Math.max(1e-12, w[i]));
      }
      this.solveTacks();
      this.collide(CLOTH_THICKNESS, false);
      // And on the last pass of every substep: pass === 0 steps the rebuild
      // counter once per substep so LayerContacts rebuilds every 4 substeps.
      if (doLayers && (pass === 0 || pass === STRETCH_PASSES - 1 || this.layerTick === 0)) {
        this.layers.collide(x, prev, CLOTH_THICKNESS, this.contactN, this.contactPush, this.contactMu, this.contactDisp, pass === 0, false, this.settled);
      }
      // Once a substep, on the last pass: the constraints have moved the cloth
      // by then, and friction after it holds what this sets.
      if (this.self.active && pass === STRETCH_PASSES - 1) this.self.collide(x, prev, true, this.settled);
      this.solveTacks();
      if (!skipSettleCheck || t >= this.maxFloatUntil) this.applyFriction();
    }
    this.collide(CLOTH_THICKNESS, true);
    if (doLayers) this.layers.collide(x, prev, CLOTH_THICKNESS, this.contactN, this.contactPush, this.contactMu, this.contactDisp, false, false, this.settled);
    this.solveTacks();
    if (!skipSettleCheck || t >= this.maxFloatUntil) this.applyFriction();
    this.collide(CLOTH_THICKNESS, false);
    if (doLayers) this.layers.collide(x, prev, CLOTH_THICKNESS, this.contactN, this.contactPush, this.contactMu, this.contactDisp, false, false, this.settled);
    this.clampTacksAboveHost();
    // Velocities from the post-contact, post-friction positions: strongly
    // damped and bounded to terminal free-fall speed over the post-float release
    // window so 3D-vs-2D rest-length reconciliation does not turn into momentum.
    const gMag = Math.sqrt(gx * gx + gy * gy + gz * gz);
    const wMag = Math.sqrt(env.wind[0] * env.wind[0] + env.wind[1] * env.wind[1] + env.wind[2] * env.wind[2]);
    const dampArr = h === CLOTH_SUBSTEP ? this.invHDampFine : h === PRESEW_STEP ? this.invHDampPresew : null;
    const dampRates = this.dampRate;
    const checkFloat = this.maxFloatUntil > 0 && t < this.maxFloatUntil + 0.35;
    if (!checkFloat) {
      if (dampArr) {
        for (let i = 0; i < n; i++) {
          const k = 3 * i, d = dampArr[i];
          v[k] = (x[k] - prev[k]) * d;
          v[k + 1] = (x[k + 1] - prev[k + 1]) * d;
          v[k + 2] = (x[k + 2] - prev[k + 2]) * d;
        }
      } else {
        for (let i = 0; i < n; i++) {
          const k = 3 * i, d = Math.exp(-dampRates[i] * h) / h;
          v[k] = (x[k] - prev[k]) * d;
          v[k + 1] = (x[k + 1] - prev[k + 1]) * d;
          v[k + 2] = (x[k + 2] - prev[k + 2]) * d;
        }
      }
    } else {
      const fu = this.floatUntil;
      for (let i = 0; i < n; i++) {
        const k = 3 * i;
        const d = dampArr ? dampArr[i] : Math.exp(-dampRates[i] * h) / h;
        let vx = (x[k] - prev[k]) * d;
        let vy = (x[k + 1] - prev[k + 1]) * d;
        let vz = (x[k + 2] - prev[k + 2]) * d;
        // Apply post-float velocity cap only to particles that actually floated while sewing (`floatUntil[i] > 0`).
        const fui = fu[i];
        if (fui > 0) {
          const tr = t > fui ? t - fui : 0;
          if (tr < 0.35) {
            const rate = 1 + 40 * Math.exp(-tr / 0.08);
            const extra = Math.exp(-(rate - 1) * h);
            vx *= extra; vy *= extra; vz *= extra;
            const cap = gMag / rate + wMag + 0.25;
            const s2 = vx * vx + vy * vy + vz * vz;
            if (s2 > cap * cap) {
              const sc = cap / Math.sqrt(s2);
              vx *= sc; vy *= sc; vz *= sc;
            }
          }
        }
        v[k] = vx;
        v[k + 1] = vy;
        v[k + 2] = vz;
      }
    }
    if (this.settled && env.airDensity > 0) {
      this.sampleSubstepAeroTelemetry(h, env);
    }
    if (this.settled && env.garmentFragility && env.garmentFragility > 0 && t > 0.25) {
      this.checkSeamRips(env.garmentFragility, env.garmentSeed ?? 1);
    }
  }

  /**
   * Under badly-madeness, over-strained garment seams pop (`stitchOn[k] = 0`)
   * and over-tensioned ties snap. Neighbouring stitches then take the load,
   * producing a natural progressive seam rip with zero topology rebuild.
   */
  private checkSeamRips(fragility: number, seed: number) {
    const f = Math.min(1, Math.max(0, fragility));
    const t = this.time;
    const stitchCount = this.stitchOn.length;
    if (stitchCount > 0) {
      if (!this.stitchOverload || this.stitchOverload.length !== stitchCount) {
        this.stitchOverload = new Uint8Array(stitchCount);
      }
      const x = this.x;
      const stitches = this.stitches;
      const fu = this.floatUntil;
      const baseGap = 0.0014 + (1 - f) * 0.0065;
      for (let k = 0; k < stitchCount; k++) {
        // Skip already-open stitches, seams still sewing closed (t < sewTime),
        // and zippers currently closing (stitchClose > 0).
        if (!this.stitchOn[k]) continue;
        if (this.stitchSew[k] > 0 && t < this.stitchSew[k]) continue;
        if (this.stitchClose[k] > 0) continue;
        const ia = stitches[2 * k], ib = stitches[2 * k + 1];
        if (fu[ia] > t || fu[ib] > t) continue;
        const a = ia * 3, b = ib * 3;
        const dx = x[b] - x[a], dy = x[b + 1] - x[a + 1], dz = x[b + 2] - x[a + 2];
        const d2 = dx * dx + dy * dy + dz * dz;
        // Fast deterministic per-stitch scatter in [0.65, 1.35]
        let h = ((k + 1) * 2654435761 ^ (seed * 2246822519)) >>> 0;
        h = Math.imul(h ^ (h >>> 15), 1 | h) >>> 0;
        const scatter = 0.65 + 0.7 * (h / 4294967296);
        const maxGap = baseGap * scatter;
        if (d2 > maxGap * maxGap) {
          const c = this.stitchOverload[k] + 1;
          if (c >= 3) {
            this.stitchOn[k] = 0;
            this.stitchOverload[k] = 0;
          } else {
            this.stitchOverload[k] = c;
          }
        } else if (this.stitchOverload[k] > 0) {
          this.stitchOverload[k] = 0;
        }
      }
    }
    if (this.ties.length > 0) {
      const baseTieN = 4 + (1 - f) * 28;
      for (let ti = 0; ti < this.ties.length; ti++) {
        const tie = this.ties[ti];
        if (tie.broken || t < tie.sew + 0.05) continue;
        let h = ((ti + 10001) * 2654435761 ^ (seed * 2246822519)) >>> 0;
        h = Math.imul(h ^ (h >>> 15), 1 | h) >>> 0;
        const limit = baseTieN * (0.65 + 0.7 * (h / 4294967296));
        if (tie.lambda > limit) {
          tie.broken = true;
          tie.lambda = 0;
        }
      }
    }
  }

  private recomputeMaxFloatUntil() {
    let m = 0;
    const fu = this.floatUntil;
    for (let i = 0; i < fu.length; i++) if (fu[i] > m) m = fu[i];
    this.maxFloatUntil = m;
  }

  /**
   * Tacks: what is sewn onto a garment (pockets, loops, a belt) held at
   * `offset` out along the normal of the garment's triangle under it, at its
   * barycentric point (w0, w1, w2). Both ways, by inverse mass: a belt drawn
   * tight takes the garment in, a pocket's weight hangs on it. A `lift` tack
   * holds only from sliding and from sinking under its offset.
   */
  /** Each tack drawn to its place (only those whose point is in `only`, if given): clothKernels.solveTacksRange, on the backend. */
  private solveTacks(only: Uint8Array | null = null) {
    if (!this.tackP.length) return;
    if (!this.activeTackMask) {
      this.backend.tacks(only);
      return;
    }
    if (only) {
      const combined = new Uint8Array(this.n);
      for (let i = 0; i < this.n; i++) combined[i] = only[i] & this.activeTackMask[i];
      this.backend.tacks(combined);
    } else {
      this.backend.tacks(this.activeTackMask);
    }
    const sewEnd = this.tackSewEnd, sewGap = this.tackSewGap;
    if (!sewEnd || !sewGap || this.time <= 0) return;
    const { x, w, tackP, tackA, tackB, tackC, tackW0, tackW1, tackW2, tackOff, tackLift } = this;
    const X = this.self.extra, t = this.time;
    for (let i = 0; i < tackP.length; i++) {
      const end = sewEnd[i];
      if (end <= 0) continue;
      const p = tackP[i];
      if (only && !only[p]) continue;
      const a = tackA[i], b = tackB[i], c = tackC[i];
      const ia = 3 * a, ib = 3 * b, ic = 3 * c, ip = 3 * p;
      const ux = x[ib] - x[ia], uy = x[ib + 1] - x[ia + 1], uz = x[ib + 2] - x[ia + 2];
      const vx = x[ic] - x[ia], vy = x[ic + 1] - x[ia + 1], vz = x[ic + 2] - x[ia + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (nl < 1e-12) continue;
      nx /= nl; ny /= nl; nz /= nl;
      const w0 = tackW0[i], w1 = tackW1[i], w2 = tackW2[i];
      const ex = X[p] + w0 * X[a] + w1 * X[b] + w2 * X[c];
      const off = tackOff[i] < 0 ? tackOff[i] - ex : tackOff[i] + ex;
      const tx = w0 * x[ia] + w1 * x[ib] + w2 * x[ic] + nx * off;
      const ty = w0 * x[ia + 1] + w1 * x[ib + 1] + w2 * x[ic + 1] + ny * off;
      const tz = w0 * x[ia + 2] + w1 * x[ib + 2] + w2 * x[ic + 2] + nz * off;
      let cx = x[ip] - tx, cy = x[ip + 1] - ty, cz = x[ip + 2] - tz;
      if (tackLift[i]) {
        const out = cx * nx + cy * ny + cz * nz;
        if (out > 0) { cx -= out * nx; cy -= out * ny; cz -= out * nz; }
      }
      const dist = Math.hypot(cx, cy, cz);
      const allow = sewGap[i] * Math.max(0, 1 - t / end);
      if (dist <= allow || dist < 1e-12) continue;
      const shrink = (dist - allow) / dist;
      cx *= shrink; cy *= shrink; cz *= shrink;
      const wp = w[p], wa = w[a], wb = w[b], wc = w[c];
      const ws = wp + w0 * w0 * wa + w1 * w1 * wb + w2 * w2 * wc;
      if (ws <= 0) continue;
      const invWs = 1 / ws, sp = wp * invWs;
      x[ip] -= sp * cx; x[ip + 1] -= sp * cy; x[ip + 2] -= sp * cz;
      const s0 = w0 * wa * invWs, s1 = w1 * wb * invWs, s2 = w2 * wc * invWs;
      x[ia] += s0 * cx; x[ia + 1] += s0 * cy; x[ia + 2] += s0 * cz;
      x[ib] += s1 * cx; x[ib + 1] += s1 * cy; x[ib + 2] += s1 * cz;
      x[ic] += s2 * cx; x[ic + 1] += s2 * cy; x[ic + 2] += s2 * cz;
    }
  }

  /**
   * Keeps outward-lying tacked particles (`tackOff > 0`, e.g. lapels, collars,
   * pockets, stands) at least `tackOff + extra` above their host triangle along
   * `+n` after final rigid-body collision has clamped the host triangle out of
   * the collider, without pushing the host triangle back into the collider.
   */
  private clampTacksAboveHost() {
    const { x, w, tackP, tackA, tackB, tackC, tackW0, tackW1, tackW2, tackOff, tackSewEnd } = this;
    if (!tackP.length) return;
    const X = this.self.extra, t = this.time;
    for (let i = 0; i < tackP.length; i++) {
      const baseOff = tackOff[i];
      if (baseOff <= 0) continue;
      if (tackSewEnd && tackSewEnd[i] > 0 && t < tackSewEnd[i]) continue;
      const p = tackP[i];
      if (w[p] <= 0) continue;
      const a = tackA[i], b = tackB[i], c = tackC[i];
      const ia = 3 * a, ib = 3 * b, ic = 3 * c, ip = 3 * p;
      const ux = x[ib] - x[ia], uy = x[ib + 1] - x[ia + 1], uz = x[ib + 2] - x[ia + 2];
      const vx = x[ic] - x[ia], vy = x[ic + 1] - x[ia + 1], vz = x[ic + 2] - x[ia + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (nl < 1e-12) continue;
      const invNl = 1 / nl;
      nx *= invNl; ny *= invNl; nz *= invNl;
      const w0 = tackW0[i], w1 = tackW1[i], w2 = tackW2[i];
      const off = baseOff + X[p] + w0 * X[a] + w1 * X[b] + w2 * X[c];
      const fx = w0 * x[ia] + w1 * x[ib] + w2 * x[ic];
      const fy = w0 * x[ia + 1] + w1 * x[ib + 1] + w2 * x[ic + 1];
      const fz = w0 * x[ia + 2] + w1 * x[ib + 2] + w2 * x[ic + 2];
      const h = (x[ip] - fx) * nx + (x[ip + 1] - fy) * ny + (x[ip + 2] - fz) * nz;
      if (h < off) {
        const lift = off - h;
        x[ip] += nx * lift; x[ip + 1] += ny * lift; x[ip + 2] += nz * lift;
      }
    }
  }


  /** One distance constraint, |xa - xb| = rest, with compliance alphaTilde (XPBD, one pass). */
  private project(a: number, b: number, rest: number, alphaTilde: number) {
    const { x, w } = this;
    const wa = w[a], wb = w[b], ws = wa + wb + alphaTilde;
    if (ws <= 0) return;
    const ia = 3 * a, ib = 3 * b;
    const dx = x[ia] - x[ib], dy = x[ia + 1] - x[ib + 1], dz = x[ia + 2] - x[ib + 2];
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len < 1e-12) return;
    const c = (len - rest) / ws, nx = dx / len, ny = dy / len, nz = dz / len;
    x[ia] -= wa * c * nx; x[ia + 1] -= wa * c * ny; x[ia + 2] -= wa * c * nz;
    x[ib] += wb * c * nx; x[ib + 1] += wb * c * ny; x[ib + 2] += wb * c * nz;
  }

  /**
   * Every particle kept `margin` clear of every collider, recording
   * impulse-weighted normals, friction, and surface displacement
   * (clothKernels.collideRange); split by point over the helper threads when
   * there are.
   */
  private collide(margin: number, updateBudget = true, only: Uint8Array | null = null) {
    const { x, w, n, prev, clearBudget, nearest, skip, activeCollideIdx } = this;
    const maxBudgetNear = 0.01 + CLOTH_THICKNESS;
    let nActive = 0;
    for (let i = 0; i < n; i++) {
      if (!w[i] || (only && !only[i])) continue;
      const k = 3 * i;
      if (skip[i]) {
        const cb = clearBudget[i];
        const dx = x[k] - prev[k], dy = x[k + 1] - prev[k + 1], dz = x[k + 2] - prev[k + 2];
        if (cb <= 0 || dx * dx + dy * dy + dz * dz >= cb * cb) skip[i] = 0;
        else continue;
      }
      activeCollideIdx[nActive++] = i;
      if (updateBudget) nearest[i] = maxBudgetNear;
    }
    // The colliders' poses as the loops read them.
    const nCol = this.colliders.length, PI = this.poseInv, PW = this.poseWorld, PP = this.posePrev;
    for (let ci = 0; ci < nCol; ci++) {
      if (!this.worldInit[ci]) continue;
      PI.set(this.inv[ci].elements, 16 * ci); PW.set(this.world[ci].elements, 16 * ci); PP.set(this.prevWorld[ci].elements, 16 * ci);
    }
    const pool = nActive >= ClothSim.splitFrom ? this.helpers() : null;
    if (!pool) collideRange(this.ks, 0, nActive, margin, updateBudget, this.substepMoveScale, CLOTH_THICKNESS, this.hitScratch);
    else {
      const parts = pool.helpers + 1, ctl = pool.ctl, par = pool.params;
      ctl[CTL_I0] = nActive; ctl[CTL_I1] = parts; ctl[CTL_I2] = updateBudget ? 1 : 0;
      par[PAR_MARGIN] = margin; par[PAR_MOVE_SCALE] = this.substepMoveScale; par[PAR_THICK] = CLOTH_THICKNESS;
      pool.start(CMD_COLLIDE);
      collideRange(this.ks, 0, Math.floor(nActive / parts), margin, updateBudget, this.substepMoveScale, CLOTH_THICKNESS, this.hitScratch);
      pool.join();
    }
    // At most a centimetre: a mesh's distance grid is exact only within a
    // band of its surface (beyond, it may read up to a cell long).
    if (updateBudget) {
      for (let i = 0; i < n; i++) {
        if (!w[i]) continue;
        if (skip[i]) {
          const k = 3 * i, dx = x[k] - prev[k], dy = x[k + 1] - prev[k + 1], dz = x[k + 2] - prev[k + 2];
          clearBudget[i] -= Math.sqrt(dx * dx + dy * dy + dz * dz);
        } else {
          clearBudget[i] = Math.min(0.01, nearest[i] - CLOTH_THICKNESS);
        }
      }
    }
  }

  /** Continuous collision over the substeps since it last looked (for deterministic test synchronization, never called by writeRender). */
  collidePending() { if (this.ccdSince) this.collideAlong(this.ccdSince * CLOTH_SUBSTEP); }

  /** Strictly read-only render vertex copy: never mutates physics or CCD state! */
  writeRender(out: Float64Array) {
    let o = 0;
    for (const { model, base } of this.pieces) {
      for (const g of model.groups) {
        for (const p of g.particles) { const k = 3 * (base + p); out[o++] = this.x[k]; out[o++] = this.x[k + 1]; out[o++] = this.x[k + 2]; }
      }
    }
  }

  /** The render groups, with where each starts in the render buffer. */
  renderLayout(): { name: string; vertadr: number; vertnum: number; elems: number[]; rgba: number[]; tint?: number; role?: GarmentPieceRole; interfacing?: InterfacingKind; material: FabricName; flat?: FlatPattern; trims?: ClothTrim[]; pattern?: ClothPatternPrint }[] {
    const out: ReturnType<ClothSim['renderLayout']> = [];
    let adr = 0;
    for (const { model } of this.pieces) for (const g of model.groups) {
      out.push({ name: g.name, vertadr: adr, vertnum: g.particles.length, elems: g.tris.slice(), rgba: g.rgba, ...(g.tint !== undefined ? { tint: g.tint } : {}), ...(g.role ? { role: g.role } : {}), ...(g.interfacing ? { interfacing: g.interfacing } : {}), material: g.material, flat: g.flat, trims: g.trims, pattern: g.pattern });
      adr += g.particles.length;
    }
    return out;
  }

  /**
   * A point of the cloth held and drawn toward `to` (world, metres), as a hand
   * pulls it while the scene runs (a hood pulled down), by its index as drawn
   * (writeRender's order); null lets it go, still.
   */
  grab(renderIndex: number | null, to: number[] | null) {
    let particle = -1;
    if (renderIndex !== null) {
      let o = 0;
      for (const { model, base } of this.pieces) for (const g of model.groups) {
        if (particle < 0 && renderIndex < o + g.particles.length) particle = base + g.particles[renderIndex - o];
        o += g.particles.length;
      }
    }
    if (particle !== this.grabbed) {
      if (this.grabPatch.length) {
        // Let go where it is, not flung by the last pull.
        for (const gp of this.grabPatch) {
          const k = 3 * gp.p;
          this.w[gp.p] = gp.origW;
          this.v[k] = this.v[k + 1] = this.v[k + 2] = 0;
        }
        this.grabPatch = [];
      }
      this.grabbed = particle;
      if (particle >= 0 && this.w[particle] > 0) {
        // Spread the finger pinch onto the immediate 1-ring edge neighbours so
        // tugging stiff cloth does not concentrate all impulse on one vertex.
        const patch = new Map<number, number>([[particle, 1]]);
        for (let e = 0; e < this.edges.length; e += 2) {
          const a = this.edges[e], b = this.edges[e + 1];
          const q = a === particle ? b : b === particle ? a : -1;
          if (q < 0 || !this.w[q]) continue;
          const rest = this.edgeRest[e >> 1];
          if (rest > 0.04) continue;
          const wt = 0.55 * Math.max(0.35, 1 - rest / 0.05);
          if (wt > (patch.get(q) ?? 0)) patch.set(q, wt);
        }
        for (const [p, wt] of patch) {
          const origW = this.w[p];
          const heavy = 1 + (GRAB_HEAVY - 1) * wt * wt;
          this.w[p] = origW / heavy;
          this.grabPatch.push({ p, origW, wt });
        }
      }
    }
    this.grabTo = particle >= 0 && to ? to.slice(0, 3) : null;
  }

  /**
   * Zips (ClothModel.zips). Each substep: a slider being moved goes on along
   * its zip toward where it is wanted, no faster than a hand pulls cloth, the
   * teeth it passes shutting under it and opening over it; and the pairs it
   * has run together close.
   */
  private runZips(h: number) {
    for (const z of this.zips) {
      if (z.want !== z.fastened) {
        const step = (GRAB_SPEED * h) / Math.max(z.length, 1e-3);
        z.fastened = z.want > z.fastened ? Math.min(z.want, z.fastened + step) : Math.max(z.want, z.fastened - step);
        this.shutZip(z);
      }
      for (const k of z.stitch) if (this.stitchClose[k] > 0) this.stitchClose[k] = Math.max(0, this.stitchClose[k] - ZIP_CLOSE_SPEED * h);
    }
  }

  /** A zip's pairs held where it is done up and let go above: those newly shut close from where they are. */
  private shutZip(z: ClothSim['zips'][number]) {
    const x = this.x;
    z.stitch.forEach((k, j) => {
      const on = z.at[j] <= z.fastened + 1e-9;
      if (on === !!this.stitchOn[k]) return;
      this.stitchOn[k] = on ? 1 : 0;
      if (!on) { this.stitchClose[k] = 0; return; }
      const a = 3 * this.stitches[2 * k], b = 3 * this.stitches[2 * k + 1];
      this.stitchSew[k] = 0;
      this.stitchClose[k] = Math.hypot(x[a] - x[b], x[a + 1] - x[b + 1], x[a + 2] - x[b + 2]);
    });
    if (Math.abs(z.fastened - z.selfFastened) > 0.04) this.rebuildSelfContacts();
  }

  /**
   * The slider's throat: in it, just over where the teeth meet, the two sides
   * held apart, wider toward its top, as a slider's wedge parts them. Above
   * it they hang as they will.
   */
  private sliderThroats() {
    const x = this.x;
    for (const z of this.zips) {
      const reach = SLIDER_LONG / Math.max(z.length, 1e-3);
      z.stitch.forEach((k, j) => {
        const above = z.at[j] - z.fastened;
        if (above <= 1e-9 || above > reach) return;
        const a = this.stitches[2 * k], b = this.stitches[2 * k + 1], ia = 3 * a, ib = 3 * b;
        const apart = SLIDER_THROAT * (above / reach), d = Math.hypot(x[ia] - x[ib], x[ia + 1] - x[ib + 1], x[ia + 2] - x[ib + 2]);
        if (d < apart && d > 1e-9) this.project(a, b, apart, 0);
      });
    }
  }

  /** Where along zip `z` (0-1 up its run) the cloth's line now comes nearest `p`, and how near (m). */
  private alongZip(z: ClothSim['zips'][number], p: number[], from = 0, to = 1): { at: number; d: number } {
    const x = this.x, mid = (j: number, c: number) => (x[3 * this.stitches[2 * z.stitch[j]] + c] + x[3 * this.stitches[2 * z.stitch[j] + 1] + c]) / 2;
    let best = { at: z.fastened, d: Infinity };
    for (let j = 0; j + 1 < z.stitch.length; j++) {
      if (z.at[j + 1] < from || z.at[j] > to) continue;
      const ax = mid(j, 0), ay = mid(j, 1), az = mid(j, 2), ux = mid(j + 1, 0) - ax, uy = mid(j + 1, 1) - ay, uz = mid(j + 1, 2) - az;
      const uu = ux * ux + uy * uy + uz * uz;
      // Not across a gap (two runs of one trim, each its own opening).
      if (uu > 0.05 * 0.05) continue;
      const u = uu > 0 ? Math.max(0, Math.min(1, ((p[0] - ax) * ux + (p[1] - ay) * uy + (p[2] - az) * uz) / uu)) : 0;
      const d = Math.hypot(ax + ux * u - p[0], ay + uy * u - p[1], az + uz * u - p[2]);
      if (d < best.d) best = { at: z.at[j] + (z.at[j + 1] - z.at[j]) * u, d };
    }
    return best;
  }

  /**
   * The zip whose slider, or the pull hanging below it, is at `point`
   * (world, m): within ZIP_REACH of its line from the pull's end to the
   * slider's top. -1 if none.
   */
  zipAt(point: number[]): number {
    let best = -1, bd = ZIP_REACH;
    this.zips.forEach((z, i) => {
      const L = Math.max(z.length, 1e-3), { d } = this.alongZip(z, point, z.fastened - PULL_HANGS / L, z.fastened + (0.5 * SLIDER_LONG) / L);
      if (d < bd) { bd = d; best = i; }
    });
    return best;
  }

  /**
   * Zip `zip`'s slider held and drawn toward `to` (world, m), as a hand pulls
   * it: it moves along the zip to where the cloth's line now comes nearest,
   * not off it; the cloth is not pulled. Null lets it go where it is.
   */
  grabZip(zip: number | null, to: number[] | null) {
    const was = this.zips[this.zipGrabbed];
    if (was && zip !== this.zipGrabbed) was.want = was.fastened;
    this.zipGrabbed = zip ?? -1;
    const z = this.zips[this.zipGrabbed];
    if (!z) return;
    z.want = to ? Math.max(0, Math.min(1, this.alongZip(z, to).at)) : z.fastened;
  }

  /** How far each zip is done up (0-1 from the bottom), by its cloth and its index in the garment's trims. */
  zipState(): { cloth: string; trim: number; fastened: number }[] {
    return this.zips.map((z) => ({ cloth: z.cloth, trim: z.trim, fastened: z.fastened }));
  }

  /** Does a zip up as far as `fastened` (0-1) at once, as it runs; false if the cloth has no such zip. */
  setZip(cloth: string, trim: number, fastened: number): boolean {
    const z = this.zips.find((q) => q.cloth === cloth && q.trim === trim);
    if (!z) return false;
    z.fastened = z.want = Math.max(0, Math.min(1, fastened));
    this.shutZip(z);
    return true;
  }

  renderSize(): number {
    return this.pieces.reduce((s, { model }) => s + model.groups.reduce((t, g) => t + g.particles.length, 0), 0);
  }

  /** The pull on each tie, newtons, as of the last substep. */
  tieLoads(): { name: string; newtons: number }[] {
    return this.ties.map((t) => ({ name: t.name, newtons: t.lambda }));
  }

  /**
   * Detects free boundary witness vertices (up to 4 per ClothModel, prioritizing
   * sharp free outline corners > 35° plus mid-leech) from `tris`, `stitches`, and `ties`.
   */
  private initAeroWitnesses() {
    const sewn = new Uint8Array(this.n);
    for (let k = 0; k < this.stitches.length; k++) sewn[this.stitches[k]] = 1;
    const tied = new Uint8Array(this.n);
    for (const t of this.ties) tied[t.p] = 1;

    // Global incident triangle and distance-edge adjacency per particle
    const globalTrisByVert: number[][] = Array.from({ length: this.n }, () => []);
    for (let t = 0; t < this.tris.length; t += 3) {
      const triIdx = t / 3;
      globalTrisByVert[this.tris[t]].push(triIdx);
      globalTrisByVert[this.tris[t + 1]].push(triIdx);
      globalTrisByVert[this.tris[t + 2]].push(triIdx);
    }
    const globalEdgesByVert: number[][] = Array.from({ length: this.n }, () => []);
    for (let k = 0; k < this.edges.length; k += 2) {
      const edgeIdx = k / 2;
      globalEdgesByVert[this.edges[k]].push(edgeIdx);
      globalEdgesByVert[this.edges[k + 1]].push(edgeIdx);
    }

    const wParticles: number[] = [];
    const wPiece: number[] = [];
    const wEffMass: number[] = [];
    const wTrisFlat: number[] = [];
    const wTriOffsets: number[] = [0];
    const wEdgesFlat: number[] = [];
    const wEdgeOffsets: number[] = [0];

    for (let pi = 0; pi < this.pieces.length; pi++) {
      const { model: m, base } = this.pieces[pi];
      const nv = m.invMass.length;
      if (nv === 0 || m.tris.length < 3) continue;

      // Count undirected triangle-edge shares within main cloth triangles (excluding tacked overlays)
      const triEnd = m.overlayTrisStart !== undefined ? m.overlayTrisStart : m.tris.length;
      const edgeShare = new Map<number, { a: number; b: number; count: number; dirA: number; dirB: number }>();
      for (let t = 0; t < triEnd; t += 3) {
        for (let e = 0; e < 3; e++) {
          const la = m.tris[t + e], lb = m.tris[t + ((e + 1) % 3)];
          const lo = la < lb ? la : lb, hi = la < lb ? lb : la;
          const key = lo * nv + hi;
          const cur = edgeShare.get(key);
          if (cur) cur.count++;
          else edgeShare.set(key, { a: lo, b: hi, count: 1, dirA: la, dirB: lb });
        }
      }

      // Build directed free boundary adjacency (unshared, unsewn)
      const outNext = new Map<number, number[]>();
      const inPrev = new Map<number, number[]>();
      for (const entry of edgeShare.values()) {
        if (entry.count !== 1) continue;
        const ga = base + entry.dirA, gb = base + entry.dirB;
        if (sewn[ga] && sewn[gb]) continue;
        (outNext.get(ga) ?? outNext.set(ga, []).get(ga)!).push(gb);
        (inPrev.get(gb) ?? inPrev.set(gb, []).get(gb)!).push(ga);
      }

      // Compute distance of each vertex in this piece to nearest pinned/tied anchor (preferring free fly edge!)
      const anchorPts: number[] = [];
      for (let lv = 0; lv < nv; lv++) {
        const gp = base + lv;
        if (tied[gp] || this.w[gp] <= 0) anchorPts.push(gp);
      }

      interface CandidateWitness {
        gp: number;
        turnDeg: number;
        anchorDist: number;
        score: number;
      }
      const sharpCorners: CandidateWitness[] = [];
      const smoothFree: CandidateWitness[] = [];

      for (let lv = 0; lv < nv; lv++) {
        const gp = base + lv;
        if (this.w[gp] <= 0 || tied[gp] || sewn[gp]) continue;
        const prevs = inPrev.get(gp);
        const nexts = outNext.get(gp);
        if (!prevs?.length && !nexts?.length) continue;

        let minAnchorDist = 0.25;
        if (anchorPts.length > 0) {
          let bestD = Infinity;
          const px = this.x[3 * gp], py = this.x[3 * gp + 1], pz = this.x[3 * gp + 2];
          for (let ai = 0; ai < anchorPts.length; ai++) {
            const ap = anchorPts[ai];
            const d = Math.hypot(px - this.x[3 * ap], py - this.x[3 * ap + 1], pz - this.x[3 * ap + 2]);
            if (d < bestD) bestD = d;
          }
          minAnchorDist = bestD;
        }
        // Skip vertices practically sitting right on top of a grommet/tie (< 1.5 cm)
        if (anchorPts.length > 0 && minAnchorDist < 0.015) continue;

        let turnDeg = 0;
        if (prevs?.length && nexts?.length) {
          const p0 = prevs[0], p2 = nexts[0];
          const t1x = this.x[3 * gp] - this.x[3 * p0], t1y = this.x[3 * gp + 1] - this.x[3 * p0 + 1], t1z = this.x[3 * gp + 2] - this.x[3 * p0 + 2];
          const t2x = this.x[3 * p2] - this.x[3 * gp], t2y = this.x[3 * p2 + 1] - this.x[3 * gp + 1], t2z = this.x[3 * p2 + 2] - this.x[3 * gp + 2];
          const l1 = Math.hypot(t1x, t1y, t1z), l2 = Math.hypot(t2x, t2y, t2z);
          if (l1 > 1e-9 && l2 > 1e-9) {
            const cosTurn = Math.max(-1, Math.min(1, (t1x * t2x + t1y * t2y + t1z * t2z) / (l1 * l2)));
            turnDeg = (Math.acos(cosTurn) * 180) / Math.PI;
          }
        } else {
          turnDeg = 90;
        }

        const cand: CandidateWitness = {
          gp,
          turnDeg,
          anchorDist: minAnchorDist,
          score: minAnchorDist * (1 + turnDeg / 90),
        };
        if (turnDeg > 35) sharpCorners.push(cand);
        else smoothFree.push(cand);
      }

      sharpCorners.sort((a, b) => b.score - a.score);
      smoothFree.sort((a, b) => b.anchorDist - a.anchorDist);

      const chosen: number[] = [];
      const minSep = Math.max(0.035, 0.14 * (this.pieceChord[pi] || 0.4));
      const tryPick = (gp: number, sep: number): boolean => {
        if (chosen.includes(gp)) return false;
        const px = this.x[3 * gp], py = this.x[3 * gp + 1], pz = this.x[3 * gp + 2];
        for (const c of chosen) {
          if (Math.hypot(px - this.x[3 * c], py - this.x[3 * c + 1], pz - this.x[3 * c + 2]) < sep) return false;
        }
        if (globalTrisByVert[gp].length === 0) return false;
        chosen.push(gp);
        return true;
      };

      // Prioritize sharp free corners (> 35°, e.g. upper & lower fly corners), then mid-leech
      for (const sc of sharpCorners) {
        if (chosen.length >= 3) break;
        tryPick(sc.gp, minSep);
      }
      for (const sf of smoothFree) {
        if (chosen.length >= 4) break;
        tryPick(sf.gp, minSep);
      }
      for (const sc of sharpCorners) {
        if (chosen.length >= 4) break;
        tryPick(sc.gp, minSep * 0.5);
      }

      const avgTriArea = this.pieceFlatArea[pi] / Math.max(1, triEnd / 3);
      const effMass = Math.max(0.0015, 4 * m.material.arealDensity * avgTriArea);

      for (const gp of chosen) {
        wParticles.push(gp);
        wPiece.push(pi);
        wEffMass.push(effMass);
        for (const ti of globalTrisByVert[gp]) wTrisFlat.push(ti);
        wTriOffsets.push(wTrisFlat.length);
        for (const ei of globalEdgesByVert[gp]) wEdgesFlat.push(ei);
        wEdgeOffsets.push(wEdgesFlat.length);
      }
    }

    const nw = wParticles.length;
    this.witnessParticles = Int32Array.from(wParticles);
    this.witnessPiece = Int32Array.from(wPiece);
    this.witnessEffMass = Float64Array.from(wEffMass);
    this.witnessTris = Int32Array.from(wTrisFlat);
    this.witnessTriOffsets = Int32Array.from(wTriOffsets);
    this.witnessEdges = Int32Array.from(wEdgesFlat);
    this.witnessEdgeOffsets = Int32Array.from(wEdgeOffsets);
    this.witnessPrevVNorm = new Float64Array(nw);
    this.witnessPrevSpeedSq = new Float64Array(nw);
    this.witnessPrevTension = new Float64Array(nw);
    this.witnessPrevRelSpeed = new Float64Array(nw);
    this.witnessLastSnapTime = new Float64Array(nw).fill(-1);
    this.witnessInit = new Uint8Array(nw);
  }

  /**
   * Zero-allocation per-substep aeroacoustic witness, strain/bend rate, and tie-jerk sampler.
   */
  private sampleSubstepAeroTelemetry(h: number, env: ClothEnv) {
    const invH = 1 / h;
    const invH2 = invH * invH;
    const x = this.x, v = this.v, T = this.tris;
    const [wx0, wy0, wz0] = env.wind;
    const t = this.time;

    // 1. Accumulate hinge bend angular rate |wrap(theta - theta_prev)| / h (rad/s)
    const nBends = this.bendAlpha.length;
    const PI = Math.PI, TWO_PI = 2 * Math.PI;
    for (let s = 0; s < nBends; s++) {
      const curC = this.bendCurC[s];
      let dTheta = curC - this.bendPrevC[s];
      if (dTheta > PI) dTheta -= TWO_PI;
      else if (dTheta < -PI) dTheta += TWO_PI;
      const dThetaDt = Math.abs(dTheta) * invH;
      this.bendPrevC[s] = curC;
      const pi = this.bendPiece[s];
      this.pieceAccBendRateSum[pi] += dThetaDt;
      this.pieceAccBendCount[pi]++;
    }

    // 2. Accumulate mean tensile strain rate |eps_dot| across distance edges (sampled stride-4 on dense meshes for <5 us cost)
    const nEdges = this.edgeRest.length;
    const edgeStride = nEdges > 600 ? 4 : 1;
    const startEdge = ((Math.round(t * invH) % edgeStride) + edgeStride) % edgeStride;
    for (let k = startEdge; k < nEdges; k += edgeStride) {
      const a = 3 * this.edges[2 * k], b = 3 * this.edges[2 * k + 1];
      const ex = x[a] - x[b], ey = x[a + 1] - x[b + 1], ez = x[a + 2] - x[b + 2];
      const len = Math.sqrt(ex * ex + ey * ey + ez * ez);
      const rest = this.edgeRest[k];
      const prevLen = this.edgePrevLen[k];
      this.edgePrevLen[k] = len;
      if (rest > 1e-6) {
        const epsDot = Math.abs(len - prevLen) * (invH / (rest * edgeStride));
        const pi = this.edgePiece[k];
        this.pieceAccStrainRateSum[pi] += epsDot;
        this.pieceAccStrainCount[pi]++;
      }
    }

    // 3. Per-witness trailing-edge / free-corner whip-snap detector
    const nw = this.witnessParticles.length;
    for (let wi = 0; wi < nw; wi++) {
      const gp = this.witnessParticles[wi];
      if (t < this.floatUntil[gp] + 0.05) continue;
      const p3 = 3 * gp;
      const vx = v[p3], vy = v[p3 + 1], vz = v[p3 + 2];
      const speedSq = vx * vx + vy * vy + vz * vz;

      // Area-weighted vertex normal from incident triangles
      let nx = 0, ny = 0, nz = 0;
      const tStart = this.witnessTriOffsets[wi], tEnd = this.witnessTriOffsets[wi + 1];
      for (let ti = tStart; ti < tEnd; ti++) {
        const triOff = 3 * this.witnessTris[ti];
        const ia = 3 * T[triOff], ib = 3 * T[triOff + 1], ic = 3 * T[triOff + 2];
        const ux = x[ib] - x[ia], uy = x[ib + 1] - x[ia + 1], uz = x[ib + 2] - x[ia + 2];
        const wxv = x[ic] - x[ia], wyv = x[ic + 1] - x[ia + 1], wzv = x[ic + 2] - x[ia + 2];
        nx += uy * wzv - uz * wyv;
        ny += uz * wxv - ux * wzv;
        nz += ux * wyv - uy * wxv;
      }
      const nl = Math.hypot(nx, ny, nz);
      if (nl < 1e-12) continue;
      nx /= nl; ny /= nl; nz /= nl;

      const vNorm = vx * nx + vy * ny + vz * nz;

      // Incident XPBD membrane tension T_p = sum_{e ni p} |lambda_e| / h^2 (N)
      let tensionN = 0;
      const eStart = this.witnessEdgeOffsets[wi], eEnd = this.witnessEdgeOffsets[wi + 1];
      for (let ei = eStart; ei < eEnd; ei++) {
        tensionN += Math.abs(this.edgeLambda[this.witnessEdges[ei]]) * invH2;
      }

      const relSpeed = Math.hypot(vx - wx0, vy - wy0, vz - wz0);

      if (!this.witnessInit[wi]) {
        this.witnessPrevVNorm[wi] = vNorm;
        this.witnessPrevSpeedSq[wi] = speedSq;
        this.witnessPrevTension[wi] = tensionN;
        this.witnessPrevRelSpeed[wi] = relSpeed;
        this.witnessInit[wi] = 1;
        continue;
      }

      const prevVN = this.witnessPrevVNorm[wi];
      const prevSpSq = this.witnessPrevSpeedSq[wi];
      const prevTen = this.witnessPrevTension[wi];
      const prevRel = this.witnessPrevRelSpeed[wi];

      const dvNorm = Math.abs(vNorm - prevVN);
      const accelNorm = dvNorm * invH;
      const effRel = Math.max(relSpeed, prevRel);
      const isReversal = vNorm * prevVN <= 0.02 || speedSq < 0.70 * prevSpSq;
      const isTensionSpike = tensionN > 1.12 * prevTen + 0.08 || accelNorm > 75.0;

      this.witnessPrevVNorm[wi] = vNorm;
      this.witnessPrevSpeedSq[wi] = speedSq;
      this.witnessPrevTension[wi] = tensionN;
      this.witnessPrevRelSpeed[wi] = relSpeed;

      if (
        effRel >= 1.2 &&
        accelNorm > 32.0 &&
        isReversal &&
        isTensionSpike &&
        t - this.witnessLastSnapTime[wi] >= 0.065
      ) {
        this.witnessLastSnapTime[wi] = t;
        const deltaT = Math.max(0, tensionN - prevTen);
        const impulseNs = Math.max(0, Math.min(0.65, this.witnessEffMass[wi] * dvNorm + 0.0012 * deltaT));
        if (impulseNs >= 0.0005 && this.pendingSnaps.length < 16) {
          const pi = this.witnessPiece[wi];
          const m = this.pieces[pi].model;
          this.pendingSnaps.push({
            nodeId: m.name,
            impulseNs: +impulseNs.toFixed(5),
            arealDensityKgM2: m.material.arealDensity,
            relSpeedMps: +effRel.toFixed(3),
            worldPos: [+x[p3].toFixed(4), +x[p3 + 1].toFixed(4), +x[p3 + 2].toFixed(4)],
            seq: ++this.snapSeqCounter,
          });
        }
      }
    }

    // 4. Mast / rigid-body tie tension jerk -> ClothTieImpactEvent
    //    Tracks both single-substep tension jerk `(T - T_prev)/h > 160 N/s` AND ~5 ms wave-arrival
    //    tension rise `T - T_fast >= 0.45 N` (since a traveling membrane wave builds grommet tension
    //    over 2–4 substeps = 3–6 ms at 600 Hz!).
    for (let ti = 0; ti < this.ties.length; ti++) {
      const tie = this.ties[ti];
      if (!tie.body || tie.broken) continue;
      const curT = tie.lambda;
      if (!this.tieInit[ti] || t <= tie.sew + 0.05) {
        this.tiePrevLambda[ti] = curT;
        this.tieFastLambda[ti] = curT;
        this.tieAvgLambda[ti] = curT;
        this.tieMinLambdaWindow[ti] = curT;
        this.tieInit[ti] = 1;
        continue;
      }
      const prevT = this.tiePrevLambda[ti];
      const fastT = this.tieFastLambda[ti];
      const avgT = this.tieAvgLambda[ti];
      const minWin = this.tieMinLambdaWindow[ti];

      const dSub = curT - prevT;
      const dWave = curT - fastT;
      const dT = Math.max(dSub, dWave);
      const dTdt = Math.max(dSub * invH, dWave / 0.0022);

      // Update ~20 ms wave-trough baseline, ~110 ms EMA tension baseline, and sliding slack minimum
      this.tiePrevLambda[ti] = curT;
      this.tieFastLambda[ti] = fastT + 0.08 * (curT - fastT);
      this.tieAvgLambda[ti] = avgT + 0.015 * (curT - avgT);
      this.tieMinLambdaWindow[ti] = curT < minWin ? curT : minWin + 0.008 * (curT - minWin);

      if (dTdt > 160.0 && dT >= 0.45 && t - this.tieLastImpactTime[ti] >= 0.075) {
        this.tieLastImpactTime[ti] = t;
        this.tieFastLambda[ti] = curT;
        const isSlackSnap = minWin < 0.35 * avgT || minWin < 0.6;
        // Reset slack window after snap so a single arrest does not double-count as slack
        this.tieMinLambdaWindow[ti] = curT;
        const impulseNs = Math.max(0.002, Math.min(0.25, 0.0028 * dT * (isSlackSnap ? 1.8 : 1.0)));
        if (this.pendingTieImpacts.length < 16) {
          this.pendingTieImpacts.push({
            bodyName: tie.body,
            anchorLocal: tie.anchor && tie.anchor.length >= 3 ? [tie.anchor[0], tie.anchor[1], tie.anchor[2]] : null,
            impulseNs: +impulseNs.toFixed(5),
            isGrommetClink: isSlackSnap,
          });
        }
      }
    }
  }

  /**
   * Drains accumulated per-piece continuous `AeroVoiceTelemetry`, trailing-edge `AeroSnapEvent`s,
   * and rigid-body `ClothTieImpactEvent`s since the previous read, resetting all accumulators cleanly.
   */
  consumeAeroTelemetry(
    airDensity: number,
    isVacuum: boolean,
  ): {
    voices: AeroVoiceTelemetry[];
    snaps: AeroSnapEvent[];
    tieImpacts: ClothTieImpactEvent[];
  } {
    const nPieces = this.pieces.length;
    if (isVacuum || !(airDensity > 0)) {
      this.pieceAccForceSum.fill(0);
      this.pieceAccRelSpeedAreaSum.fill(0);
      this.pieceAccAlphaAreaSum.fill(0);
      this.pieceAccAreaSum.fill(0);
      this.pieceAccTipMax.fill(0);
      this.pieceAccBendRateSum.fill(0);
      this.pieceAccBendCount.fill(0);
      this.pieceAccStrainRateSum.fill(0);
      this.pieceAccStrainCount.fill(0);
      this.pieceSubstepsCounted.fill(0);
      this.pendingSnaps.length = 0;
      this.pendingTieImpacts.length = 0;
      return { voices: [], snaps: [], tieImpacts: [] };
    }

    const voices: AeroVoiceTelemetry[] = [];
    const x = this.x;

    for (let pi = 0; pi < nPieces; pi++) {
      const substeps = this.pieceSubstepsCounted[pi];
      const areaSum = this.pieceAccAreaSum[pi];
      const forceSum = this.pieceAccForceSum[pi];
      const relAreaSum = this.pieceAccRelSpeedAreaSum[pi];
      const alphaAreaSum = this.pieceAccAlphaAreaSum[pi];
      const tipMax = this.pieceAccTipMax[pi];
      const bendSum = this.pieceAccBendRateSum[pi];
      const bendCnt = this.pieceAccBendCount[pi];
      const strainSum = this.pieceAccStrainRateSum[pi];
      const strainCnt = this.pieceAccStrainCount[pi];

      this.pieceAccForceSum[pi] = 0;
      this.pieceAccRelSpeedAreaSum[pi] = 0;
      this.pieceAccAlphaAreaSum[pi] = 0;
      this.pieceAccAreaSum[pi] = 0;
      this.pieceAccTipMax[pi] = 0;
      this.pieceAccBendRateSum[pi] = 0;
      this.pieceAccBendCount[pi] = 0;
      this.pieceAccStrainRateSum[pi] = 0;
      this.pieceAccStrainCount[pi] = 0;
      this.pieceSubstepsCounted[pi] = 0;

      if (substeps <= 0) continue;

      const { model: m, base } = this.pieces[pi];
      const relSpeedMps = areaSum > 1e-8 ? relAreaSum / areaSum : 0;
      const alphaDeg = areaSum > 1e-8 ? alphaAreaSum / areaSum : 0;
      const aeroForceN = forceSum / substeps;
      const meanBendRate = bendCnt > 0 ? bendSum / bendCnt : 0;
      const meanStrainRate = strainCnt > 0 ? strainSum / strainCnt : 0;
      const bendRateRadPerSec = meanBendRate + 8.0 * meanStrainRate;

      // Calm / resting cloth guard: emit zero voices when effectively motionless in still air
      // (a free sheet dropped from horizontal in still air takes several seconds for gravity pendulum
      // swing to damp out; require actual flow speed >= 0.45 m/s or rapid flapping bendRate >= 2.2 rad/s).
      if (relSpeedMps < 0.45 && (tipMax < 0.85 || aeroForceN < 0.015) && bendRateRadPerSec < 2.2) continue;

      const nv = m.invMass.length;
      let cx = 0, cy = 0, cz = 0;
      if (nv > 0) {
        for (let lv = 0; lv < nv; lv++) {
          const k = 3 * (base + lv);
          cx += x[k]; cy += x[k + 1]; cz += x[k + 2];
        }
        cx /= nv; cy /= nv; cz /= nv;
      }

      voices.push({
        hubOrBodyId: m.name,
        bladeCount: 0,
        omegaRadPerSec: 0,
        tipSpeedMps: +tipMax.toFixed(4),
        relSpeedMps: +relSpeedMps.toFixed(4),
        alphaDeg: +alphaDeg.toFixed(3),
        areaM2: +this.pieceFlatArea[pi].toFixed(5),
        chordM: +this.pieceChord[pi].toFixed(4),
        thicknessM: +Math.max(0.0002, m.material.thickness).toFixed(5),
        aeroForceN: +aeroForceN.toFixed(4),
        arealDensityKgM2: +m.material.arealDensity.toFixed(4),
        bendRateRadPerSec: +bendRateRadPerSec.toFixed(4),
        isCloth: true,
        worldPos: [+cx.toFixed(4), +cy.toFixed(4), +cz.toFixed(4)],
      });
    }

    const snaps = this.pendingSnaps.length > 0 ? this.pendingSnaps.splice(0) : [];
    const tieImpacts = this.pendingTieImpacts.length > 0 ? this.pendingTieImpacts.splice(0) : [];

    return { voices, snaps, tieImpacts };
  }

  /** Positions, velocities, accumulator, float timers, board quaternions, and zipper/stitch state to carry cloth across a rebuild or worker recycle. */
  state() {
    return {
      x: Float64Array.from(this.x),
      v: Float64Array.from(this.v),
      time: this.time,
      accumulator: this.accumulator,
      floatUntil: Float64Array.from(this.floatUntil),
      boardsQ: this.boards.quats(),
      stitchSew: Float64Array.from(this.stitchSew),
      stitchGap: Float64Array.from(this.stitchGap),
      stitchOn: Uint8Array.from(this.stitchOn),
      stitchClose: Float64Array.from(this.stitchClose),
      zips: this.zips.map((z) => z.fastened),
      zipWants: this.zips.map((z) => z.want),
    };
  }
  restore(s: {
    x: ArrayLike<number>;
    v: ArrayLike<number>;
    time: number;
    accumulator?: number;
    floatUntil?: ArrayLike<number>;
    boardsQ?: ArrayLike<number>;
    stitchSew?: ArrayLike<number>;
    stitchGap?: ArrayLike<number>;
    stitchOn?: ArrayLike<number>;
    stitchClose?: ArrayLike<number>;
    zips?: ArrayLike<number>;
    zipWants?: ArrayLike<number>;
  }) {
    if (s.x.length !== this.x.length) return false;
    this.grab(null, null);
    this.x.set(s.x); this.v.set(s.v); this.prev.set(s.x); this.time = s.time;
    this.accumulator = s.accumulator ?? 0;
    if (s.floatUntil && s.floatUntil.length === this.floatUntil.length) {
      this.floatUntil.set(s.floatUntil);
      this.recomputeMaxFloatUntil();
    }
    if (s.boardsQ) this.boards.restoreQuats(s.boardsQ);
    else this.boards.resetWarm();
    this.settled = true;
    this.activeTackMask = null; this.tackSewGap = null; this.tackSewEnd = null;
    // Its seams as sewn as they were: carried without, every stitch the
    // settle had sewn shut was held at the gap it started at, and on Run a
    // hood split open over the crown and a neckerchief tore off its band.
    if (s.stitchSew && s.stitchGap && s.stitchSew.length === this.stitchSew.length) { this.stitchSew.set(s.stitchSew); this.stitchGap.set(s.stitchGap); }
    // Its zips as far done up as they were.
    if (s.stitchOn && s.stitchClose && s.zips && s.stitchOn.length === this.stitchOn.length && s.zips.length === this.zips.length) {
      this.stitchOn.set(s.stitchOn); this.stitchClose.set(s.stitchClose);
      let zipDrift = false;
      this.zips.forEach((z, i) => {
        z.fastened = s.zips![i];
        z.want = s.zipWants && s.zipWants.length === s.zips!.length ? s.zipWants[i] : s.zips![i];
        if (Math.abs(z.fastened - z.selfFastened) > 0.04) zipDrift = true;
      });
      if (zipDrift) this.rebuildSelfContacts();
    } else if (s.zips && s.zips.length === this.zips.length) {
      this.zips.forEach((z, i) => {
        z.fastened = s.zips![i];
        z.want = s.zipWants && s.zipWants.length === s.zips!.length ? s.zipWants[i] : s.zips![i];
        this.shutZip(z);
      });
    }
    this.clearBudget.fill(0);
    // Carried as it was: what it carries crossed (none, once built so) left free to come apart.
    const m = (this.tangleMesh ??= untangleMesh(this.n, this.tris, this.stitches)), crossings = findCrossings(this.x, m);
    this.ccdOf().setTangled(crossings);
    this.ccdFrom = Float64Array.from(this.x); this.ccdSince = 0;
    // An advance left owed belonged to the state just replaced.
    this.owedEnv = null; this.ccdOwed = false; this.substepMoveScale = 1;
    this.gpuRunner?.invalidate();
    syncBendCurC(this.ks);
    this.bendPrevC.set(this.bendCurC);
    this.syncAeroBaselines();
    return true;
  }

  /**
   * Copies cloths' state from `from` into this sim, cloth by cloth (`pairs`
   * maps a cloth here to the same cloth there; one whose particles or
   * stitches do not match is skipped): where each particle is and how fast
   * it moves, how long it floats, its seams, ties and zips as far sewn and
   * done up as they are. Its stitches are marked in `stitchMask` (each closed
   * tie between two copied cloths too). Returns which cloths here were copied.
   */
  private copyCloths(from: ClothSim, pairs: [number, number][], stitchMask: Uint8Array): boolean[] {
    const copied = new Array<boolean>(this.pieces.length).fill(false);
    const copyStitch = (ka: number, kb: number) => {
      stitchMask[ka] = 1;
      this.stitchSew[ka] = from.stitchSew[kb]; this.stitchGap[ka] = from.stitchGap[kb];
      this.stitchOn[ka] = from.stitchOn[kb]; this.stitchClose[ka] = from.stitchClose[kb];
    };
    for (const [pi, pj] of pairs) {
      const a = this.pieces[pi], b = from.pieces[pj];
      if (!a || !b) continue;
      const n = a.model.x0.length / 3;
      const sa = this.pieceStitchTo[pi] - this.pieceStitchFrom[pi], sb = from.pieceStitchTo[pj] - from.pieceStitchFrom[pj];
      if (b.model.x0.length / 3 !== n || sa !== sb) continue;
      copied[pi] = true;
      this.x.set(from.x.subarray(3 * b.base, 3 * (b.base + n)), 3 * a.base);
      this.prev.set(from.x.subarray(3 * b.base, 3 * (b.base + n)), 3 * a.base);
      this.v.set(from.v.subarray(3 * b.base, 3 * (b.base + n)), 3 * a.base);
      this.floatUntil.set(from.floatUntil.subarray(b.base, b.base + n), a.base);
      for (let k = 0; k < sa; k++) copyStitch(this.pieceStitchFrom[pi] + k, from.pieceStitchFrom[pj] + k);
    }
    const toFrom = new Map(pairs.filter(([pi]) => copied[pi]));
    // A tie from one cloth to another, when both ends are copied: in order among the ties between the same two.
    const tieGroups = (ts: { k: number; from: number; to: number }[], key: (t: { from: number; to: number }) => string) => {
      const g = new Map<string, number[]>();
      for (const t of ts) { const q = key(t); if (!g.has(q)) g.set(q, []); g.get(q)!.push(t.k); }
      return g;
    };
    const theirs = tieGroups(from.tieStitches, (t) => `${t.from}>${t.to}`);
    for (const [q, ks] of tieGroups(this.tieStitches.filter((t) => copied[t.from] && copied[t.to]), (t) => `${toFrom.get(t.from)}>${toFrom.get(t.to)}`)) {
      const kb = theirs.get(q);
      if (kb && kb.length === ks.length) ks.forEach((ka, i) => copyStitch(ka, kb[i]));
    }
    // Ties to bodies, by cloth and particle.
    const pieceOf = (sim: ClothSim, p: number) => sim.pieces.findIndex((pc) => p >= pc.base && p < pc.base + pc.model.x0.length / 3);
    const fromTies = new Map(from.ties.map((t) => { const pj = pieceOf(from, t.p); return [`${pj}:${t.p - from.pieces[pj].base}`, t]; }));
    for (const t of this.ties) {
      const pi = pieceOf(this, t.p);
      if (!copied[pi]) continue;
      const o = fromTies.get(`${toFrom.get(pi)}:${t.p - this.pieces[pi].base}`);
      if (o) { t.from = o.from.slice(); t.sew = o.sew; t.anchorWorld = o.anchorWorld && o.anchorWorld.slice(); }
    }
    const fromZips = new Map(from.zips.map((z) => [`${z.cloth}#${z.trim}`, z]));
    for (const z of this.zips) {
      const pi = this.pieces.findIndex((pc) => pc.model.name === z.cloth);
      const o = fromZips.get(`${z.cloth}#${z.trim}`);
      if (pi < 0 || !copied[pi] || !o || o.stitch.length !== z.stitch.length) continue;
      z.fastened = o.fastened; z.want = o.want;
      z.stitch.forEach((ka, i) => copyStitch(ka, o.stitch[i]));
    }
    this.recomputeMaxFloatUntil();
    return copied;
  }

  /**
   * Carries some cloths over from `from` (a build of the same scene before an
   * edit) as they were (copyCloths). The rest are new or changed and are
   * sewn and settled by `settleNow` from where they were modelled, with the
   * carried ones held still, except what lies over or against them: a carried
   * cloth of the same or a higher layer near a changed one (or tied to it) is
   * let move as it settles, so a changed inner garment pushes what is worn
   * over it out rather than coming through it. Cloth near none of what moves
   * is left out of the settle altogether. Returns which cloths were carried.
   */
  carryCloths(from: ClothSim, pairs: [number, number][]): boolean[] {
    if (this.time !== 0 || this.settled) return new Array<boolean>(this.pieces.length).fill(false);
    const stitchMask = new Uint8Array(this.stitchGap.length);
    const carried = this.copyCloths(from, pairs, stitchMask);
    if (!carried.some(Boolean)) return carried;
    // What lies over or against what changed moves as it settles (and so on
    // outward, from what that moves): the layers keep an outer cloth off an
    // inner, not the other way, so held still it would be come through.
    const boxes = this.pieces.map(({ base, model }) => {
      const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (let i = base; i < base + model.x0.length / 3; i++) for (let c = 0; c < 3; c++) {
        const v = this.x[3 * i + c];
        if (v < b[c]) b[c] = v; if (v > b[3 + c]) b[3 + c] = v;
      }
      return b;
    });
    const near = (p: number, q: number) => [0, 1, 2].every((c) => boxes[p][c] - CARRY_REACH <= boxes[q][3 + c] && boxes[q][c] - CARRY_REACH <= boxes[p][3 + c]);
    const tied = (p: number, q: number) => this.pieces[p].model.ties.some((t) => t.cloth === this.pieces[q].model.name);
    const moves = carried.map((c) => !c);
    for (let grew = true; grew;) {
      grew = false;
      for (let d = 0; d < this.pieces.length; d++) {
        if (moves[d]) continue;
        const D = this.pieces[d].model;
        for (let c = 0; c < this.pieces.length && !moves[d]; c++) {
          if (moves[c] && c !== d && ((D.layer >= this.pieces[c].model.layer && near(c, d)) || tied(d, c))) { moves[d] = true; grew = true; }
        }
      }
    }
    // Held still, it is only in the settle for what moves to meet.
    this.carryInvolved = this.pieces.map((_, d) => moves[d] || moves.some((m, c) => m && (near(c, d) || tied(c, d) || tied(d, c))));
    this.carryPiece = Uint8Array.from(carried, Number);
    this.carryStitch = stitchMask;
    this.carryHeld = new Uint8Array(this.n); this.carryFree = new Uint8Array(this.n);
    this.pieces.forEach(({ base, model }, pi) => { if (carried[pi]) (moves[pi] ? this.carryFree! : this.carryHeld!).fill(1, base, base + model.x0.length / 3); });
    this.carryClock = from.time; this.carryAccumulator = from.accumulator;
    return carried;
  }

  /**
   * The settle after carrying cloth over (carryCloths), when some of the
   * cloth is near none of what moves: run on a sim of only what is, posed
   * as here, and copied back. Cloth anywhere in the scene
   * costs a settle's every substep, held still or not.
   */
  private settleInvolved(): boolean {
    const involved = this.carryInvolved;
    if (!involved || involved.every(Boolean)) return false;
    const idx = involved.flatMap((v, pi) => (v ? [pi] : []));
    const sub = new ClothSim(idx.map((pi) => this.pieces[pi].model), this.colliders, this.kinematicBendDone ? null : this.kinematicBend);
    // Posed as this is (its colliders and its ties' anchors), from the same lookups.
    if (this.posedBy) sub.setPoses(...this.posedBy);
    const into = idx.map((pi, si) => [si, pi] as [number, number]);
    const carriedHere = idx.map((pi) => this.carryPiece![pi] === 1);
    // Into it as carried (only the carried), held or free as here.
    const subStitch = new Uint8Array(sub.stitchGap.length);
    sub.copyCloths(this, into.filter(([si]) => carriedHere[si]), subStitch);
    sub.carryPiece = Uint8Array.from(carriedHere, Number);
    sub.carryStitch = subStitch;
    sub.carryHeld = new Uint8Array(sub.n); sub.carryFree = new Uint8Array(sub.n);
    idx.forEach((pi, si) => {
      const a = this.pieces[pi], b = sub.pieces[si], n = a.model.x0.length / 3;
      sub.carryHeld!.set(this.carryHeld!.subarray(a.base, a.base + n), b.base);
      sub.carryFree!.set(this.carryFree!.subarray(a.base, a.base + n), b.base);
    });
    sub.carryClock = this.carryClock; sub.carryAccumulator = this.carryAccumulator;
    sub.settleNow();
    if (this.kinematicBend && !this.kinematicBendDone) {
      this.kinematicBendDone = true;
      if (this.posedBy) {
        this.kinematicBend.finishToMonolithic(this.posedBy[0], (ci, mat, active) => this.setColliderPose(ci, mat, active), this.posedBy[1]);
        for (let ci = 0; ci < this.colliders.length; ci++) {
          if (this.worldInit[ci]) this.prevWorld[ci].copy(this.world[ci]);
        }
      }
    }
    // sub attached to clothPool during settleNow(); allow this sim to re-attach on its next substep.
    this.pool = null;
    this.poolTried = false;
    // And back, settled.
    this.copyCloths(sub, idx.map((pi, si) => [pi, si] as [number, number]), new Uint8Array(this.stitchGap.length));
    this.time = sub.time; this.accumulator = sub.accumulator;
    this.settleCut = sub.settleCut; this.untangled = sub.untangled;
    this.carryHeld = this.carryFree = this.carryPiece = this.carryStitch = null; this.carryInvolved = null;
    this.prev.set(this.x);
    this.boards.resetWarm();
    const m = (this.tangleMesh ??= untangleMesh(this.n, this.tris, this.stitches));
    this.ccdOf().setTangled(findCrossings(this.x, m));
    this.ccdFrom = Float64Array.from(this.x); this.ccdSince = 0;
    this.clearBudget.fill(0);
    this.syncAeroBaselines();
    this.settled = true;
    return true;
  }
}
