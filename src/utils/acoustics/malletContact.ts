// ---------------------------------------------------------------------------
// Nonlinear Mallet / Hammer Contact Solver (Hunt–Crossley + Stulov Hysteresis)
// ---------------------------------------------------------------------------
//
// Solves the 1-DOF nonlinear viscoelastic & hereditary contact ODE:
//
//   m* · δ̈(t) = -F(t),     δ(0) = 0,   δ̇(0) = v_0 > 0
//
//   F(t) = K · [ δ(t)^p · (1 + α · δ̇(t))
//                - (ε / τ_0) ∫_0^t δ(ξ)^p · exp(-(t - ξ) / τ_0) dξ ]_+
//
// Features:
//   - Velocity-dependent contact duration τ_c(v_0): shorter & brighter at high
//     strike velocity, longer & warmer at soft velocity (scaling as v_0^(-(p-1)/(p+1))).
//   - Asymmetric force pulse F(t) for felt/yarn/rubber (brisker compression,
//     softer hysteretic unloading) vs. nearly symmetric elastic steel/glass.
//   - Exact normalized spectral weighting |F(2πf)| / F(0) evaluated from a
//     cached dimensionless DFT lookup table (< 0.002 ms per impact on cache hit).
//   - Bake-time precomputation helper `precomputeMalletContactTable()`.
// ---------------------------------------------------------------------------

import type { SceneNode } from '../../types/scene';

export type MalletMaterialClass =
  | 'steel'
  | 'glass_ceramic'
  | 'hardwood'
  | 'softwood'
  | 'plastic'
  | 'rubber'
  | 'felt_yarn'
  | 'hand_flesh';

export interface MalletMaterialSpec {
  materialClass: MalletMaterialClass;
  /** Power-law nonlinearity exponent p (1.5 Hertzian metal/glass, 2.2–3.0 felt/yarn/rubber). */
  exponentP: number;
  /** Base dimensionless Hunt–Crossley viscoelastic loss η_hc = α · v_ref. */
  huntCrossleyEta: number;
  /** Stulov hereditary memory amplitude ε in [0, 0.55]. */
  stulovEpsilon: number;
  /** Characteristic Stulov viscoelastic relaxation time τ_0 (s). */
  stulovTau0Sec: number;
  /** Macroscopic surface-layer compliance multiplier relative to ideal Hertz point contact. */
  surfaceComplianceScale: number;
  /** Inner-core high-frequency spectral floor (wrapped yarn/felt over firmer core). */
  coreFloor: number;
}

export interface MalletBodyContactInput {
  modulusPa: number;
  poisson: number;
  radiusM: number;
  massKg: number;
  materialClass?: MalletMaterialClass;
}

export interface MalletContactSolveInput {
  bodyA: MalletBodyContactInput;
  bodyB: MalletBodyContactInput;
  /** Relative normal impact velocity v_0 (m/s). */
  impactVelocityMps: number;
  /** Optional explicit override for dominant material spec (useful for calibration/tests). */
  overrideMaterialClass?: MalletMaterialClass;
}

export interface MalletContactSummary {
  /** Velocity-dependent nonlinear contact duration τ_c (s). */
  tauC: number;
  /** Effective power-law exponent p. */
  exponentP: number;
  /** Effective nonlinear stiffness K (N / m^p). */
  stiffnessK: number;
  /** Effective Hunt–Crossley damping coefficient α (s / m). */
  huntCrossleyAlpha: number;
  /** Effective Stulov hereditary hysteresis amplitude ε. */
  stulovEpsilon: number;
  /** Effective Stulov relaxation time constant τ_0 (s). */
  stulovTau0Sec: number;
  /** Effective coefficient of restitution e = -v_out / v_in in [0, 1]. */
  restitution: number;
  /** Fractional kinetic energy dissipated in contact hysteresis (1 - e²). */
  energyLossRatio: number;
  /** Peak contact force F_peak (N). */
  peakForceN: number;
  /** Normalized time-to-peak t_peak / τ_c (< 0.5 for hysteretic unloading asymmetry). */
  peakTimeRatio: number;
  /** Dominant (softer) material class governing contact compliance and hysteresis. */
  dominantMaterial: MalletMaterialClass;
  /** -6 dB spectral cutoff frequency f_{-6dB} (Hz) where |F(f)|/F(0) = 0.5. */
  spectralCutoffHz: number;
  /** Inner-core high-frequency floor factor for dual-stiffness mallets. */
  coreFloor: number;
}

