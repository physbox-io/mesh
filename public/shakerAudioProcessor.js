// ---------------------------------------------------------------------------
// Real-Time PhISEM Granular Shaker & Idiophone AudioWorklet (`physbox-shaker`)
// ---------------------------------------------------------------------------
//
// Sample-accurate physically informed stochastic event modeling (Cook 1997):
//   - Poisson / burst micro-impact impulse stream + optional periodic ratchet
//     click generator (guiro) + cavity rebound double-attack ("ch-shh" maraca)
//   - Grain-material spectral shaping (highpass/lowpass tilt)
//   - 3-band parallel RBJ bandpass biquad shell/cavity resonators
//   - 6-partial high-Q metallic jingle/bell modal resonator bank (tambourine /
//     sleigh bells)
//   - Zero output when stationary; smooth parameter ramping; synchronous
//     instant silence on `SILENCE` message.
// ---------------------------------------------------------------------------

const MAX_SHELL_BANDS = 3;
const MAX_JINGLE_PARTIALS = 6;
const REBOUND_BUF_LEN = 4096; // ~85 ms at 48 kHz, ~42 ms at 96 kHz
const REF_SR = 48000;

function clampFinite(v, lo, hi, fallback) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Pure DSP core class so both AudioWorkletProcessor and Node/Vitest tests can
 * exercise the exact sample-accurate synthesis engine.
 */
class ShakerDspCore {
  constructor(sr) {
    this.sr = clampFinite(sr, 8000, 192000, REF_SR);
    this.rng = 0x9e3779b9;

    // Live target & smoothed parameters
    this.active = false;
    this.targetGain = 0;
    this.curGain = 0;
    this.targetEventRateHz = 0;
    this.curEventRateHz = 0;
    this.targetBurstEnergy = 0;
    this.periodicRateHz = 0;
    this.brightness = 0.55;
    this.systemDecayMul = 0.9994;
    this.grainDecayMul = 0.985;
    this.jingleMix = 0;
    this.reboundDelaySamples = 0;

    // Dynamic granular envelopes
    this.shakeEnergy = 0;
    this.grainEnv = 0;
    this.ratchetPhase = 0;

    // Circular delay buffer for maraca cavity rebound double-attack ("ch-shh")
    this.reboundBuf = new Float32Array(REBOUND_BUF_LEN);
    this.reboundWriteIdx = 0;

    // Grain spectral tilt filter state
    this.tiltLp = 0;
    this.tiltHpPrevX = 0;
    this.tiltHpPrevY = 0;

    // 3-band shell/cavity RBJ bandpass biquad state
    this.bandCount = MAX_SHELL_BANDS;
    this.b0 = new Float64Array(MAX_SHELL_BANDS);
    this.b1 = new Float64Array(MAX_SHELL_BANDS);
    this.b2 = new Float64Array(MAX_SHELL_BANDS);
    this.a1 = new Float64Array(MAX_SHELL_BANDS);
    this.a2 = new Float64Array(MAX_SHELL_BANDS);
    this.bGain = new Float64Array(MAX_SHELL_BANDS);
    this.bx1 = new Float64Array(MAX_SHELL_BANDS);
    this.bx2 = new Float64Array(MAX_SHELL_BANDS);
    this.by1 = new Float64Array(MAX_SHELL_BANDS);
    this.by2 = new Float64Array(MAX_SHELL_BANDS);

    // 6-partial high-Q metallic jingle/bell modal resonator state
    this.jingleCount = 0;
    this.jb0 = new Float64Array(MAX_JINGLE_PARTIALS);
    this.ja1 = new Float64Array(MAX_JINGLE_PARTIALS);
    this.ja2 = new Float64Array(MAX_JINGLE_PARTIALS);
    this.jGain = new Float64Array(MAX_JINGLE_PARTIALS);
    this.jy1 = new Float64Array(MAX_JINGLE_PARTIALS);
    this.jy2 = new Float64Array(MAX_JINGLE_PARTIALS);

    // Output DC blocker
    this.dcX1 = 0;
    this.dcY1 = 0;

    // Initialize default shell bands
    this.configureShellBands([
      { freqHz: 1100, q: 2.2, gain: 0.45 },
      { freqHz: 2300, q: 3.4, gain: 1.0 },
      { freqHz: 4800, q: 2.5, gain: 0.7 },
    ]);
  }

