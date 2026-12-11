// Real-time VK-Modal (von Kármán Cubic-Coupled Modal ODEs) AudioWorkletProcessor
// Combines:
//   1. 36-mode Kirchhoff–Chladni flexural basis + 24-mode positive-definite Airy
//      stress-function potential integrated via 2x-oversampled O(N) Sherman–Morrison
//      Scalar Auxiliary Variable (SAV) scheme (exact discrete energy conservation).
//   2. Nonlinearly-driven 4x4 Hadamard Metallic Bronze FDN & Wave-Turbulence Shimmer
//      Engine: driven by the live von Kármán membrane stress energy V_VK(q(t)) and
//      upper-mode velocities to synthesize the 300+ overlapping high-order Chladni
//      modes (2.4–13 kHz B20 bronze crash bloom & swirling metallic wash) with full
//      viscoelastic choking support.
// Loaded from same-origin /vkPlateProcessor.js.

const MAX_MODES = 40;
const MAX_STRESS = 32;
const PAIRS_PER_STRESS = 4;
const C0_SAV = 1.0;

// Prime delay lengths at 48 kHz (1.10, 1.73, 2.65, 3.77 ms) for dense metallic FDN
const BASE_FDN_DELAYS = [53, 83, 127, 181];
const MAX_FDN_LEN = 512;

function clampFinite(v, lo, hi, fallback) {
  if (!Number.isFinite(v)) return fallback;
  return v < lo ? lo : v > hi ? hi : v;
}

class VkPlateProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.active = false;
    this.nModes = 0;
    this.nStress = 0;

    // Modal parameters (pre-allocated, zero GC in process())
    this.omega = new Float64Array(MAX_MODES);
    this.omega2 = new Float64Array(MAX_MODES);
    this.twoZetaOmega = new Float64Array(MAX_MODES);
    this.excWeights = new Float64Array(MAX_MODES);
    this.radWeights = new Float64Array(MAX_MODES);

    // Modal state + SAV scalar
    this.q = new Float64Array(MAX_MODES);
    this.v = new Float64Array(MAX_MODES);
    this.rSav = Math.sqrt(C0_SAV);

    // Airy stress coupling tensor (packed flat)
    this.stressKappa = new Float64Array(MAX_STRESS);
    this.pairI = new Int32Array(MAX_STRESS * PAIRS_PER_STRESS);
    this.pairJ = new Int32Array(MAX_STRESS * PAIRS_PER_STRESS);
    this.pairB = new Float64Array(MAX_STRESS * PAIRS_PER_STRESS);
    this.archIdx = new Int32Array(MAX_STRESS);
    this.archCoeff = new Float64Array(MAX_STRESS);

    // Scratch arrays for SAV Sherman–Morrison step
    this.grad = new Float64Array(MAX_MODES);
    this.psi = new Float64Array(MAX_MODES);
    this.vBar0 = new Float64Array(MAX_MODES);
    this.aVec = new Float64Array(MAX_MODES);

    // Hertzian strike force pulse state (2x oversampled sub-steps)
    this.pulseStep = 0;
    this.pulseTotalSteps = 0;
    this.pulseScale = 0;
    this.outputLevel = 0.5;
    this.targetLevel = 0.5;
    this.omega1Ref = 1200;
    this.etaLinRef = 1.0;

    // Crisp metallic stick-tip transient (short bandpassed burst over ~1.5 * tauC)
    this.clickStep = 0;
    this.clickTotal = 0;
    this.clickGain = 0;
    this.clickBp1 = 0;
    this.clickBp2 = 0;
    this.rng = 0x51a7e91d;

    // Nonlinear Wave-Turbulence Metallic Shimmer Engine (4x4 Hadamard FDN + 2-band bronze decay)
    this.shimmerMix = 0.75;
    this.bloomAlphaRise = 0.0005;
    this.bloomAlphaFall = 0.00004;
    this.sizzleAlphaFall = 0.00007;
    this.washAlphaFall = 0.00004;
    this.bloomAttackAlpha = 0.0012;
    this.lastVPot = 0;
    this.lastHiVel = 0;
    this.nlStressEnv = 0;
    this.sizzleEnv = 0;
    this.washEnv = 0;
    this.bloomGate = 0;

    // Sample-rate-invariant filter states for 2-band bronze shimmer + output air-rolloff
    this.washHp1 = 0;
    this.washHp2 = 0;
    this.washLp1 = 0;
    this.washLp2 = 0;
    this.sizHp1 = 0;
    this.sizHp2 = 0;
    this.sizLp1 = 0;
    this.sizLp2 = 0;
    this.shimOutLp1 = 0;
    this.shimOutLp2 = 0;
    this.cWashHp = 0.24;
    this.cWashLp = 0.58;
    this.cSizHp = 0.54;
    this.cSizLp = 0.76;
    this.cShimOutLp = 0.72;
    this.cClickLp = 0.78;
    this.cClickHp = 0.34;

    // 4-line metallic FDN buffers (zero allocation in process())
    this.fdnBuf0 = new Float32Array(MAX_FDN_LEN);
    this.fdnBuf1 = new Float32Array(MAX_FDN_LEN);
    this.fdnBuf2 = new Float32Array(MAX_FDN_LEN);
    this.fdnBuf3 = new Float32Array(MAX_FDN_LEN);
    this.fdnLen = new Int32Array([53, 83, 127, 181]);
    this.fdnIdx = new Int32Array(4);
    this.fdnLp = new Float32Array(4);
    this.fdnHp = new Float32Array(4);
    this.fdnLpCoeff = new Float32Array([0.70, 0.65, 0.60, 0.55]);
    this.fdnHpCoeff = new Float32Array([0.16, 0.19, 0.22, 0.25]);
    this.fdnBaseFeedback = 0.915;

    // Physical viscoelastic choking state (AUDIO_DAMPING from felt pad / hand grab)
    this.chokeBoost = 1.0;
    this.chokeHoldSamples = 0;

    // DC blocker & normalization
    this.dcX1 = 0;
    this.dcY1 = 0;
    this.outScale = 1.0;

    // Idle auto-sleep counter
    this.quietSamples = 0;
    this.configured = false;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'STRIKE') {
        this.handleStrike(msg);
      } else if (msg.type === 'DAMP') {
        this.handleDamp(msg);
      } else if (msg.type === 'SILENCE') {
        this.handleSilence();
      }
    };
  }

  nextNoise() {
    let x = this.rng | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rng = x;
    return ((x >>> 0) / 4294967296) * 2 - 1;
  }

  clearFdn() {
    this.fdnBuf0.fill(0);
    this.fdnBuf1.fill(0);
    this.fdnBuf2.fill(0);
    this.fdnBuf3.fill(0);
    this.fdnIdx.fill(0);
    this.fdnLp.fill(0);
    this.fdnHp.fill(0);
    this.nlStressEnv = 0;
    this.sizzleEnv = 0;
    this.washEnv = 0;
    this.bloomGate = 0;
    this.washHp1 = 0;
    this.washHp2 = 0;
    this.washLp1 = 0;
    this.washLp2 = 0;
    this.sizHp1 = 0;
    this.sizHp2 = 0;
    this.sizLp1 = 0;
    this.sizLp2 = 0;
    this.shimOutLp1 = 0;
    this.shimOutLp2 = 0;
  }

  recomputeRSav() {
    const q = this.q;
    let vPot = 0;
    for (let r = 0; r < this.nStress; r++) {
      const base = r * PAIRS_PER_STRESS;
      let sr = 0;
      for (let p = 0; p < PAIRS_PER_STRESS; p++) {
        const i = this.pairI[base + p];
        const j = this.pairJ[base + p];
        if (i >= 0 && j >= 0) {
          sr += this.pairB[base + p] * q[i] * q[j];
        }
      }
      const ai = this.archIdx[r];
      const ac = this.archCoeff[r];
      if (ai >= 0 && ac !== 0) {
        sr += ac * q[ai];
      }
      vPot += 0.5 * this.stressKappa[r] * sr * sr;
    }
    this.rSav = Math.sqrt(Math.max(C0_SAV, 2 * vPot + C0_SAV));
  }

  handleStrike(msg) {
    const sr = Number.isFinite(sampleRate) && sampleRate > 8000 ? sampleRate : 48000;
    const n = Math.max(4, Math.min(MAX_MODES, (msg.nModes | 0) || 0));
    const freqs = msg.freqsHz;
    const zetas = msg.zetas;
    const exc = msg.excWeights;
    const rad = msg.radWeights;
    if (!Array.isArray(freqs) || freqs.length < n) return;

    const reconfiguring = !this.configured || this.nModes !== n;
    this.nModes = n;

    // Scale metallic FDN prime delay lengths to active sampleRate
    const srRatio = sr / 48000;
    for (let d = 0; d < 4; d++) {
      this.fdnLen[d] = Math.max(17, Math.min(MAX_FDN_LEN - 2, Math.round(BASE_FDN_DELAYS[d] * srRatio)));
    }

    // Nyquist guard for 2x oversampled integrator
    const maxF = sr * 0.44;
    let f1 = 200;
    let avgZeta = 0;
    for (let k = 0; k < n; k++) {
      const fk = clampFinite(freqs[k], 30, maxF, 200 + k * 150);
      if (k === 0) f1 = fk;
      const w = 2 * Math.PI * fk;
      this.omega[k] = w;
      this.omega2[k] = w * w;
      const zk = clampFinite(zetas?.[k], 0.00002, 0.25, 0.0012);
      this.twoZetaOmega[k] = 2 * zk * w;
      avgZeta += zk;
      this.excWeights[k] = clampFinite(exc?.[k], -1.5, 1.5, 0.2);
      this.radWeights[k] = clampFinite(rad?.[k], 0, 2.0, 0.2);
    }
    avgZeta /= n;

    const nS = Math.max(0, Math.min(MAX_STRESS, (msg.nStress | 0) || 0));
    this.nStress = nS;
    for (let r = 0; r < nS; r++) {
      this.stressKappa[r] = clampFinite(msg.stressKappa?.[r], 0, 1e11, 0);
      const ai = msg.archIdx?.[r];
      this.archIdx[r] = Number.isInteger(ai) && ai >= 0 && ai < n ? ai : -1;
      this.archCoeff[r] = clampFinite(msg.archCoeff?.[r], -8, 8, 0);
      const base = r * PAIRS_PER_STRESS;
      for (let p = 0; p < PAIRS_PER_STRESS; p++) {
        const idx = base + p;
        const ii = msg.pairI?.[idx];
        const jj = msg.pairJ?.[idx];
        if (Number.isInteger(ii) && Number.isInteger(jj) && ii >= 0 && ii < n && jj >= 0 && jj < n) {
          this.pairI[idx] = ii;
          this.pairJ[idx] = jj;
          this.pairB[idx] = clampFinite(msg.pairB?.[idx], -32, 32, 0);
        } else {
          this.pairI[idx] = -1;
          this.pairJ[idx] = -1;
          this.pairB[idx] = 0;
        }
      }
    }

    if (reconfiguring) {
      this.q.fill(0);
      this.v.fill(0);
      this.rSav = Math.sqrt(C0_SAV);
      this.dcX1 = 0;
      this.dcY1 = 0;
      this.clearFdn();
      this.configured = true;
    }

    // Hertzian strike pulse parameters (at 2x oversampled rate)
    const etaLin = clampFinite(msg.etaLin, 0.02, 12.0, 1.0);
    const tauC = clampFinite(msg.tauCSec, 0.00025, 0.006, 0.00075);
    const omega1 = 2 * Math.PI * f1;
    this.omega1Ref = omega1;
    this.etaLinRef = etaLin;

    const osRate = sr * 2;
    const totalSubSteps = Math.max(4, Math.min(800, Math.round(tauC * osRate)));

    this.pulseStep = 0;
    this.pulseTotalSteps = totalSubSteps;
    this.pulseScale = (2.0 * etaLin * omega1) / totalSubSteps;

    // Output level & modal normalization
    this.targetLevel = clampFinite(msg.level, 0.01, 1.5, 0.5);
    if (!this.active) {
      this.outputLevel = this.targetLevel;
    }
    const velRef = Math.max(120, omega1 * Math.max(0.45, Math.min(4.5, Math.pow(etaLin, 0.72))));
    this.outScale = 0.22 / velRef;

    // Sample-rate-invariant 1-pole filter coefficients for B20 bronze spectral shaping
    const lpCoeff = (fc) => 1 - Math.exp((-2 * Math.PI * Math.min(fc, sr * 0.45)) / sr);
    const airRolloffHz = clampFinite(msg.airRolloffHz, 5000, 18000, 11600);
    const airScale = airRolloffHz / 11600;
    this.cWashHp = lpCoeff(3400);
    this.cWashLp = lpCoeff(5600);
    this.cSizHp = lpCoeff(Math.min(9000, 6200 * Math.sqrt(airScale)));
    this.cSizLp = lpCoeff(Math.min(16000, 9200 * airScale));
    this.cShimOutLp = lpCoeff(airRolloffHz);
    this.cClickLp = lpCoeff(Math.min(15000, 9800 * airScale));
    this.cClickHp = lpCoeff(3400);

    // Per-line FDN loop filters: HP ~2.1-3.2 kHz (keeps low-mid clean), LP ~7.0->4.8 kHz (natural HF darkening!)
    this.fdnLpCoeff[0] = lpCoeff(7000 * Math.sqrt(airScale));
    this.fdnLpCoeff[1] = lpCoeff(6200 * Math.sqrt(airScale));
    this.fdnLpCoeff[2] = lpCoeff(5400 * Math.sqrt(airScale));
    this.fdnLpCoeff[3] = lpCoeff(4800 * Math.sqrt(airScale));
    this.fdnHpCoeff[0] = lpCoeff(2100);
    this.fdnHpCoeff[1] = lpCoeff(2450);
    this.fdnHpCoeff[2] = lpCoeff(2800);
    this.fdnHpCoeff[3] = lpCoeff(3200);

    // Two-band B20 bronze shimmer decay constants (matched to real crash decay rates, VST-overrideable):
    //   - Lower bronze wash (3.4–6.5 kHz): ~ -18.5 dB/s (default tau ≈ 0.34..0.44 s)
    //   - Upper bronze sizzle (6.2–11 kHz): ~ -24..-25 dB/s (default tau ≈ 0.17..0.24 s)
    this.shimmerMix = clampFinite(msg.shimmerMix, 0, 1.0, 0.75);
    const bloomSec = clampFinite(msg.bloomSec, 0.004, 0.25, 0.045);
    this.bloomAlphaRise = 1 - Math.exp(-1 / Math.max(1, bloomSec * 0.40 * sr));
    this.bloomAttackAlpha = 1 - Math.exp(-1 / Math.max(1, Math.min(0.014, bloomSec * 0.45) * sr));
    const defaultWashTau = clampFinite(0.32 + 0.08 * Math.min(1.5, etaLin), 0.26, 0.44);
    const defaultSizzleTau = clampFinite(0.17 + 0.05 * Math.min(1.5, etaLin), 0.14, 0.25);
    const washTauSec = Number.isFinite(msg.washDecaySec)
      ? clampFinite(msg.washDecaySec, 0.015, 1.5, defaultWashTau)
      : defaultWashTau;
    const sizzleTauSec = Number.isFinite(msg.sizzleDecaySec)
      ? clampFinite(msg.sizzleDecaySec, 0.010, 0.8, defaultSizzleTau)
      : defaultSizzleTau;
    this.washAlphaFall = 1 - Math.exp(-1 / Math.max(1, washTauSec * sr));
    this.sizzleAlphaFall = 1 - Math.exp(-1 / Math.max(1, sizzleTauSec * sr));
    this.bloomAlphaFall = this.washAlphaFall;
    // Dense metallic FDN feedback capped by physical wash decay time (e.g. ~0.895 crash, ~0.72 closed hi-hat)
    const meanDelaySec = (this.fdnLen[0] + this.fdnLen[1] + this.fdnLen[2] + this.fdnLen[3]) / (4 * sr);
    const tauFbCap = Math.exp((-meanDelaySec * 4.2) / Math.max(0.015, washTauSec));
    this.fdnBaseFeedback = Math.min(tauFbCap, clampFinite(0.895 - 4.5 * avgZeta, 0.55, 0.895));

    // Seed two-band crash wash & sizzle envelopes proportionally to strike velocity
    // (free crashes stay linear on soft taps; rim-clamped hi-hats [washTau < 0.10 s] sizzle even on light taps!)
    const isClampedPair = washTauSec < 0.10;
    this.modalDryGain = isClampedPair ? 0.24 : 0.62;
    const crashDrive = isClampedPair
      ? Math.max(0, Math.min(1.0, (etaLin - 0.02) / 0.45))
      : Math.max(0, Math.min(1.0, (etaLin - 0.18) / 1.15));
    if (crashDrive > 0.01) {
      const strikeAmp = crashDrive * (0.85 + 0.22 * Math.min(1, etaLin / 2.2));
      this.washEnv = Math.max(this.washEnv, strikeAmp * 1.15);
      this.sizzleEnv = Math.max(this.sizzleEnv, strikeAmp * 1.65);
      this.bloomGate = Math.min(this.bloomGate, isClampedPair ? 0.65 : 0.38);
    }

    // Crisp metallic stick-tip attack transient (0..6 ms impact spike, peak RMS @ ~4 ms, crest factor ~3.9)
    const stickAttackMult = clampFinite(msg.stickAttackGain, 0, 2.0, 1.0);
    this.clickGain = clampFinite(msg.attackClickGain, 0, 0.45, 0.20) * this.targetLevel * 5.8 * stickAttackMult;
    this.clickStep = 0;
    this.clickTotal = Math.max(16, Math.min(400, Math.round(0.0065 * sr)));
    this.clickBp1 = 0;
    this.clickBp2 = 0;

    // Release any lingering choke when freshly struck
    this.chokeBoost = 1.0;
    this.chokeHoldSamples = 0;
    this.quietSamples = 0;
    this.active = true;
  }

  handleDamp(msg) {
    if (!this.active) return;
    const sr = Number.isFinite(sampleRate) && sampleRate > 8000 ? sampleRate : 48000;
    const strength = clampFinite(msg.strength, 0.05, 1.0, 0.65);
    const holdSec = clampFinite(msg.holdSec, 0.03, 0.5, 0.09);
    const targetBoost = 1 + 135 * strength * strength;
    if (targetBoost > this.chokeBoost) {
      this.chokeBoost = targetBoost;
    }
    this.chokeHoldSamples = Math.max(this.chokeHoldSamples, Math.round(holdSec * sr));
  }

  handleSilence() {
    this.active = false;
    this.q.fill(0);
    this.v.fill(0);
    this.rSav = Math.sqrt(C0_SAV);
    this.pulseStep = 0;
    this.pulseTotalSteps = 0;
    this.clickStep = 0;
    this.clickTotal = 0;
    this.chokeBoost = 1.0;
    this.chokeHoldSamples = 0;
    this.dcX1 = 0;
    this.dcY1 = 0;
    this.quietSamples = 0;
    this.clearFdn();
  }

  stepSav(dt, dampMult) {
    const n = this.nModes;
    const q = this.q;
    const v = this.v;
    const w2 = this.omega2;
    const damp = this.twoZetaOmega;
    const grad = this.grad;
    const psi = this.psi;
    const vBar0 = this.vBar0;
    const aVec = this.aVec;

    if (this.pulseStep < this.pulseTotalSteps) {
      const u = (this.pulseStep + 0.5) / this.pulseTotalSteps;
      const s = Math.sin(Math.PI * u);
      const dvBase = this.pulseScale * s * s;
      const exc = this.excWeights;
      for (let k = 0; k < n; k++) {
        v[k] += dvBase * exc[k];
      }
      this.pulseStep++;
      if (this.pulseStep === this.pulseTotalSteps) {
        this.recomputeRSav();
      }
    }

    for (let k = 0; k < n; k++) grad[k] = 0;

    let vPot = 0;
    const nS = this.nStress;
    const pairI = this.pairI;
    const pairJ = this.pairJ;
    const pairB = this.pairB;
    const archIdx = this.archIdx;
    const archCoeff = this.archCoeff;
    const stressKappa = this.stressKappa;

    for (let r = 0; r < nS; r++) {
      const base = r * PAIRS_PER_STRESS;
      let sr = 0;
      for (let p = 0; p < PAIRS_PER_STRESS; p++) {
        const idx = base + p;
        const i = pairI[idx];
        const j = pairJ[idx];
        if (i >= 0 && j >= 0) {
          sr += pairB[idx] * q[i] * q[j];
        }
      }
      const ai = archIdx[r];
      const ac = archCoeff[r];
      if (ai >= 0 && ac !== 0) {
        sr += ac * q[ai];
      }
      const kr = stressKappa[r];
      vPot += 0.5 * kr * sr * sr;

      const ksr = kr * sr;
      if (ksr !== 0) {
        for (let p = 0; p < PAIRS_PER_STRESS; p++) {
          const idx = base + p;
          const i = pairI[idx];
          const j = pairJ[idx];
          if (i >= 0 && j >= 0) {
            const b = pairB[idx];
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

    this.lastVPot = vPot;

    const invDenom = 1 / Math.sqrt(2 * vPot + C0_SAV);
    const halfDt = 0.5 * dt;
    const quarterDt2 = 0.25 * dt * dt;

    let num = this.rSav;
    let den = 1.0;

    for (let k = 0; k < n; k++) {
      const pk = grad[k] * invDenom;
      psi[k] = pk;
      const dk = 1 + halfDt * damp[k] * dampMult + quarterDt2 * w2[k];
      const invDk = 1 / dk;
      const vb0 = (v[k] - halfDt * w2[k] * q[k]) * invDk;
      const ak = halfDt * pk * invDk;
      vBar0[k] = vb0;
      aVec[k] = ak;
      num += halfDt * pk * vb0;
      den += halfDt * pk * ak;
    }

    const rBar = num / den;
    this.rSav = 2 * rBar - this.rSav;

    let outVel = 0;
    let hiVel = 0;
    const rad = this.radWeights;
    const hiSplit = n >> 1;
    for (let k = 0; k < n; k++) {
      const vBar = vBar0[k] - aVec[k] * rBar;
      v[k] = 2 * vBar - v[k];
      q[k] += dt * vBar;
      const rv = rad[k] * vBar;
      outVel += rv;
      if (k >= hiSplit) hiVel += rv;
    }
    this.lastHiVel = hiVel;

    return outVel;
  }

  /**
   * 4x4 Hadamard Metallic Bronze FDN + Two-Band Stress-Modulated Wave-Turbulence Shimmer:
   * Turns the live von Kármán membrane stress energy + upper Chladni modes into
   * dense, glittering 2–12 kHz B20 bronze wash that blooms organically, darkens
   * naturally as high frequencies decay faster (~24 dB/s vs ~14 dB/s mid-presence),
   * and chokes instantaneously when `chokeBoost > 1`.
   */
  stepMetallicShimmer(modalNorm, hiModalNorm, chokeBoost) {
    // 1. Track live von Kármán stress + two-band bronze decay envelopes
    const stressScale = Math.max(1e4, this.omega1Ref * this.omega1Ref * 0.85);
    const instStress = Math.tanh(Math.sqrt(this.lastVPot / stressScale) * 0.45);

    // When choked (felt pad / hand grab), drain all shimmer envelopes with a crisp ~12 ms felt-choke decay
    const isChoked = chokeBoost > 1.05;
    const chokeFall = isChoked ? Math.min(0.08, 0.0018 * Math.sqrt(chokeBoost)) : 0;
    const washFall = isChoked ? chokeFall : this.washAlphaFall;
    const sizzleFall = isChoked ? chokeFall : this.sizzleAlphaFall;

    if (!isChoked && instStress > this.nlStressEnv) {
      this.nlStressEnv += (instStress - this.nlStressEnv) * this.bloomAlphaRise;
    } else {
      this.nlStressEnv += ((isChoked ? 0 : instStress) - this.nlStressEnv) * washFall;
    }
    this.bloomGate += (1.0 - this.bloomGate) * this.bloomAttackAlpha;
    this.washEnv *= 1 - washFall;
    this.sizzleEnv *= 1 - sizzleFall;

    // Bloom swells the shimmer wash smoothly over ~18-40 ms after stick contact
    const bloomShape = 0.55 + 0.45 * this.bloomGate;
    const washDrive = this.shimmerMix * bloomShape * (0.95 * this.washEnv + 0.35 * this.nlStressEnv * this.washEnv);
    const sizzleDrive = this.shimmerMix * bloomShape * (1.05 * this.sizzleEnv + 0.40 * this.nlStressEnv * this.sizzleEnv);

    // 2. Band-shape turbulence into two B20 bronze shimmer bands (no raw 12-20 kHz white-noise hiss!)
    const wn = this.nextNoise();

    // Lower bronze wash band (~2.4–6.8 kHz): 2-pole HP + 2-pole LP
    this.washHp1 += this.cWashHp * (wn - this.washHp1);
    const wH1 = wn - this.washHp1;
    this.washHp2 += this.cWashHp * (wH1 - this.washHp2);
    const wH2 = wH1 - this.washHp2;
    this.washLp1 += this.cWashLp * (wH2 - this.washLp1);
    this.washLp2 += this.cWashLp * (this.washLp1 - this.washLp2);
    const washNoise = this.washLp2;

    // Upper bronze sizzle band (~6.2–10.8 kHz): 2-pole HP + 2-pole LP (tames 12–20 kHz cleanly!)
    this.sizHp1 += this.cSizHp * (wn - this.sizHp1);
    const sH1 = wn - this.sizHp1;
    this.sizHp2 += this.cSizHp * (sH1 - this.sizHp2);
    const sH2 = sH1 - this.sizHp2;
    this.sizLp1 += this.cSizLp * (sH2 - this.sizLp1);
    this.sizLp2 += this.cSizLp * (this.sizLp1 - this.sizLp2);
    const sizzleNoise = this.sizLp2;

    // Modulate turbulence with live modal vibration so shimmer swirls/beats organically with the plate
    const mod = 0.72 + 0.28 * Math.tanh(modalNorm * 4.5);
    const turbExc = (washNoise * washDrive * 1.35 + sizzleNoise * sizzleDrive * 1.95) * mod * 0.42;

    // Feed BOTH upper SAV modal velocity and shaped turbulence into 4x4 Hadamard metallic FDN
    const fdnIn = turbExc + hiModalNorm * (0.30 + 0.35 * this.shimmerMix);

    const i0 = this.fdnIdx[0];
    const i1 = this.fdnIdx[1];
    const i2 = this.fdnIdx[2];
    const i3 = this.fdnIdx[3];

    const y0 = this.fdnBuf0[i0];
    const y1 = this.fdnBuf1[i1];
    const y2 = this.fdnBuf2[i2];
    const y3 = this.fdnBuf3[i3];

    // Unitary 4x4 Hadamard mixing matrix (0.5 * H4) — maximally dense metallic reflections!
    const h0 = 0.5 * (y0 + y1 + y2 + y3);
    const h1 = 0.5 * (y0 - y1 + y2 - y3);
    const h2 = 0.5 * (y0 + y1 - y2 - y3);
    const h3 = 0.5 * (y0 - y1 - y2 + y3);

    // Feedback drops sharply under viscoelastic choking
    const fb =
      chokeBoost > 1.05
        ? this.fdnBaseFeedback / (1 + 0.14 * (chokeBoost - 1))
        : this.fdnBaseFeedback;

    // Sample-rate-invariant per-line HF bronze damping + low-cut inside loop
    const lp0 = (this.fdnLp[0] += this.fdnLpCoeff[0] * (h0 - this.fdnLp[0]));
    const lp1 = (this.fdnLp[1] += this.fdnLpCoeff[1] * (h1 - this.fdnLp[1]));
    const lp2 = (this.fdnLp[2] += this.fdnLpCoeff[2] * (h2 - this.fdnLp[2]));
    const lp3 = (this.fdnLp[3] += this.fdnLpCoeff[3] * (h3 - this.fdnLp[3]));

    const hp0 = lp0 - (this.fdnHp[0] += this.fdnHpCoeff[0] * (lp0 - this.fdnHp[0]));
    const hp1 = lp1 - (this.fdnHp[1] += this.fdnHpCoeff[1] * (lp1 - this.fdnHp[1]));
    const hp2 = lp2 - (this.fdnHp[2] += this.fdnHpCoeff[2] * (lp2 - this.fdnHp[2]));
    const hp3 = lp3 - (this.fdnHp[3] += this.fdnHpCoeff[3] * (lp3 - this.fdnHp[3]));

    this.fdnBuf0[i0] = hp0 * fb + fdnIn;
    this.fdnBuf1[i1] = hp1 * fb - fdnIn * 0.88;
    this.fdnBuf2[i2] = hp2 * fb + fdnIn * 0.94;
    this.fdnBuf3[i3] = hp3 * fb - fdnIn * 0.82;

    this.fdnIdx[0] = i0 + 1 >= this.fdnLen[0] ? 0 : i0 + 1;
    this.fdnIdx[1] = i1 + 1 >= this.fdnLen[1] ? 0 : i1 + 1;
    this.fdnIdx[2] = i2 + 1 >= this.fdnLen[2] ? 0 : i2 + 1;
    this.fdnIdx[3] = i3 + 1 >= this.fdnLen[3] ? 0 : i3 + 1;

    // FDN-dominant metallic bronze wash + 2-pole air-rolloff (~10.4 kHz) so 12-20 kHz sits naturally at ~-8.5 dB
    const fdnOut = 0.34 * (y0 - y1 + y2 - y3);
    const rawShim = fdnOut * 0.96 + (sizzleNoise * sizzleDrive * mod * 0.18);
    this.shimOutLp1 += this.cShimOutLp * (rawShim - this.shimOutLp1);
    this.shimOutLp2 += this.cShimOutLp * (this.shimOutLp1 - this.shimOutLp2);
    return this.shimOutLp2;
  }

  process(_inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;
    const nFrames = out.length;

    if (!this.active || this.nModes <= 0) {
      out.fill(0);
      return true;
    }

    const sr = Number.isFinite(sampleRate) && sampleRate > 8000 ? sampleRate : 48000;
    const dtSub = 0.5 / sr; // 2x oversampling
    const dcR = Math.exp((-2 * Math.PI * 28) / sr);
    let blockPeak = 0;

    for (let i = 0; i < nFrames; i++) {
      if (this.chokeHoldSamples > 0) {
        this.chokeHoldSamples--;
      } else if (this.chokeBoost > 1.001) {
        this.chokeBoost = 1.0 + (this.chokeBoost - 1.0) * 0.996;
      } else {
        this.chokeBoost = 1.0;
      }

      this.outputLevel += (this.targetLevel - this.outputLevel) * 0.008;

      // 1. 2x oversampled VK-Modal SAV integration
      const v0 = this.stepSav(dtSub, this.chokeBoost);
      const v1 = this.stepSav(dtSub, this.chokeBoost);
      const modalNorm = 0.5 * (v0 + v1) * this.outScale;
      const hiModalNorm = this.lastHiVel * this.outScale;

      // 2. Nonlinearly-driven 4x4 Hadamard Metallic Bronze Shimmer FDN
      const shimmerSample = this.stepMetallicShimmer(modalNorm, hiModalNorm, this.chokeBoost);

      let sample = (modalNorm * (this.modalDryGain ?? 0.62) + shimmerSample * 1.88) * this.outputLevel;

      // 3. Crisp metallic stick-tip attack transient (first ~5 ms, sharp onset peak -> natural decay)
      if (this.clickStep < this.clickTotal) {
        const u = this.clickStep / this.clickTotal;
        const env = Math.sin(Math.PI * Math.min(1, u * 4)) * Math.exp(-3.2 * u);
        const wn = this.nextNoise();
        this.clickBp1 += this.cClickLp * (wn - this.clickBp1);
        this.clickBp2 += this.cClickHp * (this.clickBp1 - this.clickBp2);
        sample += (this.clickBp1 - this.clickBp2) * env * this.clickGain;
        this.clickStep++;
      }

      // DC blocker + gentle soft-clip saturation (auto-recover if any non-finite occurs)
      const dcOut = sample - this.dcX1 + dcR * this.dcY1;
      if (!Number.isFinite(dcOut)) {
        this.dcX1 = 0;
        this.dcY1 = 0;
        out[i] = 0;
        continue;
      }
      this.dcX1 = sample;
      this.dcY1 = dcOut;

      const safe = Math.tanh(dcOut * 1.15);
      out[i] = safe;
      const absS = Math.abs(safe);
      if (absS > blockPeak) blockPeak = absS;
    }

    if (blockPeak < 1e-5 && this.pulseStep >= this.pulseTotalSteps && this.clickStep >= this.clickTotal) {
      this.quietSamples += nFrames;
      if (this.quietSamples > sr * 0.35) {
        this.active = false;
        this.q.fill(0);
        this.v.fill(0);
        this.rSav = Math.sqrt(C0_SAV);
        this.clearFdn();
      }
    } else {
      this.quietSamples = 0;
    }

    return true;
  }
}

registerProcessor('physbox-vk-plate', VkPlateProcessor);
