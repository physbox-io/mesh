// ---------------------------------------------------------------------------
// Native C++ WebAudio Physical Bore, String, Aero & Tribological Synthesizer
// ---------------------------------------------------------------------------
//
// Driven directly by the 1D Conical Transfer-Matrix (TMM) input-impedance
// spectrum `Z_in(f)` of the 3D mesh (`solvePlayableWindVoice`), Helmholtz
// bowed strings, Gutin/Curle aeroacoustics, and continuous rolling/scraping/
// Stribeck/singing-rim contact friction:
//   - Band-limited C++ `PeriodicWave` harmonic synthesis weighted by actual
//     bore impedance & stub anti-resonances
//   - Nonlinear waveshaper + 24 dB/oct dual-stage bell radiation filter with
//     Risset attack-bloom / release-tuck & muted-bell formant Q
//   - 6-slot continuous tribological resonator bank (fractal roughness +
//     stick-slip / rim lock-in -> dual modal biquads + 3D body FIR)
//   - Per-slot `StereoPannerNode` + distance gain & 0.22 cross-fed 0.68 s
//     studio-room `ConvolverNode` presence
//
// Zero `ScriptProcessorNode`, zero main-thread JS sample loops, and strict
// NaN/Inf/Nyquist/sample-rate DSP guards across 8 kHz..96 kHz AudioContexts!
// ---------------------------------------------------------------------------

import type { WindExciterKind } from '../types/scene';
import { useSoundStore } from '../store/soundStore';
import type { AeroSynthParams, SnapSynthParams } from './aeroAcoustics';
import type { WorkletFrictionVoicePayload } from './contactFrictionAcoustics';
import type { WorkletShakerVoicePayload } from './shakerAcoustics';
import type { ModalVoice } from './modalAudio';
import { resampleIrToContextRate } from './solidAcoustics3D';
import {
  scaleBridgeModesForString,
  type BridgeAdmittanceMode,
  type BridgeAdmittanceProfile,
} from './acoustics/bridgeAdmittance';
import { subscribeCoupledSoundboxIrHotSwap } from './stringAcoustics';
import {
  cancelParamHold,
  createSpatialSend,
  createSpatialStage,
  type SpatialAcousticParams,
  type SpatialAudioStage,
} from './spatialAcoustics';
import type { VkPlateWorkletPayload } from './acoustics/vkModalPlate';
import type { CoupledDrumConfig } from './acoustics/coupledDrumFdtd';
import { solvePlayableWindVoice } from './windAcoustics';

const STUDIO_REVERB_WET_GAIN = 0.13;
const STUDIO_REVERB_DRY_ON = 0.90;
const STUDIO_REVERB_DRY_OFF = 0.95;
const STUDIO_REVERB_CROSSFEED = 0.22;

export interface WorkletWindVoicePayload {
  id: string;
  exciter: WindExciterKind;
  breathKPa: number;
  embouchureHz: number;
  boreShape?: 'cylindrical' | 'conical' | 'flared_horn';
  resonantModesHz?: number[];
  modeImpedancePeaks?: number[];
  impedanceGrid?: { fMin: number; fStep: number; magNorm: number[] };
  muteFactor?: number;
  breachFactor?: number;
  bellCutoffHz: number;
  mouthRadiusM?: number;
  bellRadiusM?: number;
  cellCount?: number;
  exactCells?: number;
  junctionK?: number[];
  shunts?: { cell: number; coeff: number }[];
  boreMode?: 'kl_ladder' | 'reflection';
  reflectionIr?: Float32Array;
  characteristicImpedanceZ0?: number;
  brassiness?: number;
  toneholeCutoffHz?: number;
  reedFormantQ?: number;
  shuntRadScale?: number;
  reedCutoffHz?: number;
  reedAirScale?: number;
  mouthpieceCupHz?: number;
  lipQ?: number;
  labiumLengthM?: number;
  vibratoRateHz?: number;
  vibratoDepth?: number;
  reedStiffness?: number;
  breathSmoothingMs?: number;
  freeReedBendCents?: number;
  doubleReedNasality?: number;
  bodyIr?: Float32Array<ArrayBuffer> | null;
  bodyIrRight?: Float32Array<ArrayBuffer> | null;
  bodyIrSig?: string;
  pan?: number;
  distanceGain?: number;
  airLowpassHz?: number;
  itdSec?: number;
}

export interface WorkletStrikePayload {
  type: 'STRIKE';
  level: number;
  tauC: number;
  brightness: number;
  isPluck?: boolean;
  voices: ModalVoice[];
}

export interface WorkletBowedVoicePayload {
  id: string;
  active: boolean;
  pitchHz: number;
  amplitude: number;
  harmonicWeights: number[];
  stringHarmonicWeights?: number[];
  bodyIr?: Float32Array<ArrayBuffer> | null;
  bodyIrRight?: Float32Array<ArrayBuffer> | null;
  bodyIrSig?: string;
  bodyFormantHz: number;
  bodyFormantGainDb: number;
  bodyFormantQ: number;
  secondaryFormantHz: number;
  woodModeHz?: number;
  dipoleCancelHz?: number;
  dipoleCancelDb?: number;
  bridgeHillHz?: number;
  bridgeHillGainDb?: number;
  lowpassHz: number;
  rosinNoiseGain: number;
  rosinCenterHz: number;
  /** Physical bowing telemetry driving the 2x-oversampled MSW digital waveguide worklet. */
  bowVelocityMps?: number;
  bowForceN?: number;
  bowBeta?: number;
  bowRibbonWidthM?: number;
  waveImpedanceZ0?: number;
  inharmonicityB?: number;
  intrinsicQ?: number;
  materialBrightness?: number;
  bridgeCoupling?: number;
  stoppedLengthFraction?: number;
  wolfBeatHz?: number;
  wolfBeatDepth?: number;
  bridgeModes?: BridgeAdmittanceMode[] | Float32Array;
  bodyId?: string;
  pan?: number;
  distanceGain?: number;
  airLowpassHz?: number;
  itdSec?: number;
}

export interface WorkletPluckVoicePayload {
  id: string;
  pitchHz: number;
  amplitude: number;
  pluckPos: number;
  pluckVelocity: number;
  polarizationAngleRad?: number;
  inharmonicityB?: number;
  intrinsicQ?: number;
  materialBrightness?: number;
  bridgeCoupling?: number;
  waveImpedanceZ0?: number;
  stoppedLengthFraction?: number;
  pitchDroopFrac?: number;
  pitchDroopScale?: number;
  actionHeightMm?: number;
  pickWidthFrac?: number;
  detuneRatio?: number;
  excitationType?: 'pluck' | 'hammer';
  hammerContactSec?: number;
  feltHardness?: number;
  feltHysteresis?: number;
  soundboardBloomMs?: number;
  hammerKnockGain?: number;
  sympatheticResonance?: number;
  vibratoRateHz?: number;
  vibratoDepthCents?: number;
  bridgeModes?: BridgeAdmittanceMode[] | Float32Array;
  bodyId?: string;
  bodyIr?: Float32Array<ArrayBuffer> | null;
  bodyIrRight?: Float32Array<ArrayBuffer> | null;
  bodyIrSig?: string;
  pan?: number;
  distanceGain?: number;
  airLowpassHz?: number;
  itdSec?: number;
}

export type SpatialAeroSynthParams = AeroSynthParams & {
  pan?: number;
  distanceGain?: number;
  airLowpassHz?: number;
  itdSec?: number;
};

export type SpatialSnapSynthParams = SnapSynthParams & {
  pan?: number;
  distanceGain?: number;
  airLowpassHz?: number;
  itdSec?: number;
};

type SlotSpatialStage = SpatialAudioStage;

interface NativeBowedVoiceSlot {
  id: string;
  wasActive: boolean;
  activeSinceTime: number;
  releaseUntilTime: number;
  lastPitchHz: number;
  lastAmplitude: number;
  lastWaveSig: string;
  lastIrSig: string;
  lastBoreMode: 'kl_ladder' | 'reflection';
  lastReflIr: Float32Array | null;
  osc: OscillatorNode;
  osc2: OscillatorNode;
  osc3: OscillatorNode;
  oscMixGain: GainNode;
  wgGain: GainNode;
  workletNode: AudioWorkletNode | null;
  mixGain: GainNode;
  vibOsc: OscillatorNode;
  vibDepth: GainNode;
  jitterDepth1: GainNode;
  jitterDepth2: GainNode;
  bodyConvolver: ConvolverNode | null;
  wetBodyGain: GainNode;
  dryWireGain: GainNode;
  bowLowpass: BiquadFilterNode;
  voiceGain: GainNode;
  rosinFilter: BiquadFilterNode;
  rosinGain: GainNode;
  spatial: SlotSpatialStage;
}

interface NativeBowedBankState {
  slots: NativeBowedVoiceSlot[];
  workletState: 'idle' | 'loading' | 'ready' | 'failed';
}

interface SharedPluckedConvolverEntry {
  convolver: ConvolverNode;
  input: GainNode;
}

interface NativePluckedVoiceSlot {
  id: string;
  triggeredAtTime: number;
  expiresAtTime: number;
  lastAmp: number;
  lastIrSig: string;
  workletNode: AudioWorkletNode | null;
  wgGain: GainNode;
  bodyConvolver: ConvolverNode | null;
  sharedConvolverInput: GainNode | null;
  wetBodyGain: GainNode;
  dryWireGain: GainNode;
  pluckLowpass: BiquadFilterNode;
  voiceGain: GainNode;
  spatial: SlotSpatialStage;
}

interface NativePluckedBankState {
  slots: NativePluckedVoiceSlot[];
  sharedConvolvers: Map<string, SharedPluckedConvolverEntry>;
  outputBus: AudioNode;
  workletState: 'idle' | 'loading' | 'ready' | 'failed';
}

interface NativeWindVoiceSlot {
  id: string;
  wasActive: boolean;
  wgActive: boolean;
  lastPitchHz: number;
  lastWaveSig: string;
  lastIrSig: string;
  lastBoreMode: 'kl_ladder' | 'reflection';
  lastReflIr: Float32Array | null;
  osc: OscillatorNode;
  oscPathGain: GainNode;
  wgGain: GainNode;
  workletNode: AudioWorkletNode | null;
  vibOsc: OscillatorNode;
  vibDepth: GainNode;
  squelchOsc: OscillatorNode;
  squelchDepth: GainNode;
  driveGain: GainNode;
  shaper: WaveShaperNode;
  bodyFormant: BiquadFilterNode;
  bellLowpass1: BiquadFilterNode;
  bellLowpass2: BiquadFilterNode;
  bodyConvolver: ConvolverNode | null;
  wetBodyIrGain: GainNode;
  dryBoreGain: GainNode;
  voiceGain: GainNode;
  noiseLowpass: BiquadFilterNode;
  noiseFilter: BiquadFilterNode;
  noiseGain: GainNode;
  puffDepth: GainNode;
  spatial: SlotSpatialStage;
}

interface NativeWindBankState {
  masterGain: GainNode;
  suspendGain: GainNode;
  busSuspended: boolean;
  presenceShelf: BiquadFilterNode;
  dryGain: GainNode;
  wetGain: GainNode;
  convolver: ConvolverNode | null;
  noiseSource: AudioBufferSourceNode | null;
  slots: NativeWindVoiceSlot[];
  workletState: 'idle' | 'loading' | 'ready' | 'failed';
  softSatCurve: Float32Array<ArrayBuffer>;
}

interface NativeAeroVoiceSlot {
  id: string;
  wasActive: boolean;
  lastWaveSig: string;
  propOsc: OscillatorNode;
  propLowpass: BiquadFilterNode;
  tonalGain: GainNode;
  aeolianDriftDepth: GainNode;
  strouhalFilter: BiquadFilterNode;
  aeroLowpass: BiquadFilterNode;
  noiseGain: GainNode;
  amOsc: OscillatorNode;
  amDepth: GainNode;
  amFreqDepth: GainNode;
  gustFormantDepth: GainNode;
  gustGainDepth: GainNode;
  rustleShelf: BiquadFilterNode;
  rustleLowpass: BiquadFilterNode;
  rustleGain: GainNode;
  rustleAmDepth: GainNode;
  spatial: SlotSpatialStage;
}

interface NativeAeroBankState {
  noiseSource: AudioBufferSourceNode | null;
  gustOscSlow: OscillatorNode | null;
  gustOscMed: OscillatorNode | null;
  slots: NativeAeroVoiceSlot[];
}

interface NativeFrictionVoiceSlot {
  id: string;
  wasActive: boolean;
  lastIrSig: string;
  releaseTauSec: number;
  noiseBandpass: BiquadFilterNode;
  patchLowpass: BiquadFilterNode;
  noiseGain: GainNode;
  grainOsc: OscillatorNode;
  grainDepth: GainNode;
  tonalOsc1: OscillatorNode;
  tonalOsc2: OscillatorNode;
  tonalDriveGain: GainNode;
  tonalShaper: WaveShaperNode;
  tonalGain: GainNode;
  exciterMix: GainNode;
  modePeak1: BiquadFilterNode;
  modePeak2: BiquadFilterNode;
  dryModalGain: GainNode;
  bodyConvolver: ConvolverNode | null;
  wetIrGain: GainNode;
  voiceGain: GainNode;
  rimWorklet: AudioWorkletNode | null;
  spatial: SlotSpatialStage;
}

interface NativeFrictionBankState {
  slots: NativeFrictionVoiceSlot[];
  workletState: 'idle' | 'loading' | 'ready' | 'failed';
}

interface LegacyWindGraphState {
  outGain?: GainNode;
  masterGain?: GainNode;
  dryGain?: GainNode;
  wetGain?: GainNode;
  roomWetGain?: GainNode;
  noiseSource?: AudioBufferSourceNode | null;
  processor?: AudioNode | null;
  keepAlive?: ConstantSourceNode;
}

type AudioContextWithWindGraph = AudioContext & {
  __physboxWindWaveguideV5?: LegacyWindGraphState;
  __physboxWindWaveguideV6?: LegacyWindGraphState;
  __physboxWindWaveguideV7?: LegacyWindGraphState;
  __physboxWindWaveguideV8?: LegacyWindGraphState;
  __physboxWindWaveguideV9?: LegacyWindGraphState;
  __physboxNativeWindV10?: LegacyWindGraphState;
  __physboxNativeWindV11?: LegacyWindGraphState;
  __physboxNativeWindV12?: LegacyWindGraphState;
  __physboxNativeWindV13?: LegacyWindGraphState;
  __physboxNativeWindV14?: LegacyWindGraphState;
  __physboxNativeWindV15?: LegacyWindGraphState;
  __physboxNativeWindV16?: LegacyWindGraphState;
  __physboxNativeWindV17?: LegacyWindGraphState & { slots?: { osc?: OscillatorNode; vibOsc?: OscillatorNode; squelchOsc?: OscillatorNode }[] };
  __physboxNativeWindV18?: NativeWindBankState;
  __physboxNativeBowedV1?: { slots: { voiceGain: GainNode; rosinGain?: GainNode; osc?: OscillatorNode }[] };
  __physboxNativeBowedV2?: { slots: { voiceGain: GainNode; rosinGain?: GainNode; osc?: OscillatorNode; osc2?: OscillatorNode; vibOsc?: OscillatorNode }[] };
  __physboxNativeBowedV3?: { slots: { voiceGain: GainNode; rosinGain?: GainNode; osc?: OscillatorNode; osc2?: OscillatorNode; osc3?: OscillatorNode; vibOsc?: OscillatorNode }[] };
  __physboxNativeBowedV4?: { slots: { voiceGain: GainNode; rosinGain?: GainNode; osc?: OscillatorNode; osc2?: OscillatorNode; osc3?: OscillatorNode; vibOsc?: OscillatorNode }[] };
  __physboxNativeBowedV5?: { slots: { voiceGain: GainNode; rosinGain?: GainNode; osc?: OscillatorNode; osc2?: OscillatorNode; osc3?: OscillatorNode; vibOsc?: OscillatorNode }[] };
  __physboxNativeBowedV6?: NativeBowedBankState;
  __physboxNativeBowedV7?: NativeBowedBankState;
  __physboxNativePluckedV2?: NativePluckedBankState;
  __physboxStringWaveguideModPromise?: Promise<boolean>;
  __physboxNativeAeroV1?: {
    noiseSource?: AudioBufferSourceNode | null;
    slots: { propOsc?: OscillatorNode; amOsc?: OscillatorNode; spatial?: { input?: GainNode } }[];
  };
  __physboxNativeAeroV2?: NativeAeroBankState;
  __physboxNativeFrictionV1?: NativeFrictionBankState;
};

// ---------------------------------------------------------------------------
// DSP Safety Helpers (Finite / Nyquist / Sample-Rate / PeriodicWave / IR Cache)
// ---------------------------------------------------------------------------

function finiteOr(v: number | undefined | null, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function safeClamp(v: number | undefined | null, fallback: number, lo: number, hi: number): number {
  const x = finiteOr(v, fallback);
  return x < lo ? lo : x > hi ? hi : x;
}

function getNyquistSafe(ctx: { sampleRate?: number } | null | undefined): number {
  const sr = ctx?.sampleRate && Number.isFinite(ctx.sampleRate) && ctx.sampleRate > 0
    ? ctx.sampleRate
    : 48000;
  return sr * 0.475;
}

/**
 * Clamps any filter or oscillator frequency to `[minHz, 0.475 * ctx.sampleRate]`,
 * preventing WebAudio `RangeError`/`TypeError` or unstable Nyquist poles on
 * 8 kHz / 16 kHz / 24 kHz / 44.1 kHz / 48 kHz / 96 kHz AudioContexts.
 */
export function clampAudioFreq(
  ctx: { sampleRate?: number } | null | undefined,
  hz: number | undefined | null,
  fallback = 440,
  minHz = 15,
): number {
  const nyquistSafe = Math.max(minHz + 10, getNyquistSafe(ctx));
  return safeClamp(hz, fallback, minHz, nyquistSafe);
}

const MAX_PERIODIC_WAVE_CACHE = 64;
const periodicWaveCacheByCtx = new WeakMap<AudioContext, Map<string, PeriodicWave>>();

function getCachedPeriodicWave(ctx: AudioContext, cacheKey: string): PeriodicWave | undefined {
  const map = periodicWaveCacheByCtx.get(ctx);
  if (!map) return undefined;
  const hit = map.get(cacheKey);
  if (hit) {
    map.delete(cacheKey);
    map.set(cacheKey, hit);
  }
  return hit;
}

function setCachedPeriodicWave(ctx: AudioContext, cacheKey: string, wave: PeriodicWave): void {
  let map = periodicWaveCacheByCtx.get(ctx);
  if (!map) {
    map = new Map();
    periodicWaveCacheByCtx.set(ctx, map);
  }
  if (map.size >= MAX_PERIODIC_WAVE_CACHE) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(cacheKey, wave);
}

function buildHarmonicWaveSig(prefix: string, hw: number[], maxCount: number, scale: number): string {
  const limit = hw.length < maxCount ? hw.length : maxCount;
  let sig = `${prefix}:${hw.length}:`;
  for (let i = 0; i < limit; i++) {
    if (i > 0) sig += ',';
    sig += Math.round(finiteOr(hw[i], 0) * scale);
  }
  return sig;
}

/**
 * Sanitizes Fourier cosine/sine arrays for `ctx.createPeriodicWave`, replacing
 * non-finite bins with `0` and disabling normalization when all harmonic weights
 * are near zero (avoiding WebAudio `0 / 0` `NaN` wavetables).
 */
export function safePeriodicWave(
  ctx: AudioContext,
  real: Float32Array<ArrayBuffer>,
  imag: Float32Array<ArrayBuffer>,
): PeriodicWave | null {
  if (typeof ctx.createPeriodicWave !== 'function') return null;
  if (real.length < 2 || real.length !== imag.length) return null;
  real[0] = 0;
  imag[0] = 0;
  let maxMag = 0;
  for (let i = 1; i < real.length; i++) {
    const r = Number.isFinite(real[i]) ? real[i] : 0;
    const im = Number.isFinite(imag[i]) ? imag[i] : 0;
    real[i] = r;
    imag[i] = im;
    const mag = Math.hypot(r, im);
    if (mag > maxMag) maxMag = mag;
  }
  return ctx.createPeriodicWave(real, imag, { disableNormalization: maxMag < 1e-8 });
}

function createSlotSpatialStage(ctx: AudioContext, target: AudioNode): SlotSpatialStage {
  return createSpatialStage(ctx, target, { includeGain: true, smoothingTauSec: 0.020 });
}

/**
 * WeakMap cache of sanitized, rate-matched `AudioBuffer`s per source `Float32Array`
 * and `(targetSampleRate, sourceSampleRate)` so polyphonic mallet strikes and voice
 * slot switches never allocate duplicate resampled buffers.
 */
const resampledIrBufferCache = new WeakMap<Float32Array, Map<string, AudioBuffer | null>>();
const resampledStereoIrBufferCache = new WeakMap<
  Float32Array,
  WeakMap<Float32Array, Map<string, AudioBuffer | null>>
>();

function sanitizeAndResampleIrChannel(
  input: Float32Array,
  targetSr: number,
  sourceSr: number,
): { safe: Float32Array; inSq: number; outSq: number; maxAbs: number } | null {
  let cleanInput = input;
  let inSq = 0;
  let inCount = 0;
  let hadBadInput = false;
  for (let i = 0; i < input.length; i++) {
    const v = input[i];
    if (!Number.isFinite(v)) {
      hadBadInput = true;
    } else {
      inSq += v * v;
      inCount++;
    }
  }
  if (inCount === 0 || inSq < 1e-20) return null;
  if (hadBadInput) {
    const sanitized = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) {
      sanitized[i] = Number.isFinite(input[i]) ? input[i] : 0;
    }
    cleanInput = sanitized;
  }

  const rawSamples = resampleIrToContextRate(cleanInput, targetSr, sourceSr);
  const safe = new Float32Array(rawSamples.length);
  let outSq = 0;
  let maxAbs = 0;
  for (let i = 0; i < rawSamples.length; i++) {
    const s = Number.isFinite(rawSamples[i]) ? rawSamples[i] : 0;
    safe[i] = s;
    outSq += s * s;
    const a = Math.abs(s);
    if (a > maxAbs) maxAbs = a;
  }
  if (maxAbs < 1e-8) return null;
  return { safe, inSq, outSq, maxAbs };
}

/**
 * Instantiates a fresh write-once `ConvolverNode` whose `AudioBuffer` is resampled to
 * `ctx.sampleRate`, gain-scaled for discrete convolution invariance (`sourceRate / targetRate`),
 * and strictly sanitized against `NaN` / `Infinity` so a bad IR sample can NEVER poison
 * the shared Studio Chamber output bus!
 *
 * When `irRight48k` is provided and non-empty, builds a true 2-channel stereo `AudioBuffer`
 * preserving inter-channel balance; otherwise falls back seamlessly to a 1-channel mono buffer.
 */