export interface MalletContactResult extends MalletContactSummary {
  /** Evaluates exact normalized contact-pulse spectrum |F(2πf)| / F(0) at frequency `freqHz`. */
  evaluateSpectralWeight: (freqHz: number) => number;
  /** Evaluates mallet excitation weight including optional inner-core articulation floor. */
  evaluateModalExcitation: (freqHz: number, includeCoreFloor?: boolean) => number;
  /** Sampled normalized force pulse F(t) / F_peak over t ∈ [0, τ_c]. */
  normalizedPulse: Float32Array;
}

// ---------------------------------------------------------------------------
// Material Parameter Library (Physically Calibrated Hunt–Crossley + Stulov)
// ---------------------------------------------------------------------------

export const MALLET_MATERIAL_SPECS: Record<MalletMaterialClass, MalletMaterialSpec> = {
  steel: {
    materialClass: 'steel',
    exponentP: 1.50,
    huntCrossleyEta: 0.03,
    stulovEpsilon: 0.0,
    stulovTau0Sec: 0.00012,
    surfaceComplianceScale: 3.1,
    coreFloor: 0.02,
  },
  glass_ceramic: {
    materialClass: 'glass_ceramic',
    exponentP: 1.50,
    huntCrossleyEta: 0.05,
    stulovEpsilon: 0.0,
    stulovTau0Sec: 0.00014,
    surfaceComplianceScale: 3.3,
    coreFloor: 0.02,
  },
  hardwood: {
    materialClass: 'hardwood',
    exponentP: 1.65,
    huntCrossleyEta: 0.16,
    stulovEpsilon: 0.04,
    stulovTau0Sec: 0.00028,
    surfaceComplianceScale: 3.7,
    coreFloor: 0.04,
  },
  softwood: {
    materialClass: 'softwood',
    exponentP: 1.75,
    huntCrossleyEta: 0.22,
    stulovEpsilon: 0.08,
    stulovTau0Sec: 0.00035,
    surfaceComplianceScale: 4.0,
    coreFloor: 0.05,
  },
  plastic: {
    materialClass: 'plastic',
    exponentP: 1.95,
    huntCrossleyEta: 0.28,
    stulovEpsilon: 0.12,
    stulovTau0Sec: 0.00045,
    surfaceComplianceScale: 4.3,
    coreFloor: 0.08,
  },
  rubber: {
    materialClass: 'rubber',
    exponentP: 2.35,
    huntCrossleyEta: 0.38,
    stulovEpsilon: 0.16,
    stulovTau0Sec: 0.00060,
    surfaceComplianceScale: 4.8,
    coreFloor: 0.10,
  },
  felt_yarn: {
    materialClass: 'felt_yarn',
    exponentP: 2.85,
    huntCrossleyEta: 0.46,
    stulovEpsilon: 0.22,
    stulovTau0Sec: 0.00055,
    surfaceComplianceScale: 5.5,
    coreFloor: 0.13,
  },
  hand_flesh: {
    materialClass: 'hand_flesh',
    exponentP: 2.55,
    huntCrossleyEta: 0.52,
    stulovEpsilon: 0.24,
    stulovTau0Sec: 0.00070,
    surfaceComplianceScale: 5.2,
    coreFloor: 0.16,
  },
};

const HAND_STRIKER_RE = /(^|[_\s-])(hand|palm|finger|fingertip|thumb|knuckle|slap)($|[_\s-\d])/i;

/**
 * Returns true when `node` / `geomName` represents a fleshy human hand, palm,
 * finger, or fingertip striker (e.g. bongo/conga/djembe hand-drum percussion).
 */
