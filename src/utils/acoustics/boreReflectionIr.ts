// ---------------------------------------------------------------------------
// Reflection-Function Bore Acoustics Solver (r[n] = IFFT((Z_in - Z_0)/(Z_in + Z_0)))
// ---------------------------------------------------------------------------
//
// Computes the causal, real-valued, passivity-verified discrete-time reflection
// impulse response r[n] (256-512 taps) from a 3D cavity / Helmholtz / branched-horn
// / conical-TMM complex input impedance Z_in(omega) and mouthpiece characteristic
// wave impedance Z_0 = rho * c / S_mouth.
//
// Designed for sample-by-sample convolution p^-[n] = (r * p^+)[n] inside
// `public/windBoreProcessor.js` when a wind instrument has a non-tubular 3D bore
// (ocarinas, sculpted whistles, globular chambers, branched horns).
// ---------------------------------------------------------------------------

import type { WindExciterKind } from '../../types/scene';

const SPEED_OF_SOUND_WARM_AIR = 349; // m/s at ~28 °C breath temperature
const AIR_DENSITY = 1.18; // kg/m³
const RHO_C = AIR_DENSITY * SPEED_OF_SOUND_WARM_AIR;

export const DEFAULT_REFLECTION_TAPS = 512;
export const MIN_REFLECTION_TAPS = 256;
export const MAX_REFLECTION_TAPS = 512;
const DEFAULT_SAMPLE_RATE = 48000;
const DEFAULT_MAX_PASSIVITY_GAIN = 0.992;

export interface Complex {
  re: number;
  im: number;
}

export interface BoreReflectionIrOptions {
  /** Sample rate in Hz (default 48000). */
  sampleRate?: number;
  /** Number of causal FIR taps in [256, 512] (default 512). */
  tapCount?: number;
  /** Maximum allowed reflectance magnitude |R(omega)| <= maxPassivityGain < 1 (default 0.992). */
  maxPassivityGain?: number;
  /** Normalized Nyquist fraction [0.5..0.98] where gentle HF roll-off starts (default 0.84). */
  highFreqTaperStart?: number;
}

export interface BoreReflectionIrResult {
  /** Causal, real-valued, passivity-verified reflection impulse response r[n]. */
  ir: Float32Array;
  /** Mouthpiece characteristic wave impedance Z_0 = rho * c / S_mouth (Pa*s/m^3). */
  z0: number;
  /** Sample rate (Hz). */
  sampleRate: number;
  /** Number of FIR taps. */
  tapCount: number;
  /** Verified peak reflectance magnitude max_w |R_trunc(w)| across [0, Nyquist] (guaranteed <= 1). */
  maxReflectanceMag: number;
  /** L1 norm sum |r[n]|. */
  l1Norm: number;
  /** L2 energy sum r[n]^2 (guaranteed <= 1 by Parseval's theorem for passive |R| <= 1). */
  l2Energy: number;
  /** DC reflection sum r[n]. */
  dcGain: number;
}

export interface HelmholtzCavityHole {
  /** Hole radius in meters. */
  radiusM: number;
  /** Wall thickness / chimney height in meters (default 0.003). */
  wallM?: number;
  /** Open fraction [0 = sealed, 1 = wide open]. */
  openAmount: number;
}

export interface HelmholtzCavityParams {
  /** Internal cavity air volume in m^3. */
  volumeM3: number;
  /** Mouthpiece / labium aperture radius in meters. */
  mouthRadiusM: number;
  /** Effective mouthpiece / labium neck length in meters (optional). */
  mouthNeckLengthM?: number;
  /** Characteristic interior cavity span in meters (used for wall losses & upper chamber mode). */
  cavitySpanM?: number;
  /** Exciter type: 'flute_jet' sees series labium+cavity (admittance peak -> R ~ -1); reed/brass/free_reed/double_reed sees parallel cavity (impedance peak -> R ~ +1). */
  exciter: WindExciterKind;
  /** Open fingerholes / vents on the globular cavity. */
  holes?: HelmholtzCavityHole[];
  /** Optional bell/exit radius for reed/brass globular cavities when all fingerholes are closed. */
  exitRadiusM?: number;
  /** Optional mute / obstruction factor [0..1]. */
  muteFactor?: number;
}

export interface BranchedHornBranch {
  /** Branch acoustic length in meters. */
  lengthM: number;
  /** Entry radius at the bifurcation junction in meters. */
  entryRadiusM: number;
  /** Exit radius at the branch termination/bell in meters. */
  exitRadiusM: number;
  /** True if the far end is closed/stopped, false for an open radiating bell. */
  closedEnd?: boolean;
}

export interface BranchedHornParams {
  /** Common stem/leadpipe length before bifurcation in meters. */
  stemLengthM: number;
  /** Mouthpiece inner radius in meters. */
  mouthRadiusM: number;
  /** Stem radius at the bifurcation junction in meters. */
  junctionRadiusM: number;
  /** Two or more parallel branches leaving the bifurcation junction. */
  branches: BranchedHornBranch[];
  /** Optional toneholes along the common stem. */
  stemHoles?: { axialFraction: number; radiusM: number; wallM?: number; openAmount: number }[];
  /** Optional mute factor [0..1]. */
  muteFactor?: number;
}