export function createResampledConvolver(
  ctx: AudioContext,
  ir48k: Float32Array,
  sourceSampleRate = 48000,
  irRight48k?: Float32Array | null,
): ConvolverNode | null {
  if (
    !ir48k ||
    ir48k.length === 0 ||
    !(sourceSampleRate > 0) ||
    !Number.isFinite(sourceSampleRate) ||
    typeof ctx.createConvolver !== 'function' ||
    typeof ctx.createBuffer !== 'function'
  ) {
    return null;
  }
  try {
    const sr = ctx.sampleRate && Number.isFinite(ctx.sampleRate) && ctx.sampleRate > 0 ? ctx.sampleRate : 48000;
    const rateKey = `${Math.round(sr)}:${Math.round(sourceSampleRate)}`;
    const hasStereoRight = !!(irRight48k && irRight48k.length > 0);

    if (hasStereoRight && irRight48k) {
      let byRight = resampledStereoIrBufferCache.get(ir48k);
      let byRate = byRight?.get(irRight48k);
      let cachedBuf = byRate?.get(rateKey);

      if (cachedBuf === undefined) {
        const leftPrep = sanitizeAndResampleIrChannel(ir48k, sr, sourceSampleRate);
        const rightPrep = sanitizeAndResampleIrChannel(irRight48k, sr, sourceSampleRate);
        if (!leftPrep && !rightPrep) {
          cachedBuf = null;
        } else if (leftPrep && rightPrep) {
          let tapScale = 1.0;
          if (Math.abs(sr - sourceSampleRate) >= 1 && leftPrep.safe.length > 0) {
            const inRms = Math.sqrt(0.5 * (leftPrep.inSq / ir48k.length + rightPrep.inSq / irRight48k.length));
            const outRms = Math.sqrt(0.5 * (leftPrep.outSq / leftPrep.safe.length + rightPrep.outSq / rightPrep.safe.length));
            const targetRatio = sourceSampleRate / sr;
            if (inRms > 1e-9 && outRms > 1e-9) {
              const actualRatio = outRms / inRms;
              if (Math.abs(actualRatio - 1.0) < Math.abs(actualRatio - targetRatio)) {
                tapScale = targetRatio;
              }
            }
          }
          const combinedMaxAbs = Math.max(leftPrep.maxAbs, rightPrep.maxAbs);
          const peakAfterScale = combinedMaxAbs * tapScale;
          const safetyCeil = peakAfterScale > 1.0 ? 1.0 / peakAfterScale : 1.0;
          const finalGain = tapScale * safetyCeil;
          if (Math.abs(finalGain - 1.0) > 1e-6 || combinedMaxAbs > 1.0) {
            for (let i = 0; i < leftPrep.safe.length; i++) {
              leftPrep.safe[i] = safeClamp(leftPrep.safe[i] * finalGain, 0, -1, 1);
            }
            for (let i = 0; i < rightPrep.safe.length; i++) {
              rightPrep.safe[i] = safeClamp(rightPrep.safe[i] * finalGain, 0, -1, 1);
            }
          }
          const outLen = Math.max(leftPrep.safe.length, rightPrep.safe.length);
          const buf = ctx.createBuffer(2, outLen, sr);
          buf.getChannelData(0).set(leftPrep.safe);
          buf.getChannelData(1).set(rightPrep.safe);
          cachedBuf = buf;
        } else {
          // One channel was silent/bad — fall back to mono using whichever channel is valid
          const valid = leftPrep ?? rightPrep!;
          const validSrcLen = leftPrep ? ir48k.length : irRight48k.length;
          let tapScale = 1.0;
          if (Math.abs(sr - sourceSampleRate) >= 1 && valid.safe.length > 0) {
            const inRms = Math.sqrt(valid.inSq / validSrcLen);
            const outRms = Math.sqrt(valid.outSq / valid.safe.length);
            const targetRatio = sourceSampleRate / sr;
            if (inRms > 1e-9 && outRms > 1e-9) {
              const actualRatio = outRms / inRms;
              if (Math.abs(actualRatio - 1.0) < Math.abs(actualRatio - targetRatio)) {
                tapScale = targetRatio;
              }
            }
          }
          const peakAfterScale = valid.maxAbs * tapScale;
          const safetyCeil = peakAfterScale > 1.0 ? 1.0 / peakAfterScale : 1.0;
          const finalGain = tapScale * safetyCeil;
          if (Math.abs(finalGain - 1.0) > 1e-6 || valid.maxAbs > 1.0) {
            for (let i = 0; i < valid.safe.length; i++) {
              valid.safe[i] = safeClamp(valid.safe[i] * finalGain, 0, -1, 1);
            }
          }
          const buf = ctx.createBuffer(1, valid.safe.length, sr);
          buf.getChannelData(0).set(valid.safe);
          cachedBuf = buf;
        }

        if (!byRight) {
          byRight = new WeakMap();
          resampledStereoIrBufferCache.set(ir48k, byRight);
        }
        if (!byRate) {
          byRate = new Map();
          byRight.set(irRight48k, byRate);
        }
        byRate.set(rateKey, cachedBuf);
      }

      if (!cachedBuf) return null;
      const conv = ctx.createConvolver();
      conv.normalize = false;
      conv.buffer = cachedBuf;
      return conv;
    }

    let byRate = resampledIrBufferCache.get(ir48k);
    let cachedBuf = byRate?.get(rateKey);

    if (cachedBuf === undefined) {
      const prep = sanitizeAndResampleIrChannel(ir48k, sr, sourceSampleRate);
      if (!prep) {
        cachedBuf = null;
      } else {
        // Idempotent discrete-time convolution tap scaling:
        // Continuous-time integral y(t) = sum_k x[n-k] h[k] requires h_sr[k] = (sourceRate / sr) * h_src(k / sr)
        // so doubling sampleRate (96 kHz) doesn't double (+6 dB) convolution output amplitude!
        // Check RMS ratio so if `resampleIrToContextRate` already applied `sourceRate / sr`, we don't double-scale.
        let tapScale = 1.0;
        if (Math.abs(sr - sourceSampleRate) >= 1 && prep.safe.length > 0) {
          const inRms = Math.sqrt(prep.inSq / ir48k.length);
          const outRms = Math.sqrt(prep.outSq / prep.safe.length);
          const targetRatio = sourceSampleRate / sr;
          if (inRms > 1e-9 && outRms > 1e-9) {
            const actualRatio = outRms / inRms;
            if (Math.abs(actualRatio - 1.0) < Math.abs(actualRatio - targetRatio)) {
              tapScale = targetRatio;
            }
          }
        }

        const peakAfterScale = prep.maxAbs * tapScale;
        const safetyCeil = peakAfterScale > 1.0 ? 1.0 / peakAfterScale : 1.0;
        const finalGain = tapScale * safetyCeil;
        if (Math.abs(finalGain - 1.0) > 1e-6 || prep.maxAbs > 1.0) {
          for (let i = 0; i < prep.safe.length; i++) {
            prep.safe[i] = safeClamp(prep.safe[i] * finalGain, 0, -1, 1);
          }
        }

        const buf = ctx.createBuffer(1, prep.safe.length, sr);
        buf.getChannelData(0).set(prep.safe);
        cachedBuf = buf;
      }

      if (!byRate) {
        byRate = new Map();
        resampledIrBufferCache.set(ir48k, byRate);
      }
      byRate.set(rateKey, cachedBuf);
    }

    if (!cachedBuf) return null;
    const conv = ctx.createConvolver();
    conv.normalize = false;
    conv.buffer = cachedBuf;
    return conv;
  } catch {
    return null;
  }
}

function buildPuffGateCurve(): Float32Array<ArrayBuffer> {
  const N = 513;
  const curve = new Float32Array(new ArrayBuffer(N * 4));
  for (let i = 0; i < N; i++) {
    const x = (i / (N - 1)) * 2 - 1;
    curve[i] = x > 0.30 ? Math.pow((x - 0.30) / 0.70, 1.35) : 0;
  }
  return curve;
}

function buildSoftSatCurve(): Float32Array<ArrayBuffer> {
  const N = 1025;
  const curve = new Float32Array(new ArrayBuffer(N * 4));
  const norm = Math.tanh(1.35);
  for (let i = 0; i < N; i++) {
    const x = (i / (N - 1)) * 2 - 1;
    curve[i] = Math.tanh(1.35 * x) / norm;
  }
  return curve;
}

/**
 * Transparent C^1 master ceiling curve: exact unity (`y = x`) for `|x| <= 0.80`,
 * smoothly asymptoting to `±0.98` so <2 ms transients can never hard-clip at the DAC.
 */
function buildMasterCeilingCurve(): Float32Array<ArrayBuffer> {
  const N = 2049;
  const curve = new Float32Array(new ArrayBuffer(N * 4));
  for (let i = 0; i < N; i++) {
    const x = (i / (N - 1)) * 2 - 1;
    const ax = Math.abs(x);
    curve[i] = ax <= 0.80 ? x : Math.sign(x) * (0.80 + 0.18 * Math.tanh((ax - 0.80) / 0.18));
  }
  return curve;
}

/**
 * Synthesizes a tight, natural 0.68 s stereo studio-room impulse response
 * with sample-rate-invariant one-pole damping and tap scaling across 16..96 kHz.
 */
function buildStudioChamberIR(ctx: AudioContext): AudioBuffer {
  const sr = ctx.sampleRate && Number.isFinite(ctx.sampleRate) && ctx.sampleRate > 0 ? ctx.sampleRate : 48000;
  const dur = 0.68;
  const len = Math.max(64, Math.floor(sr * dur));
  const ir = ctx.createBuffer(2, len, sr);
  const left = ir.getChannelData(0);
  const right = ir.getChannelData(1);

  const earlyL: [number, number][] = [
    [0.011, 0.30],
    [0.019, -0.20],
    [0.029, 0.14],
    [0.042, 0.10],
  ];
  const earlyR: [number, number][] = [
    [0.014, 0.28],
    [0.022, -0.21],
    [0.033, 0.14],
    [0.046, 0.09],
  ];
  // Early discrete reflections carry sample-rate-independent impulse weight;
  // continuous diffuse tail scales by sqrt(48000 / sr) / (sr / 48000) -> 48000 / sr for constant convolved RMS
  const rateRatio = 48000 / sr;
  const tailScale = 0.22 * Math.sqrt(rateRatio);
  const hpAlpha = 1 - Math.pow(1 - 0.018, rateRatio);

  for (const [tSec, amp] of earlyL) {
    const idx = Math.floor(tSec * sr);
    if (idx < len) left[idx] += amp;
  }
  for (const [tSec, amp] of earlyR) {
    const idx = Math.floor(tSec * sr);
    if (idx < len) right[idx] += amp;
  }

  let seedL = 0x2468ace1;
  let seedR = 0x9e3779b9;
  let lpL = 0, lpR = 0;
  let hpL = 0, hpR = 0;
  const isNative48k = Math.abs(rateRatio - 1) < 1e-6;
  const invSr = 1 / sr;
  const startI = Math.floor(0.010 * sr);
  const envDec1 = Math.exp(-invSr / 0.18);
  const envDec2 = Math.exp(-invSr / 0.015);
  const dampDec = Math.exp(-1.8 * invSr);
  let e1 = Math.exp(-(startI * invSr) / 0.18);
  let e2 = Math.exp(-(startI * invSr) / 0.015);
  let dExp = Math.exp(-1.8 * startI * invSr);
  for (let i = startI; i < len; i++) {
    const env = e1 * (1 - e2);
    e1 *= envDec1;
    e2 *= envDec2;
    seedL = (Math.imul(seedL, 1664525) + 1013904223) | 0;
    seedR = (Math.imul(seedR, 22695477) + 1) | 0;
    const wL = seedL / 2147483648;
    const wR = seedR / 2147483648;
    const damp48 = 0.34 * dExp + 0.08;
    dExp *= dampDec;
    const damp = isNative48k ? damp48 : 1 - Math.pow(Math.max(1e-4, 1 - damp48), rateRatio);
    lpL += damp * (wL - lpL);
    lpR += damp * (wR - lpR);
    hpL += hpAlpha * (lpL - hpL);
    hpR += hpAlpha * (lpR - hpR);
    left[i] += (lpL - hpL) * env * tailScale;
    right[i] += (lpR - hpR) * env * tailScale;
  }

  return ir;
}

function disconnectLegacyGraphs(c: AudioContextWithWindGraph): void {
  for (const oldKey of [
    '__physboxWindWaveguideV5',
    '__physboxWindWaveguideV6',
    '__physboxWindWaveguideV7',
    '__physboxWindWaveguideV8',
    '__physboxWindWaveguideV9',
    '__physboxNativeWindV10',
    '__physboxNativeWindV11',
    '__physboxNativeWindV12',
    '__physboxNativeWindV13',
    '__physboxNativeWindV14',
    '__physboxNativeWindV15',
    '__physboxNativeWindV16',
    '__physboxNativeWindV17',
  ] as const) {
    const prev = c[oldKey];
    if (prev) {
      if ('slots' in prev && Array.isArray(prev.slots)) {
        for (const sl of prev.slots) {
          try { sl.osc?.stop(); } catch { /* ignore */ }
          try { sl.vibOsc?.stop(); } catch { /* ignore */ }
          try { sl.squelchOsc?.stop(); } catch { /* ignore */ }
        }
      }
      try { prev.keepAlive?.stop(); } catch { /* ignore */ }
      try { prev.keepAlive?.disconnect(); } catch { /* ignore */ }
      try { prev.noiseSource?.stop(); } catch { /* ignore */ }
      try { prev.noiseSource?.disconnect(); } catch { /* ignore */ }
      try { prev.processor?.disconnect(); } catch { /* ignore */ }
      try { prev.outGain?.disconnect(); } catch { /* ignore */ }
      try { prev.dryGain?.disconnect(); } catch { /* ignore */ }
      try { prev.wetGain?.disconnect(); } catch { /* ignore */ }
      try { prev.roomWetGain?.disconnect(); } catch { /* ignore */ }
      try { prev.masterGain?.disconnect(); } catch { /* ignore */ }
      delete c[oldKey];
    }
  }
}

function ensureNativeWindBank(ctx: AudioContext): NativeWindBankState | null {
  const c = ctx as AudioContextWithWindGraph;
  disconnectLegacyGraphs(c);
  if (c.__physboxNativeWindV18) return c.__physboxNativeWindV18;
  if (typeof ctx.createOscillator !== 'function' || typeof ctx.createWaveShaper !== 'function') {
    return null;
  }

  const softSatCurve = buildSoftSatCurve();
  const puffGateCurve = buildPuffGateCurve();
  const now = finiteOr(ctx.currentTime, 0);

  const masterGain = ctx.createGain();
  masterGain.gain.setValueAtTime(0.95, now);

  const presenceShelf = ctx.createBiquadFilter();
  presenceShelf.type = 'peaking';
  presenceShelf.frequency.setValueAtTime(clampAudioFreq(ctx, 1850), now);
  presenceShelf.Q.setValueAtTime(0.85, now);
  presenceShelf.gain.setValueAtTime(2.4, now);

  // Final post-limiter mute/suspend fader (transparent 1.0 during playback; ramps to 0 before AudioContext.suspend)
  const suspendGain = ctx.createGain();
  suspendGain.gain.setValueAtTime(1.0, now);
  suspendGain.connect(ctx.destination);

  // Transparent C^1 soft-ceiling waveshaper right after the compressor so <2 ms stick-slip / pluck
  // transients can never hard-clip past ±1.0 at the OS DAC (exact unity below 0.80).
  const masterCeiling = ctx.createWaveShaper();
  masterCeiling.curve = buildMasterCeilingCurve();
  masterCeiling.oversample = '2x';
  masterCeiling.connect(suspendGain);

  // Transparent safety limiter so rapid polyphonic marimba/glockenspiel/lyre strums never clip
  let outputTarget: AudioNode = masterCeiling;
  if (typeof ctx.createDynamicsCompressor === 'function') {
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.setValueAtTime(-3.0, now);
    limiter.knee.setValueAtTime(6.0, now);
    limiter.ratio.setValueAtTime(10.0, now);
    limiter.attack.setValueAtTime(0.002, now);
    limiter.release.setValueAtTime(0.12, now);
    limiter.connect(masterCeiling);
    outputTarget = limiter;
  }

  const reverbOn = useSoundStore.getState().reverbEnabled;
  const dryGain = ctx.createGain();
  dryGain.gain.setValueAtTime(reverbOn ? STUDIO_REVERB_DRY_ON : STUDIO_REVERB_DRY_OFF, now);
  const wetGain = ctx.createGain();
  wetGain.gain.setValueAtTime(reverbOn ? STUDIO_REVERB_WET_GAIN : 0, now);

  masterGain.connect(presenceShelf);
  presenceShelf.connect(dryGain);
  dryGain.connect(outputTarget);

  let convolver: ConvolverNode | null = null;
  if (typeof ctx.createConvolver === 'function' && typeof ctx.createBuffer === 'function') {
    convolver = ctx.createConvolver();
    convolver.normalize = false;
    convolver.buffer = buildStudioChamberIR(ctx);
    // 0.22 stereo cross-feed into studio room convolver (normalized by 1 / 1.22 so centered mono is unity!)
    // ensures hard-panned sources excite natural cross-ear room reflections while dryGain stays crisp stereo.
    if (
      typeof ctx.createChannelSplitter === 'function' &&
      typeof ctx.createChannelMerger === 'function'
    ) {
      try {
        const normMain = 1 / (1 + STUDIO_REVERB_CROSSFEED);
        const normCross = STUDIO_REVERB_CROSSFEED / (1 + STUDIO_REVERB_CROSSFEED);
        const splitter = ctx.createChannelSplitter(2);
        const merger = ctx.createChannelMerger(2);
        const gLL = ctx.createGain();
        const gRR = ctx.createGain();
        const gLR = ctx.createGain();
        const gRL = ctx.createGain();
        gLL.gain.setValueAtTime(normMain, now);
        gRR.gain.setValueAtTime(normMain, now);
        gLR.gain.setValueAtTime(normCross, now);
        gRL.gain.setValueAtTime(normCross, now);
        presenceShelf.connect(splitter);
        splitter.connect(gLL, 0);
        splitter.connect(gLR, 0);
        splitter.connect(gRR, 1);
        splitter.connect(gRL, 1);
        gLL.connect(merger, 0, 0);
        gRL.connect(merger, 0, 0);
        gRR.connect(merger, 0, 1);
        gLR.connect(merger, 0, 1);
        merger.connect(convolver);
      } catch {
        presenceShelf.connect(convolver);
      }
    } else {
      presenceShelf.connect(convolver);
    }
    convolver.connect(wetGain);
    wetGain.connect(outputTarget);
  }

  // Flat, zero-mean broadband white noise source so bowed rosin, cloth rustle (2.2..5.5 kHz),
  // and surface-roughness friction filters receive full-bandwidth sample-rate-invariant spectrum!
  let noiseSource: AudioBufferSourceNode | null = null;
  if (typeof ctx.createBuffer === 'function' && typeof ctx.createBufferSource === 'function') {
    const sr = ctx.sampleRate && Number.isFinite(ctx.sampleRate) && ctx.sampleRate > 0 ? ctx.sampleRate : 48000;
    const len = Math.max(256, Math.floor(sr * 2.5));
    const noiseBuf = ctx.createBuffer(1, len, sr);
    const ch = noiseBuf.getChannelData(0);
    let seed = 0x13579bdf;
    let mean = 0;
    for (let i = 0; i < len; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      const white = (seed / 2147483648) * 0.58;
      ch[i] = white;
      mean += white;
    }
    mean /= len;
    for (let i = 0; i < len; i++) {
      ch[i] -= mean;
    }
    noiseSource = ctx.createBufferSource();
    noiseSource.buffer = noiseBuf;
    noiseSource.loop = true;
    noiseSource.start(now);
  }

  const slots: NativeWindVoiceSlot[] = [];
  for (let i = 0; i < 6; i++) {
    const spatial = createSlotSpatialStage(ctx, masterGain);

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(clampAudioFreq(ctx, 261.63), now);

    const vibOsc = ctx.createOscillator();
    vibOsc.type = 'sine';
    vibOsc.frequency.setValueAtTime(5.0 + i * 0.2, now);

    const vibDepth = ctx.createGain();
    vibDepth.gain.setValueAtTime(0, now);
    vibOsc.connect(vibDepth);
    vibDepth.connect(osc.frequency);

    // Liquid / compliant formant-squelch modulator (cross-modulated by vibOsc for irregular bubbling!)
    const squelchOsc = ctx.createOscillator();
    squelchOsc.type = 'triangle';
    squelchOsc.frequency.setValueAtTime(12.0 + i * 1.3, now);
    const squelchFm = ctx.createGain();
    squelchFm.gain.setValueAtTime(3.2, now);
    vibOsc.connect(squelchFm);
    squelchFm.connect(squelchOsc.frequency);

    const squelchDepth = ctx.createGain();
    squelchDepth.gain.setValueAtTime(0, now);
    squelchOsc.connect(squelchDepth);

    const driveGain = ctx.createGain();
    driveGain.gain.setValueAtTime(0.75, now);

    const shaper = ctx.createWaveShaper();
    shaper.curve = softSatCurve;
    shaper.oversample = '4x';

    const bodyFormant = ctx.createBiquadFilter();
    bodyFormant.type = 'peaking';
    bodyFormant.frequency.setValueAtTime(clampAudioFreq(ctx, 850), now);
    bodyFormant.Q.setValueAtTime(1.2, now);
    bodyFormant.gain.setValueAtTime(4.0, now);

    const bellLowpass1 = ctx.createBiquadFilter();
    bellLowpass1.type = 'lowpass';
    bellLowpass1.frequency.setValueAtTime(clampAudioFreq(ctx, 1200), now);
    bellLowpass1.Q.setValueAtTime(0.95, now);

    const bellLowpass2 = ctx.createBiquadFilter();
    bellLowpass2.type = 'lowpass';
    bellLowpass2.frequency.setValueAtTime(clampAudioFreq(ctx, 1600), now);
    bellLowpass2.Q.setValueAtTime(0.707, now);

    const voiceGain = ctx.createGain();
    voiceGain.gain.setValueAtTime(0, now);

    // Dedicated sample-rate-invariant warm breath rolloff (~2.6 kHz) for wind air-leak noise
    const noiseLowpass = ctx.createBiquadFilter();
    noiseLowpass.type = 'lowpass';
    noiseLowpass.frequency.setValueAtTime(clampAudioFreq(ctx, 2600), now);
    noiseLowpass.Q.setValueAtTime(0.707, now);

    const noiseFilter = ctx.createBiquadFilter();
    noiseFilter.type = 'bandpass';
    noiseFilter.frequency.setValueAtTime(clampAudioFreq(ctx, 1100), now);
    noiseFilter.Q.setValueAtTime(1.1, now);

    const noiseGain = ctx.createGain();
    noiseGain.gain.setValueAtTime(0, now);

    // Synchronized per-cycle air-puff modulator (half-wave pulse rectifier on osc -> noiseGain.gain)
    const puffRectifier = ctx.createWaveShaper();
    puffRectifier.curve = puffGateCurve;
    const puffDepth = ctx.createGain();
    puffDepth.gain.setValueAtTime(0, now);
    osc.connect(puffRectifier);
    puffRectifier.connect(puffDepth);
    puffDepth.connect(noiseGain.gain);

    squelchDepth.connect(bodyFormant.frequency);
    squelchDepth.connect(bellLowpass1.frequency);

    osc.connect(driveGain);
    driveGain.connect(shaper);
    const dryBoreGain = ctx.createGain();
    dryBoreGain.gain.setValueAtTime(1.0, now);

    const wetBodyIrGain = ctx.createGain();
    wetBodyIrGain.gain.setValueAtTime(0, now);

    const oscPathGain = ctx.createGain();
    oscPathGain.gain.setValueAtTime(1.0, now);

    const wgGain = ctx.createGain();
    wgGain.gain.setValueAtTime(0.0, now);

    shaper.connect(bodyFormant);
    bodyFormant.connect(bellLowpass1);
    bellLowpass1.connect(oscPathGain);
    oscPathGain.connect(bellLowpass2);
    wgGain.connect(bellLowpass2);
    bellLowpass2.connect(dryBoreGain);
    dryBoreGain.connect(voiceGain);
    wetBodyIrGain.connect(voiceGain);
    voiceGain.connect(spatial.input);

    if (noiseSource) {
      noiseSource.connect(noiseLowpass);
      noiseLowpass.connect(noiseFilter);
      noiseFilter.connect(noiseGain);
      noiseGain.connect(spatial.input);
    }

    osc.start(now);
    vibOsc.start(now);
    squelchOsc.start(now);

    slots.push({
      id: '',
      wasActive: false,
      wgActive: false,
      lastPitchHz: 261.63,
      lastWaveSig: '',
      lastIrSig: '',
      lastBoreMode: 'kl_ladder',
      lastReflIr: null,
      osc,
      oscPathGain,
      wgGain,
      workletNode: null,
      vibOsc,
      vibDepth,
      squelchOsc,
      squelchDepth,
      driveGain,
      shaper,
      bodyFormant,
      bellLowpass1,
      bellLowpass2,
      bodyConvolver: null,
      wetBodyIrGain,
      dryBoreGain,
      voiceGain,
      noiseLowpass,
      noiseFilter,
      noiseGain,
      puffDepth,
      spatial,
    });
  }

  const bank: NativeWindBankState = {
    masterGain,
    suspendGain,
    busSuspended: false,
    presenceShelf,
    dryGain,
    wetGain,
    convolver,
    noiseSource,
    slots,
    workletState: 'idle',
    softSatCurve,
  };
  c.__physboxNativeWindV18 = bank;

  // Asynchronously upgrade musical wind/brass slots to the 1D Kelly-Lochbaum bore waveguide AudioWorklet
  // when running in a browser context that supports `AudioWorklet`. Falls back seamlessly to `NativeWindV18`.
  if (
    typeof ctx.audioWorklet?.addModule === 'function' &&
    typeof AudioWorkletNode === 'function'
  ) {
    bank.workletState = 'loading';
    void ctx.audioWorklet
      .addModule('/windBoreProcessor.js')
      .then(() => {
        for (const slot of bank.slots) {
          try {
            const node = new AudioWorkletNode(ctx, 'physbox-wind-bore', {
              numberOfInputs: 0,
              numberOfOutputs: 1,
              outputChannelCount: [1],
            });
            node.connect(slot.wgGain);
            slot.workletNode = node;
          } catch {
            slot.workletNode = null;
          }
        }
        bank.workletState = bank.slots.some((s) => s.workletNode !== null)
          ? 'ready'
          : 'failed';
      })
      .catch(() => {
        bank.workletState = 'failed';
      });
  } else {
    bank.workletState = 'failed';
  }

  return bank;
}

