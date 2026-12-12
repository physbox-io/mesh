import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SceneNode } from '../src/types/scene';
import { reedAndSlideWindsPreset } from '../src/presets/reedAndSlideWinds';
import { PRESETS } from '../src/presets/presetScenes';
import { PRESET_SHELF } from '../src/utils/sceneCatalog';
import { extractBoreWaveguide, solvePlayableWindVoice } from '../src/utils/windAcoustics';
import { KellyLochbaumSynthBank } from '../src/utils/windWaveguideSynth';
import { normalizeAcousticFields } from '../src/utils/incomingBodyCheck';
import { tuneWindInstrumentToPitch } from '../src/utils/acousticTuning';
import { buildMeshVstPreset } from '../src/utils/vstExporter';

interface WindWorkletInstance {
  port: {
    onmessage: ((ev: { data: unknown }) => void) | null;
    postMessage: (msg: unknown) => void;
  };
  process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
}

function instantiateWindProcessor(sampleRate = 48000): WindWorkletInstance {
  const src = fs.readFileSync(
    path.resolve(__dirname, '../public/windBoreProcessor.js'),
    'utf8',
  );
  let RegisteredCtor: (new () => WindWorkletInstance) | null = null;

  class MockWorkletProcessor {
    port = {
      onmessage: null as ((ev: { data: unknown }) => void) | null,
      postMessage: () => {},
    };
  }

  const runner = new Function(
    'AudioWorkletProcessor',
    'sampleRate',
    'registerProcessor',
    src,
  );
  runner(
    MockWorkletProcessor,
    sampleRate,
    (name: string, ctor: new () => WindWorkletInstance) => {
      if (name === 'physbox-wind-bore') RegisteredCtor = ctor;
    },
  );
  if (!RegisteredCtor) {
    throw new Error('physbox-wind-bore processor did not register');
  }
  return new (RegisteredCtor as new () => WindWorkletInstance)();
}

function renderBlocks(proc: WindWorkletInstance, totalSamples: number): Float32Array {
  const out = new Float32Array(totalSamples);
  const block = new Float32Array(128);
  let offset = 0;
  while (offset < totalSamples) {
    block.fill(0);
    proc.process([], [[block]]);
    const n = Math.min(128, totalSamples - offset);
    out.set(block.subarray(0, n), offset);
    offset += n;
  }
  return out;
}

function rmsOf(buf: Float32Array, start = 0, end = buf.length): number {
  let sum = 0;
  const n = Math.max(1, end - start);
  for (let i = start; i < end; i++) sum += buf[i] * buf[i];
  return Math.sqrt(sum / n);
}

/** Autocorrelation-based fundamental pitch estimator over [fMin, fMax] Hz. */
function estimatePitchHz(buf: Float32Array, sampleRate: number, fMin = 70, fMax = 1400): number {
  const start = Math.floor(buf.length * 0.35);
  const len = Math.min(4096, buf.length - start);
  const lagMin = Math.max(8, Math.floor(sampleRate / fMax));
  const lagMax = Math.min(len - 8, Math.ceil(sampleRate / fMin));

  let mean = 0;
  for (let i = 0; i < len; i++) mean += buf[start + i];
  mean /= len;

  let energy = 0;
  for (let i = 0; i < len; i++) {
    const v = buf[start + i] - mean;
    energy += v * v;
  }
  if (energy < 1e-10) return 0;

  // Normalized autocorrelation; pick first strong peak >= 0.88 * globalMax to avoid subharmonic doubling
  const ac = new Float64Array(lagMax + 1);
  let globalMax = -Infinity;
  for (let lag = lagMin; lag <= lagMax; lag++) {
    let s = 0;
    const n = len - lag;
    for (let i = 0; i < n; i++) {
      s += (buf[start + i] - mean) * (buf[start + i + lag] - mean);
    }
    const val = s / n;
    ac[lag] = val;
    if (val > globalMax) globalMax = val;
  }

  let bestLag = lagMin;
  for (let lag = lagMin + 1; lag < lagMax; lag++) {
    if (ac[lag] >= globalMax * 0.88 && ac[lag] >= ac[lag - 1] && ac[lag] >= ac[lag + 1]) {
      bestLag = lag;
      break;
    }
  }
  // Parabolic interpolation around bestLag
  const y0 = ac[Math.max(lagMin, bestLag - 1)];
  const y1 = ac[bestLag];
  const y2 = ac[Math.min(lagMax, bestLag + 1)];
  const denom = y0 - 2 * y1 + y2;
  const delta = Math.abs(denom) > 1e-12 ? 0.5 * (y0 - y2) / denom : 0;
  return sampleRate / (bestLag + delta);
}