export function isHandStrikerNode(
  node: SceneNode | null | undefined,
  geomName?: string,
): boolean {
  if (!node && !geomName) return false;
  const tag = `${node?.name ?? ''} ${node?.id ?? ''} ${geomName ?? ''}`;
  return HAND_STRIKER_RE.test(tag);
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Infers a `MalletMaterialClass` from a `SceneNode` (material id, name, geom
 * type/name) and its already-resolved contact modulus `modulusPa`.
 */
export function inferMalletMaterialClass(
  node: SceneNode | null | undefined,
  geomName: string | undefined,
  modulusPa: number,
): MalletMaterialClass {
  if (!node) {
    return modulusPa >= 40e9 ? 'glass_ceramic' : 'hardwood';
  }

  const matId = node.deformMaterial;
  const tag = `${node.name ?? ''} ${node.id ?? ''} ${geomName ?? ''}`.toLowerCase();

  // Fleshy hand / palm / finger / slap striker cues take precedence when compliant
  if (isHandStrikerNode(node, geomName) && modulusPa < 2.5e9) {
    return 'hand_flesh';
  }

  // Explicit felt/yarn/wool/timpani/piano-hammer cues take precedence when compliant
  if (
    (tag.includes('felt') ||
      tag.includes('yarn') ||
      tag.includes('wool') ||
      tag.includes('timpani') ||
      tag.includes('hammer') ||
      tag.includes('brush')) &&
    modulusPa < 2.0e9
  ) {
    return 'felt_yarn';
  }

  if (matId === 'rubber') return 'rubber';
  if (matId === 'steel' || matId === 'softMetal') return 'steel';
  if (matId === 'glass' || matId === 'ceramic' || matId === 'stone') return 'glass_ceramic';
  if (matId === 'hardwood') return 'hardwood';
  if (matId === 'softwood') return 'softwood';

  const hitGeom = geomName
    ? (node.geoms ?? []).find((g) => g.name === geomName)
    : node.geoms?.[0];
  const isRoundBeaterHead =
    hitGeom && (hitGeom.type === 'sphere' || hitGeom.type === 'capsule');

  // Spherical/capsule compliant polymer mallet heads (0.18 GPa in inferColliderContactProps)
  // represent yarn/rubber-wrapped percussion mallets.
  if (isRoundBeaterHead && modulusPa <= 0.25e9) {
    return tag.includes('rubber') ? 'rubber' : 'felt_yarn';
  }

  if (matId === 'plastic' || matId === 'pasta') return 'plastic';

  if (modulusPa >= 55e9) return 'steel';
  if (modulusPa >= 25e9) return 'glass_ceramic';
  if (modulusPa >= 10e9) return 'hardwood';
  if (modulusPa >= 5e9) return 'softwood';
  if (modulusPa >= 0.4e9) return 'plastic';
  if (modulusPa >= 0.12e9) return 'rubber';
  return 'felt_yarn';
}

// ---------------------------------------------------------------------------
// Dimensionless ODE Integrator & Cached Spectral Lookup Table
// ---------------------------------------------------------------------------

/** Non-uniform dimensionless frequency grid u = f · τ_c in [0, 6.0]. */
const SPECTRAL_U_GRID: readonly number[] = (() => {
  const pts: number[] = [];
  // High resolution in main lobe and first two sidelobes: 0.00 .. 2.40 step 0.08 (31 pts)
  for (let i = 0; i <= 30; i++) {
    pts.push(+(i * 0.08).toFixed(4));
  }
  // Medium resolution in roll-off tail: 2.60 .. 6.00 step 0.20 (18 pts)
  for (let i = 1; i <= 17; i++) {
    pts.push(+(2.4 + i * 0.2).toFixed(4));
  }
  return pts;
})();

const PULSE_SAMPLES = 64;
const MAX_CACHE_ENTRIES = 512;

interface DimensionlessContactSolution {
  /** Dimensionless contact duration s_end = τ_c / τ_scale. */
  sEnd: number;
  /** Effective coefficient of restitution e = -u'(s_end) in [0, 1]. */
  restitution: number;
  /** Dimensionless peak force f_max. */
  fPeakDimless: number;
  /** Time-to-peak fraction s_peak / s_end. */
  peakTimeRatio: number;
  /** Dimensionless -6 dB frequency u_{-6dB} = f_{-6dB} · τ_c. */
  uHalfPower: number;
  /** Normalized spectral weighting W(u) evaluated at SPECTRAL_U_GRID. */
  spectralTable: Float32Array;
  /** Sampled normalized pulse F(t)/F_peak over 64 uniform points in [0, τ_c]. */
  normalizedPulse: Float32Array;
}

const dimensionlessCache = new Map<string, DimensionlessContactSolution>();

function makeDimlessCacheKey(p: number, eta: number, eps: number, tau0Bar: number): string {
  const pQ = Math.round(p * 40);
  const etaQ = Math.round(eta * 50);
  const epsQ = Math.round(eps * 50);
  const tauQ = Math.round(tau0Bar * 20);
  return `${pQ}:${etaQ}:${epsQ}:${tauQ}`;
}

/**
 * Integrates the dimensionless Hunt–Crossley + Stulov contact ODE:
 *   u''(s) = -(p+1)/2 * max(0, u^p * (1 + eta * u') - eps * h)
 *   h'(s)  = (u^p - h) / tau0Bar
 * with u(0) = 0, u'(0) = 1, h(0) = 0 until unilateral lift-off.
 */
function solveDimensionlessContactODE(
  p: number,
  eta: number,
  eps: number,
  tau0Bar: number,
): DimensionlessContactSolution {
  const key = makeDimlessCacheKey(p, eta, eps, tau0Bar);
  const cached = dimensionlessCache.get(key);
  if (cached) return cached;

  const halfP1 = 0.5 * (p + 1);
  const ds = 0.03;
  const maxSteps = 260;
  const safeTau0 = Math.max(0.08, tau0Bar);
  const decayHalf = Math.exp((-0.5 * ds) / safeTau0);
  const decayFull = Math.exp(-ds / safeTau0);

  const evalForce = (uVal: number, vVal: number, hVal: number): number => {
    if (uVal <= 0) return 0;
    const up = Math.pow(uVal, p);
    const raw = up * (1 + eta * vVal) - eps * hVal;
    return raw > 0 ? halfP1 * raw : 0;
  };

  let u = 0;
  let v = 1;
  let h = 0;
  let s = 0;

  const sHist: number[] = [0];
  const fHist: number[] = [0];

  let fPeak = 0;
  let sPeak = 0;
  let enteredContact = false;
  let sEnd = 2.94;
  let vEnd = -1;

  for (let step = 0; step < maxSteps; step++) {
    const f0 = evalForce(u, v, h);
    if (f0 > 1e-8) enteredContact = true;

    // RK2 midpoint step with exact exponential Stulov memory update
    const uMid = u + 0.5 * ds * v;
    const vMid = v - 0.5 * ds * f0;
    const up0 = u > 0 ? Math.pow(u, p) : 0;
    const hMid = decayHalf * h + (1 - decayHalf) * up0;
    const fMid = evalForce(uMid, vMid, hMid);

    const uNext = u + ds * vMid;
    const vNext = v - ds * fMid;
    const upMid = uMid > 0 ? Math.pow(uMid, p) : 0;
    const hNext = decayFull * h + (1 - decayFull) * upMid;
    const fNext = evalForce(uNext, vNext, hNext);
    const sNext = s + ds;

    if (fNext > fPeak) {
      fPeak = fNext;
      sPeak = sNext;
    }

    // Check unilateral lift-off: force drops to 0 during unloading (v < 0) or u <= 0
    if (enteredContact && ((vNext < 0 && fNext <= 1e-7) || uNext <= 0)) {
      let frac = 1;
      if (f0 > 1e-7 && fNext <= 1e-7) {
        frac = clamp(f0 / Math.max(1e-9, f0 - fNext), 0, 1);
      } else if (u > 0 && uNext <= 0) {
        frac = clamp(u / Math.max(1e-9, u - uNext), 0, 1);
      }
      sEnd = s + frac * ds;
      vEnd = v + frac * (vNext - v);
      sHist.push(sEnd);
      fHist.push(0);
      break;
    }

    u = uNext;
    v = vNext;
    h = hNext;
    s = sNext;
    sHist.push(s);
    fHist.push(fNext);

    if (step === maxSteps - 1) {
      sEnd = s;
      vEnd = v;
    }
  }

  sEnd = Math.max(0.5, sEnd);
  const restitution = clamp(-vEnd, 0.05, 1.0);
  const safePeak = Math.max(1e-6, fPeak);
  const peakTimeRatio = clamp(sPeak / sEnd, 0.15, 0.65);

  // Resample pulse onto uniform 64-point grid over [0, sEnd]
  const normalizedPulse = new Float32Array(PULSE_SAMPLES);
  let histIdx = 0;
  let pulseArea = 0;
  for (let i = 0; i < PULSE_SAMPLES; i++) {
    const sTarget = ((i + 0.5) / PULSE_SAMPLES) * sEnd;
    while (histIdx + 1 < sHist.length - 1 && sHist[histIdx + 1] < sTarget) {
      histIdx++;
    }
    const sA = sHist[histIdx];
    const sB = sHist[histIdx + 1] ?? sEnd;
    const fA = fHist[histIdx];
    const fB = fHist[histIdx + 1] ?? 0;
    const t = sB > sA ? clamp((sTarget - sA) / (sB - sA), 0, 1) : 0;
    const fInterp = Math.max(0, fA + t * (fB - fA));
    const normVal = fInterp / safePeak;
    normalizedPulse[i] = normVal;
    pulseArea += normVal;
  }

  // Exact normalized DFT |F(2π u / τ_c)| / F(0) over SPECTRAL_U_GRID
  const invArea = 1 / Math.max(1e-9, pulseArea);
  const spectralTable = new Float32Array(SPECTRAL_U_GRID.length);
  let uHalfPower = 0.65;
  let foundHalf = false;

  for (let k = 0; k < SPECTRAL_U_GRID.length; k++) {
    const uFreq = SPECTRAL_U_GRID[k];
    if (uFreq === 0) {
      spectralTable[k] = 1.0;
      continue;
    }
    const twoPiU = 2 * Math.PI * uFreq;
    let re = 0;
    let im = 0;
    for (let i = 0; i < PULSE_SAMPLES; i++) {
      const w = normalizedPulse[i];
      if (w === 0) continue;
      const phase = twoPiU * ((i + 0.5) / PULSE_SAMPLES);
      re += w * Math.cos(phase);
      im -= w * Math.sin(phase);
    }
    const mag = clamp(Math.hypot(re, im) * invArea, 0, 1);
    spectralTable[k] = mag;

    if (!foundHalf && k > 0 && mag <= 0.5) {
      const prevMag = spectralTable[k - 1];
      const prevU = SPECTRAL_U_GRID[k - 1];
      const frac = prevMag > mag ? (prevMag - 0.5) / (prevMag - mag) : 0.5;
      uHalfPower = prevU + clamp(frac, 0, 1) * (uFreq - prevU);
      foundHalf = true;
    }
  }

  const solution: DimensionlessContactSolution = {
    sEnd,
    restitution,
    fPeakDimless: safePeak,
    peakTimeRatio,
    uHalfPower,
    spectralTable,
    normalizedPulse,
  };

  if (dimensionlessCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = dimensionlessCache.keys().next().value;
    if (firstKey !== undefined) dimensionlessCache.delete(firstKey);
  }
  dimensionlessCache.set(key, solution);
  return solution;
}

function interpolateSpectralTable(table: Float32Array, uFreq: number, exponentP: number): number {
  if (!Number.isFinite(uFreq) || uFreq <= 0) return 1.0;
  const maxU = SPECTRAL_U_GRID[SPECTRAL_U_GRID.length - 1];
  if (uFreq >= maxU) {
    const tailAnchor = table[table.length - 1];
    // Asymptotic Fourier roll-off of a C^{p-1} pulse scales ~ u^{-(p + 0.5)}
    const decayExp = Math.min(3.5, exponentP + 0.5);
    return Math.max(1e-5, tailAnchor * Math.pow(maxU / uFreq, decayExp));
  }
  // Binary search in SPECTRAL_U_GRID (48 elements -> <= 6 steps)
  let lo = 0;
  let hi = SPECTRAL_U_GRID.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (SPECTRAL_U_GRID[mid] <= uFreq) lo = mid;
    else hi = mid;
  }
  const uLo = SPECTRAL_U_GRID[lo];
  const uHi = SPECTRAL_U_GRID[hi];
  const frac = uHi > uLo ? (uFreq - uLo) / (uHi - uLo) : 0;
  return table[lo] + frac * (table[hi] - table[lo]);
}

