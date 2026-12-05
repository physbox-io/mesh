/**
 * Async frame-batched GPU runner bridging ClothSim (xpbd.ts) and GpuSubstep.
 *
 * Keeps particle state resident on the GPU across substeps and issues a single
 * batched submission + readback per rendered frame (piggybacking the 4-byte
 * CCD hit counter on the same readback). If CCD detects a crossing, falls back
 * to CPU Bridson impact-zone resolution and re-uploads the resolved positions.
 */

import { type GpuAirData, type GpuWakeCylinder } from './clothGpuAir';
import { type GpuCcdData } from './clothGpuCcd';
import { GPU_MAP_READ, GPU_USAGE } from './clothGpuConstants';
import { type GpuColliders } from './clothGpuColliders';
import { type GpuLayerGroupData } from './clothGpuLayers';
import { type GpuPack } from './clothGpuPack';
import { type GpuSelfData } from './clothGpuSelf';
import { GpuSubstep, TIE_WORDS, type GpuTie, type SubstepState } from './clothGpuSubstep';

const USAGE = GPU_USAGE;
const MAP_READ = GPU_MAP_READ;

export interface GpuBatchInput {
  steps: number;
  doCcd: boolean;
  poses: Float32Array;
  ties: GpuTie[];
  wind: readonly [number, number, number];
  gravity?: readonly number[];
  airDensity: number;
  settled: boolean;
  wakes: readonly GpuWakeCylinder[];
  stateIfUnsynced: () => SubstepState;
  xOut: Float64Array;
  vOut: Float64Array;
  onTieLambdas?: (lambdas: Float32Array) => void;
  onCcdHit?: (x0: Float64Array) => void;
  onComplete?: () => void;
}

export class ClothGpuRunner {
  readonly substep: GpuSubstep;
  private device: GPUDevice;
  private n: number;
  private tieCount: number;
  private posRead: GPUBuffer;
  private velRead: GPUBuffer;
  private hitRead: GPUBuffer;
  private tieRead: GPUBuffer | null;
  private pos0Read: GPUBuffer | null;
  private synced = false;
  private needCcdSnapshot = true;
  private status: 'idle' | 'pending' | 'ready' | 'failed' = 'idle';
  /** True while any staging buffer has an in-flight mapAsync; prevents double-mapping after invalidate(). */
  private mapping = false;
  private gen = 0;
  private lastError: unknown = null;
  private ccdX0Scratch: Float64Array | null = null;
  private destroyed = false;

  constructor(device: GPUDevice, o: {
    n: number;
    pack: GpuPack;
    colliders: GpuColliders;
    ties: GpuTie[];
    h: number;
    passes: number;
    iterations?: number;
    thickness: number;
    gravity: number[];
    self?: GpuSelfData | null;
    layers?: GpuLayerGroupData[] | null;
    ccd?: GpuCcdData | null;
    air?: GpuAirData | null;
    mirrorPairs?: Uint32Array | null;
  }) {
    this.device = device;
    this.n = o.n;
    this.tieCount = o.ties.length;
    this.substep = new GpuSubstep(device, { ...o, windSpeed: 0 });
    const vb = Math.max(16, 16 * o.n);
    const rb = (size: number) => device.createBuffer({ size, usage: USAGE.COPY_DST | USAGE.MAP_READ });
    this.posRead = rb(vb);
    this.velRead = rb(vb);
    this.hitRead = rb(16);
    this.tieRead = this.tieCount > 0 ? rb(4 * TIE_WORDS * this.tieCount) : null;
    this.pos0Read = o.ccd ? rb(vb) : null;
  }

  get isPending(): boolean { return this.status === 'pending'; }
  get isFailed(): boolean { return this.status === 'failed'; }
  get error(): unknown { return this.lastError; }

  /** Marks GPU state stale (and cancels any in-flight batch result) so the next batch re-uploads from CPU arrays. */
  invalidate() {
    this.gen++;
    this.synced = false;
    this.needCcdSnapshot = true;
    if (this.status === 'pending' || this.status === 'ready') this.status = 'idle';
  }