export interface TmmReflectionHole {
  axialFraction: number;
  radiusMm: number;
  openAmount: number;
}

/** Characteristic acoustic wave impedance Z_0 = rho * c / (pi * r^2). */
export function characteristicImpedance(radiusM: number): number {
  const r = Math.max(0.0015, radiusM);
  return RHO_C / (Math.PI * r * r);
}

/**
 * Reference wave impedance Z_ref for a 3D globular / Helmholtz cavity.
 * Using the cavity chamber cross-section S_cav = pi * r_cav^2 (where r_cav is
 * the equivalent spherical radius of the cavity volume V) keeps the reflection
 * function R(w) = (Z_in - Z_ref)/(Z_in + Z_ref) underdamped and sharply resonant
 * around the Helmholtz frequency f_0 instead of overdamped by the narrow mouth aperture.
 */
export function cavityReferenceImpedance(params: HelmholtzCavityParams): number {
  const V = Math.max(5e-6, params.volumeM3);
  const rCav = Math.cbrt((3 * V) / (4 * Math.PI));
  const rRef = Math.max(params.mouthRadiusM, rCav);
  return characteristicImpedance(rRef);
}

/**
 * In-place iterative radix-2 Cooley-Tukey FFT / IFFT.
 * `re` and `im` must have the same power-of-two length N.
 * When `inverse` is true, divides output by N.
 */
export function fftRadix2(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  if (n <= 1) return;

  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (sign * 2 * Math.PI) / len;
    const wLenRe = Math.cos(ang);
    const wLenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uIdx = i + j;
        const vIdx = uIdx + half;
        const uRe = re[uIdx];
        const uIm = im[uIdx];
        const vRe = re[vIdx] * wRe - im[vIdx] * wIm;
        const vIm = re[vIdx] * wIm + im[vIdx] * wRe;
        re[uIdx] = uRe + vRe;
        im[uIdx] = uIm + vIm;
        re[vIdx] = uRe - vRe;
        im[vIdx] = uIm - vIm;
        const nextWRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }

  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

function nextPow2(v: number): number {
  let p = 1;
  while (p < v) p <<= 1;
  return p;
}

/**
 * Computes the exact causal, real-valued, passivity-verified reflection impulse
 * response `r[n] = IFFT((Z_in(w) - Z_0) / (Z_in(w) + Z_0))` from an acoustic
 * input-impedance evaluator `evalZin(omega)`.
 *
 * Guarantees:
 * - Strictly causal (`r[0] === 0`, no delay-free algebraic loop in sample-by-sample convolution)
 * - Real-valued (`Float32Array` of length `tapCount` in `[256, 512]`)
 * - Strictly passive after truncation (`max_w |R_trunc(w)| <= maxPassivityGain < 1`)
 */
