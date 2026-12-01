// ---------------------------------------------------------------------------
// Solid part machining — cut the model itself out of a block
// ---------------------------------------------------------------------------
//
// The relief exporter squashes a model into the face of a board. This one
// makes the model: the part at true scale, cut out of a block of stock on a
// three-axis router, the way a machinist would do it by hand — face the top,
// machine everything that can be seen from above down to a channel round the
// part, then flip the block over on a pair of pins and machine the other side
// until the two cuts meet. What holds the part while that happens is a set of
// tabs left across the channel, sawn off afterwards.
//
// A three-axis machine sees a part as a heightmap from each direction it can
// look at it, so each side is exactly the surface-machining job the relief
// exporter already knows how to do (see `machineSurface`). What this file adds
// is everything around that: where the part sits in the block, the channel and
// the frame, the tabs, the pins the flip registers on, the mirror that turns
// side A's coordinates into side B's, and an honest count of the material
// neither side can reach.
//
// Everything is millimetres in work coordinates: origin at the near-left corner
// of the stock's top face, cuts running negative Z. The same convention as the
// relief and contour exports, and the corner the machine panel zeros on.

import type { SceneGraph } from '../types/scene';
import { collectSceneTriangles } from './contourSliceExporter';
import {
  DEFAULT_RELIEF_OPTIONS,
  deriveReliefFeeds,
  machineSurface,
  MAX_AVAILABLE_REACH_DIAMETERS,
  vBitConeHeight,
  type Heightmap,
  type ReliefCarveOptions,
  type StockTransform,
  type SurfaceMachiningResult,
  type ToolpathSegment,
} from './reliefCarveExporter';
import { materialSpec, type SpindleRange } from './feedsAndSpeeds';
import { ORIENT_MATRIX, orient, type BlockFace, type UpAxis } from './orient';
import { generateSetups, sidesAsSetups, type SetupPlanSummary, type SolidSetupResult } from './solidSetups';
import { columnProbe, sampleColumns } from './partColumns';
import { distanceTransform } from './distanceTransform';

export type { UpAxis };

/** The options that only mean something to a relief, and are not offered here. */
type ReliefOnly =
  | 'carveDepthMm'
  | 'verticalScaleMode'
  | 'verticalExaggeration'
  | 'fitMode'
  | 'backgroundMode'
  | 'invertRelief'
  | 'stockWidthMm'
  | 'stockDepthMm'
  | 'stockThicknessMm';

export interface SolidMachiningOptions extends Omit<ReliefCarveOptions, ReliefOnly> {
  /**
   * One side or two.
   *
   * A part with a flat bottom — a bracket lying on its plate, a plaque, a
   * cam — is finished from above alone, held by tabs at the bottom of the
   * channel. Anything with shape underneath needs the block turned over and
   * cut again from the other side.
   */
  sides: 1 | 2;
  /** Which model axis points at the spindle in the first setup. */
  up: UpAxis;
  /** Plan-view scale as a percentage; 100 cuts the model the size it was drawn. */
  scalePercent: number;
  /**
   * Stock size, or 0 to take it from the part.
   *
   * Auto is the part's footprint plus a channel and a frame on every side,
   * and the part's height plus a skin on every machined face. Given sizes are
   * used as they are, with the part centred in them.
   */
  stockWidthMm: number;
  stockDepthMm: number;
  stockThicknessMm: number;
  /**
   * The board the operator has, when the block is to be cut from it: what the
   * dialogs and MCP plan with. Too small for the part and the job is refused;
   * near enough the block the job wants, it is used as it is, the part
   * centred in it; much bigger, or bigger where a side setup needs the block
   * flush with the part, and the job is planned on the block the part needs,
   * with `boardPrep` saying what to cut the board down to first.
   */
  board?: { widthMm: number; depthMm: number; thicknessMm: number } | null;
  /**
   * Width of the channel cut round the part, down to the floor. 0 derives one
   * from the roughing cutter: wide enough for it to get round every corner
   * with room to clear chips.
   */
  moatWidthMm: number;
  /**
   * Stock left standing outside the channel, all the way round. It is what the
   * clamps hold and what the tabs hold the part to, and on a two-sided job it
   * is also where the registration pins go.
   */
  frameWidthMm: number;
  /**
   * Stock above the part's top face, faced off at the start of each side. A
   * sawn or extruded surface is neither flat nor at a known height, so the
   * part's top is put a little below the stock's and everything above it is
   * skimmed away.
   */
  topSkinMm: number;
  /** Bridges left across the channel to hold the part. 0 leaves it loose, which is a bad idea. */
  tabCount: number;
  /** Width of each tab along the part's edge, mm. */
  tabWidthMm: number;
  /** Height of each tab, mm — how much you have to saw through afterwards. */
  tabThicknessMm: number;
  /**
   * Bore two holes through the frame on the first side, for the dowel pins
   * the flipped block lands back on. Without them the second side lines up
   * with the first only as well as the operator can re-zero.
   */
  registrationPins: boolean;
  /**
   * Dowel diameter, mm. Bored with the roughing cutter, so it has to be at
   * least as wide as that: 8 mm suits a 1/4" mill, and 8 mm dowel is a stock
   * item.
   */
  pinDiaMm: number;
  /** How far past the bottom of the stock the pin holes go, into the spoilboard. */
  pinDepthMm: number;
  /**
   * On a one-sided job, how far past the bottom of the stock the channel is
   * cut, into the spoilboard, so the part is cut clean through rather than
   * left on a skin.
   */
  throughCutMm: number;
  /**
   * How many setups, or which faces. Absent, 1 or 2 is `sides` as it has
   * always been. 'auto' lets the planner choose the way up and the faces,
   * the fewest that reach the part; a list of faces (named as the block
   * stands for setup 1) uses those.
   */
  setups?: 'auto' | 1 | 2 | BlockFace[];
  /** With 'auto', at most this many setups. Default 6, one per face. */
  maxSetups?: number;
  /** With 'auto', whether the planner may choose a different way up. Default true. */
  autoOrient?: boolean;
  /** Height free under the spindle above the bed, mm, for a block stood on end. 0 is unknown. */
  clearanceMm?: number;
  /**
   * Sides of an automatically sized block that end flush with the part: no
   * channel and no frame there. Set by the setup planner for a side the block
   * is stood on, so the bit goes straight into the part instead of first
   * through 15-20 mm of stock. The top and flip run off that edge.
   */
  flushFaces?: BlockFace[];
  /**
   * Corner notches the first (top) setup cuts into waste, in its own frame
   * (x 0..width, y 0..depth, z down from the top), so a turned setup can be
   * zeroed on walls this machine cut rather than on the sawn corner of the
   * block. Set by the setup planner; see `planDatumNotches`.
   */
  datumNotches?: DatumNotch[];
  /**
   * Boxes a setup that runs before this job's has taken out of the block, in
   * the first setup's frame (see `NotchBox`). Set by the setup planner, so the
   * new bit at a tool change is not sent to zero on a face that is not there.
   */
  earlierCuts?: { x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }[];
  /**
   * Optional separate list of boxes already cut before side B (`-z`) runs, in
   * setup 1's frame. Falls back to `earlierCuts` when omitted.
   */
  earlierCutsB?: { x0: number; x1: number; y0: number; y1: number; z0: number; z1: number }[];
  /**
   * Plan-view regions (in setup 1's frame) where side setups enter undercuts,
   * so holding tabs avoid blocking side-setup pockets or getting severed.
   */
  tabKeepOut?: { minX: number; maxX: number; minY: number; maxY: number }[];
  /** Optional header label when called as part of a multi-setup plan (e.g. "Setup 2 of 2 — TOP UP"). */
  setupHeaderLabel?: string;
  /** Optional header label for side B (`-z`) in a multi-setup plan (e.g. "Setup 3 of 3 — BOTTOM UP"). */
  setupHeaderLabelB?: string;
  /** True when the multi-setup plan includes turned side faces between/around `+z` and `-z`. */
  setupHasTurnedFaces?: boolean;
  /** True when side B (`-z`) zeroes X/Y off a datum notch instead of keeping side A's work origin. */
  setupUsesDatumNotchB?: boolean;
}

/** A cube of waste cut out of one corner of the block from the top. mm, setup 1's frame. */
export interface DatumNotch {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  depthMm: number;
}

/** Full 3D bridge geometry of a placed holding tab in setup 1's frame (mm). */
export interface PlacedTabPrism {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  widthMm: number;
  topZ: number;
  bottomZ: number;
}