  /** Runs `passes` settle passes on the GPU and writes relaxed positions back to CPU arrays. */
  async settleAsync(
    passes: number,
    poses: Float32Array,
    state: SubstepState,
    xOut: Float64Array,
    prevOut: Float64Array,
    vOut: Float64Array,
  ): Promise<boolean> {
    if (this.destroyed || this.status === 'failed' || this.mapping) return false;
    this.mapping = true;
    try {
      const g = this.substep;
      g.writeState(state);
      g.contact.setPoses(poses);
      const enc = this.device.createCommandEncoder();
      g.encodeSettle(enc, passes);
      enc.copyBufferToBuffer(g.pos, 0, this.posRead, 0, 16 * this.n);
      this.device.queue.submit([enc.finish()]);
      await this.posRead.mapAsync(MAP_READ);
      if (this.destroyed) { this.posRead.unmap(); return false; }
      const p4 = new Float32Array(this.posRead.getMappedRange());
      for (let i = 0; i < this.n; i++) {
        const k = 3 * i, o = 4 * i;
        xOut[k] = p4[o]; xOut[k + 1] = p4[o + 1]; xOut[k + 2] = p4[o + 2];
        prevOut[k] = p4[o]; prevOut[k + 1] = p4[o + 1]; prevOut[k + 2] = p4[o + 2];
      }
      vOut.fill(0);
      this.posRead.unmap();
      this.synced = true;
      this.needCcdSnapshot = true;
      return true;
    } catch (err) {
      this.lastError = err;
      this.status = 'failed';
      this.synced = false;
      return false;
    } finally {
      this.mapping = false;
    }
  }

  /**
   * Runs a sequence of kinematic pose-draping frames on the GPU (each updating collider poses
   * and encoding `steps` optionally mirrored substeps), with a single readback at the end.
   */
  async kinematicBendAsync(
    frames: { poses: Float32Array; steps: number; mirror: boolean }[],
    state: SubstepState,
    xOut: Float64Array,
    prevOut: Float64Array,
    vOut: Float64Array,
  ): Promise<boolean> {
    if (this.destroyed || this.status === 'failed' || this.mapping) return false;
    this.mapping = true;
    try {
      const g = this.substep;
      if (!this.synced) {
        g.writeState(state);
        this.synced = true;
      }
      // Pack all frame poses into one staging buffer so the entire kinematic bend
      // submits as a single GPUCommandEncoder instead of 200+ separate submissions.
      let allPosesBuf: GPUBuffer | null = null;
      try {
        const enc = this.device.createCommandEncoder();
        if (frames.length > 0) {
          const poseLen = frames[0].poses.length;
          const poseBytes = frames[0].poses.byteLength;
          if (poseBytes > 0) {
            const packed = new Float32Array(frames.length * poseLen);
            for (let f = 0; f < frames.length; f++) packed.set(frames[f].poses, f * poseLen);
            allPosesBuf = this.device.createBuffer({
              size: Math.max(16, packed.byteLength),
              usage: USAGE.COPY_SRC | USAGE.COPY_DST,
            });
            this.device.queue.writeBuffer(allPosesBuf, 0, packed);
          }
          for (let f = 0; f < frames.length; f++) {
            const frame = frames[f];
            if (allPosesBuf && poseBytes > 0) {
              enc.copyBufferToBuffer(allPosesBuf, f * poseBytes, g.contact.poses, 0, poseBytes);
            }
            for (let s = 0; s < frame.steps; s++) g.encodeSubstep(enc, frame.mirror);
          }
        }
        enc.copyBufferToBuffer(g.pos, 0, this.posRead, 0, 16 * this.n);
        this.device.queue.submit([enc.finish()]);
        await this.posRead.mapAsync(MAP_READ);
      } finally {
        allPosesBuf?.destroy();
      }
      if (this.destroyed) { this.posRead.unmap(); return false; }
      const p4 = new Float32Array(this.posRead.getMappedRange());
      for (let i = 0; i < this.n; i++) {
        const k = 3 * i, o = 4 * i;
        xOut[k] = p4[o]; xOut[k + 1] = p4[o + 1]; xOut[k + 2] = p4[o + 2];
        prevOut[k] = p4[o]; prevOut[k + 1] = p4[o + 1]; prevOut[k + 2] = p4[o + 2];
      }
      vOut.fill(0);
      this.posRead.unmap();
      // CPU velocity was zeroed without clearing GPU vel/prev; force re-sync if runner is reused.
      this.synced = false;
      this.needCcdSnapshot = true;
      return true;
    } catch (err) {
      this.lastError = err;
      this.status = 'failed';
      this.synced = false;
      return false;
    } finally {
      this.mapping = false;
    }
  }