export function computeReflectionIrFromImpedance(
  evalZin: (omegaRadPerSec: number) => Complex,
  z0: number,
  options?: BoreReflectionIrOptions,
): BoreReflectionIrResult {
  const sr = Number.isFinite(options?.sampleRate) && (options!.sampleRate! >= 8000)
    ? options!.sampleRate!
    : DEFAULT_SAMPLE_RATE;
  const tapCount = Math.max(
    MIN_REFLECTION_TAPS,
    Math.min(MAX_REFLECTION_TAPS, Math.round(options?.tapCount ?? DEFAULT_REFLECTION_TAPS)),
  );
  const maxPassivityGain = Math.max(
    0.5,
    Math.min(0.998, options?.maxPassivityGain ?? DEFAULT_MAX_PASSIVITY_GAIN),
  );
  const taperStart = Math.max(0.5, Math.min(0.98, options?.highFreqTaperStart ?? 0.84));
  const safeZ0 = Math.max(1, Number.isFinite(z0) ? z0 : characteristicImpedance(0.008));

  // Oversample FFT grid (>= 4 * tapCount, min 2048) to prevent circular time-aliasing
  const nFft = Math.max(2048, nextPow2(tapCount * 4));
  const halfN = nFft >> 1;
  const re = new Float64Array(nFft);
  const im = new Float64Array(nFft);

  const dOmega = (2 * Math.PI * sr) / nFft;

  for (let k = 0; k <= halfN; k++) {
    const omega = k * dOmega;
    const z = evalZin(omega);
    // Enforce physical passivity on Z_in: Re(Z_in) >= 0
    const zRe = Number.isFinite(z.re) ? Math.max(0, z.re) : safeZ0;
    const zIm = Number.isFinite(z.im) ? z.im : 0;

    // R(w) = (Z_in - Z_0) / (Z_in + Z_0)
    const numRe = zRe - safeZ0;
    const numIm = zIm;
    const denRe = zRe + safeZ0;
    const denIm = zIm;
    const denMagSq = denRe * denRe + denIm * denIm;

    let rRe: number;
    let rIm: number;
    if (denMagSq > 1e-18) {
      const invDen = 1 / denMagSq;
      rRe = (numRe * denRe + numIm * denIm) * invDen;
      rIm = (numIm * denRe - numRe * denIm) * invDen;
    } else {
      rRe = -1;
      rIm = 0;
    }

    // Real-valued time signal requires zero imaginary part at DC and Nyquist
    if (k === 0 || k === halfN) {
      rIm = 0;
    }

    // Smooth raised-cosine HF roll-off near Nyquist to suppress Gibbs ringing
    const nyqFrac = k / halfN;
    if (nyqFrac > taperStart) {
      const t = (nyqFrac - taperStart) / Math.max(1e-6, 1 - taperStart);
      const win = 0.5 * (1 + Math.cos(Math.PI * t));
      rRe *= win;
      rIm *= win;
    }

    // Enforce |R(w)| <= maxPassivityGain before IFFT
    const mag = Math.hypot(rRe, rIm);
    if (mag > maxPassivityGain) {
      const s = maxPassivityGain / mag;
      rRe *= s;
      rIm *= s;
    }

    re[k] = rRe;
    im[k] = rIm;
    if (k > 0 && k < halfN) {
      re[nFft - k] = rRe;
      im[nFft - k] = -rIm;
    }
  }

  // Inverse FFT -> real-valued time-domain reflection function
  fftRadix2(re, im, true);

  // Extract causal window [0 .. tapCount - 1] with strict causality r[0] = 0
  // and a short smooth half-Hann tail fade to prevent truncation passivity violations
  const causal = new Float64Array(tapCount);
  causal[0] = 0;
  const fadeLen = Math.min(24, Math.floor(tapCount * 0.08));
  const fadeStart = tapCount - fadeLen;
  for (let n = 1; n < tapCount; n++) {
    let v = Number.isFinite(re[n]) ? re[n] : 0;
    if (n >= fadeStart) {
      const t = (n - fadeStart) / Math.max(1, fadeLen);
      v *= 0.5 * (1 + Math.cos(Math.PI * t));
    }
    causal[n] = v;
  }

  // Post-truncation exact passivity verification via zero-padded forward FFT
  re.fill(0);
  im.fill(0);
  for (let n = 0; n < tapCount; n++) {
    re[n] = causal[n];
  }
  fftRadix2(re, im, false);

  let maxMag = 0;
  for (let k = 0; k <= halfN; k++) {
    const mag = Math.hypot(re[k], im[k]);
    if (mag > maxMag) maxMag = mag;
  }

  let scale = 1;
  if (maxMag > maxPassivityGain) {
    scale = maxPassivityGain / maxMag;
    maxMag = maxPassivityGain;
  }

  const ir = new Float32Array(tapCount);
  let l1Norm = 0;
  let l2Energy = 0;
  let dcGain = 0;
  for (let n = 0; n < tapCount; n++) {
    const v = causal[n] * scale;
    ir[n] = v;
    l1Norm += Math.abs(v);
    l2Energy += v * v;
    dcGain += v;
  }

  return {
    ir,
    z0: safeZ0,
    sampleRate: sr,
    tapCount,
    maxReflectanceMag: maxMag,
    l1Norm,
    l2Energy,
    dcGain,
  };
}

// ---------------------------------------------------------------------------
// Analytic & 3D Cavity / Branched-Horn / TMM Input-Impedance Evaluators
// ---------------------------------------------------------------------------

/** Complex hyperbolic tangent tanh(a + jb) = (sinh(2a) + j sin(2b)) / (cosh(2a) + cos(2b)). */
function complexTanh(a: number, b: number): Complex {
  if (a > 12) return { re: 1, im: 0 };
  if (a < -12) return { re: -1, im: 0 };
  const twoA = 2 * a;
  const twoB = 2 * b;
  const denom = Math.cosh(twoA) + Math.cos(twoB);
  const safeDenom = Math.max(1e-18, denom);
  return {
    re: Math.sinh(twoA) / safeDenom,
    im: Math.sin(twoB) / safeDenom,
  };
}

/**
 * Propagates a load impedance `zLoad` backward through a lossy cylindrical
 * entrance/tube section of length `lengthM` and radius `radiusM`.
 */
function propagateCylindricalSection(
  omega: number,
  lengthM: number,
  radiusM: number,
  zLoad: Complex,
): Complex {
  const r = Math.max(0.0015, radiusM);
  const zc = RHO_C / (Math.PI * r * r);
  const f = omega / (2 * Math.PI);
  const k = omega / SPEED_OF_SOUND_WARM_AIR;
  const alpha = (1.05e-5 * Math.sqrt(Math.max(0, f))) / r;
  const th = complexTanh(alpha * lengthM, k * lengthM);

  // Z_in = Z_c * (Z_load + Z_c * tanh(gamma*L)) / (Z_c + Z_load * tanh(gamma*L))
  const numRe = zLoad.re + zc * th.re;
  const numIm = zLoad.im + zc * th.im;
  const denRe = zc + (zLoad.re * th.re - zLoad.im * th.im);
  const denIm = zLoad.re * th.im + zLoad.im * th.re;
  const denSq = denRe * denRe + denIm * denIm + 1e-24;
  return {
    re: (zc * (numRe * denRe + numIm * denIm)) / denSq,
    im: (zc * (numIm * denRe - numRe * denIm)) / denSq,
  };
}