export const DEFAULT_SOLID_OPTIONS: SolidMachiningOptions = {
  ...(() => {
    // Everything the two exporters share starts from the relief defaults, so
    // the tooling a person has seen in one dialog is the tooling in the other.
    const {
      carveDepthMm: _d, verticalScaleMode: _v, verticalExaggeration: _e, fitMode: _f,
      backgroundMode: _b, invertRelief: _i, stockWidthMm: _w, stockDepthMm: _sd,
      stockThicknessMm: _t, ...shared
    } = DEFAULT_RELIEF_OPTIONS;
    void _d; void _v; void _e; void _f; void _b; void _i; void _w; void _sd; void _t;
    return shared;
  })(),
  sides: 2,
  up: '+z',
  scalePercent: 100,
  stockWidthMm: 0,
  stockDepthMm: 0,
  stockThicknessMm: 0,
  moatWidthMm: 0,
  frameWidthMm: 15,
  topSkinMm: 1,
  tabCount: 4,
  tabWidthMm: 6,
  tabThicknessMm: 2,
  registrationPins: true,
  pinDiaMm: 8,
  pinDepthMm: 8,
  throughCutMm: 0.2,
  // A solid part is machined to size, so the finishing bit is a flat mill by
  // default: it leaves walls square and flats flat, where a ball nose leaves
  // scallops on both.
  finishingToolType: 'flat',
  finishingStepoverPercent: 30,
  // Hybrid, as for a relief. A raster leaves a wall square only where its
  // passes cross it; where they run along it, the wall is the side of
  // whichever pass came nearest, a stepover apart: a 100 mm cylinder came out
  // striped and up to 1 mm proud down its sides. The waterline takes the
  // walls to within half a sample (49.55-50.35 mm on that 50 mm radius) for
  // 131 minutes a side against 103.
  finishingStrategy: 'hybrid',
};

/** A plan-view mask on a grid over the stock, its (0, 0) sample at (minX, minY). */
export interface PartFootprint {
  minX: number;
  minY: number;
  stepX: number;
  stepY: number;
  cols: number;
  rows: number;
  mask: Uint8Array;
}

/** One setup's worth of program. */
export interface SolidSideResult extends SurfaceMachiningResult {
  /** 'A' for the first side, 'B' for the second. */
  side: 'A' | 'B';
  /** Deepest this side cuts below its own top face, mm. */
  depthMm: number;
}

export interface SolidMachiningResult {
  success: boolean;
  error?: string;
  warnings: string[];
  /** One program per setup, in the order they are run. */
  sides: SolidSideResult[];
  /** The stock the job wants, in mm. */
  stock: { widthMm: number; depthMm: number; thicknessMm: number };
  /** What to cut the board down to before the first setup, when it has to be. */
  boardPrep?: string;
  /** The stock block in work coordinates, for the preview and the travel check. */
  bounds: { minX: number; minY: number; maxX: number; maxY: number; minZ: number; maxZ: number };
  /** Where the part lands on the stock, plan view. */
  partBounds: { minX: number; minY: number; maxX: number; maxY: number };
  /**
   * The part's own outline on side A's stock, as the columns it was sampled
   * on: 1 where the part has material. The bounding box above also takes in
   * the stock round a part that is not a rectangle.
   */
  footprint?: PartFootprint;
  /** The part as cut, mm. */
  partSizeMm: { x: number; y: number; z: number };
  /** Part volume from the mesh, mm³. */
  partVolumeMm3: number;
  /**
   * Share of the part's volume that stays uncut because no side can see it —
   * the underside of a horizontal hole, the roof of a slot. 0 for anything a
   * three-axis machine can make in two setups.
   */
  unreachablePercent: number;
  /** Tabs actually placed. Fewer than asked for means the edge had no room. */
  tabsPlaced: number;
  /**
   * Each tab, by the outline cell it is joined to (stock mm), and the heights
   * it spans in side A's coordinates (stock top 0, negative down).
   */
  tabs: { x: number; y: number; topZ: number; bottomZ: number }[];
  /** Full 3D bridge spans of placed holding tabs in side A's frame. */
  tabPrisms?: PlacedTabPrism[];
  /** Registration pin centres in work coordinates, if bored. */
  pins: { x: number; y: number }[];
  /**
   * Every setup in the order it runs, when the job was planned (`setups`
   * 'auto' or a list of faces). The top and the flip are `sides` again, here
   * with their frames; the turns onto the block's sides are only here.
   */
  setups?: SolidSetupResult[];
  /** What the plan leaves and why, when there is a plan. */
  plan?: SetupPlanSummary;
  /** The way up the planner chose, which may not be the one asked for. */
  upChosen?: UpAxis;
  /**
   * How the model was turned and put in the stock, side A's frame, so a
   * simulated cut can be put back on the model.
   */
  stockTransform?: StockTransform;
  estimatedTimeSeconds: number;
  totalCutDistanceMm: number;
}

/** Beyond this the heightmap costs more than the extra fidelity is worth. */
const MAX_HEIGHTMAP_CELLS = 260_000;

/**
 * The largest part, any way, this will plan. A router's bed is about a metre
 * and a half and no bit reaches a metre down; past this the plan only takes
 * minutes, and a few metres overflowed the page.
 */
export const MAX_SOLID_PART_MM = 1000;

/** What a part this big opens at in the dialog when 100% will not do. */
const FIT_PART_MM = 200;

/**
 * A round scale that brings a part `naturalMm` across at 100% to about
 * FIT_PART_MM: 100 when it is already no bigger than MAX_SOLID_PART_MM.
 */
export function fittingScalePercent(naturalMm: number): number {
  if (!(naturalMm > MAX_SOLID_PART_MM)) return 100;
  const exact = (100 * FIT_PART_MM) / naturalMm;
  // Two significant figures: 5.4%, not 5.3717%.
  const p = 10 ** (Math.floor(Math.log10(exact)) - 1);
  return Math.max(0.01, +(Math.floor(exact / p) * p).toPrecision(2));
}

/** The two sides' channels overlap by this much at the midplane, so they meet. */
const SIDE_OVERLAP_MM = 0.5;

/** Tabs are looked for on the part's outline this far apart, as a fraction of a full turn. */
const TAB_SEARCH_STEPS = 720;
/** A pin hole whose helix radius is under this is drilled in pecks instead. */
const PECK_BELOW_MM = 0.25;
/** How far above the hole (or the last peck) a peck drill starts and clears to. */
const PECK_CLEAR_MM = 0.5;

function f(num: number): string {
  return (Math.round(num * 1000) / 1000).toFixed(3).replace(/\.?0+$/, '') || '0';
}


/**
 * Cells not under the part that can be reached from the edge of the stock.
 *
 * What is left — empty cells the part surrounds — is a hole or a pocket, which
 * is cut to the floor rather than left standing as an island the last pass
 * would set loose under a spinning cutter.
 */
function outsideMask(hit: Uint8Array, cols: number, rows: number): Uint8Array {
  const outside = new Uint8Array(cols * rows);
  const stack: number[] = [];
  const push = (k: number) => {
    if (!hit[k] && !outside[k]) {
      outside[k] = 1;
      stack.push(k);
    }
  };
  for (let c = 0; c < cols; c++) {
    push(c);
    push((rows - 1) * cols + c);
  }
  for (let r = 0; r < rows; r++) {
    push(r * cols);
    push(r * cols + cols - 1);
  }
  while (stack.length > 0) {
    const k = stack.pop()!;
    const r = Math.floor(k / cols);
    const c = k - r * cols;
    if (c > 0) push(k - 1);
    if (c < cols - 1) push(k + 1);
    if (r > 0) push(k - cols);
    if (r < rows - 1) push(k + cols);
  }
  return outside;
}

/**
 * Where the tabs go: strips across the channel from the part's outline to the
 * frame, spread evenly round the part.
 *
 * Evenly by angle about the part's centre, because that is what "spread out"
 * means for a shape nobody has described in advance: four tabs on a rectangle
 * land one per side, and on an L they land where the outline actually is
 * rather than in the notch. Each tab runs from its outline cell towards the
 * nearest frame cell, which is the shortest way across the channel and so the
 * one that is sure to reach.
 */