  nextRand() {
    let x = this.rng | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rng = x >>> 0;
    return (this.rng & 0x7fffffff) / 0x7fffffff;
  }

  configureShellBands(bands) {
    const nyquist = this.sr * 0.45;
    const count = Math.min(MAX_SHELL_BANDS, Array.isArray(bands) ? bands.length : 0);
    this.bandCount = count;
    for (let i = 0; i < count; i++) {
      const band = bands[i];
      const fc = clampFinite(band && band.freqHz, 80, nyquist, 1800);
      const q = clampFinite(band && band.q, 0.5, 25, 2.8);
      const g = clampFinite(band && band.gain, 0, 2.0, 0.7);
      const w0 = (2 * Math.PI * fc) / this.sr;
      const cosW0 = Math.cos(w0);
      const sinW0 = Math.sin(w0);
      const alpha = sinW0 / (2 * q);
      const a0 = 1 + alpha;
      // Constant-0-dB peak gain bandpass (RBJ)
      this.b0[i] = alpha / a0;
      this.b1[i] = 0;
      this.b2[i] = -alpha / a0;
      this.a1[i] = (-2 * cosW0) / a0;
      this.a2[i] = (1 - alpha) / a0;
      this.bGain[i] = g;
    }
  }

  configureJingles(partials) {
    const nyquist = this.sr * 0.45;
    const count = Math.min(MAX_JINGLE_PARTIALS, Array.isArray(partials) ? partials.length : 0);
    this.jingleCount = count;
    for (let i = 0; i < count; i++) {
      const p = partials[i];
      const fc = clampFinite(p && p.freqHz, 1200, nyquist, 4500);
      const q = clampFinite(p && p.q, 8, 220, 48);
      const g = clampFinite(p && p.gain, 0, 2.0, 0.75);
      const w0 = (2 * Math.PI * fc) / this.sr;
      // Pole radius r = exp(-pi * f / (Q * sr))
      const r = Math.exp((-Math.PI * fc) / (q * this.sr));
      this.jb0[i] = (1 - r) * Math.sin(w0) * 3.4;
      this.ja1[i] = -2 * r * Math.cos(w0);
      this.ja2[i] = r * r;
      this.jGain[i] = g;
    }
  }

  applyUpdate(msg) {
    if (!msg || typeof msg !== 'object') return;
    const active = !!msg.active;
    this.active = active;
    this.targetGain = active ? clampFinite(msg.gain, 0, 1.5, 0) : 0;
    this.targetEventRateHz = active ? clampFinite(msg.eventRateHz, 0, 6000, 0) : 0;
    this.targetBurstEnergy = active ? clampFinite(msg.burstEnergy, 0, 2.0, 0) : 0;
    this.periodicRateHz = active ? clampFinite(msg.periodicRateHz, 0, 800, 0) : 0;
    this.brightness = clampFinite(msg.brightness, 0.05, 0.98, 0.55);
    if (active) {
      this.jingleMix = clampFinite(msg.jingleMix, 0, 1, 0);
    }

    const sysDecaySec = clampFinite(msg.systemDecaySec, 0.01, 0.8, 0.055);
    const grainDecaySec = clampFinite(msg.grainDecaySec, 0.0005, 0.025, 0.0028);
    this.systemDecayMul = Math.exp(-1 / (this.sr * sysDecaySec));
    this.grainDecayMul = Math.exp(-1 / (this.sr * grainDecaySec));

    const reboundMs = clampFinite(msg.reboundDelayMs, 0, 40, 0);
    this.reboundDelaySamples = Math.min(
      REBOUND_BUF_LEN - 2,
      Math.max(0, Math.round((reboundMs * 0.001) * this.sr)),
    );

    if (active && this.targetBurstEnergy > this.shakeEnergy) {
      this.shakeEnergy = Math.min(2.0, this.shakeEnergy + (this.targetBurstEnergy - this.shakeEnergy) * 0.72);
    }

    if (Array.isArray(msg.shellBands) && msg.shellBands.length > 0) {
      this.configureShellBands(msg.shellBands);
    }
    if (Array.isArray(msg.jinglePartials)) {
      this.configureJingles(msg.jinglePartials);
    }
  }