/** Levine-Schwinger open-end radiation impedance for an unflanged pipe of radius `r`. */
function openEndRadiationImpedance(omega: number, radiusM: number, muteFactor = 0): Complex {
  const r = Math.max(0.0015, radiusM);
  const z0 = RHO_C / (Math.PI * r * r);
  const k = omega / SPEED_OF_SOUND_WARM_AIR;
  const ka = k * r;
  const ka2 = ka * ka;
  const muteMassBoost = 1 + 2.4 * muteFactor;
  const muteResistBoost = 1 + 3.5 * muteFactor * muteFactor;
  return {
    re: z0 * muteResistBoost * ((0.25 * ka2) / (1 + 0.25 * ka2)),
    im: z0 * muteMassBoost * ((0.6133 * ka) / (1 + 0.38 * ka2)),
  };
}

/**
 * Analytic input impedance Z_in(omega) of a lossy cylindrical tube of length `lengthM`
 * and radius `radiusM`, either closed at the far end (`closedEnd = true`) or open
 * with Levine-Schwinger radiation impedance (`closedEnd = false`).
 */
export function computeTubeImpedance(
  omega: number,
  lengthM: number,
  radiusM: number,
  closedEnd: boolean,
  muteFactor = 0,
): Complex {
  const safeLen = Math.max(0.005, lengthM);
  const safeR = Math.max(0.0015, radiusM);
  if (closedEnd) {
    // High-impedance rigid termination
    const zc = RHO_C / (Math.PI * safeR * safeR);
    return propagateCylindricalSection(omega, safeLen, safeR, { re: zc * 1e6, im: 0 });
  }
  const zRad = openEndRadiationImpedance(omega, safeR, muteFactor);
  return propagateCylindricalSection(omega, safeLen, safeR, zRad);
}

/**
 * Evaluates the exact acoustic input impedance Z_in(omega) of a 3D Helmholtz /
 * ocarina / globular resonator cavity with optional open fingerholes and higher
 * chamber standing-wave mode.
 *
 * - For `flute_jet` (ocarinas, sculpted whistles): the labium neck is a short
 *   transmission line in series with the cavity+fingerholes compliance/inertance,
 *   producing an impedance minimum (admittance peak, R ~ -1) right at the
 *   Helmholtz frequency f_0 = (c / 2pi) * sqrt((S_mouth/t_mouth + sum S_i/t_i) / V).
 * - For `reed` / `brass_lip` (globular horns / reed chambers): the cavity + open
 *   holes/exit form a parallel resonance (impedance peak, R ~ +1) coupled through
 *   a short mouthpiece lead-in.
 */
export function computeHelmholtzCavityImpedance(
  omega: number,
  params: HelmholtzCavityParams,
): Complex {
  const V = Math.max(5e-6, params.volumeM3);
  const rMouth = Math.max(0.002, params.mouthRadiusM);
  const sMouth = Math.PI * rMouth * rMouth;
  const mute = Math.max(0, Math.min(1, params.muteFactor ?? 0));
  const cavSpan = Math.max(0.025, params.cavitySpanM ?? Math.cbrt((6 * V) / Math.PI));

  // Cavity acoustic compliance C_v = V / (rho * c^2)
  const C_v = V / (AIR_DENSITY * SPEED_OF_SOUND_WARM_AIR * SPEED_OF_SOUND_WARM_AIR);
  const f = omega / (2 * Math.PI);

  // Viscothermal wall conductance G_wall(w) proportional to cavity surface area & sqrt(f)
  const surfaceArea = Math.pow(36 * Math.PI * V * V, 1 / 3);
  const gWall = (1.6e-5 * surfaceArea * Math.sqrt(Math.max(10, f))) / RHO_C + 1e-11;

  // Cavity admittance Y_cav = G_wall + j * omega * C_v
  let yRe = gWall;
  let yIm = omega * C_v;

  // Add parallel open fingerhole admittances Y_hole_i = 1 / (R_hole + j * omega * L_hole)
  const holes = params.holes ?? [];
  let hasEffectiveHole = false;
  for (let i = 0; i < holes.length; i++) {
    const h = holes[i];
    if (!h || h.openAmount <= 0.02) continue;
    const openW = Math.min(1, h.openAmount);
    const rH = Math.max(0.0012, h.radiusM);
    const sH = Math.PI * rH * rH * openW;
    const tEff = (h.wallM ?? 0.003) + 1.55 * rH;
    const k = omega / SPEED_OF_SOUND_WARM_AIR;
    const kh = k * rH;
    const z0H = RHO_C / Math.max(1e-8, sH);
    const rRad = z0H * ((0.25 * kh * kh) / (1 + 0.25 * kh * kh) + 0.016 / Math.max(0.15, openW));
    const lHole = (AIR_DENSITY * tEff) / Math.max(1e-8, sH);
    const xHole = omega * lHole;
    const denom = rRad * rRad + xHole * xHole + 1e-18;
    yRe += rRad / denom;
    yIm -= xHole / denom;
    hasEffectiveHole = true;
  }

  // For reed/brass globular cavities with all fingerholes closed, include the far exit aperture
  if (params.exciter !== 'flute_jet' && !hasEffectiveHole) {
    const rExit = Math.max(0.003, params.exitRadiusM ?? rMouth * 1.15);
    const sExit = Math.PI * rExit * rExit;
    const tExit = (0.006 + 1.55 * rExit) * (1 + 1.2 * mute);
    const k = omega / SPEED_OF_SOUND_WARM_AIR;
    const ke = k * rExit;
    const z0E = RHO_C / sExit;
    const rRad = z0E * ((0.25 * ke * ke) / (1 + 0.25 * ke * ke) + 0.018 * (1 + 2.5 * mute));
    const xExit = omega * ((AIR_DENSITY * tExit) / sExit);
    const denom = rRad * rRad + xExit * xExit + 1e-18;
    yRe += rRad / denom;
    yIm -= xExit / denom;
  }

  // First higher-order 3D chamber standing-wave mode (mildly coupled series RLC shunt at f_cav = c / (2 * cavSpan))
  const fCav1 = SPEED_OF_SOUND_WARM_AIR / (2 * Math.max(0.025, cavSpan));
  const wCav1 = 2 * Math.PI * fCav1;
  const cMode = C_v * 0.14;
  const lMode = 1 / Math.max(1e-12, wCav1 * wCav1 * cMode);
  const qMode = 18;
  const rMode = (wCav1 * lMode) / qMode;
  if (omega > 1e-3) {
    const xMode = omega * lMode - 1 / (omega * cMode);
    const dMode = rMode * rMode + xMode * xMode + 1e-18;
    yRe += rMode / dMode;
    yIm -= xMode / dMode;
  }

  // Cavity impedance Z_cav = 1 / Y_total
  const yMagSq = yRe * yRe + yIm * yIm + 1e-24;
  const zCav: Complex = {
    re: yRe / yMagSq,
    im: -yIm / yMagSq,
  };

  // Mouthpiece / labium entrance neck as a short physical transmission line so
  // (a) series inertance gives exact Helmholtz resonance for flute_jet, and
  // (b) finite round-trip propagation delay ensures strict causality (r[0] ~ 0).
  const defaultNeck = params.exciter === 'flute_jet'
    ? Math.max(0.008, 0.0035 + 1.5 * rMouth) * (1 + 0.65 * mute)
    : Math.max(0.008, 0.005 + 0.45 * rMouth);
  const neckLen = Math.max(0.0075, params.mouthNeckLengthM ?? defaultNeck);

  // Add subtle labium radiation resistance at mouth for flute_jet
  let zLoad = zCav;
  if (params.exciter === 'flute_jet') {
    const k = omega / SPEED_OF_SOUND_WARM_AIR;
    const km = k * rMouth;
    const z0M = RHO_C / sMouth;
    const rLabium = z0M * ((0.25 * km * km) / (1 + 0.25 * km * km) + 0.012 * (1 + 2.0 * mute));
    zLoad = { re: zCav.re + rLabium, im: zCav.im };
  }

  return propagateCylindricalSection(omega, neckLen, rMouth, zLoad);
}

