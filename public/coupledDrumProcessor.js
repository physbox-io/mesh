// Real-time Two-Way Coupled 2D Tensioned Membrane + 3D Air Cavity FDTD AudioWorkletProcessor
// Registered as 'physbox-coupled-drum'.
// Zero allocations / zero GC inside process().
// Loaded from same-origin /coupledDrumProcessor.js.

const MAX_NXY = 15;
const MAX_NZ = 6;
const MAX_N2 = MAX_NXY * MAX_NXY;
const MAX_N3 = MAX_N2 * MAX_NZ;

const AIR_DENSITY_KGM3 = 1.204;
const SPEED_OF_SOUND_AIR = 343.0;
const AIR_BULK_MODULUS_PA = AIR_DENSITY_KGM3 * SPEED_OF_SOUND_AIR * SPEED_OF_SOUND_AIR;

function clampFinite(v, lo, hi, fallback) {
  if (!Number.isFinite(v)) return fallback;
  return v < lo ? lo : v > hi ? hi : v;
}

class CoupledDrumProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.active = false;
    this.configured = false;
    this.geomSig = '';

    // Active grid dimensions (<= MAX_NXY, MAX_NZ)
    this.nxy = 13;
    this.nz = 4;
    this.n2 = 169;
    this.n3 = 676;
    this.substeps = 1;

    // Pre-allocated masks, flat active-cell lists & weights (zero GC in process())
    this.memMask = new Uint8Array(MAX_N2);
    this.cavMask = new Uint8Array(MAX_N3);
    this.bottomMask = new Uint8Array(MAX_N2);
    this.activeMemIdx = new Int32Array(MAX_N2);
    this.activeCavIdx = new Int32Array(MAX_N3);
    this.activeCavHasX = new Uint8Array(MAX_N3);
    this.activeCavHasY = new Uint8Array(MAX_N3);
    this.activeCavHasZ = new Uint8Array(MAX_N3);
    this.activeCavFlags = new Uint8Array(MAX_N3); // bit0=isTop, bit1=isBot
    this.activeCavMem2 = new Int32Array(MAX_N3);
    this.bottomIdx = new Int32Array(MAX_N2);
    this.radWeight = new Float32Array(MAX_N2);
    this.strikeWeight = new Float32Array(MAX_N2);
    this.activeMemCount = 1;
    this.activeCavCount = 1;
    this.bottomCount = 1;

    // Pre-allocated 2D membrane fields (Float32 for fast cache-resident FDTD)
    this.w = new Float32Array(MAX_N2);
    this.vm = new Float32Array(MAX_N2);
    this.lapW = new Float32Array(MAX_N2);
    this.lapVm = new Float32Array(MAX_N2);

    // Pre-allocated 3D air cavity staggered fields
    this.p = new Float32Array(MAX_N3);
    this.ux = new Float32Array(MAX_N3);
    this.uy = new Float32Array(MAX_N3);
    this.uz = new Float32Array(MAX_N3);

    // Geometry & PDE parameters
    this.dx = 0.025;
    this.dy = 0.025;
    this.dz = 0.035;
    this.radiusM = 0.16;
    this.tensionNPerM = 1800;
    this.sigmaEff = 0.35;
    this.stiffnessD = 0.005;
    this.gamma0 = 8.0;
    this.gamma1 = 0.0008;
    this.nlTensionGain = 0;
    this.maxTensionBoost = 1.6;
    this.cavityCoupling = 1.0;
    this.airVelDamp = 0.9994;
    this.airPressDamp = 0.9996;

    // Vent port state & parameters
    this.hasVent = false;
    this.isOpenBottom = false;
    this.ventCellIdx = 0;
    this.ventAreaM2 = 0.0001;
    this.ventInertance = 0.02;
    this.ventResistance = 60.0;
    this.uVent = 0;

    // Bottom resonant head & snare-wire bed
    this.hasBottomHead = false;
    this.bottomHeadMassPerArea = 0.18;
    this.bottomHeadStiffnessPerArea = 180000;
    this.bottomHeadGamma = 28;
    this.wBot = 0;
    this.vBot = 0;

    this.snareBuzz = 0;
    this.snarePressureThreshPa = 1.5;
    this.snarePressureNormPa = 48.0;
    this.snareVelThreshMps = 0.003;
    this.snareVelNormMps = 0.18;
    this.snareEnv = 0;
    this.snarePrevPBot = 0;
    this.rngState = 0x243f6a88;

    // Precomputed biquad resonance coefficients for 3-band steel snare wire + rimshot
    const sr = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;
    this.sr = sr;
    this.snareC1 = 2 * 0.86 * Math.cos((2 * Math.PI * 1950) / sr);
    this.snareR1Sq = 0.86 * 0.86;
    this.snareC2 = 2 * 0.84 * Math.cos((2 * Math.PI * 3650) / sr);
    this.snareR2Sq = 0.84 * 0.84;
    this.snareC3 = 2 * 0.78 * Math.cos((2 * Math.PI * 6400) / sr);
    this.snareR3Sq = 0.78 * 0.78;
    this.rimC = 2 * 0.92 * Math.cos((2 * Math.PI * 2850) / sr);
    this.rimRSq = 0.92 * 0.92;

    this.snareBp1Y1 = 0;
    this.snareBp1Y2 = 0;
    this.snareBp2Y1 = 0;
    this.snareBp2Y2 = 0;
    this.snareBp3Y1 = 0;
    this.snareBp3Y2 = 0;

    // Strike pulse state
    this.pulseSubstep = 0;
    this.pulseTotalSubsteps = 0;
    this.pulsePeakForceN = 0;

    // Rimshot hoop transient state
    this.rimStep = 0;
    this.rimTotalSteps = 0;
    this.rimGain = 0;
    this.rimY1 = 0;
    this.rimY2 = 0;

    // Output level, hand/felt damping, DC blocker, auto-sleep
    this.outputGain = 1.2;
    this.level = 0.8;
    this.dampBoost = 1.0;
    this.dampHoldSamples = 0;
    this.dcX1 = 0;
    this.dcY1 = 0;
    this.quietSamples = 0;
    this.quietLimitSamples = Math.round(0.18 * sr);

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

  clearFields() {
    this.w.fill(0, 0, this.n2);
    this.vm.fill(0, 0, this.n2);
    this.lapW.fill(0, 0, this.n2);
    this.lapVm.fill(0, 0, this.n2);
    this.p.fill(0, 0, this.n3);
    this.ux.fill(0, 0, this.n3);
    this.uy.fill(0, 0, this.n3);
    this.uz.fill(0, 0, this.n3);
    this.uVent = 0;
    this.wBot = 0;
    this.vBot = 0;
    this.snareEnv = 0;
    this.snarePrevPBot = 0;
    this.snareBp1Y1 = 0;
    this.snareBp1Y2 = 0;
    this.snareBp2Y1 = 0;
    this.snareBp2Y2 = 0;
    this.snareBp3Y1 = 0;
    this.snareBp3Y2 = 0;
    this.pulseSubstep = 0;
    this.pulseTotalSubsteps = 0;
    this.pulsePeakForceN = 0;
    this.rimStep = 0;
    this.rimTotalSteps = 0;
    this.rimGain = 0;
    this.rimY1 = 0;
    this.rimY2 = 0;
    this.dcX1 = 0;
    this.dcY1 = 0;
  }

  handleSilence() {
    this.clearFields();
    this.dampBoost = 1.0;
    this.dampHoldSamples = 0;
    this.quietSamples = 0;
    this.active = false;
  }

  handleDamp(msg) {
    const strength = clampFinite(msg.strength, 0, 1, 0.7);
    const holdSec = clampFinite(msg.holdSec, 0.01, 2.0, 0.15);
    this.dampBoost = 1.0 + 26.0 * strength * strength;
    this.dampHoldSamples = Math.max(this.dampHoldSamples, Math.round(holdSec * this.sr));
  }

  rebuildMasks(nxy, nz, shape, radiusM, dx, dy, kettleTaper) {
    const n2 = nxy * nxy;
    const n3 = n2 * nz;
    this.memMask.fill(0, 0, n2);
    this.cavMask.fill(0, 0, n3);
    this.bottomMask.fill(0, 0, n2);
    this.radWeight.fill(0, 0, n2);

    const c = 0.5 * (nxy - 1);
    const rEff = radiusM * 0.965;
    let activeMem = 0;

    for (let j = 1; j < nxy - 1; j++) {
      const y = (j - c) * dy;
      const row = j * nxy;
      for (let i = 1; i < nxy - 1; i++) {
        const x = (i - c) * dx;
        const inside = shape === 'rectangular' ? true : Math.hypot(x, y) <= rEff;
        if (inside) {
          this.memMask[row + i] = 1;
          activeMem++;
        }
      }
    }

    let bottomCount = 0;
    for (let k = 0; k < nz; k++) {
      const taperFrac = nz > 1 ? k / nz : 0;
      const layerScale = shape === 'circular' && kettleTaper > 0
        ? Math.sqrt(Math.max(0.20, 1 - kettleTaper * taperFrac))
        : 1.0;
      const layerR = rEff * layerScale;
      const kOff = k * n2;
      for (let j = 1; j < nxy - 1; j++) {
        const y = (j - c) * dy;
        const row = j * nxy;
        for (let i = 1; i < nxy - 1; i++) {
          const x = (i - c) * dx;
          let inside = false;
          if (k === 0) {
            inside = this.memMask[row + i] === 1;
          } else if (shape === 'rectangular') {
            inside = true;
          } else {
            inside = Math.hypot(x, y) <= layerR;
          }
          if (inside) {
            this.cavMask[kOff + row + i] = 1;
            if (k === nz - 1) {
              this.bottomMask[row + i] = 1;
              bottomCount++;
            }
          }
        }
      }
    }

    if (activeMem === 0) {
      const ci = Math.floor(c);
      this.memMask[ci * nxy + ci] = 1;
      for (let k = 0; k < nz; k++) {
        this.cavMask[k * n2 + ci * nxy + ci] = 1;
      }
      this.bottomMask[ci * nxy + ci] = 1;
      activeMem = 1;
      bottomCount = 1;
    }

    this.activeMemCount = activeMem;
    this.bottomCount = Math.max(1, bottomCount);

    // Build flat active-cell index lists for branch-free, cache-hot process() loops
    let mCount = 0;
    for (let idx = 0; idx < n2; idx++) {
      if (this.memMask[idx] === 1) this.activeMemIdx[mCount++] = idx;
    }
    this.activeMemCount = Math.max(1, mCount);

    let bCount = 0;
    const botOffMask = (nz - 1) * n2;
    for (let idx2 = 0; idx2 < n2; idx2++) {
      if (this.bottomMask[idx2] === 1) this.bottomIdx[bCount++] = botOffMask + idx2;
    }
    this.bottomCount = Math.max(1, bCount);

    let cCount = 0;
    for (let k = 0; k < nz; k++) {
      const kOff = k * n2;
      const isTop = k === 0;
      const isBot = k === nz - 1;
      const hasNextK = k < nz - 1;
      for (let j = 1; j < nxy - 1; j++) {
        const row2 = j * nxy;
        const row = kOff + row2;
        for (let i = 1; i < nxy - 1; i++) {
          const idx = row + i;
          if (this.cavMask[idx] === 0) continue;
          this.activeCavIdx[cCount] = idx;
          this.activeCavHasX[cCount] = this.cavMask[idx + 1] === 1 ? 1 : 0;
          this.activeCavHasY[cCount] = this.cavMask[idx + nxy] === 1 ? 1 : 0;
          this.activeCavHasZ[cCount] = hasNextK && this.cavMask[idx + n2] === 1 ? 1 : 0;
          this.activeCavFlags[cCount] = (isTop ? 1 : 0) | (isBot ? 2 : 0);
          this.activeCavMem2[cCount] = row2 + i;
          cCount++;
        }
      }
    }
    this.activeCavCount = cCount;

    // Off-axis overhead microphone Rayleigh Green's function pickup: w_rad(i,j) ~ 1 / |r_ij - r_mic|
    const micX = 0.78 * radiusM;
    const micY = 0.36 * radiusM;
    const micZ = 0.55 * radiusM;
    let radSum = 0;
    for (let j = 0; j < nxy; j++) {
      const y = (j - c) * dy;
      const row = j * nxy;
      for (let i = 0; i < nxy; i++) {
        const idx = row + i;
        if (this.memMask[idx] === 0) continue;
        const x = (i - c) * dx;
        const d = Math.hypot(x - micX, y - micY, micZ);
        const wMic = 1 / Math.max(0.04, d);
        this.radWeight[idx] = wMic;
        radSum += wMic;
      }
    }
    if (radSum > 1e-12) {
      const invRadSum = 1 / radSum;
      for (let idx = 0; idx < n2; idx++) {
        this.radWeight[idx] *= invRadSum;
      }
    }
  }

  fillStrikeWeights(strikeRadiusNorm, strikeAngleRad, malletRadiusM) {
    const nxy = this.nxy;
    const n2 = this.n2;
    const c = 0.5 * (nxy - 1);
    const rStrike = clampFinite(strikeRadiusNorm, 0, 0.94, 0.35) * this.radiusM * 0.92;
    const xs = rStrike * Math.cos(strikeAngleRad);
    const ys = rStrike * Math.sin(strikeAngleRad);
    const invTwoW2 = 1 / Math.max(1e-6, 2 * malletRadiusM * malletRadiusM);

    let sum = 0;
    for (let j = 0; j < nxy; j++) {
      const y = (j - c) * this.dy;
      const row = j * nxy;
      for (let i = 0; i < nxy; i++) {
        const idx = row + i;
        if (this.memMask[idx] === 0) {
          this.strikeWeight[idx] = 0;
          continue;
        }
        const x = (i - c) * this.dx;
        const d2 = (x - xs) * (x - xs) + (y - ys) * (y - ys);
        const wt = Math.exp(-d2 * invTwoW2);
        this.strikeWeight[idx] = wt;
        sum += wt;
      }
    }
    if (sum > 1e-12) {
      const inv = 1 / sum;
      for (let idx = 0; idx < n2; idx++) {
        this.strikeWeight[idx] *= inv;
      }
    }
  }

  handleStrike(msg) {
    const cfg = msg.config || msg;
    const nxy = Math.round(clampFinite(cfg.nxy, 9, MAX_NXY, 13));
    const nz = Math.round(clampFinite(cfg.nz, 2, MAX_NZ, 4));
    const shape = cfg.shape === 'rectangular' ? 'rectangular' : 'circular';
    const radiusM = clampFinite(cfg.radiusM, 0.03, 1.5, 0.16);
    const dx = clampFinite(cfg.dx, 0.004, 0.25, (2 * radiusM) / (nxy - 1));
    const dy = clampFinite(cfg.dy, 0.004, 0.25, dx);
    const dz = clampFinite(cfg.dz, 0.015, 0.40, 0.04);
    const kettleTaper = clampFinite(cfg.kettleTaper, 0, 0.75, 0);

    const sig = `${nxy}|${nz}|${shape}|${radiusM.toFixed(4)}|${kettleTaper.toFixed(3)}`;
    if (!this.configured || sig !== this.geomSig) {
      this.nxy = nxy;
      this.nz = nz;
      this.n2 = nxy * nxy;
      this.n3 = this.n2 * nz;
      this.dx = dx;
      this.dy = dy;
      this.dz = dz;
      this.radiusM = radiusM;
      this.rebuildMasks(nxy, nz, shape, radiusM, dx, dy, kettleTaper);
      this.clearFields();
      this.geomSig = sig;
      this.configured = true;
    } else {
      this.dx = dx;
      this.dy = dy;
      this.dz = dz;
      this.radiusM = radiusM;
    }

    let substeps = Math.round(clampFinite(cfg.substeps, 1, 4, 1));
    // Re-verify 3D air & 2D membrane CFL stability against the actual live AudioWorklet sampleRate
    const invH2 = 1 / (dx * dx) + 1 / (dy * dy) + 1 / (dz * dz);
    const maxAirDt = 0.85 / (SPEED_OF_SOUND_AIR * Math.sqrt(invH2));
    const minSubForAir = Math.ceil(1 / (this.sr * maxAirDt));
    if (minSubForAir > substeps) substeps = Math.min(4, minSubForAir);
    this.substeps = substeps;
    this.tensionNPerM = clampFinite(cfg.tensionNPerM, 15, 80000, 1800);
    this.sigmaEff = clampFinite(cfg.sigmaEff, 0.03, 20, 0.35);
    this.stiffnessD = clampFinite(cfg.stiffnessD, 0, 100, 0.005);
    this.gamma0 = clampFinite(cfg.gamma0, 0.5, 120, 8.0);
    this.gamma1 = clampFinite(cfg.gamma1, 0, 0.05, 0.0008);
    this.nlTensionGain = clampFinite(cfg.nlTensionGain, 0, 1e6, 0);
    this.maxTensionBoost = clampFinite(cfg.maxTensionBoost, 1.0, 2.0, 1.6);
    this.cavityCoupling = clampFinite(cfg.cavityCoupling, 0, 1.5, 1.0);
    this.airVelDamp = clampFinite(cfg.airVelDamp, 0.9, 1.0, 0.9994);
    this.airPressDamp = clampFinite(cfg.airPressDamp, 0.9, 1.0, 0.9996);

    this.hasVent = Boolean(cfg.hasVent);
    this.isOpenBottom = Boolean(cfg.isOpenBottom);
    const maxCell = Math.max(0, this.n3 - 1);
    this.ventCellIdx = Math.round(clampFinite(cfg.ventCellIdx, 0, maxCell, 0));
    this.ventAreaM2 = clampFinite(cfg.ventAreaM2, 1e-7, 1.0, 1e-4);
    this.ventInertance = clampFinite(cfg.ventInertance, 1e-4, 5.0, 0.02);
    this.ventResistance = clampFinite(cfg.ventResistance, 0.1, 2000, 60);

    this.hasBottomHead = Boolean(cfg.hasBottomHead);
    this.bottomHeadMassPerArea = clampFinite(cfg.bottomHeadMassPerArea, 0.02, 5.0, 0.18);
    this.bottomHeadStiffnessPerArea = clampFinite(cfg.bottomHeadStiffnessPerArea, 1000, 5e7, 180000);
    this.bottomHeadGamma = clampFinite(cfg.bottomHeadGamma, 2, 300, 28);

    this.snareBuzz = clampFinite(cfg.snareBuzz, 0, 1, 0);
    this.snarePressureThreshPa = clampFinite(cfg.snarePressureThreshPa, 0.1, 50, 1.5);
    this.snarePressureNormPa = clampFinite(cfg.snarePressureNormPa, 1.0, 500, 48.0);
    this.snareVelThreshMps = clampFinite(cfg.snareVelThreshMps, 1e-5, 1.0, 0.003);
    this.snareVelNormMps = clampFinite(cfg.snareVelNormMps, 1e-3, 5.0, 0.18);
    if (Array.isArray(cfg.snareBandHz) && cfg.snareBandHz.length >= 3) {
      const f1 = clampFinite(cfg.snareBandHz[0], 600, this.sr * 0.42, 1950);
      const f2 = clampFinite(cfg.snareBandHz[1], 1000, this.sr * 0.44, 3650);
      const f3 = clampFinite(cfg.snareBandHz[2], 1800, this.sr * 0.46, 6400);
      this.snareC1 = 2 * 0.86 * Math.cos((2 * Math.PI * f1) / this.sr);
      this.snareC2 = 2 * 0.84 * Math.cos((2 * Math.PI * f2) / this.sr);
      this.snareC3 = 2 * 0.78 * Math.cos((2 * Math.PI * f3) / this.sr);
    }

    this.outputGain = clampFinite(cfg.outputGain, 0.02, 10, 0.16);
    this.level = clampFinite(msg.level, 0.01, 2.0, 0.8);

    // Compute strike footprint & Hertzian force pulse
    const strikeR = clampFinite(cfg.strikeRadiusNorm, 0, 0.94, 0.35);
    const strikeTheta = Number.isFinite(cfg.strikeAngleRad) ? cfg.strikeAngleRad : 0.35;
    const malletR = clampFinite(cfg.malletRadiusM, this.dx * 0.5, this.radiusM * 0.4, this.radiusM * 0.14);
    this.fillStrikeWeights(strikeR, strikeTheta, malletR);

    const impulseNs = clampFinite(cfg.impulseNs, 0.002, 12.0, 0.35);
    const tauC = clampFinite(cfg.tauC, 0.00045, 0.0065, 0.0014);
    const dtSub = 1 / (this.sr * this.substeps);
    this.pulseTotalSubsteps = Math.max(4, Math.round(tauC / dtSub));
    this.pulsePeakForceN = impulseNs / (0.5563 * tauC);
    this.pulseSubstep = 0;

    const rimGain = clampFinite(cfg.rimshotGain, 0, 1.5, 0);
    if (rimGain > 0.01) {
      this.rimStep = 0;
      this.rimTotalSteps = Math.max(24, Math.round(0.018 * this.sr));
      this.rimGain = rimGain * Math.min(1.5, Math.pow(impulseNs / 0.35, 0.65));
    } else {
      this.rimStep = 0;
      this.rimTotalSteps = 0;
      this.rimGain = 0;
    }

    this.dampBoost = 1.0;
    this.dampHoldSamples = 0;
    this.quietSamples = 0;
    this.active = true;
  }

  process(_inputs, outputs) {
    const outChan = outputs[0] && outputs[0][0];
    if (!outChan) return true;
    const blockLen = outChan.length;

    if (!this.active || !this.configured) {
      for (let s = 0; s < blockLen; s++) outChan[s] = 0;
      return true;
    }

    const nxy = this.nxy;
    const nz = this.nz;
    const n2 = this.n2;
    const substeps = this.substeps;
    const memMask = this.memMask;
    const cavMask = this.cavMask;
    const bottomMask = this.bottomMask;
    const w = this.w;
    const vm = this.vm;
    const lapW = this.lapW;
    const lapVm = this.lapVm;
    const p = this.p;
    const ux = this.ux;
    const uy = this.uy;
    const uz = this.uz;
    const radWeight = this.radWeight;
    const strikeWeight = this.strikeWeight;

    const dtSub = 1 / (this.sr * substeps);
    const invDx = 1 / this.dx;
    const invDy = 1 / this.dy;
    const invDz = 1 / this.dz;
    const invDx2 = invDx * invDx;
    const invDy2 = invDy * invDy;
    const cellArea = this.dx * this.dy;
    const cellVol = cellArea * this.dz;

    const velCoeffX = dtSub / (AIR_DENSITY_KGM3 * this.dx);
    const velCoeffY = dtSub / (AIR_DENSITY_KGM3 * this.dy);
    const velCoeffZ = dtSub / (AIR_DENSITY_KGM3 * this.dz);
    const pressCoeff = AIR_BULK_MODULUS_PA * dtSub;
    const invSigma = dtSub / this.sigmaEff;
    const twoSigmaGamma1 = 2 * this.sigmaEff * this.gamma1;
    const kappaC = this.cavityCoupling;
    const hasCavity = kappaC > 1e-6;
    const da = this.airVelDamp;
    const dp = this.airPressDamp;
    const hasVent = this.hasVent;
    const isOpenBottom = this.isOpenBottom;
    const ventIdx = this.ventCellIdx;
    const ventAlpha = (0.5 * this.ventResistance * dtSub) / Math.max(1e-6, this.ventInertance);
    const ventNum = 1 - ventAlpha;
    const ventDenInv = 1 / (1 + ventAlpha);
    const ventPDrive = dtSub / Math.max(1e-6, this.ventInertance);

    const hasBottomHead = this.hasBottomHead;
    const botDampNum = 1 - this.bottomHeadGamma * dtSub;
    const botDampDenInv = 1 / (1 + this.bottomHeadGamma * dtSub);
    const botInvMass = dtSub / Math.max(1e-4, this.bottomHeadMassPerArea);
    const botStiff = this.bottomHeadStiffnessPerArea;
    const botOff = (nz - 1) * n2;
    const invBottomCount = 1 / this.bottomCount;
    const invActiveMem = 1 / this.activeMemCount;
    const areaNormInv = 1 / Math.max(1e-4, Math.PI * this.radiusM * this.radiusM);

    let peakBlock = 0;

    const activeMemIdx = this.activeMemIdx;
    const activeMemCount = this.activeMemCount;
    const activeCavIdx = this.activeCavIdx;
    const activeCavCount = this.activeCavCount;
    const activeCavHasX = this.activeCavHasX;
    const activeCavHasY = this.activeCavHasY;
    const activeCavHasZ = this.activeCavHasZ;
    const activeCavFlags = this.activeCavFlags;
    const activeCavMem2 = this.activeCavMem2;
    const bottomIdx = this.bottomIdx;
    const bottomCount = this.bottomCount;
    const invCellArea = 1 / cellArea;

    for (let sampleIdx = 0; sampleIdx < blockLen; sampleIdx++) {
      // Smoothly release hand/felt damping after hold expires
      if (this.dampHoldSamples > 0) {
        this.dampHoldSamples--;
      } else if (this.dampBoost > 1.001) {
        this.dampBoost = 1.0 + (this.dampBoost - 1.0) * 0.996;
      } else {
        this.dampBoost = 1.0;
      }

      const effGamma0 = this.gamma0 * this.dampBoost;
      const dampNum = 1 - effGamma0 * dtSub;
      const dampDenInv = 1 / (1 + effGamma0 * dtSub);

      let bottomPressureMeanPa = 0;

      for (let sub = 0; sub < substeps; sub++) {
        let forceTotalN = 0;
        if (this.pulseSubstep < this.pulseTotalSubsteps) {
          const u = (this.pulseSubstep + 0.5) / this.pulseTotalSubsteps;
          const sn = Math.sin(Math.PI * u);
          forceTotalN = this.pulsePeakForceN * sn * Math.sqrt(sn > 0 ? sn : 0);
          this.pulseSubstep++;
        }

        // 2D Laplacians + mean-square displacement (flat active membrane list)
        let sumW2 = 0;
        for (let m = 0; m < activeMemCount; m++) {
          const idx = activeMemIdx[m];
          const wc = w[idx];
          sumW2 += wc * wc;
          lapW[idx] =
            (w[idx - 1] + w[idx + 1] - 2 * wc) * invDx2 +
            (w[idx - nxy] + w[idx + nxy] - 2 * wc) * invDy2;
          const vc = vm[idx];
          lapVm[idx] =
            (vm[idx - 1] + vm[idx + 1] - 2 * vc) * invDx2 +
            (vm[idx - nxy] + vm[idx + nxy] - 2 * vc) * invDy2;
        }

        const boost = 1 + this.nlTensionGain * sumW2 * invActiveMem;
        const tEff = this.tensionNPerM * (boost < this.maxTensionBoost ? boost : this.maxTensionBoost);

        // 3D cavity velocities & vent port (flat active cavity list)
        if (hasCavity) {
          for (let c = 0; c < activeCavCount; c++) {
            const idx = activeCavIdx[c];
            const pc = p[idx];
            if (activeCavHasX[c]) ux[idx] = da * ux[idx] - velCoeffX * (p[idx + 1] - pc);
            if (activeCavHasY[c]) uy[idx] = da * uy[idx] - velCoeffY * (p[idx + nxy] - pc);
            if (activeCavHasZ[c]) uz[idx] = da * uz[idx] - velCoeffZ * (p[idx + n2] - pc);
          }
          if (hasVent) {
            let pVent;
            if (isOpenBottom) {
              let sumPB = 0;
              for (let b = 0; b < bottomCount; b++) {
                sumPB += p[bottomIdx[b]];
              }
              pVent = sumPB * invBottomCount;
            } else {
              pVent = p[ventIdx];
            }
            this.uVent = (ventNum * this.uVent + ventPDrive * pVent) * ventDenInv;
          }
        }

        // 2D membrane velocity update
        const stiffD = this.stiffnessD;
        const fScale = forceTotalN * invCellArea;
        for (let m = 0; m < activeMemCount; m++) {
          const idx = activeMemIdx[m];
          let biharm = 0;
          if (stiffD > 0) {
            const lc = lapW[idx];
            biharm =
              (lapW[idx - 1] + lapW[idx + 1] - 2 * lc) * invDx2 +
              (lapW[idx - nxy] + lapW[idx + nxy] - 2 * lc) * invDy2;
          }
          const pBack = hasCavity ? kappaC * p[idx] : 0;
          const fExt = fScale > 0 ? fScale * strikeWeight[idx] : 0;
          const rhs = tEff * lapW[idx] - stiffD * biharm + twoSigmaGamma1 * lapVm[idx] + pBack + fExt;
          vm[idx] = (dampNum * vm[idx] + invSigma * rhs) * dampDenInv;
        }

        // Bottom cavity mean pressure + resonant bottom head oscillator
        if (hasCavity) {
          let sumPBot = 0;
          for (let b = 0; b < bottomCount; b++) {
            sumPBot += p[bottomIdx[b]];
          }
          bottomPressureMeanPa = sumPBot * invBottomCount;
          if (hasBottomHead) {
            const botRhs = kappaC * bottomPressureMeanPa - botStiff * this.wBot;
            this.vBot = (botDampNum * this.vBot + botInvMass * botRhs) * botDampDenInv;
            this.wBot += dtSub * this.vBot;
          }
        }

        // Membrane displacement update
        for (let m = 0; m < activeMemCount; m++) {
          const idx = activeMemIdx[m];
          w[idx] += dtSub * vm[idx];
        }

        // 3D cavity pressure update (flat active cavity list)
        if (hasCavity) {
          for (let c = 0; c < activeCavCount; c++) {
            const idx = activeCavIdx[c];
            const flags = activeCavFlags[c];
            const divX = (ux[idx] - ux[idx - 1]) * invDx;
            const divY = (uy[idx] - uy[idx - nxy]) * invDy;
            const uzTop = (flags & 1) ? -kappaC * vm[activeCavMem2[c]] : uz[idx - n2];
            const uzBot = (flags & 2) ? (hasBottomHead ? kappaC * this.vBot : 0) : uz[idx];
            const divZ = (uzBot - uzTop) * invDz;
            p[idx] = dp * p[idx] - pressCoeff * (divX + divY + divZ);
          }
          if (hasVent) {
            if (isOpenBottom) {
              const botFlux = (this.uVent * this.ventAreaM2 * invBottomCount) / cellVol;
              for (let b = 0; b < bottomCount; b++) {
                p[bottomIdx[b]] -= pressCoeff * botFlux;
              }
            } else {
              p[ventIdx] -= pressCoeff * ((this.uVent * this.ventAreaM2) / cellVol);
            }
          }
        }
      }

      // Radiate membrane + vent + snare + rimshot
      let memVelSum = 0;
      for (let m = 0; m < activeMemCount; m++) {
        const idx = activeMemIdx[m];
        memVelSum += vm[idx] * radWeight[idx];
      }
      const membraneSample = memVelSum * this.outputGain;
      const ventSample = hasVent
        ? this.uVent * this.ventAreaM2 * areaNormInv * 0.45 * this.outputGain
        : 0;

      let snareSample = 0;
      if (this.snareBuzz > 0 && hasCavity) {
        const absP = bottomPressureMeanPa < 0 ? -bottomPressureMeanPa : bottomPressureMeanPa;
        const absV = this.vBot < 0 ? -this.vBot : this.vBot;
        const pEx = absP > this.snarePressureThreshPa
          ? (absP - this.snarePressureThreshPa) / this.snarePressureNormPa
          : 0;
        const vEx = absV > this.snareVelThreshMps
          ? (absV - this.snareVelThreshMps) / this.snareVelNormMps
          : 0;
        let rawDrive = pEx + 0.65 * vEx;
        if (rawDrive > 1.6) rawDrive = 1.6;
        const alpha = rawDrive > this.snareEnv ? 0.14 : 0.0028;
        this.snareEnv += alpha * (rawDrive - this.snareEnv);

        if (this.snareEnv > 1e-4) {
          let s = this.rngState | 0;
          s ^= s << 13;
          s ^= s >>> 17;
          s ^= s << 5;
          this.rngState = s;
          const white = s / 2147483648.0;
          const diffP = bottomPressureMeanPa - this.snarePrevPBot;
          const pSlope = Math.min(1.0, (diffP < 0 ? -diffP : diffP) / 14.0);
          const excite = white * this.snareEnv * (0.45 + 0.55 * pSlope) * this.snareBuzz;

          const y1 = excite + this.snareC1 * this.snareBp1Y1 - this.snareR1Sq * this.snareBp1Y2;
          this.snareBp1Y2 = this.snareBp1Y1;
          this.snareBp1Y1 = y1;

          const y2 = excite + this.snareC2 * this.snareBp2Y1 - this.snareR2Sq * this.snareBp2Y2;
          this.snareBp2Y2 = this.snareBp2Y1;
          this.snareBp2Y1 = y2;

          const y3 = excite + this.snareC3 * this.snareBp3Y1 - this.snareR3Sq * this.snareBp3Y2;
          this.snareBp3Y2 = this.snareBp3Y1;
          this.snareBp3Y1 = y3;

          snareSample = 0.16 * (0.45 * y1 + 0.42 * y2 + 0.28 * y3);
        }
        this.snarePrevPBot = bottomPressureMeanPa;
      }

      let rimSample = 0;
      if (this.rimStep < this.rimTotalSteps && this.rimGain > 0) {
        const env = Math.exp(-4.5 * (this.rimStep / Math.max(1, this.rimTotalSteps)));
        let s = this.rngState | 0;
        s ^= s << 13;
        s ^= s >>> 17;
        s ^= s << 5;
        this.rngState = s;
        const white = (s / 2147483648.0) * env * this.rimGain;
        const yr = white + this.rimC * this.rimY1 - this.rimRSq * this.rimY2;
        this.rimY2 = this.rimY1;
        this.rimY1 = yr;
        rimSample = 0.24 * yr;
        this.rimStep++;
      }

      const rawOut = membraneSample + ventSample + snareSample + rimSample;
      const dcOut = rawOut - this.dcX1 + 0.995 * this.dcY1;
      if (!Number.isFinite(dcOut)) {
        this.clearFields();
        outChan[sampleIdx] = 0;
        continue;
      }
      this.dcX1 = rawOut;
      this.dcY1 = dcOut;

      const lim = Math.abs(dcOut) <= 0.85 ? dcOut : Math.tanh(dcOut);
      const out = lim * this.level;
      outChan[sampleIdx] = out;
      const absOut = out < 0 ? -out : out;
      if (absOut > peakBlock) peakBlock = absOut;
    }

    // Auto-sleep when quiet and no active strike/rimshot pulse remains
    if (
      peakBlock < 3e-5 &&
      this.pulseSubstep >= this.pulseTotalSubsteps &&
      this.rimStep >= this.rimTotalSteps
    ) {
      this.quietSamples += blockLen;
      if (this.quietSamples >= this.quietLimitSamples) {
        this.active = false;
      }
    } else {
      this.quietSamples = 0;
    }

    return true;
  }
}

registerProcessor('physbox-coupled-drum', CoupledDrumProcessor);
