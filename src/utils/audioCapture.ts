/**
 * Live master-bus stereo PCM capture & RIFF WAV encoder for Mesh.
 *
 * Attaches a temporary `physbox-audio-capture` AudioWorkletNode to the final
 * post-limiter stereo bus (`suspendGain`), records exact sample-accurate frames
 * straight from the live audio thread, and detaches cleanly on completion.
 */

export type WavSampleFormat = 'pcm16' | 'float32';

export interface AudioStats {
  peak: number;
  peakDbfs: number;
  rms: number;
  rmsDbfs: number;
  clippedSamples: number;
  durationSec: number;
  nonSilent: boolean;
}

export interface CapturedAudioResult extends AudioStats {
  wavBytes: Uint8Array;
  wavBase64: string;
  sampleRate: number;
  channels: 2;
  frames: number;
  sampleFormat: WavSampleFormat;
}

const loadedCaptureContexts = new WeakMap<AudioContext, Promise<void>>();

function ensureCaptureWorkletModule(ctx: AudioContext): Promise<void> {
  const existing = loadedCaptureContexts.get(ctx);
  if (existing) return existing;
  if (!ctx.audioWorklet || typeof ctx.audioWorklet.addModule !== 'function') {
    return Promise.reject(new Error('AudioWorklet is not supported in this browser context.'));
  }
  const promise = ctx.audioWorklet.addModule('/audioCaptureProcessor.js').catch((err) => {
    loadedCaptureContexts.delete(ctx);
    throw err;
  });
  loadedCaptureContexts.set(ctx, promise);
  return promise;
}

export function analyzeStereoAudio(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
): AudioStats {
  const frames = Math.min(left.length, right.length);
  let peak = 0;
  let sumSq = 0;
  let clippedSamples = 0;
  for (let i = 0; i < frames; i++) {
    const l = Number.isFinite(left[i]) ? left[i] : 0;
    const r = Number.isFinite(right[i]) ? right[i] : 0;
    const al = Math.abs(l);
    const ar = Math.abs(r);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
    if (al >= 0.999) clippedSamples++;
    if (ar >= 0.999) clippedSamples++;
    sumSq += l * l + r * r;
  }
  const rms = frames > 0 ? Math.sqrt(sumSq / (2 * frames)) : 0;
  const toDbfs = (v: number) => (v > 1e-12 ? +(20 * Math.log10(v)).toFixed(2) : -120);
  return {
    peak: +peak.toFixed(6),
    peakDbfs: toDbfs(peak),
    rms: +rms.toFixed(6),
    rmsDbfs: toDbfs(rms),
    clippedSamples,
    durationSec: +(frames / Math.max(1, sampleRate)).toFixed(4),
    nonSilent: peak > 1e-4,
  };
}

