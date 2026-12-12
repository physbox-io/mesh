// ---------------------------------------------------------------------------
// Pure Physical Solver for Shakers & Granular Idiophones (PhISEM-inspired)
// ---------------------------------------------------------------------------
//
// Store-free, deterministic acoustic solver deriving:
//   - Shell / cavity Helmholtz & tube resonances from 3D SceneNode geometry
//   - Grain collision spectral shaping from grainMaterial & shellMaterial
//   - Real-time granular synthesis parameters from 3D kinematic telemetry
//     (linear velocity, dv/dt acceleration, da/dt jerk, angular velocity,
//      and longitudinal-axis gravity projection for rainsticks)
//
// Reference: Perry R. Cook (1997), "Physically Informed Sonic Modeling
// (PhISM): Synthesis of Percussive Sounds", Computer Music Journal 21(3).
// ---------------------------------------------------------------------------

import type {
  AcousticShakerKind,
  AcousticShakerSpec,
  SceneNode,
  ShakerGrainMaterial,
  ShakerShellMaterial,
} from '../types/scene';
import type { ShakerVoiceTelemetry } from '../workers/physicsWorkerProtocol';
import type { SpatialAcousticParams } from './spatialAcoustics';
import { geomBounds } from './csg';

const SPEED_OF_SOUND_MPS = 343.0;

export interface ShakerDefaultProfile {
  grainCount: number;
  grainMaterial: ShakerGrainMaterial;
  shellMaterial: ShakerShellMaterial;
  fillFraction: number;
  fallbackDimsM: [number, number, number]; // [dMin, dMid, dMax]
}

export const SHAKER_DEFAULTS: Record<AcousticShakerKind, ShakerDefaultProfile> = {
  maraca: {
    grainCount: 90,
    grainMaterial: 'seed',
    shellMaterial: 'gourd',
    fillFraction: 0.25,
    fallbackDimsM: [0.075, 0.075, 0.105],
  },
  rainstick: {
    grainCount: 220,
    grainMaterial: 'seed',
    shellMaterial: 'bamboo',
    fillFraction: 0.18,
    fallbackDimsM: [0.055, 0.055, 0.55],
  },
  tambourine: {
    grainCount: 16,
    grainMaterial: 'brass',
    shellMaterial: 'wood',
    fillFraction: 0.20,
    fallbackDimsM: [0.048, 0.24, 0.24],
  },
  cabasa: {
    grainCount: 160,
    grainMaterial: 'steel',
    shellMaterial: 'metal',
    fillFraction: 0.45,
    fallbackDimsM: [0.085, 0.085, 0.11],
  },
  guiro: {
    grainCount: 36,
    grainMaterial: 'wood',
    shellMaterial: 'gourd',
    fillFraction: 0.30,
    fallbackDimsM: [0.085, 0.085, 0.28],
  },
  sleigh_bells: {
    grainCount: 24,
    grainMaterial: 'brass',
    shellMaterial: 'metal',
    fillFraction: 0.25,
    fallbackDimsM: [0.045, 0.055, 0.22],
  },
};

export interface ShakerShellBand {
  freqHz: number;
  q: number;
  gain: number;
}

export interface ShakerJinglePartial {
  freqHz: number;
  q: number;
  gain: number;
}

export interface ShakerGeometryMetrics {
  /** Shortest, middle, and longest 3D bounding dimensions in metres. */
  dimsSortedM: [number, number, number];
  /** Primary longitudinal length in metres. */
  lengthM: number;
  /** Characteristic cross-sectional cavity diameter in metres. */
  diameterM: number;
  /** Estimated internal cavity volume in m³. */
  cavityVolumeM3: number;
  /** Primary derived (or overridden) shell/cavity resonance frequency in Hz. */
  shellResonanceHz: number;
  /** Three parallel biquad resonator bands characterizing the shell/cavity. */
  shellBands: ShakerShellBand[];
  /** High-Q metallic jingle/bell modal partials (populated for tambourine & sleigh_bells). */
  jinglePartials: ShakerJinglePartial[];
}

