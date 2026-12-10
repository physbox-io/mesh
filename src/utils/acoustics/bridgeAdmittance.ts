// ---------------------------------------------------------------------------
// Bake-Time Modal Bridge Admittance Extraction Y_b(ω) for Two-Way String Coupling
// ---------------------------------------------------------------------------
//
// Physics:
//   The mechanical driving-point admittance of a stringed-instrument bridge
//   resting on a coupled soundboard + Helmholtz air cavity is:
//
//     Y_b(ω) = v_b(ω) / F_b(ω) = Σ_{k=1..M} (j ω / m_k) / ((ω_k² - ω²) + j ω ω_k / Q_k)
//
//   At each resonance ω_k, the real conductance peaks at Y_k = Q_k / (m_k ω_k).
//   Coupled to a string of wave impedance Z_0 = sqrt(T μ), the dimensionless
//   modal admittance gain is:
//
//     g_k = Y_k · Z_0
//
//   In the discrete-time digital waveguide (`public/bowedStringProcessor.js`),
//   each mode is realized as a bilinear constant-0-dB-peak bandpass biquad
//   scaled by g_k. Because each biquad satisfies |H_k(e^{jω})|² = g_k Re{H_k(e^{jω})}
//   with Re{H_k} >= 0, the bridge reflection filter R(z) = -1 + 2 Σ H_k(z) obeys
//
//     |R(e^{jω})|² <= 1 - 4 Re{H_eff}(1 - Σ g_k) <= 1   ∀ ω ∈ [0, π]
//
//   whenever Σ g_k < 1. Enforcing Σ g_k <= 0.32 (strictly < 0.35) guarantees
//   unconditional discrete-time passivity and stability while delivering genuine
//   wolf-note mode splitting, frequency pulling, bridge-hill shaping, and
//   shared-bridge sympathetic string excitation.
// ---------------------------------------------------------------------------

import type { VibroAcousticIRResult } from '../solidAcoustics3D';

export const MAX_BRIDGE_ADMITTANCE_MODES = 12;
export const DEFAULT_BRIDGE_ADMITTANCE_MODES = 10;
export const MAX_SINGLE_MODE_ADMITTANCE_GAIN = 0.14;
export const MAX_TOTAL_BRIDGE_ADMITTANCE_GAIN = 0.32;

const DEFAULT_REF_Z0 = 0.25; // kg/s (typical cello/guitar string characteristic impedance)
const MIN_BRIDGE_MODE_HZ = 45;
const MAX_BRIDGE_MODE_HZ = 5500;
const MIN_BRIDGE_MODE_Q = 2.5;
const MAX_BRIDGE_MODE_Q = 45;

export interface BridgeAdmittanceMode {
  /** Resonance center frequency f_k (Hz). */
  freqHz: number;
  /** Modal quality factor Q_k (dimensionless, typically 2.5..45). */
  q: number;
  /** Dimensionless bridge-to-string admittance ratio g_k = Y_k * Z_0, strictly bounded for passivity. */
  admittanceGain: number;
  /** Physical peak driving-point mobility Y_k = Q_k / (m_k * ω_k) in m/(N·s), independent of string Z_0. */
  mobilityMPerNs: number;
}

export interface BridgeAdmittanceProfile {
  /** Cache / IR signature this admittance profile was extracted from. */
  signature: string;
  /** Host resonator body id for shared-bridge sympathetic coupling. */
  bodyId: string;
  /** Baseline Skudrzyk driving-point admittance Y_base (m/(N·s)). */
  baseMobilityMPerNs: number;
  /** Reference string impedance Z_0 (kg/s) used for `modes[k].admittanceGain`. */
  referenceZ0: number;
  /** Extracted top M (up to 12) passive bridge admittance modes, sorted by frequency. */
  modes: BridgeAdmittanceMode[];
  /** Sum of `admittanceGain` across all modes (strictly <= MAX_TOTAL_BRIDGE_ADMITTANCE_GAIN). */
  totalAdmittanceGain: number;
}

export interface BridgeAdmittanceSoundboxHint {
  hostNodeId?: string;
  hasHollowCavity: boolean;
  topPlateThicknessMm: number;
  helmholtzHz: number | null;
  helmholtzQ: number;
  topPlateHz: number;
  bodyModeHz: number;
  radiationGain: number;
}

