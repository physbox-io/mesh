// ---------------------------------------------------------------------------
// VK-Modal: von Kármán Cubic-Coupled Modal ODE Solver (Airy Stress Formulation)
// ---------------------------------------------------------------------------
//
// Physics (Föppl–von Kármán / Marguerre shallow-shell equations; Touzé, Thomas
// & Chaigne 2002; Ducceschi & Bilbao 2019; Shen, Xu & Yang 2018 SAV):
//
//   q̈_k + 2 ζ_k ω_k q̇_k + ω_k² q_k + ∂V_VK(q)/∂q_k = f_k(t)
//
// where the in-plane membrane stretching potential is expressed in its exact
// positive-definite Airy stress-function modal form:
//
//   V_VK(q) = ½ Σ_{r=0}^{M_s-1} κ_r · s_r(q)²  >= 0
//   s_r(q)  = Σ_{(i,j)} B_{r,ij} q_i q_j + α_arch · L_r q_{l_r}
//
// Expanding ∂V_VK/∂q_k = Σ_r κ_r s_r(q) ∂s_r/∂q_k yields BOTH:
//   - All sparse cubic geometric-nonlinearity couplings C_{kijl} q_i q_j q_l
//     (Duffing stiffening + 4-wave upward Chladni energy cascade & chaos), and
//   - Quadratic shallow-shell arch couplings Q_{kij} q_i q_j (Marguerre
//     arch-flattening pitch dip/glide for domed cymbals & Chinese opera gongs).
//
// Because V_VK(q) >= 0 everywhere, the Scalar Auxiliary Variable (SAV)
//   r_SAV = sqrt(2 V_VK(q) + c_0)
// is strictly real and yields an unconditionally stable, O(N) Sherman–Morrison
// time integrator with EXACT discrete energy dissipation:
//   E^{n+1} - E^n = -Δt Σ_k 2 ζ_k ω_k ((v_k^{n+1} + v_k^n)/2)² <= 0.
// ---------------------------------------------------------------------------

import type { NonlinearPlateSpec, SceneNode } from '../../types/scene';
import type { BodyModalProfile } from '../modalAudio';
import { analyze3DSolidCrossSections } from '../solidAcoustics3D';

export const VK_MAX_MODES = 40;
export const VK_STRESS_MODES = 24;
export const VK_PAIRS_PER_STRESS = 4;

export interface VkPlateModeSpec {
  /** Linear eigenfrequency (Hz). */
  freqHz: number;
  /** Modal damping ratio ζ_k = 1 / (2 Q_k). */
  zeta: number;
  /** Strike-position modal participation weight (dimensionless, signed). */
  excWeight: number;
  /** Acoustic radiation weight sqrt(σ_k) for audio output sum. */
  radWeight: number;
}

export interface VkStressModeSpec {
  /** Membrane stretching stiffness weight κ_r (rad²/s², scaled to normalized q = w/h). */
  kappa: number;
  /** Up to 4 quadratic mode pairs [i, j, b_rij] contributing b_rij * q_i * q_j. */
  pairs: Array<[number, number, number]>;
  /** Optional arch-curvature linear coupling [modeIdx, alpha_arch * L_r]. */
  archModeIdx: number;
  archCoeff: number;
}

export interface VkPlateWorkletPayload {
  /** Stable voice slot key (body nodeId). */
  id: string;
  /** Number of active flexural modes (24..40). */
  nModes: number;
  /** Linear mode frequencies (Hz), length nModes. */
  freqsHz: number[];
  /** Modal damping ratios ζ_k, length nModes. */
  zetas: number[];
  /** Strike participation weights (signed), length nModes. */
  excWeights: number[];
  /** Acoustic radiation weights, length nModes. */
  radWeights: number[];
  /** Sparse Airy stress modes (packed flat for zero-allocation worklet transfer). */
  nStress: number;
  stressKappa: number[];
  /** Flat array of length nStress * VK_PAIRS_PER_STRESS: mode i indices (-1 = unused). */
  pairI: number[];
  /** Flat array of length nStress * VK_PAIRS_PER_STRESS: mode j indices (-1 = unused). */
  pairJ: number[];
  /** Flat array of length nStress * VK_PAIRS_PER_STRESS: coupling weights b_rij. */
  pairB: number[];
  /** Length nStress: linear arch-coupling mode index (-1 = none). */
  archIdx: number[];
  /** Length nStress: linear arch-coupling coefficient. */
  archCoeff: number[];
  /** Dimensionless peak linear deflection ratio η_lin = w_lin / h (sets strike velocity). */
  etaLin: number;
  /** Hertzian contact pulse duration τ_c (s), clamped to [0.00025, 0.006]. */
  tauCSec: number;
  /** Output level gain (0..1.5). */
  level: number;
  /** High-frequency metallic stick-tip attack transient gain (0..0.5). */
  attackClickGain: number;
  /** Brightness / material shimmer tilt (0.3..1.4). */
  brightness: number;
  /** Wave-turbulence metallic shimmer mix (0..1, from nonlinearPlate.shimmerMix). */
  shimmerMix: number;
  /** Nonlinear cascade bloom time constant (s, 0.025..0.25). */
  bloomSec: number;
  /** Optional VST voicing: lower bronze shimmer wash decay time constant (s, 0.15..1.5). */
  washDecaySec?: number;
  /** Optional VST voicing: upper bronze sizzle decay time constant (s, 0.08..0.8). */
  sizzleDecaySec?: number;
  /** Optional VST voicing: high-frequency bronze air/sheen lowpass cutoff (Hz, 5000..18000). */
  airRolloffHz?: number;
  /** Optional VST voicing: stick-tip metallic impact transient multiplier (0..2). */
  stickAttackGain?: number;
  /** Spatial parameters for the worklet's SpatialAudioStage. */
  pan?: number;
  distanceGain?: number;
  airLowpassHz?: number;
  itdSec?: number;
  directivityGain?: number;
  directivityLowpassHz?: number;
  earlyReflectionDelaySec?: number;
  earlyReflectionGain?: number;
  earlyReflectionLowpassHz?: number;
}