export function encodeStereoWav(
  left: Float32Array,
  right: Float32Array,
  sampleRate: number,
  sampleFormat: WavSampleFormat = 'pcm16',
): Uint8Array {
  const frames = Math.min(left.length, right.length);
  const channels = 2;
  const bytesPerSample = sampleFormat === 'float32' ? 4 : 2;
  const blockAlign = channels * bytesPerSample;
  const byteRate = Math.round(sampleRate) * blockAlign;
  const dataBytes = frames * blockAlign;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM / IEEE float fmt chunk size
  view.setUint16(20, sampleFormat === 'float32' ? 3 : 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, Math.round(sampleRate), true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bytesPerSample * 8, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  let off = 44;
  if (sampleFormat === 'float32') {
    for (let i = 0; i < frames; i++) {
      const l = Number.isFinite(left[i]) ? Math.max(-1, Math.min(1, left[i])) : 0;
      const r = Number.isFinite(right[i]) ? Math.max(-1, Math.min(1, right[i])) : 0;
      view.setFloat32(off, l, true);
      view.setFloat32(off + 4, r, true);
      off += 8;
    }
  } else {
    for (let i = 0; i < frames; i++) {
      const l = Number.isFinite(left[i]) ? Math.max(-1, Math.min(1, left[i])) : 0;
      const r = Number.isFinite(right[i]) ? Math.max(-1, Math.min(1, right[i])) : 0;
      view.setInt16(off, l < 0 ? Math.round(l * 0x8000) : Math.round(l * 0x7fff), true);
      view.setInt16(off + 2, r < 0 ? Math.round(r * 0x8000) : Math.round(r * 0x7fff), true);
      off += 4;
    }
  }
  return new Uint8Array(buffer);
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

export interface CaptureOptions {
  durationSec: number;
  sampleFormat?: WavSampleFormat;
  /** Optional hook invoked right after the capture node is connected so sample 0 catches t=0 transients. */
  onReady?: () => void;
}

export async function captureSharedAudioOutput(
  ctx: AudioContext,
  tapNode: AudioNode,
  options: CaptureOptions,
): Promise<CapturedAudioResult> {
  const durationSec = Math.max(0.1, Math.min(30, options.durationSec));
  const sampleFormat: WavSampleFormat = options.sampleFormat ?? 'pcm16';

  if (ctx.state === 'suspended') {
    try {
      await Promise.race([
        ctx.resume(),
        new Promise<void>((resolve) => setTimeout(resolve, 600)),
      ]);
    } catch {
      // Checked below
    }
  }
  if (ctx.state !== 'running') {
    throw new Error(
      `AudioContext is "${ctx.state}" (browser autoplay policy). Click once in the Mesh tab to unlock audio, then retry physics_record_audio.`,
    );
  }

  await ensureCaptureWorkletModule(ctx);

  const sampleRate = ctx.sampleRate && Number.isFinite(ctx.sampleRate) ? ctx.sampleRate : 48000;
  const targetFrames = Math.max(128, Math.round(durationSec * sampleRate));

  const captureNode = new AudioWorkletNode(ctx, 'physbox-audio-capture', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 2,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    processorOptions: { maxFrames: targetFrames },
  });

  // Connect to a zero-gain sink so Chromium always pulls the worklet's process() loop
  const silentSink = ctx.createGain();
  silentSink.gain.setValueAtTime(0, ctx.currentTime);

  const leftChunks: Float32Array[] = [];
  const rightChunks: Float32Array[] = [];
  let totalFrames = 0;

  try {
    const captured = await new Promise<{ left: Float32Array; right: Float32Array }>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let stopGraceTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        if (stopGraceTimer !== null) clearTimeout(stopGraceTimer);
        if (err) {
          reject(err);
          return;
        }
        const left = new Float32Array(totalFrames);
        const right = new Float32Array(totalFrames);
        let pos = 0;
        for (let i = 0; i < leftChunks.length; i++) {
          left.set(leftChunks[i], pos);
          right.set(rightChunks[i], pos);
          pos += leftChunks[i].length;
        }
        resolve({ left, right });
      };

      const timeoutMs = Math.ceil((durationSec + 5) * 1000);
      timer = setTimeout(() => {
        try {
          captureNode.port.postMessage({ type: 'STOP' });
        } catch {
          // ignore
        }
        // Give the worklet 100 ms to post its flushed tail CHUNK + DONE before force-finishing.
        stopGraceTimer = setTimeout(() => {
          if (totalFrames > 0) {
            finish();
          } else {
            finish(new Error(`Audio capture timed out after ${durationSec}s with 0 frames (AudioContext state: ${ctx.state}).`));
          }
        }, 100);
      }, timeoutMs);

      captureNode.port.onmessage = (event: MessageEvent) => {
        const msg = event.data;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'CHUNK' && msg.left instanceof Float32Array && msg.right instanceof Float32Array) {
          leftChunks.push(msg.left);
          rightChunks.push(msg.right);
          totalFrames += msg.left.length;
        } else if (msg.type === 'DONE') {
          finish();
        }
      };

      try {
        tapNode.connect(captureNode);
        captureNode.connect(silentSink);
        silentSink.connect(ctx.destination);
        if (options.onReady) {
          options.onReady();
        }
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });

    const stats = analyzeStereoAudio(captured.left, captured.right, sampleRate);
    const wavBytes = encodeStereoWav(captured.left, captured.right, sampleRate, sampleFormat);
    const wavBase64 = uint8ArrayToBase64(wavBytes);
    return {
      ...stats,
      wavBytes,
      wavBase64,
      sampleRate,
      channels: 2,
      frames: captured.left.length,
      sampleFormat,
    };
  } finally {
    try {
      captureNode.port.onmessage = null;
      captureNode.port.postMessage({ type: 'STOP' });
    } catch {
      // ignore
    }
    try { tapNode.disconnect(captureNode); } catch { /* ignore */ }
    try { captureNode.disconnect(); } catch { /* ignore */ }
    try { silentSink.disconnect(); } catch { /* ignore */ }
  }
}
