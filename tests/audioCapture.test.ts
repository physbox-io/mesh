import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { analyzeStereoAudio, encodeStereoWav } from '../src/utils/audioCapture';

describe('audioCapture', () => {
  it('encodes valid stereo pcm16 and float32 RIFF WAVE headers and samples', () => {
    const sr = 48000;
    const left = new Float32Array([0, 0.5, -0.5, 1.0, -1.0]);
    const right = new Float32Array([0.25, -0.25, 0, -1.2, 1.2]);

    const wav16 = encodeStereoWav(left, right, sr, 'pcm16');
    expect(wav16.byteLength).toBe(44 + 5 * 4);
    const dv16 = new DataView(wav16.buffer, wav16.byteOffset, wav16.byteLength);
    expect(String.fromCharCode(...wav16.subarray(0, 4))).toBe('RIFF');
    expect(String.fromCharCode(...wav16.subarray(8, 12))).toBe('WAVE');
    expect(dv16.getUint16(20, true)).toBe(1); // PCM
    expect(dv16.getUint16(22, true)).toBe(2); // stereo
    expect(dv16.getUint32(24, true)).toBe(48000);
    expect(dv16.getUint16(34, true)).toBe(16);
    expect(dv16.getInt16(44 + 4, true)).toBe(Math.round(0.5 * 0x7fff));
    expect(dv16.getInt16(44 + 12 + 2, true)).toBe(-0x8000); // clamped from -1.2

    const wav32 = encodeStereoWav(left, right, sr, 'float32');
    expect(wav32.byteLength).toBe(44 + 5 * 8);
    const dv32 = new DataView(wav32.buffer, wav32.byteOffset, wav32.byteLength);
    expect(dv32.getUint16(20, true)).toBe(3); // IEEE float
    expect(dv32.getUint16(34, true)).toBe(32);
    expect(dv32.getFloat32(44 + 8, true)).toBeCloseTo(0.5, 6);
    expect(dv32.getFloat32(44 + 28, true)).toBeCloseTo(-1.0, 6);
  });

  it('computes peak/RMS dBFS, clipping, and silence stats accurately', () => {
    const sr = 48000;
    const n = 4800;
    const left = new Float32Array(n);
    const right = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      left[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / sr);
      right[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / sr);
    }
    const stats = analyzeStereoAudio(left, right, sr);
    expect(stats.nonSilent).toBe(true);
    expect(stats.clippedSamples).toBe(0);
    expect(stats.peak).toBeCloseTo(0.5, 2);
    expect(stats.peakDbfs).toBeCloseTo(-6.02, 1);
    expect(stats.rmsDbfs).toBeCloseTo(-9.03, 1);
    expect(stats.durationSec).toBeCloseTo(0.1, 3);

    const silent = analyzeStereoAudio(new Float32Array(128), new Float32Array(128), sr);
    expect(silent.nonSilent).toBe(false);
  });

  it('captures exact frame count in audioCaptureProcessor.js AudioWorkletProcessor', () => {
    const code = readFileSync(resolve(process.cwd(), 'public/audioCaptureProcessor.js'), 'utf8');
    let ProcessorCtor: (new (opts: { processorOptions: { maxFrames: number } }) => {
      port: { onmessage: ((ev: { data: unknown }) => void) | null; postMessage: (d: unknown) => void };
      process: (inputs: Float32Array[][]) => boolean;
    }) | null = null;
    const posted: Array<Record<string, unknown>> = [];
    class MockAudioWorkletProcessor {
      port = {
        onmessage: null as ((ev: { data: unknown }) => void) | null,
        postMessage: (d: Record<string, unknown>) => { posted.push(d); },
      };
    }
    vm.runInNewContext(code, {
      AudioWorkletProcessor: MockAudioWorkletProcessor,
      sampleRate: 48000,
      registerProcessor: (_name: string, ctor: typeof ProcessorCtor) => { ProcessorCtor = ctor; },
      Float32Array, Math, Number,
    });
    expect(ProcessorCtor).not.toBeNull();

    const proc = new ProcessorCtor!({ processorOptions: { maxFrames: 300 } });
    const l = new Float32Array(128).fill(0.25);
    const r = new Float32Array(128).fill(-0.25);
    expect(proc.process([[l, r]])).toBe(true);
    expect(proc.process([[l, r]])).toBe(true);
    expect(proc.process([[l, r]])).toBe(false); // 384 >= 300 -> truncated to 300 and done

    const chunks = posted.filter((m) => m.type === 'CHUNK');
    const done = posted.find((m) => m.type === 'DONE');
    const total = chunks.reduce((acc, c) => acc + (c.frames as number), 0);
    expect(total).toBe(300);
    expect(done?.totalFrames).toBe(300);
  });
});