export function getOrInitModalWorklet(ctx: AudioContext): GainNode | null {
  const master = ensureNativeWindBank(ctx)?.masterGain ?? null;
  if (typeof ctx.audioWorklet?.addModule === 'function' && typeof AudioWorkletNode === 'function') {
    ensureNativePluckedBank(ctx);
  }
  return master;
}

/** Shared studio-chamber output bus (presence + 0.68 s room convolver + safety limiter) for ALL acoustic instruments. */
export function getSharedAcousticOutputBus(ctx: AudioContext): AudioNode {
  return ensureNativeWindBank(ctx)?.masterGain ?? ctx.destination;
}

/** Final post-reverb, post-limiter stereo output node (immediately before `ctx.destination`) for lossless live WAV capture. */
export function getSharedAcousticCaptureNode(ctx: AudioContext): AudioNode | null {
  return ensureNativeWindBank(ctx)?.suspendGain ?? null;
}

/** Smoothly fades the post-reverb/post-limiter bus before AudioContext.suspend() or after resume(). */
export function setSharedBusSuspended(
  ctx: AudioContext | null,
  suspended: boolean,
  fadeSec = 0.025,
): void {
  if (!ctx) return;
  const c = ctx as AudioContextWithWindGraph;
  const bank = c.__physboxNativeWindV18;
  if (!bank || bank.busSuspended === suspended) return;
  bank.busSuspended = suspended;
  const now = finiteOr(ctx.currentTime, 0);
  cancelParamHold(bank.suspendGain.gain, now);
  const target = suspended ? 0 : 1.0;
  const tau = Math.max(0.004, fadeSec * 0.32);
  if (typeof bank.suspendGain.gain.setTargetAtTime === 'function') {
    bank.suspendGain.gain.setTargetAtTime(target, now, tau);
  } else {
    bank.suspendGain.gain.setValueAtTime(target, now);
  }
}

/** Smoothly toggles the 0.68 s stereo studio-room convolver wet send on the master bus without touching 3D body FIRs. */
export function setStudioReverbEnabled(ctx: AudioContext | null, enabled: boolean): void {
  if (!ctx) return;
  const c = ctx as AudioContextWithWindGraph;
  const bank = c.__physboxNativeWindV18;
  if (!bank) return;
  const now = finiteOr(ctx.currentTime, 0);
  cancelParamHold(bank.wetGain.gain, now);
  bank.wetGain.gain.setTargetAtTime(enabled ? STUDIO_REVERB_WET_GAIN : 0, now, 0.018);
  cancelParamHold(bank.dryGain.gain, now);
  bank.dryGain.gain.setTargetAtTime(enabled ? STUDIO_REVERB_DRY_ON : STUDIO_REVERB_DRY_OFF, now, 0.018);
}

export function postWorkletStrike(_ctx: AudioContext, _payload: WorkletStrikePayload): boolean {
  return false;
}

export function postWorkletWindUpdate(ctx: AudioContext, voices: WorkletWindVoicePayload[]): void {
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }
  const bank = ensureNativeWindBank(ctx);
  if (!bank) return;

  const now = finiteOr(ctx.currentTime, 0);
  let usedMask = 0;

  // Solve & filter ONLY active wind voices first so idle pipes (breathKPa = 0) never starve active ones!
  const activeEntries: { v: WorkletWindVoicePayload; solved: ReturnType<typeof solvePlayableWindVoice> }[] = [];
  for (let i = 0; i < voices.length; i++) {
    const v = voices[i];
    if (!v) continue;
    const solved = solvePlayableWindVoice(
      v,
      safeClamp(v.breathKPa, 0, 0, 25),
      safeClamp(v.embouchureHz, 220, 15, 4500),
    );
    if (solved.active && finiteOr(solved.amplitude, 0) > 0.0005) {
      activeEntries.push({ v, solved });
    }
  }
  if (activeEntries.length > bank.slots.length) {
    activeEntries.sort((a, b) => finiteOr(b.solved.amplitude, 0) - finiteOr(a.solved.amplitude, 0));
    activeEntries.length = bank.slots.length;
  }

  for (let eIdx = 0; eIdx < activeEntries.length; eIdx++) {
    const { v, solved } = activeEntries[eIdx];
    let idx = -1;
    for (let i = 0; i < bank.slots.length; i++) {
      if ((usedMask & (1 << i)) === 0 && bank.slots[i].id === v.id) { idx = i; break; }
    }
    if (idx === -1) {
      for (let i = 0; i < bank.slots.length; i++) {
        if ((usedMask & (1 << i)) === 0 && !bank.slots[i].wasActive) { idx = i; break; }
      }
    }
    if (idx === -1) {
      for (let i = 0; i < bank.slots.length; i++) {
        if ((usedMask & (1 << i)) === 0) { idx = i; break; }
      }
    }
    if (idx === -1) continue;
    usedMask |= 1 << idx;

    const slot = bank.slots[idx];
    const isNewId = slot.id !== v.id;
    slot.id = v.id;

    // Update band-limited C++ PeriodicWave from TMM harmonic weights H_1..H_N whenever bore spectrum changes!
    const hw = Array.isArray(solved.harmonicWeights) ? solved.harmonicWeights : [];
    const coh = safeClamp(solved.phaseCoherence, 0, 0, 1);
    const waveSig = buildHarmonicWaveSig(`w${Math.round(coh * 20)}`, hw, 10, 25);
    const isFreshAttack = !slot.wasActive || isNewId;
    if ((isFreshAttack || slot.lastWaveSig !== waveSig) && hw.length > 0) {
      let wave = getCachedPeriodicWave(ctx, waveSig);
      if (!wave) {
        const nHarm = hw.length + 1;
        const real = new Float32Array(new ArrayBuffer(nHarm * 4));
        const imag = new Float32Array(new ArrayBuffer(nHarm * 4));
        for (let h = 0; h < hw.length; h++) {
          const amp = safeClamp(hw[h], 0, -4, 4);
          const dispPhase = (h + 1) * 0.35;
          const rosenPhase = -1.12 + (h + 1) * 0.085;
          real[h + 1] = amp * ((1 - coh) * Math.sin(dispPhase) + coh * Math.cos(rosenPhase));
          imag[h + 1] = amp * ((1 - coh) * Math.cos(dispPhase) + coh * Math.sin(rosenPhase));
        }
        wave = safePeriodicWave(ctx, real, imag) ?? undefined;
        if (wave) setCachedPeriodicWave(ctx, waveSig, wave);
      }
      if (wave) {
        slot.osc.setPeriodicWave(wave);
        slot.lastWaveSig = waveSig;
      }
    }

    const pitchHz = clampAudioFreq(ctx, solved.pitchHz, 261.63, 18);
    const formantHz = clampAudioFreq(ctx, solved.formantHz, 850, 60);
    const bellLp1Hz = clampAudioFreq(ctx, solved.bellLowpassHz, 1200, 80);
    const bellLp2Hz = clampAudioFreq(ctx, bellLp1Hz * 1.38, 1650, 100);
    slot.lastPitchHz = pitchHz;

    let warmStartHz = bellLp1Hz;
    if (isFreshAttack) {
      cancelParamHold(slot.osc.frequency, now);
      slot.osc.frequency.setValueAtTime(pitchHz, now);
      warmStartHz = clampAudioFreq(
        ctx,
        coh > 0.2 ? Math.max(260, bellLp1Hz * 0.55) : Math.max(420, pitchHz * 1.45),
        420,
        80,
      );
      cancelParamHold(slot.bellLowpass1.frequency, now);
      slot.bellLowpass1.frequency.setValueAtTime(warmStartHz, now);
      cancelParamHold(slot.bellLowpass2.frequency, now);
      slot.bellLowpass2.frequency.setValueAtTime(clampAudioFreq(ctx, warmStartHz * 1.35, 580, 100), now);
    } else {
      slot.osc.frequency.setTargetAtTime(pitchHz, now, 0.008);
    }

    const boreMode: 'kl_ladder' | 'reflection' =
      v.boreMode === 'reflection' && (v.reflectionIr?.length ?? 0) >= 16
        ? 'reflection'
        : 'kl_ladder';

    const useWindWg =
      bank.workletState === 'ready' &&
      slot.workletNode !== null &&
      v.exciter !== 'flap_valve' &&
      coh <= 0.2 &&
      ((v.cellCount ?? 0) >= 6 || boreMode === 'reflection');

    const effBellLp2Hz = useWindWg
      ? clampAudioFreq(ctx, Math.max(bellLp2Hz * 2.5, 9500), 9500, 100)
      : bellLp2Hz;

    slot.driveGain.gain.setTargetAtTime(0.65 + 0.45 * safeClamp(solved.drive, 0.5, 0, 2.5), now, 0.016);
    slot.bodyFormant.frequency.setTargetAtTime(formantHz, now, 0.014);
    slot.bodyFormant.gain.setTargetAtTime(safeClamp(solved.formantGainDb, 4.0, -24, 24), now, 0.014);
    slot.bodyFormant.Q.setTargetAtTime(safeClamp(solved.formantQ, 1.2, 0.15, 24), now, 0.014);
    slot.bellLowpass1.frequency.setTargetAtTime(bellLp1Hz, now, 0.016);
    slot.bellLowpass1.Q.setTargetAtTime(safeClamp(solved.bellQ, 0.95, 0.15, 18), now, 0.016);
    slot.bellLowpass2.frequency.setTargetAtTime(effBellLp2Hz, now, 0.018);

    if (useWindWg && slot.workletNode) {
      // Match NativeWindV18's normalized PeriodicWave + +4 dB bodyFormant bus level
      const wgLevel = v.exciter === 'reed' || v.exciter === 'double_reed' ? 2.1 : 1.85;
      cancelParamHold(slot.oscPathGain.gain, now);
      cancelParamHold(slot.wgGain.gain, now);
      if (isFreshAttack) {
        slot.oscPathGain.gain.setValueAtTime(0, now);
        slot.wgGain.gain.setValueAtTime(wgLevel, now);
      } else {
        slot.oscPathGain.gain.setTargetAtTime(0, now, 0.014);
        slot.wgGain.gain.setTargetAtTime(wgLevel, now, 0.014);
      }
      slot.wgActive = true;
      const sendReflIr =
        boreMode === 'reflection' &&
        (isFreshAttack || slot.lastBoreMode !== boreMode || slot.lastReflIr !== (v.reflectionIr ?? null));
      slot.lastBoreMode = boreMode;
      slot.lastReflIr = boreMode === 'reflection' ? (v.reflectionIr ?? null) : null;
      slot.workletNode.port.postMessage({
        type: 'UPDATE',
        exciter: v.exciter,
        breathKPa: v.breathKPa,
        embouchureHz: v.embouchureHz,
        bellCutoffHz: v.bellCutoffHz,
        muteFactor: v.muteFactor ?? 0,
        breachFactor: v.breachFactor ?? 0,
        mouthRadiusM: v.mouthRadiusM ?? 0.008,
        bellRadiusM: v.bellRadiusM ?? 0.035,
        cellCount: v.cellCount ?? 32,
        exactCells: v.exactCells ?? v.cellCount ?? 32,
        sampleRate: 48000,
        junctionK: v.junctionK ?? [],
        shunts: v.shunts ?? [],
        boreMode,
        brassiness: safeClamp(v.brassiness, 0, 0, 1),
        ...(v.toneholeCutoffHz !== undefined ? { toneholeCutoffHz: v.toneholeCutoffHz } : {}),
        ...(v.reedFormantQ !== undefined ? { reedFormantQ: v.reedFormantQ } : {}),
        ...(v.shuntRadScale !== undefined ? { shuntRadScale: v.shuntRadScale } : {}),
        ...(v.reedCutoffHz !== undefined ? { reedCutoffHz: v.reedCutoffHz } : {}),
        ...(v.reedAirScale !== undefined ? { reedAirScale: v.reedAirScale } : {}),
        ...(v.mouthpieceCupHz !== undefined ? { mouthpieceCupHz: v.mouthpieceCupHz } : {}),
        ...(v.lipQ !== undefined ? { lipQ: v.lipQ } : {}),
        ...(v.labiumLengthM !== undefined ? { labiumLengthM: v.labiumLengthM } : {}),
        ...(v.vibratoRateHz !== undefined ? { vibratoRateHz: safeClamp(v.vibratoRateHz, 5.05, 0.5, 10) } : {}),
        ...(v.vibratoDepth !== undefined ? { vibratoDepth: safeClamp(v.vibratoDepth, 0.014, 0, 0.06) } : {}),
        ...(v.reedStiffness !== undefined ? { reedStiffness: safeClamp(v.reedStiffness, 1.0, 0.5, 2.0) } : {}),
        ...(v.breathSmoothingMs !== undefined ? { breathSmoothingMs: safeClamp(v.breathSmoothingMs, 14, 3, 60) } : {}),
        ...(v.freeReedBendCents !== undefined ? { freeReedBendCents: safeClamp(v.freeReedBendCents, 120, 0, 300) } : {}),
        ...(v.doubleReedNasality !== undefined ? { doubleReedNasality: safeClamp(v.doubleReedNasality, 1.0, 0.3, 2.0) } : {}),
        ...(sendReflIr && v.reflectionIr ? { reflectionIr: v.reflectionIr } : {}),
        ...(v.characteristicImpedanceZ0 !== undefined ? { characteristicImpedanceZ0: v.characteristicImpedanceZ0 } : {}),
        isFresh: isFreshAttack,
      });
    } else {
      if (slot.wgActive && slot.workletNode) {
        slot.wgActive = false;
        slot.workletNode.port.postMessage({ type: 'RELEASE' });
      }
      cancelParamHold(slot.oscPathGain.gain, now);
      cancelParamHold(slot.wgGain.gain, now);
      if (isFreshAttack) {
        slot.oscPathGain.gain.setValueAtTime(1.0, now);
        slot.wgGain.gain.setValueAtTime(0, now);
      } else {
        slot.oscPathGain.gain.setTargetAtTime(1.0, now, 0.014);
        slot.wgGain.gain.setTargetAtTime(0, now, 0.014);
      }
    }

    const amp = safeClamp(solved.amplitude, 0, 0, 1.5);
    slot.voiceGain.gain.setTargetAtTime(amp, now, 0.011);

    const breach = safeClamp(v.breachFactor, 0, 0, 1.5);
    const rawNoiseCenter = coh > 0.2
      ? Math.max(480, Math.min(1800, formantHz * (0.95 + 0.35 * breach)))
      : Math.min(3200, pitchHz * (2.3 + breach * 1.4));
    slot.noiseFilter.frequency.setTargetAtTime(clampAudioFreq(ctx, rawNoiseCenter, 1100, 80), now, 0.016);
    slot.noiseFilter.Q.setTargetAtTime(safeClamp((coh > 0.2 ? 1.8 : 1.1) + breach * 0.8, 1.2, 0.2, 18), now, 0.016);
    slot.puffDepth.gain.setTargetAtTime(safeClamp(solved.puffGateDepth, 0, 0, 1.5), now, 0.010);

    const noiseGainVal = safeClamp(solved.noiseGain, 0, 0, 0.8);
    if (isFreshAttack && v.exciter === 'brass_lip' && coh <= 0.2) {
      cancelParamHold(slot.noiseGain.gain, now);
      slot.noiseGain.gain.setValueAtTime(Math.max(noiseGainVal, amp * 0.08), now);
      slot.noiseGain.gain.setTargetAtTime(noiseGainVal, now + 0.014, 0.016);
    } else {
      cancelParamHold(slot.noiseGain.gain, now);
      slot.noiseGain.gain.setTargetAtTime(noiseGainVal, now, 0.012);
    }

    const vibRate = safeClamp(solved.flutterHz, 5.0 + idx * 0.2, 0.2, 35);
    const vibFrac = safeClamp(solved.flutterFrac, 0.0024 * Math.min(1, amp * 4), 0, 0.12);
    slot.vibOsc.frequency.setTargetAtTime(vibRate, now, 0.025);
    slot.vibDepth.gain.setTargetAtTime(pitchHz * vibFrac, now, 0.025);

    const squelchRate = safeClamp(solved.squelchRateHz, 12.0, 5.0, 48.0);
    // Floor & Nyquist headroom guard: keep a-rate squelch sweep strictly within (0, nyquistSafe] for both target filters
    const nyquistSafe = getNyquistSafe(ctx);
    const minWindFilterHz = isFreshAttack
      ? Math.min(formantHz, bellLp1Hz, warmStartHz)
      : Math.min(formantHz, bellLp1Hz);
    const maxWindFilterHz = isFreshAttack
      ? Math.max(formantHz, bellLp1Hz, warmStartHz)
      : Math.max(formantHz, bellLp1Hz);
    const maxSafeSquelch = Math.min(
      0.42 * minWindFilterHz,
      Math.max(0, nyquistSafe - maxWindFilterHz),
    );
    const safeSquelchSweep = safeClamp(solved.squelchSweepHz, 0, 0, maxSafeSquelch);
    slot.squelchOsc.frequency.setTargetAtTime(squelchRate, now, 0.025);
    if (isFreshAttack) {
      cancelParamHold(slot.squelchDepth.gain, now);
      slot.squelchDepth.gain.setValueAtTime(safeSquelchSweep, now);
    } else {
      slot.squelchDepth.gain.setTargetAtTime(safeSquelchSweep, now, 0.020);
    }

    // Hot-swap simulated 3D Vibro-Acoustic Impulse Response — and cleanly disconnect when `!wantIr`!
    const wantIr = !!(v.bodyIr && v.bodyIr.length > 0 && v.bodyIrSig);
    if (!wantIr && slot.bodyConvolver) {
      try { slot.bellLowpass2.disconnect(slot.bodyConvolver); } catch { /* ignore */ }
      try { slot.bodyConvolver.disconnect(); } catch { /* ignore */ }
      slot.bodyConvolver = null;
      slot.lastIrSig = '';
    } else if (wantIr && v.bodyIr && v.bodyIrSig && slot.lastIrSig !== v.bodyIrSig) {
      if (slot.bodyConvolver) {
        try { slot.bellLowpass2.disconnect(slot.bodyConvolver); } catch { /* ignore */ }
        try { slot.bodyConvolver.disconnect(); } catch { /* ignore */ }
      }
      const nextConv = createResampledConvolver(ctx, v.bodyIr, 48000, v.bodyIrRight ?? null);
      slot.bodyConvolver = nextConv;
      if (nextConv) {
        slot.bellLowpass2.connect(nextConv);
        nextConv.connect(slot.wetBodyIrGain);
        slot.lastIrSig = v.bodyIrSig;
      } else {
        slot.lastIrSig = '';
      }
    }

    if (wantIr && slot.bodyConvolver) {
      slot.dryBoreGain.gain.setTargetAtTime(0.82, now, 0.015);
      slot.wetBodyIrGain.gain.setTargetAtTime(0.55, now, 0.015);
    } else {
      slot.dryBoreGain.gain.setTargetAtTime(1.0, now, 0.015);
      slot.wetBodyIrGain.gain.setTargetAtTime(0, now, 0.015);
    }

    slot.spatial.apply(
      { pan: v.pan, distanceGain: v.distanceGain, airLowpassHz: v.airLowpassHz, itdSec: v.itdSec },
      now,
      isFreshAttack,
    );
    slot.wasActive = true;
  }

  for (let i = 0; i < bank.slots.length; i++) {
    if ((usedMask & (1 << i)) === 0) {
      const slot = bank.slots[i];
      if (slot.wasActive) {
        if (slot.workletNode) {
          slot.wgActive = false;
          slot.workletNode.port.postMessage({ type: 'RELEASE' });
        }
        const tuckHz = clampAudioFreq(ctx, Math.max(320, slot.lastPitchHz * 1.35), 400, 80);
        slot.bellLowpass1.frequency.setTargetAtTime(tuckHz, now, 0.010);
        slot.bellLowpass2.frequency.setTargetAtTime(clampAudioFreq(ctx, tuckHz * 1.25, 500, 100), now, 0.010);
        slot.driveGain.gain.setTargetAtTime(0.45, now, 0.010);
        slot.voiceGain.gain.setTargetAtTime(0, now, 0.010);
        cancelParamHold(slot.noiseGain.gain, now);
        slot.noiseGain.gain.setTargetAtTime(0, now, 0.008);
        slot.puffDepth.gain.setTargetAtTime(0, now, 0.008);
        slot.vibDepth.gain.setTargetAtTime(0, now, 0.012);
        // Decay squelchDepth faster (5 ms) than bellLowpass1 (10 ms) so cutoff never underflows during release tuck
        slot.squelchDepth.gain.setTargetAtTime(0, now, 0.005);
        slot.wasActive = false;
      }
    }
  }
}

export function postWorkletWindSilence(ctx: AudioContext | null): void {
  if (!ctx) return;
  const c = ctx as AudioContextWithWindGraph;
  disconnectLegacyGraphs(c);
  const bank = c.__physboxNativeWindV18;
  if (!bank) return;
  const now = finiteOr(ctx.currentTime, 0);
  for (const slot of bank.slots) {
    if (slot.workletNode) {
      slot.wgActive = false;
      slot.lastReflIr = null;
      slot.workletNode.port.postMessage({ type: 'SILENCE' });
    }
    cancelParamHold(slot.wgGain.gain, now);
    slot.wgGain.gain.setValueAtTime(0, now);
    cancelParamHold(slot.voiceGain.gain, now);
    slot.voiceGain.gain.setValueAtTime(0, now);
    cancelParamHold(slot.noiseGain.gain, now);
    slot.noiseGain.gain.setTargetAtTime(0, now, 0.009);
    cancelParamHold(slot.puffDepth.gain, now);
    slot.puffDepth.gain.setTargetAtTime(0, now, 0.009);
    cancelParamHold(slot.vibDepth.gain, now);
    slot.vibDepth.gain.setTargetAtTime(0, now, 0.010);
    cancelParamHold(slot.squelchDepth.gain, now);
    slot.squelchDepth.gain.setTargetAtTime(0, now, 0.005);
    slot.wasActive = false;
  }
}

