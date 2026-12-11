import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SceneNode } from '../src/types/scene';
import {
  clearHighResStereoBodyIrCache,
  getAcousticsIrBakeStatus,
  requestHighResStereoBodyIr,
  subscribeAcousticsIrBakeStatus,
  type AcousticsIrBakeStatus,
} from '../src/utils/acoustics/fdtdBodyIrGpu';
import {
  clearCoupledSoundboxCache,
  evaluateTautString,
  solveBowedStringVoice,
  subscribeCoupledSoundboxIrHotSwap,
  type CoupledSoundboxIrHotSwapEvent,
} from '../src/utils/stringAcoustics';
import {
  silenceModalVoices,
  triggerOrMutateModalVoice,
} from '../src/utils/voiceSympathyPool';

function makeCoupledStringAndSoundbox(opts?: {
  sculptVersion?: number;
  portOffsetX?: number;
  bridgeOffsetY?: number;
}): { soundbox: SceneNode; stringNode: SceneNode; sceneNodes: SceneNode[] } {
  const portX = opts?.portOffsetX ?? 0.045;
  const bridgeY = opts?.bridgeOffsetY ?? -0.05;

  const bridge: SceneNode = {
    id: 'test_bridge',
    name: 'Maple Bridge',
    deformMaterial: 'hardwood',
    pos: [0, bridgeY, 0.048],
    geoms: [
      {
        name: 'bridge_body',
        type: 'box',
        size: [0.032, 0.006, 0.012],
        pos: [0, 0, 0],
      },
    ],
  };

  const nut: SceneNode = {
    id: 'test_nut',
    name: 'Ebony Nut',
    deformMaterial: 'hardwood',
    pos: [0, 0.16, 0.048],
    geoms: [
      {
        name: 'nut_body',
        type: 'box',
        size: [0.032, 0.006, 0.012],
        pos: [0, 0, 0],
      },
    ],
  };

  const stringNode: SceneNode = {
    id: 'test_cello_a',
    name: 'A String',
    pos: [0, 0, 0.059],
    acousticString: {
      material: 'steel',
      tensionN: 85,
      resonatorId: 'test_soundbox',
    },
    geoms: [
      {
        name: 'wire',
        type: 'capsule',
        fromto: [0, bridgeY - 0.02, 0, 0, 0.17, 0],
        size: [0.0006],
      },
    ],
  };

  const soundbox: SceneNode = {
    id: 'test_soundbox',
    name: 'Cello Body',
    deformMaterial: 'softwood',
    csgEnabled: true,
    sculptVersion: opts?.sculptVersion ?? 0,
    pos: [0, 0, 0],
    geoms: [
      {
        name: 'outer',
        type: 'box',
        csg: 'union',
        size: [0.11, 0.19, 0.042],
        pos: [0, 0, 0],
      },
      {
        name: 'cavity',
        type: 'box',
        csg: 'difference',
        size: [0.096, 0.176, 0.030],
        pos: [0, 0, 0],
      },
      {
        name: 'fhole',
        type: 'cylinder',
        csg: 'difference',
        size: [0.026, 0.024],
        pos: [portX, 0.02, 0.036],
      },
    ],
    children: [bridge, nut, stringNode],
  };

  return { soundbox, stringNode, sceneNodes: [soundbox] };
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMockAudioContextForPool() {
  const createdConvolvers: Array<{ buffer: AudioBuffer | null; normalize: boolean; disconnected: boolean }> = [];
  const makeParam = (initial = 0) => ({
    value: initial,
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
    setTargetAtTime: vi.fn(),
    cancelScheduledValues: vi.fn(),
  });
  const makeNode = () => ({
    connect: vi.fn(),
    disconnect: vi.fn(),
  });
  const createGain = () => ({
    ...makeNode(),
    gain: makeParam(1),
  });
  const createOscillator = () => ({
    ...makeNode(),
    type: 'sine',
    frequency: makeParam(220),
    start: vi.fn(),
    stop: vi.fn(),
  });
  const createBiquadFilter = () => ({
    ...makeNode(),
    type: 'lowpass',
    frequency: makeParam(1000),
    Q: makeParam(1),
    gain: makeParam(0),
  });
  const createStereoPanner = () => ({
    ...makeNode(),
    pan: makeParam(0),
  });
  const createBufferSource = () => ({
    ...makeNode(),
    buffer: null as AudioBuffer | null,
    start: vi.fn(),
    stop: vi.fn(),
  });
  const createBuffer = (channels: number, length: number, sampleRate: number) => {
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    return {
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: (ch: number) => data[ch],
    } as unknown as AudioBuffer;
  };
  const createConvolver = () => {
    const conv = {
      buffer: null as AudioBuffer | null,
      normalize: true,
      disconnected: false,
      connect: vi.fn(),
      disconnect: vi.fn(() => {
        conv.disconnected = true;
      }),
    };
    createdConvolvers.push(conv);
    return conv as unknown as ConvolverNode;
  };

  const ctx = {
    sampleRate: 48000,
    currentTime: 0.1,
    state: 'running',
    createGain,
    createOscillator,
    createBiquadFilter,
    createStereoPanner,
    createBufferSource,
    createBuffer,
    createConvolver,
  } as unknown as AudioContext;

  const outputBus = createGain() as unknown as AudioNode;
  return { ctx, outputBus, createdConvolvers };
}

describe('Live WebGPU Stereo IR Hot-Swap & Baking Status', () => {
  beforeEach(() => {
    clearHighResStereoBodyIrCache();
    clearCoupledSoundboxCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    silenceModalVoices();
    clearHighResStereoBodyIrCache();
    clearCoupledSoundboxCache();
  });

  it('caches fast CPU IR immediately on frame 1 and hot-swaps coupledSoundboxCache to stereo IR on async completion', async () => {
    const adapterGate = makeDeferred<null>();
    vi.stubGlobal('navigator', {
      gpu: {
        requestAdapter: () => adapterGate.promise,
      },
    });

    const { stringNode, sceneNodes } = makeCoupledStringAndSoundbox();
    const hotSwaps: CoupledSoundboxIrHotSwapEvent[] = [];
    const unsubHotSwap = subscribeCoupledSoundboxIrHotSwap((ev) => hotSwaps.push(ev));

    try {
      // Frame 1: returns fast synchronous CPU IR immediately while background stereo bake is in flight
      const evalFrame1 = evaluateTautString(stringNode, sceneNodes);
      expect(evalFrame1).not.toBeNull();
      expect(evalFrame1!.profile.bodyIr).not.toBeNull();
      expect(evalFrame1!.profile.bodyIrSig).not.toContain('hr-stereo-v3');
      expect(evalFrame1!.profile.bodyIrRight ?? null).toBeNull();

      // Bowed string voice on frame 1 also hits the same cached CPU IR
      const bowedFrame1 = solveBowedStringVoice({
        node: stringNode,
        sceneNodes,
        bowVelocityMps: 0.28,
        bowForceN: 1.2,
        bowBeta: 0.12,
      });
      expect(bowedFrame1.bodyIr).not.toBeNull();
      expect(bowedFrame1.bodyIrSig).toBe(evalFrame1!.profile.bodyIrSig);
      expect(bowedFrame1.bodyIrRight ?? null).toBeNull();

      // Baking status should currently report 1 active bake
      const whileBaking = getAcousticsIrBakeStatus();
      expect(whileBaking.bakingCount).toBe(1);
      expect(whileBaking.activeBodyLabel).toBe('Cello Body');

      // Complete the background bake (adapter resolves null -> deterministic orthotropic stereo CPU solver completes)
      adapterGate.resolve(null);
      await vi.waitFor(() => {
        expect(getAcousticsIrBakeStatus().bakingCount).toBe(0);
        expect(hotSwaps.length).toBe(1);
      }, { timeout: 10000 });

      expect(hotSwaps[0].stringNodeId).toBe(stringNode.id);
      expect(hotSwaps[0].vibroIr.isHighRes).toBe(true);
      expect(hotSwaps[0].vibroIr.irLeft).toBeInstanceOf(Float32Array);
      expect(hotSwaps[0].vibroIr.irRight).toBeInstanceOf(Float32Array);

      // Next frame (with ZERO scene edits!): both evaluateTautString and solveBowedStringVoice
      // seamlessly return the hot-swapped 2-channel stereo IR from coupledSoundboxCache
      const evalFrame2 = evaluateTautString(stringNode, sceneNodes);
      expect(evalFrame2).not.toBeNull();
      expect(evalFrame2!.profile.bodyIrSig).toContain('hr-stereo-v3');
      expect(evalFrame2!.profile.bodyIr).toBe(hotSwaps[0].vibroIr.irLeft);
      expect(evalFrame2!.profile.bodyIrRight).toBe(hotSwaps[0].vibroIr.irRight);

      const bowedFrame2 = solveBowedStringVoice({
        node: stringNode,
        sceneNodes,
        bowVelocityMps: 0.28,
        bowForceN: 1.2,
        bowBeta: 0.12,
      });
      expect(bowedFrame2.bodyIrSig).toContain('hr-stereo-v3');
      expect(bowedFrame2.bodyIr).toBe(hotSwaps[0].vibroIr.irLeft);
      expect(bowedFrame2.bodyIrRight).toBe(hotSwaps[0].vibroIr.irRight);
    } finally {
      unsubHotSwap();
    }
  });

  it('guards against stale GPU completions overwriting newer entries after a geometry/sculpt change', async () => {
    // Use two independent gates so bake #1 (stale geometry) finishes AFTER bake #2 (newer geometry)
    const gate1 = makeDeferred<null>();
    const gate2 = makeDeferred<null>();
    let callCount = 0;

    vi.stubGlobal('navigator', {
      gpu: {
        requestAdapter: () => {
          callCount++;
          // Clear cached init promise behavior by rejecting on gate1 so initAcousticsGpuDevice
          // won't block gate2, or resolving each independently
          return callCount === 1 ? gate1.promise : gate2.promise;
        },
      },
    });

    const hotSwaps: CoupledSoundboxIrHotSwapEvent[] = [];
    const unsubHotSwap = subscribeCoupledSoundboxIrHotSwap((ev) => hotSwaps.push(ev));

    try {
      // Geometry v1 starts baking
      const v1 = makeCoupledStringAndSoundbox({ sculptVersion: 1, portOffsetX: 0.03 });
      const evalV1 = evaluateTautString(v1.stringNode, v1.sceneNodes);
      expect(evalV1).not.toBeNull();
      expect(evalV1!.profile.bodyIrSig).not.toContain('hr-stereo-v3');

      // Before v1 finishes, user sculpts an f-hole (Geometry v2 supersedes v1 for the same stringNode.id)
      const v2 = makeCoupledStringAndSoundbox({ sculptVersion: 2, portOffsetX: 0.055 });
      const evalV2 = evaluateTautString(v2.stringNode, v2.sceneNodes);
      expect(evalV2).not.toBeNull();
      const v2CpuSig = evalV2!.profile.bodyIrSig;
      expect(v2CpuSig).not.toContain('hr-stereo-v3');

      // Now let the stale v1 bake complete!
      // Note: both v1 and v2 share `initAcousticsGpuDevice()`'s singleton promise when gate1 resolves,
      // so let's also verify directly by starting a stale bake after v2 is already cached.
      gate1.resolve(null);
      gate2.resolve(null);

      await vi.waitFor(() => {
        expect(getAcousticsIrBakeStatus().bakingCount).toBe(0);
      }, { timeout: 10000 });

      // Only v2's entry should have triggered a hot-swap for `test_cello_a` — NEVER v1!
      const v1Swaps = hotSwaps.filter((ev) => ev.stringNodeId === v1.stringNode.id && ev.cacheKey.includes('|1|0|1'));
      expect(v1Swaps).toHaveLength(0);

      // v2 must hold v2's own stereo IR (not v1's!)
      const evalV2After = evaluateTautString(v2.stringNode, v2.sceneNodes);
      expect(evalV2After).not.toBeNull();
      expect(evalV2After!.profile.bodyIrSig).toContain('hr-stereo-v3');
      expect(evalV2After!.profile.bodyIrSig).toContain('|||2|0|1|');
      expect(evalV2After!.profile.bodyIrSig).toContain('0.055,0.02,0.036');
      expect(evalV2After!.profile.bodyIrSig).not.toContain('0.03,0.02,0.036');
    } finally {
      unsubHotSwap();
    }
  });

  it('transitions baking status idle -> baking -> idle cleanly on GPU rejection and even on empty/unbakeable bodies', async () => {
    const transitions: AcousticsIrBakeStatus[] = [];
    const unsub = subscribeAcousticsIrBakeStatus((s) => transitions.push(s));

    try {
      expect(getAcousticsIrBakeStatus().bakingCount).toBe(0);

      // Case 1: WebGPU adapter rejects with an error -> falls back to CPU stereo solver and returns to idle
      const rejectGate = makeDeferred<never>();
      vi.stubGlobal('navigator', {
        gpu: {
          requestAdapter: () => rejectGate.promise,
        },
      });

      const { soundbox } = makeCoupledStringAndSoundbox();
      const bakePromise = requestHighResStereoBodyIr(
        soundbox,
        { modulusGPa: 11.5, density: 420, qualityQ: 115 },
        null,
        null,
        [0, 0, 0.04],
        { nOutSamples: 1024 },
      );

      expect(getAcousticsIrBakeStatus().bakingCount).toBe(1);
      expect(getAcousticsIrBakeStatus().activeBodyLabel).toBe('Cello Body');

      rejectGate.reject(new Error('Simulated WebGPU adapter failure'));
      const res = await bakePromise;
      expect(res).not.toBeNull();
      expect(res!.isHighRes).toBe(true);

      const afterFallback = getAcousticsIrBakeStatus();
      expect(afterFallback.bakingCount).toBe(0);
      expect(afterFallback.activeBodyLabel).toBeNull();
      expect(afterFallback.lastBodyLabel).toBe('Cello Body');
      expect(afterFallback.lastBackend).toBe('cpu');
      expect(afterFallback.lastBakeMs).toBeGreaterThanOrEqual(0);
      expect(afterFallback.completedCount).toBe(1);
      expect(transitions.some((t) => t.bakingCount === 1)).toBe(true);
      expect(transitions[transitions.length - 1].bakingCount).toBe(0);

      // Case 2: Degenerate body with no geoms (both GPU and CPU return null) -> still returns to idle cleanly!
      const emptyNode: SceneNode = { id: 'empty_body', name: 'Empty Body', geoms: [] };
      const emptyRes = await requestHighResStereoBodyIr(
        emptyNode,
        { modulusGPa: 10, density: 400, qualityQ: 100 },
        null,
        null,
        undefined,
        { nOutSamples: 1024 },
      );
      expect(emptyRes).toBeNull();
      expect(getAcousticsIrBakeStatus().bakingCount).toBe(0);
      expect(getAcousticsIrBakeStatus().activeBodyLabel).toBeNull();
      // completedCount did not increment for a null result
      expect(getAcousticsIrBakeStatus().completedCount).toBe(1);
    } finally {
      unsub();
    }
  });

  it('hot-swaps an active ringing plucked string ConvolverNode in voiceSympathyPool when stereo IR finishes', async () => {
    const adapterGate = makeDeferred<null>();
    vi.stubGlobal('navigator', {
      gpu: {
        requestAdapter: () => adapterGate.promise,
      },
    });

    const { stringNode, sceneNodes } = makeCoupledStringAndSoundbox();
    const { ctx, outputBus, createdConvolvers } = makeMockAudioContextForPool();

    // Frame 1 pluck: starts ringing with 1-channel CPU body IR
    const evalFrame1 = evaluateTautString(stringNode, sceneNodes)!;
    const triggered = triggerOrMutateModalVoice({
      ctx,
      outputBus,
      nodeId: stringNode.id,
      level: 0.4,
      tauC: 0.001,
      brightness: 0.7,
      isPluck: true,
      voices: evalFrame1.profile.modes,
      rawIrVoices: evalFrame1.rawStringModes,
      bodyIr: evalFrame1.profile.bodyIr,
      bodyIrRight: evalFrame1.profile.bodyIrRight ?? null,
      bodyIrSig: evalFrame1.profile.bodyIrSig,
    });
    expect(triggered).not.toBeNull();
    expect(createdConvolvers).toHaveLength(1);
    expect(createdConvolvers[0].buffer?.numberOfChannels).toBe(1);

    // Background stereo IR bake completes while the plucked note is still ringing
    adapterGate.resolve(null);
    await vi.waitFor(() => {
      expect(createdConvolvers.length).toBe(2);
    }, { timeout: 10000 });

    // Old 1-channel convolver disconnected; new 2-channel stereo convolver attached!
    expect(createdConvolvers[0].disconnected).toBe(true);
    expect(createdConvolvers[1].buffer?.numberOfChannels).toBe(2);
  });
});