/**
 * Predicts the fundamental Helmholtz resonance frequency (Hz) of a globular cavity
 * with open fingerholes (for diagnostics, tuning, and test assertions).
 */
export function predictHelmholtzFrequencyHz(params: HelmholtzCavityParams): number {
  const V = Math.max(5e-6, params.volumeM3);
  const rMouth = Math.max(0.002, params.mouthRadiusM);
  const mute = Math.max(0, Math.min(1, params.muteFactor ?? 0));

  let conductivity = 0;
  if (params.exciter === 'flute_jet') {
    const neckLen = Math.max(
      0.0075,
      params.mouthNeckLengthM ?? Math.max(0.008, 0.0035 + 1.5 * rMouth) * (1 + 0.65 * mute),
    );
    conductivity += (Math.PI * rMouth * rMouth) / neckLen;
  }

  let hasHole = false;
  for (const h of params.holes ?? []) {
    if (!h || h.openAmount <= 0.02) continue;
    const openW = Math.min(1, h.openAmount);
    const rH = Math.max(0.0012, h.radiusM);
    const tEff = (h.wallM ?? 0.003) + 1.55 * rH;
    conductivity += (Math.PI * rH * rH * openW) / tEff;
    hasHole = true;
  }

  if (params.exciter !== 'flute_jet' && !hasHole) {
    const rExit = Math.max(0.003, params.exitRadiusM ?? rMouth * 1.15);
    const tExit = (0.006 + 1.55 * rExit) * (1 + 1.2 * mute);
    conductivity += (Math.PI * rExit * rExit) / tExit;
  }

  return (SPEED_OF_SOUND_WARM_AIR / (2 * Math.PI)) * Math.sqrt(Math.max(1e-6, conductivity / V));
}

/**
 * Evaluates a single conical/cylindrical branch segment backward from `zTerm` to its entry
 * using 2x2 spherical-wave conical TMM (Caussé et al. 1984).
 */