  silenceNow() {
    this.active = false;
    this.targetGain = 0;
    this.curGain = 0;
    this.targetEventRateHz = 0;
    this.curEventRateHz = 0;
    this.targetBurstEnergy = 0;
    this.periodicRateHz = 0;
    this.shakeEnergy = 0;
    this.grainEnv = 0;
    this.ratchetPhase = 0;
    this.reboundBuf.fill(0);
    this.tiltLp = 0;
    this.tiltHpPrevX = 0;
    this.tiltHpPrevY = 0;
    this.bx1.fill(0);
    this.bx2.fill(0);
    this.by1.fill(0);
    this.by2.fill(0);
    this.jy1.fill(0);
    this.jy2.fill(0);
    this.dcX1 = 0;
    this.dcY1 = 0;
  }

  processBlock(out) {
    const n = out.length;
    const invSr = 1 / this.sr;

    // Fast path: completely quiet and inactive -> zero output
    if (
      !this.active &&
      this.curGain < 1e-6 &&
      this.shakeEnergy < 1e-6 &&
      this.grainEnv < 1e-6
    ) {
      let jingleEnergy = 0;
      for (let j = 0; j < this.jingleCount; j++) {
        jingleEnergy += Math.abs(this.jy1[j]) + Math.abs(this.jy2[j]);
      }
      if (jingleEnergy < 1e-6) {
        out.fill(0);
        return;
      }
    }

    const gainSmooth = 1 - Math.exp(-1 / (this.sr * 0.012));
    const rateSmooth = 1 - Math.exp(-1 / (this.sr * 0.015));
    const srRatio = REF_SR / this.sr;
    const lpPole48 = 1 - (0.08 + 0.55 * (1 - this.brightness));
    const lpCoeff = 1 - Math.pow(Math.max(0.05, Math.min(0.99, lpPole48)), srRatio);
    const hpPole = Math.pow(0.86, srRatio);
    const dcPole = Math.pow(0.995, srRatio);
    const hpMix = 0.25 + 0.75 * this.brightness;
    const hasRebound = this.reboundDelaySamples > 16;

    for (let i = 0; i < n; i++) {
      this.curGain += (this.targetGain - this.curGain) * gainSmooth;
      this.curEventRateHz += (this.targetEventRateHz - this.curEventRateHz) * rateSmooth;

      // Sustain or decay macro shake energy
      if (this.active) {
        this.shakeEnergy = Math.max(
          this.shakeEnergy * this.systemDecayMul,
          this.targetBurstEnergy * 0.65,
        );
      } else {
        this.shakeEnergy *= this.systemDecayMul;
      }

      // 1. Stochastic PhISEM micro-impact impulse generation
      let impulse = 0;
      const prob = Math.min(0.82, this.curEventRateHz * invSr);
      if (prob > 0 && this.nextRand() < prob) {
        const amp = (0.45 + 0.55 * this.nextRand()) * (this.nextRand() < 0.5 ? -1 : 1);
        impulse += amp * (0.25 + 0.85 * this.shakeEnergy);
        this.grainEnv = Math.min(1.6, this.grainEnv + Math.abs(amp) * (0.35 + 0.65 * this.shakeEnergy));
      }

      // 2. Periodic ratchet click generator (guiro)
      if (this.periodicRateHz > 0) {
        const jitter = 0.92 + 0.16 * this.nextRand();
        this.ratchetPhase += this.periodicRateHz * jitter * invSr;
        if (this.ratchetPhase >= 1.0) {
          this.ratchetPhase -= 1.0;
          const click = (0.7 + 0.3 * this.nextRand()) * (0.4 + 0.7 * this.shakeEnergy);
          impulse += click;
          this.grainEnv = Math.min(1.8, this.grainEnv + click * 0.9);
        }
      }

      // 3. Maraca cavity rebound settle-tail: delay only the macro burst envelope (never the raw
      //    impulse waveform, which would create a fixed-period comb-filter drone!)
      if (hasRebound) {
        const readIdx = (this.reboundWriteIdx - this.reboundDelaySamples + REBOUND_BUF_LEN) & (REBOUND_BUF_LEN - 1);
        const delayedEnv = this.reboundBuf[readIdx];
        this.reboundBuf[this.reboundWriteIdx] = Math.abs(impulse);
        this.reboundWriteIdx = (this.reboundWriteIdx + 1) & (REBOUND_BUF_LEN - 1);
        if (delayedEnv > 0.01) {
          this.grainEnv = Math.min(1.6, this.grainEnv + delayedEnv * 0.32);
        }
      }

      this.grainEnv *= this.grainDecayMul;
      // Combine sharp micro-impulse with enveloped grain-collision texture (impulses lead so grains stay crisp, not droney)
      const white = this.nextRand() * 2 - 1;
      const rawExc = impulse * 0.85 + white * this.grainEnv * 0.16;

      // 4. Grain-material spectral tilt
      this.tiltLp += (rawExc - this.tiltLp) * lpCoeff;
      const hp = rawExc - this.tiltHpPrevX + hpPole * this.tiltHpPrevY;
      this.tiltHpPrevX = rawExc;
      this.tiltHpPrevY = hp;
      const exc = this.tiltLp * (1 - hpMix) + hp * hpMix;

      // 5. 3-band parallel shell/cavity biquad resonators
      let shellOut = 0;
      for (let b = 0; b < this.bandCount; b++) {
        const y =
          this.b0[b] * exc +
          this.b1[b] * this.bx1[b] +
          this.b2[b] * this.bx2[b] -
          this.a1[b] * this.by1[b] -
          this.a2[b] * this.by2[b];
        this.bx2[b] = this.bx1[b];
        this.bx1[b] = exc;
        this.by2[b] = this.by1[b];
        this.by1[b] = y;
        shellOut += y * this.bGain[b];
      }

      // 6. Metallic jingle/bell high-Q modal bank (tambourine / sleigh bells).
      // Scale excitation by curGain so high-Q metallic modes ring out smoothly when motion stops
      // without any post-gain step discontinuity or click.
      let jingleOut = 0;
      if (this.jingleCount > 0 && this.jingleMix > 0.001) {
        const jExc = (impulse * 1.15 + exc * 0.35) * this.curGain;
        for (let j = 0; j < this.jingleCount; j++) {
          const y = this.jb0[j] * jExc - this.ja1[j] * this.jy1[j] - this.ja2[j] * this.jy2[j];
          this.jy2[j] = this.jy1[j];
          this.jy1[j] = y;
          jingleOut += y * this.jGain[j];
        }
        jingleOut *= 1.85;
      }

      const mixed = (shellOut * this.curGain * (1 - this.jingleMix * 0.55) + jingleOut * this.jingleMix) * 3.6;

      // Output DC blocker
      const dcY = mixed - this.dcX1 + dcPole * this.dcY1;
      this.dcX1 = mixed;
      this.dcY1 = dcY;

      // Soft limiter to guarantee bounded [-0.95, 0.95] PCM with zero clipping/NaN
      const safe = Number.isFinite(dcY) ? Math.tanh(dcY * 0.85) * 0.92 : 0;
      out[i] = safe;
    }
  }
}

if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
  class ShakerAudioProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      const sr = typeof sampleRate === 'number' && sampleRate > 8000 ? sampleRate : REF_SR;
      this.core = new ShakerDspCore(sr);
      this.port.onmessage = (e) => {
        const msg = e && e.data;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'SILENCE') {
          this.core.silenceNow();
        } else if (msg.type === 'UPDATE') {
          this.core.applyUpdate(msg);
        }
      };
    }

    process(_inputs, outputs) {
      const output = outputs[0];
      if (output && output[0]) {
        this.core.processBlock(output[0]);
      }
      return true;
    }
  }

  registerProcessor('physbox-shaker', ShakerAudioProcessor);
}

if (typeof globalThis !== 'undefined') {
  globalThis.__PhysBoxShakerDspCore = ShakerDspCore;
}
