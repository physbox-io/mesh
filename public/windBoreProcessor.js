// ---------------------------------------------------------------------------
// Off-Main-Thread Physical 1D Kelly-Lochbaum Wind & Brass Bore Waveguide
// (Conical/Flared Bore + Viscothermal Wall Loss + Keefe Toneholes +
//  2x-Oversampled Nonlinear Reed / Brass-Lip / Flute-Jet Exciters)
// ---------------------------------------------------------------------------
//
// Loaded from same-origin `/windBoreProcessor.js` by `modalAudioWorklet.ts`.
// Each wind slot owns one processor instance feeding into that slot's 3D body
// `ConvolverNode`, `voiceGain`, and spatial stage (pan, air lowpass, ITD).
//
// Zero heap allocations inside `process()`!
// ---------------------------------------------------------------------------

const MAX_BORE_CELLS = 1536;
const MAX_JET_DELAY = 256;
const JET_MASK = MAX_JET_DELAY - 1;
const MAX_REFLECTION_TAPS = 512;
const REFL_HIST_SIZE = 512;
const REFL_HIST_MASK = REFL_HIST_SIZE - 1;
const SHOCK_BUF_SIZE = 512;
const SHOCK_MASK = SHOCK_BUF_SIZE - 1;
const REF_SAMPLE_RATE = 48000;

function clampFinite(v, lo, hi, fallback) {
  if (!Number.isFinite(v)) return fallback;
  return v < lo ? lo : v > hi ? hi : v;
}

