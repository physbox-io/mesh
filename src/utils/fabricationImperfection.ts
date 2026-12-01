// ---------------------------------------------------------------------------
// Fabrication Checkpoint Imperfections — pure, store-free, deterministic.
//
// Feeds `BadlyMadeLevel` through Mesh's `Add Simulation` fabrication stages so
// errors genuinely compound across checkpoints (e.g. rickety CNC master ->
// misaligned mold -> warped cast with parting-line seam), while keeping raw
// exported G-code / STL / 3MF files clean and exact.
//
// Exact no-op when `level` is `'off'` or `undefined`.
// ---------------------------------------------------------------------------

import type { BadlyMadeLevel, SceneNode } from '../types/scene';
import type { SimulationJobOptions } from './simulatedPart';
import type { SheetJobOptions } from './sheetSimulation';
import { badlyMadeProfileOf, seededSigned, seededUnit } from './imperfection';

export interface FabricationDefectProfile {
  /** CNC spindle runout (adds to effective tool diameter, mm). */
  cncRunoutMm: number;
  /** CNC XY reversing backlash (mm). */
  cncBacklashMm: number;
  /** CNC gantry out-of-square skew (rad). */
  cncSkewRad: number;
  /** CNC Z-zero calibration drift (mm). */
  cncZDriftMm: number;
  /** CNC cutting chatter ripple amplitude (mm). */
  cncChatterMm: number;
  /** Multi-setup flip/vise registration error (mm). */
  cncSetupShiftMm: number;
  /** Mold / cast parting-line half-shift (mm). */
  partingShiftMm: number;
  /** Cast / mold / sheet / timber anisotropic warp & bow fraction. */
  warpFrac: number;
  /** Cast surface roughness / micro-pit amplitude (mm). */
  castRoughnessMm: number;
  /** Laser / contour kerf & slot tolerance drift (mm). */
  kerfDriftMm: number;
}

const DEFECT_SCALE: Record<BadlyMadeLevel, number> = {
  off: 0,
  workshop: 0.12,
  handbuilt: 0.35,
  sloppy: 0.68,
  poorly_handmade: 1.0,
};

export function fabricationDefectsOf(level: BadlyMadeLevel | undefined): FabricationDefectProfile {
  const s = DEFECT_SCALE[badlyMadeProfileOf(level).id];
  return {
    cncRunoutMm: 0.75 * s,
    cncBacklashMm: 0.9 * s,
    cncSkewRad: 0.028 * s,
    cncZDriftMm: 0.85 * s,
    cncChatterMm: 0.45 * s,
    cncSetupShiftMm: 1.8 * s,
    partingShiftMm: 1.6 * s,
    warpFrac: 0.035 * s,
    castRoughnessMm: 0.35 * s,
    kerfDriftMm: 0.6 * s,
  };
}

// ---- 1. CNC Machining & Relief Carve (G-code + tool runout + setups) ------

const WORD_RE = /([XYZ])([-+]?(?:\d+\.?\d*|\.\d+))/gi;

