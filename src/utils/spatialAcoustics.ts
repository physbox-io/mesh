// ---------------------------------------------------------------------------
// Camera-Relative 3D-to-Stereo Spatial Acoustic Projection (Starter #6c)
// ---------------------------------------------------------------------------
//
// Projects live MuJoCo Z-up world coordinates (x_m, y_m, z_m) into the
// Three.js Y-up viewport camera frame (matching SceneVisuals' [-PI/2, 0, 0]
// rotation: (x_t, y_t, z_t) = (x_m, z_m, -y_m)) and computes:
//   - Equal-power horizontal stereo azimuth pan in [-0.78, +0.78] with
//     near-field width softening so bench-scale mechanisms never hard-split
//     unnaturally on headphones
//   - Woodworth–Schlosberg spherical-head Interaural Time Difference (ITD)
//   - Scale-invariant inverse-distance gain & high-frequency air rolloff
//     normalized to the camera's active framing radius
//
// Pure & SSR/Vitest-safe: returns centered unity defaults whenever no camera
// or WebAudio StereoPannerNode is present.
// ---------------------------------------------------------------------------

import {
  EARLY_REFLECTION_MAX_DELAY_SEC,
  computeEarlyReflection,
  computeSourceDirectivity,
  type RoomEnclosureBounds,
  type SourceDirectivityProfile,
} from './acoustics/roomDirectivity';

export interface SpatialAcousticParams {
  /** Equal-power stereo pan in [-0.78, +0.78] (- = Left, + = Right). */
  pan: number;
  /** Inverse-distance amplitude multiplier in [0.005, 1.35] (1.0 at reference distance). */
  distanceGain: number;
  /** High-frequency air-absorption lowpass cutoff in [1200, 18000] Hz. */
  airLowpassHz: number;
  /** Woodworth–Schlosberg spherical-head ITD in seconds (+ delays right ear for left-side source). */
  itdSec: number;
  /** Euclidean camera-to-source distance in metres. */
  distanceM: number;
  /** Optional frequency-dependent source directivity gain multiplier. */
  directivityGain?: number;
  /** Optional source directivity HF beaming lowpass cutoff in Hz. */
  directivityLowpassHz?: number;
  /** Optional first-order image-source early-reflection delay in seconds. */
  earlyReflectionDelaySec?: number;
  /** Optional first-order image-source early-reflection relative gain in [0, 0.78]. */
  earlyReflectionGain?: number;
  /** Optional first-order early-reflection surface lowpass cutoff in Hz. */
  earlyReflectionLowpassHz?: number;
}

export interface SpatialAcousticOptions {
  /** Optional frequency-dependent source directivity profile. */
  directivity?: SourceDirectivityProfile | null;
  /** Optional MuJoCo Z height of the scene floor plane (m) for image-source early reflections. */
  floorZ?: number;
  /** Optional enclosing room/tabletop bounds & surface material for early reflections. */
  enclosure?: RoomEnclosureBounds | null;
}

export interface CameraPoseLike {
  matrixWorld?: { elements: ArrayLike<number> };
}

export interface ModelIdMapsLike {
  _idMaps?: Record<string, Record<string, number> | Record<number, string> | undefined>;
}

export interface DataPoseMirrorLike {
  xpos?: ArrayLike<number>;
  xmat?: ArrayLike<number>;
}

const HEAD_RADIUS_M = 0.0875;
const SPEED_OF_SOUND_AIR = 343.0;
export const MAX_STEREO_PAN = 0.78;
export const MAX_ITD_SEC = 0.00048;
export const AIR_LOWPASS_NEUTRAL_HZ = 18000;
const AIR_LOWPASS_MIN_HZ = 200;
const AIR_LOWPASS_Q = 0.55;
const ITD_MAX_DELAY_NODE_SEC = 0.01;
const ITD_EPSILON_SEC = 1e-5;
const EARLY_REFLECTION_GAIN_THRESHOLD = 0.01;