export interface WorkletShakerVoicePayload {
  id: string;
  kind: AcousticShakerKind;
  active: boolean;
  /** Output gain [0..1.5]. Strictly 0 when stationary/inactive. */
  gain: number;
  /** Target stochastic micro-impact rate (impulses/sec) for PhISEM Poisson generator. */
  eventRateHz: number;
  /** Instantaneous kinematic burst energy injection [0..2.0]. */
  burstEnergy: number;
  /** Periodic ratchet click rate in Hz (used for guiro; 0 otherwise). */
  periodicRateHz: number;
  /** Grain collision spectral brightness [0..1]. */
  brightness: number;
  /** Macro shake-energy decay time constant in seconds. */
  systemDecaySec: number;
  /** Single-grain micro-impact decay time constant in seconds. */
  grainDecaySec: number;
  /** Fill fraction [0.05..0.85] affecting grain clustering & double-attack delay. */
  fillFraction: number;
  /** Double-attack bounce delay in ms (non-zero for maraca cavity rebound). */
  reboundDelayMs: number;
  /** 3-band shell/cavity biquad resonators. */
  shellBands: ShakerShellBand[];
  /** High-Q metallic jingle/bell modal partials (for tambourine & sleigh_bells). */
  jinglePartials: ShakerJinglePartial[];
  /** Blend weight [0..1] of metallic jingle modal bank vs granular shell output. */
  jingleMix: number;
  pan?: number;
  distanceGain?: number;
  airLowpassHz?: number;
  itdSec?: number;
}

const GRAIN_BRIGHTNESS: Record<ShakerGrainMaterial, number> = {
  seed: 0.48,
  wood: 0.42,
  sand: 0.68,
  shot: 0.78,
  brass: 0.84,
  steel: 0.90,
};

const GRAIN_DECAY_SEC: Record<ShakerGrainMaterial, number> = {
  seed: 0.0028,
  wood: 0.0036,
  sand: 0.0014,
  shot: 0.0022,
  brass: 0.0042,
  steel: 0.0032,
};

const SHELL_STIFFNESS_FACTOR: Record<ShakerShellMaterial, number> = {
  gourd: 1.0,
  bamboo: 0.94,
  wood: 1.12,
  plastic: 1.24,
  metal: 1.38,
};

const SHELL_Q_FACTOR: Record<ShakerShellMaterial, number> = {
  gourd: 1.0,
  bamboo: 1.15,
  wood: 1.08,
  plastic: 0.85,
  metal: 1.45,
};

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

/** Measures the 3D bounding dimensions [dMin, dMid, dMax] of a SceneNode's solid geoms in metres. */
function measureNodeDimsM(node: SceneNode | null | undefined, fallback: [number, number, number]): [number, number, number] {
  if (!node?.geoms?.length) return fallback;
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  let count = 0;
  for (const g of node.geoms) {
    if (g.csg === 'difference' || g.csgDerived || g.role === 'visual' || g.type === 'plane') continue;
    const b = geomBounds(g);
    if (!b) continue;
    minX = Math.min(minX, b.min[0]);
    maxX = Math.max(maxX, b.max[0]);
    minY = Math.min(minY, b.min[1]);
    maxY = Math.max(maxY, b.max[1]);
    minZ = Math.min(minZ, b.min[2]);
    maxZ = Math.max(maxZ, b.max[2]);
    count++;
  }
  if (count === 0 || !Number.isFinite(minX)) return fallback;
  const dims = [
    Math.max(0.008, maxX - minX),
    Math.max(0.008, maxY - minY),
    Math.max(0.008, maxZ - minZ),
  ].sort((a, b) => a - b) as [number, number, number];
  return dims;
}

/**
 * Derives shell/cavity resonance frequencies, biquad filter bands, and metallic
 * jingle partials directly from the 3D body's bounding geometry and `AcousticShakerSpec`.
 */
