// ---------------------------------------------------------------------------
// Continuous Rolling, Sliding, Scraping & Singing-Rim Contact Friction Solver
// (Starter #2)
// ---------------------------------------------------------------------------
//
// Maps throttled (~70 Hz) MuJoCo continuous contact-pair telemetry
// (`ContinuousContactEvent`) + structural `BodyModalProfile`s into four
// physical tribological excitation regimes:
//   1. `rolling`          — Hertzian contact-patch spatial filtering & micro-impact
//                           asperity traversal (rolling glass marble, steel ball on rail)
//   2. `scraping`         — Fractal 1/f^beta surface-roughness broadband excitation
//                           + irregular stick-slip grain chatter (stone drag, wood slide)
//   3. `stick_slip_squeal`— Stribeck negative friction-velocity slope locking onto
//                           high-Q structural modes (brake / metal-on-metal squeal)
//   4. `rim_singing`      — Tangential circumferential rub locking onto axisymmetric
//                           shell/goblet quadrupole modes with revolving nodal-line
//                           shimmer beating df = v_slip / (pi * R_rim) (wineglass / bowl)
//
// Pure & store-free: deterministic mapping ready for `postWorkletFrictionUpdate`.
// ---------------------------------------------------------------------------

import type { SceneNode } from '../types/scene';
import type { BowedStringContactEvent, ContinuousContactEvent } from '../workers/physicsWorkerProtocol';
import {
  inferAcousticMaterial,
  inferColliderContactProps,
  type BodyModalProfile,
} from './modalAudio';
import {
  computeNonlinearContactPatchRadius,
  inferMalletMaterialClass,
  MALLET_MATERIAL_SPECS,
} from './acoustics/malletContact';
import type { SpatialAcousticParams } from './spatialAcoustics';

export type ContactFrictionRegime =
  | 'silent'
  | 'rolling'
  | 'scraping'
  | 'stick_slip_squeal'
  | 'rim_singing';

export interface WorkletFrictionVoicePayload {
  id: string;
  active: boolean;
  regime: ContactFrictionRegime;
  /** Broadband fractal surface-roughness bandpass center frequency (Hz). */
  noiseCenterHz: number;
  /** Broadband bandpass filter Q. */
  noiseQ: number;
  /** Hertzian contact-patch spatial lowpass cutoff frequency (Hz). */
  patchLowpassHz: number;
  /** Broadband surface-roughness noise gain [0..0.36]. */
  noiseGain: number;
  /** Rolling eccentricity / stick-slip grain AM rate (Hz). */
  grainRateHz: number;
  /** Grain AM depth [0..1]. */
  grainDepth: number;
  /** True when tonal stick-slip squeal or singing-rim modal lock-in is active. */
  tonalActive: boolean;
  /** Primary locked structural modal frequency f_1 (Hz). */
  tonalFreqHz: number;
  /** Secondary revolving quadrupole rim-beat or companion mode frequency (Hz). */
  tonalBeatFreqHz: number;
  /** Tonal stick-slip branch gain [0..0.42]. */
  tonalGain: number;
  /** Soft-saturation drive [0.3..2.2] (pure ~0.38 for singing rim, edgy ~1.6 for squeal). */
  tonalDrive: number;
  /** Envelope attack/bloom time constant (s): ~0.18–0.28 s for singing rim, ~0.018 s for scrape/roll. */
  attackTauSec: number;
  /** Optional envelope release / free modal ring-out time constant (s) when contact lifts off. */
  releaseTauSec?: number;
  /** Physical Stribeck-coupled doublet ODE parameters for `rim-singing-processor` AudioWorklet. */
  rimPhysics?: {
    normalForceN: number;
    slipSpeedMps: number;
    rimRadiusM: number;
    muFriction: number;
    roughness: number;
    modes: Array<{ n: number; freqHz: number; modalMassKg: number; qualityQ: number; gain: number }>;
  };
  /** Tracked structural resonator peak 1 & 2 frequencies, Qs, and gains. */
  mode1Hz: number;
  mode1Q: number;
  mode1GainDb: number;
  mode2Hz: number;
  mode2Q: number;
  mode2GainDb: number;
  /** Optional 48 kHz 3D vibro-acoustic impulse response of the primary radiating body. */
  bodyIr?: Float32Array<ArrayBuffer> | null;
  bodyIrRight?: Float32Array<ArrayBuffer> | null;
  bodyIrSig?: string;
  /** Optional Starter #6c stereo spatial pan, distance attenuation, air absorption & ITD. */
  pan?: number;
  distanceGain?: number;
  airLowpassHz?: number;
  itdSec?: number;
}

export interface SolveContactFrictionOptions {
  primaryProfile?: BodyModalProfile | null;
  primaryNode?: SceneNode | null;
  partnerProfile?: BodyModalProfile | null;
  partnerNode?: SceneNode | null;
  spatial?: Partial<SpatialAcousticParams> | null;
}