function propagateConicalBranch(
  omega: number,
  lengthM: number,
  rEntry: number,
  rExit: number,
  zTerm: Complex,
): Complex {
  const r0 = Math.max(0.0018, rEntry);
  const r1 = Math.max(0.0018, rExit);
  const L = Math.max(0.005, lengthM);
  if (Math.abs(r1 - r0) < 1e-4) {
    return propagateCylindricalSection(omega, L, 0.5 * (r0 + r1), zTerm);
  }

  // Subdivide conical branch into short segments for numerical accuracy
  const nSegs = Math.max(4, Math.min(16, Math.ceil(L / 0.03)));
  const segLen = L / nSegs;
  const f = omega / (2 * Math.PI);
  const k = omega / SPEED_OF_SOUND_WARM_AIR;
  const kSq = k * k;
  const kL = k * segLen;
  const sinKL = Math.sin(kL);
  const cosKL = Math.cos(kL);
  const alphaBase = 1.05e-5 * Math.sqrt(Math.max(0, f));

  let pRe = zTerm.re;
  let pIm = zTerm.im;
  let uRe = 1.0;
  let uIm = 0.0;

  for (let s = nSegs - 1; s >= 0; s--) {
    const ra = r0 + ((r1 - r0) * s) / nSegs;
    const rb = r0 + ((r1 - r0) * (s + 1)) / nSegs;
    const alpha = alphaBase / (0.5 * (ra + rb));
    const aL = alpha * segLen;
    const expAL = Math.exp(aL);
    const invExpAL = 1 / expAL;
    const coshAL = 0.5 * (expAL + invExpAL);
    const sinhAL = 0.5 * (expAL - invExpAL);

    const sRe = sinKL * coshAL;
    const sIm = -cosKL * sinhAL;
    const cRe = cosKL * coshAL;
    const cIm = sinKL * sinhAL;

    const zc01 = RHO_C / (Math.PI * ra * rb);
    const invZc01 = 1 / zc01;
    const dr = rb - ra;

    let ARe: number, AIm: number;
    let BRe: number, BIm: number;
    let CRe: number, CIm: number;
    let DRe: number, DIm: number;

    if (Math.abs(dr) < 1e-5) {
      ARe = cRe; AIm = cIm;
      DRe = cRe; DIm = cIm;
      BRe = -zc01 * sIm; BIm = zc01 * sRe;
      CRe = -sIm * invZc01; CIm = sRe * invZc01;
    } else {
      const x0 = (ra * segLen) / dr;
      const x1 = x0 + segLen;
      if (Math.abs(k * x0) < 1e-3 || Math.abs(k * x1) < 1e-3) {
        const zRe = kL, zIm = -aL;
        const z2Re = zRe * zRe - zIm * zIm;
        const z2Im = 2 * zRe * zIm;
        const aCoef = (3 * x1 - segLen) / (6 * x0);
        const dCoef = (3 * x0 + segLen) / (6 * x1);
        ARe = 1 - aCoef * z2Re;
        AIm = -aCoef * z2Im;
        DRe = 1 - dCoef * z2Re;
        DIm = -dCoef * z2Im;
        BRe = -zc01 * sIm;
        BIm = zc01 * sRe;
        const vf = 1 + (segLen * segLen) / (3 * x0 * x1);
        CRe = -zIm * vf * invZc01;
        CIm = zRe * vf * invZc01;
      } else {
        const invKMagSq = 1 / (kSq + alpha * alpha);
        const invKRe = k * invKMagSq;
        const invKIm = alpha * invKMagSq;
        const invKx0Re = invKRe / x0;
        const invKx0Im = invKIm / x0;
        const invKx1Re = invKRe / x1;
        const invKx1Im = invKIm / x1;

        const q0Re = invKx0Re * sRe - invKx0Im * sIm;
        const q0Im = invKx0Re * sIm + invKx0Im * sRe;
        ARe = (x1 / x0) * cRe - q0Re;
        AIm = (x1 / x0) * cIm - q0Im;

        const q1Re = invKx1Re * sRe - invKx1Im * sIm;
        const q1Im = invKx1Re * sIm + invKx1Im * sRe;
        DRe = (x0 / x1) * cRe + q1Re;
        DIm = (x0 / x1) * cIm + q1Im;

        BRe = -zc01 * sIm;
        BIm = zc01 * sRe;

        const k1Re = 1 + (invKx0Re * invKx1Re - invKx0Im * invKx1Im);
        const k1Im = invKx0Re * invKx1Im + invKx0Im * invKx1Re;
        const lOx1 = segLen / x1;
        const k2Re = lOx1 * invKx0Re;
        const k2Im = lOx1 * invKx0Im;
        const mRe = (k1Re * sRe - k1Im * sIm) - (k2Re * cRe - k2Im * cIm);
        const mIm = (k1Re * sIm + k1Im * sRe) - (k2Re * cIm + k2Im * cRe);
        CRe = -mIm * invZc01;
        CIm = mRe * invZc01;
      }
    }

    const nextPRe = ARe * pRe - AIm * pIm + (BRe * uRe - BIm * uIm);
    const nextPIm = ARe * pIm + AIm * pRe + (BRe * uIm + BIm * uRe);
    const nextURe = CRe * pRe - CIm * pIm + (DRe * uRe - DIm * uIm);
    const nextUIm = CRe * pIm + CIm * pRe + (DRe * uIm + DIm * uRe);
    pRe = nextPRe;
    pIm = nextPIm;
    uRe = nextURe;
    uIm = nextUIm;
  }

  const uMagSq = uRe * uRe + uIm * uIm + 1e-24;
  return {
    re: (pRe * uRe + pIm * uIm) / uMagSq,
    im: (pIm * uRe - pRe * uIm) / uMagSq,
  };
}

/**
 * Evaluates the exact complex input impedance Z_in(omega) of a branched horn
 * (common stem splitting into two or more parallel open/closed branches).
 */