export function deriveShakerGeometry(
  spec: AcousticShakerSpec,
  node?: SceneNode | null,
): ShakerGeometryMetrics {
  const defaults = SHAKER_DEFAULTS[spec.kind] ?? SHAKER_DEFAULTS.maraca;
  const shellMat = spec.shellMaterial ?? defaults.shellMaterial;
  const dimsSortedM = measureNodeDimsM(node, defaults.fallbackDimsM);
  const [dMin, dMid, dMax] = dimsSortedM;
  const lengthM = dMax;
  const diameterM = spec.kind === 'tambourine' ? dMid : Math.sqrt(dMin * dMid);
  const cavityVolumeM3 = (Math.PI / 6) * dMin * dMid * dMax;

  const stiff = SHELL_STIFFNESS_FACTOR[shellMat] ?? 1.0;
  const qScale = SHELL_Q_FACTOR[shellMat] ?? 1.0;

  let derivedHz: number;
  switch (spec.kind) {
    case 'maraca':
      // Spherical/ovoid cavity air + gourd wall resonance: f ~ c / (2 * D_cavity) * stiffness
      derivedHz = clamp((SPEED_OF_SOUND_MPS / (2.0 * Math.max(0.035, diameterM))) * stiff, 750, 5600);
      break;
    case 'rainstick':
      // Hollow bamboo tube longitudinal air column resonance f_1 = c / (2 * L)
      derivedHz = clamp((SPEED_OF_SOUND_MPS / (2.0 * Math.max(0.18, lengthM))) * stiff, 180, 1200);
      break;
    case 'tambourine':
      // Frame drum hoop resonance ~ c / (2.4 * D_frame)
      derivedHz = clamp((SPEED_OF_SOUND_MPS / (2.4 * Math.max(0.12, dMid))) * stiff, 350, 1800);
      break;
    case 'cabasa':
      // Textured steel cylinder + bead mesh resonance
      derivedHz = clamp((SPEED_OF_SOUND_MPS / (1.3 * Math.max(0.04, diameterM))) * stiff, 1800, 6500);
      break;
    case 'guiro':
      // Hollow gourd body Helmholtz/cavity resonance
      derivedHz = clamp((SPEED_OF_SOUND_MPS / (2.2 * Math.max(0.05, Math.sqrt(dMid * dMax)))) * stiff, 550, 2600);
      break;
    case 'sleigh_bells':
      // Small spherical bell cluster fundamental
      derivedHz = clamp(3200 * stiff * Math.pow(0.045 / Math.max(0.02, dMin), 0.35), 2200, 6200);
      break;
  }

  const shellResonanceHz =
    typeof spec.shellResonanceHz === 'number' && Number.isFinite(spec.shellResonanceHz) && spec.shellResonanceHz > 0
      ? clamp(spec.shellResonanceHz, 120, 14000)
      : derivedHz;

  let shellBands: ShakerShellBand[];
  let jinglePartials: ShakerJinglePartial[] = [];

  switch (spec.kind) {
    case 'maraca':
      // Real maraca / shaker spectrum peaks sharply in 8–16 kHz with -17 dB at 2–4 kHz and -32 dB below 1 kHz!
      shellBands = [
        { freqHz: clamp(Math.max(4600, shellResonanceHz * 2.5), 4200, 6200), q: 2.0 * qScale, gain: 0.28 },
        { freqHz: clamp(Math.max(9200, shellResonanceHz * 4.9), 8200, 11800), q: 1.65 * qScale, gain: 0.95 },
        { freqHz: clamp(Math.max(14200, shellResonanceHz * 7.2), 12500, 16800), q: 1.35 * qScale, gain: 1.0 },
      ];
      break;
    case 'rainstick':
      // Lush hollow bamboo-pin cascade: warm woody body + rich dense seed-on-pin click spectrum
      shellBands = [
        { freqHz: clamp(shellResonanceHz * 1.6, 520, 1400), q: 2.0 * qScale, gain: 0.36 },
        { freqHz: clamp(shellResonanceHz * 4.8, 1500, 4800), q: 2.4 * qScale, gain: 0.78 },
        { freqHz: clamp(Math.max(4600, shellResonanceHz * 12.0), 3800, 10800), q: 1.45 * qScale, gain: 1.0 },
      ];
      break;
    case 'tambourine': {
      // Real tambourine zill spectrum: crisp frame/zill attack + 12 tightly clustered detuned brass
      // disc modes across 5.1–16.3 kHz (matching real pair-beating clusters & 12–17 kHz sparkling air)
      shellBands = [
        { freqHz: clamp(Math.max(5200, shellResonanceHz * 7.0), 4600, 6200), q: 2.2 * qScale, gain: 0.42 },
        { freqHz: clamp(Math.max(8200, shellResonanceHz * 11.0), 7200, 10200), q: 2.0 * qScale, gain: 0.78 },
        { freqHz: 15200, q: 1.45 * qScale, gain: 1.0 },
      ];
      // 12 clustered, slightly detuned brass zill disc partials (tight 120–260 Hz pairs -> lush shimmer!)
      const jingleScale = clamp(Math.pow(0.24 / Math.max(0.12, dMid), 0.22), 0.88, 1.18);
      const freqs = [5080, 5210, 6040, 6290, 6520, 6650, 9760, 10020, 12650, 15680, 15920, 16240];
      const qs    = [ 260,  290,  340,  380,  440,  410,  480,   520,   460,   380,   420,   360];
      const gains = [0.58, 0.56, 0.72, 0.76, 1.00, 0.88, 0.82,  0.94,  0.76,  0.88,  0.96,  0.84];
      jinglePartials = freqs.map((f, idx) => ({
        freqHz: clamp(f * jingleScale, 4800, 17400),
        q: qs[idx],
        gain: gains[idx],
      }));
      break;
    }
    case 'cabasa':
      shellBands = [
        { freqHz: clamp(shellResonanceHz * 0.35, 650, 2600), q: 2.1 * qScale, gain: 0.35 },
        { freqHz: shellResonanceHz, q: 2.8 * qScale, gain: 0.92 },
        { freqHz: clamp(shellResonanceHz * 1.85, 4200, 12500), q: 2.2 * qScale, gain: 1.0 },
      ];
      break;
    case 'guiro':
      shellBands = [
        { freqHz: shellResonanceHz, q: 4.8 * qScale, gain: 1.0 },
        { freqHz: clamp(shellResonanceHz * 1.92, 1100, 5800), q: 4.2 * qScale, gain: 0.88 },
        { freqHz: clamp(shellResonanceHz * 3.25, 2200, 9200), q: 3.1 * qScale, gain: 0.56 },
      ];
      break;
    case 'sleigh_bells': {
      shellBands = [
        { freqHz: clamp(shellResonanceHz * 0.72, 1500, 4800), q: 3.2 * qScale, gain: 0.45 },
        { freqHz: shellResonanceHz, q: 4.0 * qScale, gain: 0.72 },
        { freqHz: clamp(shellResonanceHz * 1.95, 4500, 12000), q: 2.6 * qScale, gain: 0.68 },
      ];
      // Bright clustered small spherical bell modal ring swarm
      const ratios = [1.0, 1.135, 1.318, 1.545, 1.862, 2.248];
      const qs = [68, 74, 82, 76, 65, 58];
      const gains = [0.95, 1.0, 0.88, 0.82, 0.70, 0.55];
      jinglePartials = ratios.map((r, idx) => ({
        freqHz: clamp(shellResonanceHz * r, 2400, 12000),
        q: qs[idx],
        gain: gains[idx],
      }));
      break;
    }
  }

  return {
    dimsSortedM,
    lengthM,
    diameterM,
    cavityVolumeM3,
    shellResonanceHz,
    shellBands,
    jinglePartials,
  };
}

