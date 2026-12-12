// ---------------------------------------------------------------------------
// Off-Main-Thread 2x-Oversampled Time-Domain Bowed & Plucked String Waveguide
// (McIntyre-Schumacher-Woodhouse + Friedlander-Keller Stick-Slip + 2-Pol Pluck)
// ---------------------------------------------------------------------------
//
// Loaded from same-origin `/bowedStringProcessor.js` by `modalAudioWorklet.ts`.
// Each bowed or plucked string slot owns one processor instance feeding directly
// into that slot's 3D FDTD `bodyConvolver`, lowpass, `voiceGain`, and spatial stage.
//
// Physics implemented (zero heap allocations inside `process()`):
//   1. Two-segment digital waveguide string split at contact point `beta`:
//      - Bridge-side segment (length beta * L) and nut-side segment ((1-beta) * L)
//      - 2nd-order Thiran allpass fractional delay interpolation (flat magnitude,
//        maximally flat group delay, exact pitch to < 1 cent up to 2 kHz)
//      - Frequency-dependent 1-pole viscoelastic / bridge / fingerboard damping
//        plus 1st-order stiffness dispersion allpass from Fletcher `inharmonicityB`
//   2. BOW mode: Closed-form analytical Friedlander-Keller hyperbolic rosin
//      stick-slip solver at 2x oversampling (`osRate = 2 * sampleRate`) with
//      torsional compliance & cross-polarization bridge coupling.
//   3. PLUCK mode: Two-polarization triangular initial-displacement excitation:
//      - Fast-decaying vertical polarization (normal to soundboard) + slow-decaying
//        detuned horizontal polarization (parallel to soundboard) coupled via
//        strictly passive orthogonal bridge rotation for genuine two-stage decay
//      - Kirchhoff-Carrier tension modulation (pitch droop proportional to
//        instantaneous waveguide slope energy, relaxing to nominal pitch)
//      - Physical unilateral fretboard/fingerboard contact buzz on low action
//        and high pluck velocity.
// ---------------------------------------------------------------------------

const MAX_DELAY_SAMPLES = 8192; // supports down to ~24 Hz even at 96 kHz AudioContext (192 kHz oversampled)
const DELAY_MASK = MAX_DELAY_SAMPLES - 1;
const REF_SAMPLE_RATE = 48000;
const MAX_BRIDGE_MODES = 12;
const MAX_SINGLE_BRIDGE_GAIN = 0.14;
const MAX_TOTAL_BRIDGE_GAIN = 0.34; // strictly < 0.35 for unconditional discrete-time passivity
const BRIDGE_BUS_TICKS = 256; // 128 frames * 2x oversampling per render quantum

// Shared per-soundbox bridge velocity bus for real-time cross-string sympathetic resonance
const SHARED_BRIDGE_BUS = new Map();

function updateSharedBusPeak(bus) {
  let peak = 0;
  const voices = bus.voices;
  for (let i = 0; i < voices.length; i++) {
    const p = voices[i]._lastBridgePeak;
    if (p > peak) peak = p;
  }
  bus.activePeak = peak;
}

function clampFinite(v, lo, hi, fallback) {
  if (!Number.isFinite(v)) return fallback;
  return v < lo ? lo : v > hi ? hi : v;
}

function lpPhaseDelaySamples(g, w) {
  if (g <= 1e-6) return 0;
  if (w < 1e-4) return g / Math.max(1e-4, 1 - g);
  return Math.atan2(g * Math.sin(w), 1 - g * Math.cos(w)) / w;
}

function allpassPhaseDelaySamples(a, w) {
  if (Math.abs(a) <= 1e-6) return 1.0;
  if (w < 1e-4) return (1 - a) / Math.max(0.2, 1 + a);
  return 1 - (2 * Math.atan2(a * Math.sin(w), 1 + a * Math.cos(w))) / w;
}

function createDelayLine() {
  return {
    buf: new Float32Array(MAX_DELAY_SAMPLES),
    wIdx: 0,
    // 2nd-order Thiran allpass state
    a1: 0,
    a2: 0,
    x1: 0,
    x2: 0,
    y1: 0,
    y2: 0,
    intDelay: 16,
  };
}

function resetDelayLine(dl) {
  dl.buf.fill(0);
  dl.wIdx = 0;
  dl.x1 = 0;
  dl.x2 = 0;
  dl.y1 = 0;
  dl.y2 = 0;
}

function setThiranDelay(dl, totalDelay) {
  const clamped = clampFinite(totalDelay, 2.5, MAX_DELAY_SAMPLES - 6, 32);
  // Keep fractional delay D in [1.5, 2.5) for maximally flat 2nd-order Thiran stability
  const intD = Math.max(1, Math.min(MAX_DELAY_SAMPLES - 6, Math.floor(clamped - 1.5)));
  const fracD = clampFinite(clamped - intD, 1.5, 2.5, 2.0);
  dl.intDelay = intD;
  dl.a1 = -2 * ((fracD - 2) / (fracD + 1));
  dl.a2 = ((fracD - 1) * (fracD - 2)) / ((fracD + 1) * (fracD + 2));
}

function readThiranDelay(dl) {
  const rIdx = (dl.wIdx - dl.intDelay) & DELAY_MASK;
  const x0 = dl.buf[rIdx];
  const y0 = dl.a2 * x0 + dl.a1 * dl.x1 + dl.x2 - dl.a1 * dl.y1 - dl.a2 * dl.y2;
  dl.x2 = dl.x1;
  dl.x1 = x0;
  dl.y2 = dl.y1;
  dl.y1 = Math.abs(y0) < 1e-24 ? 0 : y0;
  return dl.y1;
}

function writeDelay(dl, val) {
  dl.buf[dl.wIdx] = val;
  dl.wIdx = (dl.wIdx + 1) & DELAY_MASK;
}

class BowedStringProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    // Primary bowed polarization (split at bow point beta)
    this.vbPlus = createDelayLine();  // bow -> bridge
    this.vbMinus = createDelayLine(); // bridge -> bow
    this.vnPlus = createDelayLine();  // bow -> nut
    this.vnMinus = createDelayLine(); // nut -> bow

    // Companion perpendicular polarization (full loop coupled at bridge)
    this.vpLoop = createDelayLine();
    this.vpLp = 0;

    // Termination 1-pole damping filter states
    this.bridgeLp = 0;
    this.nutLp = 0;
    // 1st-order stiffness dispersion allpass state (primary bridge reflection)
    this.dispX1 = 0;
    this.dispY1 = 0;
    // Finite bow-ribbon spatial smoothing state (models ~9 mm horsehair width)
    this.dvLp = 0;

    // DC blocker & 2:1 downsampling anti-alias lowpass states
    this.dsLp1 = 0;
    this.dsLp2 = 0;
    this.dcX1 = 0;
    this.dcY1 = 0;

    // Physical targets & smoothed parameters
    this.mode = 'bow'; // 'bow' | 'pluck'
    this.pluckActive = false;
    this.bowEngaged = false;
    this.targetPitchHz = 98.0;
    this.smoothPitchHz = 98.0;
    this.targetBeta = 0.12;
    this.smoothBeta = 0.12;
    this.targetBowVel = 0;
    this.smoothBowVel = 0;
    this.targetBowForce = 0;
    this.smoothBowForce = 0;
    this.waveImpedanceZ0 = 0.28;
    this.inharmonicityB = 0.00015;
    this.intrinsicQ = 1450;
    this.materialBrightness = 0.85;
    this.bridgeCoupling = 1.0;
    this.bowRibbonWidthM = 0.009;
    this.stoppedFrac = 1.0;
    this.wolfBeatHz = 0;
    this.wolfBeatDepth = 0;
    this.vibDepthFrac = 0;
    this.vibRateHz = 5.22;
    this.sympatheticResonance = 0.16;
    this.vibPhase = 0;
    this.wolfPhase = 0;
    this.activeSec = 0;

    // Plucked string waveguide parameters & state (Kirchhoff-Carrier droop + fretboard buzz + 2-pol detune)
    this.pluckEnergy = 0;
    this.pluckDroopCoeff = 0;
    this.pluckDetuneRatio = 0.0014;
    this.actionHeightMm = 3.5;
    this.fretDisp = 0;

    // Rate-dependent constants
    this._cachedSr = 0;
    this._osRate = REF_SAMPLE_RATE * 2;
    this._paramAlpha = 0.002;
    this._forceAlpha = 0.004;
    this._dcR = 0.997;
    this._dsAlpha = 0.55;
    this._energyAlpha = 0.002;
    this._fretLeak = 0.999;
    this._silenceStep = 1 / 384;
    this._tailDecay = Math.exp(-1 / (0.0025 * REF_SAMPLE_RATE));

    // Energy tracking & de-click attack/re-pluck smoothing
    this.energyEnv = 0;
    this._lastDelayPitch = 0;
    this._lastDelayBeta = 0;
    this.silencing = false;
    this.silenceFade = 1.0;
    this.lastOut = 0;
    this.prevTail = 0;
    this.pluckRampPos = 0;
    this.pluckRampLen = 72;
    this.isHammerMode = false;
    this.hammerActive = false;
    this.hammerY = 0;
    this.hammerV = 0;
    this.hammerV0 = 0.75;
    this.stringStrikeY = 0;
    this.hammerK = 0;
    this.hammerInvM = 0;
    this.hammerP = 2.75;
    this.hammerAlpha = 0.0004;
    this.hammerZ0 = 0.25;
    this.hammerMaxTicks = 0;
    this.hammerTicks = 0;
    this.knockEnv = 0;
    this.knockDecay = 0.996;
    this.knockPhase = 0;
    this.knockInc = 0.01;
    this.feltTransientEnv = 0;
    this.feltTransientDecay = 0.99;
    this.feltTransientLp = 0;
    this.rng = 0x51a7c3d9;
    this.reportedRunning = false;

    // Two-way modal bridge admittance bank (up to 12 parallel passive bandpass biquads at 2x oversampling)
    this.bridgeModeCount = 0;
    this.bmFreq = new Float64Array(MAX_BRIDGE_MODES);
    this.bmQ = new Float64Array(MAX_BRIDGE_MODES);
    this.bmGain = new Float64Array(MAX_BRIDGE_MODES);
    this.bmB0 = new Float64Array(MAX_BRIDGE_MODES);
    this.bmA1 = new Float64Array(MAX_BRIDGE_MODES);
    this.bmA2 = new Float64Array(MAX_BRIDGE_MODES);
    this.bmX1 = new Float64Array(MAX_BRIDGE_MODES);
    this.bmX2 = new Float64Array(MAX_BRIDGE_MODES);
    this.bmY1 = new Float64Array(MAX_BRIDGE_MODES);
    this.bmY2 = new Float64Array(MAX_BRIDGE_MODES);

    // Shared-bridge sympathetic coupling state (zero allocations in process())
    this.bodyId = '';
    this._sharedBus = null;
    this._bridgeVelOut = new Float64Array(BRIDGE_BUS_TICKS);
    this._bridgeVelUsed = false;
    this._lastBridgePeak = 0;
    this._sympEnabled = false;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'UPDATE') {
        this.applyUpdate(msg);
      } else if (msg.type === 'PLUCK') {
        this.applyPluck(msg);
      } else if (msg.type === 'SET_BRIDGE_MODES') {
        this.applyBridgeConfig(msg);
      } else if (msg.type === 'RELEASE') {
        this.bowEngaged = false;
        this.targetBowForce = 0;
        this.targetBowVel = 0;
      } else if (msg.type === 'SILENCE') {
        this.bowEngaged = false;
        this.targetBowForce = 0;
        this.targetBowVel = 0;
        this._sympEnabled = false;
        this.clearBridgeVelocityBus();
        if (!this.pluckActive && !this.silencing && this.smoothBowForce < 1e-5 && this.energyEnv < 1e-9) {
          this.smoothBowForce = 0;
          this.smoothBowVel = 0;
          this.resetState();
        } else if (!this.silencing) {
          this.silencing = true;
          this.silenceFade = Math.min(1.0, this.silenceFade);
        }
      }
    };
  }

  attachSharedBridge(bodyId) {
    const cleanId = typeof bodyId === 'string' ? bodyId.trim() : '';
    if (cleanId === this.bodyId) return;
    if (this._sharedBus) {
      const idx = this._sharedBus.voices.indexOf(this);
      if (idx >= 0) this._sharedBus.voices.splice(idx, 1);
      updateSharedBusPeak(this._sharedBus);
      if (this._sharedBus.voices.length === 0) {
        SHARED_BRIDGE_BUS.delete(this.bodyId);
      }
      this._sharedBus = null;
    }
    this.bodyId = cleanId;
    if (!cleanId) return;
    let bus = SHARED_BRIDGE_BUS.get(cleanId);
    if (!bus) {
      bus = { voices: [], sumVel: new Float64Array(BRIDGE_BUS_TICKS), activePeak: 0 };
      SHARED_BRIDGE_BUS.set(cleanId, bus);
    }
    if (bus.voices.length < 16 && bus.voices.indexOf(this) < 0) {
      bus.voices.push(this);
    }
    this._sharedBus = bus;
  }

  clearBridgeVelocityBus() {
    if (this._bridgeVelUsed) {
      if (this._sharedBus && this._sharedBus.sumVel) {
        const sumVel = this._sharedBus.sumVel;
        const mine = this._bridgeVelOut;
        for (let k = 0; k < BRIDGE_BUS_TICKS; k++) {
          sumVel[k] -= mine[k];
        }
      }
      this._bridgeVelOut.fill(0);
      this._bridgeVelUsed = false;
    }
    this._lastBridgePeak = 0;
    if (this._sharedBus) {
      updateSharedBusPeak(this._sharedBus);
    }
  }

  recomputeBridgeBiquads() {
    const osRate = this._osRate;
    const maxF = osRate * 0.42;
    const count = this.bridgeModeCount;
    for (let m = 0; m < count; m++) {
      const f = clampFinite(this.bmFreq[m], 30, maxF, 220);
      const q = clampFinite(this.bmQ[m], 1.5, 60, 10);
      const g = clampFinite(this.bmGain[m], 0, MAX_SINGLE_BRIDGE_GAIN, 0);
      const w0 = (2 * Math.PI * f) / osRate;
      const alpha = Math.sin(w0) / (2 * q);
      const invA0 = 1 / (1 + alpha);
      this.bmB0[m] = g * alpha * invA0;
      this.bmA1[m] = -2 * Math.cos(w0) * invA0;
      this.bmA2[m] = (1 - alpha) * invA0;
    }
  }

  setBridgeModes(rawModes) {
    this.ensureRateConstants();
    if (!rawModes) {
      if (this.bridgeModeCount > 0) {
        this.bridgeModeCount = 0;
        this.bmX1.fill(0);
        this.bmX2.fill(0);
        this.bmY1.fill(0);
        this.bmY2.fill(0);
      }
      return;
    }

    const osRate = this._osRate;
    const maxF = osRate * 0.42;
    const nextFreq = [];
    const nextQ = [];
    const nextGain = [];

    if (ArrayBuffer.isView(rawModes)) {
      const n = Math.min(MAX_BRIDGE_MODES, Math.floor(rawModes.length / 3));
      for (let i = 0; i < n; i++) {
        const f = rawModes[i * 3];
        const q = rawModes[i * 3 + 1];
        const g = rawModes[i * 3 + 2];
        if (!Number.isFinite(f) || !Number.isFinite(q) || !Number.isFinite(g) || f < 30 || f > maxF || g <= 1e-6) {
          continue;
        }
        nextFreq.push(clampFinite(f, 30, maxF, 220));
        nextQ.push(clampFinite(q, 1.5, 60, 10));
        nextGain.push(clampFinite(g, 0, MAX_SINGLE_BRIDGE_GAIN, 0));
      }
    } else if (Array.isArray(rawModes)) {
      const n = Math.min(MAX_BRIDGE_MODES, rawModes.length);
      for (let i = 0; i < n; i++) {
        const m = rawModes[i];
        if (!m) continue;
        const f = m.freqHz;
        const q = m.q;
        const g = m.admittanceGain;
        if (!Number.isFinite(f) || !Number.isFinite(q) || !Number.isFinite(g) || f < 30 || f > maxF || g <= 1e-6) {
          continue;
        }
        nextFreq.push(clampFinite(f, 30, maxF, 220));
        nextQ.push(clampFinite(q, 1.5, 60, 10));
        nextGain.push(clampFinite(g, 0, MAX_SINGLE_BRIDGE_GAIN, 0));
      }
    }

    const count = nextFreq.length;
    let totalGain = 0;
    for (let i = 0; i < count; i++) totalGain += nextGain[i];
    if (totalGain > MAX_TOTAL_BRIDGE_GAIN && totalGain > 0) {
      const scale = MAX_TOTAL_BRIDGE_GAIN / totalGain;
      for (let i = 0; i < count; i++) nextGain[i] *= scale;
    }

    // Skip state reset when the mode table is unchanged (smooth during continuous bowing UPDATEs)
    let unchanged = count === this.bridgeModeCount;
    if (unchanged) {
      for (let i = 0; i < count; i++) {
        if (
          Math.abs(nextFreq[i] - this.bmFreq[i]) > 1e-3 ||
          Math.abs(nextQ[i] - this.bmQ[i]) > 1e-3 ||
          Math.abs(nextGain[i] - this.bmGain[i]) > 1e-5
        ) {
          unchanged = false;
          break;
        }
      }
    }
    if (unchanged) return;

    const prevCount = this.bridgeModeCount;
    this.bridgeModeCount = count;
    for (let i = 0; i < count; i++) {
      this.bmFreq[i] = nextFreq[i];
      this.bmQ[i] = nextQ[i];
      this.bmGain[i] = nextGain[i];
    }
    // Clear state only for newly added or removed slots to avoid mid-note clicks
    for (let i = prevCount; i < count; i++) {
      this.bmX1[i] = 0;
      this.bmX2[i] = 0;
      this.bmY1[i] = 0;
      this.bmY2[i] = 0;
    }
    for (let i = count; i < MAX_BRIDGE_MODES; i++) {
      this.bmX1[i] = 0;
      this.bmX2[i] = 0;
      this.bmY1[i] = 0;
      this.bmY2[i] = 0;
    }
    this.recomputeBridgeBiquads();
  }

  applyBridgeConfig(msg) {
    this.ensureRateConstants();
    if (msg.pitchHz !== undefined) {
      const pitch = clampFinite(msg.pitchHz, 28, 2600, this.targetPitchHz);
      this.targetPitchHz = pitch;
      this.smoothPitchHz = pitch;
    }
    if (msg.bridgeCoupling !== undefined) {
      this.bridgeCoupling = clampFinite(msg.bridgeCoupling, 0, 1.0, this.bridgeCoupling);
    }
    if (msg.intrinsicQ !== undefined) {
      this.intrinsicQ = clampFinite(msg.intrinsicQ, 120, 3000, this.intrinsicQ);
    }
    if (msg.materialBrightness !== undefined) {
      this.materialBrightness = clampFinite(msg.materialBrightness, 0.15, 1.0, this.materialBrightness);
    }
    if (msg.waveImpedanceZ0 !== undefined) {
      this.waveImpedanceZ0 = clampFinite(msg.waveImpedanceZ0, 0.04, 2.5, this.waveImpedanceZ0);
    }
    if (msg.inharmonicityB !== undefined) {
      this.inharmonicityB = clampFinite(msg.inharmonicityB, 0, 0.015, this.inharmonicityB);
    }
    if (msg.bridgeModes !== undefined) {
      this.setBridgeModes(msg.bridgeModes);
    }
    if (msg.bodyId !== undefined) {
      this.attachSharedBridge(msg.bodyId);
      this._sympEnabled = this.bodyId.length > 0;
    }
  }

  ensureRateConstants() {
    const sr = Number.isFinite(sampleRate) && sampleRate >= 8000 ? sampleRate : REF_SAMPLE_RATE;
    if (sr !== this._cachedSr) {
      this._cachedSr = sr;
      this._osRate = sr * 2;
      // ~8 ms pitch/beta smoother, ~4 ms bow-force smoother in oversampled ticks
      this._paramAlpha = 1 - Math.exp(-1 / (0.008 * this._osRate));
      this._forceAlpha = 1 - Math.exp(-1 / (0.004 * this._osRate));
      this._dcR = Math.exp((-2 * Math.PI * 18) / sr);
      // 2-stage lowpass at ~0.38 * sr before 2:1 decimation
      const fDs = sr * 0.38;
      const rcDs = 1 / (2 * Math.PI * fDs);
      const dtOs = 1 / this._osRate;
      this._dsAlpha = dtOs / (rcDs + dtOs);
      // ~4 ms energy tracker for Kirchhoff-Carrier tension modulation & 14 Hz leak for fretboard displacement
      this._energyAlpha = 1 - Math.exp(-1 / (0.004 * this._osRate));
      this._fretLeak = Math.exp((-2 * Math.PI * 14) / this._osRate);
      this._silenceStep = 1 / Math.max(16, Math.round(0.008 * sr));
      this._tailDecay = Math.exp(-1 / (0.0025 * sr));
      if (this.bridgeModeCount > 0) {
        this.recomputeBridgeBiquads();
      }
    }
    return sr;
  }

  resetState() {
    resetDelayLine(this.vbPlus);
    resetDelayLine(this.vbMinus);
    resetDelayLine(this.vnPlus);
    resetDelayLine(this.vnMinus);
    resetDelayLine(this.vpLoop);
    this.vpLp = 0;
    this.bridgeLp = 0;
    this.nutLp = 0;
    this.dispX1 = 0;
    this.dispY1 = 0;
    this.dispX2 = 0;
    this.dispY2 = 0;
    this.dispX3 = 0;
    this.dispY3 = 0;
    this.dispX4 = 0;
    this.dispY4 = 0;
    this.dvLp = 0;
    this.dsLp1 = 0;
    this.dsLp2 = 0;
    this.dcX1 = 0;
    this.dcY1 = 0;
    this.energyEnv = 0;
    this.activeSec = 0;
    this.pluckEnergy = 0;
    this.fretDisp = 0;
    this.silencing = false;
    this.silenceFade = 1.0;
    this.lastOut = 0;
    this.prevTail = 0;
    this.bmX1.fill(0);
    this.bmX2.fill(0);
    this.bmY1.fill(0);
    this.bmY2.fill(0);
    this.clearBridgeVelocityBus();
  }

  applyUpdate(msg) {
    this.mode = 'bow';
    this.pluckActive = false;
    this.silencing = false;
    const pitch = clampFinite(msg.pitchHz, 28, 2600, 98.0);
    const beta = clampFinite(msg.bowBeta, 0.045, 0.48, 0.12);
    const vel = clampFinite(msg.bowVelocityMps, -2.5, 2.5, 0);
    const force = clampFinite(msg.bowForceN, 0, 18, 0);
    const z0 = clampFinite(msg.waveImpedanceZ0, 0.04, 2.5, 0.28);
    const inharm = clampFinite(msg.inharmonicityB, 0, 0.015, 0.00015);
    const stopFrac = clampFinite(msg.stoppedLengthFraction, 0.25, 1.0, 1.0);

    const isFresh = msg.isFresh === true || (!this.bowEngaged && this.energyEnv < 1e-6);
    if (isFresh) {
      this.smoothPitchHz = pitch;
      this.smoothBeta = beta;
      this.activeSec = 0;
      if (this.energyEnv < 1e-6) {
        this.resetState();
      }
    }

    this.targetPitchHz = pitch;
    this.targetBeta = beta;
    this.targetBowVel = vel;
    this.targetBowForce = force;
    this.waveImpedanceZ0 = z0;
    this.inharmonicityB = inharm;
    this.intrinsicQ = clampFinite(msg.intrinsicQ, 120, 3000, 1450);
    this.materialBrightness = clampFinite(msg.materialBrightness, 0.15, 1.0, 0.85);
    this.bridgeCoupling = clampFinite(msg.bridgeCoupling, 0, 1.0, 1.0);
    this.bowRibbonWidthM = clampFinite(msg.bowRibbonWidthM, 0.002, 0.025, 0.009);
    this.stoppedFrac = stopFrac;
    this.wolfBeatHz = clampFinite(msg.wolfBeatHz, 0, 18, 0);
    this.wolfBeatDepth = clampFinite(msg.wolfBeatDepth, 0, 0.75, 0);
    this.bowEngaged = force > 0.004 && Math.abs(vel) > 0.003;
    if (msg.bridgeModes !== undefined) {
      this.setBridgeModes(msg.bridgeModes);
    }
    if (msg.bodyId !== undefined) {
      this.attachSharedBridge(msg.bodyId);
      this._sympEnabled = this.bodyId.length > 0;
    }
  }

  applyPluck(msg) {
    const sr = this.ensureRateConstants();
    const pitch = clampFinite(msg.pitchHz, 28, 2600, 220.0);
    const isHammer = msg.excitationType === 'hammer';
    // On a repeated piano strike (Strike #2 on an already-ringing string at the same pitch),
    // DO NOT wipe the waveguide to zero! Real piano felt partially damps the vibrating string
    // (~0.65x) and superimposes the new hammer impulse seamlessly with zero abrupt cutoff!
    const isSameNoteRestrike =
      isHammer &&
      this.isHammerMode &&
      this.pluckActive &&
      !this.silencing &&
      Math.abs(pitch - this.smoothPitchHz) / Math.max(28, pitch) < 0.02;

    if (isSameNoteRestrike) {
      // Gentle felt-contact damping of existing string energy before superimposing Strike #2 / #3
      const nBuf = this.vbPlus.buf.length;
      for (let k = 0; k < nBuf; k++) {
        this.vbPlus.buf[k] *= 0.58;
        this.vbMinus.buf[k] *= 0.58;
        this.vnPlus.buf[k] *= 0.58;
        this.vnMinus.buf[k] *= 0.58;
        this.vpLoop.buf[k] *= 0.68;
      }
      this.pluckRampPos = this.pluckRampLen; // Smooth seamless re-strike with zero mute click!
      this.prevTail = 0;
    } else {
      const prevSample = this.lastOut;
      this.resetState();
      this.prevTail = Number.isFinite(prevSample) ? prevSample : 0;
      this.pluckRampPos = 0;
      this.pluckRampLen = Math.max(16, Math.round(0.0015 * sr));
    }

    const beta = clampFinite(msg.pluckPos, 0.04, 0.5, 0.18);
    const vel = clampFinite(msg.pluckVelocity, 0.01, 2.5, 0.55);
    const polAngle = clampFinite(msg.polarizationAngleRad, 0, Math.PI * 0.5, 0.62);
    const inharm = clampFinite(msg.inharmonicityB, 0, 0.015, 0.00015);
    const q = clampFinite(msg.intrinsicQ, 120, 3000, 1150);
    const bright = clampFinite(msg.materialBrightness, 0.15, 1.0, 0.78);
    const bc = clampFinite(msg.bridgeCoupling, 0, 1.0, 0.85);
    const z0 = clampFinite(msg.waveImpedanceZ0, 0.04, 2.5, 0.22);
    const stopFrac = clampFinite(msg.stoppedLengthFraction, 0.25, 1.0, 1.0);
    const droopScale = clampFinite(msg.pitchDroopScale, 0, 4.0, 1.0);
    const explicitDroop = clampFinite(msg.pitchDroopFrac, 0, 0.25, 0);
    const actionHeightMm = clampFinite(msg.actionHeightMm, 0.05, 25.0, 3.5);
    const pickWidthFrac = clampFinite(msg.pickWidthFrac, 0.002, 0.12, 0.014);
    const detuneRatio = clampFinite(msg.detuneRatio, 0.0, 0.012, isHammer ? 0.00095 : 0.0014);
    this.sympatheticResonance = clampFinite(msg.sympatheticResonance, 0.0, 1.0, 0.16);
    this.vibRateHz = clampFinite(msg.vibratoRateHz, 0.5, 10.0, 5.22);
    if (Number.isFinite(msg.vibratoDepthCents)) {
      const cents = clampFinite(msg.vibratoDepthCents, 0, 40, 12);
      this.vibDepthFrac = Math.pow(2, cents / 1200) - 1;
    }

    this.mode = 'pluck';
    this.isHammerMode = isHammer;
    this.pluckActive = true;
    this.bowEngaged = false;
    this.targetPitchHz = pitch;
    this.smoothPitchHz = pitch;
    this.targetBeta = beta;
    this.smoothBeta = beta;
    this.targetBowVel = 0;
    this.smoothBowVel = 0;
    this.targetBowForce = 0;
    this.smoothBowForce = 0;
    this.waveImpedanceZ0 = z0;
    this.inharmonicityB = inharm;
    this.intrinsicQ = q;
    this.materialBrightness = bright;
    this.bridgeCoupling = bc;
    this.stoppedFrac = stopFrac;
    this.wolfBeatHz = 0;
    this.wolfBeatDepth = 0;
    this.actionHeightMm = actionHeightMm;
    this.pluckDetuneRatio = detuneRatio;
    this.fretDisp = 0;
    if (msg.bridgeModes !== undefined) {
      this.setBridgeModes(msg.bridgeModes);
    }
    if (msg.bodyId !== undefined) {
      this.attachSharedBridge(msg.bodyId);
      this._sympEnabled = this.bodyId.length > 0;
    }

    // Kirchhoff-Carrier tension modulation calibration:
    // Initial mean-square waveguide slope energy E_0 = vel^2 * beta * (1 - beta)
    const initDroopFrac = droopScale <= 0
      ? 0
      : explicitDroop > 0
        ? Math.min(0.25, explicitDroop)
        : isHammer
          ? Math.min(0.015, 0.0015 * vel * vel * droopScale)
          : Math.min(0.14, 0.024 * vel * vel * droopScale);
    const e0 = vel * vel * beta * (1 - beta);
    const targetSq = (1 + initDroopFrac) * (1 + initDroopFrac) - 1;
    this.pluckDroopCoeff = e0 > 1e-9 ? targetSq / e0 : 0;
    this.pluckEnergy = e0;

    // Compute exact initial delay lengths (matching process() filter phase delays at initEffPitch)
    const osRate = this._osRate;
    const isStopped = stopFrac < 0.985;
    const brightScale = 0.55 + 0.55 * bright;
    const fBridgeLp = isHammer
      ? Math.min(osRate * 0.46, Math.max(16000, pitch * 72 * brightScale))
      : Math.min(osRate * 0.38, Math.max(2200, pitch * 32 * brightScale));
    const gBridgeLp = Math.exp((-2 * Math.PI * fBridgeLp) / osRate);
    const fNutLp = isHammer
      ? Math.min(osRate * 0.46, Math.max(20000, pitch * 84 * brightScale))
      : Math.min(osRate * 0.38, Math.max(2000, pitch * (isStopped ? 24 : 38) * brightScale));
    const gNutLp = Math.exp((-2 * Math.PI * fNutLp) / osRate);
    const dispStages = isHammer ? 4 : 1;
    const dispCoeff = isHammer
      ? clampFinite(-Math.sqrt(Math.max(1e-7, inharm)) * 0.42, -0.085, -0.008, -0.025)
      : clampFinite(-Math.sqrt(inharm) * 1.4, -0.35, 0, 0);

    const initEffPitch = Math.max(28, pitch * (1 + initDroopFrac));
    const initW = (2 * Math.PI * initEffPitch) / osRate;
    const bridgeLpDelay = lpPhaseDelaySamples(gBridgeLp, initW);
    const nutLpDelay = lpPhaseDelaySamples(gNutLp, initW);
    const dispDelay = dispStages * allpassPhaseDelaySamples(dispCoeff, initW);
    const totalLoopFilterDelay = bridgeLpDelay + nutLpDelay + dispDelay;

    const periodSamples = osRate / initEffPitch;
    const availDelay = Math.max(12, periodSamples - totalLoopFilterDelay);
    const dBridgeOneWay = Math.max(2.6, 0.5 * availDelay * beta);
    const dNutOneWay = Math.max(2.6, 0.5 * availDelay - dBridgeOneWay);
    setThiranDelay(this.vbPlus, dBridgeOneWay);
    setThiranDelay(this.vbMinus, dBridgeOneWay);
    setThiranDelay(this.vnPlus, dNutOneWay);
    setThiranDelay(this.vnMinus, dNutOneWay);

    const fPolLp = isHammer
      ? Math.min(osRate * 0.44, Math.max(12000, pitch * 54 * brightScale))
      : Math.min(osRate * 0.36, Math.max(2600, pitch * 28 * brightScale));
    const gPolLp = Math.exp((-2 * Math.PI * fPolLp) / osRate);
    const initPolW = (2 * Math.PI * initEffPitch * (1 + detuneRatio)) / osRate;
    const dPol = Math.max(6, (osRate / (initEffPitch * (1 + detuneRatio))) - lpPhaseDelaySamples(gPolLp, initPolW));
    setThiranDelay(this.vpLoop, dPol);

    if (isHammer) {
      // Real coupled 1-DOF Hunt-Crossley nonlinear felt hammer <-> stiff waveguide interaction
      // (Chaigne & Askenfelt 1994 / Bank & Sujbert 2005):
      // Instead of injecting an artificial narrow pulse train, the felt hammer mass m_h physically
      // collides with the string at beta = 1/7.5, interacts with multiple agraffe reflections during
      // contact (~1.5-3.5 ms), and bounces off naturally — producing a true continuous piano waveform!
      const periodSec = 1 / Math.max(45, pitch);
      // Scale hammer mass & felt stiffness smoothly across register (heavier/softer bass, lighter/firmer treble)
      // Mass ratio m_h / m_string ~ 0.45..0.85 -> m_h ~ 0.55 * (Z0 * T0 / 2)
      const z0Eff = Math.max(0.08, z0);
      const mStringEff = z0Eff * periodSec * 0.5;
      // Calibrated toward Piano3.wav, with user/VST-voicing params (`feltHardness`, `feltHysteresis`,
      // `soundboardBloomMs`, `hammerKnockGain`) driving the lumped micro-material constants cleanly!
      const feltHardness = clampFinite(msg.feltHardness, 0.3, 2.2, 1.0);
      const feltHysteresis = clampFinite(msg.feltHysteresis, 0.0, 0.003, 0.00050);
      const bloomSec = clampFinite(msg.soundboardBloomMs, 2.0, 45.0, 20.0) * 0.001;
      const knockGain = clampFinite(msg.hammerKnockGain, 0.0, 0.05, 0.007);

      const massRatio = Math.max(0.32, Math.min(0.68, 0.48 * Math.pow(261.63 / Math.max(55, pitch), 0.15)));
      const mHammer = Math.max(1e-5, mStringEff * massRatio);
      // Real piano wool felt power-law stiffness (p ~ 2.75) yields strong velocity-dependent brightening:
      // pp strikes have long, round contact (warm fundamental), ff strikes compress sharply (bright bite).
      const pExp = 2.75;
      const v0 = Math.max(0.14, Math.min(2.6, vel * 1.10));
      const regCurve = Math.pow(Math.max(55, pitch) / 261.63, 0.22);
      const targetTau = Math.max(
        0.00016,
        Math.min(0.0036, (0.155 / feltHardness) * periodSec * regCurve * Math.pow(0.68 / v0, 0.44)),
      );
      // Solve K = m * (3.1 / targetTau)^(p+1) * v0^(1-p)
      const kFelt = mHammer * Math.pow(3.1 / targetTau, pExp + 1) * Math.pow(v0, 1 - pExp);

      this.hammerActive = true;
      this.hammerY = 0;
      this.hammerV = v0;
      this.hammerV0 = v0;
      this.stringStrikeY = 0;
      this.hammerK = kFelt;
      this.hammerInvM = 1 / mHammer;
      this.hammerP = pExp;
      this.hammerAlpha = feltHysteresis; // Hunt-Crossley wool-felt hysteresis loss
      this.hammerZ0 = z0Eff;
      this.hammerTicks = 0;
      this.hammerMaxTicks = Math.round(0.015 * osRate);
      // Warm wooden soundboard thump (~16 ms) + crisp broadband felt-on-wire attack transient (~3.5 ms)
      this.knockEnv = vel * knockGain;
      this.knockDecay = Math.exp(-1 / (0.016 * osRate));
      this.knockPhase = 0;
      this.knockInc = (2 * Math.PI * (115 + 0.12 * Math.min(600, pitch))) / osRate;
      this.feltTransientEnv = Math.pow(Math.max(0, vel), 1.55) * (knockGain * 3.8) * Math.min(1.6, 0.7 + feltHardness * 0.5);
      this.feltTransientDecay = Math.exp(-1 / (0.0038 * osRate));
      this.feltTransientLp = 0;
      if (!isSameNoteRestrike) {
        // Spruce soundboard bloom window (preserves crisp t=0..4ms hammer attack via partial floor)
        this.pluckRampLen = Math.max(24, Math.round(bloomSec * sr));
        this.bridgeLp = 0;
        this.dispX1 = this.dispY1 = 0;
        this.dispX2 = this.dispY2 = 0;
        this.dispX3 = this.dispY3 = 0;
        this.dispX4 = this.dispY4 = 0;
        this.nutLp = 0;
        this.vpLp = 0;
      }
      return;
    }

    this.hammerActive = false;
    this.knockEnv = 0;

    // Decompose triangular initial-displacement pluck into vertical (normal to soundboard)
    // and horizontal (parallel to soundboard) traveling velocity waves (exact zero DC)
    const ampV = vel * Math.cos(polAngle);
    const ampH = vel * Math.sin(polAngle);
    const vB = ampV * (1 - beta);
    const vN = ampV * beta;

    const dBInt = this.vbPlus.intDelay;
    const dNInt = this.vnPlus.intDelay;
    const wRamp = Math.max(1, Math.min(Math.floor(Math.min(dBInt, dNInt) * 0.45), Math.round(pickWidthFrac * periodSamples)));
    const midB = 0.5 * (vB - vN);
    const midN = 0.5 * (vN - vB);

    for (let k = 0; k < dBInt; k++) {
      const idx = (k - dBInt) & DELAY_MASK;
      let valPlus = vB;
      if (k >= dBInt - wRamp) {
        const t = (k - (dBInt - wRamp) + 1) / (wRamp + 1);
        const blend = 0.5 - 0.5 * Math.cos(Math.PI * t);
        valPlus = vB + (midB - vB) * blend;
      }
      this.vbPlus.buf[idx] = valPlus;
      this.vbMinus.buf[idx] = -vB;
    }
    this.vbPlus.x1 = this.vbPlus.x2 = this.vbPlus.y1 = this.vbPlus.y2 = vB;
    this.vbMinus.x1 = this.vbMinus.x2 = this.vbMinus.y1 = this.vbMinus.y2 = -vB;

    for (let k = 0; k < dNInt; k++) {
      const idx = (k - dNInt) & DELAY_MASK;
      let valPlus = vN;
      if (k >= dNInt - wRamp) {
        const t = (k - (dNInt - wRamp) + 1) / (wRamp + 1);
        const blend = 0.5 - 0.5 * Math.cos(Math.PI * t);
        valPlus = vN + (midN - vN) * blend;
      }
      this.vnPlus.buf[idx] = valPlus;
      this.vnMinus.buf[idx] = -vN;
    }
    this.vnPlus.x1 = this.vnPlus.x2 = this.vnPlus.y1 = this.vnPlus.y2 = vN;
    this.vnMinus.x1 = this.vnMinus.x2 = this.vnMinus.y1 = this.vnMinus.y2 = -vN;

    this.bridgeLp = vB;
    this.dispX1 = vB;
    this.dispY1 = vB;
    this.nutLp = vN;

    // Horizontal companion polarization (full-period loop with duty cycle beta)
    const dPolInt = this.vpLoop.intDelay;
    const hPos = ampH * (1 - beta);
    const hNeg = -ampH * beta;
    const kSplit = Math.max(1, Math.min(dPolInt - 1, Math.round(beta * dPolInt)));
    const wPolRamp = Math.max(1, Math.min(Math.floor(Math.min(kSplit, dPolInt - kSplit) * 0.4), wRamp));
    for (let k = 0; k < dPolInt; k++) {
      const idx = (k - dPolInt) & DELAY_MASK;
      let val = k < kSplit ? hPos : hNeg;
      if (k >= kSplit - wPolRamp && k < kSplit + wPolRamp) {
        const t = (k - (kSplit - wPolRamp) + 1) / (2 * wPolRamp + 1);
        val = hPos + (hNeg - hPos) * (0.5 - 0.5 * Math.cos(Math.PI * t));
      } else if (k < wPolRamp) {
        const t = (k + wPolRamp + 1) / (2 * wPolRamp + 1);
        val = hNeg + (hPos - hNeg) * (0.5 - 0.5 * Math.cos(Math.PI * t));
      } else if (k >= dPolInt - wPolRamp) {
        const t = (k - (dPolInt - wPolRamp) + 1) / (2 * wPolRamp + 1);
        val = hNeg + (hPos - hNeg) * (0.5 - 0.5 * Math.cos(Math.PI * t));
      }
      this.vpLoop.buf[idx] = val;
    }
    const firstPol = this.vpLoop.buf[(-dPolInt) & DELAY_MASK];
    this.vpLoop.x1 = this.vpLoop.x2 = this.vpLoop.y1 = this.vpLoop.y2 = firstPol;
    this.vpLp = firstPol;

    this.energyEnv = Math.max(1e-4, e0);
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
    if (!this.reportedRunning) {
      this.reportedRunning = true;
      this.port.postMessage({ type: 'RUNNING' });
    }
    const out = outputs[0] && outputs[0][0];
    if (!out) return true;
    const nFrames = out.length;

    // Fast path when completely idle and silent (unless woken by shared-bridge sympathetic motion)
    const sharedBus = this._sharedBus;
    const hasSympBus =
      sharedBus !== null &&
      this._sympEnabled &&
      !this.silencing &&
      sharedBus.voices.length > 1 &&
      sharedBus.activePeak > 1e-7;

    if (
      !this.bowEngaged &&
      !this.pluckActive &&
      !this.silencing &&
      !hasSympBus &&
      this.smoothBowForce < 1e-5 &&
      this.energyEnv < 1e-9 &&
      this.prevTail === 0
    ) {
      if (this._bridgeVelUsed) {
        this.clearBridgeVelocityBus();
      }
      out.fill(0);
      this.lastOut = 0;
      return true;
    }

    const isPluckMode = this.mode === 'pluck';
    this.ensureRateConstants();
    const osRate = this._osRate;
    const dtOs = 1 / osRate;
    const paramAlpha = this._paramAlpha;
    const forceAlpha = this._forceAlpha;
    const dcR = this._dcR;
    const dsAlpha = this._dsAlpha;
    const energyAlpha = this._energyAlpha;
    const fretLeak = this._fretLeak;

    // Well-rosined cello horsehair friction parameters
    const muS = 0.80;
    const muD = 0.29;
    const v0 = 0.22;

    // Torsional compliance widens the stable Helmholtz locking region across the Schelleng wedge
    const zEff = Math.max(0.03, this.waveImpedanceZ0 * 0.80);
    const inv2Z = 0.5 / zEff;

    // Frequency-dependent bridge & nut 1-pole reflection filters scaled by string material brightness
    const isStopped = this.stoppedFrac < 0.985;
    const brightScale = 0.55 + 0.55 * this.materialBrightness; // nylon/gut darker, steel brighter
    const isHammerLoop = isPluckMode && this.isHammerMode;
    // Piano strings: high-carbon steel wire has flat internal loss across H1-H8 (-12..-25 dB/s in piano.wav!).
    // Keeping loop lowpass high (~16-28 kHz) prevents quadratic f^2 killing of H3-H8 while the coupled
    // nonlinear felt hammer shapes the warm initial rolloff!
    const fBridgeLp = isHammerLoop
      ? Math.min(osRate * 0.46, Math.max(16000, this.smoothPitchHz * 72 * brightScale))
      : Math.min(osRate * 0.38, Math.max(2200, this.smoothPitchHz * 32 * brightScale));
    const gBridgeLp = Math.exp((-2 * Math.PI * fBridgeLp) / osRate);
    const fNutLp = isHammerLoop
      ? Math.min(osRate * 0.46, Math.max(20000, this.smoothPitchHz * 84 * brightScale))
      : Math.min(osRate * 0.38, Math.max(2000, this.smoothPitchHz * (isStopped ? 24 : 38) * brightScale));
    const gNutLp = Math.exp((-2 * Math.PI * fNutLp) / osRate);

    // Finite horsehair ribbon width (measured from 3D bow geom: wider hair -> lower cutoff, narrower -> crisper)
    const ribbonScale = 0.009 / Math.max(0.002, this.bowRibbonWidthM);
    const fRibbon = Math.min(osRate * 0.38, Math.max(1600, this.smoothPitchHz * 24 * ribbonScale));
    const gRibbon = Math.exp((-2 * Math.PI * fRibbon) / osRate);

    // Strictly physical, bow-state-invariant reflection factors derived from string intrinsicQ & bridgeCoupling:
    //   1 / Q_total = 1 / Q_string + 1 / Q_bridge(bridgeCoupling) + 1 / Q_nut(isStopped)
    const qString = Math.max(180, this.intrinsicQ);
    let rBridge;
    let rNut;
    let sinPol;
    let cosPol;
    let rPol;
    let gPolLp;
    if (isPluckMode) {
      if (this.isHammerMode) {
        // Authentic two-stage concert grand piano decay calibrated toward Piano3.wav's lush, long singing sustain
        const pitchQBoost = Math.max(1.0, Math.min(3.2, Math.pow(this.smoothPitchHz / 90, 0.56)));
        const qBridgeVert = (1.35 * pitchQBoost) / (1 / Math.max(1600, qString) + (0.00045 + 0.00095 * this.bridgeCoupling));
        const qNutPluck = isStopped ? 240 : Math.max(1900, qString * 1.30) * pitchQBoost;
        rBridge = Math.exp(-Math.PI / (2 * qBridgeVert));
        rNut = Math.exp(-Math.PI / (2 * qNutPluck));
        const qVertEff = 2 / (1 / qBridgeVert + 1 / qNutPluck);
        const qHoriz = Math.max(qVertEff * 4.8, qString * 3.0 * pitchQBoost);
        rPol = Math.exp(-Math.PI / qHoriz);
        sinPol = 0.008 + 0.014 * this.bridgeCoupling;
        cosPol = Math.sqrt(1 - sinPol * sinPol);
        gPolLp = Math.exp((-2 * Math.PI * Math.min(osRate * 0.44, Math.max(12000, this.smoothPitchHz * 54 * brightScale))) / osRate);
      } else {
        // Two-stage plucked decay: vertical polarization transfers energy rapidly into bridge/soundboard,
        // while horizontal polarization (parallel to soundboard) sees higher bridge impedance and rings longer!
        const qBridgeVert = 1 / (1 / qString + (0.0014 + 0.0046 * this.bridgeCoupling));
        const qNutPluck = isStopped ? 210 : Math.min(1200, qString * 0.72);
        rBridge = Math.exp(-Math.PI / (2 * qBridgeVert));
        rNut = Math.exp(-Math.PI / (2 * qNutPluck));
        const qVertEff = 2 / (1 / qBridgeVert + 1 / qNutPluck);
        const qHoriz = Math.max(qVertEff * 4.2, qString * (1.35 - 0.25 * this.bridgeCoupling));
        rPol = Math.exp(-Math.PI / qHoriz);
        sinPol = 0.008 + 0.018 * this.bridgeCoupling;
        cosPol = Math.sqrt(1 - sinPol * sinPol);
        gPolLp = Math.exp((-2 * Math.PI * Math.min(osRate * 0.36, Math.max(2600, this.smoothPitchHz * 28 * brightScale))) / osRate);
      }
    } else {
      // Stronger bridge coupling transfers more energy into the soundbox (lower Q_bridge, higher radiation)
      const qBridge = 1 / (1 / qString + (0.00055 + 0.00090 * this.bridgeCoupling));
      const qNut = isStopped ? 210 : Math.min(1100, qString * 0.65);
      rBridge = Math.exp(-Math.PI / (2 * qBridge));
      rNut = Math.exp(-Math.PI / (2 * qNut));
      // Strictly passive orthogonal rotation coupling between polarizations at the bridge (scales with bridgeCoupling)
      sinPol = 0.006 + 0.016 * this.bridgeCoupling;
      cosPol = Math.sqrt(1 - sinPol * sinPol);
      rPol = Math.exp(-Math.PI / 280);
      gPolLp = Math.exp((-2 * Math.PI * Math.min(osRate * 0.34, Math.max(2400, this.smoothPitchHz * 22))) / osRate);
    }

    // Stiffness dispersion allpass coefficient from Fletcher inharmonicity B
    // (4-stage cascaded allpass in piano HAMMER mode: subtle 1-3 cent Steinway partial stretch, NOT metallic toy-piano!)
    const dispStages = isHammerLoop ? 4 : 1;
    const dispCoeff = isHammerLoop
      ? clampFinite(-Math.sqrt(Math.max(1e-7, this.inharmonicityB)) * 0.42, -0.085, -0.008, -0.025)
      : clampFinite(-Math.sqrt(this.inharmonicityB) * 1.4, -0.35, 0, 0);

    // Group delay of the 1-pole lowpass filters & cascaded dispersion allpass at DC
    const bridgeLpDelay = gBridgeLp / Math.max(1e-4, 1 - gBridgeLp);
    const nutLpDelay = gNutLp / Math.max(1e-4, 1 - gNutLp);
    const dispDelay = dispStages * ((1 - dispCoeff) / Math.max(0.2, 1 + dispCoeff));
    const totalLoopFilterDelay = bridgeLpDelay + nutLpDelay + dispDelay;

    // Expressive left-hand vibrato (~5.2 Hz, fuller on finger-stopped notes than open strings; bow mode only)
    const vibInc = (2 * Math.PI * this.vibRateHz) / osRate;
    const vibMaxFrac = isStopped ? 0.0056 : 0.0016;
    const wolfInc = !isPluckMode && this.wolfBeatHz > 0.5 ? (2 * Math.PI * this.wolfBeatHz) / osRate : 0;

    let smoothPitch = this.smoothPitchHz;
    let smoothBeta = this.smoothBeta;
    let smoothVel = this.smoothBowVel;
    let smoothForce = this.smoothBowForce;
    let bridgeLp = this.bridgeLp;
    let nutLp = this.nutLp;
    let dispX1 = this.dispX1;
    let dispY1 = this.dispY1;
    let dispX2 = this.dispX2;
    let dispY2 = this.dispY2;
    let dispX3 = this.dispX3;
    let dispY3 = this.dispY3;
    let dispX4 = this.dispX4;
    let dispY4 = this.dispY4;
    let dvLp = this.dvLp;
    let vpLp = this.vpLp;
    let dsLp1 = this.dsLp1;
    let dsLp2 = this.dsLp2;
    let dcX1 = this.dcX1;
    let dcY1 = this.dcY1;
    let vibPhase = this.vibPhase;
    let wolfPhase = this.wolfPhase;
    let activeSec = this.activeSec;
    let energyEnv = this.energyEnv;
    let pluckEnergy = this.pluckEnergy;
    let fretDisp = this.fretDisp;

    const targetPitch = this.targetPitchHz;
    const targetBeta = this.targetBeta;
    const targetVel = this.targetBowVel;
    const targetForce = this.targetBowForce;
    const wolfDepth = this.wolfBeatDepth;
    const pluckDroopCoeff = this.pluckDroopCoeff;
    const pluckDetuneRatio = this.pluckDetuneRatio;
    const actionHeightMm = this.actionHeightMm;
    // Converts normalized vertical waveguide velocity to virtual transverse displacement in mm
    const fretDispScale = isPluckMode ? ((2 * Math.PI * smoothPitch) / osRate) * 3.2 : 0;

    // Update delay lengths once per control sub-block (every 16 output frames = 0.33 ms)
    let subCounter = 0;
    const silencing = this.silencing;
    const silenceStep = this._silenceStep;
    let silenceFade = this.silenceFade;
    let pluckRampPos = this.pluckRampPos;
    const pluckRampLen = this.pluckRampLen;
    let prevTail = this.prevTail;
    const tailDecay = this._tailDecay;

    // Cap active bridge biquads to top 4 in piano HAMMER mode (the shared soundboard ConvolverNode renders full IR)
    const bridgeModeCount = isHammerLoop ? Math.min(4, this.bridgeModeCount) : this.bridgeModeCount;
    const bmB0 = this.bmB0;
    const bmA1 = this.bmA1;
    const bmA2 = this.bmA2;
    const bmX1 = this.bmX1;
    const bmX2 = this.bmX2;
    const bmY1 = this.bmY1;
    const bmY2 = this.bmY2;
    const bridgeVelOut = this._bridgeVelOut;
    const sharedSumVel = sharedBus !== null && this._sympEnabled && sharedBus.voices.length > 1 ? sharedBus.sumVel : null;
    const sympScale = sharedSumVel !== null
      ? clampFinite(this.sympatheticResonance * this.bridgeCoupling, 0, 0.50, 0.12)
      : 0;
    let blockBridgePeak = 0;

    for (let i = 0; i < nFrames; i++) {
      let decimated = 0;

      for (let os = 0; os < 2; os++) {
        const tick = (i << 1) + os;
        smoothPitch += paramAlpha * (targetPitch - smoothPitch);
        smoothBeta += paramAlpha * (targetBeta - smoothBeta);
        if (!isPluckMode) {
          smoothVel += forceAlpha * (targetVel - smoothVel);
          smoothForce += forceAlpha * (targetForce - smoothForce);

          if (this.bowEngaged) {
            activeSec += dtOs;
          } else {
            activeSec *= 0.9995;
          }

          // Expressive vibrato bloom (starts gently after 45 ms)
          vibPhase += vibInc;
          if (vibPhase > 6.283185307179586) vibPhase -= 6.283185307179586;
        }
        const vibEnv = !isPluckMode && activeSec > 0.045 ? Math.min(1, (activeSec - 0.045) / 0.15) : 0;
        const vibMod = isPluckMode ? 1.0 : 1 + vibMaxFrac * vibEnv * Math.sin(vibPhase);

        if (subCounter === 0) {
          const droopMod = isPluckMode && pluckDroopCoeff > 0
            ? Math.sqrt(1 + Math.min(0.56, pluckDroopCoeff * pluckEnergy))
            : 1.0;
          const effPitch = Math.max(28, smoothPitch * vibMod * droopMod);
          if (Math.abs(effPitch - this._lastDelayPitch) > 1e-3 || Math.abs(smoothBeta - this._lastDelayBeta) > 1e-4) {
            this._lastDelayPitch = effPitch;
            this._lastDelayBeta = smoothBeta;
            const periodSamples = osRate / effPitch;
            // Subtract exact filter phase delays at `effPitch` so oscillating fundamental stays < 1 cent up to C7
            const wEff = (2 * Math.PI * effPitch) / osRate;
            const exactLoopDelay =
              lpPhaseDelaySamples(gBridgeLp, wEff) +
              lpPhaseDelaySamples(gNutLp, wEff) +
              dispStages * allpassPhaseDelaySamples(dispCoeff, wEff);
            const availDelay = Math.max(12, periodSamples - exactLoopDelay);
            const dBridgeOneWay = Math.max(2.6, 0.5 * availDelay * smoothBeta);
            const dNutOneWay = Math.max(2.6, 0.5 * availDelay - dBridgeOneWay);
            setThiranDelay(this.vbPlus, dBridgeOneWay);
            setThiranDelay(this.vbMinus, dBridgeOneWay);
            setThiranDelay(this.vnPlus, dNutOneWay);
            setThiranDelay(this.vnMinus, dNutOneWay);
            // Companion perpendicular polarization detuned by +0.13% (bow) or pluckDetuneRatio (pluck)
            const polDetune = isPluckMode ? (1 + pluckDetuneRatio) : 1.0013;
            const wPol = wEff * polDetune;
            const dPol = Math.max(6, (osRate / (effPitch * polDetune)) - lpPhaseDelaySamples(gPolLp, wPol));
            setThiranDelay(this.vpLoop, dPol);
          }
        }
        subCounter = (subCounter + 1) & 31;

        // 1. Read incoming traveling waves at bridge, nut, and bow point
        const vAtBridge = readThiranDelay(this.vbPlus);
        const vAtNut = readThiranDelay(this.vnPlus);
        const vbIn = readThiranDelay(this.vbMinus);
        const vnIn = readThiranDelay(this.vnMinus);
        const vpIn = readThiranDelay(this.vpLoop);

        // 2. Bridge reflection (inverted, 1-pole viscoelastic LP, 1- or 4-stage dispersion AP, + cross-polarization)
        bridgeLp = (1 - gBridgeLp) * vAtBridge + gBridgeLp * bridgeLp;
        let dispOut = dispCoeff * bridgeLp + dispX1 - dispCoeff * dispY1;
        dispX1 = bridgeLp;
        dispY1 = Math.abs(dispOut) < 1e-24 ? 0 : dispOut;
        if (isHammerLoop) {
          const d2 = dispCoeff * dispOut + dispX2 - dispCoeff * dispY2;
          dispX2 = dispOut;
          dispY2 = Math.abs(d2) < 1e-24 ? 0 : d2;
          const d3 = dispCoeff * d2 + dispX3 - dispCoeff * dispY3;
          dispX3 = d2;
          dispY3 = Math.abs(d3) < 1e-24 ? 0 : d3;
          const d4 = dispCoeff * d3 + dispX4 - dispCoeff * dispY4;
          dispX4 = d3;
          dispY4 = Math.abs(d4) < 1e-24 ? 0 : d4;
          dispOut = d4;
        }

        // Optional wolf-note bridge admittance modulation
        let rB = rBridge;
        if (wolfInc > 0 && wolfDepth > 0.01) {
          wolfPhase += wolfInc;
          if (wolfPhase > 6.283185307179586) wolfPhase -= 6.283185307179586;
          rB -= 0.018 * wolfDepth * (0.5 + 0.5 * Math.sin(wolfPhase));
        }

        const vIncBridge = cosPol * dispOut - sinPol * vpIn;

        // 2b. Two-way modal bridge admittance bank Y_b(ω):
        //     v_b(t) = Σ_k H_k(z) * v_inc(t),  v_refl = r_B * (-v_inc + 2 * v_b_total)
        let vBridgeModal = 0;
        if (bridgeModeCount > 0) {
          for (let m = 0; m < bridgeModeCount; m++) {
            const x2 = bmX2[m];
            const y = bmB0[m] * (vIncBridge - x2) - bmA1[m] * bmY1[m] - bmA2[m] * bmY2[m];
            bmX2[m] = bmX1[m];
            bmX1[m] = vIncBridge;
            bmY2[m] = bmY1[m];
            const yClean = Math.abs(y) < 1e-24 ? 0 : y;
            bmY1[m] = yClean;
            vBridgeModal += yClean;
          }
        }

        // Heavy cast-iron-framed piano bridges have ~4-5x lower driving-point mobility than thin violin/guitar bridges;
        // scaling `vBridgeModal` by 0.22 in HAMMER mode prevents high-Z0 bass strings (C3/E3) from draining in 80 ms!
        if (isHammerLoop) vBridgeModal *= 0.22;

        // Record bridge velocity onto shared-body bus in O(1) via running sum (eliminates O(N^2) 22-voice CPU spike!)
        let vBridgeTotal = vBridgeModal;
        if (sharedBus !== null && tick < BRIDGE_BUS_TICKS) {
          const busSample = bridgeModeCount > 0 ? vBridgeModal : 0.03 * this.bridgeCoupling * vIncBridge;
          const prevMine = bridgeVelOut[tick];
          bridgeVelOut[tick] = busSample;
          const absB = Math.abs(busSample);
          if (absB > blockBridgePeak) blockBridgePeak = absB;
          if (sharedSumVel !== null) {
            const sympSum = sharedSumVel[tick] - prevMine;
            sharedSumVel[tick] = sympSum + busSample;
            vBridgeTotal += sympScale * sympSum;
          } else if (sharedBus.sumVel) {
            sharedBus.sumVel[tick] = sharedBus.sumVel[tick] - prevMine + busSample;
          }
        }

        const vBridgeRefl = rB * (-vIncBridge + 2 * vBridgeTotal);
        writeDelay(this.vbMinus, vBridgeRefl);

        // 3. Nut / fingerboard reflection
        nutLp = (1 - gNutLp) * vAtNut + gNutLp * nutLp;
        writeDelay(this.vnMinus, -rNut * nutLp);

        // 4. Interaction at contact point: Friedlander-Keller stick-slip (bow),
        //    real coupled 1-DOF nonlinear felt hammer (piano), or unilateral fretboard buzz (pluck)
        const vh = vbIn + vnIn;
        let dv = 0;
        if (this.isHammerMode && this.hammerActive) {
          // 4x sub-stepped 1-DOF Hunt-Crossley felt ODE during the ~1-3 ms contact window:
          // prevents peak-force clipping on loud ff strikes while costing zero steady-state CPU.
          const subDt = dtOs * 0.25;
          const maxF = 14.0 * this.hammerZ0 * (this.hammerV0 + 0.5);
          let dvSum = 0;
          let lastDelta = this.hammerY - this.stringStrikeY;
          for (let sub = 0; sub < 4; sub++) {
            const delta = this.hammerY - this.stringStrikeY;
            lastDelta = delta;
            let subDv = 0;
            if (delta > 0) {
              const dDelta = this.hammerV - vh;
              const lossTerm = Math.max(0.15, Math.min(2.2, 1 + this.hammerAlpha * dDelta));
              let fH = this.hammerK * Math.pow(delta, this.hammerP) * lossTerm;
              if (fH > maxF) fH = maxF;
              subDv = fH / (2 * this.hammerZ0);
              this.hammerV -= fH * this.hammerInvM * subDt;
            }
            this.hammerY += this.hammerV * subDt;
            this.stringStrikeY = this.stringStrikeY * 0.9999 + (vh + subDv) * subDt;
            dvSum += subDv;
          }
          dv = dvSum * 0.25;
          this.hammerTicks++;
          if ((lastDelta < -1e-5 && this.hammerV < 0 && this.hammerTicks > 24) || this.hammerTicks >= this.hammerMaxTicks) {
            this.hammerActive = false;
          }
        }

        // Companion perpendicular polarization (or unison piano string course) reflection at bridge
        vpLp = (1 - gPolLp) * (rPol * (cosPol * vpIn + sinPol * dispOut)) + gPolLp * vpLp;
        const vpOut = vpLp + dv * 0.28;
        writeDelay(this.vpLoop, Math.abs(vpOut) < 1e-24 ? 0 : vpOut);

        if (isPluckMode) {
          // Track instantaneous waveguide slope energy for Kirchhoff-Carrier tension pitch droop
          const instE = vAtBridge * vAtBridge + vpIn * vpIn;
          pluckEnergy += energyAlpha * (instE - pluckEnergy);

          // Unilateral fretboard / fingerboard contact buzz when downward vertical displacement exceeds actionHeightMm
          // (never applied to hammered pianos, which have no fretboard!)
          if (!this.isHammerMode && actionHeightMm < 15.0) {
            fretDisp = fretLeak * fretDisp + vh * fretDispScale;
            if (fretDisp < -actionHeightMm) {
              const penetration = -actionHeightMm - fretDisp;
              const rawFretDv = 0.24 * penetration + (vh < 0 ? -0.48 * vh : 0);
              dv = rawFretDv > 0.55 ? 0.55 : rawFretDv;
              fretDisp = -actionHeightMm + 0.15 * penetration;
            }
          }
        } else if (smoothForce > 1e-4) {
          // Subtle horsehair micro-roughness (±1.2%) seeds clean stick-slip initiation without scratchiness
          const vBow = smoothVel * (1 + 0.012 * this.nextNoise());
          const diff = vBow - vh;
          const uh = Math.abs(diff);
          const a = smoothForce * inv2Z;
          const stickThresh = a * muS;

          if (uh <= stickThresh) {
            // Sticking regime: string moves rigidly with bow hair
            dv = diff;
          } else {
            // Slipping regime: exact positive root of u^2 + (v0 - (uh - a*muD))*u - v0*(uh - a*muS) = 0
            const bQuad = v0 - (uh - a * muD);
            const cExcess = uh - stickThresh; // guaranteed > 0
            const disc = bQuad * bQuad + 4 * v0 * cExcess;
            const uSlip = 0.5 * (-bQuad + Math.sqrt(disc > 0 ? disc : 0));
            const sgn = diff >= 0 ? 1 : -1;
            const vStr = vBow - sgn * uSlip;
            dv = vStr - vh;
          }
          // Finite horsehair ribbon width rounds the sharpest stick-slip corner spikes
          dvLp = (1 - gRibbon) * dv + gRibbon * dvLp;
          dv = dvLp;
        } else {
          dvLp *= 0.95;
        }

        // Write outgoing waves from contact point into bridge-side and nut-side segments
        const vToBridge = vnIn + dv;
        const vToNut = vbIn + dv;
        writeDelay(this.vbPlus, vToBridge);
        writeDelay(this.vnPlus, vToNut);

        // Bridge transverse force proxy:
        //   - BOW: normalized by beta so dynamic bow velocity & pressure express naturally
        //   - HAMMER (piano): balanced blend of primary + detuned unison course + subtle felt knock
        //   - PLUCK: strong vertical soundboard coupling + weaker horizontal coupling -> two-stage decay
        let knockSample = 0;
        if (this.knockEnv > 1e-5) {
          knockSample = this.knockEnv * Math.sin(this.knockPhase);
          this.knockPhase += this.knockInc;
          this.knockEnv *= this.knockDecay;
        }
        if (this.feltTransientEnv > 1e-5) {
          // Band-limited felt-on-string crisp attack transient (~2-6 kHz) that gives mf/ff strikes tactile immediacy
          const rawN = this.nextNoise();
          this.feltTransientLp += 0.42 * (rawN - this.feltTransientLp);
          knockSample += this.feltTransientEnv * (this.feltTransientLp - 0.35 * rawN * 0.25);
          this.feltTransientEnv *= this.feltTransientDecay;
        }
        const rawBridge = isPluckMode
          ? (this.isHammerMode
            ? (vAtBridge + 0.56 * vpIn) * 0.62 + knockSample
            : (vAtBridge + 0.22 * vpIn) * 0.72)
          : (vAtBridge + 0.36 * vpIn) * (smoothBeta * 1.55);
        energyEnv = 0.9992 * energyEnv + 0.0008 * (rawBridge * rawBridge);

        // 2-stage lowpass before 2:1 decimation
        dsLp1 += dsAlpha * (rawBridge - dsLp1);
        dsLp2 += dsAlpha * (dsLp1 - dsLp2);
        decimated = dsLp2;
      }

      // DC blocker + soft-knee safety guard at native AudioContext sample rate
      const dcOut = decimated - dcX1 + dcR * dcY1;
      dcX1 = decimated;
      dcY1 = Math.abs(dcOut) < 1e-22 ? 0 : dcOut;

      if (!Number.isFinite(dcOut)) {
        this.resetState();
        out.fill(0, i);
        return true;
      }
      const absS = Math.abs(dcOut);
      // C^1-continuous soft-knee safety guard: exact unity up to 0.65, smooth asymptote at 0.90 (never > 1.0)
      let sampleOut = absS > 0.65 ? Math.sign(dcOut) * (0.65 + 0.25 * Math.tanh((absS - 0.65) / 0.25)) : dcOut;
      if (isPluckMode && pluckRampPos < pluckRampLen) {
        if (this.isHammerMode) {
          // Short 1.5 ms anti-click onset + gentle soundboard bloom floor (0.45 -> 1.0) so crisp hammer attack is never muted
          const clickLen = Math.max(12, Math.round(0.0015 * sampleRate));
          const clickEnv = pluckRampPos < clickLen ? 0.5 - 0.5 * Math.cos((Math.PI * pluckRampPos) / clickLen) : 1.0;
          const bloomEnv = 0.45 + 0.55 * (0.5 - 0.5 * Math.cos((Math.PI * pluckRampPos) / pluckRampLen));
          sampleOut *= clickEnv * bloomEnv;
        } else {
          sampleOut *= 0.5 - 0.5 * Math.cos((Math.PI * pluckRampPos) / pluckRampLen);
        }
        pluckRampPos++;
      }
      if (prevTail !== 0) {
        prevTail *= tailDecay;
        if (Math.abs(prevTail) < 1e-6) prevTail = 0;
        sampleOut += prevTail;
      }
      if (silencing) {
        silenceFade -= silenceStep;
        if (silenceFade <= 0) {
          out.fill(0, i);
          this.pluckActive = false;
          this.smoothBowForce = 0;
          this.smoothBowVel = 0;
          this.resetState();
          return true;
        }
        sampleOut *= silenceFade;
      } else if (silenceFade < 1.0) {
        silenceFade = Math.min(1.0, silenceFade + silenceStep);
        sampleOut *= silenceFade;
      }
      out[i] = sampleOut;
    }

    if (sharedBus !== null) {
      this._bridgeVelUsed = blockBridgePeak > 0;
      this._lastBridgePeak = blockBridgePeak;
      updateSharedBusPeak(sharedBus);
    }

    this.silenceFade = silenceFade;
    this.pluckRampPos = pluckRampPos;
    this.prevTail = prevTail;
    this.lastOut = nFrames > 0 ? out[nFrames - 1] : 0;

    this.smoothPitchHz = smoothPitch;
    this.smoothBeta = smoothBeta;
    this.smoothBowVel = smoothVel;
    this.smoothBowForce = smoothForce;
    this.bridgeLp = bridgeLp;
    this.nutLp = nutLp;
    this.dispX1 = dispX1;
    this.dispY1 = dispY1;
    this.dispX2 = dispX2;
    this.dispY2 = dispY2;
    this.dispX3 = dispX3;
    this.dispY3 = dispY3;
    this.dispX4 = dispX4;
    this.dispY4 = dispY4;
    this.dvLp = dvLp;
    this.vpLp = vpLp;
    this.dsLp1 = dsLp1;
    this.dsLp2 = dsLp2;
    this.dcX1 = dcX1;
    this.dcY1 = dcY1;
    this.vibPhase = vibPhase;
    this.wolfPhase = wolfPhase;
    this.activeSec = activeSec;
    this.energyEnv = energyEnv;
    this.pluckEnergy = pluckEnergy;
    this.fretDisp = fretDisp;
    if (isPluckMode && energyEnv < 1e-10) {
      this.pluckActive = false;
    }

    return true;
  }
}

registerProcessor('physbox-bowed-string', BowedStringProcessor);
