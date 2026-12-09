// ---------------------------------------------------------------------------
// Off-Main-Thread 2x-Oversampled Time-Domain Bowed String Waveguide Processor
// (McIntyre-Schumacher-Woodhouse + Exact Friedlander-Keller Stick-Slip Solver)
// ---------------------------------------------------------------------------
//
// Loaded from same-origin `/bowedStringProcessor.js` by `modalAudioWorklet.ts`.
// Each bowed string slot owns one processor instance feeding directly into that
// slot's 3D FDTD `bodyConvolver`, `bowLowpass`, `voiceGain`, and spatial stage.
//
// Physics implemented (zero heap allocations inside `process()`):
//   1. Two-segment digital waveguide string split at live bow contact `beta`:
//      - Bridge-side segment (length beta * L) and nut-side segment ((1-beta) * L)
//      - 2nd-order Thiran allpass fractional delay interpolation (flat magnitude,
//        maximally flat group delay, exact pitch to < 1 cent up to 2 kHz)
//      - Frequency-dependent 1-pole viscoelastic / bridge / fingerboard damping
//        plus 1st-order stiffness dispersion allpass from Fletcher `inharmonicityB`
//   2. Closed-form analytical Friedlander-Keller hyperbolic rosin stick-slip
//      solver at 2x oversampling (`osRate = 2 * sampleRate`):
//      - Exact sticking test `|2 * Z_eff * (v_bow - v_h)| <= mu_s * F_N`
//      - Exact positive-root quadratic solution during slip (strictly passive,
//        zero Newton iterations, zero convergence failures!)
//      - Torsional wave compliance (`Z_eff = Z_0 / (1 + k_tors)`) for realistic
//        Schelleng Helmholtz locking across the bow-force wedge
//   3. Cross-polarization companion waveguide (weakly coupled at the bridge,
//      detuned ~0.12%) for natural acoustic warmth & two-stage free-string ring
//      when the bow lifts off (`RELEASE`).
// ---------------------------------------------------------------------------

const MAX_DELAY_SAMPLES = 8192; // supports down to ~24 Hz even at 96 kHz AudioContext (192 kHz oversampled)
const DELAY_MASK = MAX_DELAY_SAMPLES - 1;
const REF_SAMPLE_RATE = 48000;

function clampFinite(v, lo, hi, fallback) {
  if (!Number.isFinite(v)) return fallback;
  return v < lo ? lo : v > hi ? hi : v;
}