/** Measure DFT magnitude in a narrow band around targetHz. */
function bandEnergy(buf: Float32Array, sampleRate: number, fLow: number, fHigh: number): number {
  const start = Math.floor(buf.length * 0.35);
  const N = Math.min(4096, buf.length - start);
  const df = sampleRate / N;
  const kLo = Math.max(1, Math.floor(fLow / df));
  const kHi = Math.min(Math.floor(N / 2) - 1, Math.ceil(fHigh / df));
  let sum = 0;
  for (let k = kLo; k <= kHi; k++) {
    let re = 0;
    let im = 0;
    const w = (2 * Math.PI * k) / N;
    for (let n = 0; n < N; n++) {
      const s = buf[start + n];
      re += s * Math.cos(w * n);
      im -= s * Math.sin(w * n);
    }
    sum += (re * re + im * im) / (N * N);
  }
  return Math.sqrt(sum);
}

describe('Free-Reed, Double-Reed & Continuous Slide-Bore Winds', () => {
  describe('free_reed exciter (harmonica / accordion)', () => {
    const harmonica = reedAndSlideWindsPreset.nodes.find((n) => n.id === 'diatonic_harmonica')!;

    it('produces audible PCM whose fundamental tracks embouchureHz and stays silent at breathKPa = 0', () => {
      const bore = extractBoreWaveguide(harmonica)!;
      expect(bore).not.toBeNull();
      expect(bore.exciter).toBe('free_reed');

      // 1. Silent at breathKPa = 0
      const procSilent = instantiateWindProcessor(48000);
      procSilent.port.onmessage!({
        data: {
          type: 'UPDATE',
          exciter: 'free_reed',
          breathKPa: 0,
          embouchureHz: 440,
          cellCount: bore.cellCount,
          exactCells: bore.exactCells,
          junctionK: bore.junctionK,
          bellCutoffHz: bore.bellCutoffHz,
          shunts: [],
          isFresh: true,
        },
      });
      const silentPcm = renderBlocks(procSilent, 4800);
      expect(rmsOf(silentPcm)).toBeLessThan(1e-6);

      // 2. Tracks embouchureHz = 440 Hz and 659.25 Hz accurately at moderate breath pressure
      for (const targetHz of [440, 659.25]) {
        const proc = instantiateWindProcessor(48000);
        proc.port.onmessage!({
          data: {
            type: 'UPDATE',
            exciter: 'free_reed',
            breathKPa: 1.8,
            embouchureHz: targetHz,
            freeReedBendCents: 120,
            cellCount: bore.cellCount,
            exactCells: bore.exactCells,
            junctionK: bore.junctionK,
            bellCutoffHz: bore.bellCutoffHz,
            shunts: [],
            isFresh: true,
          },
        });
        const pcm = renderBlocks(proc, 14400);
        expect(rmsOf(pcm, 4000)).toBeGreaterThan(0.04);
        const fMeas = estimatePitchHz(pcm, 48000, 150, 1200);
        expect(fMeas).toBeGreaterThan(targetHz * 0.94);
        expect(fMeas).toBeLessThan(targetHz * 1.06);

        // Synchronous SILENCE fadeout
        proc.port.onmessage!({ data: { type: 'SILENCE' } });
        const afterSilence = renderBlocks(proc, 2400);
        expect(rmsOf(afterSilence, 1200)).toBeLessThan(1e-4);
      }
    });

    it('bends pitch smoothly downward as breath pressure increases (blow/draw bend)', () => {
      const bore = extractBoreWaveguide(harmonica)!;
      const renderAtBreath = (kPa: number) => {
        const proc = instantiateWindProcessor(48000);
        proc.port.onmessage!({
          data: {
            type: 'UPDATE',
            exciter: 'free_reed',
            breathKPa: kPa,
            embouchureHz: 523.25,
            freeReedBendCents: 150,
            cellCount: bore.cellCount,
            exactCells: bore.exactCells,
            junctionK: bore.junctionK,
            bellCutoffHz: bore.bellCutoffHz,
            shunts: [],
            isFresh: true,
          },
        });
        return renderBlocks(proc, 14400);
      };

      const fSoft = estimatePitchHz(renderAtBreath(1.6), 48000, 200, 1000);
      const fHard = estimatePitchHz(renderAtBreath(6.2), 48000, 200, 1000);
      expect(fSoft).toBeGreaterThan(500);
      expect(fHard).toBeLessThan(fSoft - 20); // ~1.2–1.4 semitones downward bend (~35-45 Hz at C5)

      // Also verify KellyLochbaumSynthBank & solvePlayableWindVoice agree
      const vSoft = solvePlayableWindVoice({ ...bore, freeReedBendCents: 150 }, 1.6, 523.25);
      const vHard = solvePlayableWindVoice({ ...bore, freeReedBendCents: 150 }, 6.2, 523.25);
      expect(vHard.pitchHz).toBeLessThan(vSoft.pitchHz - 20);

      const bank = new KellyLochbaumSynthBank(48000, 2);
      bank.updateVoices([{
        id: 'harm',
        exciter: 'free_reed',
        breathKPa: 2.2,
        embouchureHz: 440,
        cellCount: bore.cellCount,
        exactCells: bore.exactCells,
        junctionK: bore.junctionK,
        bellCutoffHz: bore.bellCutoffHz,
        shunts: [],
      }]);
      const buf = new Float32Array(9600);
      bank.render(buf);
      expect(rmsOf(buf, 3000)).toBeGreaterThan(0.02);
    });

    it('tunes free_reed directly via embouchureHz', () => {
      const tuned = tuneWindInstrumentToPitch(harmonica, 659.25);
      expect(tuned.windInstrument?.embouchureHz).toBeCloseTo(659.25, 1);
      expect(tuned.tunedPitchHz).toBeCloseTo(659.25, 1);
    });
  });

  describe('double_reed exciter (oboe / bassoon)', () => {
    const oboe = reedAndSlideWindsPreset.nodes.find((n) => n.id === 'conical_oboe')!;

    it('has zero unpadded breachFactor and monotonic pitch progression across all fingerings', () => {
      const keyNames = ['oboe_key_1', 'oboe_key_2', 'oboe_key_3', 'oboe_key_4'];
      // Fingerings from all-closed (lowest) to opening holes from bell upward
      const masks = [0b0000, 0b1000, 0b1100, 0b1110, 0b1111];
      const pitches: number[] = [];

      for (const mask of masks) {
        const jpos: Record<string, number> = {};
        for (let i = 0; i < 4; i++) {
          jpos[keyNames[i]] = (mask & (1 << i)) ? 0.25 : 0;
        }
        const bore = extractBoreWaveguide(oboe, jpos)!;
        expect(bore).not.toBeNull();
        expect(bore.exciter).toBe('double_reed');
        expect(bore.boreShape).toBe('conical');
        expect(bore.breachFactor).toBe(0);
        // Oboe nasal formant ~1100-1400 Hz derived from 0.60 m conical bore
        expect(bore.toneholeCutoffHz).toBeGreaterThan(1050);
        expect(bore.toneholeCutoffHz).toBeLessThan(1450);

        const solved = solvePlayableWindVoice(bore, 3.6, 440);
        expect(solved.active).toBe(true);
        pitches.push(solved.pitchHz);
      }

      // Monotonically rising pitch as toneholes open from bell toward mouthpiece
      for (let i = 1; i < pitches.length; i++) {
        expect(pitches[i]).toBeGreaterThan(pitches[i - 1]);
      }
    });

    it('renders audible conical-bore double-reed PCM with stronger nasal formant energy than single reed', () => {
      const boreDouble = extractBoreWaveguide(oboe)!;
      const singleClone: SceneNode = {
        ...oboe,
        id: 'oboe_as_single',
        windInstrument: { ...oboe.windInstrument!, exciter: 'reed' },
      };
      const boreSingle = extractBoreWaveguide(singleClone)!;

      const renderExc = (exciter: 'double_reed' | 'reed', bore: typeof boreDouble) => {
        const proc = instantiateWindProcessor(48000);
        proc.port.onmessage!({
          data: {
            type: 'UPDATE',
            exciter,
            breathKPa: 3.8,
            embouchureHz: 440,
            doubleReedNasality: 1.2,
            toneholeCutoffHz: bore.toneholeCutoffHz,
            reedFormantQ: bore.reedFormantQ,
            reedCutoffHz: bore.reedCutoffHz,
            cellCount: bore.cellCount,
            exactCells: bore.exactCells,
            junctionK: bore.junctionK,
            bellCutoffHz: bore.bellCutoffHz,
            shunts: [],
            isFresh: true,
          },
        });
        return renderBlocks(proc, 19200);
      };

      const pcmDouble = renderExc('double_reed', boreDouble);
      const pcmSingle = renderExc('reed', boreSingle);

      const rmsD = rmsOf(pcmDouble, 6000);
      const rmsS = rmsOf(pcmSingle, 6000);
      expect(rmsD).toBeGreaterThan(0.05);
      expect(rmsS).toBeGreaterThan(0.05);

      // Compare normalized nasal formant band (950-1650 Hz) energy ratio
      const nasalRatioDouble = bandEnergy(pcmDouble, 48000, 950, 1650) / Math.max(1e-6, rmsD);
      const nasalRatioSingle = bandEnergy(pcmSingle, 48000, 950, 1650) / Math.max(1e-6, rmsS);
      expect(nasalRatioDouble).toBeGreaterThan(nasalRatioSingle);

      // Bassoon-length double reed scales nasal formant down to ~450-620 Hz
      const bassoonNode: SceneNode = {
        id: 'test_bassoon',
        name: 'Bassoon',
        type: 'body',
        pos: [0, 0, 0],
        joints: [],
        geoms: [{ name: 'b', type: 'cylinder', size: [0.012, 0.3], pos: [0, 0, 0], rgba: [0.3, 0.15, 0.08, 1] }],
        children: [],
        windInstrument: {
          exciter: 'double_reed',
          breathKPa: 3.5,
          embouchureHz: 110,
          boreLengthM: 2.50,
          mouthRadiusM: 0.0045,
          bellRadiusM: 0.022,
          flareExponent: 1.0,
        },
      };
      const bassoonBore = extractBoreWaveguide(bassoonNode)!;
      expect(bassoonBore.toneholeCutoffHz).toBeGreaterThanOrEqual(450);
      expect(bassoonBore.toneholeCutoffHz).toBeLessThanOrEqual(620);
    });
  });

  describe('continuous slideJoint bore modulation (slide trombone)', () => {
    const trombone = reedAndSlideWindsPreset.nodes.find((n) => n.id === 'slide_trombone')!;

    it('smoothly extends bore length & drops pitch continuously from 0 mm to 400 mm without clicks or NaNs', () => {
      const positions = [0, 0.10, 0.20, 0.30, 0.40];
      const lengths: number[] = [];
      const exactCellsArr: number[] = [];
      const solvedPitches: number[] = [];

      for (const q of positions) {
        const bore = extractBoreWaveguide(trombone, { trombone_slide: q })!;
        expect(bore).not.toBeNull();
        lengths.push(bore.lengthM);
        exactCellsArr.push(bore.exactCells);
        const embHz = 233.08 * (2.70 / (2.70 + 2 * q));
        const solved = solvePlayableWindVoice(bore, 3.8, embHz);
        expect(solved.active).toBe(true);
        solvedPitches.push(solved.pitchHz);
      }

      // Length & waveguide cells increase monotonically by 2 * q (U-slide lengthMultiplier: 2)
      expect(lengths[4] - lengths[0]).toBeCloseTo(0.80, 2);
      for (let i = 1; i < positions.length; i++) {
        expect(lengths[i]).toBeGreaterThan(lengths[i - 1]);
        expect(exactCellsArr[i]).toBeGreaterThan(exactCellsArr[i - 1]);
        expect(solvedPitches[i]).toBeLessThan(solvedPitches[i - 1]);
      }

      // Render a continuous 1.2 s glissando inside WindBoreProcessor (0 -> 400 mm)
      const proc = instantiateWindProcessor(48000);
      const totalSamples = 57600;
      const out = new Float32Array(totalSamples);
      const block = new Float32Array(128);
      const nSteps = totalSamples / 128;

      for (let step = 0; step < nSteps; step++) {
        if (step % 4 === 0) {
          const u = step / nSteps;
          const q = 0.40 * u;
          const bore = extractBoreWaveguide(trombone, { trombone_slide: q })!;
          const targetEmb = 233.08 * (2.70 / (2.70 + 2 * q));
          proc.port.onmessage!({
            data: {
              type: 'UPDATE',
              exciter: 'brass_lip',
              breathKPa: 3.8,
              embouchureHz: targetEmb,
              cellCount: bore.cellCount,
              exactCells: bore.exactCells,
              junctionK: bore.junctionK,
              bellCutoffHz: bore.bellCutoffHz,
              mouthpieceCupHz: bore.mouthpieceCupHz,
              lipQ: bore.lipQ,
              brassiness: bore.brassiness,
              shunts: [],
              isFresh: step === 0,
            },
          });
        }
        block.fill(0);
        proc.process([], [[block]]);
        out.set(block, step * 128);
      }

      // No NaNs/Infs and no hard step-click discontinuities
      let maxDelta = 0;
      for (let i = 1; i < out.length; i++) {
        expect(Number.isFinite(out[i])).toBe(true);
        const d = Math.abs(out[i] - out[i - 1]);
        if (d > maxDelta) maxDelta = d;
      }
      expect(maxDelta).toBeLessThan(0.55);
      expect(rmsOf(out, 4800, 20000)).toBeGreaterThan(0.04);
      expect(rmsOf(out, 36000, 54000)).toBeGreaterThan(0.04);

      const fStart = estimatePitchHz(out.subarray(4800, 19200), 48000, 90, 400);
      const fEnd = estimatePitchHz(out.subarray(38400, 55000), 48000, 90, 400);
      expect(fEnd).toBeLessThan(fStart * 0.88);
    });

    it('respects slideJoint direction: -1 and maxExtensionM clamping', () => {
      const whistle: SceneNode = {
        id: 'slide_whistle',
        name: 'Slide Whistle',
        type: 'body',
        pos: [0, 0, 0],
        joints: [],
        geoms: [{ name: 't', type: 'cylinder', size: [0.008, 0.12], pos: [0, 0, 0], rgba: [0.8, 0.8, 0.8, 1] }],
        children: [],
        windInstrument: {
          exciter: 'flute_jet',
          breathKPa: 2.0,
          embouchureHz: 600,
          boreLengthM: 0.20,
          mouthRadiusM: 0.007,
          bellRadiusM: 0.007,
          slideJoint: { jointName: 'plunger', maxExtensionM: 0.15, direction: -1 },
        },
      };
      const b0 = extractBoreWaveguide(whistle, { plunger: 0 })!;
      const bNeg = extractBoreWaveguide(whistle, { plunger: -0.10 })!;
      const bClamped = extractBoreWaveguide(whistle, { plunger: -0.50 })!;
      const bPos = extractBoreWaveguide(whistle, { plunger: 0.10 })!;

      expect(b0.lengthM).toBeCloseTo(0.20, 3);
      expect(bPos.lengthM).toBeCloseTo(0.20, 3);
      expect(bNeg.lengthM).toBeCloseTo(0.30, 3);
      expect(bClamped.lengthM).toBeCloseTo(0.35, 3);
    });
  });

  describe('Validation, VST export, & Preset catalog', () => {
    it('validates free_reed, double_reed, slideJoint, and voicing fields in incomingBodyCheck', () => {
      const ok = normalizeAcousticFields({
        id: 'test_w',
        name: 'Test',
        type: 'body',
        pos: [0, 0, 0],
        joints: [],
        geoms: [],
        children: [],
        windInstrument: {
          exciter: 'free_reed',
          breathKPa: 2.5,
          embouchureHz: 440,
          freeReedBendCents: 180,
          slideJoint: { jointName: 's1', maxExtensionM: 0.3, direction: 1, lengthMultiplier: 2 },
        },
      });
      expect(ok.windInstrument?.exciter).toBe('free_reed');
      expect(ok.windInstrument?.freeReedBendCents).toBe(180);
      expect(ok.windInstrument?.slideJoint?.jointName).toBe('s1');

      expect(() =>
        normalizeAcousticFields({
          id: 'bad_dir',
          name: 'BadDir',
          type: 'body',
          pos: [0, 0, 0],
          joints: [],
          geoms: [],
          children: [],
          windInstrument: {
            exciter: 'brass_lip',
            breathKPa: 2,
            embouchureHz: 220,
            slideJoint: { jointName: 's1', direction: 2 as never },
          },
        }),
      ).toThrow(/direction/);
    });

    it('registers reed_and_slide_winds preset in PRESETS and PRESET_SHELF and exports cleanly to MeshVST', () => {
      expect(PRESETS.reed_and_slide_winds).toBeDefined();
      expect(PRESET_SHELF.reed_and_slide_winds).toBe('Instruments');

      for (const id of ['diatonic_harmonica', 'conical_oboe', 'slide_trombone']) {
        const node = reedAndSlideWindsPreset.nodes.find((n) => n.id === id);
        expect(node).toBeDefined();
        const vst = buildMeshVstPreset(reedAndSlideWindsPreset, { nodeId: id });
        expect(vst.preset.instrument_kind).toBe('wind_bore');
        expect(vst.preset.wind?.native_exciter).toBe(node!.windInstrument!.exciter);
      }
    });
  });
});