export function computeBranchedHornImpedance(
  omega: number,
  params: BranchedHornParams,
): Complex {
  const mute = Math.max(0, Math.min(1, params.muteFactor ?? 0));
  const branches = params.branches.length > 0
    ? params.branches
    : [{ lengthM: 0.25, entryRadiusM: params.junctionRadiusM, exitRadiusM: params.junctionRadiusM * 2 }];

  // Sum parallel branch admittances at the bifurcation junction: Y_junc = sum_b 1 / Z_b(w)
  let yRe = 0;
  let yIm = 0;
  for (let i = 0; i < branches.length; i++) {
    const b = branches[i];
    const zTerm = b.closedEnd
      ? { re: characteristicImpedance(b.exitRadiusM) * 1e6, im: 0 }
      : openEndRadiationImpedance(omega, b.exitRadiusM, mute);
    const zBranch = propagateConicalBranch(omega, b.lengthM, b.entryRadiusM, b.exitRadiusM, zTerm);
    const magSq = zBranch.re * zBranch.re + zBranch.im * zBranch.im + 1e-24;
    yRe += zBranch.re / magSq;
    yIm -= zBranch.im / magSq;
  }

  const yMagSq = yRe * yRe + yIm * yIm + 1e-24;
  let zAtJunc: Complex = {
    re: yRe / yMagSq,
    im: -yIm / yMagSq,
  };

  // Propagate backward through the common stem (with optional stem toneholes)
  const stemLen = Math.max(0.01, params.stemLengthM);
  const holes = (params.stemHoles ?? []).filter((h) => h.openAmount > 0.02);
  if (holes.length === 0) {
    return propagateConicalBranch(omega, stemLen, params.mouthRadiusM, params.junctionRadiusM, zAtJunc);
  }

  // Sort holes from junction (s=1) back toward mouth (s=0)
  const sorted = holes.slice().sort((a, b) => b.axialFraction - a.axialFraction);
  let curFrac = 1.0;
  const radiusAt = (s: number) => params.mouthRadiusM + (params.junctionRadiusM - params.mouthRadiusM) * s;
  const k = omega / SPEED_OF_SOUND_WARM_AIR;

  for (let i = 0; i < sorted.length; i++) {
    const h = sorted[i];
    const frac = Math.max(0.05, Math.min(0.95, h.axialFraction));
    const segL = Math.max(0.002, (curFrac - frac) * stemLen);
    zAtJunc = propagateConicalBranch(omega, segL, radiusAt(frac), radiusAt(curFrac), zAtJunc);

    // Parallel Keefe hole shunt admittance
    const rH = Math.max(0.0012, h.radiusM);
    const openW = Math.min(1, h.openAmount);
    const sH = Math.PI * rH * rH * openW;
    const tEff = (h.wallM ?? 0.003) + 1.5 * rH;
    const kh = k * rH;
    const z0H = RHO_C / Math.max(1e-8, sH);
    const zHRe = z0H * ((0.25 * kh * kh) / (1 + 0.25 * kh * kh) + 0.018 / Math.max(0.15, openW));
    const zHIm = omega * ((AIR_DENSITY * tEff) / Math.max(1e-8, sH));
    const hDen = zHRe * zHRe + zHIm * zHIm + 1e-18;
    const jDen = zAtJunc.re * zAtJunc.re + zAtJunc.im * zAtJunc.im + 1e-24;
    const yTotRe = zAtJunc.re / jDen + zHRe / hDen;
    const yTotIm = -zAtJunc.im / jDen - zHIm / hDen;
    const yTotSq = yTotRe * yTotRe + yTotIm * yTotIm + 1e-24;
    zAtJunc = { re: yTotRe / yTotSq, im: -yTotIm / yTotSq };
    curFrac = frac;
  }

  return propagateConicalBranch(
    omega,
    Math.max(0.004, curFrac * stemLen),
    params.mouthRadiusM,
    radiusAt(curFrac),
    zAtJunc,
  );
}

/**
 * Evaluates complex input impedance Z_in(omega) along an arbitrary 1D/sculpted
 * cross-section radius profile `radii[0..N-1]` with tonehole shunts, and computes
 * its causal passivity-verified reflection impulse response r[n].
 */