// ---------------------------------------------------------------------------
// Public Nonlinear Mallet Contact Solver
// ---------------------------------------------------------------------------

/**
 * Solves the two-body Hunt–Crossley + Stulov nonlinear mallet/hammer contact
 * problem for colliding bodies A and B at relative normal impact velocity `v_0`.
 */
export function solveMalletContact(input: MalletContactSolveInput): MalletContactResult {
  const a = input.bodyA;
  const b = input.bodyB;

  const eA = Math.max(5e6, Number.isFinite(a.modulusPa) ? a.modulusPa : 1e9);
  const eB = Math.max(5e6, Number.isFinite(b.modulusPa) ? b.modulusPa : 1e9);
  const nuA = clamp(a.poisson, 0.0, 0.49);
  const nuB = clamp(b.poisson, 0.0, 0.49);
  const rA = Math.max(0.001, Number.isFinite(a.radiusM) ? a.radiusM : 0.015);
  const rB = Math.max(0.001, Number.isFinite(b.radiusM) ? b.radiusM : 0.015);
  const mA = Math.max(0.001, Number.isFinite(a.massKg) ? a.massKg : 0.05);
  const mB = Math.max(0.001, Number.isFinite(b.massKg) ? b.massKg : 0.05);
  const v0 = clamp(input.impactVelocityMps, 0.04, 20.0);

  // Two-body reduced elastic modulus E*, curvature radius R*, reduced mass m*
  const compA = (1 - nuA * nuA) / eA;
  const compB = (1 - nuB * nuB) / eB;
  const invEStar = Math.max(1e-14, compA + compB);
  const eStar = 1 / invEStar;
  const rStar = 1 / (1 / rA + 1 / rB);
  const mStar = (mA * mB) / Math.max(1e-6, mA + mB);

  // Compliance-weighted blending: the softer surface dominates compression & hysteresis
  const wA = compA / invEStar;
  const wB = compB / invEStar;

  const classA = a.materialClass ?? inferMalletMaterialClass(null, undefined, eA);
  const classB = b.materialClass ?? inferMalletMaterialClass(null, undefined, eB);
  const specA = MALLET_MATERIAL_SPECS[classA];
  const specB = MALLET_MATERIAL_SPECS[classB];

  let exponentP: number;
  let etaBase: number;
  let stulovEpsilon: number;
  let stulovTau0Sec: number;
  let surfaceScale: number;
  let coreFloor: number;
  let dominantMaterial: MalletMaterialClass;

  if (input.overrideMaterialClass) {
    const ov = MALLET_MATERIAL_SPECS[input.overrideMaterialClass];
    exponentP = ov.exponentP;
    etaBase = ov.huntCrossleyEta;
    stulovEpsilon = ov.stulovEpsilon;
    stulovTau0Sec = ov.stulovTau0Sec;
    surfaceScale = ov.surfaceComplianceScale;
    coreFloor = ov.coreFloor;
    dominantMaterial = ov.materialClass;
  } else {
    exponentP = wA * specA.exponentP + wB * specB.exponentP;
    etaBase = wA * specA.huntCrossleyEta + wB * specB.huntCrossleyEta;
    stulovEpsilon = wA * specA.stulovEpsilon + wB * specB.stulovEpsilon;
    stulovTau0Sec = wA * specA.stulovTau0Sec + wB * specB.stulovTau0Sec;
    surfaceScale = wA * specA.surfaceComplianceScale + wB * specB.surfaceComplianceScale;
    coreFloor = wA * specA.coreFloor + wB * specB.coreFloor;
    dominantMaterial = wB >= wA ? classB : classA;
  }

  // Macroscopic Hertzian reference stiffness (p = 1.5) accounting for finite surface layer
  const kHertzIdeal = (4 / 3) * eStar * Math.sqrt(rStar);
  const kHertzMacro = kHertzIdeal / Math.pow(surfaceScale, 2.5);

  // Anchor nonlinear power-law stiffness K_p at the v_ref = 1.0 m/s Hertzian indentation scale
  const vRef = 1.0;
  const deltaRef = clamp(
    Math.pow((1.25 * mStar * vRef * vRef) / Math.max(1e-3, kHertzMacro), 0.4),
    1e-5,
    0.18 * rStar,
  );
  const stiffnessK = kHertzMacro * Math.pow(deltaRef, 1.5 - exponentP);

  // Elastic peak indentation and time scale for dimensionless normalization
  const deltaMaxEl = Math.pow(
    ((exponentP + 1) * mStar * v0 * v0) / Math.max(1e-6, 2 * stiffnessK),
    1 / (exponentP + 1),
  );
  const tauScale = Math.max(1e-6, deltaMaxEl / v0);

  // Velocity-modulated Hunt–Crossley loss factor (gentle at pp, stronger dissipation at ff)
  const etaEff = clamp(etaBase * (0.75 + 0.25 * Math.min(3.0, v0)), 0.0, 0.82);
  const huntCrossleyAlpha = etaEff / v0;
  const tau0Bar = clamp(stulovTau0Sec / tauScale, 0.15, 2.8);

  const dimless = solveDimensionlessContactODE(exponentP, etaEff, stulovEpsilon, tau0Bar);

  const tauC = clamp(dimless.sEnd * tauScale, 0.00028, 0.0095);
  const peakForceN = dimless.fPeakDimless * ((mStar * v0) / tauScale);
  const restitution = dimless.restitution;
  const energyLossRatio = clamp(1 - restitution * restitution, 0, 1);
  const spectralCutoffHz = dimless.uHalfPower / tauC;

  const evaluateSpectralWeight = (freqHz: number): number => {
    if (!Number.isFinite(freqHz) || freqHz <= 0) return 1.0;
    return interpolateSpectralTable(dimless.spectralTable, freqHz * tauC, exponentP);
  };

  const evaluateModalExcitation = (freqHz: number, includeCoreFloor = true): number => {
    if (!Number.isFinite(freqHz) || freqHz <= 0) return 1.0;
    const u = freqHz * tauC;
    const base = interpolateSpectralTable(dimless.spectralTable, u, exponentP);
    if (!includeCoreFloor || u <= 1.05 || coreFloor <= 0) {
      return base;
    }
    // Wrapped felt/yarn mallets have a firmer inner core that gently articulates
    // upper arch overtones (e.g. 4*f1 marimba harmonic) without harsh comb notches.
    const coreBlend = clamp((u - 1.05) / 0.45, 0, 1);
    const coreTerm = (coreFloor * coreBlend) / (1 + 0.42 * u);
    return Math.min(1.0, base + coreTerm);
  };

  return {
    tauC,
    exponentP,
    stiffnessK,
    huntCrossleyAlpha,
    stulovEpsilon,
    stulovTau0Sec,
    restitution,
    energyLossRatio,
    peakForceN,
    peakTimeRatio: dimless.peakTimeRatio,
    dominantMaterial,
    spectralCutoffHz,
    coreFloor,
    evaluateSpectralWeight,
    evaluateModalExcitation,
    normalizedPulse: dimless.normalizedPulse,
  };
}

