// ---------------------------------------------------------------------------
// Shake excitation waveform — pure, store-free, deterministic.
//
// Evaluates a zero-mean multi-frequency base acceleration a_base(t) in m/s²
// (plus an optional angular rattle acceleration in rad/s²). Applied in the
// physics worker as an exact non-inertial pseudo-force F_i = -m_i * a_base(t)
// on every dynamic body (and added to cloth gravity), equivalent to shaking
// the floor and all world-anchored mounts without turning the floor into a
// moving body.
// ---------------------------------------------------------------------------

import type { ShakeLevel } from '../types/scene';

export interface ShakeProfile {
  id: ShakeLevel;
  label: string;
  description: string;
  /** Peak horizontal acceleration in units of g (9.81 m/s²). */
  peakG: number;
  /** Fundamental frequency (Hz) of the multi-sine spectrum. */
  baseHz: number;
  /** Vertical acceleration ratio relative to horizontal. */
  verticalRatio: number;
  /** Angular rattle intensity (rad/s² scale) for micro-torsion / handling. */
  angularRadS2: number;
  /** Ramp-in duration (s) from t=0 to full amplitude (0 for immediate symmetry breaking). */
  rampS: number;
}

const G = 9.81;

export const SHAKE_PROFILES: ReadonlyArray<ShakeProfile> = [
  {
    id: 'off',
    label: 'Off',
    description: 'Ideal still world with no vibration or base acceleration.',
    peakG: 0,
    baseHz: 0,
    verticalRatio: 0,
    angularRadS2: 0,
    rampS: 0,
  },
  {
    id: 'symmetry',
    label: 'Symmetry Breaker',
    description: 'Tiny 0.002g micro-jitter: invisible on stable builds, tips unstable balances (like a ball stuck on a thin rope).',
    peakG: 0.002,
    baseHz: 7.3,
    verticalRatio: 0.15,
    angularRadS2: 0.015,
    rampS: 0,
  },
  {
    id: 'tremor',
    label: 'Gentle Tremor',
    description: 'Light 0.08g workbench hum or unsteady hand vibration.',
    peakG: 0.08,
    baseHz: 8.5,
    verticalRatio: 0.2,
    angularRadS2: 0.3,
    rampS: 0.05,
  },
  {
    id: 'bump',
    label: 'Shaky Table',
    description: '0.25g jostling workbench — tests whether loose assemblies stay standing.',
    peakG: 0.25,
    baseHz: 5.5,
    verticalRatio: 0.25,
    angularRadS2: 0.9,
    rampS: 0.05,
  },
  {
    id: 'quake_minor',
    label: 'Minor Quake (M4)',
    description: '0.55g seismic shaking — rattles shelves and topples unbraced stacks.',
    peakG: 0.55,
    baseHz: 3.2,
    verticalRatio: 0.35,
    angularRadS2: 1.8,
    rampS: 0.08,
  },
  {
    id: 'quake_strong',
    label: 'Strong Quake (M6)',
    description: '1.2g heavy earthquake — stresses joints, towers, and fasteners hard.',
    peakG: 1.2,
    baseHz: 2.4,
    verticalRatio: 0.5,
    angularRadS2: 3.6,
    rampS: 0.1,
  },
  {
    id: 'richter_max',
    label: 'Max Richter Scale (M9+)',
    description: '3.0g extreme 3-axis seismic shock — throws loose objects airborne.',
    peakG: 3.0,
    baseHz: 1.9,
    verticalRatio: 0.75,
    angularRadS2: 8.0,
    rampS: 0.12,
  },
];

const PROFILE_MAP = new Map<string, ShakeProfile>(SHAKE_PROFILES.map((p) => [p.id, p]));

export function isShakeLevel(value: unknown): value is ShakeLevel {
  return typeof value === 'string' && PROFILE_MAP.has(value);
}

export function shakeProfileOf(level: ShakeLevel | undefined): ShakeProfile {
  return (level && PROFILE_MAP.get(level)) ?? SHAKE_PROFILES[0];
}

// Incommensurate harmonic ratios and weights (sum of weights = 1.0) so the
// waveform never repeats cleanly and has exact zero DC offset.
const RATIOS = [1.0, 1.6180339887, 2.7320508076, 4.1415926536] as const;
const WEIGHTS = [0.42, 0.28, 0.19, 0.11] as const;

// Distinct non-zero phases per axis so at t = 0 the acceleration is already
// slightly non-zero (important for Symmetry Breaker on a ball dropped at t = 0).
const PHASES_X = [0.71, 2.13, 4.07, 5.41] as const;
const PHASES_Y = [1.89, 3.47, 0.53, 4.82] as const;
const PHASES_Z = [2.64, 0.91, 5.18, 1.37] as const;

function multiSine(t: number, baseHz: number, phases: readonly number[], seedOffset: number): number {
  let sum = 0;
  const twoPiF = 2 * Math.PI * baseHz;
  for (let i = 0; i < 4; i++) {
    sum += WEIGHTS[i] * Math.sin(twoPiF * RATIOS[i] * t + phases[i] + seedOffset * (i + 1));
  }
  return sum;
}

export interface ShakeSample {
  /** Linear pseudo-acceleration (-a_base) in m/s², world frame [ax, ay, az]. */
  accel: [number, number, number];
  /** Angular rattle acceleration in rad/s² [rx, ry, rz]. */
  angAccel: [number, number, number];
}

/**
 * Evaluate the shake acceleration at simulation time `t` (seconds).
 * Returns zero vectors when `level` is `'off'`.
 */
export function evaluateShake(level: ShakeLevel | undefined, t: number, seed = 1): ShakeSample {
  const profile = shakeProfileOf(level);
  if (profile.peakG <= 0 || profile.baseHz <= 0) {
    return { accel: [0, 0, 0], angAccel: [0, 0, 0] };
  }
  const ramp = profile.rampS > 0 ? Math.min(1, Math.max(0, t / profile.rampS)) : 1;
  const amp = profile.peakG * G * ramp;
  const seedOff = ((seed | 0) * 1.6180339) % (2 * Math.PI);

  const ax = amp * multiSine(t, profile.baseHz, PHASES_X, seedOff);
  const ay = amp * multiSine(t, profile.baseHz * 1.07, PHASES_Y, seedOff + 0.9);
  const az = amp * profile.verticalRatio * multiSine(t, profile.baseHz * 1.23, PHASES_Z, seedOff + 1.7);

  const angAmp = profile.angularRadS2 * ramp;
  const rx = angAmp * multiSine(t, profile.baseHz * 1.31, PHASES_Y, seedOff + 2.3);
  const ry = angAmp * multiSine(t, profile.baseHz * 1.19, PHASES_Z, seedOff + 3.1);
  const rz = angAmp * multiSine(t, profile.baseHz * 0.93, PHASES_X, seedOff + 4.2);

  return { accel: [ax, ay, az], angAccel: [rx, ry, rz] };
}