function ensureNativeBowedBank(ctx: AudioContext): NativeBowedBankState | null {
  const c = ctx as AudioContextWithWindGraph;
  for (const oldBowedKey of [
    '__physboxNativeBowedV1',
    '__physboxNativeBowedV2',
    '__physboxNativeBowedV3',
    '__physboxNativeBowedV4',
    '__physboxNativeBowedV5',
    '__physboxNativeBowedV6',
  ] as const) {
    const prevBowed = c[oldBowedKey];
    if (prevBowed) {
      for (const oldSlot of prevBowed.slots) {
        try { oldSlot.voiceGain.disconnect(); } catch { /* ignore */ }
        try { oldSlot.rosinGain?.disconnect(); } catch { /* ignore */ }
        try { (oldSlot as { bodyConvolver?: ConvolverNode | null }).bodyConvolver?.disconnect(); } catch { /* ignore */ }
        try { oldSlot.osc?.stop(); } catch { /* ignore */ }
        try { (oldSlot as { osc2?: OscillatorNode }).osc2?.stop(); } catch { /* ignore */ }
        try { (oldSlot as { osc3?: OscillatorNode }).osc3?.stop(); } catch { /* ignore */ }
        try { (oldSlot as { vibOsc?: OscillatorNode }).vibOsc?.stop(); } catch { /* ignore */ }
      }
      delete c[oldBowedKey];
    }
  }
  if (c.__physboxNativeBowedV7) {
    lastBowedAudioCtx = ctx;
    ensureBowedHotSwapSubscription();
    return c.__physboxNativeBowedV7;
  }
  const windBank = ensureNativeWindBank(ctx);
  if (!windBank) return null;

  const sharedBus = getSharedAcousticOutputBus(ctx);
  const now = finiteOr(ctx.currentTime, 0);
  const slots: NativeBowedVoiceSlot[] = [];

  // 6 slots so a 4-string cello + legato sympathetic tails / double-stops never steal releasing strings!
  for (let i = 0; i < 6; i++) {
    const spatial = createSlotSpatialStage(ctx, sharedBus);

    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(clampAudioFreq(ctx, 98.0), now);

    const osc2 = ctx.createOscillator();
    osc2.type = 'sawtooth';
    osc2.frequency.setValueAtTime(clampAudioFreq(ctx, 98.0), now);
    osc2.detune.setValueAtTime(-3.6, now);

    const osc3 = ctx.createOscillator();
    osc3.type = 'sawtooth';
    osc3.frequency.setValueAtTime(clampAudioFreq(ctx, 98.0), now);
    osc3.detune.setValueAtTime(4.1, now);

    const g1 = ctx.createGain();
    g1.gain.setValueAtTime(0.68, now);
    const g2 = ctx.createGain();
    g2.gain.setValueAtTime(0.28, now);
    const g3 = ctx.createGain();
    g3.gain.setValueAtTime(0.26, now);

    const oscMixGain = ctx.createGain();
    oscMixGain.gain.setValueAtTime(1.0, now);

    const wgGain = ctx.createGain();
    wgGain.gain.setValueAtTime(0.0, now);

    const mixGain = ctx.createGain();
    mixGain.gain.setValueAtTime(0.88, now);

    // Expressive left-hand vibrato (~5.15 Hz)
    const vibOsc = ctx.createOscillator();
    vibOsc.type = 'sine';
    vibOsc.frequency.setValueAtTime(5.12 + i * 0.13, now);

    const vibDepth = ctx.createGain();
    vibDepth.gain.setValueAtTime(0, now);
    vibOsc.connect(vibDepth);
    vibDepth.connect(osc.frequency);
    vibDepth.connect(osc2.frequency);
    vibDepth.connect(osc3.frequency);

    // Schumacher stochastic rosin stick-slip flyback jitter (~15-36 Hz band-limited noise -> ±4.5 cents)
    const jitterLp1 = ctx.createBiquadFilter();
    jitterLp1.type = 'lowpass';
    jitterLp1.frequency.setValueAtTime(clampAudioFreq(ctx, 30 + i * 4, 30, 10), now);
    jitterLp1.Q.setValueAtTime(0.85, now);
    const jitterDepth1 = ctx.createGain();
    jitterDepth1.gain.setValueAtTime(4.2, now);

    const jitterLp2 = ctx.createBiquadFilter();
    jitterLp2.type = 'bandpass';
    jitterLp2.frequency.setValueAtTime(clampAudioFreq(ctx, 21 + i * 3, 21, 10), now);
    jitterLp2.Q.setValueAtTime(1.1, now);
    const jitterDepth2 = ctx.createGain();
    jitterDepth2.gain.setValueAtTime(5.8, now);

    if (windBank.noiseSource) {
      windBank.noiseSource.connect(jitterLp1);
      jitterLp1.connect(jitterDepth1);
      jitterDepth1.connect(osc.detune);

      windBank.noiseSource.connect(jitterLp2);
      jitterLp2.connect(jitterDepth2);
      jitterDepth2.connect(osc2.detune);
    }

    const wetBodyGain = ctx.createGain();
    wetBodyGain.gain.setValueAtTime(0, now);

    const dryWireGain = ctx.createGain();
    dryWireGain.gain.setValueAtTime(1.0, now);

    // Smooth Bessel viscoelastic string/radiation rolloff (Q = 0.52, zero resonant filter peak!)
    const bowLowpass = ctx.createBiquadFilter();
    bowLowpass.type = 'lowpass';
    bowLowpass.frequency.setValueAtTime(clampAudioFreq(ctx, 2600), now);
    bowLowpass.Q.setValueAtTime(0.52, now);

    const voiceGain = ctx.createGain();
    voiceGain.gain.setValueAtTime(0, now);

    const rosinFilter = ctx.createBiquadFilter();
    rosinFilter.type = 'bandpass';
    rosinFilter.frequency.setValueAtTime(clampAudioFreq(ctx, 2000), now);
    rosinFilter.Q.setValueAtTime(1.3, now);

    const rosinGain = ctx.createGain();
    rosinGain.gain.setValueAtTime(0, now);

    osc.connect(g1);
    osc2.connect(g2);
    osc3.connect(g3);
    g1.connect(oscMixGain);
    g2.connect(oscMixGain);
    g3.connect(oscMixGain);
    oscMixGain.connect(mixGain);
    wgGain.connect(mixGain);

    mixGain.connect(dryWireGain);
    dryWireGain.connect(bowLowpass);
    wetBodyGain.connect(bowLowpass);

    bowLowpass.connect(voiceGain);
    voiceGain.connect(spatial.input);

    if (windBank.noiseSource) {
      windBank.noiseSource.connect(rosinFilter);
      rosinFilter.connect(rosinGain);
      rosinGain.connect(bowLowpass);
    }

    osc.start(now);
    osc2.start(now);
    osc3.start(now);
    vibOsc.start(now);

    slots.push({
      id: '',
      wasActive: false,
      activeSinceTime: 0,
      releaseUntilTime: 0,
      lastPitchHz: 98.0,
      lastAmplitude: 0,
      lastWaveSig: '',
      lastIrSig: '',
      lastBoreMode: 'kl_ladder',
      lastReflIr: null,
      osc,
      osc2,
      osc3,
      oscMixGain,
      wgGain,
      workletNode: null,
      mixGain,
      vibOsc,
      vibDepth,
      jitterDepth1,
      jitterDepth2,
      bodyConvolver: null,
      wetBodyGain,
      dryWireGain,
      bowLowpass,
      voiceGain,
      rosinFilter,
      rosinGain,
      spatial,
    });
  }

  const bowedBank: NativeBowedBankState = { slots, workletState: 'idle' };
  c.__physboxNativeBowedV7 = bowedBank;
  lastBowedAudioCtx = ctx;
  ensureBowedHotSwapSubscription();

  // Asynchronously upgrade bowed slots to the 2x-oversampled MSW digital waveguide AudioWorklet
  // when running in a browser context that supports `AudioWorklet`. Falls back seamlessly to the
  // native PeriodicWave triad while loading or in headless/Vitest contexts.
  if (
    typeof ctx.audioWorklet?.addModule === 'function' &&
    typeof AudioWorkletNode === 'function'
  ) {
    bowedBank.workletState = 'loading';
    void ensureStringWaveguideModule(ctx).then((ok) => {
      if (!ok) {
        bowedBank.workletState = 'failed';
        return;
      }
      for (const slot of bowedBank.slots) {
        try {
          const node = new AudioWorkletNode(ctx, 'physbox-bowed-string', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [1],
          });
          node.connect(slot.wgGain);
          slot.workletNode = node;
        } catch {
          slot.workletNode = null;
        }
      }
      bowedBank.workletState = bowedBank.slots.some((s) => s.workletNode !== null)
        ? 'ready'
        : 'failed';
    });
  } else {
    bowedBank.workletState = 'failed';
  }

  return bowedBank;
}

let lastBowedAudioCtx: AudioContext | null = null;
let bowedHotSwapSubscribed = false;

function ensureBowedHotSwapSubscription(): void {
  if (bowedHotSwapSubscribed) return;
  bowedHotSwapSubscribed = true;
  subscribeCoupledSoundboxIrHotSwap((ev) => {
    const irLeft = ev.vibroIr.irLeft ?? ev.vibroIr.ir;
    if (!irLeft || irLeft.length === 0 || !ev.vibroIr.signature) return;
    hotSwapActiveBowedBodyIr(ev.stringNodeId, irLeft, ev.vibroIr.signature, ev.vibroIr.irRight ?? null, null, ev.bridgeAdmittance, ev.resonatorNodeId);
    hotSwapActivePluckedBodyIr(ev.stringNodeId, irLeft, ev.vibroIr.signature, ev.vibroIr.irRight ?? null, null, ev.bridgeAdmittance, ev.resonatorNodeId);
  });
}

/**
 * Live hot-swap of an active bowed-string slot's 3D body FIR ConvolverNode
 * when a background WebGPU orthotropic stereo IR bake completes.
 */
export function hotSwapActiveBowedBodyIr(
  stringNodeId: string,
  bodyIr: Float32Array,
  bodyIrSig: string,
  bodyIrRight?: Float32Array | null,
  ctx?: AudioContext | null,
  bridgeAdmittance?: BridgeAdmittanceProfile | null,
  resonatorNodeId?: string,
): number {
  const targetCtx = ctx ?? lastBowedAudioCtx;
  if (!targetCtx || !bodyIr.length || !bodyIrSig) return 0;
  const c = targetCtx as AudioContextWithWindGraph;
  const bank = c.__physboxNativeBowedV7;
  if (!bank) return 0;
  const now = finiteOr(targetCtx.currentTime, 0);
  let swapped = 0;
  for (let i = 0; i < bank.slots.length; i++) {
    const slot = bank.slots[i];
    if (slot.id !== stringNodeId) continue;
    if (slot.lastIrSig === bodyIrSig) continue;
    if (!slot.wasActive && now >= slot.releaseUntilTime) continue;
    const nextConv = createResampledConvolver(targetCtx, bodyIr, 48000, bodyIrRight ?? null);
    if (!nextConv) continue;
    if (slot.bodyConvolver) {
      try { slot.mixGain.disconnect(slot.bodyConvolver); } catch { /* ignore */ }
      try { slot.rosinGain.disconnect(slot.bodyConvolver); } catch { /* ignore */ }
      try { slot.bodyConvolver.disconnect(); } catch { /* ignore */ }
    }
    slot.bodyConvolver = nextConv;
    slot.mixGain.connect(nextConv);
    slot.rosinGain.connect(nextConv);
    nextConv.connect(slot.wetBodyGain);
    slot.lastIrSig = bodyIrSig;
    slot.wetBodyGain.gain.setTargetAtTime(2.35, now, 0.015);
    slot.dryWireGain.gain.setTargetAtTime(0.24, now, 0.015);
    if (bridgeAdmittance && slot.workletNode) {
      const scaled = scaleBridgeModesForString(bridgeAdmittance, 0.28, 0.9);
      slot.workletNode.port.postMessage({
        type: 'SET_BRIDGE_MODES',
        bridgeModes: scaled,
        bodyId: resonatorNodeId ?? '',
      });
    }
    swapped++;
  }
  return swapped;
}

/**
 * Live hot-swap of an active plucked-string waveguide slot's 3D body FIR ConvolverNode
 * when a background WebGPU orthotropic stereo IR bake completes mid-sustain.
 */
export function hotSwapActivePluckedBodyIr(
  stringNodeId: string,
  bodyIr: Float32Array,
  bodyIrSig: string,
  bodyIrRight?: Float32Array | null,
  ctx?: AudioContext | null,
  bridgeAdmittance?: BridgeAdmittanceProfile | null,
  resonatorNodeId?: string,
): number {
  const targetCtx = ctx ?? lastBowedAudioCtx;
  if (!targetCtx || !bodyIr.length || !bodyIrSig) return 0;
  const c = targetCtx as AudioContextWithWindGraph;
  const bank = c.__physboxNativePluckedV2;
  if (!bank) return 0;
  const now = finiteOr(targetCtx.currentTime, 0);
  let swapped = 0;
  for (let i = 0; i < bank.slots.length; i++) {
    const slot = bank.slots[i];
    if (slot.id !== stringNodeId) continue;
    const hotKey = resonatorNodeId ? `${resonatorNodeId}:gpu` : bodyIrSig;
    if (slot.lastIrSig === hotKey) continue;
    if (now >= slot.expiresAtTime) continue;
    const shared = getOrCreateSharedPluckedConvolver(targetCtx, bank, hotKey, bodyIr, bodyIrRight ?? null);
    if (!shared) continue;
    if (slot.sharedConvolverInput && slot.sharedConvolverInput !== shared.input) {
      try { slot.wetBodyGain.disconnect(slot.sharedConvolverInput); } catch { /* ignore */ }
    }
    if (slot.sharedConvolverInput !== shared.input) {
      slot.wetBodyGain.connect(shared.input);
      slot.sharedConvolverInput = shared.input;
    }
    slot.bodyConvolver = shared.convolver;
    slot.lastIrSig = hotKey;
    // Keep soundboard-dominant balance on WebGPU hot-swap (do NOT jump dryWireGain back to 0.65!)
    slot.wetBodyGain.gain.setTargetAtTime(1.45, now, 0.015);
    slot.dryWireGain.gain.setTargetAtTime(0.10, now, 0.015);
    if (bridgeAdmittance && slot.workletNode) {
      const scaled = scaleBridgeModesForString(bridgeAdmittance, 0.22, 0.85);
      slot.workletNode.port.postMessage({
        type: 'SET_BRIDGE_MODES',
        bridgeModes: scaled,
        bodyId: resonatorNodeId ?? '',
      });
    }
    swapped++;
  }
  return swapped;
}

function ensureStringWaveguideModule(ctx: AudioContext): Promise<boolean> {
  const c = ctx as AudioContextWithWindGraph;
  if (c.__physboxStringWaveguideModPromise) {
    return c.__physboxStringWaveguideModPromise;
  }
  if (
    typeof ctx.audioWorklet?.addModule !== 'function' ||
    typeof AudioWorkletNode !== 'function'
  ) {
    const p = Promise.resolve(false);
    c.__physboxStringWaveguideModPromise = p;
    return p;
  }
  const p = ctx.audioWorklet
    .addModule('/bowedStringProcessor.js')
    .then(() => true)
    .catch(() => false);
  c.__physboxStringWaveguideModPromise = p;
  return p;
}

export function postWorkletBowedUpdate(ctx: AudioContext, voices: WorkletBowedVoicePayload[]): void {
  const activeVoices: WorkletBowedVoicePayload[] = [];
  for (let i = 0; i < voices.length; i++) {
    const v = voices[i];
    if (v && v.active && finiteOr(v.amplitude, 0) > 0.001) activeVoices.push(v);
  }
  const c = ctx as AudioContextWithWindGraph;
  if (activeVoices.length === 0 && !c.__physboxNativeBowedV7) return;
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }
  const bank = ensureNativeBowedBank(ctx);
  if (!bank) return;

  const now = finiteOr(ctx.currentTime, 0);
  let usedMask = 0;

  if (activeVoices.length > bank.slots.length) {
    activeVoices.sort((a, b) => finiteOr(b.amplitude, 0) - finiteOr(a.amplitude, 0));
    activeVoices.length = bank.slots.length;
  }

  for (let vIdx = 0; vIdx < activeVoices.length; vIdx++) {
    const v = activeVoices[vIdx];
    // 1. Exact string ID match
    let idx = -1;
    for (let i = 0; i < bank.slots.length; i++) {
      if ((usedMask & (1 << i)) === 0 && bank.slots[i].id === v.id) { idx = i; break; }
    }
    // 2. Idle slot whose sympathetic release tail has fully finished (`now >= releaseUntilTime`)
    if (idx === -1) {
      for (let i = 0; i < bank.slots.length; i++) {
        const s = bank.slots[i];
        if ((usedMask & (1 << i)) === 0 && !s.wasActive && now >= s.releaseUntilTime) { idx = i; break; }
      }
    }
    // 3. Oldest releasing inactive slot (minimizing any audible tail pitch-jump!)
    if (idx === -1) {
      let bestIdx = -1;
      let oldestRelease = Infinity;
      for (let i = 0; i < bank.slots.length; i++) {
        const s = bank.slots[i];
        if ((usedMask & (1 << i)) === 0 && !s.wasActive && s.releaseUntilTime < oldestRelease) {
          oldestRelease = s.releaseUntilTime;
          bestIdx = i;
        }
      }
      idx = bestIdx;
    }
    // 4. Fallback: any remaining unused slot
    if (idx === -1) {
      for (let i = 0; i < bank.slots.length; i++) {
        if ((usedMask & (1 << i)) === 0) { idx = i; break; }
      }
    }
    if (idx === -1) continue;
    usedMask |= 1 << idx;

    const slot = bank.slots[idx];
    const isNewId = slot.id !== v.id;
    slot.id = v.id;

    // Instantiate a fresh resampled ConvolverNode whenever the 3D body/bridge IR signature changes,
    // and disconnect completely when `!wantIr` so floating wires burn zero FFT CPU!
    const wantIr = !!(v.bodyIr && v.bodyIr.length > 0 && v.bodyIrSig);
    if (!wantIr && slot.bodyConvolver) {
      try { slot.mixGain.disconnect(slot.bodyConvolver); } catch { /* ignore */ }
      try { slot.rosinGain.disconnect(slot.bodyConvolver); } catch { /* ignore */ }
      try { slot.bodyConvolver.disconnect(); } catch { /* ignore */ }
      slot.bodyConvolver = null;
      slot.lastIrSig = '';
    } else if (wantIr && v.bodyIr && v.bodyIrSig && slot.lastIrSig !== v.bodyIrSig) {
      if (slot.bodyConvolver) {
        try { slot.mixGain.disconnect(slot.bodyConvolver); } catch { /* ignore */ }
        try { slot.rosinGain.disconnect(slot.bodyConvolver); } catch { /* ignore */ }
        try { slot.bodyConvolver.disconnect(); } catch { /* ignore */ }
      }
      const nextConv = createResampledConvolver(ctx, v.bodyIr, 48000, v.bodyIrRight ?? null);
      slot.bodyConvolver = nextConv;
      if (nextConv) {
        slot.mixGain.connect(nextConv);
        slot.rosinGain.connect(nextConv);
        nextConv.connect(slot.wetBodyGain);
        slot.lastIrSig = v.bodyIrSig;
      } else {
        slot.lastIrSig = '';
      }
    }

    const hasIr = !!(wantIr && slot.bodyConvolver);
    if (hasIr) {
      slot.wetBodyGain.gain.setTargetAtTime(2.35, now, 0.015);
      slot.dryWireGain.gain.setTargetAtTime(0.24, now, 0.015);
    } else {
      slot.wetBodyGain.gain.setTargetAtTime(0, now, 0.015);
      slot.dryWireGain.gain.setTargetAtTime(0.88, now, 0.015);
    }

    // Feed pure Helmholtz/Cremer string harmonics into the 3D Body Convolver (avoiding double body filtering!)
    const rawHw = hasIr && v.stringHarmonicWeights?.length ? v.stringHarmonicWeights : v.harmonicWeights;
    const hw = Array.isArray(rawHw) ? rawHw : [];
    const waveSig = buildHarmonicWaveSig(hasIr ? 'bir' : 'bdry', hw, 24, 40);
    const isFreshAttack = !slot.wasActive || isNewId;

    if ((isFreshAttack || slot.lastWaveSig !== waveSig) && hw.length > 0) {
      let w1 = getCachedPeriodicWave(ctx, `${waveSig}:1`);
      let w2 = getCachedPeriodicWave(ctx, `${waveSig}:2`);
      let w3 = getCachedPeriodicWave(ctx, `${waveSig}:3`);
      if (!w1 || !w2 || !w3) {
        const nHarm = hw.length + 1;
        const real = new Float32Array(new ArrayBuffer(nHarm * 4));
        const imag = new Float32Array(new ArrayBuffer(nHarm * 4));
        const real2 = new Float32Array(new ArrayBuffer(nHarm * 4));
        const imag2 = new Float32Array(new ArrayBuffer(nHarm * 4));
        const real3 = new Float32Array(new ArrayBuffer(nHarm * 4));
        const imag3 = new Float32Array(new ArrayBuffer(nHarm * 4));
        for (let h = 0; h < hw.length; h++) {
          const n = h + 1;
          const amp = safeClamp(hw[h], 0, -4, 4);
          const sign = n % 2 === 1 ? 1 : -1;
          imag[n] = sign * amp;
          const phi2 = n * 0.19;
          real2[n] = sign * amp * Math.sin(phi2);
          imag2[n] = sign * amp * Math.cos(phi2);
          const phi3 = -n * 0.27;
          real3[n] = sign * amp * Math.sin(phi3);
          imag3[n] = sign * amp * Math.cos(phi3);
        }
        w1 = safePeriodicWave(ctx, real, imag) ?? undefined;
        w2 = safePeriodicWave(ctx, real2, imag2) ?? undefined;
        w3 = safePeriodicWave(ctx, real3, imag3) ?? undefined;
        if (w1 && w2 && w3) {
          setCachedPeriodicWave(ctx, `${waveSig}:1`, w1);
          setCachedPeriodicWave(ctx, `${waveSig}:2`, w2);
          setCachedPeriodicWave(ctx, `${waveSig}:3`, w3);
        }
      }
      if (w1 && w2 && w3) {
        slot.osc.setPeriodicWave(w1);
        slot.osc2.setPeriodicWave(w2);
        slot.osc3.setPeriodicWave(w3);
        slot.lastWaveSig = waveSig;
      }
    }

    const pitchHz = clampAudioFreq(ctx, v.pitchHz, 98.0, 18);
    const lowpassHz = clampAudioFreq(ctx, v.lowpassHz, 2600, 80);
    const rosinCenterHz = clampAudioFreq(ctx, v.rosinCenterHz, 2000, 120);
    const amplitude = safeClamp(v.amplitude, 0, 0, 1.5);
    const rosinNoiseGain = safeClamp(v.rosinNoiseGain, 0, 0, 1.2);

    const prevPitchHz = slot.lastPitchHz;
    slot.lastPitchHz = pitchHz;
    slot.lastAmplitude = amplitude;
    const isPitchStep = !isFreshAttack && Math.abs(pitchHz - prevPitchHz) > prevPitchHz * 0.025;

    const useWorkletWg =
      bank.workletState === 'ready' &&
      slot.workletNode !== null &&
      v.bowForceN !== undefined &&
      Number.isFinite(v.bowForceN) &&
      v.bowVelocityMps !== undefined &&
      Number.isFinite(v.bowVelocityMps);

    // Avoid double-lowpassing the waveguide (which already has physical bridge/nut/ribbon viscoelastic damping)
    const effBowLowpassHz = useWorkletWg
      ? clampAudioFreq(ctx, Math.max(lowpassHz * 2.4, 7200), 7200, 80)
      : lowpassHz;

    if (isFreshAttack) {
      slot.activeSinceTime = now;
      cancelParamHold(slot.osc.frequency, now);
      slot.osc.frequency.setValueAtTime(pitchHz, now);
      cancelParamHold(slot.osc2.frequency, now);
      slot.osc2.frequency.setValueAtTime(pitchHz, now);
      cancelParamHold(slot.osc3.frequency, now);
      slot.osc3.frequency.setValueAtTime(pitchHz, now);
      cancelParamHold(slot.bowLowpass.frequency, now);
      slot.bowLowpass.frequency.setValueAtTime(effBowLowpassHz, now);
    } else {
      if (isPitchStep) slot.activeSinceTime = now;
      const pitchTau = isPitchStep ? 0.0055 : 0.010;
      slot.osc.frequency.setTargetAtTime(pitchHz, now, pitchTau);
      slot.osc2.frequency.setTargetAtTime(pitchHz, now, pitchTau);
      slot.osc3.frequency.setTargetAtTime(pitchHz, now, pitchTau);
      slot.bowLowpass.frequency.setTargetAtTime(effBowLowpassHz, now, 0.022);
    }

    const sustainedSec = Math.max(0, now - slot.activeSinceTime);
    const vibBloom = sustainedSec >= 0.05 ? Math.min(1, (sustainedSec - 0.05) / 0.18) : 0;
    slot.vibOsc.frequency.setTargetAtTime(5.18 + idx * 0.11, now, 0.030);
    slot.vibDepth.gain.setTargetAtTime(pitchHz * 0.0052 * vibBloom, now, 0.035);

    if (useWorkletWg && slot.workletNode) {
      // Calibrate bowed waveguide send to match PeriodicWave bus headroom through 3D bodyConvolver (wetBodyGain 2.35)
      const bowedWgLevel = 0.68;
      cancelParamHold(slot.oscMixGain.gain, now);
      cancelParamHold(slot.wgGain.gain, now);
      if (isFreshAttack) {
        slot.oscMixGain.gain.setValueAtTime(0, now);
        slot.wgGain.gain.setValueAtTime(bowedWgLevel, now);
      } else {
        slot.oscMixGain.gain.setTargetAtTime(0, now, 0.012);
        slot.wgGain.gain.setTargetAtTime(bowedWgLevel, now, 0.012);
      }
      slot.workletNode.port.postMessage({
        type: 'UPDATE',
        pitchHz,
        bowBeta: v.bowBeta ?? 0.12,
        bowVelocityMps: v.bowVelocityMps,
        bowForceN: v.bowForceN,
        bowRibbonWidthM: v.bowRibbonWidthM ?? 0.009,
        waveImpedanceZ0: v.waveImpedanceZ0 ?? 0.28,
        inharmonicityB: v.inharmonicityB ?? 0.00015,
        intrinsicQ: v.intrinsicQ ?? 1450,
        materialBrightness: v.materialBrightness ?? 0.85,
        bridgeCoupling: v.bridgeCoupling ?? 1.0,
        stoppedLengthFraction: v.stoppedLengthFraction ?? 1.0,
        wolfBeatHz: v.wolfBeatHz ?? 0,
        wolfBeatDepth: v.wolfBeatDepth ?? 0,
        bridgeModes: v.bridgeModes,
        bodyId: v.bodyId ?? '',
        isFresh: isFreshAttack || isNewId,
      });
    } else {
      cancelParamHold(slot.oscMixGain.gain, now);
      cancelParamHold(slot.wgGain.gain, now);
      if (isFreshAttack) {
        slot.oscMixGain.gain.setValueAtTime(1.0, now);
        slot.wgGain.gain.setValueAtTime(0, now);
      } else {
        slot.oscMixGain.gain.setTargetAtTime(1.0, now, 0.012);
        slot.wgGain.gain.setTargetAtTime(0, now, 0.012);
      }
    }

    const gainTau = isFreshAttack ? (useWorkletWg ? 0.012 : 0.024) : 0.016;
    cancelParamHold(slot.voiceGain.gain, now);
    // If stealing a slot still inside its release tail, zero voiceGain cleanly before ramping to the new note
    if (isFreshAttack && isNewId && now < slot.releaseUntilTime) {
      slot.voiceGain.gain.setValueAtTime(0, now);
    }
    slot.voiceGain.gain.setTargetAtTime(amplitude, now, gainTau);
    slot.rosinFilter.frequency.setTargetAtTime(rosinCenterHz, now, 0.018);
    const attackChiff = isFreshAttack ? 1.25 : 1.0;
    slot.rosinGain.gain.setTargetAtTime(rosinNoiseGain * 0.60 * attackChiff, now, 0.016);

    slot.spatial.apply(
      { pan: v.pan, distanceGain: v.distanceGain, airLowpassHz: v.airLowpassHz, itdSec: v.itdSec },
      now,
      isFreshAttack,
    );
    slot.wasActive = true;
    slot.releaseUntilTime = now + 0.36;
  }

  for (let i = 0; i < bank.slots.length; i++) {
    if ((usedMask & (1 << i)) === 0) {
      const slot = bank.slots[i];
      if (slot.wasActive) {
        if (slot.workletNode) {
          slot.workletNode.port.postMessage({ type: 'RELEASE' });
        }
        // Let the physical waveguide govern free-string decay (open strings sing via Q~355, finger-stopped damp via Q~160)
        const relTau = slot.workletNode && bank.workletState === 'ready' ? 0.75 : 0.115;
        cancelParamHold(slot.voiceGain.gain, now);
        slot.voiceGain.gain.setTargetAtTime(0, now, relTau);
        cancelParamHold(slot.rosinGain.gain, now);
        slot.rosinGain.gain.setTargetAtTime(0, now, 0.015);
        cancelParamHold(slot.vibDepth.gain, now);
        slot.vibDepth.gain.setTargetAtTime(0, now, 0.040);
        slot.releaseUntilTime = now + (slot.workletNode && bank.workletState === 'ready' ? 1.4 : 0.38);
        slot.wasActive = false;
      }
    }
  }
}