class WindBoreProcessor extends AudioWorkletProcessor {
  constructor() {
    super();

    // Traveling pressure waves along the 1D conical/flared bore
    this.pPlus = new Float64Array(MAX_BORE_CELLS);
    this.pMinus = new Float64Array(MAX_BORE_CELLS);
    this.nextPlus = new Float64Array(MAX_BORE_CELLS);
    this.nextMinus = new Float64Array(MAX_BORE_CELLS);
    this.k = new Float64Array(MAX_BORE_CELLS);
    this.shunt = new Float64Array(MAX_BORE_CELLS);
    this.shuntLp = new Float64Array(MAX_BORE_CELLS);
    this.logAreaScratch = new Float64Array(MAX_BORE_CELLS + 1);

    // Flute air-jet transit delay line (for authentic edge-tone / overblowing physics)
    this.jetBuf = new Float64Array(MAX_JET_DELAY);
    this.jetIdx = 0;

    // Nonlinear Burgers shock-steepening fractional delay buffer for fortissimo brass blare
    this.shockBuf = new Float64Array(SHOCK_BUF_SIZE);
    this.shockIdx = 0;
    this.shockDc = 0;
    this.brassiness = 0;
    this.rawBreathKPa = 0;

    // Reflection-function bore mode (non-tubular 3D cavities: ocarinas, sculpted whistles, branched horns)
    this.boreMode = 0; // 0 = kl_ladder (1D tubular), 1 = reflection (causal FIR r[n])
    this.reflIr = new Float64Array(MAX_REFLECTION_TAPS);
    this.reflPrevIr = new Float64Array(MAX_REFLECTION_TAPS);
    this.reflTaps = 0;
    this.reflPrevTaps = 0;
    this.reflXfadeRem = 0;
    this.reflXfadeLen = 1;
    this.pPlusHist = new Float64Array(REFL_HIST_SIZE);
    this.pPlusHistIdx = 0;
    this.reflRadLp = 0;

    // Exciter & bore configuration
    this.active = false;
    this.exciter = 0; // 0 = reed, 1 = brass_lip, 2 = flute_jet, 4 = free_reed, 5 = double_reed
    this.targetBreath = 0;
    this.breathEnv = 0;
    this.embouchureHz = 320;
    this.smoothEmbHz = 320;
    this.cellCount = 32;
    this.exactCellsScaled = 32;
    this.targetRT = 64;
    this.smoothTargetRT = 64;
    this.hasShunts = false;
    this.muteFactor = 0;
    this.breachFactor = 0;
    this.bellCutoffHz = 1500;
    this.toneholeCutoffHz = 0;
    this.reedFormantQ = 1.25;
    this.shuntRadScale = 0.14;
    this.reedCutoffHz = 1550;
    this.reedAirScale = 0.0032;
    this.mouthpieceCupHz = 0;
    this.lipQ = 14.0;
    this.labiumLengthM = 0;
    this.vibratoRateHz = 5.05;
    this.vibratoDepth = 0.014;
    this.reedStiffness = 1.0;
    this.breathSmoothingMs = 14;
    this.freeReedBendCents = 120;
    this.doubleReedNasality = 1.0;
    this.mouthRadiusM = 0.008;
    this.bellRadiusM = 0.035;

    // 2nd-order Thiran allpass state for exact fractional bore length (trombone slides & tuning)
    this.thiranA1 = 0;
    this.thiranA2 = 0;
    this.apS1 = 0;
    this.apS2 = 0;

    // Viscothermal wall-loss LP, bell radiation LP, reed/lip/jet states, DC blocker
    this.wallLp = 0;
    this.bellLp = 0;
    this.reedLp = 0;
    this.reedFormS1 = 0;
    this.reedFormS2 = 0;
    this.reedAirLp = 0;
    this.reedAirHp = 0;
    this.cupLp = 0;
    this.lipY = 0;
    this.lipV = 0;
    this.prevBack = 0;
    this.lipSubLp = 0;
    this.jetHp = 0;
    this.vibPhase = 0;
    this.dcX1 = 0;
    this.dcY1 = 0;
    this.energyEnv = 0;
    this.silencing = false;
    this.silenceFade = 1.0;

    // Cached sample-rate constants
    this._cachedSr = 0;
    this._dt = 1 / REF_SAMPLE_RATE;
    this._envAlpha = 0.001;
    this._embAlpha = 0.002;
    this._dcR = 0.997;
    this._vibInc = 0.00064;
    this._silenceStep = 1 / 384;

    this.rng = 0x29c4a7b1;
    this.reportedRunning = false;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'UPDATE') {
        this.applyUpdate(msg);
      } else if (msg.type === 'RELEASE') {
        this.targetBreath = 0;
      } else if (msg.type === 'SILENCE') {
        this.targetBreath = 0;
        if (!this.active && !this.silencing && this.breathEnv < 1e-4 && this.energyEnv < 1e-8) {
          this.breathEnv = 0;
          this.silencing = false;
          this.silenceFade = 1.0;
          this.resetState();
        } else if (!this.silencing) {
          this.silencing = true;
          this.silenceFade = Math.min(1.0, this.silenceFade);
        }
      }
    };
  }

  ensureRateConstants() {
    const sr = Number.isFinite(sampleRate) && sampleRate >= 8000 ? sampleRate : REF_SAMPLE_RATE;
    if (sr !== this._cachedSr) {
      this._cachedSr = sr;
      const srRatio = REF_SAMPLE_RATE / sr;
      this._dt = 1 / sr;
      // ~14 ms breath attack/release, ~10 ms embouchure glide
      this._envAlpha = 1 - Math.exp(-1 / (0.014 * sr));
      this._embAlpha = 1 - Math.exp(-1 / (0.010 * sr));
      this._dcR = Math.exp((-2 * Math.PI * 18) / sr);
      this._vibInc = (2 * Math.PI * 5.05) / sr;
      this._silenceStep = 1 / Math.max(16, Math.round(0.008 * sr));
      this._srRatio = srRatio;
    }
    return sr;
  }

  resetState() {
    this.pPlus.fill(0);
    this.pMinus.fill(0);
    this.nextPlus.fill(0);
    this.nextMinus.fill(0);
    this.shuntLp.fill(0);
    this.jetBuf.fill(0);
    this.jetIdx = 0;
    this.shockBuf.fill(0);
    this.shockIdx = 0;
    this.shockDc = 0;
    this.pPlusHist.fill(0);
    this.pPlusHistIdx = 0;
    this.reflRadLp = 0;
    this.reflXfadeRem = 0;
    this.apS1 = 0;
    this.apS2 = 0;
    this.wallLp = 0;
    this.bellLp = 0;
    this.reedLp = 0;
    this.reedFormS1 = 0;
    this.reedFormS2 = 0;
    this.reedAirLp = 0;
    this.reedAirHp = 0;
    this.cupLp = 0;
    this.lipY = 0;
    this.lipV = 0;
    this.prevBack = 0;
    this.lipSubLp = 0;
    this.jetHp = 0;
    this.dcX1 = 0;
    this.dcY1 = 0;
    this.energyEnv = 0;
    this.silencing = false;
    this.silenceFade = 1.0;
  }

  applyUpdate(msg) {
    const sr = this.ensureRateConstants();
    const exc =
      msg.exciter === 'brass_lip'
        ? 1
        : msg.exciter === 'flute_jet'
          ? 2
          : msg.exciter === 'free_reed'
            ? 4
            : msg.exciter === 'double_reed'
              ? 5
              : 0;
    this.silencing = false;
    const isFresh = msg.isFresh === true || (!this.active && this.energyEnv < 1e-6);

    if (isFresh) {
      this.resetState();
      this.smoothEmbHz = clampFinite(msg.embouchureHz, 40, 2400, exc === 4 ? 440 : 320);
    }

    this.exciter = exc;
    const rawKPa = clampFinite(msg.breathKPa, 0, 25, 0);
    this.rawBreathKPa = rawKPa;
    this.brassiness = exc === 1 ? clampFinite(msg.brassiness, 0, 1, 0) : 0;
    const minBreath = exc === 5 ? 0.25 : 0.08;
    this.targetBreath =
      rawKPa < minBreath
        ? 0
        : exc === 0
          ? 0.42 + 0.24 * Math.tanh((rawKPa - 0.5) / 2.8)
          : exc === 5
            ? 0.38 + 0.22 * Math.tanh((rawKPa - 0.8) / 3.0)
            : exc === 4
              ? Math.max(0, Math.min(0.92, 0.26 + 0.64 * Math.tanh(rawKPa / 3.0)))
              : exc === 2
                ? Math.max(0, Math.min(0.90, 0.32 + 0.52 * Math.tanh(rawKPa / 2.2)))
                : Math.max(0, Math.min(0.92, rawKPa / 4.8));

    this.embouchureHz = clampFinite(msg.embouchureHz, 40, 2400, exc === 4 ? 440 : 320);
    this.bellCutoffHz = clampFinite(msg.bellCutoffHz, 280, sr * 0.42, 1500);
    this.toneholeCutoffHz = Number.isFinite(msg.toneholeCutoffHz) && msg.toneholeCutoffHz > 0
      ? clampFinite(msg.toneholeCutoffHz, 350, sr * 0.38, 1550)
      : 0;
    this.reedFormantQ = clampFinite(msg.reedFormantQ, 0.7, 2.8, exc === 5 ? 1.85 : 1.25);
    this.shuntRadScale = clampFinite(msg.shuntRadScale, 0.04, 0.32, 0.14);
    this.reedCutoffHz = clampFinite(msg.reedCutoffHz, 650, sr * 0.36, exc === 5 ? 2350 : 1550);
    this.reedAirScale = clampFinite(msg.reedAirScale, 0, 0.015, exc === 4 ? 0.0055 : 0.0032);
    this.mouthpieceCupHz = Number.isFinite(msg.mouthpieceCupHz) && msg.mouthpieceCupHz > 0
      ? clampFinite(msg.mouthpieceCupHz, 650, sr * 0.42, 0)
      : 0;
    this.lipQ = clampFinite(msg.lipQ, 6.0, 24.0, 14.0);
    this.labiumLengthM = Number.isFinite(msg.labiumLengthM) && msg.labiumLengthM > 0
      ? clampFinite(msg.labiumLengthM, 0.002, 0.030, 0)
      : 0;
    this.vibratoRateHz = clampFinite(msg.vibratoRateHz, 0.5, 10.0, 5.05);
    this.vibratoDepth = clampFinite(msg.vibratoDepth, 0.0, 0.06, 0.014);
    this.reedStiffness = clampFinite(msg.reedStiffness, 0.5, 2.0, 1.0);
    this.breathSmoothingMs = clampFinite(msg.breathSmoothingMs, 3.0, 60.0, 14.0);
    this.freeReedBendCents = clampFinite(msg.freeReedBendCents, 0, 300, 120);
    this.doubleReedNasality = clampFinite(msg.doubleReedNasality, 0.3, 2.0, 1.0);
    this.muteFactor = clampFinite(msg.muteFactor, 0, 1, 0);
    this.breachFactor = clampFinite(msg.breachFactor, 0, 1, 0);
    this.mouthRadiusM = clampFinite(msg.mouthRadiusM, 0.002, 0.08, 0.008);
    this.bellRadiusM = clampFinite(msg.bellRadiusM, 0.004, 0.35, 0.035);

    // Resample bore delay length to current AudioContext sample rate, compensating for
    // bell/wall/reed lowpass loop phase delay (~2.2 samples @ 48 kHz) so pitch matches TMM!
    const cfgSr = Number.isFinite(msg.sampleRate) && msg.sampleRate >= 8000 ? msg.sampleRate : REF_SAMPLE_RATE;
    const srScale = sr / cfgSr;
    const baseCells = clampFinite(msg.cellCount, 6, MAX_BORE_CELLS - 3, 32);
    const rawExact = Number.isFinite(msg.exactCells) && msg.exactCells > 0 ? msg.exactCells : baseCells;
    const scaledExact = clampFinite(rawExact * srScale, 6.8, MAX_BORE_CELLS - 3, 32 * srScale);
    this.exactCellsScaled = scaledExact;

    // Compensate for 1-pole bell/wall/reed filter group delay so KL round-trip period matches 3D bore length
    const fBellEst = Math.max(260, this.bellCutoffHz * (1 - 0.42 * this.muteFactor));
    const bellDelaySamples = 1 / Math.max(0.05, (2 * Math.PI * fBellEst) / sr);
    const fReedEst = (exc === 0 || exc === 5) ? this.reedCutoffHz : exc === 1 ? Math.max(550, this.embouchureHz * 2.4) : 1400;
    const reedDelaySamples = 1 / Math.max(0.05, (2 * Math.PI * fReedEst) / sr);
    const loopDelayComp = Math.min(10.0, 0.53 * bellDelaySamples + 0.67 * reedDelaySamples + 1.05);
    const targetRT = clampFinite(2 * scaledExact - 1.5 - loopDelayComp, 13.5, 2 * (MAX_BORE_CELLS - 3) + 1.5, 64);
    this.targetRT = targetRT;

    const prevM = this.cellCount;
    let M = prevM;
    if (isFresh || Math.abs(targetRT - this.smoothTargetRT) > 160) {
      this.smoothTargetRT = targetRT;
      M = Math.max(6, Math.min(MAX_BORE_CELLS - 3, Math.floor((targetRT - 1.5) * 0.5)));
      const D = Math.max(1.5, Math.min(3.4999, targetRT - 2 * M));
      this.thiranA1 = -2 * ((D - 2) / (D + 1));
      this.thiranA2 = ((D - 1) * (D - 2)) / ((D + 1) * (D + 2));
      if (prevM !== M) {
        if (M > prevM) {
          const tailP = this.pPlus[Math.max(0, prevM - 1)];
          const tailM = this.pMinus[Math.max(0, prevM - 1)];
          for (let c = prevM; c < M; c++) {
            this.pPlus[c] = tailP;
            this.pMinus[c] = tailM;
          }
        }
        this.cellCount = M;
      }
    }

    // Log-area resampling of 1D conical/flared junction reflection coefficients k_i
    const clearEnd = Math.min(MAX_BORE_CELLS, Math.max(prevM, M));
    const jk = Array.isArray(msg.junctionK) ? msg.junctionK : [];
    this.k.fill(0, 0, clearEnd);
    if (jk.length > 0 && M >= 2) {
      if (jk.length === M - 1) {
        for (let i = 0; i < M - 1; i++) {
          this.k[i] = clampFinite(jk[i], -0.92, 0.92, 0);
        }
      } else {
        const nSrc = Math.min(jk.length, MAX_BORE_CELLS);
        const logArea = this.logAreaScratch;
        logArea[0] = 0;
        for (let j = 0; j < nSrc; j++) {
          const kj = clampFinite(jk[j], -0.92, 0.92, 0);
          logArea[j + 1] = logArea[j] + Math.log((1 - kj) / (1 + kj));
        }
        let prevLogA = logArea[0];
        const invMm1 = 1 / (M - 1);
        for (let c = 1; c < M; c++) {
          const pos = c * invMm1 * nSrc;
          const i0 = Math.min(nSrc, Math.floor(pos));
          const i1 = Math.min(nSrc, i0 + 1);
          const frac = pos - i0;
          const curLogA = logArea[i0] * (1 - frac) + logArea[i1] * frac;
          const ratio = Math.exp(curLogA - prevLogA);
          this.k[c - 1] = clampFinite((1 - ratio) / (1 + ratio), -0.92, 0.92, 0);
          prevLogA = curLogA;
        }
      }
    }

    // Parallel Keefe tonehole shunt admittances with fractional sub-cell splitting (eliminates ±18 cent quantization!)
    // Preserve `shuntLp` filter state across 60 Hz live updates so tonehole state never clicks/scratches!
    this.shunt.fill(0, 0, clearEnd);
    let anyShunt = false;
    const shunts = Array.isArray(msg.shunts) ? msg.shunts : [];
    // Tonehole cell indices scale with sample rate, subtracting one-way reed+shunt filter group delay!
    const fShuntEst = Math.min(sr * 0.28, 2500);
    const shuntLpDelay = 1 / Math.max(0.05, (2 * Math.PI * fShuntEst) / sr);
    const shuntOneWayComp = 0.28 * (reedDelaySamples + shuntLpDelay);
    const cellScale = srScale;
    const addShuntAdmittance = (ci, yAdd) => {
      if (ci < 1 || ci >= M - 1 || yAdd <= 1e-5) return;
      const cPrev = this.shunt[ci];
      const yPrev = cPrev < -1e-5 ? -cPrev / (1 + cPrev) : 0;
      const yTot = yPrev + yAdd;
      const cComb = Math.max(-0.88, -yTot / (1 + yTot));
      this.shunt[ci] = cComb;
      if (cComb < -0.001) anyShunt = true;
    };
    for (let s = 0; s < shunts.length; s++) {
      const shItem = shunts[s];
      if (!shItem || !Number.isFinite(shItem.cell) || !Number.isFinite(shItem.coeff)) continue;
      const cNew = clampFinite(shItem.coeff, -0.85, 0, 0);
      if (cNew >= -1e-5) continue;
      const yTotal = -cNew / (1 + cNew);
      const pos = Math.max(1, shItem.cell * cellScale - shuntOneWayComp);
      const c0 = Math.floor(pos);
      const frac = pos - c0;
      addShuntAdmittance(c0, yTotal * (1 - frac));
      addShuntAdmittance(c0 + 1, yTotal * frac);
    }
    this.hasShunts = anyShunt;

    // Optional reflection-function bore mode for non-tubular 3D cavities (ocarinas, sculpted whistles, branched horns)
    const wantReflection = msg.boreMode === 'reflection';
    if (wantReflection) {
      const srcIr = msg.reflectionIr;
      const hasNewIr = srcIr && typeof srcIr.length === 'number' && srcIr.length >= 16;
      if (hasNewIr) {
        const nTaps = Math.min(MAX_REFLECTION_TAPS, srcIr.length);
        const shouldXfade = !isFresh && this.boreMode === 1 && this.reflTaps > 0;
        if (shouldXfade) {
          this.reflPrevIr.set(this.reflIr.subarray(0, this.reflTaps));
          this.reflPrevTaps = this.reflTaps;
          this.reflXfadeLen = Math.max(32, Math.round(sr * 0.008));
          this.reflXfadeRem = this.reflXfadeLen;
        } else {
          this.reflXfadeRem = 0;
        }
        // Strict causality (r[0] = 0) + Parseval L2 energy passivity guard (sum r[n]^2 <= 0.99)
        this.reflIr[0] = 0;
        let l2Sum = 0;
        let lastActive = 1;
        for (let m = 1; m < nTaps; m++) {
          const v = Number.isFinite(srcIr[m]) ? srcIr[m] : 0;
          this.reflIr[m] = v;
          l2Sum += v * v;
          if (Math.abs(v) > 1e-6) lastActive = m + 1;
        }
        if (l2Sum > 0.99) {
          const scale = Math.sqrt(0.99 / l2Sum);
          for (let m = 1; m < lastActive; m++) {
            this.reflIr[m] *= scale;
          }
        }
        this.reflTaps = lastActive;
      }
      if (this.reflTaps >= 2) {
        this.boreMode = 1;
      } else {
        this.boreMode = 0;
      }
    } else {
      this.boreMode = 0;
      this.reflXfadeRem = 0;
    }

    this.active = true;
  }

  nextNoise() {
    let x = this.rng | 0;
    if (x === 0) x = 0x29c4a7b1;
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

    if (!this.active && !this.silencing && this.breathEnv < 1e-4 && this.energyEnv < 1e-8) {
      out.fill(0);
      return true;
    }

    const sr = this.ensureRateConstants();
    const dt = this._dt;
    const dtHalf = dt * 0.5; // 2x oversampled exciter sub-step
    const envAlpha = 1 - Math.exp(-1 / (Math.max(0.003, this.breathSmoothingMs * 0.001) * sr));
    const embAlpha = this._embAlpha;
    const dcR = this._dcR;
    const vibInc = (2 * Math.PI * this.vibratoRateHz) / sr;
    const vibDepth = this.vibratoDepth;
    const reedSlope = 1.95 * this.reedStiffness;
    const reedOffset = -0.42 * (0.7 + 0.3 * this.reedStiffness);
    const doubleSlope = 2.25 * this.reedStiffness;
    const doubleOffset = -0.58 * (0.7 + 0.3 * this.reedStiffness);
    const doubleNasality = this.doubleReedNasality;
    const freeBendCents = this.freeReedBendCents;
    const rawBreathKPa = this.rawBreathKPa;
    const slideAlpha = 1 - Math.exp(-1 / (0.012 * sr));

    let M = this.cellCount;
    let Mm1 = M - 1;
    const kArr = this.k;
    const shArr = this.shunt;
    const shLpArr = this.shuntLp;
    const hasShunts = this.hasShunts;
    // Inductive Keefe tonehole lowpass cutoff (~2.5 kHz): reflects chalumeau fundamentals & H3/H5 cleanly while suppressing HF squeaks
    const alphaShunt = dt / (1 / (2 * Math.PI * Math.min(sr * 0.28, 2500)) + dt);
    let a1 = this.thiranA1;
    let a2 = this.thiranA2;
    const targetRT = this.targetRT;
    let smoothTargetRT = this.smoothTargetRT;
    const exc = this.exciter;
    const targetBreath = this.targetBreath;
    const embouchureHz = this.embouchureHz;

    // Kirchhoff viscothermal wall loss scales inversely with mean bore radius
    const meanRadiusM = 0.5 * (this.mouthRadiusM + this.bellRadiusM);
    const radiusLossScale = clampFinite(0.012 / Math.max(0.004, meanRadiusM), 0.50, 1.8, 1.0);
    const cellLoss = Math.pow(1 - (0.00040 * radiusLossScale + 0.0014 * this.breachFactor), this._srRatio || 1);
    const fWallLp = Math.min(sr * 0.40, Math.max(2400, 9500 / radiusLossScale));
    const wallAlpha = dt / (1 / (2 * Math.PI * fWallLp) + dt);

    // Levine-Schwinger bell radiation lowpass (reflection) / highpass (radiation), shifted by muteFactor
    const effBellHz = Math.max(260, this.bellCutoffHz * (1 - 0.42 * this.muteFactor));
    const bellAlpha = dt / (1 / (2 * Math.PI * effBellHz) + dt);
    const bellReflGain = -(0.955 - 0.055 * this.muteFactor);

    const fOpenEst = sr / Math.max(8, 2 * this.exactCellsScaled);
    const isReflMode = this.boreMode === 1 && this.reflTaps >= 2;
    const reedCut = isReflMode
      ? Math.min(sr * 0.38, 6500)
      : exc === 0 || exc === 5
        ? Math.min(sr * 0.34, this.reedCutoffHz)
        : exc === 4
          ? Math.min(sr * 0.36, 3200)
          : exc === 2
            ? Math.min(sr * 0.42, Math.max(750, Math.max(embouchureHz * 2.5, fOpenEst * 2.8)))
            : Math.min(sr * 0.35, Math.max(550, embouchureHz * 2.4));
    const alphaReed = dt / (1 / (2 * Math.PI * reedCut) + dt);
    const alphaJetHp = Math.min(0.25, 2 * Math.PI * Math.max(45, (isReflMode ? embouchureHz : fOpenEst) * 0.35) * dt);
    const noiseScale = exc === 2 ? 0.048 : exc === 4 ? 0.020 : exc === 1 ? 0.014 : 0.010;

    // Single-reed & double-reed radiation / nasal formant TPT SVF (exc === 0 or 5, derived from 3D object)
    const baseReedFormHz = this.toneholeCutoffHz > 0
      ? this.toneholeCutoffHz * (1 - 0.35 * this.muteFactor)
      : effBellHz * 0.86;
    const reedFormHz = Math.min(sr * 0.38, Math.max(380, Math.min(2600, baseReedFormHz)));
    const reedFormG = Math.tan((Math.PI * reedFormHz) / sr);
    const effFormQ = exc === 5
      ? Math.max(1.2, Math.min(4.2, this.reedFormantQ * doubleNasality))
      : this.reedFormantQ;
    const reedFormK = 1 / effFormQ;
    const reedFormA1 = 1 / (1 + reedFormG * (reedFormG + reedFormK));
    const reedFormA2 = reedFormG * reedFormA1;
    const reedFormA3 = reedFormG * reedFormA2;
    const shuntRad = (exc === 0 || exc === 5) ? this.shuntRadScale : 0.34;
    const reedAirScale = this.reedAirScale;
    const alphaAirLp = dt / (1 / (2 * Math.PI * 3400) + dt);
    const alphaAirHp = dt / (1 / (2 * Math.PI * 1100) + dt);

    // Nonlinear Burgers weak-shock wave-steepening parameters (active only for brass_lip with brassiness > 0)
    const brassiness = exc === 1 ? this.brassiness : 0;
    const useShock = brassiness > 1e-4;
    const shockBuf = this.shockBuf;
    const shockD0 = Math.min(200, Math.max(16, Math.round(0.0020 * sr)));
    const shockDrive = useShock
      ? brassiness * Math.min(2.2, Math.max(0, this.rawBreathKPa - 0.5) / 2.6)
      : 0;

    if (isReflMode) {
      const reflIr = this.reflIr;
      const reflPrevIr = this.reflPrevIr;
      const reflTaps = this.reflTaps;
      const reflPrevTaps = this.reflPrevTaps;
      const pPlusHist = this.pPlusHist;
      let histIdx = this.pPlusHistIdx;
      let reflXfadeRem = this.reflXfadeRem;
      const reflXfadeLen = Math.max(1, this.reflXfadeLen);
      let reflRadLp = this.reflRadLp;
      let breathEnv = this.breathEnv;
      let smoothEmbHz = this.smoothEmbHz;
      let vibPhase = this.vibPhase;
      let reedLp = this.reedLp;
      let cupLp = this.cupLp;
      let lipY = this.lipY;
      let lipV = this.lipV;
      let prevBack = this.prevBack;
      let lipSubLp = this.lipSubLp;
      let jetHp = this.jetHp;
      let jetIdx = this.jetIdx;
      let shockIdx = this.shockIdx;
      let shockDc = this.shockDc;
      let dcX1 = this.dcX1;
      let dcY1 = this.dcY1;
      let energyEnv = this.energyEnv;
      const silencing = this.silencing;
      const silenceStep = this._silenceStep;
      let silenceFade = this.silenceFade;

      for (let i = 0; i < nFrames; i++) {
        breathEnv += envAlpha * (targetBreath - breathEnv);
        smoothEmbHz += embAlpha * (embouchureHz - smoothEmbHz);
        vibPhase += vibInc;
        if (vibPhase > 6.283185307179586) vibPhase -= 6.283185307179586;
        const vib = 1 + vibDepth * Math.sin(vibPhase);
        const pMouth = breathEnv * vib * (1 + noiseScale * this.nextNoise());

        // 1. Sample-by-sample causal reflection convolution: p^-[n] = sum_{m=1}^{L-1} r[m] * p^+[n - m]
        let pMinusNow = 0;
        for (let m = 1; m < reflTaps; m++) {
          pMinusNow += reflIr[m] * pPlusHist[(histIdx - m) & REFL_HIST_MASK];
        }
        if (reflXfadeRem > 0) {
          let pMinusPrev = 0;
          for (let m = 1; m < reflPrevTaps; m++) {
            pMinusPrev += reflPrevIr[m] * pPlusHist[(histIdx - m) & REFL_HIST_MASK];
          }
          const xAlpha = reflXfadeRem / reflXfadeLen;
          pMinusNow = xAlpha * pMinusPrev + (1 - xAlpha) * pMinusNow;
          reflXfadeRem--;
        }
        if (!Number.isFinite(pMinusNow)) {
          this.resetState();
          out.fill(0, i);
          return true;
        }
        if (pMinusNow > 2.0) pMinusNow = 2.0;
        else if (pMinusNow < -2.0) pMinusNow = -2.0;

        // 2. Couple p^-[n] directly to nonlinear reed / brass lip / flute jet exciter
        reedLp += alphaReed * (pMinusNow - reedLp);
        let pIn0 = 0;
        let radiated = 0;

        if (exc === 0 || exc === 5) {
          const dp = pMouth - reedLp;
          let rReed = exc === 5
            ? doubleOffset + doubleSlope * dp + 0.16 * dp * Math.abs(dp)
            : -0.42 + 1.95 * dp;
          if (rReed < -0.95) rReed = -0.95;
          else if (rReed > 0.98) rReed = 0.98;
          pIn0 = pMouth - rReed * dp;
          const pCav = 0.5 * (pIn0 + pMinusNow);
          reflRadLp += bellAlpha * (pCav - reflRadLp);
          radiated = (pCav - reflRadLp) * 1.15 + 0.58 * reflRadLp;
          if (exc === 5) {
            const v3 = radiated - reedFormS2;
            const v1 = reedFormA1 * reedFormS1 + reedFormA2 * v3;
            const v2 = reedFormS2 + reedFormA2 * reedFormS1 + reedFormA3 * v3;
            reedFormS1 = 2 * v1 - reedFormS1;
            reedFormS2 = 2 * v2 - reedFormS2;
            const hp = radiated - v2 - reedFormK * v1;
            radiated = 0.44 * v2 + (1.62 * doubleNasality) * v1 + 0.26 * hp;
          }
        } else if (exc === 4) {
          const bendNorm = Math.max(0, Math.min(1, (rawBreathKPa - 1.5) / 5.0));
          const fReed = Math.max(40, smoothEmbHz * Math.pow(2, -(freeBendCents * bendNorm) / 1200));
          const omegaReed = 2 * Math.PI * fReed;
          const omegaSq = omegaReed * omegaReed;
          const dampReed = omegaReed / 26.0;
          const driveGain = 0.14 * Math.min(1.25, pMouth * 1.45);
          if (pMouth > 0.02 && Math.abs(lipY) < 1e-4 && Math.abs(lipV) < 1e-4) lipY = 0.05;
          let flowSum = 0;
          for (let sub = 0; sub < 2; sub++) {
            const aeroTerm = omegaReed * driveGain * (1.0 - 4.0 * lipY * lipY) * lipV;
            const acc =
              omegaSq * (0.025 * reedLp + 0.03 * pMouth - lipY - 0.008 * lipY * lipY * lipY) +
              aeroTerm -
              dampReed * lipV;
            lipV += dtHalf * acc;
            lipY += dtHalf * lipV;
            if (lipY < -1.6) { lipY = -1.6; lipV *= -0.25; }
            else if (lipY > 1.6) { lipY = 1.6; lipV *= -0.25; }
            const slotOpen = 0.04 + 0.64 * Math.max(0, 0.25 + lipY) + 0.22 * Math.sqrt(lipY * lipY + 0.015);
            const dp = pMouth - 0.25 * reedLp;
            flowSum += 0.5 * slotOpen * Math.tanh(dp * 1.85);
          }
          pIn0 = 0.55 * reedLp + 0.55 * flowSum;
          const pCav = 0.5 * (pIn0 + pMinusNow);
          reflRadLp += bellAlpha * (pCav - reflRadLp);
          const rawChiff = this.nextNoise() * breathEnv * (0.35 + 0.65 * Math.abs(lipY));
          reedAirLp += alphaAirLp * (rawChiff - reedAirLp);
          reedAirHp += alphaAirHp * (reedAirLp - reedAirHp);
          radiated = 0.28 * reflRadLp + 0.92 * flowSum + (reedAirLp - reedAirHp) * (reedAirScale * 1.8);
        } else if (exc === 1) {
          const omegaLip = 2 * Math.PI * (smoothEmbHz * 0.94);
          const omegaLipSq = omegaLip * omegaLip;
          const dampLip = omegaLip / this.lipQ;
          const alphaSubHp = Math.min(0.30, dt * 2 * Math.PI * (smoothEmbHz * 0.45));
          lipSubLp += alphaSubHp * (reedLp - lipSubLp);
          const lipBack = reedLp - 0.52 * lipSubLp;
          const dBackRate = (lipBack - prevBack) / Math.max(1e-5, omegaLip * dt);
          prevBack = lipBack;

          let flowSum = 0;
          for (let sub = 0; sub < 2; sub++) {
            const vNorm = lipV / Math.max(50, omegaLip);
            const drive =
              0.22 * pMouth +
              0.34 * lipBack +
              0.24 * vNorm * pMouth * (1 - 0.85 * lipY * lipY) +
              0.06 * dBackRate;
            const acc =
              omegaLipSq * (drive - lipY) -
              dampLip * lipV -
              omegaLipSq * 0.12 * lipY * lipY * lipY;
            lipV += dtHalf * acc;
            lipY += dtHalf * lipV;
            if (lipY < -1.2) {
              lipY = -1.2;
              lipV *= -0.15;
            } else if (lipY > 1.3) {
              lipY = 1.3;
              lipV *= -0.15;
            }
            const lipOpen = Math.max(0, 0.24 + 0.85 * lipY);
            const dp = pMouth - 0.58 * lipBack;
            flowSum += 0.5 * lipOpen * Math.tanh(dp * 1.65) * 0.82;
          }
          pIn0 = 0.84 * lipBack + flowSum;
          const pCav = 0.5 * (pIn0 + pMinusNow);
          reflRadLp += bellAlpha * (pCav - reflRadLp);
          let rawRad = (pCav - reflRadLp) * 1.15 + 0.58 * reflRadLp + 0.36 * flowSum;
          if (useShock) {
            shockBuf[shockIdx] = rawRad;
            const xCenter = shockBuf[(shockIdx - shockD0) & SHOCK_MASK];
            shockDc += 0.004 * (xCenter - shockDc);
            const xAc = xCenter - shockDc;
            const dMax = Math.min(shockD0 - 2, (0.145 * sr) / Math.max(80, smoothEmbHz));
            const rawShift = shockDrive * dMax * 9.0 * xAc;
            const shift = dMax * Math.tanh(rawShift / Math.max(0.5, dMax));
            const delay = shockD0 - shift;
            const di = Math.floor(delay);
            const frac = delay - di;
            const s0 = shockBuf[(shockIdx - di) & SHOCK_MASK];
            const s1 = shockBuf[(shockIdx - di - 1) & SHOCK_MASK];
            rawRad = s0 + frac * (s1 - s0);
            shockIdx = (shockIdx + 1) & SHOCK_MASK;
          }
          const baseCupHz = this.mouthpieceCupHz > 0 ? this.mouthpieceCupHz : smoothEmbHz * 4.5;
          const cupHz = useShock
            ? baseCupHz * (1 + 2.4 * brassiness * Math.min(1.4, breathEnv * 1.35))
            : baseCupHz;
          const alphaCup = Math.min(useShock ? 0.78 : 0.45, dt * 2 * Math.PI * cupHz);
          cupLp += alphaCup * (rawRad - cupLp);
          radiated = cupLp;
        } else {
          // Ocarina / sculpted whistle air-jet across a short labium coupled to 3D cavity reflection function.
          // Phase-balanced highpass (0.22 * f_emb, +12.4 deg lead) + short labium jet transit (~1/16 period,
          // weighted -11 deg lag) suppresses DC/sub-Helmholtz fingerhole blow-through with ~0 deg net phase shift!
          const alphaReflJetHp = Math.min(0.18, 2 * Math.PI * Math.max(40, smoothEmbHz * 0.22) * dt);
          jetHp += alphaReflJetHp * (pMinusNow - jetHp);
          const acBore = pMinusNow - jetHp;
          const labScale = this.labiumLengthM > 0 ? Math.max(0.5, Math.min(1.8, this.labiumLengthM / 0.0084)) : 1.0;
          const jetDelaySamples = Math.max(
            2,
            Math.min(24, Math.round((sr / Math.max(120, smoothEmbHz * 14)) * labScale)),
          );
          this.jetBuf[jetIdx] = acBore;
          const delayedAc = this.jetBuf[(jetIdx - jetDelaySamples) & JET_MASK];
          jetIdx = (jetIdx + 1) & JET_MASK;

          const uJet = (0.62 * acBore + 0.38 * delayedAc) * (1.85 + 0.85 * pMouth) + 0.065 * pMouth * this.nextNoise();
          const jet = -pMouth * 0.74 * Math.tanh(uJet * 1.45);
          pIn0 = -0.78 * acBore + jet;
          // At labium/cavity resonance R(w0) ~ -1, volume velocity p^+ - p^- is the antinode that radiates!
          const uFlow = 0.5 * (pIn0 - pMinusNow);
          reflRadLp += bellAlpha * (uFlow - reflRadLp);
          radiated = (uFlow - reflRadLp) * 0.85 + 0.72 * reflRadLp;
        }

        if (!Number.isFinite(pIn0)) {
          this.resetState();
          out.fill(0, i);
          return true;
        }
        if (pIn0 > 1.6) pIn0 = 1.6;
        else if (pIn0 < -1.6) pIn0 = -1.6;

        // 3. Push outgoing wave p^+[n] into ring buffer
        pPlusHist[histIdx] = pIn0;
        histIdx = (histIdx + 1) & REFL_HIST_MASK;

        // 4. DC blocker + C^1 soft-knee limiter
        const dcOut = radiated - dcX1 + dcR * dcY1;
        dcX1 = radiated;
        dcY1 = Math.abs(dcOut) < 1e-20 ? 0 : dcOut;
        if (!Number.isFinite(dcOut)) {
          this.resetState();
          out.fill(0, i);
          return true;
        }

        const outGain = exc === 0 || exc === 5 ? 3.2 : exc === 4 ? 1.85 : exc === 1 ? 3.4 : 1.5;
        const scaled = dcOut * outGain;
        energyEnv = 0.9985 * energyEnv + 0.0015 * (scaled * scaled);
        const absS = Math.abs(scaled);
        let sampleOut = absS > 0.78 ? Math.sign(scaled) * (0.78 + 0.20 * Math.tanh((absS - 0.78) / 0.20)) : scaled;
        if (silencing) {
          silenceFade -= silenceStep;
          if (silenceFade <= 0) {
            out.fill(0, i);
            this.breathEnv = 0;
            this.active = false;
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

      this.silenceFade = silenceFade;

      this.pPlusHistIdx = histIdx;
      this.reflXfadeRem = reflXfadeRem;
      this.reflRadLp = reflRadLp;
      this.breathEnv = breathEnv;
      this.smoothEmbHz = smoothEmbHz;
      this.vibPhase = vibPhase;
      this.reedLp = reedLp;
      this.cupLp = cupLp;
      this.lipY = lipY;
      this.lipV = lipV;
      this.prevBack = prevBack;
      this.lipSubLp = lipSubLp;
      this.jetHp = jetHp;
      this.jetIdx = jetIdx;
      this.shockIdx = shockIdx;
      this.shockDc = shockDc;
      this.dcX1 = dcX1;
      this.dcY1 = dcY1;
      this.energyEnv = energyEnv;

      if (this.targetBreath < 0.001 && this.breathEnv < 0.0005 && this.energyEnv < 1e-8) {
        this.active = false;
      }
      return true;
    }

    let pPlus = this.pPlus;
    let pMinus = this.pMinus;
    let nPlus = this.nextPlus;
    let nMinus = this.nextMinus;
    let breathEnv = this.breathEnv;
    let smoothEmbHz = this.smoothEmbHz;
    let vibPhase = this.vibPhase;
    let apS1 = this.apS1;
    let apS2 = this.apS2;
    let wallLp = this.wallLp;
    let bellLp = this.bellLp;
    let reedLp = this.reedLp;
    let reedFormS1 = this.reedFormS1;
    let reedFormS2 = this.reedFormS2;
    let reedAirLp = this.reedAirLp;
    let reedAirHp = this.reedAirHp;
    let cupLp = this.cupLp;
    let lipY = this.lipY;
    let lipV = this.lipV;
    let prevBack = this.prevBack;
    let lipSubLp = this.lipSubLp;
    let jetHp = this.jetHp;
    let jetIdx = this.jetIdx;
    let shockIdx = this.shockIdx;
    let shockDc = this.shockDc;
    let dcX1 = this.dcX1;
    let dcY1 = this.dcY1;
    let energyEnv = this.energyEnv;
    const silencing = this.silencing;
    const silenceStep = this._silenceStep;
    let silenceFade = this.silenceFade;

    for (let i = 0; i < nFrames; i++) {
      breathEnv += envAlpha * (targetBreath - breathEnv);
      smoothEmbHz += embAlpha * (embouchureHz - smoothEmbHz);
      vibPhase += vibInc;
      if (vibPhase > 6.283185307179586) vibPhase -= 6.283185307179586;
      const vib = 1 + vibDepth * Math.sin(vibPhase);
      const pMouth = breathEnv * vib * (1 + noiseScale * this.nextNoise());

      // Smooth continuous slide-bore modulation (click-free trombone / slide whistle glissando)
      if (Math.abs(targetRT - smoothTargetRT) > 1e-4) {
        smoothTargetRT += slideAlpha * (targetRT - smoothTargetRT);
        let D = smoothTargetRT - 2 * M;
        while (D >= 3.5 && M < MAX_BORE_CELLS - 3) {
          pPlus[M] = pPlus[M - 1];
          pMinus[M] = pMinus[M - 1];
          kArr[M - 1] = 0;
          M++;
          Mm1 = M - 1;
          D = smoothTargetRT - 2 * M;
        }
        while (D < 1.5 && M > 6) {
          M--;
          Mm1 = M - 1;
          D = smoothTargetRT - 2 * M;
        }
        D = Math.max(1.5, Math.min(3.4999, D));
        a1 = -2 * ((D - 2) / (D + 1));
        a2 = ((D - 1) * (D - 2)) / ((D + 1) * (D + 2));
      }

      // 1. Bell end: 2nd-order Thiran fractional delay + viscothermal wall loss + Levine-Schwinger radiation
      const pIncEnd = pPlus[Mm1];
      const pEnd = a2 * pIncEnd + apS1;
      apS1 = a1 * (pIncEnd - pEnd) + apS2;
      apS2 = pIncEnd - a2 * pEnd;

      wallLp += wallAlpha * (pEnd - wallLp);
      bellLp += bellAlpha * (wallLp - bellLp);
      const pReflBell = bellReflGain * bellLp;
      // High-frequency pressure radiates out the bell; for reed/double-reed winds (exc === 0 or 5),
      // bell + open-tonehole waves feed a unified physical radiation/formant stage below.
      let radiated = (exc === 0 || exc === 5) ? 0.68 * bellLp : (wallLp - bellLp) * 1.15 + 0.62 * bellLp;

      // 2. Mouthpiece nonlinear exciter (2x-oversampled sub-stepping for crisp, alias-free oscillation)
      const pBack0 = pMinus[0];
      reedLp += alphaReed * (pBack0 - reedLp);
      let pIn0 = 0;

      if (exc === 0) {
        // Clarinet / saxophone single reed: full small-signal negative-resistance slope (1.95)
        // for reliable self-oscillation across all tonehole fingerings, with smooth C^1 tanh
        // knees near reed-beating closure (+0.98) and full opening (-0.95) so corners stay rounded.
        const dp = pMouth - reedLp;
        const rLin = reedOffset + reedSlope * dp;
        let rReed = rLin;
        if (rLin > 0.78) {
          rReed = 0.78 + 0.20 * Math.tanh((rLin - 0.78) / 0.20);
        } else if (rLin < -0.75) {
          rReed = -0.75 + 0.20 * Math.tanh((rLin + 0.75) / 0.20);
        }
        pIn0 = pMouth - rReed * dp;
      } else if (exc === 5) {
        // Oboe / bassoon / English horn double reed: two opposing cane blades with higher threshold,
        // steeper nonlinear saturation, and subtle quadratic asymmetry enriching conical-bore upper harmonics.
        const dp = pMouth - reedLp;
        const rLin = doubleOffset + doubleSlope * dp + 0.14 * dp * Math.abs(dp);
        let rReed = rLin;
        if (rLin > 0.76) {
          rReed = 0.76 + 0.22 * Math.tanh((rLin - 0.76) / 0.18);
        } else if (rLin < -0.72) {
          rReed = -0.72 + 0.22 * Math.tanh((rLin + 0.72) / 0.18);
        }
        pIn0 = pMouth - rReed * dp;
      } else if (exc === 4) {
        // Harmonica / accordion / melodica metal free-reed oscillating through a symmetric slot,
        // weakly coupled to comb cavity, with breath-pressure-driven downward pitch bending.
        const bendNorm = Math.max(0, Math.min(1, (rawBreathKPa - 1.5) / 5.0));
        const fReed = Math.max(40, smoothEmbHz * Math.pow(2, -(freeBendCents * bendNorm) / 1200));
        const omegaReed = 2 * Math.PI * fReed;
        const omegaSq = omegaReed * omegaReed;
        const dampReed = omegaReed / 26.0;
        const driveGain = 0.14 * Math.min(1.25, pMouth * 1.45);
        if (pMouth > 0.02 && Math.abs(lipY) < 1e-4 && Math.abs(lipV) < 1e-4) {
          lipY = 0.05;
        }
        let flowSum = 0;
        for (let sub = 0; sub < 2; sub++) {
          const aeroTerm = omegaReed * driveGain * (1.0 - 4.0 * lipY * lipY) * lipV;
          const acc =
            omegaSq * (0.025 * reedLp + 0.03 * pMouth - lipY - 0.008 * lipY * lipY * lipY) +
            aeroTerm -
            dampReed * lipV;
          lipV += dtHalf * acc;
          lipY += dtHalf * lipV;
          if (lipY < -1.6) {
            lipY = -1.6;
            lipV *= -0.25;
          } else if (lipY > 1.6) {
            lipY = 1.6;
            lipV *= -0.25;
          }
          // Dominant fundamental slot opening + bidirectional symmetric component -> crisp H1 + rich odd/even harmonics
          const slotOpen = 0.04 + 0.64 * Math.max(0, 0.25 + lipY) + 0.22 * Math.sqrt(lipY * lipY + 0.015);
          const dp = pMouth - 0.25 * reedLp;
          flowSum += 0.5 * slotOpen * Math.tanh(dp * 1.85);
        }
        pIn0 = 0.55 * reedLp + 0.55 * flowSum;
        const rawChiff = this.nextNoise() * breathEnv * (0.35 + 0.65 * Math.abs(lipY));
        reedAirLp += alphaAirLp * (rawChiff - reedAirLp);
        reedAirHp += alphaAirHp * (reedAirLp - reedAirHp);
        radiated = 0.28 * radiated + 0.92 * flowSum + (reedAirLp - reedAirHp) * (reedAirScale * 1.8);
      } else if (exc === 1) {
        // Outward-striking brass lip-reed: smooth 2nd-order nonlinear lip oscillator tuned to smoothEmbHz.
        // Oral-cavity / lip-tension highpass below ~0.62 * embouchureHz suppresses lower bore partials
        // (e.g. mode 2 ringing alongside mode 3 as a 2-note multiphonic on high notes B4/C5/D5!).
        const omegaLip = 2 * Math.PI * (smoothEmbHz * 0.94);
        const omegaLipSq = omegaLip * omegaLip;
        const dampLip = omegaLip / this.lipQ;
        const alphaSubHp = Math.min(0.30, dt * 2 * Math.PI * (smoothEmbHz * 0.45));
        lipSubLp += alphaSubHp * (reedLp - lipSubLp);
        const lipBack = reedLp - 0.52 * lipSubLp;
        const dBackRate = (lipBack - prevBack) / Math.max(1e-5, omegaLip * dt);
        prevBack = lipBack;

        let flowSum = 0;
        for (let sub = 0; sub < 2; sub++) {
          const vNorm = lipV / Math.max(50, omegaLip);
          const drive =
            0.22 * pMouth +
            0.34 * lipBack +
            0.24 * vNorm * pMouth * (1 - 0.85 * lipY * lipY) +
            0.06 * dBackRate;
          const acc =
            omegaLipSq * (drive - lipY) -
            dampLip * lipV -
            omegaLipSq * 0.12 * lipY * lipY * lipY;
          lipV += dtHalf * acc;
          lipY += dtHalf * lipV;
          if (lipY < -1.2) {
            lipY = -1.2;
            lipV *= -0.15;
          } else if (lipY > 1.3) {
            lipY = 1.3;
            lipV *= -0.15;
          }
          const lipOpen = Math.max(0, 0.24 + 0.85 * lipY);
          const dp = pMouth - 0.58 * lipBack;
          flowSum += 0.5 * lipOpen * Math.tanh(dp * 1.65) * 0.82;
        }
        pIn0 = 0.84 * lipBack + flowSum;

        let rawRad = radiated + 0.36 * flowSum;
        if (useShock) {
          // Burgers nonlinear wave-steepening: positive pressure crests advance relative to troughs,
          // generating fortissimo even+odd upper-harmonic brassy blare with zero DC offset or pitch drift.
          shockBuf[shockIdx] = rawRad;
          const xCenter = shockBuf[(shockIdx - shockD0) & SHOCK_MASK];
          shockDc += 0.004 * (xCenter - shockDc);
          const xAc = xCenter - shockDc;
          const dMax = Math.min(shockD0 - 2, (0.145 * sr) / Math.max(80, smoothEmbHz));
          const rawShift = shockDrive * dMax * 9.0 * xAc;
          const shift = dMax * Math.tanh(rawShift / Math.max(0.5, dMax));
          const delay = shockD0 - shift;
          const di = Math.floor(delay);
          const frac = delay - di;
          const s0 = shockBuf[(shockIdx - di) & SHOCK_MASK];
          const s1 = shockBuf[(shockIdx - di - 1) & SHOCK_MASK];
          rawRad = s0 + frac * (s1 - s0);
          shockIdx = (shockIdx + 1) & SHOCK_MASK;
        }
        const baseCupHz = this.mouthpieceCupHz > 0 ? this.mouthpieceCupHz : smoothEmbHz * 4.5;
        const cupHz = useShock
          ? baseCupHz * (1 + 2.4 * brassiness * Math.min(1.4, breathEnv * 1.35))
          : baseCupHz;
        const alphaCup = Math.min(useShock ? 0.78 : 0.45, dt * 2 * Math.PI * cupHz);
        cupLp += alphaCup * (rawRad - cupLp);
        radiated = cupLp;
      } else {
        // Flute / recorder air-jet across labium with jet transit delay (enables overblowing!)
        jetHp += alphaJetHp * (reedLp - jetHp);
        const acBore = reedLp - jetHp;
        // Jet transit time from 3D labium window length & Bernoulli jet velocity u_c = 0.45 * sqrt(2*P/rho)
        // when 3D labiumLengthM is extracted, otherwise scaled from embouchureHz (Coltman/Verge overblowing!)
        let jetDelaySamples;
        if (this.labiumLengthM > 0) {
          const pPa = Math.max(120, this.rawBreathKPa * 1000 * Math.max(0.25, breathEnv));
          const uConv = 0.45 * Math.sqrt((2 * pPa) / 1.18);
          jetDelaySamples = Math.max(2, Math.min(MAX_JET_DELAY - 2, Math.round((this.labiumLengthM / uConv) * sr)));
        } else {
          jetDelaySamples = Math.max(
            2,
            Math.min(MAX_JET_DELAY - 2, Math.round((sr / Math.max(120, smoothEmbHz * 2.2)) / (0.65 + 0.75 * breathEnv))),
          );
        }
        this.jetBuf[jetIdx] = acBore;
        const delayedAc = this.jetBuf[(jetIdx - jetDelaySamples) & JET_MASK];
        jetIdx = (jetIdx + 1) & JET_MASK;

        const uJet = (0.62 * acBore + 0.45 * delayedAc) * (1.85 + 0.85 * pMouth) + 0.065 * pMouth * this.nextNoise();
        const jet = -pMouth * 0.74 * Math.tanh(uJet * 1.45);
        pIn0 = -0.78 * reedLp + jet;
      }

      if (!Number.isFinite(pIn0)) {
        this.pPlus = pPlus; this.pMinus = pMinus; this.nextPlus = nPlus; this.nextMinus = nMinus;
        this.resetState();
        out.fill(0, i);
        return true;
      }
      if (pIn0 > 1.6) pIn0 = 1.6;
      else if (pIn0 < -1.6) pIn0 = -1.6;

      // 3. 1-multiply Kelly-Lochbaum scattering ladder + Keefe open tonehole shunts
      nPlus[0] = pIn0;
      nMinus[Mm1] = pReflBell;
      if (hasShunts) {
        for (let c = 0; c < Mm1; c++) {
          let fp = pPlus[c];
          let bm = pMinus[c + 1];
          const sh = shArr[c];
          if (sh < -0.001) {
            const sumP = fp + bm;
            const lpP = shLpArr[c] + alphaShunt * (sumP - shLpArr[c]);
            shLpArr[c] = lpP;
            const sw = Math.max(-0.88, sh * 1.18) * lpP;
            fp += sw;
            bm += sw;
            radiated -= sw * shuntRad;
          }
          const d = kArr[c] * (fp - bm);
          nPlus[c + 1] = (fp + d) * cellLoss;
          nMinus[c] = (bm + d) * cellLoss;
        }
      } else {
        for (let c = 0; c < Mm1; c++) {
          const fp = pPlus[c];
          const bm = pMinus[c + 1];
          const d = kArr[c] * (fp - bm);
          nPlus[c + 1] = (fp + d) * cellLoss;
          nMinus[c] = (bm + d) * cellLoss;
        }
      }
      const tmpP = pPlus; pPlus = nPlus; nPlus = tmpP;
      const tmpM = pMinus; pMinus = nMinus; nMinus = tmpM;

      // 4. Unified reed / double-reed radiation & nasal formant (exc === 0 or 5) + DC blocker + soft-knee limiter
      if (exc === 0 || exc === 5) {
        const v3 = radiated - reedFormS2;
        const v1 = reedFormA1 * reedFormS1 + reedFormA2 * v3;
        const v2 = reedFormS2 + reedFormA2 * reedFormS1 + reedFormA3 * v3;
        reedFormS1 = 2 * v1 - reedFormS1;
        reedFormS2 = 2 * v2 - reedFormS2;
        // Subtle reed-slit turbulent airflow (1.1-3.4 kHz bandpass, derived from 3D reed width / bore)
        const rawAir = this.nextNoise() * breathEnv;
        reedAirLp += alphaAirLp * (rawAir - reedAirLp);
        reedAirHp += alphaAirHp * (reedAirLp - reedAirHp);
        const airJet = (reedAirLp - reedAirHp) * reedAirScale;
        if (exc === 5) {
          // Double-reed nasal formant prominence + crisp upper-harmonic edge
          const hp = radiated - v2 - reedFormK * v1;
          radiated = 0.44 * v2 + (1.62 * doubleNasality) * v1 + 0.26 * hp + airJet;
        } else {
          // Monopole radiation (+6 dB/oct bandpass v1) + warm woody body fundamental (v2)
          radiated = 0.72 * v2 + 1.32 * v1 + airJet;
        }
      }

      const dcOut = radiated - dcX1 + dcR * dcY1;
      dcX1 = radiated;
      dcY1 = Math.abs(dcOut) < 1e-20 ? 0 : dcOut;
      if (!Number.isFinite(dcOut)) {
        this.pPlus = pPlus; this.pMinus = pMinus; this.nextPlus = nPlus; this.nextMinus = nMinus;
        this.resetState();
        out.fill(0, i);
        return true;
      }

      // Calibrate radiated waveguide output to match NativeWindV18 concert level (~0.22-0.30 RMS, zero limiter clipping)
      const outGain = exc === 0 ? 5.4 : exc === 5 ? 4.8 : exc === 4 ? 1.85 : exc === 1 ? 4.4 : 1.5;
      const scaled = dcOut * outGain;
      energyEnv = 0.9985 * energyEnv + 0.0015 * (scaled * scaled);
      const absS = Math.abs(scaled);
      let sampleOut = absS > 0.78 ? Math.sign(scaled) * (0.78 + 0.20 * Math.tanh((absS - 0.78) / 0.20)) : scaled;
      if (silencing) {
        silenceFade -= silenceStep;
        if (silenceFade <= 0) {
          this.pPlus = pPlus; this.pMinus = pMinus; this.nextPlus = nPlus; this.nextMinus = nMinus;
          out.fill(0, i);
          this.breathEnv = 0;
          this.active = false;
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

    this.silenceFade = silenceFade;
    this.cellCount = M;
    this.thiranA1 = a1;
    this.thiranA2 = a2;
    this.smoothTargetRT = smoothTargetRT;

    this.pPlus = pPlus;
    this.pMinus = pMinus;
    this.nextPlus = nPlus;
    this.nextMinus = nMinus;
    this.breathEnv = breathEnv;
    this.smoothEmbHz = smoothEmbHz;
    this.vibPhase = vibPhase;
    this.apS1 = apS1;
    this.apS2 = apS2;
    this.wallLp = wallLp;
    this.bellLp = bellLp;
    this.reedLp = reedLp;
    this.reedFormS1 = reedFormS1;
    this.reedFormS2 = reedFormS2;
    this.reedAirLp = reedAirLp;
    this.reedAirHp = reedAirHp;
    this.cupLp = cupLp;
    this.lipY = lipY;
    this.lipV = lipV;
    this.prevBack = prevBack;
    this.lipSubLp = lipSubLp;
    this.jetHp = jetHp;
    this.jetIdx = jetIdx;
    this.shockIdx = shockIdx;
    this.shockDc = shockDc;
    this.dcX1 = dcX1;
    this.dcY1 = dcY1;
    this.energyEnv = energyEnv;

    if (this.targetBreath < 0.001 && this.breathEnv < 0.0005 && this.energyEnv < 1e-8) {
      this.active = false;
    }
    return true;
  }
}

registerProcessor('physbox-wind-bore', WindBoreProcessor);