function placeTabs(
  hit: Uint8Array,
  moat: Uint8Array,
  frame: Uint8Array,
  cols: number,
  rows: number,
  cellMm: number,
  count: number,
  tabWidthMm: number,
  moatWidthMm: number,
  keepOutMask?: Uint8Array
): { mask: Int32Array; anchors: number[]; targets: { c: number; r: number }[] } {
  // Which tab each channel cell belongs to, 1-based; 0 for none.
  const mask = new Int32Array(cols * rows);
  const anchors: number[] = [];
  const targets: { c: number; r: number }[] = [];
  if (count <= 0) return { mask, anchors, targets };

  // The outline: part cells with a channel cell beside them.
  let cxSum = 0, cySum = 0, n = 0;
  const outline: number[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const k = r * cols + c;
      if (!hit[k]) continue;
      cxSum += c; cySum += r; n++;
      if (
        (c > 0 && moat[k - 1]) || (c < cols - 1 && moat[k + 1]) ||
        (r > 0 && moat[k - cols]) || (r < rows - 1 && moat[k + cols])
      ) outline.push(k);
    }
  }
  if (n === 0 || outline.length === 0) return { mask, anchors, targets };
  const cx = cxSum / n;
  const cy = cySum / n;

  // Outline cells by bearing from the centre, so a target bearing can be
  // answered with the nearest cell to it.
  const byAngle = outline
    .map((k) => {
      const r = Math.floor(k / cols);
      const c = k - r * cols;
      return { k, c, r, a: Math.atan2(r - cy, c - cx) };
    })
    .sort((p, q) => p.a - q.a);

  const reach = Math.ceil(moatWidthMm / cellMm) + 2;
  const halfW = tabWidthMm / 2 / cellMm;
  /*
   * How far apart two tabs' anchors must be, in cells. Bearings are spread
   * evenly about the centre, but the outline is not: on a long thin bar two
   * bearings land a couple of millimetres apart on its long side, and two
   * tabs were reported where there was one, cut twice.
   */
  const spacing = (1.5 * tabWidthMm) / cellMm;

  for (let i = 0; i < count; i++) {
    const want = -Math.PI + ((i + 0.5) * 2 * Math.PI) / count;
    // Nearest outline cell by bearing, trying its neighbours in turn when the
    // one found has no frame within reach — an inside corner, say.
    let lo = 0, hi = byAngle.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (byAngle[mid].a < want) lo = mid + 1; else hi = mid;
    }
    let done = false;
    for (let step = 0; step < Math.max(TAB_SEARCH_STEPS, byAngle.length) && !done; step++) {
      // A small part's outline is shorter than the search, so this wraps both ways.
      const idx = (((lo + (step % 2 === 0 ? step / 2 : -(step + 1) / 2)) % byAngle.length) + byAngle.length) % byAngle.length;
      const p = byAngle[idx];
      if (keepOutMask && keepOutMask[p.k]) continue;
      if (anchors.some((k) => {
        const r = Math.floor(k / cols);
        return Math.hypot(k - r * cols - p.c, r - p.r) < spacing;
      })) continue;

      // Nearest frame cell within reach of the channel's width.
      let best = Infinity, bc = 0, br = 0;
      for (let dr = -reach; dr <= reach; dr++) {
        const r = p.r + dr;
        if (r < 0 || r >= rows) continue;
        for (let dc = -reach; dc <= reach; dc++) {
          const c = p.c + dc;
          if (c < 0 || c >= cols) continue;
          if (!frame[r * cols + c]) continue;
          const d2 = dr * dr + dc * dc;
          if (d2 < best) { best = d2; bc = c; br = r; }
        }
      }
      if (best === Infinity) continue;

      const len = Math.sqrt(best);
      const nx = (bc - p.c) / len;
      const ny = (br - p.r) / len;
      // Every channel cell in the strip from the outline to the frame.
      const box = Math.ceil(len + halfW) + 1;
      if (keepOutMask) {
        let overlapsKeepOut = false;
        for (let dr = -box; dr <= box && !overlapsKeepOut; dr++) {
          const r = p.r + dr;
          if (r < 0 || r >= rows) continue;
          for (let dc = -box; dc <= box; dc++) {
            const c = p.c + dc;
            if (c < 0 || c >= cols) continue;
            const k = r * cols + c;
            if (!moat[k] || !keepOutMask[k]) continue;
            const along = dc * nx + dr * ny;
            const across = -dc * ny + dr * nx;
            if (along >= -1 && along <= len + 1 && Math.abs(across) <= halfW) {
              overlapsKeepOut = true;
              break;
            }
          }
        }
        if (overlapsKeepOut) continue;
      }
      for (let dr = -box; dr <= box; dr++) {
        const r = p.r + dr;
        if (r < 0 || r >= rows) continue;
        for (let dc = -box; dc <= box; dc++) {
          const c = p.c + dc;
          if (c < 0 || c >= cols) continue;
          const k = r * cols + c;
          if (!moat[k]) continue;
          const along = dc * nx + dr * ny;
          const across = -dc * ny + dr * nx;
          if (along >= -1 && along <= len + 1 && Math.abs(across) <= halfW && !mask[k]) {
            mask[k] = anchors.length + 1;
          }
        }
      }
      anchors.push(p.k);
      targets.push({ c: bc, r: br });
      done = true;
    }
  }

  return { mask, anchors, targets };
}

/**
 * A helical bore for one registration pin, as G-code lines.
 *
 * The tool circles down at the plunge rate on a helix the width of the pin
 * less its own diameter, then takes one flat lap at the bottom to true the
 * hole, and comes back up to safe Z. Circles are written as short lines
 * rather than arcs so that a controller without G2/G3 turned on cuts the same
 * hole.
 */
function pinBore(
  cx: number,
  cy: number,
  toolDiaMm: number,
  pinDiaMm: number,
  toZ: number,
  pitchMm: number,
  plungeRate: number,
  feedRate: number,
  safeZ: number
): string[] {
  const r = Math.max(0, (pinDiaMm - toolDiaMm) / 2);
  const out: string[] = [];
  const segs = 24;
  out.push(`; registration pin ${f(pinDiaMm)} mm at X${f(cx)} Y${f(cy)}`);
  out.push(`G0 Z${f(safeZ)}`);

  /*
   * No room for a helix: drilled, in pecks at the plunge rate.
   *
   * A helix with no radius is a straight plunge, and it was being fed at the
   * cutting rate - four times the plunge rate - the whole depth of the block
   * and on into the spoilboard, with nowhere for the chips to go. Each peck
   * is no deeper than the cutter is wide, and the tool comes out of the hole
   * after each to clear them.
   */
  if (r < PECK_BELOW_MM) {
    const peck = Math.max(0.5, Math.min(toolDiaMm, pitchMm));
    out.push(`G0 X${f(cx)} Y${f(cy)}`);
    out.push(`G0 Z${f(PECK_CLEAR_MM)}`);
    let z = 0;
    while (z > toZ + 1e-6) {
      const next = Math.max(toZ, z - peck);
      // Back down at rapid to just above the last peck's bottom.
      if (z < 0) out.push(`G0 Z${f(z + PECK_CLEAR_MM)}`);
      out.push(`G1 Z${f(next)} F${Math.round(plungeRate)}`);
      out.push(`G0 Z${f(PECK_CLEAR_MM)}`);
      z = next;
    }
    out.push(`G0 Z${f(safeZ)}`);
    return out;
  }

  out.push(`G0 X${f(cx + r)} Y${f(cy)}`);
  out.push(`G1 Z0 F${Math.round(plungeRate)}`);
  const turns = Math.max(1, Math.ceil(-toZ / Math.max(0.1, pitchMm)));
  const turnXY = 2 * Math.PI * r;
  const turnZ = -toZ / turns;
  const helixFeed = Math.min(
    feedRate,
    Math.max(1, (plungeRate * Math.hypot(turnXY, turnZ)) / Math.max(1e-6, turnZ))
  );
  const total = turns * segs;
  for (let i = 1; i <= total; i++) {
    const a = (i / segs) * 2 * Math.PI;
    const z = toZ * (i / total);
    out.push(`G1 X${f(cx + r * Math.cos(a))} Y${f(cy + r * Math.sin(a))} Z${f(z)} F${Math.round(helixFeed)}`);
  }
  for (let i = 1; i <= segs; i++) {
    const a = (i / segs) * 2 * Math.PI;
    out.push(`G1 X${f(cx + r * Math.cos(a))} Y${f(cy + r * Math.sin(a))} F${Math.round(feedRate)}`);
  }
  out.push(`G0 Z${f(safeZ)}`);
  return out;
}

/**
 * What a block of bore lines cuts, for the preview and the cut distance: each
 * stretch of feed moves between rapids as one segment of tip positions.
 */
function boreSegments(lines: string[]): { segments: ToolpathSegment[]; distanceMm: number } {
  const segments: ToolpathSegment[] = [];
  let x = 0, y = 0, z = 0, distanceMm = 0;
  let points: { x: number; y: number; z: number }[] = [];
  let traverseZ = 0;
  const word = (line: string, axis: string, was: number) => {
    const m = new RegExp(`${axis}(-?[\\d.]+)`).exec(line);
    return m ? parseFloat(m[1]) : was;
  };
  for (const raw of lines) {
    const line = raw.split(';')[0].trim();
    const g = /^G([01])\b/.exec(line);
    if (!g) continue;
    const nx = word(line, 'X', x), ny = word(line, 'Y', y), nz = word(line, 'Z', z);
    if (g[1] === '1') {
      if (points.length === 0) points.push({ x, y, z });
      points.push({ x: nx, y: ny, z: nz });
      distanceMm += Math.hypot(nx - x, ny - y, nz - z);
    } else {
      if (points.length > 1) segments.push({ type: 'roughing', points, traverseZ });
      points = [];
      traverseZ = Math.max(z, nz);
    }
    x = nx; y = ny; z = nz;
  }
  if (points.length > 1) segments.push({ type: 'roughing', points, traverseZ });
  return { segments, distanceMm };
}

/**
 * The part's size the way the job will see it, before any of the job is
 * planned: this way up, at this scale, in millimetres.
 *
 * The dialog needs it ahead of the export — the feeds are derated for the
 * depth of cut, and the depth of cut is the part's height — and it is far
 * cheaper than the export, so it is measured on its own.
 */
export function measurePart(
  scene: SceneGraph,
  up: UpAxis,
  scalePercent: number
): { x: number; y: number; z: number } | null {
  const { tris } = collectSceneTriangles(scene);
  if (tris.length === 0) return null;
  const scale = Math.max(0.01, scalePercent / 100) * 1000;
  let mnX = Infinity, mnY = Infinity, mnZ = Infinity;
  let mxX = -Infinity, mxY = -Infinity, mxZ = -Infinity;
  for (let i = 0; i < tris.length; i += 3) {
    const [x, y, z] = orient(up, tris[i] * scale, tris[i + 1] * scale, tris[i + 2] * scale);
    if (x < mnX) mnX = x; if (x > mxX) mxX = x;
    if (y < mnY) mnY = y; if (y > mxY) mxY = y;
    if (z < mnZ) mnZ = z; if (z > mxZ) mxZ = z;
  }
  return { x: mxX - mnX, y: mxY - mnY, z: mxZ - mnZ };
}