export function postWorkletBowedSilence(ctx: AudioContext | null): void {
  if (!ctx) return;
  const c = ctx as AudioContextWithWindGraph;
  const bank = c.__physboxNativeBowedV7;
  if (!bank) return;
  const now = finiteOr(ctx.currentTime, 0);
  for (const slot of bank.slots) {
    if (slot.workletNode) {
      slot.workletNode.port.postMessage({ type: 'SILENCE' });
    }
    cancelParamHold(slot.voiceGain.gain, now);
    slot.voiceGain.gain.setTargetAtTime(0, now, 0.010);
    cancelParamHold(slot.rosinGain.gain, now);
    slot.rosinGain.gain.setTargetAtTime(0, now, 0.008);
    cancelParamHold(slot.vibDepth.gain, now);
    slot.vibDepth.gain.setTargetAtTime(0, now, 0.010);
    slot.releaseUntilTime = now + 0.03;
    slot.wasActive = false;
  }
}

function getOrCreateSharedPluckedConvolver(
  ctx: AudioContext,
  bank: NativePluckedBankState,
  sig: string,
  irLeft: Float32Array,
  irRight: Float32Array | null,
): SharedPluckedConvolverEntry | null {
  const existing = bank.sharedConvolvers.get(sig);
  if (existing) return existing;
  const convolver = createResampledConvolver(ctx, irLeft, 48000, irRight);
  if (!convolver) return null;
  const input = ctx.createGain();
  input.gain.setValueAtTime(1.0, finiteOr(ctx.currentTime, 0));
  input.connect(convolver);
  convolver.connect(bank.outputBus);
  // Keep at most 4 shared soundboard convolvers active to bound audio-thread FFT CPU
  if (bank.sharedConvolvers.size >= 4) {
    const oldestKey = bank.sharedConvolvers.keys().next().value;
    if (oldestKey !== undefined) {
      const old = bank.sharedConvolvers.get(oldestKey);
      if (old) {
        for (const s of bank.slots) {
          if (s.sharedConvolverInput === old.input) {
            try { s.wetBodyGain.disconnect(old.input); } catch { /* ignore */ }
            s.sharedConvolverInput = null;
            s.bodyConvolver = null;
            s.lastIrSig = '';
          }
        }
        try { old.input.disconnect(); } catch { /* ignore */ }
        try { old.convolver.disconnect(); } catch { /* ignore */ }
      }
      bank.sharedConvolvers.delete(oldestKey);
    }
  }
  const entry: SharedPluckedConvolverEntry = { convolver, input };
  bank.sharedConvolvers.set(sig, entry);
  return entry;
}

function ensureNativePluckedBank(ctx: AudioContext): NativePluckedBankState | null {
  const c = ctx as AudioContextWithWindGraph;
  if (c.__physboxNativePluckedV2) return c.__physboxNativePluckedV2;
  if (
    typeof ctx.audioWorklet?.addModule !== 'function' ||
    typeof AudioWorkletNode !== 'function' ||
    typeof ctx.createGain !== 'function' ||
    typeof ctx.createBiquadFilter !== 'function'
  ) {
    return null;
  }

  const outputBus = getSharedAcousticOutputBus(ctx);
  const now = finiteOr(ctx.currentTime, 0);
  const slots: NativePluckedVoiceSlot[] = [];
  const nSlots = 18;

  for (let i = 0; i < nSlots; i++) {
    const wgGain = ctx.createGain();
    wgGain.gain.setValueAtTime(1.0, now);

    const wetBodyGain = ctx.createGain();
    wetBodyGain.gain.setValueAtTime(0, now);

    const dryWireGain = ctx.createGain();
    dryWireGain.gain.setValueAtTime(1.0, now);

    const pluckLowpass = ctx.createBiquadFilter();
    pluckLowpass.type = 'lowpass';
    pluckLowpass.frequency.setValueAtTime(clampAudioFreq(ctx, 11000), now);
    pluckLowpass.Q.setValueAtTime(0.52, now);

    const voiceGain = ctx.createGain();
    voiceGain.gain.setValueAtTime(0, now);

    const spatial = createSlotSpatialStage(ctx, outputBus);

    wgGain.connect(pluckLowpass);
    pluckLowpass.connect(voiceGain);
    voiceGain.connect(dryWireGain);
    dryWireGain.connect(spatial.input);
    // Wet soundboard send taps independently post-voiceGain (NOT scaled by dryWireGain!)
    // into ONE shared per-soundboard ConvolverNode
    voiceGain.connect(wetBodyGain);

    slots.push({
      id: '',
      triggeredAtTime: 0,
      expiresAtTime: 0,
      lastAmp: 0,
      lastIrSig: '',
      workletNode: null,
      wgGain,
      bodyConvolver: null,
      sharedConvolverInput: null,
      wetBodyGain,
      dryWireGain,
      pluckLowpass,
      voiceGain,
      spatial,
    });
  }

  const bank: NativePluckedBankState = {
    slots,
    sharedConvolvers: new Map(),
    outputBus,
    workletState: 'loading',
  };
  c.__physboxNativePluckedV2 = bank;

  void ensureStringWaveguideModule(ctx).then((ok) => {
    if (!ok) {
      bank.workletState = 'failed';
      return;
    }
    for (const slot of bank.slots) {
      try {
        const node = new AudioWorkletNode(ctx, 'physbox-bowed-string', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        node.connect(slot.wgGain);
        slot.workletNode = node;
      } catch {
        slot.workletNode = null;
      }
    }
    bank.workletState = bank.slots.some((s) => s.workletNode !== null)
      ? 'ready'
      : 'failed';
  });

  return bank;
}

/**
 * Triggers a polyphonic 2-polarization time-domain plucked string waveguide voice
 * (with coupled 3D soundbox FIR convolution & spatialization).
 * Returns `true` if handled by the AudioWorklet, or `false` if unavailable / still
 * loading so the caller can cleanly fall back to the modal oscillator pool.
 */
export function postWorkletPluckTrigger(
  ctx: AudioContext,
  payload: WorkletPluckVoicePayload,
): boolean {
  lastBowedAudioCtx = ctx;
  ensureBowedHotSwapSubscription();
  const bank = ensureNativePluckedBank(ctx);
  if (!bank || bank.workletState !== 'ready') return false;

  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }

  const now = finiteOr(ctx.currentTime, 0);
  // 1. Reuse existing slot for same string ID (re-plucking replaces string vibration)
  let slot: NativePluckedVoiceSlot | null = null;
  if (payload.id) {
    for (let i = 0; i < bank.slots.length; i++) {
      const s = bank.slots[i];
      if (s.workletNode && s.id === payload.id) {
        slot = s;
        break;
      }
    }
  }
  // 2. Otherwise pick an idle slot
  if (!slot) {
    for (let i = 0; i < bank.slots.length; i++) {
      const s = bank.slots[i];
      if (s.workletNode && now >= s.expiresAtTime) {
        slot = s;
        break;
      }
    }
  }
  // 3. Otherwise steal oldest active slot
  if (!slot) {
    let oldestTime = Infinity;
    for (let i = 0; i < bank.slots.length; i++) {
      const s = bank.slots[i];
      if (s.workletNode && s.triggeredAtTime < oldestTime) {
        oldestTime = s.triggeredAtTime;
        slot = s;
      }
    }
  }
  if (!slot || !slot.workletNode) return false;

  const isSlotRinging = now < slot.expiresAtTime;
  const isHammer = payload.excitationType === 'hammer';
  // Scale individual unison piano string gain cleanly so 3 simultaneous strings + rolled chords stay crisp & unclipped
  const amp = safeClamp(payload.amplitude, 0.3, 0, 1.5) * (isHammer ? 0.52 : 1.0);

  // Suppress weak MuJoCo hammer-rebound micro-grazes within 90 ms of a primary strike:
  // without this guard, a tiny rebound graze sets `voiceGain` down by -20 dB in 3 ms and truncates the note!
  if (
    isHammer &&
    isSlotRinging &&
    slot.id === payload.id &&
    now - slot.triggeredAtTime < 0.090 &&
    amp < slot.lastAmp * 0.72
  ) {
    return true;
  }

  slot.id = payload.id;
  const prevTriggeredAt = slot.triggeredAtTime;
  slot.triggeredAtTime = now;

  // Route wet soundboard send to ONE shared ConvolverNode per physical soundboard bodyId
  // (all 6 piano courses share ONE stereo soundboard convolver -> 6x less FFT CPU, zero LRU eviction!)
  const wantIr = !!(payload.bodyIr && payload.bodyIr.length > 0 && payload.bodyIrSig);
  const convKey = payload.bodyId
    ? `${payload.bodyId}:${payload.bodyIrSig?.includes('gpu') ? 'gpu' : 'cpu'}`
    : (payload.bodyIrSig ?? '');
  if (!wantIr && slot.sharedConvolverInput) {
    try { slot.wetBodyGain.disconnect(slot.sharedConvolverInput); } catch { /* ignore */ }
    slot.sharedConvolverInput = null;
    slot.bodyConvolver = null;
    slot.lastIrSig = '';
  } else if (wantIr && payload.bodyIr && convKey && slot.lastIrSig !== convKey) {
    const shared = getOrCreateSharedPluckedConvolver(
      ctx,
      bank,
      convKey,
      payload.bodyIr,
      payload.bodyIrRight ?? null,
    );
    if (slot.sharedConvolverInput && (!shared || slot.sharedConvolverInput !== shared.input)) {
      try { slot.wetBodyGain.disconnect(slot.sharedConvolverInput); } catch { /* ignore */ }
      slot.sharedConvolverInput = null;
    }
    if (shared) {
      if (slot.sharedConvolverInput !== shared.input) {
        slot.wetBodyGain.connect(shared.input);
        slot.sharedConvolverInput = shared.input;
      }
      slot.bodyConvolver = shared.convolver;
      slot.lastIrSig = convKey;
    } else {
      slot.bodyConvolver = null;
      slot.lastIrSig = '';
    }
  }

  const hasIr = !!(wantIr && slot.bodyConvolver);
  // Real piano radiates ~80% through the spruce soundboard + ~20% direct upper-register clarity
  const targetWet = hasIr ? (isHammer ? 1.08 : 1.55) : 0;
  const targetDry = hasIr ? (isHammer ? 0.28 : 0.35) : 0.92;
  cancelParamHold(slot.wetBodyGain.gain, now);
  cancelParamHold(slot.dryWireGain.gain, now);
  if (isSlotRinging && typeof slot.wetBodyGain.gain.setTargetAtTime === 'function') {
    slot.wetBodyGain.gain.setTargetAtTime(targetWet, now, 0.004);
    slot.dryWireGain.gain.setTargetAtTime(targetDry, now, 0.004);
  } else {
    slot.wetBodyGain.gain.setValueAtTime(targetWet, now);
    slot.dryWireGain.gain.setValueAtTime(targetDry, now);
  }

  const pitchHz = clampAudioFreq(ctx, payload.pitchHz, 220, 28);
  const bright = safeClamp(payload.materialBrightness, 0.78, 0.15, 1.0);
  const lpHz = isHammer
    ? clampAudioFreq(ctx, 6800 + bright * 6200, 11200, 300)
    : clampAudioFreq(ctx, 4200 + bright * 9500, 11000, 300);
  cancelParamHold(slot.pluckLowpass.frequency, now);
  if (isSlotRinging && typeof slot.pluckLowpass.frequency.setTargetAtTime === 'function') {
    slot.pluckLowpass.frequency.setTargetAtTime(lpHz, now, 0.004);
  } else {
    slot.pluckLowpass.frequency.setValueAtTime(lpHz, now);
  }

  // On a legitimate piano re-strike while ringing, never drop `voiceGain` abruptly below the existing tail
  // (dynamics are already encoded in `pluckVelocity` inside the Hunt-Crossley felt hammer ODE).
  const effectiveAmp =
    isHammer && isSlotRinging
      ? Math.max(amp, slot.lastAmp * Math.exp(-Math.max(0, now - prevTriggeredAt) * 0.7))
      : amp;
  slot.lastAmp = effectiveAmp;
  cancelParamHold(slot.voiceGain.gain, now);
  if (isSlotRinging && typeof slot.voiceGain.gain.setTargetAtTime === 'function') {
    slot.voiceGain.gain.setTargetAtTime(effectiveAmp, now, 0.003);
  } else {
    slot.voiceGain.gain.setValueAtTime(effectiveAmp, now);
  }

  slot.spatial.apply(
    {
      pan: payload.pan,
      distanceGain: payload.distanceGain,
      airLowpassHz: payload.airLowpassHz,
      itdSec: payload.itdSec,
    },
    now,
    !isSlotRinging,
  );

  // Estimate ring-out time for slot reclamation (~2..5 s for pluck, ~3.5..8.5 s for grand piano hammer)
  const q = safeClamp(payload.intrinsicQ, 1150, 120, 3000);
  const estRingSec = isHammer
    ? Math.max(3.5, Math.min(8.5, (q / (Math.PI * pitchHz)) * 6.0))
    : Math.max(1.2, Math.min(5.5, (q / (Math.PI * pitchHz)) * 3.0));
  slot.expiresAtTime = now + estRingSec;

  slot.workletNode.port.postMessage({
    type: 'PLUCK',
    pitchHz,
    pluckPos: safeClamp(payload.pluckPos, 0.18, 0.04, 0.5),
    pluckVelocity: safeClamp(payload.pluckVelocity, 0.55, 0.01, 2.5),
    polarizationAngleRad: safeClamp(payload.polarizationAngleRad, 0.62, 0, Math.PI * 0.5),
    inharmonicityB: safeClamp(payload.inharmonicityB, 0.00015, 0, 0.015),
    intrinsicQ: q,
    materialBrightness: bright,
    bridgeCoupling: safeClamp(payload.bridgeCoupling, 0.85, 0, 1.0),
    waveImpedanceZ0: safeClamp(payload.waveImpedanceZ0, 0.22, 0.04, 2.5),
    stoppedLengthFraction: safeClamp(payload.stoppedLengthFraction, 1.0, 0.25, 1.0),
    pitchDroopFrac: safeClamp(payload.pitchDroopFrac, 0, 0, 0.25),
    pitchDroopScale: safeClamp(payload.pitchDroopScale, 1.0, 0, 4.0),
    actionHeightMm: safeClamp(payload.actionHeightMm, 3.5, 0.05, 25.0),
    pickWidthFrac: safeClamp(payload.pickWidthFrac, 0.014, 0.002, 0.12),
    detuneRatio: safeClamp(payload.detuneRatio, isHammer ? 0.00095 : 0.0014, 0.0002, 0.008),
    excitationType: isHammer ? 'hammer' : 'pluck',
    hammerContactSec: payload.hammerContactSec,
    ...(payload.feltHardness !== undefined ? { feltHardness: safeClamp(payload.feltHardness, 1.0, 0.3, 2.2) } : {}),
    ...(payload.feltHysteresis !== undefined ? { feltHysteresis: safeClamp(payload.feltHysteresis, 0.0005, 0, 0.003) } : {}),
    ...(payload.soundboardBloomMs !== undefined ? { soundboardBloomMs: safeClamp(payload.soundboardBloomMs, 20, 2, 45) } : {}),
    ...(payload.hammerKnockGain !== undefined ? { hammerKnockGain: safeClamp(payload.hammerKnockGain, 0.007, 0, 0.05) } : {}),
    ...(payload.sympatheticResonance !== undefined ? { sympatheticResonance: safeClamp(payload.sympatheticResonance, 0.16, 0, 1.0) } : {}),
    ...(payload.vibratoRateHz !== undefined ? { vibratoRateHz: safeClamp(payload.vibratoRateHz, 5.22, 0.5, 10) } : {}),
    ...(payload.vibratoDepthCents !== undefined ? { vibratoDepthCents: safeClamp(payload.vibratoDepthCents, 12, 0, 40) } : {}),
    bridgeModes: payload.bridgeModes,
    bodyId: payload.bodyId ?? '',
  });

  return true;
}

export function postWorkletPluckChoke(ctx: AudioContext | null, id: string): void {
  if (!ctx || !id) return;
  const c = ctx as AudioContextWithWindGraph;
  const bank = c.__physboxNativePluckedV2;
  if (!bank) return;
  const now = finiteOr(ctx.currentTime, 0);
  for (const slot of bank.slots) {
    if (slot.id === id) {
      cancelParamHold(slot.voiceGain.gain, now);
      slot.voiceGain.gain.setTargetAtTime(0, now, 0.012);
      if (slot.workletNode) {
        slot.workletNode.port.postMessage({ type: 'SILENCE' });
      }
      slot.expiresAtTime = now + 0.03;
    }
  }
}

export function postWorkletPluckSilence(ctx: AudioContext | null): void {
  if (!ctx) return;
  const c = ctx as AudioContextWithWindGraph;
  const bank = c.__physboxNativePluckedV2;
  if (!bank) return;
  const now = finiteOr(ctx.currentTime, 0);
  for (const slot of bank.slots) {
    if (slot.workletNode) {
      slot.workletNode.port.postMessage({ type: 'SILENCE' });
    }
    cancelParamHold(slot.voiceGain.gain, now);
    slot.voiceGain.gain.setTargetAtTime(0, now, 0.010);
    slot.expiresAtTime = now + 0.03;
  }
}

/**
 * Synthesizes a seamless-looping, sample-rate-invariant Kolmogorov 1/f^alpha
 * pink/brown atmospheric turbulence AudioBuffer (-7.5 to -10 dB/oct above ~160 Hz,
 * warm 55..450 Hz outdoor breeze chest, 28 Hz DC/sub-rumble cut, zero loop click).
 * Keeps `windBank.noiseSource` untouched so woodwinds, bowed rosin, and contact
 * friction retain flat broadband white noise.
 */