function perturbGcodeProgram(
  gcode: string,
  defects: FabricationDefectProfile,
  seed: number,
  setupTag: string,
  setupShiftX: number,
  setupShiftY: number,
): string {
  const zOffset = seededSigned(seed, `${setupTag}:z0`) * defects.cncZDriftMm;
  const skewX = seededSigned(seed, `${setupTag}:skewX`) * defects.cncSkewRad;
  const skewY = seededSigned(seed, `${setupTag}:skewY`) * defects.cncSkewRad * 0.6;
  const chatterPhase = seededUnit(seed, `${setupTag}:chPhase`) * Math.PI * 2;
  const lines = gcode.split('\n');

  let curX = 0, curY = 0, curZ = 0;
  let dirX = 0, dirY = 0;
  let modalMove: 'G0' | 'G1' | 'ARC' = 'G0';
  let relativeMode = false;
  let pathDist = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const commentIdx = raw.indexOf(';');
    const beforeSemi = commentIdx >= 0 ? raw.slice(0, commentIdx) : raw;
    const semiComment = commentIdx >= 0 ? raw.slice(commentIdx) : '';
    // Preserve parenthesized `(...)` comments so tokens inside them are never rewritten.
    const parens: string[] = [];
    const code = beforeSemi.replace(/\([^)]*\)/g, (tok) => {
      parens.push(tok);
      return `__P_COMMENT_${parens.length - 1}__`;
    });
    if (!code.trim()) continue;

    if (/\bG90\b/i.test(code)) relativeMode = false;
    if (/\bG91\b/i.test(code)) relativeMode = true;
    if (/\bG0*0\b/i.test(code)) modalMove = 'G0';
    else if (/\bG0*1\b/i.test(code)) modalMove = 'G1';
    else if (/\bG0*[23]\b/i.test(code)) modalMove = 'ARC';

    // Never add absolute offsets to G91 incremental deltas or distort G2/G3 arc radii.
    if (relativeMode || modalMove === 'ARC') continue;

    let hasCoord = false;
    let nextX = curX, nextY = curY, nextZ = curZ;
    WORD_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = WORD_RE.exec(code)) !== null) {
      hasCoord = true;
      const axis = m[1].toUpperCase();
      const val = parseFloat(m[2]);
      if (axis === 'X') nextX = val;
      else if (axis === 'Y') nextY = val;
      else if (axis === 'Z') nextZ = val;
    }
    if (!hasCoord) continue;

    const dx = nextX - curX;
    const dy = nextY - curY;
    if (Math.abs(dx) > 1e-4) dirX = dx > 0 ? 1 : -1;
    if (Math.abs(dy) > 1e-4) dirY = dy > 0 ? 1 : -1;
    pathDist += Math.hypot(dx, dy);

    const isCut = modalMove === 'G1';
    const chatter = isCut ? Math.sin(pathDist * 0.45 + chatterPhase) * defects.cncChatterMm : 0;
    const chatterZ = isCut ? Math.cos(pathDist * 0.72 + chatterPhase) * defects.cncChatterMm * 0.55 : 0;
    const backX = dirX * defects.cncBacklashMm * 0.5;
    const backY = dirY * defects.cncBacklashMm * 0.5;

    const outX = nextX + setupShiftX + backX + nextY * skewX + chatter;
    const outY = nextY + setupShiftY + backY + nextX * skewY + chatter * 0.7;
    const outZ = isCut ? nextZ + zOffset + chatterZ : nextZ;

    curX = nextX; curY = nextY; curZ = nextZ;

    const rewritten = code
      .replace(WORD_RE, (_all, axisRaw: string) => {
        const axis = axisRaw.toUpperCase();
        if (axis === 'X') return `X${outX.toFixed(3)}`;
        if (axis === 'Y') return `Y${outY.toFixed(3)}`;
        return `Z${outZ.toFixed(3)}`;
      })
      .replace(/__P_COMMENT_(\d+)__/g, (_all, idx: string) => parens[Number(idx)]);
    lines[i] = rewritten + semiComment;
  }

  return lines.join('\n');
}

/**
 * Apply rickety-CNC / miscalibrated-machine defects to a milling/relief
 * SimulationJobOptions BEFORE the cut simulator sweeps the toolpaths.
 */
export function imperfectCncJob(
  job: SimulationJobOptions,
  level: BadlyMadeLevel | undefined,
  seed = 1,
): { job: SimulationJobOptions; notes: string[] } {
  const profile = badlyMadeProfileOf(level);
  if (profile.id === 'off') return { job, notes: [] };
  const d = fabricationDefectsOf(level);

  const tools: SimulationJobOptions['tools'] = {};
  for (const [k, t] of Object.entries(job.tools)) {
    const runout = d.cncRunoutMm * (0.65 + 0.7 * seededUnit(seed, `cnc:tool:${k}`));
    tools[Number(k)] = { ...t, diameterMm: +(t.diameterMm + runout).toFixed(3) };
  }

  const gcode = perturbGcodeProgram(job.gcode, d, seed, 'cnc:A', 0, 0);
  const shiftBX = seededSigned(seed, 'cnc:flipX') * d.cncSetupShiftMm;
  const shiftBY = seededSigned(seed, 'cnc:flipY') * d.cncSetupShiftMm;
  const gcodeB = job.gcodeB
    ? perturbGcodeProgram(job.gcodeB, d, seed, 'cnc:B', shiftBX, shiftBY)
    : undefined;

  const setups = job.setups?.map((s, idx) => {
    const sx = idx === 0 ? 0 : seededSigned(seed, `cnc:setup${idx}:x`) * d.cncSetupShiftMm;
    const sy = idx === 0 ? 0 : seededSigned(seed, `cnc:setup${idx}:y`) * d.cncSetupShiftMm;
    return {
      ...s,
      gcode: perturbGcodeProgram(s.gcode, d, seed, `cnc:setup${idx}`, sx, sy),
    };
  });

  const notes = [
    `Machine imperfections (${profile.label}, seed #${seed}): ~${d.cncBacklashMm.toFixed(2)} mm XY backlash, ` +
    `${d.cncRunoutMm.toFixed(2)} mm spindle runout, ±${d.cncZDriftMm.toFixed(2)} mm Z-zero drift, ` +
    `and ${d.cncChatterMm.toFixed(2)} mm chatter`,
  ];
  return {
    job: { ...job, tools, gcode, ...(gcodeB !== undefined ? { gcodeB } : {}), ...(setups ? { setups } : {}) },
    notes,
  };
}