export function computeTmmReflectionIr(
  radii: number[],
  totalBoreLengthM: number,
  toneholes: TmmReflectionHole[],
  isOpenInputFlute: boolean,
  muteFactor: number,
  options?: BoreReflectionIrOptions,
): BoreReflectionIrResult {
  const nNodes = Math.max(2, radii.length);
  const nSegs = nNodes - 1;
  const segLen = Math.max(0.002, totalBoreLengthM) / nSegs;
  const rMouth = Math.max(0.002, radii[0] ?? 0.007);
  const rBell = Math.max(0.0025, radii[nNodes - 1] ?? rMouth);
  const z0Mouth = characteristicImpedance(rMouth);
  const mute = Math.max(0, Math.min(1, muteFactor));

  interface SegHole {
    rH: number;
    z0H: number;
    resistOpen: number;
    inertOpen: number;
  }
  const holesBySeg: (SegHole[] | null)[] = new Array(nSegs).fill(null);
  for (let i = 0; i < toneholes.length; i++) {
    const th = toneholes[i];
    if (th.openAmount <= 0.02) continue;
    const segIdx = Math.max(1, Math.min(nSegs - 1, Math.round(th.axialFraction * nSegs)));
    const rH = Math.max(0.0015, th.radiusMm / 1000);
    const tEff = 0.0028 + 1.45 * rH;
    let list = holesBySeg[segIdx];
    if (!list) {
      list = [];
      holesBySeg[segIdx] = list;
    }
    list.push({
      rH,
      z0H: RHO_C / (Math.PI * rH * rH),
      resistOpen: 0.018 / Math.max(0.15, th.openAmount),
      inertOpen: tEff / Math.max(0.08, th.openAmount),
    });
  }

  const evalZin = (omega: number): Complex => {
    const k = omega / SPEED_OF_SOUND_WARM_AIR;
    let zCur = openEndRadiationImpedance(omega, rBell, mute);

    for (let s = nSegs - 1; s >= 0; s--) {
      const ra = Math.max(0.0018, radii[s]);
      const rb = Math.max(0.0018, radii[s + 1]);
      zCur = propagateConicalBranch(omega, segLen, ra, rb, zCur);

      const holes = holesBySeg[s];
      if (holes !== null) {
        const zMagSq = zCur.re * zCur.re + zCur.im * zCur.im + 1e-24;
        let yRe = zCur.re / zMagSq;
        let yIm = -zCur.im / zMagSq;
        for (let hi = 0; hi < holes.length; hi++) {
          const h = holes[hi];
          const kh = k * h.rH;
          const kh2 = kh * kh;
          const zHRe = h.z0H * ((0.25 * kh2) / (1 + 0.25 * kh2) + h.resistOpen);
          const zHIm = h.z0H * (k * h.inertOpen);
          const invD = 1 / (zHRe * zHRe + zHIm * zHIm + 1e-18);
          yRe += zHRe * invD;
          yIm -= zHIm * invD;
        }
        const yMagSq = yRe * yRe + yIm * yIm + 1e-24;
        zCur = { re: yRe / yMagSq, im: -yIm / yMagSq };
      }
    }

    if (isOpenInputFlute) {
      const km = k * rMouth;
      const km2 = km * km;
      zCur = {
        re: zCur.re + z0Mouth * ((0.25 * km2) / (1 + 0.25 * km2)),
        im: zCur.im + z0Mouth * ((0.85 * km) / (1 + 0.45 * km2)),
      };
    }

    return zCur;
  };

  return computeReflectionIrFromImpedance(evalZin, z0Mouth, options);
}

/**
 * Extracts playable resonance frequencies (Hz) and normalized peak magnitudes
 * from a complex input-impedance evaluator `evalZin(omega)`.
 * For `isOpenInputFlute = true`, finds admittance peaks (|Z_0 / Z_in|);
 * otherwise finds impedance peaks (|Z_in / Z_0|).
 */
export function extractImpedanceResonancePeaks(
  evalZin: (omegaRadPerSec: number) => Complex,
  z0: number,
  isOpenInputFlute: boolean,
): { fMin: number; fStep: number; magNorm: number[]; peaksHz: number[]; peaksMag: number[] } {
  const fMin = 28;
  const fStep = 4.0;
  const nFreqs = 1120; // 28 Hz .. 4504 Hz
  const magNorm = new Array<number>(nFreqs);
  const safeZ0 = Math.max(1, z0);

  for (let m = 0; m < nFreqs; m++) {
    const f = fMin + m * fStep;
    const z = evalZin(2 * Math.PI * f);
    const zMag = Math.hypot(z.re, z.im);
    magNorm[m] = isOpenInputFlute
      ? safeZ0 / Math.max(1e-12, zMag)
      : zMag / safeZ0;
  }

  const peaksHz: number[] = [];
  const peaksMag: number[] = [];
  for (let m = 2; m + 2 < nFreqs; m++) {
    const y0 = magNorm[m - 1];
    const y1 = magNorm[m];
    const y2 = magNorm[m + 1];
    if (y1 > y0 && y1 >= y2 && y1 > magNorm[m - 2] * 1.005 && y1 > magNorm[m + 2] * 1.005 && y1 > 0.12) {
      const denom = y0 - 2 * y1 + y2;
      const delta = Math.abs(denom) > 1e-9 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom)) : 0;
      const fPeak = fMin + (m + delta) * fStep;
      const pkVal = y1 - 0.25 * (y0 - y2) * delta;
      const minSpacingHz = Math.max(18, Math.min(38, (peaksHz[0] ?? fPeak) * 0.55));
      if (peaksHz.length === 0 || fPeak - peaksHz[peaksHz.length - 1] > minSpacingHz) {
        peaksHz.push(+fPeak.toFixed(2));
        peaksMag.push(+pkVal.toFixed(3));
      } else if (pkVal > peaksMag[peaksMag.length - 1]) {
        peaksHz[peaksHz.length - 1] = +fPeak.toFixed(2);
        peaksMag[peaksMag.length - 1] = +pkVal.toFixed(3);
      }
      if (peaksHz.length >= 7) break;
    }
  }

  return { fMin, fStep, magNorm, peaksHz, peaksMag };
}
