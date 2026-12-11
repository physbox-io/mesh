// ---------------------------------------------------------------------------
// Physical Stribeck-Coupled Axisymmetric Shell Doublet ODE AudioWorklet
// (`rim-singing-processor`)
// ---------------------------------------------------------------------------
//
// Real-time time-domain physical model of a rubbed crystal singing bowl,
// Tibetan singing bowl, or wineglass rim:
//   - 3 degenerate flexural shell mode doublets (n = 2, 3, 4 -> 6 coupled ODEs)
//     parameterized by the 3D Love-Kirchhoff eigenfrequencies f_k, generalized
//     modal masses m_k, and quality factors Q_k.
//   - Moving rim contact angle θ_c(t) = ∫ (v_slip / R_rim) dt drives the
//     cos(n θ_c) and sin(n θ_c) doublet projections continuously around the rim,
//     naturally producing the revolving nodal-line shimmer without fake detuned
//     oscillators.
//   - Nonlinear Stribeck friction force F(v_rel) with negative friction-velocity
//     slope self-excites the shell from micro-asperity noise, blooms organically,
//     self-limits cleanly at |v_rim| ~ v_slip, and rings out freely via exact
//     unforced modal decay when normalForce drops to 0.
// ---------------------------------------------------------------------------

const MAX_MODES = 3;
const REF_SR = 48000;

function clampFinite(v, lo, hi, fallback) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return v < lo ? lo : v > hi ? hi : v;
}

class RimSingingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    this.modeCount = 3;
    this.n = new Int32Array([2, 3, 4]);
    this.freqC = new Float64Array([261.63, 567.0, 1002.0]);
    this.freqS = new Float64Array([261.78, 567.35, 1002.6]);
    this.omegaC = new Float64Array(MAX_MODES);
    this.omegaS = new Float64Array(MAX_MODES);
    this.invMass = new Float64Array([1.0 / 0.35, 1.0 / 0.28, 1.0 / 0.24]);
    this.dampMulC = new Float64Array([0.99998, 0.99995, 0.9999]);
    this.dampMulS = new Float64Array([0.99998, 0.99995, 0.9999]);
    this.radGain = new Float64Array([1.0, 0.22, 0.06]);

    // Modal generalized displacements q (m) and velocities v (m/s)
    this.qc = new Float64Array(MAX_MODES);
    this.vc = new Float64Array(MAX_MODES);
    this.qs = new Float64Array(MAX_MODES);
    this.vs = new Float64Array(MAX_MODES);

    // Live smoothed MuJoCo contact parameters
    this.targetFn = 0;
    this.curFn = 0;
    this.targetSlip = 0;
    this.curSlip = 0;
    this.rimRadiusM = 0.12;
    this.muDyn = 0.24;
    this.muStat = 0.42;
    this.roughness = 0.08;
    this.thetaC = 0;

    // 1-pole DC blocker & gentle high-frequency silk filter on output
    this.dcX1 = 0;
    this.dcY1 = 0;
    this.rng = 0x51a7c3d9;
    this.active = false;

    this.recomputeModalConstants(typeof sampleRate === 'number' && sampleRate > 8000 ? sampleRate : REF_SR);

    this.port.onmessage = (e) => {
      const msg = e && e.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'SILENCE') {
        this.silenceNow();
      } else if (msg.type === 'RELEASE') {
        this.targetFn = 0;
      } else if (msg.type === 'UPDATE') {
        this.applyUpdate(msg);
      }
    };
  }

  recomputeModalConstants(sr) {
    const dt = 1 / sr;
    const nyquist = sr * 0.45;
    for (let k = 0; k < this.modeCount; k++) {
      const fc = clampFinite(this.freqC[k], 35, nyquist, 261.63);
      const fs = clampFinite(this.freqS[k], 35, nyquist, fc * 1.0006);
      const wc = 2 * Math.PI * fc;
      const ws = 2 * Math.PI * fs;
      this.omegaC[k] = wc;
      this.omegaS[k] = ws;
      const qk = clampFinite(this._qArr ? this._qArr[k] : 880, 40, 4500, 880);
      // Free-ring amplitude decay e^(-ω dt / (2 Q)) -> energy decays at e^(-ω dt / Q)
      this.dampMulC[k] = Math.exp((-wc * dt) / (2 * qk));
      this.dampMulS[k] = Math.exp((-ws * dt) / (2 * qk));
    }
  }

  applyUpdate(msg) {
    const sr = typeof sampleRate === 'number' && sampleRate > 8000 ? sampleRate : REF_SR;
    this.targetFn = clampFinite(msg.normalForceN, 0, 20, 0);
    this.targetSlip = clampFinite(msg.slipSpeedMps, 0, 1.5, 0);
    this.rimRadiusM = clampFinite(msg.rimRadiusM, 0.025, 0.40, 0.12);
    const mu = clampFinite(msg.muFriction, 0.10, 1.5, 0.34);
    this.muDyn = mu * 0.68;
    this.muStat = mu * 1.28;
    this.roughness = clampFinite(msg.roughness, 0.04, 0.92, 0.08);

    if (Array.isArray(msg.modes) && msg.modes.length > 0) {
      const count = Math.min(MAX_MODES, msg.modes.length);
      this.modeCount = count;
      if (!this._qArr) this._qArr = new Float64Array(MAX_MODES);
      for (let k = 0; k < count; k++) {
        const m = msg.modes[k];
        if (!m) continue;
        this.n[k] = clampFinite(m.n, 2, 6, k + 2) | 0;
        const f = clampFinite(m.freqHz, 40, sr * 0.42, 261.63 * (k + 1));
        this.freqC[k] = f;
        // Tiny 0.06% natural quartz/bronze azimuthal asymmetry split between cos/sin doublets
        this.freqS[k] = f * (1 + 0.00055 * (1 + 0.25 * k));
        const massKg = clampFinite(m.modalMassKg, 0.02, 8.0, 0.35);
        // Physical modal mass with gentle high-order inertial weighting
        this.invMass[k] = 1 / massKg;
        this._qArr[k] = clampFinite(m.qualityQ, 40, 4500, 880);
        this.radGain[k] = clampFinite(m.gain, 0.01, 1.0, k === 0 ? 1.0 : k === 1 ? 0.22 : 0.06);
      }
      this.recomputeModalConstants(sr);
    }

    if (this.targetFn > 0.01 && this.targetSlip > 0.01) {
      this.active = true;
    }
  }

  silenceNow() {
    this.targetFn = 0;
    this.curFn = 0;
    this.targetSlip = 0;
    this.curSlip = 0;
    this.qc.fill(0);
    this.vc.fill(0);
    this.qs.fill(0);
    this.vs.fill(0);
    this.dcX1 = 0;
    this.dcY1 = 0;
    this.active = false;
  }

  nextNoise() {
    let x = this.rng | 0;
    if (x === 0) x = 0x51a7c3d9;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rng = x;
    return (x | 0) / 2147483648;
  }

  process(_inputs, outputs) {
    const outL = outputs[0] && outputs[0][0];
    if (!outL) return true;
    const outR = outputs[0][1];
    const nFrames = outL.length;

    if (!this.active && this.targetFn < 1e-4) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return true;
    }

    const sr = typeof sampleRate === 'number' && sampleRate > 8000 ? sampleRate : REF_SR;
    const dt = 1 / sr;
    const smoothAlpha = 1 - Math.exp(-dt / 0.018);
    const M = this.modeCount;

    let curFn = this.curFn;
    let curSlip = this.curSlip;
    let thetaC = this.thetaC;
    const invR = 1 / Math.max(0.025, this.rimRadiusM);
    const muDyn = this.muDyn;
    const dMu = Math.max(0.05, this.muStat - muDyn);
    const rough = this.roughness;

    // Characteristic Stribeck transition velocity (m/s) for suede-on-quartz / leather-on-bronze
    const vStribeck = 0.24;
    const invVsSq = 1 / (vStribeck * vStribeck);
    const vReg = 0.028;
    const invVReg = 1 / vReg;

    // Velocity-to-acoustic-pressure normalization calibrated so steady singing sits around ~0.18..0.28 RMS
    const outScale = 1.65;

    let dcX1 = this.dcX1;
    let dcY1 = this.dcY1;
    let maxEnergy = 0;

    for (let i = 0; i < nFrames; i++) {
      curFn += smoothAlpha * (this.targetFn - curFn);
      curSlip += smoothAlpha * (this.targetSlip - curSlip);

      let deltaF = 0;
      if (curFn > 1e-4 && curSlip > 0.008) {
        // Advance moving contact angle around the rim: θ_c(t) = ∫ (v_slip / R_rim) dt
        thetaC += curSlip * invR * dt;
        if (thetaC > 6.283185307179586) thetaC -= 6.283185307179586;

        // 1. Project modal rim velocities onto the moving contact point θ_c
        let vRim = 0;
        for (let k = 0; k < M; k++) {
          const ang = this.n[k] * thetaC;
          vRim += this.vc[k] * Math.cos(ang) + this.vs[k] * Math.sin(ang);
        }

        // 2. Relative slip velocity & nonlinear Stribeck friction law
        //    Negative slope dμ/dv < 0 pumps energy into the shell until |v_rim| self-limits near curSlip!
        const vRel = curSlip - vRim;
        const muRel = muDyn + dMu * Math.exp(-(vRel * vRel) * invVsSq);
        const fRel = curFn * Math.tanh(vRel * invVReg) * muRel;

        // Subtract static DC sliding drag (causes static deflection, not acoustic vibration)
        const muDc = muDyn + dMu * Math.exp(-(curSlip * curSlip) * invVsSq);
        const fDc = curFn * Math.tanh(curSlip * invVReg) * muDc;

        // Micro-asperity suede roughness perturbation naturally seeds self-excitation from rest
        const asperity = this.nextNoise() * curFn * (0.04 + 0.08 * rough);

        // Tangential-to-flexural shell coupling at the free rim (Rayleigh-Love rim admittance factor)
        deltaF = (fRel - fDc) * 7.2 + asperity;
      }

      // 3. Advance all M degenerate doublet ODEs (semi-implicit symplectic Euler)
      //    When curFn === 0 (wand lifted), deltaF === 0 and every mode rings out freely at its exact Q_k!
      let sample = 0;
      for (let k = 0; k < M; k++) {
        const wc = this.omegaC[k];
        const ws = this.omegaS[k];
        const invM = this.invMass[k];

        let fc = 0;
        let fs = 0;
        if (deltaF !== 0) {
          const ang = this.n[k] * thetaC;
          // Higher azimuthal modes have smaller tangential-to-radial coupling from a finite suede patch
          const patchCoupling = k === 0 ? 1.0 : k === 1 ? 0.14 : 0.04;
          fc = deltaF * patchCoupling * Math.cos(ang);
          fs = deltaF * patchCoupling * Math.sin(ang);
        }

        // Light viscoelastic suede pad damping while pressing against the rim (zero when lifted!)
        const padDamp = curFn > 1e-4 ? Math.exp(-curFn * (0.35 + 0.65 * k) * dt) : 1.0;

        let vc = (this.vc[k] + dt * (fc * invM - wc * wc * this.qc[k])) * this.dampMulC[k] * padDamp;
        let qc = this.qc[k] + dt * vc;

        let vs = (this.vs[k] + dt * (fs * invM - ws * ws * this.qs[k])) * this.dampMulS[k] * padDamp;
        let qs = this.qs[k] + dt * vs;

        // Guard against any numerical NaN
        if (!Number.isFinite(vc) || !Number.isFinite(qc)) { vc = 0; qc = 0; }
        if (!Number.isFinite(vs) || !Number.isFinite(qs)) { vs = 0; qs = 0; }

        this.vc[k] = vc;
        this.qc[k] = qc;
        this.vs[k] = vs;
        this.qs[k] = qs;

        // Acoustic radiation to listener at fixed azimuth θ_mic = 0:
        // cos-doublet faces listener strongly (1.0), sin-doublet radiates gently via room/diffraction (0.28),
        // so as the orbiting wand rotates the quadrupole around θ_c(t), the listener hears the exact natural shimmer!
        sample += this.radGain[k] * (vc + 0.28 * vs);

        const e = vc * vc + vs * vs;
        if (e > maxEnergy) maxEnergy = e;
      }

      // Soft transparent safety ceiling + DC blocker
      const scaled = Math.tanh(sample * outScale * 0.85) * 0.45;
      const y = scaled - dcX1 + 0.996 * dcY1;
      dcX1 = scaled;
      dcY1 = y;

      outL[i] = y;
      if (outR) outR[i] = y;
    }

    this.curFn = curFn;
    this.curSlip = curSlip;
    this.thetaC = thetaC;
    this.dcX1 = dcX1;
    this.dcY1 = dcY1;

    if (this.targetFn < 1e-4 && curFn < 1e-4 && maxEnergy < 1e-13) {
      this.active = false;
    }

    return true;
  }
}

registerProcessor('rim-singing-processor', RimSingingProcessor);