// ---- 2. Laser Cutting & Contour Slicing (kerf drift + gantry skew) --------

export function imperfectSheetJob(
  sheets: SheetJobOptions,
  level: BadlyMadeLevel | undefined,
  seed = 1,
): { sheets: SheetJobOptions; notes: string[] } {
  const profile = badlyMadeProfileOf(level);
  if (profile.id === 'off') return { sheets, notes: [] };
  const d = fabricationDefectsOf(level);

  const skew = seededSigned(seed, 'sheet:skew') * d.cncSkewRad;
  const scaleX = 1 - seededUnit(seed, 'sheet:sx') * d.warpFrac;
  const scaleY = 1 - seededUnit(seed, 'sheet:sy') * d.warpFrac;

  const isRouter = (sheets.routerRadiusMm ?? 0) > 0;
  // Detect stacked contour layers (multiple parts with distinct zFrom/zTo) so we
  // do not scale individual layer thicknesses into gaps/overlaps.
  const isStacked = sheets.parts.length > 1 && sheets.parts.some((p, i) => i > 0 && Math.abs(p.zFrom - sheets.parts[0].zFrom) > 0.1);

  const parts = sheets.parts.map((part, pi) => {
    // Center 2D gantry skew & scale around this part's own centroid so parts
    // positioned away from (0, 0) distort in place rather than translating away.
    let cx = 0, cy = 0, count = 0;
    for (const loop of part.loops) for (const pt of loop) { cx += pt.x; cy += pt.y; count++; }
    if (count > 0) { cx /= count; cy /= count; }

    const loops = part.loops.map((loop) =>
      loop.map(({ x, y }) => {
        const lx = x - cx, ly = y - cy;
        return {
          x: cx + lx * scaleX + ly * skew,
          y: cy + ly * scaleY + lx * skew * 0.4,
        };
      })
    );
    if (isStacked) return { ...part, loops };
    const thkScale = 1 + seededSigned(seed, `sheet:p${pi}:thk`) * d.warpFrac * 1.2;
    const midZ = (part.zFrom + part.zTo) * 0.5;
    const halfZ = (part.zTo - part.zFrom) * 0.5 * thkScale;
    return { ...part, loops, zFrom: midZ - halfZ, zTo: midZ + halfZ };
  });

  // Only widen routerRadiusMm when the job actually uses a router bit; for
  // laser cuts (routerRadiusMm === 0), keep it 0 so sharp inside corners don't
  // turn into false router-bit corner radii.
  const routerRadiusMm = isRouter ? (sheets.routerRadiusMm ?? 0) + d.kerfDriftMm * 0.5 : sheets.routerRadiusMm;
  const notes = [
    `Cut imperfections (${profile.label}, seed #${seed}): ${(d.kerfDriftMm).toFixed(2)} mm kerf/size drift, ` +
    `${(Math.abs(skew) * 180 / Math.PI).toFixed(2)}° gantry skew`,
  ];
  return { sheets: { ...sheets, parts, ...(routerRadiusMm !== undefined ? { routerRadiusMm } : {}) }, notes };
}

// ---- 3. Mold, Cast, Sheet Metal, Timber & Tube simulated meshes -----------

/**
 * Apply checkpoint-specific geometric defects (in mm, Z-up) to a simulated
 * mesh for mold, cast, sheet, timber, or tube stages. Always returns a new
 * Float32Array when active; returns the original reference when `level === 'off'`.
 */