/**
 * The options a job is actually cut with when nobody has tuned them: the
 * defaults, what was asked for, and then the feeds, speeds, stepdowns and
 * allowance worked out for that material, those cutters and this part's
 * height — what the dialog does before it shows its numbers.
 *
 * Without this, `material` only changed the label. The MCP export passed the
 * defaults straight to `generateSolidMachining`, which are a wood recipe, so
 * a job asked for in aluminium came out with hardwood's feeds and spindle
 * speed and a 2 mm base stepdown that adaptive clearing deepened to 3.67 mm on
 * a 3 mm cutter — where aluminium's own base is a tenth of the cutter.
 */
export function deriveSolidOptions(
  scene: SceneGraph,
  asked: Partial<SolidMachiningOptions>,
  spindle?: SpindleRange | null,
  maxFeedMmMin?: number
): SolidMachiningOptions {
  const opts: SolidMachiningOptions = { ...DEFAULT_SOLID_OPTIONS, ...asked };
  const part = measurePart(scene, opts.up, opts.scalePercent);
  return {
    ...opts,
    ...deriveReliefFeeds(
      {
        material: opts.material,
        finishingToolDiaMm: opts.finishingToolDiaMm,
        finishingFlutes: opts.finishingFlutes,
        roughingToolDiaMm: opts.roughingToolDiaMm,
        roughingFlutes: opts.roughingFlutes,
        carveDepthMm: part?.z ?? 10,
        finishingToolType: opts.finishingToolType,
      },
      spindle,
      maxFeedMmMin
    ),
  };
}

/**
 * Vertical distance from the finishing cutter's tip up to where its cutting
 * profile reaches full diameter (ball equator or V-cone shoulder). A vertical
 * wall is only machined down to `(tipZ + tipSideContactOffsetMm)`.
 */
export function tipSideContactOffsetMm(
  opts: Pick<SolidMachiningOptions, 'finishingEnabled' | 'finishingToolType' | 'finishingToolDiaMm' | 'finishingVBitAngleDeg'>
): number {
  if (!opts.finishingEnabled) return 0;
  const dia = Math.max(0.1, opts.finishingToolDiaMm);
  if (opts.finishingToolType === 'ball_nose') return dia / 2;
  if (opts.finishingToolType === 'v_bit') return vBitConeHeight(dia, opts.finishingVBitAngleDeg);
  return 0;
}

/**
 * How deep each side of the job cuts, from the part and the options, without
 * running the job. The same arithmetic the exporter uses.
 */
export function sideDepthMm(partHeightMm: number, opts: SolidMachiningOptions): number {
  const skin = Math.max(0, opts.topSkinMm);
  const twoSided = opts.sides === 2;
  const wantT = partHeightMm + (twoSided ? 2 * skin : skin);
  const stockT = opts.stockThicknessMm > 0
    ? opts.stockThicknessMm
    : opts.board && opts.board.thicknessMm >= partHeightMm && opts.board.thicknessMm <= wantT + BOARD_SLACK_THICK_MM
      ? opts.board.thicknessMm
      : wantT;
  if (!twoSided) return stockT + Math.max(0, opts.throughCutMm);
  const baseTwoSide = stockT / 2 + SIDE_OVERLAP_MM;
  const tipOffset = tipSideContactOffsetMm(opts);
  if (tipOffset <= 0) return baseTwoSide;
  const maxSafe = Math.max(baseTwoSide, stockT - 0.5);
  const reachCap = opts.toolStickoutMm >= baseTwoSide ? Math.min(maxSafe, opts.toolStickoutMm) : maxSafe;
  return Math.min(reachCap, baseTwoSide + tipOffset);
}

function moatFor(opts: SolidMachiningOptions): number {
  if (opts.moatWidthMm > 0) return opts.moatWidthMm;
  const roughDia = opts.roughingEnabled ? opts.roughingToolDiaMm : opts.finishingToolDiaMm;
  const minClearance = opts.sides === 2 && opts.roughingEnabled && tipSideContactOffsetMm(opts) > 0 ? roughDia + 2.5 : 0;
  return Math.max(3, roughDia * 1.5, minClearance);
}

type OrientedPart = {
  oriented: Float64Array;
  mnX: number;
  mnY: number;
  mnZ: number;
  mxX: number;
  mxY: number;
  mxZ: number;
  partW: number;
  partD: number;
  partH: number;
};

const orientPartCache = new WeakMap<object, Map<string, OrientedPart>>();

/** The scene's triangles turned `up` and scaled to mm, with their bounds. */
export function orientPart(sceneTris: ArrayLike<number>, up: UpAxis, scale: number): OrientedPart {
  const keyObj = typeof sceneTris === 'object' && sceneTris !== null ? (sceneTris as object) : null;
  const cacheKey = `${up}:${scale}`;
  let perScene = keyObj ? orientPartCache.get(keyObj) : undefined;
  if (perScene) {
    const cached = perScene.get(cacheKey);
    if (cached) return cached;
  } else if (keyObj) {
    perScene = new Map();
    orientPartCache.set(keyObj, perScene);
  }
  const oriented = new Float64Array(sceneTris.length);
  let mnX = Infinity, mnY = Infinity, mnZ = Infinity;
  let mxX = -Infinity, mxY = -Infinity, mxZ = -Infinity;
  for (let i = 0; i < sceneTris.length; i += 3) {
    const [x, y, z] = orient(up, sceneTris[i] * scale, sceneTris[i + 1] * scale, sceneTris[i + 2] * scale);
    oriented[i] = x; oriented[i + 1] = y; oriented[i + 2] = z;
    if (x < mnX) mnX = x; if (x > mxX) mxX = x;
    if (y < mnY) mnY = y; if (y > mxY) mxY = y;
    if (z < mnZ) mnZ = z; if (z > mxZ) mxZ = z;
  }
  const result: OrientedPart = { oriented, mnX, mnY, mnZ, mxX, mxY, mxZ, partW: mxX - mnX, partD: mxY - mnY, partH: mxZ - mnZ };
  if (perScene) {
    if (perScene.size >= 16) {
      const oldest = perScene.keys().next().value;
      if (oldest !== undefined) perScene.delete(oldest);
    }
    perScene.set(cacheKey, result);
  }
  return result;
}

/** The block a part needs: as given, or the part plus channel and frame, and its skins. */
function blockFor(partW: number, partD: number, partH: number, opts: SolidMachiningOptions) {
  const moat = moatFor(opts);
  const frame = Math.max(0, opts.frameWidthMm);
  const twoSided = opts.sides === 2;
  const skin = Math.max(0, opts.topSkinMm);
  const stockT =
    opts.stockThicknessMm > 0 ? opts.stockThicknessMm : partH + (twoSided ? 2 * skin : skin);
  const flush = new Set(opts.flushFaces ?? []);
  if (flush.size === 0) {
    const stockW = opts.stockWidthMm > 0 ? opts.stockWidthMm : partW + 2 * (moat + frame);
    const stockD = opts.stockDepthMm > 0 ? opts.stockDepthMm : partD + 2 * (moat + frame);
    return { stockW, stockD, stockT, partCx: stockW / 2, partCy: stockD / 2 };
  }
  // A flush side has no margin; the part sits against it.
  const m = moat + frame;
  const lo = (f: BlockFace) => (flush.has(f) ? 0 : m);
  const stockW = opts.stockWidthMm > 0 ? opts.stockWidthMm : partW + lo('-x') + lo('+x');
  const stockD = opts.stockDepthMm > 0 ? opts.stockDepthMm : partD + lo('-y') + lo('+y');
  const partCx = opts.stockWidthMm > 0 ? stockW / 2 : lo('-x') + partW / 2;
  const partCy = opts.stockDepthMm > 0 ? stockD / 2 : lo('-y') + partD / 2;
  return { stockW, stockD, stockT, partCx, partCy };
}

/** A board this much longer or wider than the block the job wants is cut down first. */
const BOARD_SLACK_PLAN_MM = 50;
/** A board this much thicker is planed or resawn first, rather than faced off for an hour. */
const BOARD_SLACK_THICK_MM = 10;

/**
 * The block the job is planned on. Without a board, `blockFor`. With one: the
 * board, if it holds the part and its channel and is not much bigger than the
 * block the part wants; the wanted block, with `prep` saying what to cut the
 * board down to, if it is much bigger or a side setup needs the block flush
 * with the part; `tooSmall` if it cannot hold the part at all.
 */
