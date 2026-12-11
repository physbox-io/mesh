// Zero-overhead stereo PCM capture AudioWorkletProcessor for live WAV export.
// Only instantiated for the duration of a capture request and disconnected immediately after.

class PhysboxAudioCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this._maxFrames = Math.max(128, Math.floor(Number(opts.maxFrames) || sampleRate * 3));
    this._chunkFrames = 4096;
    this._leftBuf = new Float32Array(this._chunkFrames);
    this._rightBuf = new Float32Array(this._chunkFrames);
    this._bufPos = 0;
    this._totalFrames = 0;
    this._done = false;

    this.port.onmessage = (event) => {
      const msg = event && event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'STOP' && !this._done) {
        this._flush();
        this._done = true;
        this.port.postMessage({ type: 'DONE', totalFrames: this._totalFrames });
      }
    };
  }

  _flush() {
    if (this._bufPos <= 0) return;
    const left = this._leftBuf.slice(0, this._bufPos);
    const right = this._rightBuf.slice(0, this._bufPos);
    this._bufPos = 0;
    this.port.postMessage(
      { type: 'CHUNK', left, right, frames: left.length },
      [left.buffer, right.buffer],
    );
  }

  process(inputs) {
    if (this._done) return false;
    const input = inputs && inputs[0];
    const ch0 = input && input[0];
    const ch1 = (input && input[1]) || ch0;
    const blockLen = ch0 ? ch0.length : 128;

    let offset = 0;
    while (offset < blockLen && this._totalFrames < this._maxFrames) {
      const remainingTotal = this._maxFrames - this._totalFrames;
      const remainingBuf = this._chunkFrames - this._bufPos;
      const n = Math.min(blockLen - offset, remainingTotal, remainingBuf);
      if (ch0) {
        this._leftBuf.set(ch0.subarray(offset, offset + n), this._bufPos);
        this._rightBuf.set(ch1.subarray(offset, offset + n), this._bufPos);
      } else {
        this._leftBuf.fill(0, this._bufPos, this._bufPos + n);
        this._rightBuf.fill(0, this._bufPos, this._bufPos + n);
      }
      this._bufPos += n;
      this._totalFrames += n;
      offset += n;

      if (this._bufPos >= this._chunkFrames) {
        this._flush();
      }
    }

    if (this._totalFrames >= this._maxFrames) {
      this._flush();
      this._done = true;
      this.port.postMessage({ type: 'DONE', totalFrames: this._totalFrames });
      return false;
    }
    return true;
  }
}

registerProcessor('physbox-audio-capture', PhysboxAudioCaptureProcessor);