function buildKolmogorovAeroNoiseBuffer(ctx: AudioContext): AudioBuffer {
  const sr = ctx.sampleRate && Number.isFinite(ctx.sampleRate) && ctx.sampleRate > 0 ? ctx.sampleRate : 48000;
  const len = Math.max(512, Math.floor(sr * 3.2));
  const xfade = Math.min(256, Math.floor(len / 8));
  const warmup = Math.max(128, Math.floor(sr * 0.15));
  const totalGen = warmup + len + xfade;
  const raw = new Float32Array(len + xfade);

  // Continuous-time PSD scaling sqrt(sr / 48000) before matched-Z 1-pole filters
  const whiteScale = Math.sqrt(sr / 48000);
  const a1 = 1 - Math.exp((-2 * Math.PI * 110) / sr);
  const a2 = 1 - Math.exp((-2 * Math.PI * 360) / sr);
  const a3 = 1 - Math.exp((-2 * Math.PI * 1080) / sr);
  const aOut = 1 - Math.exp((-2 * Math.PI * 1380) / sr);
  const aHp = 1 - Math.exp((-2 * Math.PI * 28) / sr);

  let seed = 0x5f3759df;
  let lp1 = 0;
  let lp2 = 0;
  let lp3 = 0;
  let lpOut = 0;
  let hp = 0;

  for (let i = 0; i < totalGen; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    const w = (seed / 2147483648) * whiteScale;
    lp1 += a1 * (w - lp1);
    lp2 += a2 * (w - lp2);
    lp3 += a3 * (w - lp3);
    const kolm = 0.68 * lp1 + 0.24 * lp2 + 0.08 * lp3;
    lpOut += aOut * (kolm - lpOut);
    hp += aHp * (lpOut - hp);
    const y = lpOut - hp;
    if (i >= warmup) {
      raw[i - warmup] = y;
    }
  }

  const buf = ctx.createBuffer(1, len, sr);
  const ch = buf.getChannelData(0);
  // Equal-power cosine/sine seam crossfade so looping is 100% click-free
  for (let i = 0; i < len; i++) {
    if (i < xfade) {
      const phi = (0.5 * Math.PI * i) / xfade;
      ch[i] = raw[i] * Math.sin(phi) + raw[len + i] * Math.cos(phi);
    } else {
      ch[i] = raw[i];
    }
  }

  let mean = 0;
  for (let i = 0; i < len; i++) mean += ch[i];
  mean /= len;

  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const c = ch[i] - mean;
    ch[i] = c;
    sumSq += c * c;
  }
  const rms = Math.sqrt(sumSq / len);
  const targetGain = rms > 1e-9 ? 0.38 / rms : 1.0;
  let postMean = 0;
  for (let i = 0; i < len; i++) {
    const v = ch[i] * targetGain;
    const clipped = Math.abs(v) > 0.75 ? Math.tanh(v) : v;
    ch[i] = clipped;
    postMean += clipped;
  }
  postMean /= len;
  for (let i = 0; i < len; i++) {
    ch[i] -= postMean;
  }

  return buf;
}

export function ensureNativeAeroBank(ctx: AudioContext): NativeAeroBankState | null {
  const c = ctx as AudioContextWithWindGraph;
  if (c.__physboxNativeAeroV1) {
    const old = c.__physboxNativeAeroV1;
    try { old.noiseSource?.stop(); } catch { /* ignore */ }
    try { old.noiseSource?.disconnect(); } catch { /* ignore */ }
    for (const sl of old.slots) {
      try { sl.propOsc?.stop(); } catch { /* ignore */ }
      try { sl.amOsc?.stop(); } catch { /* ignore */ }
      try { sl.spatial?.input?.disconnect(); } catch { /* ignore */ }
    }
    delete c.__physboxNativeAeroV1;
  }
  if (c.__physboxNativeAeroV2) return c.__physboxNativeAeroV2;
  const windBank = ensureNativeWindBank(ctx);
  if (!windBank) return null;

  const sharedBus = getSharedAcousticOutputBus(ctx);
  const now = finiteOr(ctx.currentTime, 0);

  let aeroNoiseSource: AudioBufferSourceNode | null = null;
  if (typeof ctx.createBuffer === 'function' && typeof ctx.createBufferSource === 'function') {
    aeroNoiseSource = ctx.createBufferSource();
    aeroNoiseSource.buffer = buildKolmogorovAeroNoiseBuffer(ctx);
    aeroNoiseSource.loop = true;
    aeroNoiseSource.start(now);
  }

  // Slow incommensurate atmospheric gust LFOs (0.23 Hz + 0.59 Hz) so outdoor wind
  // gently sweeps its resonant formant & breath envelope instead of droning statically
  const gustOscSlow = ctx.createOscillator();
  gustOscSlow.type = 'sine';
  gustOscSlow.frequency.setValueAtTime(0.23, now);
  gustOscSlow.start(now);

  const gustOscMed = ctx.createOscillator();
  gustOscMed.type = 'sine';
  gustOscMed.frequency.setValueAtTime(0.59, now);
  gustOscMed.start(now);

  const gustMix = ctx.createGain();
  gustMix.gain.setValueAtTime(1.0, now);
  const gSlowWeight = ctx.createGain();
  gSlowWeight.gain.setValueAtTime(0.68, now);
  const gMedWeight = ctx.createGain();
  gMedWeight.gain.setValueAtTime(0.32, now);
  gustOscSlow.connect(gSlowWeight);
  gustOscMed.connect(gMedWeight);
  gSlowWeight.connect(gustMix);
  gMedWeight.connect(gustMix);

  const slots: NativeAeroVoiceSlot[] = [];

  for (let i = 0; i < 8; i++) {
    const spatial = createSlotSpatialStage(ctx, sharedBus);

    // 1. Gutin Propeller PeriodicWave OR Understated Aeolian Breeze Sine Oscillator
    const propOsc = ctx.createOscillator();
    propOsc.type = 'sawtooth';
    propOsc.frequency.setValueAtTime(clampAudioFreq(ctx, 55.0 + i * 0.3), now);

    const aeolianDriftDepth = ctx.createGain();
    aeolianDriftDepth.gain.setValueAtTime(0, now);
    gustMix.connect(aeolianDriftDepth);
    aeolianDriftDepth.connect(propOsc.frequency);

    const propLowpass = ctx.createBiquadFilter();
    propLowpass.type = 'lowpass';
    propLowpass.frequency.setValueAtTime(clampAudioFreq(ctx, 2800), now);
    propLowpass.Q.setValueAtTime(0.65, now);

    const tonalGain = ctx.createGain();
    tonalGain.gain.setValueAtTime(0, now);

    propOsc.connect(propLowpass);
    propLowpass.connect(tonalGain);
    tonalGain.connect(spatial.input);

    // 2. Kolmogorov Outdoor Wind Whoosh / Strouhal Bandpass + Steep Butterworth Lowpass + Gust/Billow AM
    const strouhalFilter = ctx.createBiquadFilter();
    strouhalFilter.type = 'bandpass';
    strouhalFilter.frequency.setValueAtTime(clampAudioFreq(ctx, 220, 220, 45), now);
    strouhalFilter.Q.setValueAtTime(1.6, now);

    const aeroLowpass = ctx.createBiquadFilter();
    aeroLowpass.type = 'lowpass';
    aeroLowpass.frequency.setValueAtTime(clampAudioFreq(ctx, 560, 560, 110), now);
    aeroLowpass.Q.setValueAtTime(0.707, now);

    const noiseGain = ctx.createGain();
    noiseGain.gain.setValueAtTime(0, now);

    const amOsc = ctx.createOscillator();
    amOsc.type = 'sine';
    amOsc.frequency.setValueAtTime(4.0 + i * 0.17, now);

    const amDepth = ctx.createGain();
    amDepth.gain.setValueAtTime(0, now);
    amOsc.connect(amDepth);
    amDepth.connect(noiseGain.gain);

    const amFreqDepth = ctx.createGain();
    amFreqDepth.gain.setValueAtTime(0, now);
    amOsc.connect(amFreqDepth);
    amFreqDepth.connect(strouhalFilter.frequency);
    amFreqDepth.connect(aeroLowpass.frequency);

    const gustFormantDepth = ctx.createGain();
    gustFormantDepth.gain.setValueAtTime(0, now);
    gustMix.connect(gustFormantDepth);
    gustFormantDepth.connect(strouhalFilter.frequency);
    gustFormantDepth.connect(aeroLowpass.frequency);

    const gustGainDepth = ctx.createGain();
    gustGainDepth.gain.setValueAtTime(0, now);
    gustMix.connect(gustGainDepth);
    gustGainDepth.connect(noiseGain.gain);

    // 3. Band-Limited Cloth Billow / Weave Swish (Kolmogorov source -> bandpass -> lowpass, gated by billow AM; NEVER flat highpass hiss!)
    const rustleShelf = ctx.createBiquadFilter();
    rustleShelf.type = 'bandpass';
    rustleShelf.frequency.setValueAtTime(clampAudioFreq(ctx, 980), now);
    rustleShelf.Q.setValueAtTime(1.35, now);

    const rustleLowpass = ctx.createBiquadFilter();
    rustleLowpass.type = 'lowpass';
    rustleLowpass.frequency.setValueAtTime(clampAudioFreq(ctx, 1450), now);
    rustleLowpass.Q.setValueAtTime(0.707, now);

    const rustleGain = ctx.createGain();
    rustleGain.gain.setValueAtTime(0, now);

    const rustleAmDepth = ctx.createGain();
    rustleAmDepth.gain.setValueAtTime(0, now);
    amOsc.connect(rustleAmDepth);
    rustleAmDepth.connect(rustleGain.gain);

    if (aeroNoiseSource) {
      aeroNoiseSource.connect(strouhalFilter);
      strouhalFilter.connect(aeroLowpass);
      aeroLowpass.connect(noiseGain);
      noiseGain.connect(spatial.input);

      aeroNoiseSource.connect(rustleShelf);
      rustleShelf.connect(rustleLowpass);
      rustleLowpass.connect(rustleGain);
      rustleGain.connect(spatial.input);
    }

    propOsc.start(now);
    amOsc.start(now);

    slots.push({
      id: '',
      wasActive: false,
      lastWaveSig: '',
      propOsc,
      propLowpass,
      tonalGain,
      aeolianDriftDepth,
      strouhalFilter,
      aeroLowpass,
      noiseGain,
      amOsc,
      amDepth,
      amFreqDepth,
      gustFormantDepth,
      gustGainDepth,
      rustleShelf,
      rustleLowpass,
      rustleGain,
      rustleAmDepth,
      spatial,
    });
  }

  const aeroBank: NativeAeroBankState = {
    noiseSource: aeroNoiseSource,
    gustOscSlow,
    gustOscMed,
    slots,
  };
  c.__physboxNativeAeroV2 = aeroBank;
  return aeroBank;
}

export function postWorkletAeroUpdate(ctx: AudioContext, voices: SpatialAeroSynthParams[]): void {
  const activeVoices: SpatialAeroSynthParams[] = [];
  for (let i = 0; i < voices.length; i++) {
    const v = voices[i];
    if (v && v.active) activeVoices.push(v);
  }
  const c = ctx as AudioContextWithWindGraph;
  if (activeVoices.length === 0 && !c.__physboxNativeAeroV2) return;
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }
  const bank = ensureNativeAeroBank(ctx);
  if (!bank) return;

  const now = finiteOr(ctx.currentTime, 0);
  let usedMask = 0;

  if (activeVoices.length > bank.slots.length) {
    activeVoices.sort(
      (a, b) =>
        finiteOr(b.tonalGain, 0) + finiteOr(b.noiseGain, 0) + finiteOr(b.rustleGain, 0) + finiteOr(b.aeolianGain, 0) -
        (finiteOr(a.tonalGain, 0) + finiteOr(a.noiseGain, 0) + finiteOr(a.rustleGain, 0) + finiteOr(a.aeolianGain, 0)),
    );
    activeVoices.length = bank.slots.length;
  }

  for (let vIdx = 0; vIdx < activeVoices.length; vIdx++) {
    const v = activeVoices[vIdx];
    let idx = -1;
    for (let i = 0; i < bank.slots.length; i++) {
      if ((usedMask & (1 << i)) === 0 && bank.slots[i].id === v.id) { idx = i; break; }
    }
    if (idx === -1) {
      for (let i = 0; i < bank.slots.length; i++) {
        if ((usedMask & (1 << i)) === 0 && !bank.slots[i].wasActive) { idx = i; break; }
      }
    }
    if (idx === -1) {
      for (let i = 0; i < bank.slots.length; i++) {
        if ((usedMask & (1 << i)) === 0) { idx = i; break; }
      }
    }
    if (idx === -1) continue;
    usedMask |= 1 << idx;

    const slot = bank.slots[idx];
    const isNewId = slot.id !== v.id;
    slot.id = v.id;
    const isFresh = !slot.wasActive || isNewId;

    const bpfHz = clampAudioFreq(ctx, v.bpfHz, 55, 18);
    const hw = Array.isArray(v.harmonicWeights) ? v.harmonicWeights : [];
    const aeolianGainVal = safeClamp(v.aeolianGain, 0, 0, 0.12);

    // 1. Tonal Gutin Propeller Branch OR Understated Aeolian Breeze Hum
    if (v.tonalActive && finiteOr(v.bpfHz, 0) >= 22 && hw.length > 0) {
      const waveSig = buildHarmonicWaveSig('a', hw, hw.length, 30);
      if (isFresh || slot.lastWaveSig !== waveSig) {
        let wave = getCachedPeriodicWave(ctx, waveSig);
        if (!wave) {
          const nHarm = hw.length + 1;
          const real = new Float32Array(new ArrayBuffer(nHarm * 4));
          const imag = new Float32Array(new ArrayBuffer(nHarm * 4));
          for (let h = 0; h < hw.length; h++) {
            const n = h + 1;
            const w = safeClamp(hw[h], 0, -4, 4);
            const phase = -0.75 + n * 0.23;
            real[n] = w * Math.cos(phase);
            imag[n] = w * Math.sin(phase);
          }
          wave = safePeriodicWave(ctx, real, imag) ?? undefined;
          if (wave) setCachedPeriodicWave(ctx, waveSig, wave);
        }
        if (wave) {
          slot.propOsc.setPeriodicWave(wave);
          slot.lastWaveSig = waveSig;
        }
      }

      const stallRough = safeClamp(v.stallRoughness, 0, 0, 1);
      const rawLpHz = Math.min(8500, Math.max(650, bpfHz * (5.5 + 8.0 * (1 - stallRough))));
      const lpHz = clampAudioFreq(ctx, rawLpHz, 2800, 120);
      slot.aeolianDriftDepth.gain.setTargetAtTime(0, now, 0.015);
      if (isFresh) {
        cancelParamHold(slot.propOsc.frequency, now);
        slot.propOsc.frequency.setValueAtTime(bpfHz, now);
        slot.propLowpass.frequency.setValueAtTime(lpHz, now);
      } else {
        slot.propOsc.frequency.setTargetAtTime(bpfHz, now, 0.018);
        slot.propLowpass.frequency.setTargetAtTime(lpHz, now, 0.022);
      }
      slot.tonalGain.gain.setTargetAtTime(safeClamp(v.tonalGain, 0, 0, 1.0), now, 0.018);
    } else if (aeolianGainVal > 0.0008) {
      if (slot.lastWaveSig !== '__aeolian_sine__') {
        slot.propOsc.type = 'sine';
        slot.lastWaveSig = '__aeolian_sine__';
      }
      const aeolHz = clampAudioFreq(ctx, v.aeolianFreqHz ?? v.noiseCenterHz, 165, 55);
      const aeolLpHz = clampAudioFreq(ctx, aeolHz * 2.1, 350, 120);
      slot.aeolianDriftDepth.gain.setTargetAtTime(aeolHz * 0.035, now, 0.040);
      if (isFresh) {
        cancelParamHold(slot.propOsc.frequency, now);
        slot.propOsc.frequency.setValueAtTime(aeolHz, now);
        slot.propLowpass.frequency.setValueAtTime(aeolLpHz, now);
      } else {
        slot.propOsc.frequency.setTargetAtTime(aeolHz, now, 0.045);
        slot.propLowpass.frequency.setTargetAtTime(aeolLpHz, now, 0.045);
      }
      slot.tonalGain.gain.setTargetAtTime(aeolianGainVal, now, 0.035);
    } else {
      slot.aeolianDriftDepth.gain.setTargetAtTime(0, now, 0.015);
      slot.tonalGain.gain.setTargetAtTime(0, now, 0.014);
    }

    // 2. Kolmogorov Wind Whoosh + Steep Lowpass + Gust Breath & Kármán Billow / Blade-Pass AM
    const strouhalHz = clampAudioFreq(ctx, v.noiseCenterHz, 220, 45);
    const strouhalQ = safeClamp(v.noiseQ, 1.5, 0.2, 18);
    const aeroLpHz = clampAudioFreq(
      ctx,
      v.lowpassHz ?? Math.min(2400, strouhalHz * 2.0 + 180),
      580,
      110,
    );
    const noiseGainVal = safeClamp(v.noiseGain, 0, 0, 1.0);
    if (isFresh) {
      cancelParamHold(slot.strouhalFilter.frequency, now);
      slot.strouhalFilter.frequency.setValueAtTime(strouhalHz, now);
      cancelParamHold(slot.strouhalFilter.Q, now);
      slot.strouhalFilter.Q.setValueAtTime(strouhalQ, now);
      cancelParamHold(slot.aeroLowpass.frequency, now);
      slot.aeroLowpass.frequency.setValueAtTime(aeroLpHz, now);
    } else {
      slot.strouhalFilter.frequency.setTargetAtTime(strouhalHz, now, 0.028);
      slot.strouhalFilter.Q.setTargetAtTime(strouhalQ, now, 0.025);
      slot.aeroLowpass.frequency.setTargetAtTime(aeroLpHz, now, 0.028);
    }

    const amRate = safeClamp(v.amRateHz, 0, 0, 48);
    const amDepth = safeClamp(v.amDepth, 0, 0, 1);
    const hasBillowAm = amRate >= 0.4 && amDepth > 0.01 && noiseGainVal > 0.001;
    // Deep rhythmic raised-cosine-like billow modulation (`whuff-whuff`) without negative gain inversion
    const baseNoiseGain = hasBillowAm ? noiseGainVal * (1 - 0.44 * amDepth) : noiseGainVal;
    slot.noiseGain.gain.setTargetAtTime(baseNoiseGain, now, 0.020);

    // Floor & Nyquist headroom guard for combined A-rate modulation (amFreqDepth + gustFormantDepth)
    // feeding both strouhalFilter.frequency and aeroLowpass.frequency
    const nyquistSafe = getNyquistSafe(ctx);
    const minAeroFilterHz = Math.min(strouhalHz, aeroLpHz);
    const maxAeroFilterHz = Math.max(strouhalHz, aeroLpHz);
    const maxCombinedAeroModHz = Math.min(
      0.42 * minAeroFilterHz,
      Math.max(0, nyquistSafe - maxAeroFilterHz),
    );
    const hasGustFormant = !v.tonalActive && noiseGainVal > 0.001;
    const rawAmFreqDepth = hasBillowAm ? strouhalHz * 0.24 * amDepth : 0;
    const rawGustFormantDepth = hasGustFormant ? strouhalHz * 0.18 : 0;
    const rawCombinedMod = rawAmFreqDepth + rawGustFormantDepth;
    const aeroModScale =
      rawCombinedMod > maxCombinedAeroModHz && rawCombinedMod > 0
        ? maxCombinedAeroModHz / rawCombinedMod
        : 1;
    const safeAmFreqDepth = rawAmFreqDepth * aeroModScale;
    const safeGustFormantDepth = rawGustFormantDepth * aeroModScale;

    if (hasBillowAm) {
      slot.amOsc.frequency.setTargetAtTime(amRate, now, 0.025);
      slot.amDepth.gain.setTargetAtTime(noiseGainVal * amDepth * 0.50, now, 0.020);
    } else {
      slot.amDepth.gain.setTargetAtTime(0, now, 0.016);
    }

    if (hasGustFormant) {
      slot.gustGainDepth.gain.setTargetAtTime(baseNoiseGain * 0.22, now, 0.045);
    } else {
      slot.gustGainDepth.gain.setTargetAtTime(0, now, 0.020);
    }

    if (isFresh) {
      cancelParamHold(slot.amFreqDepth.gain, now);
      slot.amFreqDepth.gain.setValueAtTime(safeAmFreqDepth, now);
      cancelParamHold(slot.gustFormantDepth.gain, now);
      slot.gustFormantDepth.gain.setValueAtTime(safeGustFormantDepth, now);
    } else {
      slot.amFreqDepth.gain.setTargetAtTime(safeAmFreqDepth, now, hasBillowAm ? 0.025 : 0.016);
      slot.gustFormantDepth.gain.setTargetAtTime(safeGustFormantDepth, now, hasGustFormant ? 0.045 : 0.020);
    }

    // 3. Band-Limited Cloth Fold / Weave Swish (modulated by billow AM, zero high-kHz white hiss!)
    const rustleGainVal = safeClamp(v.rustleGain, 0, 0, 0.8);
    if (rustleGainVal > 0.001) {
      const effRustleHz = clampAudioFreq(ctx, 320 + 0.20 * finiteOr(v.rustleFreqHz, 3200), 920, 220);
      const effRustleLpHz = clampAudioFreq(ctx, effRustleHz * 1.28, 1300, 280);
      const effRustleBase = rustleGainVal * 0.36 * (hasBillowAm ? 1 - 0.48 * amDepth : 1);
      slot.rustleShelf.frequency.setTargetAtTime(effRustleHz, now, 0.024);
      slot.rustleLowpass.frequency.setTargetAtTime(effRustleLpHz, now, 0.024);
      slot.rustleGain.gain.setTargetAtTime(effRustleBase, now, 0.020);
      slot.rustleAmDepth.gain.setTargetAtTime(
        hasBillowAm ? rustleGainVal * 0.36 * amDepth * 0.56 : 0,
        now,
        0.020,
      );
    } else {
      slot.rustleGain.gain.setTargetAtTime(0, now, 0.015);
      slot.rustleAmDepth.gain.setTargetAtTime(0, now, 0.015);
    }

    slot.spatial.apply(
      { pan: v.pan, distanceGain: v.distanceGain, airLowpassHz: v.airLowpassHz, itdSec: v.itdSec },
      now,
      isFresh,
    );
    slot.wasActive = true;
  }

  for (let i = 0; i < bank.slots.length; i++) {
    if ((usedMask & (1 << i)) === 0) {
      const slot = bank.slots[i];
      if (slot.wasActive) {
        slot.tonalGain.gain.setTargetAtTime(0, now, 0.018);
        slot.aeolianDriftDepth.gain.setTargetAtTime(0, now, 0.016);
        slot.noiseGain.gain.setTargetAtTime(0, now, 0.018);
        slot.amDepth.gain.setTargetAtTime(0, now, 0.016);
        slot.amFreqDepth.gain.setTargetAtTime(0, now, 0.016);
        slot.gustFormantDepth.gain.setTargetAtTime(0, now, 0.016);
        slot.gustGainDepth.gain.setTargetAtTime(0, now, 0.016);
        slot.rustleGain.gain.setTargetAtTime(0, now, 0.016);
        slot.rustleAmDepth.gain.setTargetAtTime(0, now, 0.016);
        slot.wasActive = false;
      }
    }
  }
}