export function stockFor(partW: number, partD: number, partH: number, opts: SolidMachiningOptions) {
  const want = blockFor(partW, partD, partH, opts);
  const board = opts.board;
  if (!board) return { ...want, prep: null as string | null, tooSmall: null as string | null };

  const moat = moatFor(opts);
  const flush = new Set(opts.flushFaces ?? []);
  const lo = (face: BlockFace) => (flush.has(face) ? 0 : moat);
  // Sizes said to the operator are ones a saw can be set to: whole
  // millimetres, rounded up, or tenths where a side must end flush with the part.
  const up = (v: number, step: number) => Math.ceil(v / step - 1e-9) * step;
  const minW = up(partW + lo('-x') + lo('+x'), 1);
  const minD = up(partD + lo('-y') + lo('+y'), 1);
  if (board.widthMm < minW - 1e-6 || board.depthMm < minD - 1e-6 || board.thicknessMm < partH - 1e-6) {
    return {
      ...want, prep: null,
      tooSmall:
        `Bench stock (${f(board.widthMm)} × ${f(board.depthMm)} × ${f(board.thicknessMm)} mm) is smaller than the minimum required (${minW} × ${minD} × ${up(partH, 1)} mm; ${up(want.stockW, 1)} × ${up(want.stockD, 1)} × ${up(want.stockT, 1)} mm with full clamping frame).`,
    };
  }

  const thick = board.thicknessMm > want.stockT + BOARD_SLACK_THICK_MM;
  const stockT = thick ? up(want.stockT, 1) : board.thicknessMm;
  // On a one-sided job with no flush faces, the surrounding frame is never faced
  // (it stays at Z=0), so a larger sheet does not need to be trimmed first: the
  // program simply cuts inside its local footprint window so multiple parts can
  // be cut from one board. Two-sided flips and flush-referenced setups still
  // need the block trimmed to size.
  const needsPlanTrim =
    (flush.size > 0 && (board.widthMm > want.stockW + 0.5 || board.depthMm > want.stockD + 0.5)) ||
    (opts.sides === 2 && (board.widthMm > want.stockW + BOARD_SLACK_PLAN_MM || board.depthMm > want.stockD + BOARD_SLACK_PLAN_MM));
  const windowInBoard =
    !needsPlanTrim &&
    opts.sides === 1 &&
    flush.size === 0 &&
    (board.widthMm > want.stockW + BOARD_SLACK_PLAN_MM || board.depthMm > want.stockD + BOARD_SLACK_PLAN_MM);
  const cutPlan = needsPlanTrim || windowInBoard;
  const step = flush.size > 0 ? 0.1 : 1;
  // Never plan a cut-down block larger than the bench board we actually have.
  const cutW = Math.min(board.widthMm, +up(want.stockW, step).toFixed(1));
  const cutD = Math.min(board.depthMm, +up(want.stockD, step).toFixed(1));
  const trimmedPlan = needsPlanTrim && (cutW < board.widthMm - 1e-6 || cutD < board.depthMm - 1e-6);
  const sizes = [
    trimmedPlan ? `${cutW} x ${cutD} mm` : null,
    thick ? `${stockT} mm thick` : null,
  ].filter(Boolean).join(', ');
  const why = flush.size > 0 && trimmedPlan
    ? 'side setups reference flush faces'
    : 'to avoid excess facing';
  const prep = sizes ? `Trim stock to ${sizes} before machining (${why}).` : null;
  // Keep flush faces on the stock boundary; split any remaining margin evenly.
  const centerIn = (loFace: BlockFace, hiFace: BlockFace, partLen: number, stockLen: number) =>
    flush.has(loFace) && !flush.has(hiFace)
      ? partLen / 2
      : flush.has(hiFace) && !flush.has(loFace)
        ? stockLen - partLen / 2
        : stockLen / 2;
  if (!cutPlan) {
    // The board as it is, the part centred in it (or flush against any flush face).
    return {
      stockW: board.widthMm,
      stockD: board.depthMm,
      stockT,
      partCx: centerIn('-x', '+x', partW, board.widthMm),
      partCy: centerIn('-y', '+y', partD, board.depthMm),
      prep,
      tooSmall: null,
    };
  }
  return {
    stockW: cutW,
    stockD: cutD,
    stockT,
    partCx: centerIn('-x', '+x', partW, cutW),
    partCy: centerIn('-y', '+y', partD, cutD),
    prep,
    tooSmall: null,
  };
}

const placeInStockCache = new WeakMap<Float64Array, Map<string, Float64Array>>();

/** Oriented triangles centred in the stock in plan, their top at `topZ`. */
export function placeInStock(
  oriented: Float64Array,
  b: { mnX: number; mnY: number; mxX: number; mxY: number; mxZ: number },
  stockCx: number,
  stockCy: number,
  topZ: number
): Float64Array {
  const cacheKey = `${b.mnX},${b.mxX},${b.mnY},${b.mxY},${b.mxZ},${stockCx},${stockCy},${topZ}`;
  let perOriented = placeInStockCache.get(oriented);
  if (perOriented) {
    const cached = perOriented.get(cacheKey);
    if (cached) return cached;
  } else {
    perOriented = new Map();
    placeInStockCache.set(oriented, perOriented);
  }
  const tris = new Float64Array(oriented.length);
  for (let i = 0; i < oriented.length; i += 3) {
    tris[i] = oriented[i] - (b.mnX + b.mxX) / 2 + stockCx;
    tris[i + 1] = oriented[i + 1] - (b.mnY + b.mxY) / 2 + stockCy;
    tris[i + 2] = oriented[i + 2] - b.mxZ + topZ;
  }
  if (perOriented.size >= 16) {
    const oldest = perOriented.keys().next().value;
    if (oldest !== undefined) perOriented.delete(oldest);
  }
  perOriented.set(cacheKey, tris);
  return tris;
}

/**
 * Turns a scene into the programs that machine it out of a block.
 *
 * One or two sides as solid machining always has, or, with `setups` 'auto'
 * or a list of faces, as many setups as the part needs (`solidSetups.ts`).
 */
export function generateSolidMachining(
  scene: SceneGraph,
  userOptions?: Partial<SolidMachiningOptions>
): SolidMachiningResult {
  const opts: SolidMachiningOptions = { ...DEFAULT_SOLID_OPTIONS, ...userOptions };
  if (opts.setups === undefined) return generateSolidSides(scene, opts);
  if (opts.setups === 1 || opts.setups === 2) {
    const sided = { ...opts, sides: opts.setups };
    return sidesAsSetups(generateSolidSides(scene, sided), sided);
  }
  return generateSetups(scene, opts, { generateSides: generateSolidSides, orientPart, stockFor, placeInStock });
}