export interface BridgeAdmittanceExtractOptions {
  /** Host resonator node id (used for shared-bridge sympathetic coupling). */
  bodyId?: string;
  /** Optional analytical soundbox summary (for Skudrzyk mobility calibration & fallback modes). */
  soundbox?: BridgeAdmittanceSoundboxHint | null;
  /** Optional host material properties for Skudrzyk driving-point plate admittance. */
  hostMaterial?: { density: number; modulusGPa: number; qualityQ?: number } | null;
  /** Optional bridge hill resonance frequency (Hz) from 3D bridge solid eigenmodes. */
  bridgeHillHz?: number;
  /** Optional bridge hill prominence (dB). */
  bridgeHillGainDb?: number;
  /** Reference string wave impedance Z_0 = sqrt(T * μ) in kg/s (default 0.25). */
  waveImpedanceZ0?: number;
  /** Bridge mechanical seating coupling factor in [0, 1] (default 1.0). */
  bridgeCoupling?: number;
  /** Maximum number of modes to extract (clamped to [1, 12], default 10). */
  maxModes?: number;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function roundN(v: number, scale: number): number {
  return Math.round(v * scale) / scale;
}

// ---------------------------------------------------------------------------
// In-place Radix-2 Cooley-Tukey FFT (bake-time only, zero external deps)
// ---------------------------------------------------------------------------

function fftRadix2InPlace(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  // Bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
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

  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (-2 * Math.PI) / len;
    const wLenRe = Math.cos(ang);
    const wLenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Skudrzyk Driving-Point Mobility Calibration
// ---------------------------------------------------------------------------

function computeSkudrzykBaseMobility(opts: BridgeAdmittanceExtractOptions): number {
  const sb = opts.soundbox;
  if (sb && !sb.hasHollowCavity) {
    return 0.0018; // Solid unhollowed block: very stiff bridge termination
  }
  const rho = clamp(opts.hostMaterial?.density ?? 450, 80, 9000);
  const E = clamp(opts.hostMaterial?.modulusGPa ?? 9.0, 0.5, 250) * 1e9;
  const cLong = Math.sqrt(E / rho);
  const hTopM = clamp((sb?.topPlateThicknessMm ?? 4.0) / 1000, 0.0015, 0.04);
  // Skudrzyk mean driving-point plate admittance Y_∞ = 1 / (8 sqrt(D ρ h)) ≈ 1 / (2.31 ρ c_L h²)
  const yPlate = 1 / Math.max(25, 2.31 * rho * cLong * hTopM * hTopM);
  const radScale = sb ? clamp(sb.radiationGain, 0.25, 1.8) : 1.0;
  return clamp(yPlate * (0.7 + 0.3 * radScale), 0.0012, 0.045);
}

// ---------------------------------------------------------------------------
// Passivity Enforcement & String-Specific Scaling
// ---------------------------------------------------------------------------

function enforcePassivityBounds(modes: BridgeAdmittanceMode[], maxModes: number): {
  modes: BridgeAdmittanceMode[];
  totalAdmittanceGain: number;
} {
  const valid: BridgeAdmittanceMode[] = [];
  for (let i = 0; i < modes.length; i++) {
    const m = modes[i];
    if (
      !Number.isFinite(m.freqHz) ||
      !Number.isFinite(m.q) ||
      !Number.isFinite(m.admittanceGain) ||
      m.freqHz < MIN_BRIDGE_MODE_HZ ||
      m.freqHz > MAX_BRIDGE_MODE_HZ ||
      m.admittanceGain <= 1e-5
    ) {
      continue;
    }
    valid.push({
      freqHz: roundN(clamp(m.freqHz, MIN_BRIDGE_MODE_HZ, MAX_BRIDGE_MODE_HZ), 100),
      q: roundN(clamp(m.q, MIN_BRIDGE_MODE_Q, MAX_BRIDGE_MODE_Q), 100),
      admittanceGain: clamp(m.admittanceGain, 0.0005, MAX_SINGLE_MODE_ADMITTANCE_GAIN),
      mobilityMPerNs: roundN(Math.max(0, Number.isFinite(m.mobilityMPerNs) ? m.mobilityMPerNs : 0), 100000),
    });
  }

  // Keep strongest modes if exceeding maxModes
  if (valid.length > maxModes) {
    valid.sort((a, b) => b.admittanceGain - a.admittanceGain);
    valid.length = maxModes;
  }

  let total = 0;
  for (let i = 0; i < valid.length; i++) {
    total += valid[i].admittanceGain;
  }

  if (total > MAX_TOTAL_BRIDGE_ADMITTANCE_GAIN && total > 0) {
    const scale = MAX_TOTAL_BRIDGE_ADMITTANCE_GAIN / total;
    total = 0;
    for (let i = 0; i < valid.length; i++) {
      const scaled = roundN(Math.max(0.0005, valid[i].admittanceGain * scale), 100000);
      valid[i].admittanceGain = scaled;
      total += scaled;
    }
  } else {
    total = 0;
    for (let i = 0; i < valid.length; i++) {
      valid[i].admittanceGain = roundN(valid[i].admittanceGain, 100000);
      total += valid[i].admittanceGain;
    }
  }

  // Sort ascending by frequency for deterministic ordering
  valid.sort((a, b) => a.freqHz - b.freqHz);
  return {
    modes: valid,
    totalAdmittanceGain: roundN(total, 100000),
  };
}

/**
 * Scales a cached body-level `BridgeAdmittanceProfile` to a specific string's
 * characteristic wave impedance `Z_0 = sqrt(T * μ)` and `bridgeCoupling` in [0, 1],
 * enforcing strict discrete-time passivity bounds (`Σ g_k <= 0.32`).
 */
export function scaleBridgeModesForString(
  profile: BridgeAdmittanceProfile | null | undefined,
  waveImpedanceZ0: number,
  bridgeCoupling = 1.0,
): BridgeAdmittanceMode[] {
  if (!profile || profile.modes.length === 0) return [];
  const bc = clamp(bridgeCoupling, 0, 1);
  if (bc <= 0.02) return [];
  const z0 = clamp(waveImpedanceZ0, 0.03, 3.0);

  const scaled: BridgeAdmittanceMode[] = profile.modes.map((m) => ({
    freqHz: m.freqHz,
    q: m.q,
    mobilityMPerNs: m.mobilityMPerNs,
    admittanceGain: m.mobilityMPerNs * z0 * bc,
  }));
  return enforcePassivityBounds(scaled, MAX_BRIDGE_ADMITTANCE_MODES).modes;
}

/**
 * Packs `BridgeAdmittanceMode[]` into a compact flat `Float32Array` of triplets
 * `[freqHz, q, admittanceGain, ...]` suitable for zero-overhead AudioWorklet postMessage.
 */
export function packBridgeModes(modes: readonly BridgeAdmittanceMode[]): Float32Array {
  const count = Math.min(MAX_BRIDGE_ADMITTANCE_MODES, modes.length);
  const out = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const m = modes[i];
    out[i * 3] = m.freqHz;
    out[i * 3 + 1] = m.q;
    out[i * 3 + 2] = m.admittanceGain;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Spectral Peak Extraction from Vibro-Acoustic Body IR
// ---------------------------------------------------------------------------

interface RawSpectralPeak {
  freqHz: number;
  q: number;
  mag: number;
  score: number;
}

function extractPeaksFromIr(
  vibroIr: VibroAcousticIRResult,
  maxModes: number,
): RawSpectralPeak[] {
  const sr = Number.isFinite(vibroIr.sampleRate) && vibroIr.sampleRate >= 8000 ? vibroIr.sampleRate : 48000;
  const irL = vibroIr.irLeft ?? vibroIr.ir;
  const irR = vibroIr.irRight;
  if (!irL || irL.length < 32) return [];

  // Choose FFT size (4096..16384) giving ~2.9–11.7 Hz resolution at 48 kHz
  const srcLen = Math.min(irL.length, 16384);
  let nFft = 4096;
  while (nFft < srcLen && nFft < 16384) nFft <<= 1;

  const re = new Float64Array(nFft);
  const im = new Float64Array(nFft);
  const hasStereo = !!irR && irR.length >= srcLen;
  const taperStart = Math.floor(srcLen * 0.92);
  const taperSpan = Math.max(1, srcLen - taperStart);

  let energy = 0;
  for (let i = 0; i < srcLen; i++) {
    let s = hasStereo ? 0.5 * (irL[i] + irR![i]) : irL[i];
    if (!Number.isFinite(s)) s = 0;
    if (i >= taperStart) {
      const t = (i - taperStart) / taperSpan;
      s *= 0.5 * (1 + Math.cos(Math.PI * t));
    }
    re[i] = s;
    energy += s * s;
  }
  if (energy <= 1e-18) return [];

  fftRadix2InPlace(re, im);

  const halfN = nFft >> 1;
  const binHz = sr / nFft;
  const minBin = Math.max(2, Math.floor(MIN_BRIDGE_MODE_HZ / binHz));
  const maxBin = Math.min(halfN - 2, Math.ceil(Math.min(MAX_BRIDGE_MODE_HZ, sr * 0.42) / binHz));
  if (maxBin <= minBin) return [];

  const mag = new Float64Array(maxBin + 2);
  let globalMax = 0;
  for (let k = Math.max(1, minBin - 1); k <= maxBin + 1; k++) {
    const m = Math.hypot(re[k], im[k]);
    mag[k] = m;
    if (k >= minBin && k <= maxBin && m > globalMax) {
      globalMax = m;
    }
  }
  if (globalMax <= 1e-12) return [];

  const noiseFloor = globalMax * 0.012;
  const candidates: RawSpectralPeak[] = [];

  for (let k = minBin; k <= maxBin; k++) {
    const m0 = mag[k];
    if (m0 < noiseFloor) continue;
    if (m0 <= mag[k - 1] || m0 < mag[k + 1]) continue;

    // Log-magnitude parabolic interpolation for sub-bin frequency accuracy
    const lPrev = Math.log(Math.max(1e-18, mag[k - 1]));
    const lCurr = Math.log(Math.max(1e-18, m0));
    const lNext = Math.log(Math.max(1e-18, mag[k + 1]));
    const denom = lPrev - 2 * lCurr + lNext;
    const delta = Math.abs(denom) > 1e-12 ? clamp(0.5 * (lPrev - lNext) / denom, -0.5, 0.5) : 0;
    const freqHz = (k + delta) * binHz;
    if (freqHz < MIN_BRIDGE_MODE_HZ || freqHz > MAX_BRIDGE_MODE_HZ) continue;

    // -3 dB bandwidth estimation (mag = m0 / sqrt(2))
    const halfPower = m0 * 0.7071067811865475;
    let leftHz = -1;
    for (let j = k - 1; j >= Math.max(1, k - 48); j--) {
      if (mag[j] <= halfPower) {
        const frac = (halfPower - mag[j]) / Math.max(1e-18, mag[j + 1] - mag[j]);
        leftHz = (j + clamp(frac, 0, 1)) * binHz;
        break;
      }
      if (j < k - 1 && mag[j] > mag[j + 1]) break; // hit valley before -3 dB
    }
    let rightHz = -1;
    for (let j = k + 1; j <= Math.min(maxBin + 1, k + 48); j++) {
      if (mag[j] <= halfPower) {
        const frac = (halfPower - mag[j]) / Math.max(1e-18, mag[j - 1] - mag[j]);
        rightHz = (j - clamp(frac, 0, 1)) * binHz;
        break;
      }
      if (j > k + 1 && mag[j] > mag[j - 1]) break; // hit valley before -3 dB
    }

    let bwHz: number;
    if (leftHz > 0 && rightHz > 0) {
      bwHz = Math.max(binHz * 0.5, rightHz - leftHz);
    } else if (leftHz > 0) {
      bwHz = Math.max(binHz * 0.5, 2 * (freqHz - leftHz));
    } else if (rightHz > 0) {
      bwHz = Math.max(binHz * 0.5, 2 * (rightHz - freqHz));
    } else {
      // Fallback width when closely packed peaks prevent -3 dB crossing
      bwHz = Math.max(binHz * 1.5, freqHz / 12);
    }
    const q = clamp(freqHz / Math.max(1e-3, bwHz), MIN_BRIDGE_MODE_Q, MAX_BRIDGE_MODE_Q);

    // Weight low/mid mechanical body modes (A0, T1/B1-, B1+) and bridge hill naturally
    const freqWeight = 1 / Math.sqrt(1 + Math.pow(freqHz / 1600, 2));
    const score = m0 * freqWeight;
    candidates.push({ freqHz, q, mag: m0, score });
  }

  // Sort by prominence score and deduplicate nearby peaks
  candidates.sort((a, b) => b.score - a.score);
  const selected: RawSpectralPeak[] = [];
  for (let i = 0; i < candidates.length && selected.length < maxModes; i++) {
    const c = candidates[i];
    const minSepHz = Math.max(12, c.freqHz * 0.045);
    let tooClose = false;
    for (let j = 0; j < selected.length; j++) {
      if (Math.abs(selected[j].freqHz - c.freqHz) < minSepHz) {
        tooClose = true;
        break;
      }
    }
    if (!tooClose) {
      selected.push(c);
    }
  }
  return selected;
}

// ---------------------------------------------------------------------------
// Analytical Soundbox Fallback (when no FDTD IR is available)
// ---------------------------------------------------------------------------

function buildAnalyticalFallbackModes(
  opts: BridgeAdmittanceExtractOptions,
  baseMobility: number,
  z0: number,
  bc: number,
  maxModes: number,
): BridgeAdmittanceMode[] {
  const sb = opts.soundbox;
  if (!sb) return [];

  const raw: BridgeAdmittanceMode[] = [];
  const pushMode = (freqHz: number, q: number, relWeight: number) => {
    if (!Number.isFinite(freqHz) || freqHz < MIN_BRIDGE_MODE_HZ || freqHz > MAX_BRIDGE_MODE_HZ) return;
    const mobility = baseMobility * 3.2 * relWeight;
    raw.push({
      freqHz,
      q: clamp(q, MIN_BRIDGE_MODE_Q, MAX_BRIDGE_MODE_Q),
      mobilityMPerNs: mobility,
      admittanceGain: mobility * z0 * bc,
    });
  };

  // A0 Helmholtz air cavity resonance
  if (sb.helmholtzHz !== null) {
    pushMode(sb.helmholtzHz, clamp(sb.helmholtzQ * 1.1, 4, 24), 0.92);
  }
  // B1- / T1 main top-plate dipole mode (primary wolf-note candidate!)
  pushMode(sb.topPlateHz, sb.hasHollowCavity ? 16 : 10, 1.0);
  // B1+ / secondary body plate resonance
  pushMode(sb.bodyModeHz, sb.hasHollowCavity ? 14 : 9, 0.72);
  // Upper plate modes (2,1), (1,2), (2,2), (3,1)
  pushMode(sb.topPlateHz * 1.92, 13, 0.48);
  pushMode(sb.bodyModeHz * 1.68, 12, 0.36);
  pushMode(sb.topPlateHz * 2.85, 11, 0.28);
  pushMode(sb.bodyModeHz * 2.45, 10, 0.22);
  // Standing bridge hill formant
  if (opts.bridgeHillHz && opts.bridgeHillHz >= 350) {
    const hillBoost = opts.bridgeHillGainDb ? clamp(0.25 + opts.bridgeHillGainDb * 0.08, 0.25, 0.70) : 0.38;
    pushMode(opts.bridgeHillHz, 5.5, hillBoost);
  }

  return enforcePassivityBounds(raw, maxModes).modes;
}

// ---------------------------------------------------------------------------
// Cached Public Entry Point
// ---------------------------------------------------------------------------

const MAX_BRIDGE_ADMITTANCE_CACHE = 128;
const bridgeAdmittanceCache = new Map<string, BridgeAdmittanceProfile>();

function buildCacheKey(
  vibroIr: VibroAcousticIRResult | null | undefined,
  opts: BridgeAdmittanceExtractOptions,
  maxModes: number,
): string {
  const irSig = vibroIr?.signature ?? 'no-ir';
  const sb = opts.soundbox;
  const sbSig = sb
    ? `${sb.hasHollowCavity ? 1 : 0}:${sb.topPlateThicknessMm}:${sb.helmholtzHz ?? ''}:${sb.topPlateHz}:${sb.bodyModeHz}:${sb.radiationGain}`
    : 'no-sb';
  const matSig = opts.hostMaterial
    ? `${Math.round(opts.hostMaterial.density)}:${opts.hostMaterial.modulusGPa}`
    : 'no-mat';
  const hillSig = `${opts.bridgeHillHz ?? ''}:${opts.bridgeHillGainDb ?? ''}`;
  const z0Sig = roundN(opts.waveImpedanceZ0 ?? DEFAULT_REF_Z0, 1000);
  const bcSig = roundN(opts.bridgeCoupling ?? 1.0, 1000);
  return `${irSig}|${opts.bodyId ?? ''}|${sbSig}|${matSig}|${hillSig}|${z0Sig}|${bcSig}|${maxModes}`;
}

/** Clears the bake-time bridge admittance cache (useful in tests). */
export function clearBridgeAdmittanceCache(): void {
  bridgeAdmittanceCache.clear();
}

/**
 * Extracts a compact, strictly passive modal mechanical bridge admittance
 * `Y_b(ω)` (top M = 8–12 dominant body/air resonances at the bridge point)
 * from a soundbox `VibroAcousticIRResult` (or analytical soundbox fallback).
 *
 * Results are cached per geometry/IR signature so real-time voice setup is instant.
 */
export function extractBridgeAdmittance(
  vibroIr: VibroAcousticIRResult | null | undefined,
  opts: BridgeAdmittanceExtractOptions = {},
): BridgeAdmittanceProfile {
  const maxModes = Math.round(clamp(opts.maxModes ?? DEFAULT_BRIDGE_ADMITTANCE_MODES, 1, MAX_BRIDGE_ADMITTANCE_MODES));
  const z0 = clamp(opts.waveImpedanceZ0 ?? DEFAULT_REF_Z0, 0.03, 3.0);
  const bc = clamp(opts.bridgeCoupling ?? 1.0, 0, 1);
  const bodyId = opts.bodyId ?? opts.soundbox?.hostNodeId ?? '';

  const cacheKey = buildCacheKey(vibroIr, opts, maxModes);
  const cached = bridgeAdmittanceCache.get(cacheKey);
  if (cached) {
    bridgeAdmittanceCache.delete(cacheKey);
    bridgeAdmittanceCache.set(cacheKey, cached);
    return cached;
  }

  const baseMobility = computeSkudrzykBaseMobility(opts);
  let modes: BridgeAdmittanceMode[] = [];

  if (bc > 0.02) {
    const peaks = vibroIr ? extractPeaksFromIr(vibroIr, maxModes) : [];
    if (peaks.length > 0) {
      let maxMag = 0;
      for (let i = 0; i < peaks.length; i++) {
        if (peaks[i].mag > maxMag) maxMag = peaks[i].mag;
      }
      const invMaxMag = maxMag > 1e-12 ? 1 / maxMag : 1;

      const rawModes: BridgeAdmittanceMode[] = peaks.map((p) => {
        const normAmp = p.mag * invMaxMag; // in (0, 1]
        // Resonant modal peak mobility scales above Skudrzyk mean admittance with Q^0.35
        const qFactor = Math.pow(clamp(p.q, 2.5, 45) / 10, 0.35);
        const mobility = baseMobility * 3.4 * normAmp * qFactor;
        return {
          freqHz: p.freqHz,
          q: p.q,
          mobilityMPerNs: mobility,
          admittanceGain: mobility * z0 * bc,
        };
      });

      // If a standing 3D bridge hill was solved and isn't already represented near bridgeHillHz, include it
      if (opts.bridgeHillHz && opts.bridgeHillHz >= 350 && (opts.bridgeHillGainDb ?? 0) > 0.5) {
        const hasHill = rawModes.some((m) => Math.abs(m.freqHz - opts.bridgeHillHz!) < opts.bridgeHillHz! * 0.12);
        if (!hasHill && rawModes.length < maxModes) {
          const hillMobility = baseMobility * clamp(0.9 + (opts.bridgeHillGainDb ?? 0) * 0.25, 0.9, 2.4);
          rawModes.push({
            freqHz: opts.bridgeHillHz,
            q: 5.5,
            mobilityMPerNs: hillMobility,
            admittanceGain: hillMobility * z0 * bc,
          });
        }
      }

      modes = rawModes;
    } else if (opts.soundbox) {
      modes = buildAnalyticalFallbackModes(opts, baseMobility, z0, bc, maxModes);
    }
  }

  const bounded = enforcePassivityBounds(modes, maxModes);
  const profile: BridgeAdmittanceProfile = {
    signature: vibroIr?.signature ?? cacheKey,
    bodyId,
    baseMobilityMPerNs: roundN(baseMobility, 100000),
    referenceZ0: roundN(z0, 10000),
    modes: bounded.modes,
    totalAdmittanceGain: bounded.totalAdmittanceGain,
  };

  if (bridgeAdmittanceCache.size >= MAX_BRIDGE_ADMITTANCE_CACHE) {
    const oldest = bridgeAdmittanceCache.keys().next().value;
    if (oldest !== undefined) bridgeAdmittanceCache.delete(oldest);
  }
  bridgeAdmittanceCache.set(cacheKey, profile);
  return profile;
}