  /** Submits a batch of substeps (and optional CCD check) asynchronously. */
  startBatch(input: GpuBatchInput): boolean {
    if (this.destroyed || this.status === 'failed' || this.status === 'pending' || this.mapping) return false;
    const g = this.substep;
    if (!this.synced) {
      g.writeState(input.stateIfUnsynced());
      this.synced = true;
      this.needCcdSnapshot = true;
    }
    g.contact.setPoses(input.poses);
    g.setTies(input.ties);
    g.setAirEnv(input.wind, input.airDensity, input.settled, input.wakes, input.gravity);

    const enc = this.device.createCommandEncoder();
    const doCcd = input.doCcd && g.ccd !== null;
    const doTies = this.tieRead !== null && this.tieCount > 0 && !!input.onTieLambdas;
    if (g.ccd && this.needCcdSnapshot) {
      g.ccd.encodeSnapshot(enc);
      this.needCcdSnapshot = false;
    }
    for (let s = 0; s < input.steps; s++) g.encodeSubstep(enc);
    if (doCcd && g.ccd) {
      g.ccd.encodeDetect(enc);
      enc.copyBufferToBuffer(g.ccd.hitCount, 0, this.hitRead, 0, 16);
    }
    if (doTies && this.tieRead) {
      enc.copyBufferToBuffer(g.ties, 0, this.tieRead, 0, 4 * TIE_WORDS * this.tieCount);
    }
    const vb = 16 * this.n;
    enc.copyBufferToBuffer(g.pos, 0, this.posRead, 0, vb);
    enc.copyBufferToBuffer(g.vel, 0, this.velRead, 0, vb);
    this.device.queue.submit([enc.finish()]);

    this.status = 'pending';
    this.mapping = true;
    const myGen = this.gen;
    const maps: Promise<void>[] = [this.posRead.mapAsync(MAP_READ), this.velRead.mapAsync(MAP_READ)];
    if (doCcd) maps.push(this.hitRead.mapAsync(MAP_READ));
    if (doTies && this.tieRead) maps.push(this.tieRead.mapAsync(MAP_READ));

    Promise.all(maps).then(async () => {
      if (this.destroyed || this.gen !== myGen) {
        this.posRead.unmap(); this.velRead.unmap();
        if (doCcd) this.hitRead.unmap();
        if (doTies && this.tieRead) this.tieRead.unmap();
        return;
      }
      const p4 = new Float32Array(this.posRead.getMappedRange());
      const v4 = new Float32Array(this.velRead.getMappedRange());
      const xOut = input.xOut, vOut = input.vOut;
      for (let i = 0; i < this.n; i++) {
        const k = 3 * i, o = 4 * i;
        xOut[k] = p4[o]; xOut[k + 1] = p4[o + 1]; xOut[k + 2] = p4[o + 2];
        vOut[k] = v4[o]; vOut[k + 1] = v4[o + 1]; vOut[k + 2] = v4[o + 2];
      }
      this.posRead.unmap();
      this.velRead.unmap();

      if (doTies && this.tieRead && input.onTieLambdas) {
        const tf = new Float32Array(this.tieRead.getMappedRange());
        const lams = new Float32Array(this.tieCount);
        for (let k = 0; k < this.tieCount; k++) lams[k] = tf[TIE_WORDS * k + 3];
        this.tieRead.unmap();
        input.onTieLambdas(lams);
      }

      let hits = 0;
      if (doCcd) {
        hits = new Uint32Array(this.hitRead.getMappedRange())[0];
        this.hitRead.unmap();
      }
      if (doCcd && hits > 0 && g.ccd && this.pos0Read && input.onCcdHit) {
        // Rare crossing: read back window-start positions and resolve on CPU.
        const e2 = this.device.createCommandEncoder();
        e2.copyBufferToBuffer(g.ccd.pos0, 0, this.pos0Read, 0, vb);
        this.device.queue.submit([e2.finish()]);
        await this.pos0Read.mapAsync(MAP_READ);
        if (this.destroyed || this.gen !== myGen) { this.pos0Read.unmap(); return; }
        const p04 = new Float32Array(this.pos0Read.getMappedRange());
        const x0 = (this.ccdX0Scratch ??= new Float64Array(3 * this.n));
        for (let i = 0; i < this.n; i++) {
          const k = 3 * i, o = 4 * i;
          x0[k] = p04[o]; x0[k + 1] = p04[o + 1]; x0[k + 2] = p04[o + 2];
        }
        this.pos0Read.unmap();
        input.onCcdHit(x0);
        this.synced = false;
        this.needCcdSnapshot = true;
      } else if (doCcd) {
        this.needCcdSnapshot = true;
      }

      this.status = 'ready';
      input.onComplete?.();
    }).catch((err) => {
      if (this.destroyed || this.gen !== myGen) return;
      this.lastError = err;
      this.status = 'failed';
      this.synced = false;
      input.onComplete?.();
    }).finally(() => {
      this.mapping = false;
    });
    return true;
  }

  /** Returns true once the in-flight batch has finished and written back to CPU arrays. */
  pollDone(): boolean {
    if (this.status === 'pending') return false;
    if (this.status === 'ready') this.status = 'idle';
    return true;
  }

  destroy() {
    this.destroyed = true;
    this.substep.destroy();
    for (const b of [this.posRead, this.velRead, this.hitRead, this.tieRead, this.pos0Read]) b?.destroy();
  }
}