/**
 * Pure deterministic solver mapping live 3D shaker kinematic telemetry + spec +
 * 3D node geometry into real-time PhISEM AudioWorklet parameters.
 */
export function solveShakerAcousticVoice(
  telemetry: ShakerVoiceTelemetry,
  spec: AcousticShakerSpec,
  node?: SceneNode | null,
  spatial?: Partial<SpatialAcousticParams> | null,
): WorkletShakerVoicePayload {
  const defaults = SHAKER_DEFAULTS[spec.kind] ?? SHAKER_DEFAULTS.maraca;
  const grainCount = clamp(spec.grainCount ?? defaults.grainCount, 12, 400);
  const grainMat = spec.grainMaterial ?? defaults.grainMaterial;
  const fillFraction = clamp(spec.fillFraction ?? defaults.fillFraction, 0.05, 0.85);
  const sensitivity = clamp(spec.shakerSensitivity ?? 1.0, 0.2, 3.0);
  const userBrightness = clamp(spec.shakerBrightness ?? 0.5, 0, 1);
  const damping = clamp(spec.shakerDamping ?? 1.0, 0.2, 3.0);

  const geom = deriveShakerGeometry(spec, node);

  const speed = Math.max(0, Number.isFinite(telemetry.linearSpeedMps) ? telemetry.linearSpeedMps : 0);
  const accel = Math.max(
    0,
    Number.isFinite(telemetry.linearAccelMps2) ? telemetry.linearAccelMps2 : 0,
    Number.isFinite(telemetry.peakAccelMps2) ? telemetry.peakAccelMps2 : 0,
  );
  const jerk = Math.max(
    0,
    Number.isFinite(telemetry.jerkMps3) ? telemetry.jerkMps3 : 0,
    Number.isFinite(telemetry.peakJerkMps3) ? telemetry.peakJerkMps3 : 0,
  );
  const angSpeed = Math.max(0, Number.isFinite(telemetry.angularSpeedRadPerSec) ? telemetry.angularSpeedRadPerSec : 0);
  const tilt = clamp(Math.abs(telemetry.gravityAxisProj ?? 0), 0, 1);

  // Blend material intrinsic brightness with user VST brightness control (0.5 = neutral material)
  const matBright = GRAIN_BRIGHTNESS[grainMat] ?? 0.55;
  const brightness = clamp(matBright + (userBrightness - 0.5) * 0.75, 0.05, 0.98);
  const grainDecaySec = clamp((GRAIN_DECAY_SEC[grainMat] ?? 0.0028) / Math.sqrt(damping), 0.0008, 0.015);

  let active = false;
  let gain = 0;
  let eventRateHz = 0;
  let burstEnergy = 0;
  let periodicRateHz = 0;
  let systemDecaySec = 0.055 / damping;
  let reboundDelayMs = 0;
  let jingleMix = 0;

  // Fill factor: moderately filled shakers have maximum free-flight collision energy;
  // overfilled (>0.75) dampens travel distance, very low fill (<0.1) has sparser hits.
  const freeFlightFactor = clamp(1.0 - Math.max(0, fillFraction - 0.55) * 1.15, 0.35, 1.0);
  const densityFactor = 0.35 + 1.15 * fillFraction;

  switch (spec.kind) {
    case 'maraca': {
      // Pure physical acceleration drives bead-on-gourd bursts (avoid numerical da/dt jerk spikes
      // which saturate every frame into a flat brickwall!). Wide dynamic range (1.8..48 m/s²)
      // preserves crisp strong / medium / weak 16th-note accents with clean silence between flicks.
      const effAccel = accel * sensitivity;
      if (effAccel >= 1.8) {
        active = true;
        const norm = clamp((effAccel - 1.5) / 72.0, 0, 1.25);
        burstEnergy = clamp(Math.pow(norm, 1.25) * freeFlightFactor * 1.5, 0.03, 1.6);
        eventRateHz = clamp(grainCount * densityFactor * (0.7 + 8.0 * norm), 45, 780);
        gain = clamp(Math.pow(norm, 1.35) * 1.15 * freeFlightFactor, 0.02, 1.15);
        systemDecaySec = clamp((0.014 + 0.008 * (1 - fillFraction)) / damping, 0.008, 0.055);
        reboundDelayMs = clamp((geom.diameterM * (1 - fillFraction * 0.6) / 2.6) * 1000, 14, 34);
      }
      break;
    }

    case 'rainstick': {
      // Gravity-driven cascade proportional to |sin(tilt)| even at zero linear acceleration!
      const tiltEff = tilt > 0.10 ? (tilt - 0.10) / 0.90 : 0;
      const shakeBoost = (accel * 0.04 + angSpeed * 0.08) * sensitivity;
      const totalDrive = tiltEff * sensitivity + shakeBoost;
      if (totalDrive >= 0.05) {
        active = true;
        const gravityRate = grainCount * (1.2 + 1.8 * fillFraction) * tiltEff * sensitivity * 2.6;
        const motionRate = grainCount * 0.9 * shakeBoost;
        eventRateHz = clamp(gravityRate + motionRate, 35, 2800);
        burstEnergy = clamp(tiltEff * 1.15 * sensitivity + shakeBoost * 0.55, 0.08, 1.8);
        gain = clamp((0.38 + 1.05 * tiltEff + 0.28 * Math.min(1, shakeBoost)) * Math.min(1.5, sensitivity), 0.06, 1.45);
        systemDecaySec = clamp(0.095 / damping, 0.03, 0.38);
      }
      break;
    }

    case 'tambourine': {
      // Brass/steel jingle pairs clatter cleanly on sharp shake/snap acceleration bursts
      const effAccel = (accel + angSpeed * 0.25) * sensitivity;
      if (effAccel >= 3.0) {
        active = true;
        const norm = clamp((effAccel - 2.4) / 28.0, 0, 1.25);
        burstEnergy = clamp(Math.pow(norm, 1.15) * 1.45, 0.05, 1.6);
        eventRateHz = clamp(grainCount * (3.2 + 16.0 * norm), 24, 1400);
        gain = clamp(Math.pow(norm, 1.15) * 0.96, 0.02, 1.15);
        systemDecaySec = clamp(0.068 / damping, 0.025, 0.24);
        jingleMix = 0.86;
      }
      break;
    }

    case 'cabasa': {
      // Rotational / tangential bead-chain scraping on textured steel cylinder
      const rotDrive = (angSpeed * 0.38 + speed * 0.55 + accel * 0.05) * sensitivity;
      if (rotDrive >= 0.04) {
        active = true;
        const norm = clamp(rotDrive / 2.2, 0, 1.3);
        burstEnergy = clamp(norm * 1.15, 0, 1.8);
        eventRateHz = clamp(grainCount * (2.5 + 13.5 * norm), 25, 3200);
        gain = clamp(Math.pow(norm, 0.85) * 0.82, 0.01, 1.2);
        systemDecaySec = clamp(0.032 / damping, 0.012, 0.14);
      }
      break;
    }

    case 'guiro': {
      // Scrape / oscillation speed drives periodic notched-ridge ratchet clicks
      const scrapeSpeedMps = speed + angSpeed * (geom.lengthM * 0.35);
      const drive = (scrapeSpeedMps * 1.6 + accel * 0.04) * sensitivity;
      if (drive >= 0.045) {
        active = true;
        const norm = clamp(drive / 1.5, 0, 1.35);
        // Physical ridge spacing = length / grainCount -> click rate = v / ridgeSpacing
        const ridgeSpacingM = Math.max(0.0025, geom.lengthM / Math.max(12, grainCount));
        const basePeriodic = (scrapeSpeedMps > 0.01 ? scrapeSpeedMps : accel * 0.04) / ridgeSpacingM;
        periodicRateHz = clamp(basePeriodic * sensitivity, 14, 420);
        eventRateHz = clamp(periodicRateHz * 0.65, 10, 450);
        burstEnergy = clamp(norm * 1.25, 0, 1.9);
        gain = clamp(Math.pow(norm, 0.8) * 0.88, 0.01, 1.25);
        systemDecaySec = clamp(0.036 / damping, 0.012, 0.16);
      }
      break;
    }

    case 'sleigh_bells': {
      // Shake acceleration excites bright spherical bell cluster swarm
      const kinDrive = (accel * 0.16 + jerk * 0.0055 + angSpeed * 0.24) * sensitivity;
      if (kinDrive >= 0.04) {
        active = true;
        const norm = clamp(kinDrive / 1.5, 0, 1.4);
        burstEnergy = clamp(norm * 1.5, 0, 2.0);
        eventRateHz = clamp(grainCount * (2.8 + 14.0 * norm), 18, 1200);
        gain = clamp(Math.pow(norm, 0.8) * 0.95, 0.01, 1.35);
        systemDecaySec = clamp(0.11 / damping, 0.03, 0.42);
        jingleMix = 0.82;
      }
      break;
    }
  }

  return {
    id: telemetry.nodeId,
    kind: spec.kind,
    active,
    gain: active ? gain : 0,
    eventRateHz: active ? eventRateHz : 0,
    burstEnergy: active ? burstEnergy : 0,
    periodicRateHz: active ? periodicRateHz : 0,
    brightness,
    systemDecaySec,
    grainDecaySec,
    fillFraction,
    reboundDelayMs,
    shellBands: geom.shellBands,
    jinglePartials: geom.jinglePartials,
    jingleMix: active ? jingleMix : 0,
    ...(spatial?.pan !== undefined ? { pan: spatial.pan } : {}),
    ...(spatial?.distanceGain !== undefined ? { distanceGain: spatial.distanceGain } : {}),
    ...(spatial?.airLowpassHz !== undefined ? { airLowpassHz: spatial.airLowpassHz } : {}),
    ...(spatial?.itdSec !== undefined ? { itdSec: spatial.itdSec } : {}),
  };
}