const ROUGHNESS_BY_DEFORM_MATERIAL: Record<string, number> = {
  glass: 0.06,
  steel: 0.14,
  softMetal: 0.18,
  plastic: 0.25,
  rubber: 0.30,
  ceramic: 0.32,
  pasta: 0.40,
  hardwood: 0.48,
  softwood: 0.58,
  stone: 0.85,
};

function roundN(v: number, scale: number): number {
  return Math.round(v * scale) / scale;
}

function scoreFrictionProfile(p: BodyModalProfile | null, rubAlign: number): number {
  if (!p) return 0;
  const hasModes = p.modes.length > 0 ? 1.0 : 0.25;
  const widthBoost = clamp((p.radiatingWidthM ?? 0.03) / 0.03, 0.3, 2.5);
  const qBoost = clamp(Math.log10(10 + p.material.qualityQ) / 2.5, 0.4, 1.5);
  const rimBoost = rubAlign >= 0.45 && p.material.qualityQ >= 280 ? 1.6 : 1.0;
  return hasModes * widthBoost * qBoost * rimBoost;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function finiteOr(v: number | undefined | null, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / Math.max(1e-9, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Estimates normalized surface roughness `R_a` in `[0.04, 0.92]` from a body's
 * material preset, density, and optional colliding geom friction.
 */
export function inferSurfaceRoughness(
  node?: SceneNode | null,
  geomName?: string,
): number {
  if (!node) return 0.42; // mineral/concrete floor default
  const matId = node.deformMaterial;
  let base = matId && ROUGHNESS_BY_DEFORM_MATERIAL[matId] !== undefined
    ? ROUGHNESS_BY_DEFORM_MATERIAL[matId]
    : undefined;

  if (base === undefined) {
    const tag = `${node.name ?? ''} ${node.id ?? ''} ${geomName ?? ''}`.toLowerCase();
    if (tag.includes('brush') || tag.includes('felt') || tag.includes('yarn')) {
      base = 0.62;
    } else {
      const mat = inferAcousticMaterial(node);
      const label = mat.label.toLowerCase();
      if (label.includes('glass')) base = 0.08;
      else if (label.includes('steel')) base = 0.14;
      else if (label.includes('aluminium') || label.includes('alloy')) base = 0.18;
      else if (label.includes('ceramic')) base = 0.32;
      else if (label.includes('hardwood')) base = 0.48;
      else if (label.includes('softwood')) base = 0.58;
      else base = 0.28;
    }
  }

  const hitGeom = geomName
    ? (node.geoms ?? []).find((g) => g.name === geomName)
    : node.geoms?.[0];
  const mu = hitGeom?.friction?.[0];
  if (typeof mu === 'number' && Number.isFinite(mu)) {
    // Ultra-slick surfaces slightly smoother; high-grit surfaces rougher
    base = clamp(base * (0.78 + 0.32 * clamp(mu, 0.05, 1.5)), 0.04, 0.92);
  }
  return roundN(clamp(base, 0.04, 0.92), 1000);
}

function makeSilentPayload(id: string): WorkletFrictionVoicePayload {
  return {
    id,
    active: false,
    regime: 'silent',
    noiseCenterHz: 500,
    noiseQ: 1.2,
    patchLowpassHz: 1800,
    noiseGain: 0,
    grainRateHz: 0,
    grainDepth: 0,
    tonalActive: false,
    tonalFreqHz: 440,
    tonalBeatFreqHz: 442,
    tonalGain: 0,
    tonalDrive: 0.5,
    attackTauSec: 0.020,
    mode1Hz: 440,
    mode1Q: 4.0,
    mode1GainDb: 0,
    mode2Hz: 980,
    mode2Q: 3.5,
    mode2GainDb: 0,
  };
}

/**
 * Pure, deterministic solver mapping one aggregated `ContinuousContactEvent`
 * and optional partner `BodyModalProfile`s into WebAudio resonator parameters.
 */
export function solveContactFrictionVoice(
  event: ContinuousContactEvent,
  opts: SolveContactFrictionOptions = {},
): WorkletFrictionVoicePayload {
  const id = event.pairId || `${event.nodeId}:${event.otherNodeId ?? 'world'}`;
  const tangentSpeed = Math.max(0, finiteOr(event.tangentSpeed, 0));
  const rollSpeed = Math.max(0, finiteOr(event.rollSpeedMps, tangentSpeed * clamp(finiteOr(event.rollingRatio, 0), 0, 1)));
  const normalForce = Math.max(0, finiteOr(event.normalForce, 0));
  const mu = clamp(finiteOr(event.muFriction, 0.4), 0.01, 2.5);
  const rollingRatio = clamp(finiteOr(event.rollingRatio, 0), 0, 1);
  const durSec = Math.max(0, finiteOr(event.contactDurationSec, 0.05));

  const patchSpeed = Math.max(tangentSpeed, rollSpeed);
  if (normalForce < 0.012 || patchSpeed < 0.010) {
    return makeSilentPayload(id);
  }

  const slipSpeed = Math.max(0, tangentSpeed * (1 - 0.85 * rollingRatio));

  const rubAlign = typeof event.circumferentialRub === 'number'
    ? clamp(event.circumferentialRub, 0, 1)
    : event.circumferentialRub
      ? 0.85
      : 0;

  const profA = opts.primaryProfile ?? null;
  const profB = opts.partnerProfile ?? null;
  const usePartner = scoreFrictionProfile(profB, rubAlign) > scoreFrictionProfile(profA, rubAlign) * 1.25;
  const activeProf = usePartner ? profB : profA;
  const activeNode = usePartner ? (opts.partnerNode ?? null) : (opts.primaryNode ?? null);

  const propsA = inferColliderContactProps(opts.primaryNode ?? null, event.selfGeomName);
  const propsB = inferColliderContactProps(opts.partnerNode ?? null, event.otherGeomName);
  const compA = (1 - propsA.poisson * propsA.poisson) / Math.max(1e6, propsA.modulusPa);
  const compB = (1 - propsB.poisson * propsB.poisson) / Math.max(1e6, propsB.modulusPa);
  const invEStar = Math.max(1e-14, compA + compB);
  const eStar = 1 / invEStar;
  const rStar = clamp(
    finiteOr(
      event.contactRadiusM,
      1 / (1 / Math.max(0.001, propsA.radiusM) + 1 / Math.max(0.001, propsB.radiusM)),
    ),
    0.001,
    2.0,
  );

  // Nonlinear contact-patch radius a(F_n): reduces to Hertzian (3 F_n R* / (4 E*))^(1/3)
  // for rigid materials (p ~ 1.5), and widens for compliant felt/yarn/brush/rubber sweeps (p > 1.5).
  const clsA = inferMalletMaterialClass(opts.primaryNode ?? null, event.selfGeomName, propsA.modulusPa);
  const clsB = inferMalletMaterialClass(opts.partnerNode ?? null, event.otherGeomName, propsB.modulusPa);
  const contactExponentP =
    (compA / invEStar) * MALLET_MATERIAL_SPECS[clsA].exponentP +
    (compB / invEStar) * MALLET_MATERIAL_SPECS[clsB].exponentP;
  const aHertz = computeNonlinearContactPatchRadius(normalForce, rStar, eStar, contactExponentP);

  const roughness = clamp(
    finiteOr(
      event.roughness,
      0.5 * (
        inferSurfaceRoughness(opts.primaryNode, event.selfGeomName) +
        inferSurfaceRoughness(opts.partnerNode, event.otherGeomName)
      ),
    ),
    0.04,
    0.95,
  );

  // Extract top 2 audible body modal resonances
  const rawModes = activeProf?.modes ?? [];
  const baseF1 = clamp(rawModes[0]?.freqHz ?? activeProf?.fundamentalHz ?? 420, 65, 6500);
  const baseF2 = clamp(rawModes[1]?.freqHz ?? baseF1 * (activeProf?.overtoneRatio ?? 2.32), 110, 9200);
  const matQ = clamp(activeProf?.material.qualityQ ?? Math.max(propsA.qualityQ, propsB.qualityQ), 25, 1800);

  // Coupled contact-damped modal Q for resonator filter peaks (bounded for Biquad stability)
  const mode1Q = roundN(clamp(2.2 + Math.sqrt(matQ) * 0.42, 2.0, 22.0), 100);
  const mode2Q = roundN(clamp(mode1Q * 0.82, 1.8, 18.0), 100);

  let regime: ContactFrictionRegime;
  let noiseCenterHz: number;
  let noiseQ: number;
  let patchLowpassHz: number;
  let noiseGain: number;
  let grainRateHz = 0;
  let grainDepth = 0;
  let tonalActive = false;
  let tonalFreqHz = baseF1;
  let tonalBeatFreqHz = baseF1 * 1.005;
  let tonalGain = 0;
  let tonalDrive = 0.5;
  let attackTauSec: number;
  let releaseTauSec = 0.065;
  let rimPhysics: WorkletFrictionVoicePayload['rimPhysics'];
  let outMode1Hz = baseF1;
  let outMode2Hz = baseF2;
  let mode1GainDb: number;
  let mode2GainDb: number;

  // -------------------------------------------------------------------------
  // Check Regime 4: Rubbed Wineglass / Singing-Bowl Rim Modal Lock-In
  // -------------------------------------------------------------------------
  const canRimSing =
    rubAlign >= 0.45 &&
    rollingRatio < 0.55 &&
    matQ >= 280 &&
    slipSpeed >= 0.015 &&
    slipSpeed <= 0.95 &&
    normalForce >= 0.05 &&
    normalForce <= 20.0 &&
    mu >= 0.14 &&
    durSec >= 0.02;

  // -------------------------------------------------------------------------
  // Check Regime 3: Stribeck Negative-Slope Stick-Slip Squeal (Brake / Metal)
  // -------------------------------------------------------------------------
  const vStribeck = 0.18;
  const deltaMu = 0.28 * mu;
  const stribeckSlope = (deltaMu * (slipSpeed / (vStribeck * vStribeck))) * Math.exp(-slipSpeed / vStribeck);
  const squealInstability = normalForce * stribeckSlope * (eStar >= 15e9 ? 1.0 : 0.25) * (matQ / 220);
  const canSqueal =
    !canRimSing &&
    rubAlign < 0.40 &&
    rollingRatio < 0.45 &&
    mu >= 0.34 &&
    eStar >= 15e9 &&
    matQ >= 160 &&
    normalForce >= 1.2 &&
    slipSpeed >= 0.010 &&
    slipSpeed <= 0.90 &&
    squealInstability >= 0.95;

  if (rollingRatio >= 0.65 && patchSpeed >= 0.015) {
    // -----------------------------------------------------------------------
    // Regime 1: Continuous Rolling Marble / Wheel / Bearing
    // -----------------------------------------------------------------------
    regime = 'rolling';
    const effRollV = Math.max(rollSpeed, patchSpeed * 0.85);
    const spatialCutoff = effRollV / (Math.PI * aHertz + 0.00038 + 0.0012 * roughness);
    patchLowpassHz = roundN(clamp(spatialCutoff, 110, 4600), 10);
    noiseCenterHz = roundN(clamp(0.56 * patchLowpassHz, 70, 2500), 10);
    noiseQ = roundN(1.15 + 0.95 * (1 - roughness), 100);

    const speedRamp = smoothstep(0.015, 0.12, effRollV);
    const powerArg = 24 * Math.pow(normalForce, 0.65) * Math.pow(effRollV, 1.35) * (0.22 + roughness);
    noiseGain = roundN(clamp(0.15 * Math.log10(1 + powerArg) * speedRamp, 0, 0.28), 10000);

    // Subtle wheel/sphere rotation eccentricity & surface-wave modulation
    grainRateHz = roundN(clamp(effRollV / Math.max(0.015, 2 * Math.PI * rStar), 3.0, 32.0), 100);
    grainDepth = roundN(clamp(0.18 + 0.32 * roughness, 0.12, 0.52), 1000);
    mode1GainDb = 7.5;
    mode2GainDb = 5.0;
    attackTauSec = 0.022;
  } else if (canRimSing) {
    // -----------------------------------------------------------------------
    // Regime 4: Singing Bowl / Rubbed Wineglass Rim Quadrupole Lock-In
    // -----------------------------------------------------------------------
    regime = 'rim_singing';
    tonalActive = true;

    let lowestFlexuralHz: number | undefined;
    if (
      typeof activeNode?.tunedPitchHz === 'number' &&
      Number.isFinite(activeNode.tunedPitchHz) &&
      activeNode.tunedPitchHz >= 45
    ) {
      lowestFlexuralHz = activeNode.tunedPitchHz;
    } else if (activeProf) {
      let minFreq = Infinity;
      const rf = activeProf.rawFreqsHz;
      const rq = activeProf.rawModeQs;
      if (rf) {
        for (let i = 0; i < rf.length; i++) {
          const f = rf[i];
          if (!Number.isFinite(f) || f < 55) continue;
          if (rq && rq[i] !== undefined && rq[i] < 60) continue;
          if (f < minFreq) minFreq = f;
        }
      }
      if (!Number.isFinite(minFreq)) {
        for (let i = 0; i < rawModes.length; i++) {
          const f = rawModes[i].freqHz;
          if (Number.isFinite(f) && f >= 55 && f < minFreq) minFreq = f;
        }
      }
      if (Number.isFinite(minFreq)) {
        lowestFlexuralHz = minFreq;
      } else if (Number.isFinite(activeProf.fundamentalHz) && activeProf.fundamentalHz >= 55) {
        lowestFlexuralHz = activeProf.fundamentalHz;
      }
    }
    const rimF0 = clamp(lowestFlexuralHz ?? baseF1, 65, 880);
    tonalFreqHz = roundN(rimF0, 100);
    outMode1Hz = tonalFreqHz;
    outMode2Hz = roundN(clamp(tonalFreqHz * 2.76, 150, 2430), 10);

    const lp = event.localPoint;
    const localRimR = lp ? Math.hypot(lp[0] || 0, lp[1] || 0) : 0;
    const rRim = clamp(localRimR > 0.012 ? localRimR : (activeProf?.radiatingWidthM ?? 0.06) * 0.5, 0.02, 0.35);
    const orbitBeatHz = clamp(slipSpeed / (Math.PI * rRim), 0.35, 14.0);
    tonalBeatFreqHz = roundN(tonalFreqHz + orbitBeatHz, 1000);

    const isCrystalGlass =
      activeNode?.deformMaterial === 'glass' ||
      (activeProf?.material.label ?? '').toLowerCase().includes('glass');
    const speedWindow = smoothstep(0.015, 0.06, slipSpeed) * (1 - 0.55 * smoothstep(0.50, 0.95, slipSpeed));
    const forceWindow = smoothstep(0.05, 0.35, normalForce) * (1 - 0.45 * smoothstep(8.0, 20.0, normalForce));
    const durBloom = 0.15 + 0.85 * smoothstep(0.02, 0.30, durSec);
    tonalGain = roundN(clamp(0.34 * speedWindow * forceWindow * durBloom * rubAlign, 0.015, 0.38), 10000);
    tonalDrive = 0.38;
    attackTauSec = 0.18;
    releaseTauSec = roundN(
      clamp(((isCrystalGlass ? 1.45 : 1.0) * matQ) / (Math.PI * tonalFreqHz), 0.14, 2.2),
      1000,
    );

    noiseCenterHz = roundN(clamp(tonalFreqHz * 1.35, 160, 1200), 10);
    patchLowpassHz = roundN(clamp(tonalFreqHz * 2.9, 460, 1850), 10);
    noiseQ = 2.2;
    noiseGain = isCrystalGlass
      ? roundN(clamp(0.0065 * speedWindow * (0.18 + 0.65 * roughness), 0.0008, 0.008), 10000)
      : roundN(clamp(0.014 * speedWindow * (0.18 + 0.65 * roughness), 0.0016, 0.018), 10000);
    mode1GainDb = isCrystalGlass ? 7.5 : 9.0;
    mode2GainDb = isCrystalGlass ? 3.0 : 5.0;

    // Populate real Stribeck-coupled doublet ODE parameters from 3D Love-Kirchhoff shell eigenmodes
    const shellModes = activeProf?.axisymShellModes;
    const odeModes =
      shellModes && shellModes.length >= 2
        ? shellModes.slice(0, 3).map((m) => ({
            n: m.n,
            freqHz: m.freqHz,
            modalMassKg: m.modalMassKg,
            qualityQ: m.qualityQ,
            gain: m.gain,
          }))
        : [
            { n: 2, freqHz: tonalFreqHz, modalMassKg: 0.32, qualityQ: matQ, gain: 1.0 },
            { n: 3, freqHz: outMode2Hz, modalMassKg: 0.25, qualityQ: matQ * 0.72, gain: 0.26 },
          ];
    rimPhysics = {
      normalForceN: roundN(normalForce, 1000),
      slipSpeedMps: roundN(slipSpeed, 10000),
      rimRadiusM: roundN(rRim, 10000),
      muFriction: roundN(mu, 1000),
      roughness: roundN(roughness, 1000),
      modes: odeModes,
    };
  } else if (canSqueal) {
    // -----------------------------------------------------------------------
    // Regime 3: Stribeck Stick-Slip Brake / Metal-on-Metal Squeal
    // -----------------------------------------------------------------------
    regime = 'stick_slip_squeal';
    tonalActive = true;
    let squealMode: number | undefined;
    for (let i = 0; i < rawModes.length; i++) {
      const f = rawModes[i].freqHz;
      if (f >= 650 && f <= 5200) {
        squealMode = f;
        break;
      }
    }
    if (squealMode === undefined) {
      squealMode = clamp(baseF1 >= 650 ? baseF1 : baseF2 >= 650 ? baseF2 : baseF1 * 2.756, 720, 4800);
    }
    tonalFreqHz = roundN(squealMode, 100);
    tonalBeatFreqHz = roundN(squealMode * 1.0035, 100);

    const squealStrength = smoothstep(0.95, 3.2, squealInstability);
    tonalGain = roundN(clamp(0.24 * squealStrength * smoothstep(0.01, 0.05, slipSpeed), 0.01, 0.30), 10000);
    tonalDrive = roundN(clamp(1.15 + 0.55 * squealStrength, 1.0, 1.85), 100);
    attackTauSec = 0.016;

    const corrLen = 0.00018 + 0.0020 * Math.pow(roughness, 1.3);
    noiseCenterHz = roundN(clamp(slipSpeed / corrLen, 350, 6200), 10);
    patchLowpassHz = roundN(clamp(noiseCenterHz * 1.9, 900, 9500), 10);
    noiseQ = 1.65;
    const powerArg = 14 * mu * normalForce * slipSpeed * (0.2 + roughness);
    noiseGain = roundN(clamp(0.11 * Math.log10(1 + powerArg), 0.005, 0.22), 10000);
    grainRateHz = roundN(clamp(18 + 22 * slipSpeed, 14, 42), 10);
    grainDepth = 0.28;
    mode1GainDb = 7.0;
    mode2GainDb = 5.5;
  } else {
    // -----------------------------------------------------------------------
    // Regime 2: Broadband Rough Sliding / Stone Drag / Wood Scrape
    // -----------------------------------------------------------------------
    regime = 'scraping';
    const effSlip = Math.max(0.010, slipSpeed);
    const corrLen = 0.00018 + 0.0020 * Math.pow(roughness, 1.3);
    noiseCenterHz = roundN(clamp(effSlip / corrLen, 130, 6200), 10);
    patchLowpassHz = roundN(clamp(Math.max(noiseCenterHz * 1.85, effSlip / (Math.PI * aHertz + 0.00025)), 320, 9500), 10);
    noiseQ = roundN(0.75 + 1.35 * (1 - roughness), 100);

    const speedRamp = smoothstep(0.010, 0.065, effSlip);
    const powerArg = 18 * mu * normalForce * effSlip * (0.20 + roughness);
    noiseGain = roundN(clamp(0.165 * Math.log10(1 + powerArg) * speedRamp, 0, 0.34), 10000);

    grainRateHz = roundN(clamp(12 + 28 * Math.min(1.2, effSlip) * (0.4 + 0.6 * roughness), 10, 46), 10);
    grainDepth = roundN(clamp(0.16 + 0.38 * mu * roughness, 0.10, 0.62), 1000);
    mode1GainDb = 6.5;
    mode2GainDb = 4.5;
    attackTauSec = 0.018;
  }

  const active = noiseGain >= 0.002 || (tonalActive && tonalGain >= 0.002);
  if (!active) return makeSilentPayload(id);

  return {
    id,
    active: true,
    regime,
    noiseCenterHz,
    noiseQ,
    patchLowpassHz,
    noiseGain,
    grainRateHz,
    grainDepth,
    tonalActive,
    tonalFreqHz,
    tonalBeatFreqHz,
    tonalGain,
    tonalDrive,
    attackTauSec,
    releaseTauSec,
    ...(rimPhysics ? { rimPhysics } : {}),
    mode1Hz: roundN(clamp(outMode1Hz, 65, 7500), 10),
    mode1Q,
    mode1GainDb,
    mode2Hz: roundN(clamp(outMode2Hz, 110, 9500), 10),
    mode2Q,
    mode2GainDb,
    bodyIr: activeProf?.bodyIr ?? null,
    bodyIrRight: activeProf?.bodyIrRight ?? null,
    bodyIrSig: activeProf?.bodyIrSig ?? '',
    ...(opts.spatial?.pan !== undefined ? { pan: opts.spatial.pan } : {}),
    ...(opts.spatial?.distanceGain !== undefined ? { distanceGain: opts.spatial.distanceGain } : {}),
    ...(opts.spatial?.airLowpassHz !== undefined ? { airLowpassHz: opts.spatial.airLowpassHz } : {}),
    ...(opts.spatial?.itdSec !== undefined ? { itdSec: opts.spatial.itdSec } : {}),
  };
}

// ---------------------------------------------------------------------------
// Pure Worker Contact & Impact Helpers (Shared with `physicsWorker.ts`)
// ---------------------------------------------------------------------------

function rotateVecByGeomPose(
  v: [number, number, number],
  quat?: readonly number[],
  eulerDeg?: readonly number[],
): [number, number, number] {
  if (quat && quat.length >= 4) {
    const qw = finiteOr(quat[0], 1);
    const qx = finiteOr(quat[1], 0);
    const qy = finiteOr(quat[2], 0);
    const qz = finiteOr(quat[3], 0);
    const norm = Math.hypot(qw, qx, qy, qz);
    if (norm > 1e-8) {
      const w = qw / norm;
      const x = qx / norm;
      const y = qy / norm;
      const z = qz / norm;
      // v' = v + 2 * q_xyz x (q_xyz x v + w * v)
      const tx = 2 * (y * v[2] - z * v[1]);
      const ty = 2 * (z * v[0] - x * v[2]);
      const tz = 2 * (x * v[1] - y * v[0]);
      return [
        v[0] + w * tx + (y * tz - z * ty),
        v[1] + w * ty + (z * tx - x * tz),
        v[2] + w * tz + (x * ty - y * tx),
      ];
    }
  }
  if (eulerDeg && eulerDeg.length >= 3) {
    // MuJoCo default intrinsic XYZ Euler sequence: R = Rx(ex) * Ry(ey) * Rz(ez)
    const rx = (finiteOr(eulerDeg[0], 0) * Math.PI) / 180;
    const ry = (finiteOr(eulerDeg[1], 0) * Math.PI) / 180;
    const rz = (finiteOr(eulerDeg[2], 0) * Math.PI) / 180;
    const cx = Math.cos(rx), sx = Math.sin(rx);
    const cy = Math.cos(ry), sy = Math.sin(ry);
    const cz = Math.cos(rz), sz = Math.sin(rz);
    // First Rz(ez)
    const x1 = cz * v[0] - sz * v[1];
    const y1 = sz * v[0] + cz * v[1];
    const z1 = v[2];
    // Then Ry(ey)
    const x2 = cy * x1 + sy * z1;
    const y2 = y1;
    const z2 = -sy * x1 + cy * z1;
    // Then Rx(ex)
    return [
      x2,
      cx * y2 - sx * z2,
      sx * y2 + cx * z2,
    ];
  }
  return v;
}

/**
 * Infers a string node's body-local endpoint `p0`, unit axis `ax`, and vibrating
 * span `len` in MuJoCo Z-up coordinates, honoring `fromto`, MuJoCo `+Z` local
 * cylinder/capsule convention, longest box axis, `g.pos`, `g.quat`, and `g.euler`.
 */
export function inferStringLocalSpan(
  node: SceneNode,
): { p0: [number, number, number]; ax: [number, number, number]; len: number } {
  const g =
    (node.geoms ?? []).find((x) => !x.csgDerived && x.csg !== 'difference' && x.role !== 'visual') ??
    node.geoms?.[0];
  if (g?.fromto && g.fromto.length >= 6) {
    const dx = g.fromto[3] - g.fromto[0];
    const dy = g.fromto[4] - g.fromto[1];
    const dz = g.fromto[5] - g.fromto[2];
    const len = Math.hypot(dx, dy, dz);
    if (len > 1e-6) {
      return {
        p0: [g.fromto[0], g.fromto[1], g.fromto[2]],
        ax: [dx / len, dy / len, dz / len],
        len,
      };
    }
  }

  const gx = finiteOr(g?.pos?.[0], 0);
  const gy = finiteOr(g?.pos?.[1], 0);
  const gz = finiteOr(g?.pos?.[2], 0);

  let localAx: [number, number, number] = [0, 0, 1]; // MuJoCo cylinder/capsule default is +Z!
  let halfL = Math.max(0.005, finiteOr(g?.size?.[1], 0.15));

  if (g?.type === 'box' && g.size.length >= 3) {
    const sx = Math.abs(finiteOr(g.size[0], 0.01));
    const sy = Math.abs(finiteOr(g.size[1], 0.01));
    const sz = Math.abs(finiteOr(g.size[2], 0.01));
    if (sx >= sy && sx >= sz) {
      localAx = [1, 0, 0];
      halfL = Math.max(5e-5, sx);
    } else if (sy >= sx && sy >= sz) {
      localAx = [0, 1, 0];
      halfL = Math.max(5e-5, sy);
    } else {
      localAx = [0, 0, 1];
      halfL = Math.max(5e-5, sz);
    }
  } else if (g?.type === 'ellipsoid' && g.size.length >= 3) {
    const sx = Math.abs(finiteOr(g.size[0], 0.01));
    const sy = Math.abs(finiteOr(g.size[1], 0.01));
    const sz = Math.abs(finiteOr(g.size[2], 0.01));
    if (sx >= sy && sx >= sz) {
      localAx = [1, 0, 0];
      halfL = Math.max(5e-5, sx);
    } else if (sy >= sx && sy >= sz) {
      localAx = [0, 1, 0];
      halfL = Math.max(5e-5, sy);
    } else {
      localAx = [0, 0, 1];
      halfL = Math.max(5e-5, sz);
    }
  }

  const rotAx = rotateVecByGeomPose(localAx, g?.quat, g?.euler);
  const axLen = Math.hypot(rotAx[0], rotAx[1], rotAx[2]) || 1;
  const ax: [number, number, number] = [rotAx[0] / axLen, rotAx[1] / axLen, rotAx[2] / axLen];
  return {
    p0: [gx - halfL * ax[0], gy - halfL * ax[1], gz - halfL * ax[2]],
    ax,
    len: Math.max(1e-4, 2 * halfL),
  };
}

/**
 * Computes solver-softness impulse compensation `solSoftScale` while distinguishing:
 *   - Underdamped elastic softened contacts (`solref: [0.012, 0.12]` on Newton's Cradle) -> >1 compensation
 *   - Critically damped pneumatic bladders/cushions (`solref: [0.075, 1.0]` on Whoopee Cushion) -> suppressed (~0.04x)
 */
export function computeImpactSolSoftScale(
  solTime: number,
  solDamp: number,
  stepSize: number,
  isString: boolean,
): number {
  if (isString) return 1.0;
  const st = finiteOr(solTime, 0.004);
  const sd = finiteOr(solDamp, 1.0);
  const dt = Math.max(1e-5, finiteOr(stepSize, 0.002));
  if (st >= 0.040 && sd >= 0.85) {
    // Critically damped slow pneumatic bladder / elastomer squeeze -> suppress rigid gunshot bang!
    return 0.04;
  }
  if (st > 2.5 * dt && st <= 0.030 && sd < 0.65) {
    // Artificially softened elastic collision (e.g. Newton's Cradle [0.012, 0.12])
    return Math.min(16, Math.pow(st / (2 * dt), 1.5));
  }
  return 1.0;
}

/**
 * Simulation-time pair-keyed impact debounce (`${nodeId}:${otherNodeId}`).
 * Prevents multi-substep solver bounce double-triggers (~22-35 ms on the SAME pair)
 * while allowing 0 ms cross-mallet flams/rolls and strong crescendo re-strikes!
 */
export function shouldEmitPairImpact(
  prev: { atSimTime: number; impulseNs: number } | undefined,
  simTime: number,
  impulseNs: number,
  solTime = 0.004,
): boolean {
  if (!prev || simTime < prev.atSimTime) return true;
  const dt = simTime - prev.atSimTime;
  const minCooldown = Math.max(0.022, Math.min(0.060, 2.2 * Math.max(0.004, finiteOr(solTime, 0.004))));
  if (dt >= minCooldown) return true;
  if (dt >= 0.012 && impulseNs > prev.impulseNs * 2.2) return true;
  return false;
}

/**
 * Evaluates all active smooth stopping contacts `sStops` along a string in `[0, 1]`
 * relative to normalized bow position `sBow`, choosing the stop closest to the bow
 * (shortest active vibrating length, supporting multi-finger chords & high positions down to 0.12*L).
 */
export function selectMultiFingerStopFraction(
  sBow: number,
  sStops: readonly number[],
): number | undefined {
  let bestFrac: number | undefined;
  for (const sStop of sStops) {
    if (!Number.isFinite(sStop)) continue;
    let cand: number | undefined;
    if (sBow < 0.5 && sStop > sBow + 0.06 && sStop < 0.985) {
      cand = clamp(sStop, 0.12, 1.0);
    } else if (sBow >= 0.5 && sStop < sBow - 0.06 && sStop > 0.015) {
      cand = clamp(1 - sStop, 0.12, 1.0);
    }
    if (cand !== undefined && (bestFrac === undefined || cand < bestFrac)) {
      bestFrac = cand;
    }
  }
  return bestFrac;
}

/**
 * Guarded 32 ms anti-micro-bounce bow hold (Verifier #13 Section 2 Item 4):
 * - Keys held contacts by `${bowNodeId}:${stringNodeId}` so double-stops hold both strings.
 * - Immediately drops held strings on `bowNodeId` in 0 ms whenever `bowNodeId` lands on a
 *   newly-contacted string (`crossedToNewString`), keeping fast Bach 16th-note crossings crisp!
 */
export function resolveGuardedBowHold(
  currentEvents: BowedStringContactEvent[],
  recentEvents: Map<string, { event: BowedStringContactEvent; atSimTime: number }>,
  prevActiveByBow: Map<string, Set<string>>,
  simTime: number,
): BowedStringContactEvent[] {
  // Zero-allocation fast path when no bow is currently touching or in 32 ms hold window
  if (currentEvents.length === 0 && recentEvents.size === 0) {
    if (prevActiveByBow.size > 0) prevActiveByBow.clear();
    return currentEvents;
  }

  const curByBow = new Map<string, Set<string>>();
  for (let i = 0; i < currentEvents.length; i++) {
    const ev = currentEvents[i];
    let set = curByBow.get(ev.bowNodeId);
    if (!set) {
      set = new Set();
      curByBow.set(ev.bowNodeId, set);
    }
    set.add(ev.stringNodeId);
    recentEvents.set(`${ev.bowNodeId}:${ev.stringNodeId}`, { event: ev, atSimTime: simTime });
  }

  const out = currentEvents.slice();
  const crossedBows = new Set<string>();
  for (const [bowId, curSet] of curByBow) {
    const prevSet = prevActiveByBow.get(bowId);
    for (const sId of curSet) {
      if (!prevSet || !prevSet.has(sId)) {
        crossedBows.add(bowId);
        break;
      }
    }
  }

  for (const [key, held] of recentEvents) {
    const bowId = held.event.bowNodeId;
    const strId = held.event.stringNodeId;
    const curSet = curByBow.get(bowId);
    if (curSet?.has(strId)) continue;

    if (crossedBows.has(bowId)) {
      // Bow crossed onto a new string -> 0 ms release of old string!
      recentEvents.delete(key);
      continue;
    }

    if (simTime >= held.atSimTime && simTime - held.atSimTime <= 0.032 && held.event.bowVelocityMps >= 0.035) {
      out.push(held.event);
      let nextSet = curByBow.get(bowId);
      if (!nextSet) {
        nextSet = new Set();
        curByBow.set(bowId, nextSet);
      }
      nextSet.add(strId);
    } else {
      recentEvents.delete(key);
    }
  }

  prevActiveByBow.clear();
  for (const [bowId, set] of curByBow) {
    prevActiveByBow.set(bowId, set);
  }
  return out;
}

/**
 * Computes viscoelastic contact modal decay rate `delta_alpha` (1/s) induced on a
 * ringing body of mass `targetMassKg` by sustained normal force `normalForceN`
 * against a surface of viscoelastic `softness` in `[0, 1]`.
 */
export function computeContactDampingRate(
  normalForceN: number,
  softness: number,
  targetMassKg: number,
): number {
  const fn = Math.max(0, finiteOr(normalForceN, 0));
  const soft = clamp(finiteOr(softness, 0.25), 0.02, 1.0);
  const mKg = Math.max(0.015, finiteOr(targetMassKg, 0.25));
  if (fn < 0.03) return 0;
  return +clamp((2.8 * soft * Math.pow(fn, 0.65)) / mKg, 0.4, 85.0).toFixed(3);
}