function createDelayLine() {
  return {
    buf: new Float64Array(MAX_DELAY_SAMPLES),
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
    this.vibPhase = 0;
    this.wolfPhase = 0;
    this.activeSec = 0;

    // Rate-dependent constants
    this._cachedSr = 0;
    this._osRate = REF_SAMPLE_RATE * 2;
    this._paramAlpha = 0.002;
    this._forceAlpha = 0.004;
    this._dcR = 0.997;
    this._dsAlpha = 0.55;

    // Energy tracking so silent slots skip delay work
    this.energyEnv = 0;
    this.rng = 0x51a7c3d9;
    this.reportedRunning = false;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'UPDATE') {
        this.applyUpdate(msg);
      } else if (msg.type === 'RELEASE') {
        this.bowEngaged = false;
        this.targetBowForce = 0;
        this.targetBowVel = 0;
      } else if (msg.type === 'SILENCE') {
        this.bowEngaged = false;
        this.targetBowForce = 0;
        this.targetBowVel = 0;
        this.smoothBowForce = 0;
        this.smoothBowVel = 0;
        this.resetState();
      }
    };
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
    this.dvLp = 0;
    this.dsLp1 = 0;
    this.dsLp2 = 0;
    this.dcX1 = 0;
    this.dcY1 = 0;
    this.energyEnv = 0;
    this.activeSec = 0;
  }

  applyUpdate(msg) {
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

    // Fast path when completely idle and silent
    if (!this.bowEngaged && this.smoothBowForce < 1e-5 && this.energyEnv < 1e-9) {
      out.fill(0);
      return true;
    }

    const sr = this.ensureRateConstants();
    const osRate = this._osRate;
    const dtOs = 1 / osRate;
    const paramAlpha = this._paramAlpha;
    const forceAlpha = this._forceAlpha;
    const dcR = this._dcR;
    const dsAlpha = this._dsAlpha;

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
    const fBridgeLp = Math.min(osRate * 0.38, Math.max(2200, this.smoothPitchHz * 32 * brightScale));
    const gBridgeLp = Math.exp((-2 * Math.PI * fBridgeLp) / osRate);
    const fNutLp = Math.min(osRate * 0.38, Math.max(2000, this.smoothPitchHz * (isStopped ? 24 : 38) * brightScale));
    const gNutLp = Math.exp((-2 * Math.PI * fNutLp) / osRate);

    // Finite horsehair ribbon width (measured from 3D bow geom: wider hair -> lower cutoff, narrower -> crisper)
    const ribbonScale = 0.009 / Math.max(0.002, this.bowRibbonWidthM);
    const fRibbon = Math.min(osRate * 0.38, Math.max(1600, this.smoothPitchHz * 24 * ribbonScale));
    const gRibbon = Math.exp((-2 * Math.PI * fRibbon) / osRate);

    // Strictly physical, bow-state-invariant reflection factors derived from string intrinsicQ & bridgeCoupling:
    //   1 / Q_total = 1 / Q_string + 1 / Q_bridge(bridgeCoupling) + 1 / Q_nut(isStopped)
    const qString = Math.max(180, this.intrinsicQ);
    // Stronger bridge coupling transfers more energy into the soundbox (lower Q_bridge, higher radiation)
    const qBridge = 1 / (1 / qString + (0.00055 + 0.00090 * this.bridgeCoupling));
    const qNut = isStopped ? 210 : Math.min(1100, qString * 0.65);
    const rBridge = Math.exp(-Math.PI / (2 * qBridge));
    const rNut = Math.exp(-Math.PI / (2 * qNut));

    // 1st-order stiffness dispersion allpass coefficient from Fletcher inharmonicity B
    const dispCoeff = clampFinite(-Math.sqrt(this.inharmonicityB) * 1.4, -0.35, 0, 0);

    // Group delay of the 1-pole lowpass filters & 1st-order dispersion allpass at DC
    const bridgeLpDelay = gBridgeLp / Math.max(1e-4, 1 - gBridgeLp);
    const nutLpDelay = gNutLp / Math.max(1e-4, 1 - gNutLp);
    const dispDelay = (1 - dispCoeff) / Math.max(0.2, 1 + dispCoeff);
    const totalLoopFilterDelay = bridgeLpDelay + nutLpDelay + dispDelay;

    // Strictly passive orthogonal rotation coupling between polarizations at the bridge (scales with bridgeCoupling)
    const sinPol = 0.006 + 0.016 * this.bridgeCoupling;
    const cosPol = Math.sqrt(1 - sinPol * sinPol);
    const rPol = Math.exp(-Math.PI / 280);
    const gPolLp = Math.exp((-2 * Math.PI * Math.min(osRate * 0.34, Math.max(2400, this.smoothPitchHz * 22))) / osRate);

    // Expressive left-hand vibrato (~5.2 Hz, fuller on finger-stopped notes than open strings)
    const vibInc = (2 * Math.PI * 5.22) / osRate;
    const vibMaxFrac = isStopped ? 0.0056 : 0.0016;
    const wolfInc = this.wolfBeatHz > 0.5 ? (2 * Math.PI * this.wolfBeatHz) / osRate : 0;

    let smoothPitch = this.smoothPitchHz;
    let smoothBeta = this.smoothBeta;
    let smoothVel = this.smoothBowVel;
    let smoothForce = this.smoothBowForce;
    let bridgeLp = this.bridgeLp;
    let nutLp = this.nutLp;
    let dispX1 = this.dispX1;
    let dispY1 = this.dispY1;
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

    const targetPitch = this.targetPitchHz;
    const targetBeta = this.targetBeta;
    const targetVel = this.targetBowVel;
    const targetForce = this.targetBowForce;
    const wolfDepth = this.wolfBeatDepth;

    // Update delay lengths once per control sub-block (every 16 output frames = 0.33 ms)
    let subCounter = 0;

    for (let i = 0; i < nFrames; i++) {
      let decimated = 0;

      for (let os = 0; os < 2; os++) {
        smoothPitch += paramAlpha * (targetPitch - smoothPitch);
        smoothBeta += paramAlpha * (targetBeta - smoothBeta);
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
        const vibEnv = activeSec > 0.045 ? Math.min(1, (activeSec - 0.045) / 0.15) : 0;
        const vibMod = 1 + vibMaxFrac * vibEnv * Math.sin(vibPhase);

        if (subCounter === 0) {
          const effPitch = Math.max(28, smoothPitch * vibMod);
          const periodSamples = osRate / effPitch;
          // Subtract filter phase delays so actual oscillating fundamental matches `effPitch`
          const availDelay = Math.max(12, periodSamples - totalLoopFilterDelay);
          const dBridgeOneWay = Math.max(2.6, 0.5 * availDelay * smoothBeta);
          const dNutOneWay = Math.max(2.6, 0.5 * availDelay * (1 - smoothBeta));
          setThiranDelay(this.vbPlus, dBridgeOneWay);
          setThiranDelay(this.vbMinus, dBridgeOneWay);
          setThiranDelay(this.vnPlus, dNutOneWay);
          setThiranDelay(this.vnMinus, dNutOneWay);
          // Companion perpendicular polarization detuned by +0.13%
          const dPol = Math.max(6, (osRate / (effPitch * 1.0013)) - (gPolLp / Math.max(1e-4, 1 - gPolLp)));
          setThiranDelay(this.vpLoop, dPol);
        }
        subCounter = (subCounter + 1) & 31;

        // 1. Read incoming traveling waves at bridge, nut, and bow point
        const vAtBridge = readThiranDelay(this.vbPlus);
        const vAtNut = readThiranDelay(this.vnPlus);
        const vbIn = readThiranDelay(this.vbMinus);
        const vnIn = readThiranDelay(this.vnMinus);
        const vpIn = readThiranDelay(this.vpLoop);

        // 2. Bridge reflection (inverted, 1-pole viscoelastic LP, dispersion AP, + cross-polarization coupling)
        bridgeLp = (1 - gBridgeLp) * vAtBridge + gBridgeLp * bridgeLp;
        const dispOut = dispCoeff * bridgeLp + dispX1 - dispCoeff * dispY1;
        dispX1 = bridgeLp;
        dispY1 = Math.abs(dispOut) < 1e-24 ? 0 : dispOut;

        // Optional wolf-note bridge admittance modulation
        let rB = rBridge;
        if (wolfInc > 0 && wolfDepth > 0.01) {
          wolfPhase += wolfInc;
          if (wolfPhase > 6.283185307179586) wolfPhase -= 6.283185307179586;
          rB -= 0.018 * wolfDepth * (0.5 + 0.5 * Math.sin(wolfPhase));
        }

        const vBridgeRefl = -rB * (cosPol * dispOut - sinPol * vpIn);
        writeDelay(this.vbMinus, vBridgeRefl);

        // Companion perpendicular polarization reflection at bridge (orthogonal rotation partner)
        vpLp = (1 - gPolLp) * (rPol * (cosPol * vpIn + sinPol * dispOut)) + gPolLp * vpLp;
        writeDelay(this.vpLoop, Math.abs(vpLp) < 1e-24 ? 0 : vpLp);

        // 3. Nut / fingerboard reflection
        nutLp = (1 - gNutLp) * vAtNut + gNutLp * nutLp;
        writeDelay(this.vnMinus, -rNut * nutLp);

        // 4. Exact Friedlander-Keller bow-string stick-slip interaction at bow point
        const vh = vbIn + vnIn;
        let dv = 0;

        if (smoothForce > 1e-4) {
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

        // Write outgoing waves from bow point into bridge-side and nut-side segments
        const vToBridge = vnIn + dv;
        const vToNut = vbIn + dv;
        writeDelay(this.vbPlus, vToBridge);
        writeDelay(this.vnPlus, vToNut);

        // Bridge transverse force proxy (normalized by beta so dynamic bow velocity & pressure express naturally)
        const rawBridge = (vAtBridge + 0.36 * vpIn) * (smoothBeta * 1.55);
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
      out[i] = absS > 0.75 ? Math.sign(dcOut) * (0.75 + 0.45 * Math.tanh((absS - 0.75) / 0.45)) : dcOut;
    }

    this.smoothPitchHz = smoothPitch;
    this.smoothBeta = smoothBeta;
    this.smoothBowVel = smoothVel;
    this.smoothBowForce = smoothForce;
    this.bridgeLp = bridgeLp;
    this.nutLp = nutLp;
    this.dispX1 = dispX1;
    this.dispY1 = dispY1;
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

    return true;
  }
}

registerProcessor('physbox-bowed-string', BowedStringProcessor);