/**
 * Computes the nonlinear contact-patch radius `a(F_n)` under steady normal load
 * `normalForceN` for continuous rolling/scraping/brush-sweep friction contacts.
 * Reduces identically to Hertzian `a_H = (3 F_n R* / (4 E*))^(1/3)` when `p = 1.5`,
 * and widens smoothly for compliant felt/yarn/rubber surfaces (`p > 1.5`).
 */
export function computeNonlinearContactPatchRadius(
  normalForceN: number,
  rStarM: number,
  eStarPa: number,
  exponentP = 1.5,
): number {
  const fn = Math.max(0, Number.isFinite(normalForceN) ? normalForceN : 0);
  const rStar = clamp(rStarM, 0.001, 2.0);
  const eStar = Math.max(1e5, Number.isFinite(eStarPa) ? eStarPa : 1e9);
  const aHertz = Math.cbrt((3 * fn * rStar) / (4 * eStar));
  const p = clamp(exponentP, 1.5, 3.2);
  if (p <= 1.52 || aHertz <= 1e-6) {
    return clamp(aHertz, 6e-5, 0.025);
  }
  // Compliant fibrous/elastomeric layer spreads normal load over a wider footprint
  const softSpread = 1 + 0.35 * (p - 1.5) * Math.pow(clamp(fn / 2.0, 0.1, 4.0), 0.18);
  return clamp(aHertz * softSpread, 6e-5, 0.032);
}

/**
 * Pre-populates the dimensionless Hunt–Crossley + Stulov cache for all standard
 * mallet material classes across representative velocity/relaxation regimes.
 * Intended for bake-time warm-up so live real-time strikes have near-zero cost.
 */
export function precomputeMalletContactTable(): number {
  const classes = Object.keys(MALLET_MATERIAL_SPECS) as MalletMaterialClass[];
  const velSamples = [0.2, 0.8, 2.0, 5.0];
  const tauBarSamples = [0.25, 0.6, 1.2];
  for (const cls of classes) {
    const spec = MALLET_MATERIAL_SPECS[cls];
    for (const v of velSamples) {
      const eta = clamp(spec.huntCrossleyEta * (0.75 + 0.25 * Math.min(3.0, v)), 0, 0.82);
      for (const tb of tauBarSamples) {
        solveDimensionlessContactODE(spec.exponentP, eta, spec.stulovEpsilon, tb);
      }
    }
  }
  return dimensionlessCache.size;
}