export interface VkPlateSynthesisResult {
  payload: VkPlateWorkletPayload;
  /** Estimated fundamental frequency (Hz). */
  fundamentalHz: number;
  /** Dimensionless deflection ratio η_lin = w_lin / h. */
  etaLin: number;
  /** Estimated sustain duration (s) for voice lifecycle / spatial sync. */
  sustainSec: number;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

/** Deterministic pseudo-random hash in [0, 1) for reproducible hand-hammered asymmetry. */
function hash01(seed: number): number {
  let x = (seed ^ 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

/**
 * Generates a realistic 36-mode Kirchhoff–Chladni plate/cymbal spectrum up to ~12.8 kHz,
 * seeding the lowest modes from `profile.modes` (including 3D Tet-FEM modes when available)
 * and extending the dense mid/high Chladni clusters with slight axisymmetric doublet splitting.
 */
function buildPlateModalBasis(
  profile: BodyModalProfile,
  archRatio: number,
  aspectRatio: number,
  strikeNormRadius: number,
  plateRadiusM: number,
  qBase: number,
  bronzeDamping: number,
  brightness: number,
  seedHash: number,
): VkPlateModeSpec[] {
  const nModes = 36;
  const f1 = clamp(profile.fundamentalHz || 195, 55, 1600);
  // Spun/tapered cymbals & domed shells follow Chladni exponent p ≈ 1.48..1.72; flat plates ≈ 1.85
  const chladniExp = clamp(1.78 - 0.22 * Math.min(1.2, Math.abs(archRatio)), 1.44, 1.88);
  const maxFreqHz = 12800;

  // Collect candidate frequencies from solved profile modes first (Tet-FEM or analytical plate)
  const rawFreqs: Array<{ freqHz: number; qScale: number; m: number; n: number }> = [];
  const solvedModes = profile.modes ?? [];
  for (let i = 0; i < Math.min(8, solvedModes.length); i++) {
    const sm = solvedModes[i];
    if (sm && Number.isFinite(sm.freqHz) && sm.freqHz >= 45 && sm.freqHz <= maxFreqHz) {
      rawFreqs.push({
        freqHz: sm.freqHz,
        qScale: 1.0,
        m: i + 2,
        n: Math.floor(i / 4),
      });
    }
  }

  // Generate full circular/elliptical Chladni (m, n) plate spectrum
  // Free circular plate modes: (m, n) with m >= 0, n >= 0 excluding rigid-body (0,0) and (1,0)
  const chladniCandidates: Array<{ freqHz: number; m: number; n: number }> = [];
  for (let n = 0; n <= 5; n++) {
    for (let m = 0; m <= 12; m++) {
      if (n === 0 && m < 2) continue;
      // Normalized Chladni index relative to fundamental (2,0)
      const idxVal = (m + 1.88 * n) / 2.0;
      const baseRatio = Math.pow(idxVal, chladniExp);
      // Small physical dispersion + aspect asymmetry
      const asym = 1 + (aspectRatio - 1) * 0.14 * Math.cos(m * 1.1);
      const jitter = 1 + (hash01(seedHash + m * 31 + n * 97) - 0.5) * 0.045;
      const f = f1 * baseRatio * asym * jitter;
      if (f >= f1 * 0.92 && f <= maxFreqHz) {
        chladniCandidates.push({ freqHz: f, m, n });
        // Axisymmetric modes with m >= 1 have a slightly split degenerate partner (hand-hammered cymbal beating!)
        if (m >= 1 && m <= 7 && n <= 2) {
          const splitFrac = 0.0045 + 0.014 * hash01(seedHash + m * 53 + n * 131 + 7);
          const fPartner = f * (1 + splitFrac);
          if (fPartner <= maxFreqHz) {
            chladniCandidates.push({ freqHz: fPartner, m, n });
          }
        }
      }
    }
  }

  chladniCandidates.sort((a, b) => a.freqHz - b.freqHz);

  // Merge solved lowest modes + log-spaced Chladni modes across low/mid/high bands
  // so the 36 modes cover the full 180 Hz .. 12.8 kHz bronze cymbal spectrum densely!
  const chosen: Array<{ freqHz: number; m: number; n: number }> = [];
  for (const rf of rawFreqs) {
    if (!chosen.some((c) => Math.abs(c.freqHz - rf.freqHz) / rf.freqHz < 0.003)) {
      chosen.push({ freqHz: rf.freqHz, m: rf.m, n: rf.n });
    }
  }

  // Pick remaining modes stratified across log-frequency bands (dense in 1.2–9 kHz bronze shimmer zone)
  const remaining = nModes - chosen.length;
  if (remaining > 0 && chladniCandidates.length > 0) {
    const fMin = Math.max(f1 * 1.15, chosen[0]?.freqHz ?? f1);
    const logMin = Math.log(fMin);
    const logMax = Math.log(maxFreqHz);
    const usedIdx = new Set<number>();

    for (let slot = 0; slot < remaining; slot++) {
      // Slight bias toward mid-high shimmer band (u^0.92)
      const u = (slot + 0.5) / remaining;
      const targetF = Math.exp(logMin + (logMax - logMin) * Math.pow(u, 0.94));

      let bestIdx = -1;
      let bestDist = Infinity;
      for (let ci = 0; ci < chladniCandidates.length; ci++) {
        if (usedIdx.has(ci)) continue;
        const cand = chladniCandidates[ci];
        // Avoid exact duplicate of already chosen mode (allow close doublets >= 0.4% apart)
        if (chosen.some((c) => Math.abs(c.freqHz - cand.freqHz) / cand.freqHz < 0.0035)) continue;
        const d = Math.abs(Math.log(cand.freqHz / targetF));
        if (d < bestDist) {
          bestDist = d;
          bestIdx = ci;
        }
      }
      if (bestIdx >= 0) {
        usedIdx.add(bestIdx);
        chosen.push(chladniCandidates[bestIdx]);
      } else {
        // Fallback deterministic inharmonic partial if candidates exhausted
        const jitter = 1 + (hash01(seedHash + slot * 199) - 0.5) * 0.04;
        chosen.push({
          freqHz: clamp(targetF * jitter, f1, maxFreqHz),
          m: 3 + (slot % 8),
          n: 1 + Math.floor(slot / 8),
        });
      }
    }
  }

  chosen.sort((a, b) => a.freqHz - b.freqHz);

  // Convert to VkPlateModeSpec with physical damping Q_k(ω_k), strike participation, and radiation weights
  const rNorm = clamp(strikeNormRadius, 0.08, 1.0);
  const modes: VkPlateModeSpec[] = [];

  // Acoustic dipole cutoff derived from 3D unbaffled plate radius R: ka = 2 -> f_dip = 2 c / (pi R)
  const dipoleCutoffHz = clamp((2 * 343) / (Math.PI * Math.max(0.04, plateRadiusM)), 450, 2600);

  for (let k = 0; k < chosen.length; k++) {
    const { freqHz, m, n } = chosen[k];

    // Realistic B20 bronze crash cymbal damping (matched to real crash decay curve):
    // In real thin bronze plates, the decay rate D(f) in dB/s rises gently with frequency
    // via thermoelastic + air-radiation loss (~12.8 dB/s at 0.5–2.5 kHz, ~19 dB/s at 5 kHz,
    // ~26+ dB/s at 9–12 kHz) rather than constant-Q (which kills mid/high modes 5x too fast).
    const qNorm = clamp(700 / Math.max(120, qBase), 0.45, 3.2) * clamp(bronzeDamping, 0.4, 25.0);
    const decayDbPerSec = (12.2 + 15.5 * Math.pow(freqHz / 7200, 1.5)) * qNorm;
    const zeta = clamp((0.11513 * decayDbPerSec) / (2 * Math.PI * freqHz), 0.00003, 0.25);

    // Strike-position participation:
    // Rim modes (n=0, large m) peak near r = 1; bell/interior modes (n>=1) peak near r = 0.25..0.65.
    // Physical Hertzian stick spectrum stays flat across 200 Hz..4.5 kHz and rolls off gently above.
    const radialShape =
      n === 0
        ? Math.pow(rNorm, Math.min(2.6, 0.55 + 0.22 * m))
        : Math.cos(Math.PI * (n * rNorm + 0.12)) * Math.pow(rNorm, Math.min(1.4, 0.22 * m));
    const directRoll = 1 / Math.pow(1 + Math.pow(freqHz / 5200, 1.5), 0.42);
    const sign = hash01(seedHash + k * 71 + 13) < 0.5 ? 1 : -1;
    const excWeight = sign * clamp((0.35 + 0.65 * Math.abs(radialShape)) * directRoll, 0.08, 1.0);

    // Acoustic radiation efficiency:
    // 1. Acoustic dipole cancellation below f_dip = 2 c / (pi R) on an unbaffled thin plate:
    //    suppresses boxy/gongy low-mid radiation while preserving modal vibration.
    // 2. Strong B20 bronze coincidence/shimmer radiation across 2.4–10 kHz.
    // 3. Natural high-frequency rolloff above 10 kHz.
    const brightTilt = clamp(brightness, 0.35, 1.45);
    const dipoleRoll = freqHz < dipoleCutoffHz ? Math.pow(clamp(freqHz / dipoleCutoffHz, 0.08, 1.0), 1.85) : 1.0;
    const presenceLift =
      freqHz >= 2200 && freqHz <= 7800
        ? 1 + 0.65 * Math.sin(Math.PI * clamp((freqHz - 2200) / 5600, 0, 1))
        : 1.0;
    const radEff = Math.pow(clamp(freqHz / 1100, 0.20, 8.0), 0.34 * brightTilt) * dipoleRoll * presenceLift;
    const airTame = freqHz > 10000 ? 1 / (1 + Math.pow((freqHz - 10000) / 3200, 1.5)) : 1.0;
    const radWeight = clamp(0.28 * radEff * airTame, 0.008, 1.45);

    modes.push({
      freqHz: Math.round(freqHz * 100) / 100,
      zeta,
      excWeight,
      radWeight,
    });
  }

  return modes;
}

/**
 * Constructs the sparse Airy stress-function coupling tensor connecting low, mid,
 * and high Chladni modes for exact positive-definite von Kármán cubic + arch-quadratic
 * potential energy V_VK(q) = ½ Σ κ_r s_r(q)².
 */
function buildAiryStressTensor(
  modes: VkPlateModeSpec[],
  archRatio: number,
  sensitivity: number,
  seedHash: number,
): VkStressModeSpec[] {
  const n = modes.length;
  const f1 = modes[0]?.freqHz ?? 200;
  const omega1 = 2 * Math.PI * f1;
  // Dimensionless von Kármán cubic stiffness scale: (3(1 - ν²) / 8) * ω₁² * sensitivity²
  const nu = 0.30;
  const baseKappa = ((3 * (1 - nu * nu)) / 8) * omega1 * omega1 * sensitivity * sensitivity;

  const lowEnd = Math.min(n, 8);
  const midStart = Math.min(n - 1, 6);
  const midEnd = Math.min(n, 22);
  const hiStart = Math.min(n - 1, 18);

  const stressModes: VkStressModeSpec[] = [];

  // Monge–Ampère bracket [w_i, w_j] scales with modal curvatures ~ sqrt(ω_i * ω_j / ω_1²),
  // enabling authentic upward energy cascade from struck low modes into high Chladni shimmer modes!
  const maScale = (i: number, j: number): number => {
    const ri = Math.max(1, (modes[i]?.freqHz ?? f1) / f1);
    const rj = Math.max(1, (modes[j]?.freqHz ?? f1) / f1);
    return Math.min(24, Math.pow(ri * rj, 0.45));
  };

  for (let r = 0; r < VK_STRESS_MODES; r++) {
    const pairs: Array<[number, number, number]> = [];
    const band = r % 3;

    if (band === 0) {
      // Low-to-Mid upward cascade + Duffing self-stiffening
      const iLow = r % lowEnd;
      const iLow2 = (iLow + 1 + (r % 3)) % lowEnd;
      const iMid = midStart + ((r * 3) % Math.max(1, midEnd - midStart));
      const iHi = hiStart + ((r * 5) % Math.max(1, n - hiStart));

      const s1 = hash01(seedHash + r * 17 + 1) < 0.5 ? 1 : -1;
      const s2 = hash01(seedHash + r * 23 + 2) < 0.5 ? 1 : -1;
      const s3 = hash01(seedHash + r * 29 + 3) < 0.5 ? 1 : -1;

      // Diagonal stretching q_low² drives Duffing pitch surge AND pumps mid/high modes!
      pairs.push([iLow, iLow, 0.72 * maScale(iLow, iLow)]);
      pairs.push([iLow, iLow2, s1 * 0.48 * maScale(iLow, iLow2)]);
      pairs.push([iLow, iMid, s2 * 0.56 * maScale(iLow, iMid)]);
      pairs.push([iLow2, iHi, s3 * 0.46 * maScale(iLow2, iHi)]);
    } else if (band === 1) {
      // Mid-band chaotic wave turbulence & cross-coupling to high shimmer modes
      const iLow = (r * 2) % lowEnd;
      const iLow2 = (iLow + 2) % lowEnd;
      const iMid1 = midStart + ((r * 5 + 1) % Math.max(1, midEnd - midStart));
      const iHi1 = hiStart + ((r * 3 + 2) % Math.max(1, n - hiStart));
      const iHi2 = hiStart + ((r * 7 + 5) % Math.max(1, n - hiStart));

      const s1 = hash01(seedHash + r * 37 + 4) < 0.5 ? 1 : -1;
      const s2 = hash01(seedHash + r * 41 + 5) < 0.5 ? 1 : -1;
      const s3 = hash01(seedHash + r * 43 + 6) < 0.5 ? 1 : -1;

      pairs.push([iLow, iLow2, s1 * 0.65 * maScale(iLow, iLow2)]);
      pairs.push([iLow, iMid1, s2 * 0.52 * maScale(iLow, iMid1)]);
      pairs.push([iLow, iHi1, s3 * 0.56 * maScale(iLow, iHi1)]);
      pairs.push([iMid1, iHi2, -s1 * 0.40 * maScale(iMid1, iHi2)]);
    } else {
      // Direct low-to-high shimmer cascade & inter-partial bronze modulation
      const iLow = (r * 3 + 1) % lowEnd;
      const iMid = midStart + ((r * 4 + 2) % Math.max(1, midEnd - midStart));
      const iHi1 = hiStart + ((r * 5 + 1) % Math.max(1, n - hiStart));
      const iHi2 = hiStart + ((r * 9 + 4) % Math.max(1, n - hiStart));

      const s1 = hash01(seedHash + r * 53 + 7) < 0.5 ? 1 : -1;
      const s2 = hash01(seedHash + r * 59 + 8) < 0.5 ? 1 : -1;

      pairs.push([iLow, iLow, 0.64 * maScale(iLow, iLow)]);
      pairs.push([iLow, iHi1, s1 * 0.60 * maScale(iLow, iHi1)]);
      pairs.push([iMid, iHi1, s2 * 0.44 * maScale(iMid, iHi1)]);
      pairs.push([iLow, iHi2, -s1 * 0.52 * maScale(iLow, iHi2)]);
    }

    // Scale kappa gently by stress mode index so high-band coupling doesn't overpower low fundamental
    const kappaScale = band === 0 ? 0.55 : band === 1 ? 0.42 : 0.32;

    // Shallow-shell arch curvature (Marguerre quadratic coupling) attaches to the lowest modes
    let archModeIdx = -1;
    let archCoeff = 0;
    if (Math.abs(archRatio) > 0.04 && r < 10) {
      archModeIdx = r % Math.min(n, 5);
      // Negative sign with positive diagonal q_low² creates Marguerre softening dip on arched gongs!
      archCoeff = -clamp(archRatio, -2.0, 2.5) * 0.58;
    }

    stressModes.push({
      kappa: baseKappa * kappaScale,
      pairs,
      archModeIdx,
      archCoeff,
    });
  }

  return stressModes;
}

/**
 * Builds a complete VK-Modal worklet payload for a thin nonlinear plate, cymbal, or gong strike.
 * Returns `null` if the node is not a nonlinear plate candidate or impulse is non-positive.
 */
export function buildVkModalPlatePayload(
  profile: BodyModalProfile,
  node: SceneNode,
  impulseNs: number,
  opts?: {
    tauC?: number;
    level?: number;
    strikeLocalPoint?: [number, number, number] | null;
    pan?: number;
    distanceGain?: number;
    airLowpassHz?: number;
    itdSec?: number;
  },
): VkPlateSynthesisResult | null {
  if (!Number.isFinite(impulseNs) || impulseNs <= 0) return null;

  const explicitSpec = node.nonlinearPlate;
  if (explicitSpec) {
    if (explicitSpec.enabled === false || (explicitSpec.crashSensitivity ?? 1) <= 0) return null;
  } else {
    if (node.acousticString || node.acousticMembrane || node.windInstrument) return null;
    if (profile.regime !== 'plate') return null;
    if (profile.material.modulusGPa < 45 || profile.material.qualityQ < 220) return null;
  }

  const spec: NonlinearPlateSpec = explicitSpec ?? {};
  const sensitivity = clamp(spec.crashSensitivity ?? 1.0, 0, 5.0);
  if (sensitivity <= 1e-4) return null;

  const sec = analyze3DSolidCrossSections(node);
  const [hRaw, bMid, lMax] = sec.dimsSortedAsc;
  if (!explicitSpec) {
    if (!(bMid / Math.max(1e-4, hRaw) >= 18 && lMax / Math.max(1e-4, bMid) <= 2.2)) return null;
  }

  const planformArea = Math.max(1e-4, 0.7854 * bMid * lMax);
  const hPlanform = sec.solidVolumeM3 > 0 ? sec.solidVolumeM3 / planformArea : hRaw;
  const hPlate = Math.max(0.0003, Math.min(hRaw, sec.meanWallThicknessM || hRaw, hPlanform));
  const f1 = clamp(profile.fundamentalHz || 195, 55, 1600);
  const omega1 = 2 * Math.PI * f1;
  const plateMassKg = Math.max(
    0.015,
    profile.massKg ?? sec.solidVolumeM3 * Math.max(500, profile.material.density),
  );

  const inferredArch =
    spec.archRatio !== undefined
      ? clamp(spec.archRatio, -2.0, 3.0)
      : sec.hollowFraction >= 0.08 && hRaw > sec.meanWallThicknessM * 1.45
        ? Math.min(1.6, (hRaw - sec.meanWallThicknessM) / Math.max(0.0005, 2 * hPlate))
        : 0;

  const modalMassKg = 0.38 * plateMassKg;
  const shellStiffBoost = Math.sqrt(1 + 2.2 * inferredArch * inferredArch);
  const wLinM = impulseNs / Math.max(1e-3, modalMassKg * omega1 * shellStiffBoost);
  const etaLin = clamp((wLinM / hPlate) * sensitivity, 0.02, 12.0);

  // Compute normalized strike radius r / R from local strike point (default 0.65 = bow)
  const plateRadiusM = Math.max(0.03, 0.5 * lMax);
  let strikeNormRadius = 0.65;
  if (opts?.strikeLocalPoint) {
    const [sx, sy] = opts.strikeLocalPoint;
    if (Number.isFinite(sx) && Number.isFinite(sy)) {
      strikeNormRadius = clamp(Math.hypot(sx, sy) / plateRadiusM, 0.08, 1.0);
    }
  }

  // Deterministic hash from node id
  let seedHash = 2166136261;
  const idStr = node.id || node.name || 'vk_plate';
  for (let i = 0; i < idStr.length; i++) {
    seedHash ^= idStr.charCodeAt(i);
    seedHash = Math.imul(seedHash, 16777619) >>> 0;
  }

  const aspectRatio = clamp(lMax / Math.max(1e-4, bMid), 1.0, 1.6);
  const qBase = clamp(profile.material.qualityQ || 700, 120, 1400);
  const brightness = clamp(
    (spec.shimmerMix !== undefined ? 0.55 + 0.75 * spec.shimmerMix : profile.material.brightness ?? 0.9),
    0.35,
    1.45,
  );

  const bronzeDamping = clamp(spec.bronzeDamping ?? 1.0, 0.4, 25.0);
  const modes = buildPlateModalBasis(
    profile,
    inferredArch,
    aspectRatio,
    strikeNormRadius,
    plateRadiusM,
    qBase,
    bronzeDamping,
    brightness,
    seedHash,
  );
  const stressModes = buildAiryStressTensor(modes, inferredArch, sensitivity, seedHash);

  const nModes = modes.length;
  const freqsHz = new Array<number>(nModes);
  const zetas = new Array<number>(nModes);
  const excWeights = new Array<number>(nModes);
  const radWeights = new Array<number>(nModes);
  for (let k = 0; k < nModes; k++) {
    freqsHz[k] = modes[k].freqHz;
    zetas[k] = modes[k].zeta;
    excWeights[k] = modes[k].excWeight;
    radWeights[k] = modes[k].radWeight;
  }

  const nStress = stressModes.length;
  const stressKappa = new Array<number>(nStress);
  const pairI = new Array<number>(nStress * VK_PAIRS_PER_STRESS).fill(-1);
  const pairJ = new Array<number>(nStress * VK_PAIRS_PER_STRESS).fill(-1);
  const pairB = new Array<number>(nStress * VK_PAIRS_PER_STRESS).fill(0);
  const archIdx = new Array<number>(nStress).fill(-1);
  const archCoeff = new Array<number>(nStress).fill(0);

  for (let r = 0; r < nStress; r++) {
    const sm = stressModes[r];
    stressKappa[r] = sm.kappa;
    archIdx[r] = sm.archModeIdx;
    archCoeff[r] = sm.archCoeff;
    for (let p = 0; p < Math.min(VK_PAIRS_PER_STRESS, sm.pairs.length); p++) {
      const idx = r * VK_PAIRS_PER_STRESS + p;
      pairI[idx] = sm.pairs[p][0];
      pairJ[idx] = sm.pairs[p][1];
      pairB[idx] = sm.pairs[p][2];
    }
  }

  const tauCSec = clamp(opts?.tauC ?? 0.00075, 0.00025, 0.006);
  const level = clamp(opts?.level ?? Math.min(1.0, 0.25 + 0.45 * Math.tanh(impulseNs * 2.2)), 0.02, 1.4);
  // Crisp stick-tip contact transient (stronger for harder/shorter tauC, gentler for yarn mallet)
  const attackClickGain = clamp(0.22 * Math.pow(0.0008 / tauCSec, 0.45), 0.03, 0.40);
  const shimmerMix = clamp(spec.shimmerMix ?? (0.72 * (profile.material.brightness ?? 0.9)), 0, 1.0);
  const bloomSec =
    typeof spec.bloomDelayMs === 'number' && Number.isFinite(spec.bloomDelayMs) && spec.bloomDelayMs > 0
      ? clamp(spec.bloomDelayMs * 1e-3, 0.004, 0.30)
      : clamp(0.045 + 0.035 * Math.min(3.0, etaLin), 0.040, 0.18);

  // Estimate sustain duration from lowest mode T60
  const lowestZeta = zetas[0] || 0.001;
  const sustainSec = clamp(6.91 / (2 * Math.PI * freqsHz[0] * lowestZeta), 0.6, 7.0);

  return {
    payload: {
      id: node.id || 'vk_plate',
      nModes,
      freqsHz,
      zetas,
      excWeights,
      radWeights,
      nStress,
      stressKappa,
      pairI,
      pairJ,
      pairB,
      archIdx,
      archCoeff,
      etaLin,
      tauCSec,
      level,
      attackClickGain,
      brightness,
      shimmerMix,
      bloomSec,
      ...(typeof spec.washDecaySec === 'number' && Number.isFinite(spec.washDecaySec)
        ? { washDecaySec: clamp(spec.washDecaySec, 0.015, 1.5) }
        : {}),
      ...(typeof spec.sizzleDecaySec === 'number' && Number.isFinite(spec.sizzleDecaySec)
        ? { sizzleDecaySec: clamp(spec.sizzleDecaySec, 0.010, 0.8) }
        : {}),
      ...(typeof spec.airRolloffHz === 'number' && Number.isFinite(spec.airRolloffHz)
        ? { airRolloffHz: clamp(spec.airRolloffHz, 5000, 18000) }
        : {}),
      ...(typeof spec.stickAttackGain === 'number' && Number.isFinite(spec.stickAttackGain)
        ? { stickAttackGain: clamp(spec.stickAttackGain, 0, 2.0) }
        : {}),
      pan: opts?.pan,
      distanceGain: opts?.distanceGain,
      airLowpassHz: opts?.airLowpassHz,
      itdSec: opts?.itdSec,
    },
    fundamentalHz: f1,
    etaLin,
    sustainSec,
  };
}

// ---------------------------------------------------------------------------
// Pure-TS Reference SAV Integrator (mirrors public/vkPlateProcessor.js for
// headless unit tests: exact discrete energy conservation & spectral cascade)
// ---------------------------------------------------------------------------

export interface VkPlateSimState {
  nModes: number;
  omega: Float64Array;
  omega2: Float64Array;
  twoZetaOmega: Float64Array;
  q: Float64Array;
  v: Float64Array;
  rSav: number;
  c0: number;
  nStress: number;
  stressKappa: Float64Array;
  pairI: Int32Array;
  pairJ: Int32Array;
  pairB: Float64Array;
  archIdx: Int32Array;
  archCoeff: Float64Array;
  radWeights: Float64Array;
  gradScratch: Float64Array;
  psiScratch: Float64Array;
  vBar0Scratch: Float64Array;
  aScratch: Float64Array;
}

export function createVkPlateSimState(payload: VkPlateWorkletPayload): VkPlateSimState {
  const n = Math.min(VK_MAX_MODES, payload.nModes);
  const omega = new Float64Array(n);
  const omega2 = new Float64Array(n);
  const twoZetaOmega = new Float64Array(n);
  const radWeights = new Float64Array(n);

  for (let k = 0; k < n; k++) {
    const w = 2 * Math.PI * payload.freqsHz[k];
    omega[k] = w;
    omega2[k] = w * w;
    twoZetaOmega[k] = 2 * payload.zetas[k] * w;
    radWeights[k] = payload.radWeights[k];
  }

  const c0 = 1.0;
  return {
    nModes: n,
    omega,
    omega2,
    twoZetaOmega,
    q: new Float64Array(n),
    v: new Float64Array(n),
    rSav: Math.sqrt(c0),
    c0,
    nStress: payload.nStress,
    stressKappa: Float64Array.from(payload.stressKappa),
    pairI: Int32Array.from(payload.pairI),
    pairJ: Int32Array.from(payload.pairJ),
    pairB: Float64Array.from(payload.pairB),
    archIdx: Int32Array.from(payload.archIdx),
    archCoeff: Float64Array.from(payload.archCoeff),
    radWeights,
    gradScratch: new Float64Array(n),
    psiScratch: new Float64Array(n),
    vBar0Scratch: new Float64Array(n),
    aScratch: new Float64Array(n),
  };
}

/** Computes exact discrete SAV Hamiltonian energy E = ½ Σ (v_k² + ω_k² q_k²) + ½ r_SAV². */
export function computeVkSavEnergy(st: VkPlateSimState): number {
  let e = 0.5 * st.rSav * st.rSav;
  for (let k = 0; k < st.nModes; k++) {
    const vk = st.v[k];
    const qk = st.q[k];
    e += 0.5 * (vk * vk + st.omega2[k] * qk * qk);
  }
  return e;
}

/**
 * Advances the VK-Modal SAV state by one time step `dt` (seconds) using the
 * exact O(N) Sherman–Morrison rank-1 energy-conserving scheme.
 * Returns the instantaneous radiated acoustic velocity sample.
 */
export function stepVkPlateSav(st: VkPlateSimState, dt: number, dampingBoost = 1.0): number {
  const n = st.nModes;
  const q = st.q;
  const v = st.v;
  const w2 = st.omega2;
  const damp = st.twoZetaOmega;
  const grad = st.gradScratch;
  const psi = st.psiScratch;
  const vBar0 = st.vBar0Scratch;
  const aVec = st.aScratch;

  grad.fill(0);

  // 1. Evaluate Airy stress modes s_r(q), potential V_VK(q), and exact gradient ∂V_VK/∂q
  let vPotential = 0;
  for (let r = 0; r < st.nStress; r++) {
    const base = r * VK_PAIRS_PER_STRESS;
    let sr = 0;
    for (let p = 0; p < VK_PAIRS_PER_STRESS; p++) {
      const i = st.pairI[base + p];
      const j = st.pairJ[base + p];
      if (i >= 0 && j >= 0) {
        sr += st.pairB[base + p] * q[i] * q[j];
      }
    }
    const ai = st.archIdx[r];
    const ac = st.archCoeff[r];
    if (ai >= 0 && ac !== 0) {
      sr += ac * q[ai];
    }
    const kr = st.stressKappa[r];
    vPotential += 0.5 * kr * sr * sr;

    const ksr = kr * sr;
    if (ksr !== 0) {
      for (let p = 0; p < VK_PAIRS_PER_STRESS; p++) {
        const i = st.pairI[base + p];
        const j = st.pairJ[base + p];
        if (i >= 0 && j >= 0) {
          const b = st.pairB[base + p];
          if (i === j) {
            grad[i] += 2 * ksr * b * q[i];
          } else {
            grad[i] += ksr * b * q[j];
            grad[j] += ksr * b * q[i];
          }
        }
      }
      if (ai >= 0 && ac !== 0) {
        grad[ai] += ksr * ac;
      }
    }
  }

  // 2. Normalized SAV gradient ψ_k = g_k / sqrt(2 V + c_0)
  const invDenom = 1 / Math.sqrt(2 * vPotential + st.c0);
  const halfDt = 0.5 * dt;
  const quarterDt2 = 0.25 * dt * dt;

  let num = st.rSav;
  let den = 1.0;

  for (let k = 0; k < n; k++) {
    const pk = grad[k] * invDenom;
    psi[k] = pk;
    const dk = 1 + halfDt * damp[k] * dampingBoost + quarterDt2 * w2[k];
    const invDk = 1 / dk;
    const vb0 = (v[k] - halfDt * w2[k] * q[k]) * invDk;
    const ak = halfDt * pk * invDk;
    vBar0[k] = vb0;
    aVec[k] = ak;
    num += halfDt * pk * vb0;
    den += halfDt * pk * ak;
  }

  // 3. Exact Sherman–Morrison rank-1 solve for midpoint SAV r̄
  const rBar = num / den;
  st.rSav = 2 * rBar - st.rSav;

  // 4. Update modal velocities & displacements + sum radiated velocity
  let outVel = 0;
  for (let k = 0; k < n; k++) {
    const vBar = vBar0[k] - aVec[k] * rBar;
    const vNext = 2 * vBar - v[k];
    v[k] = vNext;
    q[k] += dt * vBar;
    outVel += st.radWeights[k] * vBar;
  }

  return outVel;
}