export function postWorkletAeroSnap(
  ctx: AudioContext,
  snap: SpatialSnapSynthParams,
  spatial?: Partial<SpatialAcousticParams> | null,
): void {
  const gain = safeClamp(snap?.gain, 0, 0, 1.2);
  if (!snap || !snap.active || gain <= 0.002) return;
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }
  if (typeof ctx.createBuffer !== 'function' || typeof ctx.createBufferSource !== 'function') return;

  const sharedBus = getSharedAcousticOutputBus(ctx);
  const sr = ctx.sampleRate && Number.isFinite(ctx.sampleRate) && ctx.sampleRate > 0 ? ctx.sampleRate : 48000;
  const now = finiteOr(ctx.currentTime, 0);
  const tau = safeClamp(snap.durationSec, 0.0015, 0.0003, 0.020);
  const totalDur = Math.max(0.018, tau * 12);
  const len = Math.max(64, Math.ceil(sr * totalDur));
  const buf = ctx.createBuffer(1, len, sr);
  const ch = buf.getChannelData(0);

  let seed =
    (Math.imul(Math.round((snap.impulseNs ?? 0.045) * 1e6), 2654435761) ^
      Math.round(snap.centerHz * 17) ^
      (snap.seq ?? 0)) |
    1;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    let nWave: number;
    if (t < tau) {
      const u = t / tau;
      const rise = u < 0.14 ? u / 0.14 : 1.0 - 1.78 * ((u - 0.14) / 0.86);
      nWave = rise;
    } else {
      const dt = (t - tau) / tau;
      nWave = -0.45 * Math.exp(-dt * 1.45) * Math.cos(dt * 2.2);
    }
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    const white = seed / 2147483648;
    const tailEnv = Math.exp(-t / (tau * 2.8));
    ch[i] = nWave + 0.28 * white * tailEnv;
  }

  const src = ctx.createBufferSource();
  src.buffer = buf;

  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.setValueAtTime(clampAudioFreq(ctx, snap.centerHz, 1200, 80), now);
  bp.Q.setValueAtTime(safeClamp(snap.bandpassQ, 1.2, 0.2, 18), now);

  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(clampAudioFreq(ctx, snap.lowpassHz, 2400, 120), now);
  lp.Q.setValueAtTime(0.8, now);

  const outGain = ctx.createGain();
  outGain.gain.setValueAtTime(gain, now);

  // Parallel low-mid Curle air-displacement dipole billow-thump bandpass (115–340 Hz, Q = 1.4)
  const thumpBp = ctx.createBiquadFilter();
  thumpBp.type = 'bandpass';
  const rawThumpHz = safeClamp(0.22 * snap.centerHz, 165, 115, 340);
  thumpBp.frequency.setValueAtTime(clampAudioFreq(ctx, rawThumpHz, 165, 60), now);
  thumpBp.Q.setValueAtTime(1.4, now);

  const thumpGain = ctx.createGain();
  thumpGain.gain.setValueAtTime(gain * 0.32, now);

  const resolvedSpatial = spatial ?? (
    snap.pan !== undefined ||
    snap.distanceGain !== undefined ||
    snap.airLowpassHz !== undefined ||
    snap.itdSec !== undefined
      ? {
          pan: snap.pan,
          distanceGain: snap.distanceGain,
          airLowpassHz: snap.airLowpassHz,
          itdSec: snap.itdSec,
        }
      : null
  );
  const spatialSend = createSpatialSend(ctx, sharedBus, resolvedSpatial);

  src.connect(bp);
  bp.connect(lp);
  lp.connect(outGain);
  outGain.connect(spatialSend.input);

  src.connect(thumpBp);
  thumpBp.connect(thumpGain);
  thumpGain.connect(spatialSend.input);

  src.start(now);
  src.onended = () => {
    try { src.disconnect(); } catch { /* ignore */ }
    try { bp.disconnect(); } catch { /* ignore */ }
    try { lp.disconnect(); } catch { /* ignore */ }
    try { outGain.disconnect(); } catch { /* ignore */ }
    try { thumpBp.disconnect(); } catch { /* ignore */ }
    try { thumpGain.disconnect(); } catch { /* ignore */ }
    spatialSend.disconnect();
  };
}

export function postWorkletAeroSilence(ctx: AudioContext | null): void {
  if (!ctx) return;
  const c = ctx as AudioContextWithWindGraph;
  const bank = c.__physboxNativeAeroV2;
  if (!bank) return;
  const now = finiteOr(ctx.currentTime, 0);
  for (const slot of bank.slots) {
    cancelParamHold(slot.tonalGain.gain, now);
    slot.tonalGain.gain.setTargetAtTime(0, now, 0.010);
    cancelParamHold(slot.aeolianDriftDepth.gain, now);
    slot.aeolianDriftDepth.gain.setTargetAtTime(0, now, 0.010);
    cancelParamHold(slot.noiseGain.gain, now);
    slot.noiseGain.gain.setTargetAtTime(0, now, 0.010);
    cancelParamHold(slot.amDepth.gain, now);
    slot.amDepth.gain.setTargetAtTime(0, now, 0.010);
    cancelParamHold(slot.amFreqDepth.gain, now);
    slot.amFreqDepth.gain.setTargetAtTime(0, now, 0.010);
    cancelParamHold(slot.gustFormantDepth.gain, now);
    slot.gustFormantDepth.gain.setTargetAtTime(0, now, 0.010);
    cancelParamHold(slot.gustGainDepth.gain, now);
    slot.gustGainDepth.gain.setTargetAtTime(0, now, 0.010);
    cancelParamHold(slot.rustleGain.gain, now);
    slot.rustleGain.gain.setTargetAtTime(0, now, 0.010);
    cancelParamHold(slot.rustleAmDepth.gain, now);
    slot.rustleAmDepth.gain.setTargetAtTime(0, now, 0.010);
    slot.wasActive = false;
  }
}

// ---------------------------------------------------------------------------
// Starter #2: 6-Slot Continuous Rolling / Scraping / Squeal / Singing-Rim Bank
// ---------------------------------------------------------------------------

export function ensureNativeFrictionBank(ctx: AudioContext): NativeFrictionBankState | null {
  const c = ctx as AudioContextWithWindGraph;
  if (c.__physboxNativeFrictionV1) return c.__physboxNativeFrictionV1;
  const windBank = ensureNativeWindBank(ctx);
  if (!windBank) return null;

  const sharedBus = getSharedAcousticOutputBus(ctx);
  const now = finiteOr(ctx.currentTime, 0);
  const slots: NativeFrictionVoiceSlot[] = [];

  for (let i = 0; i < 6; i++) {
    const spatial = createSlotSpatialStage(ctx, sharedBus);

    // 1. Fractal Surface-Roughness & Hertzian Contact-Patch Noise Branch
    const noiseBandpass = ctx.createBiquadFilter();
    noiseBandpass.type = 'bandpass';
    noiseBandpass.frequency.setValueAtTime(clampAudioFreq(ctx, 650), now);
    noiseBandpass.Q.setValueAtTime(1.2, now);

    const patchLowpass = ctx.createBiquadFilter();
    patchLowpass.type = 'lowpass';
    patchLowpass.frequency.setValueAtTime(clampAudioFreq(ctx, 2200), now);
    patchLowpass.Q.setValueAtTime(0.707, now);

    const noiseGain = ctx.createGain();
    noiseGain.gain.setValueAtTime(0, now);

    const grainOsc = ctx.createOscillator();
    grainOsc.type = 'triangle';
    grainOsc.frequency.setValueAtTime(14.0 + i * 0.7, now);

    const grainDepth = ctx.createGain();
    grainDepth.gain.setValueAtTime(0, now);
    grainOsc.connect(grainDepth);
    grainDepth.connect(noiseGain.gain);

    // 2. Stribeck Stick-Slip Squeal / Singing-Rim Quadrupole Dual-Oscillator Branch
    const tonalOsc1 = ctx.createOscillator();
    tonalOsc1.type = 'sine';
    tonalOsc1.frequency.setValueAtTime(clampAudioFreq(ctx, 440), now);

    const tonalOsc2 = ctx.createOscillator();
    tonalOsc2.type = 'sine';
    tonalOsc2.frequency.setValueAtTime(clampAudioFreq(ctx, 442), now);

    const tMix1 = ctx.createGain();
    tMix1.gain.setValueAtTime(0.62, now);
    const tMix2 = ctx.createGain();
    tMix2.gain.setValueAtTime(0.38, now);

    const tonalDriveGain = ctx.createGain();
    tonalDriveGain.gain.setValueAtTime(0.5, now);

    const tonalShaper = ctx.createWaveShaper();
    tonalShaper.curve = windBank.softSatCurve;
    tonalShaper.oversample = '2x';

    const tonalGain = ctx.createGain();
    tonalGain.gain.setValueAtTime(0, now);

    tonalOsc1.connect(tMix1);
    tonalOsc2.connect(tMix2);
    tMix1.connect(tonalDriveGain);
    tMix2.connect(tonalDriveGain);
    tonalDriveGain.connect(tonalShaper);
    tonalShaper.connect(tonalGain);

    // 3. Structural Modal Resonator Peaks + 3D Body FIR Routing
    const exciterMix = ctx.createGain();
    exciterMix.gain.setValueAtTime(1.0, now);

    if (windBank.noiseSource) {
      windBank.noiseSource.connect(noiseBandpass);
      noiseBandpass.connect(patchLowpass);
      patchLowpass.connect(noiseGain);
      noiseGain.connect(exciterMix);
    }
    tonalGain.connect(exciterMix);

    const modePeak1 = ctx.createBiquadFilter();
    modePeak1.type = 'peaking';
    modePeak1.frequency.setValueAtTime(clampAudioFreq(ctx, 440), now);
    modePeak1.Q.setValueAtTime(4.0, now);
    modePeak1.gain.setValueAtTime(6.0, now);

    const modePeak2 = ctx.createBiquadFilter();
    modePeak2.type = 'peaking';
    modePeak2.frequency.setValueAtTime(clampAudioFreq(ctx, 980), now);
    modePeak2.Q.setValueAtTime(3.2, now);
    modePeak2.gain.setValueAtTime(4.0, now);

    const dryModalGain = ctx.createGain();
    dryModalGain.gain.setValueAtTime(0.92, now);

    const wetIrGain = ctx.createGain();
    wetIrGain.gain.setValueAtTime(0, now);

    const voiceGain = ctx.createGain();
    voiceGain.gain.setValueAtTime(1.0, now);

    exciterMix.connect(modePeak1);
    modePeak1.connect(modePeak2);
    modePeak2.connect(dryModalGain);
    dryModalGain.connect(voiceGain);
    wetIrGain.connect(voiceGain);
    voiceGain.connect(spatial.input);

    grainOsc.start(now);
    tonalOsc1.start(now);
    tonalOsc2.start(now);

    slots.push({
      id: '',
      wasActive: false,
      lastIrSig: '',
      releaseTauSec: 0.065,
      noiseBandpass,
      patchLowpass,
      noiseGain,
      grainOsc,
      grainDepth,
      tonalOsc1,
      tonalOsc2,
      tonalDriveGain,
      tonalShaper,
      tonalGain,
      exciterMix,
      modePeak1,
      modePeak2,
      dryModalGain,
      bodyConvolver: null,
      wetIrGain,
      voiceGain,
      rimWorklet: null,
      spatial,
    });
  }

  const frictionBank: NativeFrictionBankState = { slots, workletState: 'idle' };
  c.__physboxNativeFrictionV1 = frictionBank;

  // Asynchronously upgrade singing-rim slots to the physical Stribeck-coupled doublet ODE AudioWorklet
  // when running in a browser context that supports `AudioWorklet`. Falls back seamlessly to native oscillators.
  if (
    typeof ctx.audioWorklet?.addModule === 'function' &&
    typeof AudioWorkletNode === 'function'
  ) {
    frictionBank.workletState = 'loading';
    void ctx.audioWorklet
      .addModule('/rimSingingProcessor.js')
      .then(() => {
        for (const slot of frictionBank.slots) {
          try {
            const node = new AudioWorkletNode(ctx, 'rim-singing-processor', {
              numberOfInputs: 0,
              numberOfOutputs: 1,
              outputChannelCount: [1],
            });
            node.connect(slot.exciterMix);
            slot.rimWorklet = node;
          } catch {
            // Keep native fallback for this slot
          }
        }
        frictionBank.workletState = 'ready';
      })
      .catch(() => {
        frictionBank.workletState = 'failed';
      });
  }

  return frictionBank;
}

export function postWorkletFrictionUpdate(
  ctx: AudioContext,
  voices: WorkletFrictionVoicePayload[],
): void {
  const activeVoices: WorkletFrictionVoicePayload[] = [];
  for (let i = 0; i < voices.length; i++) {
    const v = voices[i];
    if (v && v.active && (finiteOr(v.noiseGain, 0) >= 0.0015 || finiteOr(v.tonalGain, 0) >= 0.0015)) {
      activeVoices.push(v);
    }
  }
  const c = ctx as AudioContextWithWindGraph;
  if (activeVoices.length === 0 && !c.__physboxNativeFrictionV1) return;
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }
  const bank = ensureNativeFrictionBank(ctx);
  if (!bank) return;

  const now = finiteOr(ctx.currentTime, 0);
  let usedMask = 0;

  if (activeVoices.length > bank.slots.length) {
    activeVoices.sort(
      (a, b) =>
        finiteOr(b.noiseGain, 0) + finiteOr(b.tonalGain, 0) -
        (finiteOr(a.noiseGain, 0) + finiteOr(a.tonalGain, 0)),
    );
    activeVoices.length = bank.slots.length;
  }

  for (let vIdx = 0; vIdx < activeVoices.length; vIdx++) {
    const v = activeVoices[vIdx];
    let idx = -1;
    for (let i = 0; i < bank.slots.length; i++) {
      if ((usedMask & (1 << i)) === 0 && bank.slots[i].id === v.id) { idx = i; break; }
    }
    if (idx === -1) {
      for (let i = 0; i < bank.slots.length; i++) {
        if ((usedMask & (1 << i)) === 0 && !bank.slots[i].wasActive) { idx = i; break; }
      }
    }
    if (idx === -1) {
      for (let i = 0; i < bank.slots.length; i++) {
        if ((usedMask & (1 << i)) === 0) { idx = i; break; }
      }
    }
    if (idx === -1) continue;
    usedMask |= 1 << idx;

    const slot = bank.slots[idx];
    const isNewId = slot.id !== v.id;
    slot.id = v.id;
    const isFresh = !slot.wasActive || isNewId;
    const tau = safeClamp(v.attackTauSec, 0.020, 0.008, 0.45);
    slot.releaseTauSec = safeClamp(v.releaseTauSec, 0.065, 0.015, 2.6);

    // Hot-swap 3D body FIR convolver, disconnecting cleanly when absent
    const wantIr = !!(v.bodyIr && v.bodyIr.length > 0 && v.bodyIrSig);
    if (!wantIr && slot.bodyConvolver) {
      try { slot.exciterMix.disconnect(slot.bodyConvolver); } catch { /* ignore */ }
      try { slot.bodyConvolver.disconnect(); } catch { /* ignore */ }
      slot.bodyConvolver = null;
      slot.lastIrSig = '';
    } else if (wantIr && v.bodyIr && v.bodyIrSig && slot.lastIrSig !== v.bodyIrSig) {
      if (slot.bodyConvolver) {
        try { slot.exciterMix.disconnect(slot.bodyConvolver); } catch { /* ignore */ }
        try { slot.bodyConvolver.disconnect(); } catch { /* ignore */ }
      }
      const nextConv = createResampledConvolver(ctx, v.bodyIr, 48000, v.bodyIrRight ?? null);
      slot.bodyConvolver = nextConv;
      if (nextConv) {
        slot.exciterMix.connect(nextConv);
        nextConv.connect(slot.wetIrGain);
        slot.lastIrSig = v.bodyIrSig;
      } else {
        slot.lastIrSig = '';
      }
    }

    if (wantIr && slot.bodyConvolver) {
      slot.dryModalGain.gain.setTargetAtTime(0.58, now, 0.018);
      slot.wetIrGain.gain.setTargetAtTime(1.35, now, 0.018);
    } else {
      slot.dryModalGain.gain.setTargetAtTime(0.95, now, 0.018);
      slot.wetIrGain.gain.setTargetAtTime(0, now, 0.018);
    }

    // Resonator modal peaks
    const m1Hz = clampAudioFreq(ctx, v.mode1Hz, 440, 55);
    const m2Hz = clampAudioFreq(ctx, v.mode2Hz, 980, 90);
    const m1Q = safeClamp(v.mode1Q, 4.0, 0.5, 24);
    const m2Q = safeClamp(v.mode2Q, 3.2, 0.5, 20);
    const m1Gain = safeClamp(v.mode1GainDb, 6.0, -12, 18);
    const m2Gain = safeClamp(v.mode2GainDb, 4.0, -12, 16);

    // Broadband roughness branch
    const nCenterHz = clampAudioFreq(ctx, v.noiseCenterHz, 650, 50);
    const pLpHz = clampAudioFreq(ctx, v.patchLowpassHz, 2200, 90);
    const nQ = safeClamp(v.noiseQ, 1.2, 0.25, 18);
    const nGain = safeClamp(v.noiseGain, 0, 0, 0.65);
    const gRate = safeClamp(v.grainRateHz, 12, 0.5, 55);
    const gDepth = safeClamp(v.grainDepth, 0, 0, 1);

    if (isFresh) {
      slot.modePeak1.frequency.setValueAtTime(m1Hz, now);
      slot.modePeak1.Q.setValueAtTime(m1Q, now);
      slot.modePeak1.gain.setValueAtTime(m1Gain, now);
      slot.modePeak2.frequency.setValueAtTime(m2Hz, now);
      slot.modePeak2.Q.setValueAtTime(m2Q, now);
      slot.modePeak2.gain.setValueAtTime(m2Gain, now);
      slot.noiseBandpass.frequency.setValueAtTime(nCenterHz, now);
      slot.noiseBandpass.Q.setValueAtTime(nQ, now);
      slot.patchLowpass.frequency.setValueAtTime(pLpHz, now);
    } else {
      slot.modePeak1.frequency.setTargetAtTime(m1Hz, now, 0.020);
      slot.modePeak1.Q.setTargetAtTime(m1Q, now, 0.020);
      slot.modePeak1.gain.setTargetAtTime(m1Gain, now, 0.020);
      slot.modePeak2.frequency.setTargetAtTime(m2Hz, now, 0.020);
      slot.modePeak2.Q.setTargetAtTime(m2Q, now, 0.020);
      slot.modePeak2.gain.setTargetAtTime(m2Gain, now, 0.020);
      slot.noiseBandpass.frequency.setTargetAtTime(nCenterHz, now, 0.018);
      slot.noiseBandpass.Q.setTargetAtTime(nQ, now, 0.018);
      slot.patchLowpass.frequency.setTargetAtTime(pLpHz, now, 0.018);
    }

    slot.noiseGain.gain.setTargetAtTime(nGain, now, 0.018);
    if (gDepth > 0.02 && nGain > 0.002) {
      slot.grainOsc.frequency.setTargetAtTime(gRate, now, 0.025);
      slot.grainDepth.gain.setTargetAtTime(nGain * gDepth * 0.48, now, 0.020);
    } else {
      slot.grainDepth.gain.setTargetAtTime(0, now, 0.015);
    }

    // Tonal stick-slip / singing-rim branch:
    // Prefer the physical Stribeck-coupled doublet ODE AudioWorklet for `rim_singing` when loaded;
    // fall back to the native dual-oscillator branch for `stick_slip_squeal` or headless contexts.
    const useRimWorklet = v.regime === 'rim_singing' && !!v.rimPhysics && !!slot.rimWorklet;
    if (useRimWorklet && slot.rimWorklet && v.rimPhysics) {
      slot.rimWorklet.port.postMessage({
        type: 'UPDATE',
        ...v.rimPhysics,
      });
      slot.tonalGain.gain.setTargetAtTime(0, now, 0.015);
    } else {
      if (slot.rimWorklet) {
        slot.rimWorklet.port.postMessage({ type: 'RELEASE' });
      }
      const tGain = v.tonalActive ? safeClamp(v.tonalGain, 0, 0, 0.65) : 0;
      if (v.tonalActive && tGain > 0.001) {
        const f1 = clampAudioFreq(ctx, v.tonalFreqHz, 440, 55);
        const f2 = clampAudioFreq(ctx, v.tonalBeatFreqHz, f1 * 1.005, 55);
        slot.tonalOsc1.type = v.regime === 'stick_slip_squeal' ? 'sawtooth' : 'sine';
        slot.tonalOsc2.type = 'sine';
        if (isFresh) {
          cancelParamHold(slot.tonalOsc1.frequency, now);
          slot.tonalOsc1.frequency.setValueAtTime(f1, now);
          cancelParamHold(slot.tonalOsc2.frequency, now);
          slot.tonalOsc2.frequency.setValueAtTime(f2, now);
        } else {
          slot.tonalOsc1.frequency.setTargetAtTime(f1, now, 0.014);
          slot.tonalOsc2.frequency.setTargetAtTime(f2, now, 0.014);
        }
        slot.tonalDriveGain.gain.setTargetAtTime(safeClamp(v.tonalDrive, 0.5, 0.2, 2.4), now, 0.020);
        slot.tonalGain.gain.setTargetAtTime(tGain, now, tau);
      } else {
        slot.tonalGain.gain.setTargetAtTime(0, now, 0.022);
      }
    }

    slot.voiceGain.gain.setTargetAtTime(1.0, now, 0.012);
    slot.spatial.apply(
      { pan: v.pan, distanceGain: v.distanceGain, airLowpassHz: v.airLowpassHz, itdSec: v.itdSec },
      now,
      isFresh,
    );
    slot.wasActive = true;
  }

  for (let i = 0; i < bank.slots.length; i++) {
    if ((usedMask & (1 << i)) === 0) {
      const slot = bank.slots[i];
      if (slot.wasActive) {
        // Friction noise stops immediately as contact lifts; Stribeck modal ODEs ring out freely at their exact Q_k!
        if (slot.rimWorklet) {
          slot.rimWorklet.port.postMessage({ type: 'RELEASE' });
        }
        slot.noiseGain.gain.setTargetAtTime(0, now, 0.016);
        slot.grainDepth.gain.setTargetAtTime(0, now, 0.014);
        slot.tonalGain.gain.setTargetAtTime(0, now, slot.releaseTauSec);
        slot.wasActive = false;
      }
    }
  }
}

export function postWorkletFrictionSilence(ctx: AudioContext | null): void {
  if (!ctx) return;
  const c = ctx as AudioContextWithWindGraph;
  const bank = c.__physboxNativeFrictionV1;
  if (!bank) return;
  const now = finiteOr(ctx.currentTime, 0);
  for (const slot of bank.slots) {
    if (slot.rimWorklet) {
      slot.rimWorklet.port.postMessage({ type: 'SILENCE' });
    }
    cancelParamHold(slot.noiseGain.gain, now);
    slot.noiseGain.gain.setTargetAtTime(0, now, 0.010);
    cancelParamHold(slot.grainDepth.gain, now);
    slot.grainDepth.gain.setTargetAtTime(0, now, 0.008);
    cancelParamHold(slot.tonalGain.gain, now);
    slot.tonalGain.gain.setTargetAtTime(0, now, 0.012);
    slot.wasActive = false;
  }
}

// ---------------------------------------------------------------------------
// VK-Modal (von Kármán Cubic-Coupled Modal ODEs) AudioWorklet Pool
// ---------------------------------------------------------------------------

interface VkPlateSlot {
  id: string;
  worklet: AudioWorkletNode;
  voiceGain: GainNode;
  spatial: SpatialAudioStage;
  lastTriggeredAtAudioTime: number;
  expiresAtAudioTime: number;
}

interface VkPlateBank {
  state: 'idle' | 'loading' | 'ready' | 'failed';
  slots: Map<string, VkPlateSlot>;
  loadPromise: Promise<boolean> | null;
}