export function imperfectSimulatedMesh(
  kind: NonNullable<SceneNode['simulation']>['kind'],
  positions: Float32Array,
  level: BadlyMadeLevel | undefined,
  seed = 1,
  opts?: { partingZMm?: number },
): { positions: Float32Array; notes: string[] } {
  const profile = badlyMadeProfileOf(level);
  if (profile.id === 'off' || positions.length < 3) return { positions, notes: [] };
  // Machining/relief/laser/contour already applied toolpath/sheet defects pre-sim;
  // only mesh-based checkpoints mutate positions here.
  if (kind === 'machining' || kind === 'relief' || kind === 'laser' || kind === 'contour') {
    return { positions, notes: [] };
  }

  const d = fabricationDefectsOf(level);
  const out = new Float32Array(positions.length);

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i + 2 < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = opts?.partingZMm ?? (minZ + maxZ) * 0.5;
  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);
  const spanZ = Math.max(1, maxZ - minZ);

  const shiftX = seededSigned(seed, `${kind}:shiftX`) * d.partingShiftMm;
  const shiftY = seededSigned(seed, `${kind}:shiftY`) * d.partingShiftMm;
  const bowAmp = d.warpFrac * Math.max(spanX, spanY, spanZ) * 0.25;
  const twistRad = seededSigned(seed, `${kind}:twist`) * d.warpFrac * 1.4;
  const shrinkX = 1 - seededUnit(seed, `${kind}:shX`) * d.warpFrac;
  const shrinkY = 1 - seededUnit(seed, `${kind}:shY`) * d.warpFrac;
  const shrinkZ = 1 - seededUnit(seed, `${kind}:shZ`) * d.warpFrac * 0.8;

  for (let i = 0; i + 2 < positions.length; i += 3) {
    let x = positions[i] - cx;
    let y = positions[i + 1] - cy;
    let z = positions[i + 2] - cz;

    const nx = x / (spanX * 0.5);
    const ny = y / (spanY * 0.5);
    const nz = z / (spanZ * 0.5);

    if (kind === 'mold' || kind === 'cast') {
      // C1 smoothstep across a narrow band around z = 0 (parting plane) so
      // mold parting faces never shred into self-intersecting triangles and
      // meshes remain watertight while still showing a clear parting-seam step.
      const band = Math.max(1.5, Math.hypot(shiftX, shiftY) * 1.5);
      const u = Math.max(-1, Math.min(1, z / band));
      const side = 0.5 * (1.5 * u - 0.5 * u * u * u);
      x = x * shrinkX + side * shiftX;
      y = y * shrinkY + side * shiftY;
      z = z * shrinkZ + bowAmp * (nx * nx - ny * ny) * 0.35;
      if (kind === 'cast' && d.castRoughnessMm > 0) {
        const rip = Math.sin(x * 0.65 + y * 0.43 + seed) * Math.cos(z * 0.58 - x * 0.31);
        x += rip * d.castRoughnessMm;
        y += rip * d.castRoughnessMm * 0.8;
      }
    } else if (kind === 'timber' || kind === 'tube') {
      // Natural bow and twist along the longest axis
      const t = spanX >= spanY && spanX >= spanZ ? nx : spanY >= spanZ ? ny : nz;
      const ang = t * twistRad;
      const c = Math.cos(ang), s = Math.sin(ang);
      if (spanX >= spanY && spanX >= spanZ) {
        const yr = y * c - z * s, zr = y * s + z * c;
        y = yr + bowAmp * t * t;
        z = zr;
        x *= shrinkX;
      } else if (spanY >= spanZ) {
        const xr = x * c - z * s, zr = x * s + z * c;
        x = xr + bowAmp * t * t;
        z = zr;
        y *= shrinkY;
      } else {
        const xr = x * c - y * s, yr = x * s + y * c;
        x = xr + bowAmp * t * t;
        y = yr;
        z *= shrinkZ;
      }
    } else {
      // Sheet metal springback / skew
      x = x * shrinkX + z * twistRad * 0.6;
      y = y * shrinkY + bowAmp * nx * nx * 0.4;
      z = z * shrinkZ;
    }

    out[i] = x + cx;
    out[i + 1] = y + cy;
    out[i + 2] = z + cz;
  }

  const labelByKind: Record<string, string> = {
    mold: `Mold imperfections (${profile.label}, seed #${seed}): ${Math.hypot(shiftX, shiftY).toFixed(2)} mm parting-line shift, ${(d.warpFrac * 100).toFixed(1)}% uneven warp`,
    cast: `Cast imperfections (${profile.label}, seed #${seed}): ${Math.hypot(shiftX, shiftY).toFixed(2)} mm parting-seam step, ${(d.warpFrac * 100).toFixed(1)}% cure shrinkage/bow, ${d.castRoughnessMm.toFixed(2)} mm surface roughness`,
    timber: `Timber imperfections (${profile.label}, seed #${seed}): ${bowAmp.toFixed(2)} mm bow, ${(Math.abs(twistRad) * 180 / Math.PI).toFixed(1)}° twist`,
    tube: `Tube imperfections (${profile.label}, seed #${seed}): ${(Math.abs(twistRad) * 180 / Math.PI).toFixed(1)}° springback/twist`,
    sheet: `Sheet imperfections (${profile.label}, seed #${seed}): ${(Math.abs(twistRad) * 180 / Math.PI).toFixed(1)}° bend springback & flange warp`,
  };
  return { positions: out, notes: [labelByKind[kind] ?? `Manufacturing imperfections (${profile.label})`] };
}