/** One side or two, the top and the flip. */
function generateSolidSides(
  scene: SceneGraph,
  userOptions?: Partial<SolidMachiningOptions>
): SolidMachiningResult {
  const opts: SolidMachiningOptions = { ...DEFAULT_SOLID_OPTIONS, ...userOptions };
  const warnings: string[] = [];

  const fail = (error: string): SolidMachiningResult => ({
    success: false,
    error,
    warnings,
    sides: [],
    stock: { widthMm: 0, depthMm: 0, thicknessMm: 0 },
    bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0, minZ: 0, maxZ: 0 },
    partBounds: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    partSizeMm: { x: 0, y: 0, z: 0 },
    partVolumeMm3: 0,
    unreachablePercent: 0,
    tabsPlaced: 0,
    tabs: [],
    pins: [],
    estimatedTimeSeconds: 0,
    totalCutDistanceMm: 0,
  });

  const { tris: sceneTris, skipped, warnings: sceneWarnings } = collectSceneTriangles(scene);
  warnings.push(...sceneWarnings);
  if (skipped.length > 0) warnings.push(`Skipped (no solid volume to cut): ${skipped.join(', ')}.`);
  if (sceneTris.length === 0) return fail('No solid geometry found in the scene to machine.');

  // --- The part, the right way up and at size -------------------------------
  const scale = Math.max(0.01, opts.scalePercent / 100) * 1000;
  const { oriented, mnX, mnY, mxX, mxY, mxZ, partW, partD, partH } = orientPart(sceneTris, opts.up, scale);
  if (partW <= 1e-6 || partD <= 1e-6 || partH <= 1e-6) {
    return fail('The scene has no volume in this orientation, so there is no part to cut.');
  }
  const largest = Math.max(partW, partD, partH);
  if (largest > MAX_SOLID_PART_MM) {
    const fit = fittingScalePercent(largest / opts.scalePercent * 100);
    return fail(
      `At ${opts.scalePercent}% the part is ${f(partW)} x ${f(partD)} x ${f(partH)} mm, past the ` +
        `${MAX_SOLID_PART_MM} mm a router can mill from solid. Scale it down: ${fit}% makes it ` +
        `${f((largest * fit) / opts.scalePercent)} mm at its largest.`
    );
  }

  // --- Stock, channel and frame ----------------------------------------------
  const moat = moatFor(opts);
  const frame = Math.max(0, opts.frameWidthMm);
  const twoSided = opts.sides === 2;

  const { stockW, stockD, stockT, partCx, partCy, prep, tooSmall } = stockFor(partW, partD, partH, opts);
  if (tooSmall) return fail(tooSmall);
  if (prep) warnings.unshift(prep);
  const flush = new Set(opts.flushFaces ?? []);

  if (stockW < partW - 1e-6 || stockD < partD - 1e-6) {
    const need = blockFor(partW, partD, partH, { ...opts, stockWidthMm: 0, stockDepthMm: 0, stockThicknessMm: 0 });
    return fail(
      `The ${stockW} x ${stockD} mm stock is smaller than the ${f(partW)} x ${f(partD)} mm part this way up. ` +
        `It needs at least ${f(need.stockW)} x ${f(need.stockD)} x ${f(need.stockT)} mm with its channel and frame: ` +
        `set a bigger board, or size the block to the part.`
    );
  }
  if (flush.size === 0 && (stockW < partW + 2 * moat || stockD < partD + 2 * moat)) {
    warnings.push(
      `Stock (${stockW} × ${stockD} mm) is narrower than the part (${partW.toFixed(1)} × ${partD.toFixed(1)} mm) plus ${moat.toFixed(1)} mm perimeter channel; channel is cropped at the stock edge.`
    );
  }
  if (stockT < partH - 1e-6) {
    return fail(
      `Stock thickness (${stockT} mm) is less than part height (${partH.toFixed(1)} mm). Use thicker stock or reorient the part.`
    );
  }

  const bounds = { minX: 0, minY: 0, maxX: stockW, maxY: stockD, minZ: -stockT, maxZ: 0 };

  // Where the part sits: centred in plan, or against a flush side. Two-sided,
  // it is centred in the thickness too, so each side faces the same skin and
  // the cuts meet in the middle. One-sided, it sits on the bed and the spare
  // thickness is all skin on top.
  const stockCx = partCx;
  const stockCy = partCy;
  const topZ = twoSided ? -(stockT - partH) / 2 : -(stockT - partH);
  const tris = placeInStock(oriented, { mnX, mnY, mxX, mxY, mxZ }, stockCx, stockCy, topZ);
  const partBounds = {
    minX: Math.max(0, stockCx - partW / 2),
    minY: Math.max(0, stockCy - partD / 2),
    maxX: Math.min(stockW, stockCx + partW / 2),
    maxY: Math.min(stockD, stockCy + partD / 2),
  };

  // Each side's floor: through the middle on a two-sided job, through the
  // bottom and a touch into the spoilboard on a one-sided one.
  const depthA = sideDepthMm(partH, { ...opts, stockThicknessMm: stockT });
  const floorZ = -depthA;

  // --- Sample the part from above ---------------------------------------------
  const stepover = Math.max(
    0.05,
    (opts.finishingToolDiaMm * Math.min(100, Math.max(2, opts.finishingStepoverPercent))) / 100
  );
  let res = Math.min(stepover, 0.6);
  let cols = Math.ceil(stockW / res) + 1;
  let rows = Math.ceil(stockD / res) + 1;
  if (cols * rows > MAX_HEIGHTMAP_CELLS) {
    const shrink = Math.sqrt((cols * rows) / MAX_HEIGHTMAP_CELLS);
    res *= shrink;
    cols = Math.ceil(stockW / res) + 1;
    rows = Math.ceil(stockD / res) + 1;
    warnings.push(
      `Heightmap resolution capped at ${res.toFixed(2)} mm (requested stepover ${stepover.toFixed(2)} mm).`
    );
  }
  const stepX = cols > 1 ? stockW / (cols - 1) : res;
  const stepY = rows > 1 ? stockD / (rows - 1) : res;

  const { top, bottom, thickness, hit } = sampleColumns(tris, bounds, cols, rows);
  const probe = columnProbe(tris, bounds);

  // What is round the part: the channel, the frame beyond it, and any hole
  // the part encloses.
  const outside = outsideMask(hit, cols, rows);
  const dist = distanceTransform(hit, cols, rows);
  const moatMask = new Uint8Array(cols * rows);
  const frameMask = new Uint8Array(cols * rows);
  const moatCells = moat / res;
  for (let k = 0; k < hit.length; k++) {
    if (hit[k]) continue;
    if (!outside[k]) continue; // enclosed: floor, handled below
    if (dist[k] <= moatCells) moatMask[k] = 1;
    else frameMask[k] = 1;
  }

  let tabKeepOutMask: Uint8Array | undefined;
  if (opts.tabKeepOut && opts.tabKeepOut.length > 0) {
    tabKeepOutMask = new Uint8Array(cols * rows);
    for (const box of opts.tabKeepOut) {
      const c0 = Math.max(0, Math.floor(box.minX / stepX));
      const c1 = Math.min(cols - 1, Math.ceil(box.maxX / stepX));
      const r0 = Math.max(0, Math.floor(box.minY / stepY));
      const r1 = Math.min(rows - 1, Math.ceil(box.maxY / stepY));
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          tabKeepOutMask[r * cols + c] = 1;
        }
      }
    }
  }

  const tabs = placeTabs(
    hit, moatMask, frameMask, cols, rows, res,
    Math.max(0, Math.round(opts.tabCount)), opts.tabWidthMm, moat, tabKeepOutMask
  );
  const tabsPlaced = tabs.anchors.length;
  if (tabsPlaced < Math.round(opts.tabCount)) {
    warnings.push(
      `Placed ${tabsPlaced} of ${Math.round(opts.tabCount)} tabs (insufficient surrounding frame at remaining positions).`
    );
  }
  if (tabsPlaced === 0) {
    warnings.push(
      'Through-cut has no holding tabs; ensure the part is secured separately.'
    );
  }
  /*
   * Each tab's height, from the part at the cell it is joined to.
   *
   * One-sided, a tab stands on the bottom of the stock, which is always solid
   * under the part. Two-sided, it was put at the stock's midplane whatever the
   * part was doing there - and where the edge does not span the middle, as on
   * a flange at the bottom of a tall boss or a tapered side, the tab was
   * machined joined to nothing while the part beside it was cut away. Now it
   * is as near the middle as the part's edge at that point allows.
   */
  const tabT = opts.tabThicknessMm;
  const tabZ = tabs.anchors.map((k) => {
    if (!twoSided) {
      const topZ = Math.min(0, Math.max(floorZ, -(stockT - tabT)));
      return { topZ, bottomZ: Math.max(floorZ, -stockT) };
    }
    let topZ = Math.min(0, Math.min(top[k], Math.max(-stockT / 2 + tabT / 2, bottom[k] + tabT)));
    let bottomZ = Math.max(-stockT, topZ - tabT);
    if (top[k] >= floorZ && -stockT - bottom[k] >= floorZ) {
      topZ = Math.max(floorZ, Math.min(0, topZ));
      bottomZ = Math.max(-stockT, Math.min(-stockT - floorZ, topZ - tabT));
    }
    return { topZ, bottomZ };
  });

  // --- Registration pins ----------------------------------------------------
  const pins: { x: number; y: number }[] = [];
  // Pins go in the frame at the ends, so not with an end flush.
  const endFlush = flush.has('-x') || flush.has('+x');
  if (twoSided && opts.registrationPins && endFlush) {
    warnings.push(
      'No registration pins: the part runs right up to an end of the block, leaving no frame there ' +
        'to bore them in, so the flip is zeroed on the block itself instead.'
    );
  }
  if (twoSided && opts.registrationPins && !endFlush) {
    const pinR = opts.pinDiaMm / 2;
    // Never nearer an edge than the pin in the middle of the end frame.
    const edgeWall = Math.max(1, frame / 2 - pinR);
    // The whole hole in the frame with a millimetre to spare, not only its
    // centre: a stock given narrower than part, channel and frame leaves
    // less frame than was asked for, and the hole ran into the channel.
    const fits = (c: number, r: number) => {
      const x = c * stepX, y = r * stepY;
      const k = r * cols + c;
      return frameMask[k] === 1 && dist[k] * res - pinR >= moat + 1 &&
        Math.min(x, stockW - x, y, stockD - y) - pinR >= edgeWall - 1e-6;
    };
    // The block turns over left to right, so a pin at (x, y) lands where its
    // partner at (W - x, y) was: any such pair registers. The ends of the
    // frame at mid-depth come first; a long part reaches them (a fish's nose
    // and tail), so then search the frame for the pair farthest apart, which
    // is usually in the corners.
    const mid = Math.min(rows - 1, Math.max(0, Math.round(stockCy / stepY)));
    const end = Math.min(cols - 1, Math.max(0, Math.round(frame / 2 / stepX)));
    let best: { c: number; r: number } | null =
      frame >= opts.pinDiaMm + 2 && fits(end, mid) && fits(cols - 1 - end, mid) ? { c: end, r: mid } : null;
    // A pair closer than half the block barely holds it square.
    const maxC = Math.floor((cols - 1) / 4);
    for (let c = 0; !best && c <= maxC; c++) {
      let bestR = -1;
      for (let r = 0; r < rows; r++) {
        if (!fits(c, r) || !fits(cols - 1 - c, r)) continue;
        if (bestR < 0 || Math.abs(r - mid) < Math.abs(bestR - mid)) bestR = r;
      }
      if (bestR >= 0) best = { c, r: bestR };
    }
    if (best) {
      const x = best.c === end ? frame / 2 : best.c * stepX;
      const y = best.r === mid ? stockCy : best.r * stepY;
      pins.push({ x, y }, { x: stockW - x, y });
    } else {
      warnings.push(
        `No room in the frame for a pair of ${opts.pinDiaMm} mm registration pins: each needs ` +
          `${f(moat + 1)} mm of stock between it and the part. Use a longer board or a smaller pin, or turn pins off.`
      );
    }
  }

  // Bored with whichever cutter does the roughing.
  const pinToolDia = opts.roughingEnabled ? opts.roughingToolDiaMm : opts.finishingToolDiaMm;
  if (pins.length > 0) {
    const boreDepth = stockT + opts.pinDepthMm;
    // A pin hole has to go right through the block to register the flip, so
    // one the bit cannot get to the bottom of is no hole at all: the holder
    // stops it at the stickout, and without one said it reaches as far as the
    // planner lets it.
    const holderAt = opts.toolStickoutMm > 0
      ? (opts.holderDiaMm > 0 ? opts.toolStickoutMm : Math.max(opts.toolStickoutMm - 1, pinToolDia * MAX_AVAILABLE_REACH_DIAMETERS))
      : pinToolDia * MAX_AVAILABLE_REACH_DIAMETERS;
    if (pinToolDia > opts.pinDiaMm + 1e-6) {
      warnings.push(
        `The ${pinToolDia} mm cutter is too wide to bore a ${opts.pinDiaMm} mm pin hole; the pins are skipped.`
      );
      pins.length = 0;
    } else if (boreDepth > holderAt - 0.5) {
      warnings.push(
        `The pin holes go ${f(boreDepth)} mm deep, through the block and into the spoilboard, ` +
          `but the cutter only sticks ${f(holderAt)} mm out of its holder; the pins are skipped. ` +
          `Fit the cutter longer, or register the flip by hand.`
      );
      pins.length = 0;
    } else if (opts.pinDiaMm - pinToolDia < 2 * PECK_BELOW_MM) {
      warnings.push(
        `${opts.pinDiaMm} mm pin holes are peck-drilled at the ${pinToolDia} mm cutter diameter (insufficient radial clearance for helical boring).`
      );
    }
  }

  // --- What neither side can reach --------------------------------------------
  // The two heightmaps between them leave every column filled from its top
  // surface to its bottom; the part only occupies `thickness` of it. The gap
  // is material that stays, and on a one-sided job so does everything below
  // the top surface.
  const cellArea = stepX * stepY;
  let partVolume = 0;
  let leftover = 0;
  for (let k = 0; k < hit.length; k++) {
    if (!hit[k]) continue;
    partVolume += thickness[k] * cellArea;
    const kept = twoSided ? top[k] - bottom[k] : top[k] - (-stockT);
    leftover += Math.max(0, kept - thickness[k]) * cellArea;
  }
  const unreachablePercent = partVolume > 0 ? (100 * leftover) / partVolume : 0;
  if (unreachablePercent > 1) {
    warnings.push(
      twoSided
        ? `~${unreachablePercent.toFixed(0)}% of part volume is occluded from both +Z and -Z (side features or undercuts) and will remain uncut.`
        : `~${unreachablePercent.toFixed(0)}% of part volume lies beneath overhangs and remains solid in a single-sided job; use two-sided machining or reorient.`
    );
  }

  // --- The two surfaces -------------------------------------------------------
  const material = materialSpec(opts.material);
  const finishRad = Math.max(0.05, opts.finishingToolDiaMm / 2);
  const toolClearRad = Math.max(finishRad, opts.roughingEnabled ? opts.roughingToolDiaMm / 2 : 0);
  const tipOffset = tipSideContactOffsetMm(opts);
  const deepMoatRad = tipOffset > 0 ? Math.max(toolClearRad, 2 * finishRad) : toolClearRad;
  const distToMoat = distanceTransform(moatMask, cols, rows);

  const surfaceFor = (side: 'A' | 'B'): Heightmap => {
    const z = new Float32Array(cols * rows);
    const deepSources: number[] = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        // Side B looks at the block turned over left to right: its column c is
        // side A's column cols-1-c, and its heights are A's bottoms, measured
        // up from what was the underside.
        const src = side === 'A' ? r * cols + c : r * cols + (cols - 1 - c);
        const k = r * cols + c;
        if (hit[src]) {
          // The part's own surface, however deep it is. When a stepped flange
          // or foot sits below the midplane floor near the moat, the part's
          // own underside blocks the opposite setup from reaching up to clear
          // above it, so this side must machine all the way down to `h` and
          // clear the adjacent moat down to match (`deepSources`).
          const h = side === 'A' ? top[src] : -stockT - bottom[src];
          if (twoSided && h < floorZ && distToMoat[src] * res <= toolClearRad) {
            deepSources.push(k);
          }
          z[k] = Math.min(0, Math.max(-stockT, h));
        } else if (frameMask[src]) {
          z[k] = 0;
        } else if (tabs.mask[src]) {
          // Side A cuts down to the tab's top; side B, looking up from the
          // underside, up to its bottom.
          const tab = tabZ[tabs.mask[src] - 1];
          const hTab = side === 'A' ? tab.topZ : -stockT - tab.bottomZ;
          z[k] = Math.min(0, Math.max(-stockT, hTab));
          if (z[k] < floorZ - 1e-6) deepSources.push(k);
        } else {
          z[k] = floorZ;
        }
      }
    }
    if (deepSources.length > 0) {
      const clearCells = Math.ceil(deepMoatRad / res) + 1;
      const safeBottomZ = twoSided ? -Math.max(stockT / 2 + SIDE_OVERLAP_MM, stockT - 0.5) : floorZ;
      for (const k0 of deepSources) {
        const r0 = Math.floor(k0 / cols);
        const c0 = k0 - r0 * cols;
        const src0 = side === 'A' ? r0 * cols + c0 : r0 * cols + (cols - 1 - c0);
        const targetZ = twoSided && tipOffset > 0 && hit[src0]
          ? Math.max(safeBottomZ, z[k0] - tipOffset)
          : z[k0];
        for (let dr = -clearCells; dr <= clearCells; dr++) {
          const r = r0 + dr;
          if (r < 0 || r >= rows) continue;
          for (let dc = -clearCells; dc <= clearCells; dc++) {
            if (Math.hypot(dc * stepX, dr * stepY) > deepMoatRad + res) continue;
            const c = c0 + dc;
            if (c < 0 || c >= cols) continue;
            const src = side === 'A' ? r * cols + c : r * cols + (cols - 1 - c);
            if (!moatMask[src] || tabs.mask[src]) continue;
            const k = r * cols + c;
            if (targetZ < z[k]) z[k] = targetZ;
          }
        }
      }
    }
    // The datum notches: waste the planner chose for them, cut on side A like
    // any other, so roughing and finishing take them out with the rest.
    if (side === 'A') {
      for (const n of opts.datumNotches ?? []) {
        for (let r = 0; r < rows; r++) {
          const y = r * stepY;
          if (y < n.y0 - 1e-9 || y > n.y1 + 1e-9) continue;
          for (let c = 0; c < cols; c++) {
            const x = c * stepX;
            if (x < n.x0 - 1e-9 || x > n.x1 + 1e-9) continue;
            const k = r * cols + c;
            z[k] = Math.min(z[k], -n.depthMm);
          }
        }
      }
    }
    return { minX: 0, minY: 0, maxX: stockW, maxY: stockD, cols, rows, stepX, stepY, z };
  };

  // Tooling the shared core reads. The relief-only fields are given values
  // that describe this job rather than left at the relief defaults, because
  // the core prints some of them.
  const carveOpts: ReliefCarveOptions = {
    ...opts,
    stockWidthMm: stockW,
    stockDepthMm: stockD,
    stockThicknessMm: stockT,
    carveDepthMm: depthA,
    verticalScaleMode: 'proportional',
    verticalExaggeration: 1,
    fitMode: 'manual',
    backgroundMode: 'carve',
    invertRelief: false,
  };

  const actualFrameMm = Math.max(0, Math.min((stockW - partW) / 2 - moat, (stockD - partD) / 2 - moat));
  const common = [
    `; Stock       : ${f(stockW)} x ${f(stockD)} x ${f(stockT)} mm ${material.label.toLowerCase()}`,
    `; Part        : ${f(partW)} x ${f(partD)} x ${f(partH)} mm, model ${opts.up} up, ${opts.scalePercent}% scale`,
    `; Channel     : ${f(moat)} mm round the part, ${f(actualFrameMm)} mm frame beyond it`,
    `; Tabs        : ${tabsPlaced} x ${f(opts.tabWidthMm)} mm wide, ${f(opts.tabThicknessMm)} mm thick`,
    '; Origin      : near-left corner of the stock, top face, Z0',
    `; Extents     : X0..${f(stockW)}  Y0..${f(stockD)} (all cuts are +X +Y of zero)`,
  ];

  const sides: SolidSideResult[] = [];
  const sideCount = twoSided ? 2 : 1;
  for (let s = 0; s < sideCount; s++) {
    const side: 'A' | 'B' = s === 0 ? 'A' : 'B';
    const uniqueNotchLines = [...new Set(
      (opts.datumNotches ?? []).map(
        (n) => `; Datum notch : ${f(n.x1 - n.x0)} mm cube out of the corner at X${f(n.x0)}-${f(n.x1)} Y${f(n.y0)}-${f(n.y1)}, the zero for a turned setup`
      )
    )];
    const header =
      side === 'A'
        ? [
            opts.setupHeaderLabel
              ? `; Solid part machining — ${opts.setupHeaderLabel}`
              : twoSided
                ? '; Solid part machining — SIDE A of 2'
                : '; Solid part machining — one side',
            ...common,
            ...(opts.setupHasTurnedFaces
              ? ['; Then        : follow the next setup in the multi-setup plan and re-zero as directed on its setup card']
              : twoSided
                ? [
                    `; Then        : flip the block over LEFT TO RIGHT (about the Y axis)${
                      pins.length ? ' and drop it back onto the pins' : ', re-zero X and Y on the new near-left corner'
                    }, re-zero Z on the new top face, and run side B`,
                  ]
                : [`; Through cut : ${f(opts.throughCutMm)} mm into the spoilboard`]),
            ...uniqueNotchLines,
          ]
        : [
            opts.setupHeaderLabelB
              ? `; Solid part machining — ${opts.setupHeaderLabelB}`
              : '; Solid part machining — SIDE B of 2',
            ...common,
            opts.setupUsesDatumNotchB || opts.setupHasTurnedFaces
              ? `; Setup       : bottom face (-Z) up; ${
                  opts.setupUsesDatumNotchB
                    ? 're-zero X and Y on the datum notch walls'
                    : pins.length
                      ? 'seat the block onto the registration pins'
                      : 're-zero X and Y on the near-left corner of the block'
                }, and re-zero Z on this top face.`
              : `; Setup       : side A already cut; block flipped LEFT TO RIGHT${
                  pins.length ? ' onto the registration pins' : ''
                }, Z zeroed on this face. Do not re-zero X or Y${pins.length ? '' : ' unless the stock was cut to size'}.`,
          ];

    let prelude: string[] | undefined;
    if (side === 'A' && pins.length > 0) {
      const plunge = opts.roughingEnabled ? opts.roughingPlungeRate : opts.finishingPlungeRate;
      const feed = opts.roughingEnabled ? opts.roughingFeedrate : opts.finishingFeedrate;
      const pitch = opts.roughingEnabled ? opts.roughingStepdownMm : Math.max(0.2, opts.finishingToolDiaMm / 2);
      prelude = ['; --- OP 0: registration pins ----------------------------------'];
      for (const p of pins) {
        prelude.push(
          ...pinBore(p.x, p.y, pinToolDia, opts.pinDiaMm, -(stockT + opts.pinDepthMm), pitch, plunge, feed, opts.safeZ)
        );
      }
      prelude.push('G0 X0 Y0 ; back over the origin before the part');
    }

    const surface = surfaceFor(side);
    // As deep as this side's own surfaces go, which on a pocketed part is
    // further than the half way it shares the channel at.
    let deepest = 0;
    for (let k = 0; k < surface.z.length; k++) deepest = Math.max(deepest, -surface.z[k]);
    // Past the half only by more than the surface's own float rounding.
    const depth = deepest > depthA + 1e-3 ? deepest : depthA;
    if (opts.toolStickoutMm > 0 && depth > opts.toolStickoutMm + 1e-3) {
      warnings.push(
        `Side ${side} cut depth (${f(depth)} mm) exceeds tool stickout (${f(opts.toolStickoutMm)} mm) — the collet nut will hit the stock. Fit the cutter with at least ${f(depth + 2)} mm stickout or reduce cut depth.`
      );
    }
    // Side B stands turned left to right, so what is gone from its face is mirrored.
    const cutsBeforeSide = side === 'A' ? (opts.earlierCuts ?? []) : (opts.earlierCutsB ?? opts.earlierCuts ?? []);
    const touchOff = {
      standsAt: (px: number, py: number) => {
        const x = side === 'A' ? px : stockW - px;
        return !pins.some((p) => Math.hypot(p.x - x, p.y - py) <= opts.pinDiaMm / 2) &&
          !cutsBeforeSide.some((b) =>
            x >= b.x0 && x <= b.x1 && py >= b.y0 && py <= b.y1 && (side === 'A' ? b.z1 > -1e-6 : b.z0 < -stockT + 1e-6));
      },
    };
    const channel = moatMask.some((m, k) => m === 1 && !tabs.mask[k]);
    // The channel and the frame, more than a finishing bit's radius off the
    // part: scrap, whose walls are not finished (see `SurfaceJob.scrap`).
    // Within that radius the passes down the part's own walls still run.
    const scrapBeyond = (finishRad + res) / res;
    const scrap = (px: number, py: number) => {
      const c = Math.min(cols - 1, Math.max(0, Math.round(px / stepX)));
      const r = Math.min(rows - 1, Math.max(0, Math.round(py / stepY)));
      const src = side === 'A' ? r * cols + c : r * cols + (cols - 1 - c);
      return (moatMask[src] === 1 || frameMask[src] === 1) && !tabs.mask[src] && dist[src] > scrapBeyond;
    };
    // The part's own faces between the samples, so its walls are finished
    // where they stand rather than somewhere in the cell they were sampled in.
    const exactAt = (px: number, py: number) => {
      const at = probe(side === 'A' ? px : stockW - px, py);
      if (!at) return NaN;
      return Math.min(0, Math.max(-stockT, side === 'A' ? at.top : -stockT - at.bottom));
    };
    const sideNotches = side === 'A' ? (opts.datumNotches ?? []) : [];
    const runOff = {
      minX: flush.has(side === 'A' ? '-x' : '+x') || sideNotches.some((n) => n.x0 <= 1e-6),
      maxX: flush.has(side === 'A' ? '+x' : '-x') || sideNotches.some((n) => n.x1 >= stockW - 1e-6),
      minY: flush.has('-y') || sideNotches.some((n) => n.y0 <= 1e-6),
      maxY: flush.has('+y') || sideNotches.some((n) => n.y1 >= stockD - 1e-6),
    };
    const hasRunOff = runOff.minX || runOff.maxX || runOff.minY || runOff.maxY;
    const cut = machineSurface(
      {
        surface, bounds, depthMm: depth, resolution: res, header, prelude, noun: 'cut', touchOff, scrap, exactAt,
        // Until the channel is down to its floor, the part is not free of the block.
        ...(channel ? { mustReachMm: depthA } : {}),
        // Off a flush side or datum notch corner, as the relief runs off an open edge.
        ...(hasRunOff ? { runOff } : {}),
      },
      {
        ...carveOpts,
        carveDepthMm: depth,
        applyMeshLeveling: side === 'A' ? opts.applyMeshLeveling : false,
        meshLevelGrid: side === 'A' ? opts.meshLevelGrid : null,
      },
      warnings
    );
    if (!cut.success) return fail(`Side ${side}: ${cut.error ?? 'no toolpath.'}`);
    // The pin bores are in the program, so the time estimate has them; the
    // preview and the cut distance are built from the surface's own moves,
    // and had nothing of them.
    const bores = boreSegments(prelude ?? []);
    sides.push({
      ...cut,
      segments: [...bores.segments, ...cut.segments],
      totalCutDistanceMm: cut.totalCutDistanceMm + bores.distanceMm,
      side,
      depthMm: depth,
    });
  }

  // The grid is measured on whatever face was up when it was probed. After the
  // flip that face is underneath, so side B is cut without it: the program is
  // levelled when it is made, and nothing re-levels it after a fresh probe.
  if (twoSided && opts.applyMeshLeveling && opts.meshLevelGrid) {
    warnings.push(
      `Bed levelling is applied to side A only. Side B's top is the other face, which the probed ` +
        `grid does not describe, so side B is cut without levelling.`
    );
  }

  if (!twoSided && opts.throughCutMm > 0) {
    warnings.push(
      `Through-cut extends ${opts.throughCutMm} mm below the stock bottom; use a spoilboard.`
    );
  }
  if (!twoSided && tipOffset > Math.max(0, opts.throughCutMm) + 0.05) {
    warnings.push(
      `The ${f(opts.finishingToolDiaMm)} mm ${opts.finishingToolType === 'ball_nose' ? 'ball-nose' : 'V-bit'} reaches full diameter ${f(tipOffset)} mm above its tip, so steep walls will keep a small bottom skirt unless Through Cut is raised or a flat end mill is used.`
    );
  }

  // Both sides raise the same tooling warnings, because they are the same
  // tooling at the same depth. Said once.
  const seen = new Set<string>();
  const unique = warnings.filter((w) => !seen.has(w) && (seen.add(w), true));

  return {
    success: true,
    warnings: unique,
    sides,
    stock: { widthMm: stockW, depthMm: stockD, thicknessMm: stockT },
    ...(prep ? { boardPrep: prep } : {}),
    bounds,
    partBounds,
    footprint: { minX: 0, minY: 0, stepX, stepY, cols, rows, mask: hit },
    partSizeMm: { x: partW, y: partD, z: partH },
    partVolumeMm3: partVolume,
    unreachablePercent,
    tabsPlaced,
    tabs: tabs.anchors.map((k, i) => {
      const r = Math.floor(k / cols);
      return { x: (k - r * cols) * stepX, y: r * stepY, ...tabZ[i] };
    }),
    tabPrisms: tabs.anchors.map((k, i) => {
      const r0 = Math.floor(k / cols);
      const c0 = k - r0 * cols;
      const tgt = tabs.targets[i];
      const dx = (tgt.c - c0) * stepX;
      const dy = (tgt.r - r0) * stepY;
      const len = Math.hypot(dx, dy) || 1;
      const pad = res * 1.5;
      return {
        x0: c0 * stepX - (dx / len) * pad,
        y0: r0 * stepY - (dy / len) * pad,
        x1: tgt.c * stepX + (dx / len) * pad,
        y1: tgt.r * stepY + (dy / len) * pad,
        widthMm: opts.tabWidthMm,
        ...tabZ[i],
      };
    }),
    pins,
    stockTransform: (() => {
      // The scene's own millimetres, before the scale.
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < sceneTris.length; i++) {
        lo[i % 3] = Math.min(lo[i % 3], sceneTris[i] * 1000);
        hi[i % 3] = Math.max(hi[i % 3], sceneTris[i] * 1000);
      }
      const s = scale / 1000;
      return {
        rotation: [...ORIENT_MATRIX[opts.up]],
        modelOriginMm: [0, 0, 0] as [number, number, number],
        workOriginMm: [stockCx - (mnX + mxX) / 2, stockCy - (mnY + mxY) / 2, topZ - mxZ] as [number, number, number],
        scale: [s, s, s] as [number, number, number],
        modelMinMm: lo as [number, number, number],
        modelMaxMm: hi as [number, number, number],
      };
    })(),
    estimatedTimeSeconds: sides.reduce((t, s) => t + s.estimatedTimeSeconds, 0),
    totalCutDistanceMm: sides.reduce((t, s) => t + s.totalCutDistanceMm, 0),
  };
}