const vkPlateBanks = new WeakMap<AudioContext, VkPlateBank>();
let lastKnownVkAudioCtx: AudioContext | null = null;
const MAX_VK_PLATE_SLOTS = 6;

function getOrCreateVkPlateBank(ctx: AudioContext): VkPlateBank {
  let bank = vkPlateBanks.get(ctx);
  if (!bank) {
    bank = { state: 'idle', slots: new Map(), loadPromise: null };
    vkPlateBanks.set(ctx, bank);
  }
  return bank;
}

/** Preloads `/vkPlateProcessor.js` asynchronously so the first cymbal/gong strike uses VK-Modal. */
export function preloadVkPlateWorklet(ctx: AudioContext | null | undefined): Promise<boolean> {
  if (!ctx) return Promise.resolve(false);
  lastKnownVkAudioCtx = ctx;
  const bank = getOrCreateVkPlateBank(ctx);
  if (bank.state === 'ready') return Promise.resolve(true);
  if (bank.state === 'failed') return Promise.resolve(false);
  if (bank.loadPromise) return bank.loadPromise;
  if (
    typeof ctx.audioWorklet?.addModule !== 'function' ||
    typeof AudioWorkletNode !== 'function'
  ) {
    bank.state = 'failed';
    return Promise.resolve(false);
  }

  bank.state = 'loading';
  bank.loadPromise = ctx.audioWorklet
    .addModule('/vkPlateProcessor.js')
    .then(() => {
      bank.state = 'ready';
      return true;
    })
    .catch(() => {
      bank.state = 'failed';
      return false;
    });
  return bank.loadPromise;
}

/**
 * Triggers a VK-Modal von Kármán plate/cymbal/gong strike on `payload.id`.
 * Returns `true` when dispatched to the real-time SAV AudioWorklet, or `false`
 * when the worklet is unavailable/still loading (caller falls back cleanly).
 */
export function triggerVkPlateStrike(
  ctx: AudioContext | null | undefined,
  payload: VkPlateWorkletPayload,
  sustainSec = 4.5,
): boolean {
  if (!ctx || !payload?.id) return false;
  lastKnownVkAudioCtx = ctx;
  const bank = getOrCreateVkPlateBank(ctx);
  if (bank.state !== 'ready') {
    void preloadVkPlateWorklet(ctx);
    return false;
  }

  const now = finiteOr(ctx.currentTime, 0);
  let slot = bank.slots.get(payload.id);
  const isFresh = !slot;

  if (!slot) {
    // Evict oldest expired (or oldest overall) slot if pool is full
    if (bank.slots.size >= MAX_VK_PLATE_SLOTS) {
      let evictKey: string | null = null;
      let earliestExp = Infinity;
      for (const [k, s] of bank.slots.entries()) {
        if (s.expiresAtAudioTime < earliestExp) {
          earliestExp = s.expiresAtAudioTime;
          evictKey = k;
        }
      }
      if (evictKey) {
        const old = bank.slots.get(evictKey);
        if (old) {
          try { old.worklet.port.postMessage({ type: 'SILENCE' }); } catch { /* ignore */ }
          try { old.worklet.disconnect(); } catch { /* ignore */ }
          try { old.voiceGain.disconnect(); } catch { /* ignore */ }
          old.spatial.disconnect();
        }
        bank.slots.delete(evictKey);
      }
    }

    try {
      const worklet = new AudioWorkletNode(ctx, 'physbox-vk-plate', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      const voiceGain = ctx.createGain();
      voiceGain.gain.setValueAtTime(1.0, now);
      const bus = getSharedAcousticOutputBus(ctx);
      const spatial = createSpatialStage(ctx, bus, {
        includeGain: true,
        smoothingTauSec: 0.018,
        initial: {
          pan: payload.pan,
          distanceGain: payload.distanceGain,
          airLowpassHz: payload.airLowpassHz,
          itdSec: payload.itdSec,
          directivityGain: payload.directivityGain,
          directivityLowpassHz: payload.directivityLowpassHz,
          earlyReflectionDelaySec: payload.earlyReflectionDelaySec,
          earlyReflectionGain: payload.earlyReflectionGain,
          earlyReflectionLowpassHz: payload.earlyReflectionLowpassHz,
        },
      });
      worklet.connect(voiceGain);
      voiceGain.connect(spatial.input);
      slot = {
        id: payload.id,
        worklet,
        voiceGain,
        spatial,
        lastTriggeredAtAudioTime: now,
        expiresAtAudioTime: now + Math.max(0.6, Math.min(8.0, sustainSec)),
      };
      bank.slots.set(payload.id, slot);
    } catch {
      return false;
    }
  }

  // Ensure voiceGain is unmuted (in case previously silenced on pause/stop)
  cancelParamHold(slot.voiceGain.gain, now);
  slot.voiceGain.gain.setValueAtTime(1.0, now);
  slot.spatial.apply(
    {
      pan: payload.pan,
      distanceGain: payload.distanceGain,
      airLowpassHz: payload.airLowpassHz,
      itdSec: payload.itdSec,
      directivityGain: payload.directivityGain,
      directivityLowpassHz: payload.directivityLowpassHz,
      earlyReflectionDelaySec: payload.earlyReflectionDelaySec,
      earlyReflectionGain: payload.earlyReflectionGain,
      earlyReflectionLowpassHz: payload.earlyReflectionLowpassHz,
    },
    now,
    isFresh,
  );
  slot.lastTriggeredAtAudioTime = now;
  slot.expiresAtAudioTime = now + Math.max(0.6, Math.min(8.0, sustainSec));

  try {
    slot.worklet.port.postMessage({
      type: 'STRIKE',
      ...payload,
    });
    return true;
  } catch {
    return false;
  }
}

/** Applies physical viscoelastic choking (e.g. felt damper arm or hand grab) to a ringing VK-Modal plate. */
export function dampVkPlateVoice(
  ctx: AudioContext | null | undefined,
  nodeId: string,
  strength: number,
  holdSec = 0.09,
  guardOpts?: { isGrab?: boolean; contactDurationSec?: number },
): boolean {
  const targetCtx = ctx ?? lastKnownVkAudioCtx;
  if (!targetCtx || !nodeId) return false;
  const bank = vkPlateBanks.get(targetCtx);
  const slot = bank?.slots.get(nodeId);
  if (!slot) return false;
  if (!guardOpts?.isGrab && guardOpts?.contactDurationSec !== undefined) {
    const now = finiteOr(targetCtx.currentTime, 0);
    if (now - guardOpts.contactDurationSec <= slot.lastTriggeredAtAudioTime + 0.060) {
      return false;
    }
  }
  try {
    slot.worklet.port.postMessage({
      type: 'DAMP',
      strength: Math.max(0.05, Math.min(1.0, Number.isFinite(strength) ? strength : 0.65)),
      holdSec,
    });
    return true;
  } catch {
    return false;
  }
}

/** Updates live camera spatialization (distance attenuation, air lowpass, pan, ITD) on a VK-Modal plate. */
export function updateVkPlateSpatial(
  ctx: AudioContext | null | undefined,
  nodeId: string,
  spatial: Partial<SpatialAcousticParams>,
): void {
  const targetCtx = ctx ?? lastKnownVkAudioCtx;
  if (!targetCtx || !nodeId) return;
  const bank = vkPlateBanks.get(targetCtx);
  const slot = bank?.slots.get(nodeId);
  if (!slot) return;
  const now = finiteOr(targetCtx.currentTime, 0);
  slot.spatial.apply(spatial, now, false);
}

/** Returns nodeIds of all currently active ringing VK-Modal plates for live spatial sync. */
export function listActiveVkPlateNodeIds(ctx?: AudioContext | null): string[] {
  const targetCtx = ctx ?? lastKnownVkAudioCtx;
  if (!targetCtx) return [];
  const bank = vkPlateBanks.get(targetCtx);
  if (!bank || bank.slots.size === 0) return [];
  const now = finiteOr(targetCtx.currentTime, 0);
  const out: string[] = [];
  for (const [id, slot] of bank.slots.entries()) {
    if (slot.expiresAtAudioTime > now) out.push(id);
  }
  return out;
}

/** Synchronously silences all VK-Modal plates immediately on pause/stop/scene swap. */
export function silenceVkPlateVoices(ctx?: AudioContext | null): void {
  const targetCtx = ctx ?? lastKnownVkAudioCtx;
  if (!targetCtx) return;
  const bank = vkPlateBanks.get(targetCtx);
  if (!bank) return;
  const now = finiteOr(targetCtx.currentTime, 0);
  for (const slot of bank.slots.values()) {
    cancelParamHold(slot.voiceGain.gain, now);
    slot.voiceGain.gain.setValueAtTime(0, now);
    slot.expiresAtAudioTime = now;
    try {
      slot.worklet.port.postMessage({ type: 'SILENCE' });
    } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Two-Way Coupled 2D Membrane + 3D Cavity FDTD Drum/Timpani AudioWorklet Pool
// ---------------------------------------------------------------------------

interface CoupledDrumSlot {
  id: string;
  worklet: AudioWorkletNode;
  voiceGain: GainNode;
  spatial: SpatialAudioStage;
  lastTriggeredAtAudioTime: number;
  expiresAtAudioTime: number;
}

interface CoupledDrumBank {
  state: 'idle' | 'loading' | 'ready' | 'failed';
  slots: Map<string, CoupledDrumSlot>;
  loadPromise: Promise<boolean> | null;
}

const coupledDrumBanks = new WeakMap<AudioContext, CoupledDrumBank>();
let lastKnownDrumAudioCtx: AudioContext | null = null;
const MAX_COUPLED_DRUM_SLOTS = 8;

function getOrCreateCoupledDrumBank(ctx: AudioContext): CoupledDrumBank {
  let bank = coupledDrumBanks.get(ctx);
  if (!bank) {
    bank = { state: 'idle', slots: new Map(), loadPromise: null };
    coupledDrumBanks.set(ctx, bank);
  }
  return bank;
}

/** Preloads `/coupledDrumProcessor.js` asynchronously so the first drum/timpani hit uses coupled FDTD. */
export function preloadCoupledDrumWorklet(ctx: AudioContext | null | undefined): Promise<boolean> {
  if (!ctx) return Promise.resolve(false);
  lastKnownDrumAudioCtx = ctx;
  const bank = getOrCreateCoupledDrumBank(ctx);
  if (bank.state === 'ready') return Promise.resolve(true);
  if (bank.state === 'failed') return Promise.resolve(false);
  if (bank.loadPromise) return bank.loadPromise;
  if (
    typeof ctx.audioWorklet?.addModule !== 'function' ||
    typeof AudioWorkletNode !== 'function'
  ) {
    bank.state = 'failed';
    return Promise.resolve(false);
  }

  bank.state = 'loading';
  bank.loadPromise = ctx.audioWorklet
    .addModule('/coupledDrumProcessor.js')
    .then(() => {
      bank.state = 'ready';
      return true;
    })
    .catch(() => {
      bank.state = 'failed';
      return false;
    });
  return bank.loadPromise;
}

/**
 * Triggers a two-way coupled membrane + 3D cavity FDTD drum/timpani strike on `nodeId`.
 * Returns `true` when dispatched to the AudioWorklet, or `false` to fall back cleanly.
 */
export function triggerCoupledDrumStrike(
  ctx: AudioContext | null | undefined,
  nodeId: string,
  config: CoupledDrumConfig,
  level: number,
  spatial?: Partial<SpatialAcousticParams>,
  sustainSec = 3.2,
): boolean {
  if (!ctx || !nodeId || !config) return false;
  lastKnownDrumAudioCtx = ctx;
  const bank = getOrCreateCoupledDrumBank(ctx);
  if (bank.state !== 'ready') {
    void preloadCoupledDrumWorklet(ctx);
    return false;
  }

  const now = finiteOr(ctx.currentTime, 0);
  let slot = bank.slots.get(nodeId);
  const isFresh = !slot;

  if (!slot) {
    if (bank.slots.size >= MAX_COUPLED_DRUM_SLOTS) {
      let evictKey: string | null = null;
      let earliestExp = Infinity;
      for (const [k, s] of bank.slots.entries()) {
        if (s.expiresAtAudioTime < earliestExp) {
          earliestExp = s.expiresAtAudioTime;
          evictKey = k;
        }
      }
      if (evictKey) {
        const old = bank.slots.get(evictKey);
        if (old) {
          try { old.worklet.port.postMessage({ type: 'SILENCE' }); } catch { /* ignore */ }
          try { old.worklet.disconnect(); } catch { /* ignore */ }
          try { old.voiceGain.disconnect(); } catch { /* ignore */ }
          old.spatial.disconnect();
        }
        bank.slots.delete(evictKey);
      }
    }

    try {
      const worklet = new AudioWorkletNode(ctx, 'physbox-coupled-drum', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      const voiceGain = ctx.createGain();
      voiceGain.gain.setValueAtTime(1.0, now);
      const bus = getSharedAcousticOutputBus(ctx);
      const stage = createSpatialStage(ctx, bus, {
        includeGain: true,
        smoothingTauSec: 0.018,
        initial: spatial ?? null,
      });
      worklet.connect(voiceGain);
      voiceGain.connect(stage.input);
      slot = {
        id: nodeId,
        worklet,
        voiceGain,
        spatial: stage,
        lastTriggeredAtAudioTime: now,
        expiresAtAudioTime: now + Math.max(0.5, Math.min(6.5, sustainSec)),
      };
      bank.slots.set(nodeId, slot);
    } catch {
      return false;
    }
  }

  cancelParamHold(slot.voiceGain.gain, now);
  slot.voiceGain.gain.setValueAtTime(1.0, now);
  if (spatial) {
    slot.spatial.apply(spatial, now, isFresh);
  }
  slot.lastTriggeredAtAudioTime = now;
  slot.expiresAtAudioTime = now + Math.max(0.5, Math.min(6.5, sustainSec));

  try {
    slot.worklet.port.postMessage({
      type: 'STRIKE',
      config,
      level: Math.max(0.01, Math.min(2.0, Number.isFinite(level) ? level : 0.7)),
    });
    return true;
  } catch {
    return false;
  }
}

/** Applies physical hand/felt muting to a ringing coupled FDTD drum/timpani. */
export function dampCoupledDrumVoice(
  ctx: AudioContext | null | undefined,
  nodeId: string,
  strength: number,
  holdSec = 0.09,
  guardOpts?: { isGrab?: boolean; contactDurationSec?: number },
): boolean {
  const targetCtx = ctx ?? lastKnownDrumAudioCtx;
  if (!targetCtx || !nodeId) return false;
  const bank = coupledDrumBanks.get(targetCtx);
  const slot = bank?.slots.get(nodeId);
  if (!slot) return false;
  if (!guardOpts?.isGrab && guardOpts?.contactDurationSec !== undefined) {
    const now = finiteOr(targetCtx.currentTime, 0);
    if (now - guardOpts.contactDurationSec <= slot.lastTriggeredAtAudioTime + 0.060) {
      return false;
    }
  }
  try {
    slot.worklet.port.postMessage({
      type: 'DAMP',
      strength: Math.max(0.05, Math.min(1.0, Number.isFinite(strength) ? strength : 0.65)),
      holdSec,
    });
    return true;
  } catch {
    return false;
  }
}

/** Updates live camera spatialization (distance, directivity, early reflections, pan, ITD) on a coupled drum. */
export function updateCoupledDrumSpatial(
  ctx: AudioContext | null | undefined,
  nodeId: string,
  spatial: Partial<SpatialAcousticParams>,
): void {
  const targetCtx = ctx ?? lastKnownDrumAudioCtx;
  if (!targetCtx || !nodeId) return;
  const bank = coupledDrumBanks.get(targetCtx);
  const slot = bank?.slots.get(nodeId);
  if (!slot) return;
  const now = finiteOr(targetCtx.currentTime, 0);
  slot.spatial.apply(spatial, now, false);
}

/** Returns nodeIds of all currently active ringing coupled FDTD drums for live spatial sync. */
export function listActiveCoupledDrumNodeIds(ctx?: AudioContext | null): string[] {
  const targetCtx = ctx ?? lastKnownDrumAudioCtx;
  if (!targetCtx) return [];
  const bank = coupledDrumBanks.get(targetCtx);
  if (!bank || bank.slots.size === 0) return [];
  const now = finiteOr(targetCtx.currentTime, 0);
  const out: string[] = [];
  for (const [id, slot] of bank.slots.entries()) {
    if (slot.expiresAtAudioTime > now) out.push(id);
  }
  return out;
}

/** Synchronously silences all coupled FDTD drums immediately on pause/stop/scene swap. */
export function silenceCoupledDrumVoices(ctx?: AudioContext | null): void {
  const targetCtx = ctx ?? lastKnownDrumAudioCtx;
  if (!targetCtx) return;
  const bank = coupledDrumBanks.get(targetCtx);
  if (!bank) return;
  const now = finiteOr(targetCtx.currentTime, 0);
  for (const slot of bank.slots.values()) {
    cancelParamHold(slot.voiceGain.gain, now);
    slot.voiceGain.gain.setValueAtTime(0, now);
    slot.expiresAtAudioTime = now;
    try {
      slot.worklet.port.postMessage({ type: 'SILENCE' });
    } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Real-Time PhISEM Granular Shaker & Idiophone AudioWorklet Bank
// ---------------------------------------------------------------------------

interface ShakerVoiceSlot {
  id: string;
  worklet: AudioWorkletNode;
  voiceGain: GainNode;
  spatial: SpatialAudioStage;
  lastUpdatedAtAudioTime: number;
}

interface ShakerWorkletBank {
  state: 'idle' | 'loading' | 'ready' | 'failed';
  loadPromise: Promise<boolean> | null;
  slots: Map<string, ShakerVoiceSlot>;
}

const MAX_SHAKER_SLOTS = 8;
const shakerBanks = new WeakMap<AudioContext, ShakerWorkletBank>();
let lastKnownShakerAudioCtx: AudioContext | null = null;

function getOrCreateShakerBank(ctx: AudioContext): ShakerWorkletBank {
  let bank = shakerBanks.get(ctx);
  if (!bank) {
    bank = { state: 'idle', loadPromise: null, slots: new Map() };
    shakerBanks.set(ctx, bank);
  }
  return bank;
}

/** Preloads `/shakerAudioProcessor.js` asynchronously so shaker voices start cleanly without latency. */
export function preloadShakerWorklet(ctx: AudioContext | null | undefined): Promise<boolean> {
  if (!ctx) return Promise.resolve(false);
  lastKnownShakerAudioCtx = ctx;
  const bank = getOrCreateShakerBank(ctx);
  if (bank.state === 'ready') return Promise.resolve(true);
  if (bank.state === 'failed') return Promise.resolve(false);
  if (bank.loadPromise) return bank.loadPromise;
  if (
    typeof ctx.audioWorklet?.addModule !== 'function' ||
    typeof AudioWorkletNode !== 'function'
  ) {
    bank.state = 'failed';
    return Promise.resolve(false);
  }

  bank.state = 'loading';
  bank.loadPromise = ctx.audioWorklet
    .addModule('/shakerAudioProcessor.js')
    .then(() => {
      bank.state = 'ready';
      return true;
    })
    .catch(() => {
      bank.state = 'failed';
      return false;
    });
  return bank.loadPromise;
}

/** Streams active shaker & granular idiophone voice payloads to the `physbox-shaker` AudioWorklet bank. */
export function postWorkletShakerUpdate(
  ctx: AudioContext | null | undefined,
  voices: WorkletShakerVoicePayload[],
): void {
  if (!ctx) return;
  lastKnownShakerAudioCtx = ctx;
  const bank = getOrCreateShakerBank(ctx);
  if (bank.state !== 'ready') {
    if (voices.some((v) => v.active)) {
      void preloadShakerWorklet(ctx);
    }
    return;
  }

  const now = finiteOr(ctx.currentTime, 0);
  const seenIds = new Set<string>();

  for (const v of voices) {
    if (!v || !v.id) continue;
    seenIds.add(v.id);

    let slot = bank.slots.get(v.id);
    const isFresh = !slot;

    if (!slot) {
      if (!v.active) continue;
      if (bank.slots.size >= MAX_SHAKER_SLOTS) {
        let evictKey: string | null = null;
        let oldest = Infinity;
        for (const [k, s] of bank.slots.entries()) {
          if (s.lastUpdatedAtAudioTime < oldest) {
            oldest = s.lastUpdatedAtAudioTime;
            evictKey = k;
          }
        }
        if (evictKey) {
          const old = bank.slots.get(evictKey);
          if (old) {
            try { old.worklet.port.postMessage({ type: 'SILENCE' }); } catch { /* ignore */ }
            try { old.worklet.disconnect(); } catch { /* ignore */ }
            try { old.voiceGain.disconnect(); } catch { /* ignore */ }
            old.spatial.disconnect();
          }
          bank.slots.delete(evictKey);
        }
      }

      try {
        const worklet = new AudioWorkletNode(ctx, 'physbox-shaker', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        const voiceGain = ctx.createGain();
        voiceGain.gain.setValueAtTime(1.0, now);
        const bus = getSharedAcousticOutputBus(ctx);
        const stage = createSpatialStage(ctx, bus, {
          includeGain: true,
          smoothingTauSec: 0.018,
          initial: {
            pan: v.pan,
            distanceGain: v.distanceGain,
            airLowpassHz: v.airLowpassHz,
            itdSec: v.itdSec,
          },
        });
        worklet.connect(voiceGain);
        voiceGain.connect(stage.input);
        slot = {
          id: v.id,
          worklet,
          voiceGain,
          spatial: stage,
          lastUpdatedAtAudioTime: now,
        };
        bank.slots.set(v.id, slot);
      } catch {
        continue;
      }
    }

    cancelParamHold(slot.voiceGain.gain, now);
    slot.voiceGain.gain.setValueAtTime(1.0, now);
    slot.spatial.apply(
      {
        pan: v.pan,
        distanceGain: v.distanceGain,
        airLowpassHz: v.airLowpassHz,
        itdSec: v.itdSec,
      },
      now,
      isFresh,
    );
    slot.lastUpdatedAtAudioTime = now;

    try {
      slot.worklet.port.postMessage({
        type: 'UPDATE',
        active: v.active,
        gain: v.gain,
        eventRateHz: v.eventRateHz,
        burstEnergy: v.burstEnergy,
        periodicRateHz: v.periodicRateHz,
        brightness: v.brightness,
        systemDecaySec: v.systemDecaySec,
        grainDecaySec: v.grainDecaySec,
        reboundDelayMs: v.reboundDelayMs,
        shellBands: v.shellBands,
        jinglePartials: v.jinglePartials,
        jingleMix: v.jingleMix,
      });
    } catch { /* ignore */ }
  }

  // Deactivate any existing slot omitted from this telemetry frame
  for (const [id, slot] of bank.slots.entries()) {
    if (!seenIds.has(id)) {
      try {
        slot.worklet.port.postMessage({
          type: 'UPDATE',
          active: false,
          gain: 0,
          eventRateHz: 0,
          burstEnergy: 0,
          periodicRateHz: 0,
          jingleMix: 0,
        });
      } catch { /* ignore */ }
    }
  }
}

/** Synchronously silences all shaker & granular idiophone voices immediately on stop/pause/reset. */
export function postWorkletShakerSilence(ctx?: AudioContext | null): void {
  const targetCtx = ctx ?? lastKnownShakerAudioCtx;
  if (!targetCtx) return;
  const bank = shakerBanks.get(targetCtx);
  if (!bank) return;
  const now = finiteOr(targetCtx.currentTime, 0);
  for (const slot of bank.slots.values()) {
    cancelParamHold(slot.voiceGain.gain, now);
    slot.voiceGain.gain.setValueAtTime(0, now);
    try {
      slot.worklet.port.postMessage({ type: 'SILENCE' });
    } catch { /* ignore */ }
  }
}