export const DEFAULT_SPATIAL_PARAMS: Readonly<SpatialAcousticParams> = Object.freeze({
  pan: 0,
  distanceGain: 1.0,
  airLowpassHz: 18000,
  itdSec: 0,
  distanceM: 0.5,
});

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return 0.5 * (lo + hi);
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / Math.max(1e-9, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Converts a point from MuJoCo Z-up world coordinates `(x_m, y_m, z_m)` into
 * Three.js Y-up world coordinates `(x_m, z_m, -y_m)`, matching `<group rotation={[-Math.PI / 2, 0, 0]}>`
 * in `SceneVisuals`.
 */
export function mujocoWorldToThreeWorld(
  mjPos: ArrayLike<number>,
): [number, number, number] {
  const xm = Number(mjPos[0]) || 0;
  const ym = Number(mjPos[1]) || 0;
  const zm = Number(mjPos[2]) || 0;
  return [xm, zm, -ym];
}

/**
 * Resolves a body's live world position in MuJoCo Z-up coordinates `[x, y, z]` from
 * the main-thread `ModelMirror` and `DataMirror` (`O(1)` typed-array read), optionally
 * transforming a body-local contact/strike offset `localPoint` through `data.xmat`.
 */
export function resolveBodyWorldPosMuJoCo(
  nodeId: string,
  modelMirror?: ModelIdMapsLike | null,
  dataMirror?: DataPoseMirrorLike | null,
  localPoint?: ArrayLike<number> | null,
  fallbackNodePos?: ArrayLike<number> | null,
): [number, number, number] | null {
  const bodyMap = modelMirror?._idMaps?.body as Record<string, number> | undefined;
  const bId = bodyMap?.[nodeId];
  const xpos = dataMirror?.xpos;
  if (typeof bId === 'number' && bId >= 0 && xpos && bId * 3 + 2 < xpos.length) {
    const ox = xpos[bId * 3];
    const oy = xpos[bId * 3 + 1];
    const oz = xpos[bId * 3 + 2];
    if (Number.isFinite(ox) && Number.isFinite(oy) && Number.isFinite(oz)) {
      const xmat = dataMirror?.xmat;
      if (
        localPoint &&
        typeof localPoint[0] === 'number' &&
        typeof localPoint[1] === 'number' &&
        typeof localPoint[2] === 'number' &&
        xmat &&
        bId * 9 + 8 < xmat.length
      ) {
        const lx = localPoint[0] || 0;
        const ly = localPoint[1] || 0;
        const lz = localPoint[2] || 0;
        const m = bId * 9;
        const wx = ox + xmat[m] * lx + xmat[m + 1] * ly + xmat[m + 2] * lz;
        const wy = oy + xmat[m + 3] * lx + xmat[m + 4] * ly + xmat[m + 5] * lz;
        const wz = oz + xmat[m + 6] * lx + xmat[m + 7] * ly + xmat[m + 8] * lz;
        if (Number.isFinite(wx) && Number.isFinite(wy) && Number.isFinite(wz)) {
          return [wx, wy, wz];
        }
      }
      return [ox, oy, oz];
    }
  }
  if (
    fallbackNodePos &&
    typeof fallbackNodePos[0] === 'number' &&
    typeof fallbackNodePos[1] === 'number' &&
    typeof fallbackNodePos[2] === 'number' &&
    Number.isFinite(fallbackNodePos[0]) &&
    Number.isFinite(fallbackNodePos[1]) &&
    Number.isFinite(fallbackNodePos[2])
  ) {
    return [fallbackNodePos[0], fallbackNodePos[1], fallbackNodePos[2]];
  }
  return null;
}

/**
 * Projects a MuJoCo Z-up world position `[x_m, y_m, z_m]` against the Three.js
 * viewport camera's column-major `matrixWorld` to compute stereo pan, ITD,
 * scale-adaptive distance gain, and HF air absorption.
 */
export function resolveSpatialAcousticParams(
  mjWorldPos: ArrayLike<number> | null | undefined,
  camera?: CameraPoseLike | null,
  referenceDistanceM?: number,
  options?: SpatialAcousticOptions | null,
): SpatialAcousticParams {
  if (!mjWorldPos || mjWorldPos.length < 3) return DEFAULT_SPATIAL_PARAMS;
  const xm = Number(mjWorldPos[0]);
  const ym = Number(mjWorldPos[1]);
  const zm = Number(mjWorldPos[2]);
  if (!Number.isFinite(xm) || !Number.isFinite(ym) || !Number.isFinite(zm)) {
    return DEFAULT_SPATIAL_PARAMS;
  }

  const el = camera?.matrixWorld?.elements;
  if (!el || el.length < 16) return DEFAULT_SPATIAL_PARAMS;

  const cx = Number(el[12]);
  const cy = Number(el[13]);
  const cz = Number(el[14]);
  let rx = Number(el[0]);
  let ry = Number(el[1]);
  let rz = Number(el[2]);
  if (
    !Number.isFinite(cx) ||
    !Number.isFinite(cy) ||
    !Number.isFinite(cz) ||
    !Number.isFinite(rx) ||
    !Number.isFinite(ry) ||
    !Number.isFinite(rz)
  ) {
    return DEFAULT_SPATIAL_PARAMS;
  }

  const rNormSq = rx * rx + ry * ry + rz * rz;
  if (rNormSq < 1e-12) return DEFAULT_SPATIAL_PARAMS;
  const invRNorm = 1 / Math.sqrt(rNormSq);
  rx *= invRNorm;
  ry *= invRNorm;
  rz *= invRNorm;

  // Inline MuJoCo Z-up -> Three.js Y-up (xm, zm, -ym) with zero temporary array allocation
  const dx = xm - cx;
  const dy = zm - cy;
  const dz = -ym - cz;
  const distM = Math.sqrt(dx * dx + dy * dy + dz * dz);

  const dRight = dx * rx + dy * ry + dz * rz;
  const sinTheta = clamp(dRight / Math.max(0.08, distM), -1, 1);
  const theta = Math.asin(sinTheta);
  const nearFade = smoothstep(0.02, 0.10, distM);

  const pan = Math.round(clamp(MAX_STEREO_PAN * sinTheta * nearFade, -MAX_STEREO_PAN, MAX_STEREO_PAN) * 10000) / 10000;

  // Woodworth–Schlosberg spherical-head ITD: (a / c) * (|theta| + |sin(theta)|)
  const rawItd = (HEAD_RADIUS_M / SPEED_OF_SOUND_AIR) * (Math.abs(theta) + Math.abs(sinTheta)) * nearFade;
  const signSin = sinTheta > 0 ? 1 : sinTheta < 0 ? -1 : 0;
  const itdSec = Math.round(clamp(-signSin * rawItd, -0.00048, 0.00048) * 1e6) / 1e6;

  // Fixed scene-scale reference distance (defaults to 1.0 m; never tracks live camera-to-origin
  // distance so zooming the camera out physically attenuates audio with 1/r inverse-distance rolloff).
  const refDist =
    referenceDistanceM !== undefined && Number.isFinite(referenceDistanceM) && referenceDistanceM > 0
      ? clamp(referenceDistanceM, 0.18, 6.0)
      : 1.0;
  const rawGain = refDist / Math.max(refDist / 1.35, distM);
  const distanceGain = Math.round(clamp(rawGain, 0.005, 1.35) * 10000) / 10000;

  const excessDist = distM > refDist ? distM - refDist : 0;
  const airLowpassHz = Math.round(clamp(18000 / (1 + 0.22 * excessDist), 1200, 18000) * 10) / 10;

  const result: SpatialAcousticParams = {
    pan,
    distanceGain,
    airLowpassHz,
    itdSec,
    distanceM: Math.round(distM * 10000) / 10000,
  };

  if (options) {
    // Camera Three.js Y-up (cx, cy, cz) -> MuJoCo Z-up (cx, -cz, cy)
    const camMj: [number, number, number] = [cx, -cz, cy];
    const srcMj: [number, number, number] = [xm, ym, zm];

    if (options.directivity) {
      const dir = computeSourceDirectivity(srcMj, camMj, options.directivity);
      result.directivityGain = dir.directivityGain;
      result.directivityLowpassHz = dir.directivityLowpassHz;
    }

    if (options.floorZ !== undefined || options.enclosure) {
      const bounds: RoomEnclosureBounds = options.enclosure
        ? { floorZ: options.floorZ, ...options.enclosure }
        : { floorZ: options.floorZ };
      const er = computeEarlyReflection(srcMj, camMj, bounds);
      result.earlyReflectionDelaySec = er.earlyDelaySec;
      result.earlyReflectionGain = er.earlyGain;
      result.earlyReflectionLowpassHz = er.earlyLowpassHz;
    }
  }

  return result;
}

function safeSampleRate(ctx: AudioContext): number {
  return Number.isFinite(ctx.sampleRate) && ctx.sampleRate >= 8000 ? ctx.sampleRate : 48000;
}

function clampAirLowpassHz(hz: number | undefined, sr: number): number {
  const maxHz = Math.max(AIR_LOWPASS_MIN_HZ, Math.min(AIR_LOWPASS_NEUTRAL_HZ, sr * 0.45));
  if (hz === undefined || !Number.isFinite(hz)) return maxHz;
  return clamp(hz, AIR_LOWPASS_MIN_HZ, maxHz);
}

function resolveCombinedGain(
  spatial: Partial<SpatialAcousticParams> | null | undefined,
  maxGain: number,
): number {
  const dGain =
    spatial?.distanceGain !== undefined && Number.isFinite(spatial.distanceGain)
      ? clamp(spatial.distanceGain, 0.005, maxGain)
      : 1.0;
  const dirGain =
    spatial?.directivityGain !== undefined && Number.isFinite(spatial.directivityGain)
      ? clamp(spatial.directivityGain, 0.05, 1.5)
      : 1.0;
  return clamp(dGain * dirGain, 0.002, maxGain);
}

function resolveCombinedLowpassHz(
  spatial: Partial<SpatialAcousticParams> | null | undefined,
  sr: number,
): number {
  const airHz = clampAirLowpassHz(spatial?.airLowpassHz, sr);
  if (spatial?.directivityLowpassHz !== undefined && Number.isFinite(spatial.directivityLowpassHz)) {
    const dirHz = clampAirLowpassHz(spatial.directivityLowpassHz, sr);
    return Math.min(airHz, dirHz);
  }
  return airHz;
}

/**
 * Splits signed Woodworth–Schlosberg ITD (`+` delays right ear for left-side source)
 * into non-negative `(delayL, delayR)` ear delays in seconds.
 */
export function resolveItdEarDelays(itdSec: number | undefined): [number, number] {
  if (itdSec === undefined || !Number.isFinite(itdSec)) return [0, 0];
  const clamped = clamp(itdSec, -MAX_ITD_SEC, MAX_ITD_SEC);
  return clamped < 0 ? [-clamped, 0] : [0, clamped];
}

/**
 * Cancels future automation on `param` while holding its exact live audio-thread
 * value via `cancelAndHoldAtTime(now)` (falling back to `cancelScheduledValues(now)`
 * in environments without `cancelAndHoldAtTime`), preventing Blink/Chromium step clicks.
 */
export function cancelParamHold(param: AudioParam, now: number): boolean {
  const p = param as AudioParam & { cancelAndHoldAtTime?: (t: number) => AudioParam };
  if (typeof p.cancelAndHoldAtTime === 'function') {
    try {
      p.cancelAndHoldAtTime(now);
      return true;
    } catch {
      // Fall back to cancelScheduledValues
    }
  }
  if (typeof param.cancelScheduledValues === 'function') {
    try {
      param.cancelScheduledValues(now);
    } catch { /* ignore */ }
  }
  return false;
}

function setParamSmooth(
  param: AudioParam,
  value: number,
  now: number,
  immediate: boolean,
  tauSec: number,
): void {
  try {
    cancelParamHold(param, now);
    if (immediate || typeof param.setTargetAtTime !== 'function') {
      param.setValueAtTime(value, now);
    } else {
      param.setTargetAtTime(value, now, tauSec);
    }
  } catch {
    try {
      param.setValueAtTime(value, now);
    } catch { /* ignore */ }
  }
}

interface ItdNodes {
  splitter: ChannelSplitterNode;
  delayL: DelayNode;
  delayR: DelayNode;
  merger: ChannelMergerNode;
}

function createItdStage(
  ctx: AudioContext,
  target: AudioNode,
  now: number,
  itdSec: number,
): ItdNodes | null {
  if (
    typeof ctx.createChannelSplitter !== 'function' ||
    typeof ctx.createChannelMerger !== 'function' ||
    typeof ctx.createDelay !== 'function'
  ) {
    return null;
  }
  try {
    const splitter = ctx.createChannelSplitter(2);
    try {
      splitter.channelCount = 2;
      splitter.channelCountMode = 'explicit';
      splitter.channelInterpretation = 'speakers';
    } catch { /* mock nodes may have read-only channel props */ }
    const delayL = ctx.createDelay(ITD_MAX_DELAY_NODE_SEC);
    const delayR = ctx.createDelay(ITD_MAX_DELAY_NODE_SEC);
    const merger = ctx.createChannelMerger(2);
    const [dL, dR] = resolveItdEarDelays(itdSec);
    delayL.delayTime.setValueAtTime(dL, now);
    delayR.delayTime.setValueAtTime(dR, now);

    splitter.connect(delayL, 0);
    splitter.connect(delayR, 1);
    delayL.connect(merger, 0, 0);
    delayR.connect(merger, 0, 1);
    merger.connect(target);
    return { splitter, delayL, delayR, merger };
  } catch {
    return null;
  }
}

/**
 * Lightweight WebAudio spatial send wrapper
 * (`[GainNode] -> [AirLowpass] -> [StereoPannerNode] -> [ITD Split/Delay/Merge] -> destination`)
 * for one-shot percussive impacts or snaps. Bypasses neutral stages and degrades cleanly
 * in headless/mock AudioContexts lacking optional WebAudio node factories.
 */
export function createSpatialSend(
  ctx: AudioContext,
  destination: AudioNode,
  spatial?: Partial<SpatialAcousticParams> | null,
): { input: AudioNode; disconnect: () => void } {
  if (!spatial) {
    return { input: destination, disconnect: () => {} };
  }
  const sr = safeSampleRate(ctx);
  const pan = Number.isFinite(spatial.pan) ? clamp(spatial.pan!, -1, 1) : 0;
  const combinedGain = resolveCombinedGain(spatial, 2.0);
  const combinedLpHz = resolveCombinedLowpassHz(spatial, sr);
  const hasExplicitLp =
    (spatial.airLowpassHz !== undefined && Number.isFinite(spatial.airLowpassHz)) ||
    (spatial.directivityLowpassHz !== undefined && Number.isFinite(spatial.directivityLowpassHz));
  const airLpBypassHz = Math.min(AIR_LOWPASS_NEUTRAL_HZ - 500, sr * 0.44);
  const itdSec = Number.isFinite(spatial.itdSec) ? clamp(spatial.itdSec!, -MAX_ITD_SEC, MAX_ITD_SEC) : 0;
  const earlyGain =
    spatial.earlyReflectionGain !== undefined && Number.isFinite(spatial.earlyReflectionGain)
      ? clamp(spatial.earlyReflectionGain, 0, 0.85)
      : 0;
  const earlyDelay =
    spatial.earlyReflectionDelaySec !== undefined && Number.isFinite(spatial.earlyReflectionDelaySec)
      ? clamp(spatial.earlyReflectionDelaySec, 0, EARLY_REFLECTION_MAX_DELAY_SEC)
      : 0;

  const needsEarly =
    earlyGain > EARLY_REFLECTION_GAIN_THRESHOLD &&
    typeof ctx.createDelay === 'function' &&
    typeof ctx.createGain === 'function';
  const needsGain =
    (Math.abs(combinedGain - 1.0) >= 0.005 || needsEarly) && typeof ctx.createGain === 'function';
  const needsAirLp =
    hasExplicitLp &&
    combinedLpHz < airLpBypassHz &&
    typeof ctx.createBiquadFilter === 'function';
  const needsPan = Math.abs(pan) >= 0.005 && typeof ctx.createStereoPanner === 'function';
  const needsItd =
    Math.abs(itdSec) >= ITD_EPSILON_SEC &&
    typeof ctx.createDelay === 'function' &&
    typeof ctx.createChannelSplitter === 'function' &&
    typeof ctx.createChannelMerger === 'function';

  if (!needsGain && !needsAirLp && !needsPan && !needsItd && !needsEarly) {
    return { input: destination, disconnect: () => {} };
  }

  const now = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
  let head: AudioNode = destination;
  let itdNodes: ItdNodes | null = null;
  let pannerNode: StereoPannerNode | null = null;
  let airLpNode: BiquadFilterNode | null = null;
  let gainNode: GainNode | null = null;
  let earlyDelayNode: DelayNode | null = null;
  let earlyGainNode: GainNode | null = null;

  if (needsItd) {
    itdNodes = createItdStage(ctx, head, now, itdSec);
    if (itdNodes) {
      head = itdNodes.splitter;
    }
  }
  if (needsPan) {
    try {
      pannerNode = ctx.createStereoPanner();
      pannerNode.pan.setValueAtTime(pan, now);
      pannerNode.connect(head);
      head = pannerNode;
    } catch {
      pannerNode = null;
    }
  }
  const postFilterHead = head;
  if (needsAirLp) {
    try {
      airLpNode = ctx.createBiquadFilter();
      airLpNode.type = 'lowpass';
      airLpNode.frequency.setValueAtTime(combinedLpHz, now);
      airLpNode.Q.setValueAtTime(AIR_LOWPASS_Q, now);
      airLpNode.connect(head);
      head = airLpNode;
    } catch {
      airLpNode = null;
    }
  }
  if (needsGain) {
    gainNode = ctx.createGain();
    gainNode.gain.setValueAtTime(combinedGain, now);
    gainNode.connect(head);
    if (needsEarly) {
      try {
        earlyDelayNode = ctx.createDelay(EARLY_REFLECTION_MAX_DELAY_SEC);
        earlyDelayNode.delayTime.setValueAtTime(earlyDelay, now);
        earlyGainNode = ctx.createGain();
        earlyGainNode.gain.setValueAtTime(earlyGain, now);
        gainNode.connect(earlyDelayNode);
        earlyDelayNode.connect(earlyGainNode);
        earlyGainNode.connect(postFilterHead);
      } catch {
        try { earlyDelayNode?.disconnect(); } catch { /* ignore */ }
        try { earlyGainNode?.disconnect(); } catch { /* ignore */ }
        earlyDelayNode = null;
        earlyGainNode = null;
      }
    }
    head = gainNode;
  }

  return {
    input: head,
    disconnect: () => {
      try { gainNode?.disconnect(); } catch { /* ignore */ }
      try { earlyDelayNode?.disconnect(); } catch { /* ignore */ }
      try { earlyGainNode?.disconnect(); } catch { /* ignore */ }
      try { airLpNode?.disconnect(); } catch { /* ignore */ }
      try { pannerNode?.disconnect(); } catch { /* ignore */ }
      try { itdNodes?.splitter.disconnect(); } catch { /* ignore */ }
      try { itdNodes?.delayL.disconnect(); } catch { /* ignore */ }
      try { itdNodes?.delayR.disconnect(); } catch { /* ignore */ }
      try { itdNodes?.merger.disconnect(); } catch { /* ignore */ }
    },
  };
}

export interface SpatialAudioStage {
  input: AudioNode;
  gain: GainNode | null;
  airLowpass: BiquadFilterNode | null;
  panner: StereoPannerNode | null;
  delayL: DelayNode | null;
  delayR: DelayNode | null;
  earlyDelay: DelayNode | null;
  earlyGain: GainNode | null;
  apply: (
    spatial: Partial<SpatialAcousticParams>,
    now: number,
    immediate?: boolean,
  ) => void;
  disconnect: () => void;
}

/**
 * Persistent WebAudio spatialization stage
 * (`[GainNode] -> [AirLowpass] -> [StereoPannerNode] -> [ITD Split/Delay/Merge] -> target`)
 * plus an optional parallel first-order early-reflection tap (`DelayNode -> GainNode -> head`)
 * for continuous or long-ringing voices (wind, bowed, aero, friction, modal groups).
 * Smoothly tracks live camera movement without clicks or graph reconnection.
 */
export function createSpatialStage(
  ctx: AudioContext,
  target: AudioNode,
  opts?: {
    includeGain?: boolean;
    initial?: Partial<SpatialAcousticParams> | null;
    smoothingTauSec?: number;
  },
): SpatialAudioStage {
  const sr = safeSampleRate(ctx);
  const now = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
  const includeGain = opts?.includeGain !== false;
  const tau = opts?.smoothingTauSec ?? 0.020;
  const init = opts?.initial ?? null;

  const initGain = resolveCombinedGain(init, 1.6);
  const initAirLp = resolveCombinedLowpassHz(init, sr);
  const initPan = init && Number.isFinite(init.pan) ? clamp(init.pan!, -1, 1) : 0;
  const initItd = init && Number.isFinite(init.itdSec) ? clamp(init.itdSec!, -MAX_ITD_SEC, MAX_ITD_SEC) : 0;

  let head: AudioNode = target;
  const itdNodes = createItdStage(ctx, head, now, initItd);
  if (itdNodes) {
    head = itdNodes.splitter;
  }

  let panner: StereoPannerNode | null = null;
  if (typeof ctx.createStereoPanner === 'function') {
    try {
      panner = ctx.createStereoPanner();
      panner.pan.setValueAtTime(initPan, now);
      panner.connect(head);
      head = panner;
    } catch {
      panner = null;
    }
  }

  const postFilterHead = head;

  let airLowpass: BiquadFilterNode | null = null;
  if (typeof ctx.createBiquadFilter === 'function') {
    try {
      airLowpass = ctx.createBiquadFilter();
      airLowpass.type = 'lowpass';
      airLowpass.frequency.setValueAtTime(initAirLp, now);
      airLowpass.Q.setValueAtTime(AIR_LOWPASS_Q, now);
      airLowpass.connect(head);
      head = airLowpass;
    } catch {
      airLowpass = null;
    }
  }

  let gain: GainNode | null = null;
  if (includeGain && typeof ctx.createGain === 'function') {
    gain = ctx.createGain();
    gain.gain.setValueAtTime(initGain, now);
    gain.connect(head);
    head = gain;
  }

  let earlyDelay: DelayNode | null = null;
  let earlyGain: GainNode | null = null;
  // Tap after airLowpass when present so early reflections inherit HF air/surface damping
  const earlyTapSource: AudioNode | null = airLowpass ?? gain;

  const ensureEarlyTap = (delaySec: number, tapGain: number, t: number, immediate: boolean): boolean => {
    if (earlyDelay && earlyGain) return true;
    if (
      !earlyTapSource ||
      typeof ctx.createDelay !== 'function' ||
      typeof ctx.createGain !== 'function'
    ) {
      return false;
    }
    try {
      const d = ctx.createDelay(EARLY_REFLECTION_MAX_DELAY_SEC);
      d.delayTime.setValueAtTime(clamp(delaySec, 0, EARLY_REFLECTION_MAX_DELAY_SEC), t);
      const g = ctx.createGain();
      // Start at 0 when lazily created mid-sustain (!immediate) so setParamSmooth ramps cleanly without a click
      g.gain.setValueAtTime(immediate ? clamp(tapGain, 0, 0.85) : 0, t);
      earlyTapSource.connect(d);
      d.connect(g);
      g.connect(postFilterHead);
      earlyDelay = d;
      earlyGain = g;
      return true;
    } catch {
      return false;
    }
  };

  if (
    init &&
    init.earlyReflectionGain !== undefined &&
    Number.isFinite(init.earlyReflectionGain) &&
    init.earlyReflectionGain > EARLY_REFLECTION_GAIN_THRESHOLD
  ) {
    ensureEarlyTap(init.earlyReflectionDelaySec ?? 0, init.earlyReflectionGain, now, true);
  }

  return {
    input: head,
    gain,
    airLowpass,
    panner,
    delayL: itdNodes?.delayL ?? null,
    delayR: itdNodes?.delayR ?? null,
    get earlyDelay() {
      return earlyDelay;
    },
    get earlyGain() {
      return earlyGain;
    },
    apply: (spatial, t, immediate = false) => {
      if (gain) {
        const gVal = resolveCombinedGain(spatial, 1.6);
        setParamSmooth(gain.gain, gVal, t, immediate, tau);
      }
      if (airLowpass) {
        const hz = resolveCombinedLowpassHz(spatial, sr);
        setParamSmooth(airLowpass.frequency, hz, t, immediate, tau);
      }
      if (panner) {
        const p = spatial.pan !== undefined && Number.isFinite(spatial.pan) ? clamp(spatial.pan, -1, 1) : 0;
        setParamSmooth(panner.pan, p, t, immediate, tau);
      }
      if (itdNodes) {
        const [dL, dR] = resolveItdEarDelays(spatial.itdSec);
        const itdTau = Math.max(tau, 0.024);
        setParamSmooth(itdNodes.delayL.delayTime, dL, t, immediate, itdTau);
        setParamSmooth(itdNodes.delayR.delayTime, dR, t, immediate, itdTau);
      }
      const reqEarlyGain =
        spatial.earlyReflectionGain !== undefined && Number.isFinite(spatial.earlyReflectionGain)
          ? clamp(spatial.earlyReflectionGain, 0, 0.85)
          : 0;
      const reqEarlyDelay =
        spatial.earlyReflectionDelaySec !== undefined && Number.isFinite(spatial.earlyReflectionDelaySec)
          ? clamp(spatial.earlyReflectionDelaySec, 0, EARLY_REFLECTION_MAX_DELAY_SEC)
          : 0;
      if (reqEarlyGain > EARLY_REFLECTION_GAIN_THRESHOLD) {
        if (ensureEarlyTap(reqEarlyDelay, reqEarlyGain, t, immediate) && earlyDelay && earlyGain) {
          setParamSmooth(earlyDelay.delayTime, reqEarlyDelay, t, immediate, Math.max(tau, 0.024));
          setParamSmooth(earlyGain.gain, reqEarlyGain, t, immediate, tau);
        }
      } else if (earlyGain) {
        setParamSmooth(earlyGain.gain, 0, t, immediate, tau);
      }
    },
    disconnect: () => {
      try { gain?.disconnect(); } catch { /* ignore */ }
      try { earlyDelay?.disconnect(); } catch { /* ignore */ }
      try { earlyGain?.disconnect(); } catch { /* ignore */ }
      try { airLowpass?.disconnect(); } catch { /* ignore */ }
      try { panner?.disconnect(); } catch { /* ignore */ }
      try { itdNodes?.splitter.disconnect(); } catch { /* ignore */ }
      try { itdNodes?.delayL.disconnect(); } catch { /* ignore */ }
      try { itdNodes?.delayR.disconnect(); } catch { /* ignore */ }
      try { itdNodes?.merger.disconnect(); } catch { /* ignore */ }
    },
  };
}
