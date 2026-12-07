// ---------------------------------------------------------------------------
// The export modal's end of the mold worker
// ---------------------------------------------------------------------------
//
// One worker per open modal, torn down with it. Requests are numbered and
// answered in order — the worker is single-threaded and handles one message at a
// time — so the caller can tell a stale answer from the current one by its id
// and drop what it no longer wants.
//
// Falls back to generating inline where there is no Worker at all (a test
// environment, an ancient browser). That path blocks, which is the thing this
// module exists to avoid, but a modal that works slowly beats one that does not
// work.

import {
  DEFAULT_MOLD_OPTIONS,
  generateMoldMeshes,
  lastMoldOptions,
  moldSummary,
  moldPreviewBuffers,
  moldFeatureLines,
  type MoldHalfBuffers,
  type MoldOptions,
  type MoldSummary,
} from './moldExporter';
import {
  simulateCastFromMoldNode,
  simulateCastFromMoldResult,
  type MoldCastSimulationOptions,
  type MoldCastSimulationResult,
} from './moldCastSimulation';
import type { SceneGraph, SceneNode } from '../types/scene';
import { feedRouteOf, ventStubsOf } from './moldGating';
import { loadManifold } from './sculptCut';
import {
  CAST_MATERIALS,
  castMaterial as castMaterialSpec,
  castMaterialWarnings,
  castWeightG,
  mixGrams,
  resolveCastMaterial,
  type CastMaterialId,
} from './castMaterials';
import { stlToMesh } from './stlMesh';
import { LINER_PAIRS, linerPair, pairSoftenC, resolveLinerPair } from './linerMaterials';
import { isCardinalPullDirection } from './pullAxis';
import { MELTS_REFUSAL, WATER_BASED_REFUSAL } from './moldLiner';
import { dfmReportFor } from './dfmWorkerClient';
import type { SimulationPart } from './simulatedPart';
import { appendSolidTriangles, collectSceneTriangles } from './contourSliceExporter';
import { soupVolume, type PourBoxOptions } from './siliconeMold';
import { getNodeWorldTransform } from './laserCutExporter';
import { resolveCsgGeoms } from './csg';
import { addSimulationToScene, sceneStockTransform } from '../hooks/useAddSimulation';
import { useStore } from '../store/useStore';
import { printLimits } from './printerSettings';
import { workerStoppedError } from './staleBuild';
import { isSiliconeMold, pourBoxIn, pourSelection } from './pourTarget';
import { pourBoxOptionsFor } from './pourBoxScene';
import { mcpMoldSubject } from './moldSubject';
import { deviationMm, masterSoup, metalChain, siliconeChain, type ChainPiece, type ChainResult, type MetalChain, type SiliconeChain } from './castChain';
import { addMetalChain, addSiliconeChain } from './castChainActions';
import { DEFAULT_TAB_DRAFT, DEFAULT_TAB_MATERIAL, materialFitsTab, tabMaterials } from './moldTabs';
import { lastCastOptions, type CastOptions } from './castPatternExporter';
import { POUR_DIRECTIONS, type PourDirection, type PourInfo } from './pourCast';

export interface MoldPreview {
  summary: MoldSummary;
  /** Each half as drawn: with a liner, its rigid shell/holder only. */
  bottom: MoldHalfBuffers;
  top: MoldHalfBuffers | null;
  /** The soluble liner or insert of each half, when the mold has one. */
  liner: { bottom: MoldHalfBuffers; top: MoldHalfBuffers | null } | null;
}

type Settle = { resolve: (v: never) => void; reject: (e: Error) => void };

/** A queued GENERATE replaced by a newer GENERATE before the worker started it. */
export class MoldSupersededError extends Error {
  constructor() {
    super('Replaced by a newer mold request before it ran.');
    this.name = 'Superseded';
  }
}

type MoldQueuedJob = {
  id: number;
  type: string;
  scene?: SceneGraph;
  message: Record<string, unknown>;
  transfer: Transferable[];
  settle: Settle;
};

export class MoldWorkerClient {
  private worker: Worker | null = null;
  private seq = 0;
  private pending = new Map<number, Settle>();
  private running: number | null = null;
  private queue: MoldQueuedJob[] = [];
  /** The scene the worker already holds, so a slider drag sends options alone. */
  private sceneSent: SceneGraph | null = null;
  private lastScene: SceneGraph | null = null;
  private lastResult: ReturnType<typeof generateMoldMeshes> | null = null;
  /** Why the worker died, until a request that carries its own inputs starts another. */
  private stopped: Promise<Error> | null = null;

  constructor() {
    this.spawn();
  }

  private spawn() {
    if (typeof Worker === 'undefined') return;
    try {
      const worker = new Worker(new URL('../workers/moldWorker.ts', import.meta.url), {
        type: 'module',
      });
      this.worker = worker;
      worker.onmessage = (evt: MessageEvent) => {
        const msg = evt.data;
        const settle = this.pending.get(msg.id);
        if (!settle) return;
        this.pending.delete(msg.id);
        if (msg.type === 'FAILED') settle.reject(new Error(msg.message));
        else if (msg.type === 'GENERATED') {
          settle.resolve({ summary: msg.summary, bottom: msg.bottom, top: msg.top, liner: msg.liner ?? null } as never);
        } else if (msg.type === 'STL' || msg.type === 'THREEMF') settle.resolve(msg.bytes as never);
        else if (msg.type === 'CAST' || msg.type === 'CHAIN') settle.resolve(msg.result as never);
        if (msg.id === this.running) {
          this.running = null;
          this.pump();
        }
      };
      // A worker that dies leaves every caller awaiting forever otherwise. It
      // is replaced, not kept: one that never loaded drops every later message
      // unanswered. Most often it never loaded because the tab outlived a
      // deploy, and the error then says so.
      const handleBroken = (fallbackMessage: string) => {
        const settles = [...this.pending.values(), ...this.queue.map((j) => j.settle)];
        this.pending.clear();
        this.queue = [];
        this.running = null;
        this.sceneSent = null;
        worker.terminate();
        if (this.worker !== worker) return;
        const stopped = workerStoppedError(fallbackMessage);
        this.stopped = stopped;
        void stopped.then((failed) => {
          for (const settle of settles) settle.reject(failed);
        });
      };
      worker.onerror = () => handleBroken('The mold worker stopped.');
      worker.onmessageerror = () => handleBroken('The mold worker could not read the worker response.');
    } catch {
      this.worker = null;
    }
  }

  private pump(): void {
    while (this.running === null && this.queue.length > 0 && this.worker && !this.stopped) {
      const job = this.queue.shift()!;
      this.pending.set(job.id, job.settle);
      this.running = job.id;
      const prevScene = this.sceneSent;
      const payload: Record<string, unknown> = { ...job.message, id: job.id };
      if (job.type === 'GENERATE' && job.scene !== undefined) {
        if (job.scene !== this.sceneSent) {
          payload.scene = job.scene;
          this.sceneSent = job.scene;
        }
      }
      try {
        this.worker.postMessage(payload, job.transfer);
        return;
      } catch (e) {
        this.pending.delete(job.id);
        this.running = null;
        this.sceneSent = prevScene;
        job.settle.reject(e instanceof Error ? e : new Error(String(e)));
      }
    }
  }

  /** Numbers a request and hands back the promise its answer will settle. */
  private send<T>(message: Record<string, unknown>, transfer: Transferable[] = [], sceneForGenerate?: SceneGraph): Promise<T> {
    const id = ++this.seq;
    const type = String(message.type ?? '');
    return new Promise<T>((resolve, reject) => {
      // Latest-wins coalescing for queued GENERATE requests: if the tail of the
      // queue is an unstarted GENERATE (no dependent STL/THREEMF/CAST behind it),
      // supersede it so rapid slider drags never pile up stale mold builds.
      if (type === 'GENERATE' && this.queue.length > 0 && this.queue[this.queue.length - 1].type === 'GENERATE') {
        const stale = this.queue.pop()!;
        stale.settle.reject(new MoldSupersededError());
      }
      this.queue.push({
        id,
        type,
        scene: sceneForGenerate,
        message,
        transfer,
        settle: { resolve: resolve as (v: never) => void, reject },
      });
      this.pump();
    });
  }

  /**
   * A fresh worker for a request that carries everything it needs. Not started
   * from onerror, which would loop load-fail-respawn on an out-of-date tab.
   */
  private revive() {
    if (!this.stopped) return;
    this.stopped = null;
    this.spawn();
  }

  async generate(scene: SceneGraph, asked: Partial<MoldOptions>): Promise<MoldPreview> {
    this.revive();
    // Every mold is held to the printer on the bench, whoever asked for it.
    const options: Partial<MoldOptions> = { printLimits: printLimits(useStore.getState().printer), ...asked };
    if (!this.worker) {
      const wasm = await loadManifold().catch(() => null);
      const result = generateMoldMeshes(scene, options, wasm);
      this.lastScene = scene;
      this.lastResult = result;
      return {
        summary: moldSummary(result),
        ...moldPreviewBuffers(result),
      };
    }

    return this.send<MoldPreview>({ type: 'GENERATE', options }, [], scene);
  }

  /** The plate as binary STL, encoded from whatever was generated last. */
  async stl(): Promise<Uint8Array> {
    if (!this.worker) return this.lastResult?.binarySTL ?? new Uint8Array(84);
    // The mold the dead worker held is gone with it.
    if (this.stopped) throw await this.stopped;
    return this.send<Uint8Array>({ type: 'STL' });
  }

  /** The lined mold as a 3MF (two-filament assembly, or separate holder + insert objects on the bed). */
  async threeMf(): Promise<Uint8Array> {
    if (!this.worker) {
      const bytes = this.lastResult?.threeMf;
      if (!bytes) throw new Error('This mold has no liner, so there is no two-material 3MF.');
      return bytes;
    }
    if (this.stopped) throw await this.stopped;
    return this.send<Uint8Array>({ type: 'THREEMF' });
  }

  /**
   * The silicone chain: pour the silicone round the master in its box, turn the
   * mold over, vent it, and pour the material in (castChain.ts).
   */
  async siliconeChain(scene: SceneGraph, ids: string[], boxOptions: Partial<PourBoxOptions>, material: CastMaterialId): Promise<ChainResult<SiliconeChain>> {
    this.revive();
    if (!this.worker) return siliconeChain(scene, ids, boxOptions, material);
    return this.send<ChainResult<SiliconeChain>>({ type: 'CHAIN_SILICONE', scene, ids, boxOptions, material });
  }

  /** The metal chain: pattern in its flask, filled round, burnt or drawn out, and poured (castChain.ts). */
  async metalChain(scene: SceneGraph, options: Partial<CastOptions>): Promise<ChainResult<MetalChain>> {
    this.revive();
    if (!this.worker) return metalChain(scene, options);
    return this.send<ChainResult<MetalChain>>({ type: 'CHAIN_METAL', scene, options });
  }

  /** Simulates the cast solid from whatever mold was generated last; `measure` sets it against the part. */
  async cast(options?: MoldCastSimulationOptions, measure = false): Promise<MoldCastSimulationResult> {
    if (!this.worker) {
      if (!this.lastResult) {
        return {
          success: false,
          error: 'No mold generated yet.',
          warnings: [],
          mesh: { positions: new Float32Array(0), faces: new Uint32Array(0) },
          castVolumeMm3: 0,
          sizeMm: { width: 0, depth: 0, height: 0 },
          cavityComponents: 0,
        };
      }
      const castResult = await simulateCastFromMoldResult(this.lastResult, options);
      if (measure && castResult.success && this.lastScene) {
        const measured = options?.trimChannels
          ? castResult
          : await simulateCastFromMoldResult(this.lastResult, { ...options, trimChannels: true });
        if (measured.success) {
          const faces = measured.mesh.faces;
          const pos = measured.mesh.positions;
          const soup = new Float64Array(faces.length * 3);
          for (let i = 0; i < faces.length; i++) {
            const o = faces[i] * 3;
            const d = i * 3;
            soup[d] = pos[o];
            soup[d + 1] = pos[o + 1];
            soup[d + 2] = pos[o + 2];
          }
          castResult.deviation = deviationMm(soup, masterSoup(await loadManifold(), this.lastScene)) ?? undefined;
        }
      }
      return castResult;
    }
    // The mold the dead worker held is gone with it.
    if (this.stopped) throw await this.stopped;
    return this.send<MoldCastSimulationResult>({ type: 'CAST', options, measure });
  }

  /** Simulates the cast solid from an existing mold SceneNode off the main thread. */
  async castNode(node: SceneNode, options?: MoldCastSimulationOptions): Promise<MoldCastSimulationResult> {
    this.revive();
    if (!this.worker) {
      const res = await simulateCastFromMoldNode(node, options);
      const short = res.success ? pourShortfallWarning(node, res.castVolumeMm3) : null;
      return short ? { ...res, warnings: [short, ...(res.warnings ?? [])] } : res;
    }
    const res = await this.send<MoldCastSimulationResult>({ type: 'CAST_NODE', node, options });
    const short = res.success ? pourShortfallWarning(node, res.castVolumeMm3) : null;
    return short ? { ...res, warnings: [short, ...(res.warnings ?? [])] } : res;
  }

  dispose() {
    const settles = [...this.pending.values(), ...this.queue.map((j) => j.settle)];
    this.worker?.terminate();
    this.worker = null;
    this.pending.clear();
    this.queue = [];
    this.running = null;
    this.sceneSent = null;
    this.lastScene = null;
    this.lastResult = null;
    this.stopped = null;
    const err = new MoldSupersededError();
    for (const settle of settles) settle.reject(err);
  }
}

/**
 * The master's sections a cast will not keep, as warnings: below what the
 * poured material fills, or what a printed mold draws (dfm.ts,
 * cast_thin_section). A mold of a gear with 0.4 mm tooth tips said nothing.
 */
async function thinSectionWarnings(scene: SceneGraph, material: CastMaterialId | undefined): Promise<string[]> {
  const report = await dfmReportFor(scene, 'cast', { castMaterial: material ?? 'epoxy' }).catch(() => null);
  return (report?.findings ?? [])
    .filter((f) => f.id === 'cast_thin_section' && !f.passed)
    .map((f) => `${f.title}: ${f.detail} ${f.fix}`);
}

/** What a mold body records about its master (see SceneNode.simulation.mold). */
export function moldMasterRecord(
  scene: SceneGraph,
  summary: Pick<MoldSummary, 'moldType' | 'pullDirection' | 'cavityHoldsTop' | 'bottomHalf' | 'topHalf' | 'features'> & { liner?: MoldSummary['liner'] },
): NonNullable<NonNullable<SceneNode['simulation']>['mold']> {
  // Scene triangles are in metres.
  const volumeMm3 = Math.abs(soupVolume(collectSceneTriangles(scene).tris)) * 1e9;
  const laidOpen = summary.moldType === 'clamshell' && Boolean(summary.topHalf);
  const lp = summary.liner ? linerPair(summary.liner.pair) : null;
  return {
    masterVolumeMm3: Math.round(volumeMm3),
    laidOpen,
    ...(laidOpen ? { partingZMm: { cavity: summary.bottomHalf.partingZMm, lid: summary.topHalf!.partingZMm } } : {}),
    ...(summary.bottomHalf.splitOpen ? { splitOpenShiftMm: summary.bottomHalf.splitOpen.closeShiftMm } : {}),
    ...(summary.pullDirection ? { pullDirection: summary.pullDirection } : {}),
    cavityHoldsTop: Boolean(summary.cavityHoldsTop),
    ...(feedRouteOf(summary.features) ? { feed: feedRouteOf(summary.features) } : {}),
    ...(ventStubsOf(summary.features) ? { ventStubs: ventStubsOf(summary.features) } : {}),
    ...(summary.features ? { featureLines: moldFeatureLines(summary.features) } : {}),
    ...(summary.liner && lp
      ? {
          liner: {
            pair: summary.liner.pair,
            label: lp.label,
            shellMaterial: summary.liner.shellMaterial,
            linerMaterial: summary.liner.linerMaterial,
            solvent: summary.liner.solvent,
            waterSoluble: lp.waterSoluble,
            softenC: pairSoftenC(lp),
            construction: summary.liner.construction,
          },
        }
      : {}),
  };
}

/** How to use a lined mold, for its note card: the clamp, the release and the dissolving go with every one. */
export function moldStepLines(summary: Pick<MoldSummary, 'liner'>): string[] {
  return summary.liner ? summary.liner.steps.map((step, i) => `Step ${i + 1}: ${step}`) : [];
}

/** A pour this far under the master's volume is not the casting. */
const SHORT_POUR_SHARE = 0.9;

/**
 * Whether a pour into a generated mold came up short of its master, in words.
 * A clamshell lying open as it prints is closed before the pour
 * (moldCastSimulation.ts); it used to fill each half on its own and come back
 * at 56% of the master, with a warning that said so rather than a casting.
 */
export function pourShortfallWarning(node: SceneNode, castVolumeMm3: number): string | null {
  const mold = node.simulation?.mold;
  if (mold && mold.masterVolumeMm3 > 0) return shortfallWarning(castVolumeMm3, mold.masterVolumeMm3, "the master's volume");
  // A master in its pour box: the silicone the box was planned to take.
  const box = pourBoxIn(node);
  if (box?.siliconeMm3 && box.siliconeMm3 > 0) return shortfallWarning(castVolumeMm3, box.siliconeMm3, 'the silicone the pour box takes');
  return null;
}

/** A casting well under what it should come to, in words; null when it is not. */
export function shortfallWarning(castVolumeMm3: number, expectedMm3: number, of: string): string | null {
  if (!(expectedMm3 > 0)) return null;
  const share = castVolumeMm3 / expectedMm3;
  return share < SHORT_POUR_SHARE
    ? `The pour came to ${Math.round(share * 100)}% of ${of}: it stopped short of filling the cavity (a fill depth below the rim, the side poured from, or trapped air). Check the pour direction and fill.`
    : null;
}

/** A soluble liner's natural, a pale cream, beside the simulation's wood for the shell; clips in slate. */
const LINER_RGBA = [0.95, 0.93, 0.82, 1];
const CLIP_RGBA = [0.30, 0.36, 0.44, 1];

/** A mold's printed pieces as the scene body's geoms (see simulatedBody's `parts`). */
export function moldSceneParts(summary: Pick<MoldSummary, 'parts'>): SimulationPart[] {
  return (summary.parts ?? []).map((p) => ({
    name: p.name,
    triangles: p.triangles,
    ...(p.role === 'liner' ? { rgba: LINER_RGBA } : p.role === 'clip' ? { rgba: CLIP_RGBA } : {}),
  }));
}

const PULL_DIRECTIONS: readonly string[] = ['auto', '+z', '-z', '+y', '-y', '+x', '-x'];

export function moldOptionsFor(
  msg: Record<string, unknown>,
  scene?: Pick<SceneGraph, 'simFidelity'>,
): {
  options: Partial<MoldOptions>;
  fromDialog: boolean;
  /** Set when an option names something that does not exist. */
  error?: string;
} {
  const fromDialog = lastMoldOptions();
  const pos = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
  const castMaterial = resolveCastMaterial(msg.castMaterial);
  const badMaterial = msg.castMaterial !== undefined && (!castMaterial || castMaterialSpec(castMaterial).metal || Boolean(castMaterialSpec(castMaterial).slip));
  const asked = msg.linerMaterial ?? msg.linerPair;
  const linerPairId = resolveLinerPair(asked);
  const badLiner = asked !== undefined && !linerPairId;
  const normDraftMode = msg.draftMode === 'center' ? 'centre' : msg.draftMode;
  const badMoldType = msg.moldType !== undefined && msg.moldType !== 'open' && msg.moldType !== 'clamshell' && msg.moldType !== 'auto';
  const badPullDir = msg.pullDirection !== undefined && (typeof msg.pullDirection !== 'string' || !PULL_DIRECTIONS.includes(msg.pullDirection));
  const badDraftMode = normDraftMode !== undefined && normDraftMode !== 'remove' && normDraftMode !== 'add' && normDraftMode !== 'centre';
  const badParting = msg.partingFromBaseMm !== undefined && msg.partingFromBaseMm !== null && msg.partingFromBaseMm !== 'auto'
    && !(typeof msg.partingFromBaseMm === 'number' && Number.isFinite(msg.partingFromBaseMm) && msg.partingFromBaseMm >= 0);
  const badSprueAt = msg.sprueAtMm !== undefined && msg.sprueAtMm !== null
    && !(Array.isArray(msg.sprueAtMm) && msg.sprueAtMm.length >= 2 && msg.sprueAtMm.slice(0, 2).every((v: unknown) => typeof v === 'number' && Number.isFinite(v)));
  return {
    ...(badMoldType ? { error: "mold_type is 'auto', 'open' or 'clamshell'." } : {}),
    ...(badPullDir ? { error: `pull_direction is one of ${PULL_DIRECTIONS.join(', ')}.` } : {}),
    ...(badDraftMode ? { error: "draft_mode is 'remove', 'add' or 'centre'." } : {}),
    ...(badParting ? { error: "parting_from_base_mm is 'auto' or a non-negative number in mm." } : {}),
    ...(badSprueAt ? { error: 'sprue_at_mm is [x, y] in scene mm.' } : {}),
    ...(msg.blockShape !== undefined && msg.blockShape !== 'box' && msg.blockShape !== 'fit' ? { error: "block_shape is 'box' or 'fit'." } : {}),
    ...(badLiner ? { error: `liner_material is one of ${LINER_PAIRS.map((p) => p.id).join(', ')}.` } : {}),
    ...(msg.sprueFeed !== undefined && msg.sprueFeed !== 'bottom' && msg.sprueFeed !== 'top' ? { error: "sprue_feed is 'bottom' or 'top'." } : {}),
    ...(msg.linerConstruction !== undefined && msg.linerConstruction !== 'combined' && msg.linerConstruction !== 'insert'
      ? { error: "liner_construction is 'combined' or 'insert'." }
      : {}),
    ...(msg.thinGaps !== undefined && msg.thinGaps !== 'leave' && msg.thinGaps !== 'close' && msg.thinGaps !== 'fix'
      ? { error: "thin_gaps is 'leave', 'close' or 'fix'." }
      : {}),
    ...(badMaterial
      ? { error: `cast_material is one of ${CAST_MATERIALS.filter((m) => !m.metal && !m.slip).map((m) => m.id).join(', ')}; metals go in sand or investment (physics_export_cast), clay slip in a plaster mold (physics_make_slip_mold).` }
      : {}),
    fromDialog: Boolean(fromDialog),
    options: {
      // Without the dialog's choice, an agent gets what the dialog would give a
      // newcomer: the simplest mold that keeps the part.
      ...(fromDialog ?? { ...DEFAULT_MOLD_OPTIONS, moldType: 'auto' as const }),
      ...(msg.moldType === 'open' || msg.moldType === 'clamshell' || msg.moldType === 'auto'
        ? { moldType: msg.moldType }
        : {}),
      ...(typeof msg.pullDirection === 'string' && PULL_DIRECTIONS.includes(msg.pullDirection)
        ? { pullDirection: msg.pullDirection as MoldOptions['pullDirection'] }
        : {}),
      // wall_mm and floor_mm are the tool's names; the dialog's are Wall Margin and Base Floor.
      ...(pos(msg.wallMm ?? msg.wallMarginMm) !== undefined ? { wallMarginMm: pos(msg.wallMm ?? msg.wallMarginMm) } : {}),
      ...(pos(msg.floorMm ?? msg.baseThicknessMm) !== undefined ? { baseThicknessMm: pos(msg.floorMm ?? msg.baseThicknessMm) } : {}),
      ...(pos(msg.pinDiaMm ?? msg.pinDiameterMm) !== undefined ? { pinDiameterMm: pos(msg.pinDiaMm ?? msg.pinDiameterMm) } : {}),
      ...(pos(msg.pinHeightMm) !== undefined ? { pinHeightMm: pos(msg.pinHeightMm) } : {}),
      ...(typeof msg.pinToleranceMm === 'number' && msg.pinToleranceMm >= 0 ? { pinToleranceMm: msg.pinToleranceMm } : {}),
      ...(pos(msg.sprueTopDiaMm) !== undefined ? { sprueTopDiaMm: pos(msg.sprueTopDiaMm) } : {}),
      ...(pos(msg.sprueBottomDiaMm) !== undefined ? { sprueBottomDiaMm: pos(msg.sprueBottomDiaMm) } : {}),
      ...(msg.sprueFeed === 'bottom' || msg.sprueFeed === 'top' ? { sprueFeed: msg.sprueFeed } : {}),
      ...(typeof msg.cavityDepthMm === 'number' ? { cavityDepthMm: msg.cavityDepthMm } : {}),
      // draft_deg is the tool's name for it, as on the metal chains.
      ...(typeof msg.draftAngleDeg === 'number' ? { draftAngleDeg: msg.draftAngleDeg }
        : typeof msg.draftDeg === 'number' ? { draftAngleDeg: msg.draftDeg } : {}),
      ...(normDraftMode === 'remove' || normDraftMode === 'add' || normDraftMode === 'centre' ? { draftMode: normDraftMode } : {}),
      ...(msg.partingFromBaseMm === 'auto' || (typeof msg.partingFromBaseMm === 'number' && Number.isFinite(msg.partingFromBaseMm) && msg.partingFromBaseMm >= 0)
        ? { partingFromBaseMm: msg.partingFromBaseMm } : {}),
      ...(Array.isArray(msg.sprueAtMm) && msg.sprueAtMm.length >= 2 && msg.sprueAtMm.slice(0, 2).every((v: unknown) => typeof v === 'number' && Number.isFinite(v))
        ? { sprueAtMm: [msg.sprueAtMm[0], msg.sprueAtMm[1]] as [number, number] } : {}),
      ...(typeof msg.allowUndercuts === 'boolean' ? { allowUndercuts: msg.allowUndercuts } : {}),
      ...(msg.blockShape === 'box' || msg.blockShape === 'fit' ? { blockShape: msg.blockShape } : {}),
      ...(typeof msg.includeSprue === 'boolean' ? { includeSprue: msg.includeSprue } : {}),
      ...(typeof msg.includeVents === 'boolean' ? { includeVents: msg.includeVents } : {}),
      ...(pos(msg.ventDiaMm) !== undefined ? { ventDiaMm: pos(msg.ventDiaMm) } : {}),
      ...(typeof msg.includePryNotches === 'boolean' ? { includePryNotches: msg.includePryNotches } : {}),
      ...(typeof msg.separable === 'boolean' ? { separable: msg.separable } : {}),
      ...(typeof msg.dissolvableLiner === 'boolean' ? { dissolvableLiner: msg.dissolvableLiner } : {}),
      ...(typeof msg.linerSkinMm === 'number' && msg.linerSkinMm > 0 ? { linerSkinMm: msg.linerSkinMm } : {}),
      ...(castMaterial ? { castMaterial } : {}),
      ...(linerPairId
        ? { linerPair: linerPairId }
        : msg.dissolvableLiner === true && asked === undefined && castMaterial && castMaterialSpec(castMaterial).waterBased
          ? { linerPair: 'abs_hips' as const }
          : {}),
      ...(msg.linerConstruction === 'combined' || msg.linerConstruction === 'insert' ? { linerConstruction: msg.linerConstruction } : {}),
      ...(typeof msg.sealRidge === 'boolean' ? { sealRidge: msg.sealRidge } : {}),
      ...(msg.thinGaps === 'leave' || msg.thinGaps === 'close' || msg.thinGaps === 'fix' ? { thinGaps: msg.thinGaps } : {}),
      highFidelity: typeof msg.highFidelity === 'boolean'
        ? msg.highFidelity
        : (scene ?? useStore.getState().sceneGraph).simFidelity === 'print',
    },
  };
}

/** Words for the side a pour came from, as the mold stands in the scene. */
export function pourSideLabel(dir: PourDirection): string {
  return {
    '+z': 'from the top',
    '-z': 'from underneath, the mold turned over',
    '+x': 'from the +X side, the mold on its side',
    '-x': 'from the -X side, the mold on its side',
    '+y': 'from the +Y side, the mold on its side',
    '-y': 'from the -Y side, the mold on its side',
  }[dir];
}

/** The undercut warning, or null when a rigid mold lets go. */
export function pourUndercutWarning(pour: PourInfo): string | null {
  return pour.undercutMm2 > 0
    ? `Undercut (${pour.undercutMm2.toLocaleString()} mm² trapped): requires a flexible mold or flexible casting material to demold.`
    : null;
}

/** The hole that has to be stopped before pouring, or null. */
export function pourPlugNote(pour: PourInfo): string | null {
  return pour.plugMm2
    ? `Open underneath through ${pour.plugMm2} mm²: plug it before pouring (a wick through it does).`
    : null;
}

function pourDetails(pour: PourInfo): string[] {
  const warning = pourUndercutWarning(pour);
  const plug = pourPlugNote(pour);
  return [
    `Poured ${pourSideLabel(pour.direction)}, ${pour.filledMm} mm deep of ${pour.depthMm} mm`,
    ...(plug ? [plug] : []),
    ...(warning ? [warning] : []),
  ];
}

/**
 * Adds what was poured into a mold body (or a group of them) to the scene, set
 * beside the mold or over it.
 */
export async function addPourToScene(
  moldNode: SceneNode,
  castRes: MoldCastSimulationResult,
  placement: 'beside' | 'overlay',
  material?: CastMaterialId,
): Promise<{ id: string; name: string }> {
  const moldTrisM: number[] = [];
  const walkMold = (n: SceneNode, parentMat?: ReturnType<typeof getNodeWorldTransform>) => {
    const mat = getNodeWorldTransform(n, parentMat);
    for (const g of resolveCsgGeoms(n, 'render')) {
      if (g.role === 'collision') continue;
      appendSolidTriangles({ ...g, textures: undefined }, mat, moldTrisM);
    }
    for (const ch of n.children || []) walkMold(ch, mat);
  };
  walkMold(moldNode);
  const lo: [number, number, number] = [Infinity, Infinity, Infinity];
  const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < moldTrisM.length; i++) {
    const v = moldTrisM[i] * 1000;
    if (v < lo[i % 3]) lo[i % 3] = v;
    if (v > hi[i % 3]) hi[i % 3] = v;
  }
  if (!moldTrisM.length) {
    lo.fill(0);
    hi.fill(0);
  }
  const besideMinZ = placement === 'beside' && pourBoxIn(moldNode) ? Math.max(0, lo[2]) : lo[2];
  const moldTransform = {
    modelOriginMm: [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]] as [number, number, number],
    workOriginMm: [0, 0, 0] as [number, number, number],
    scale: [1, 1, 1] as [number, number, number],
    modelMinMm: [lo[0], lo[1], besideMinZ] as [number, number, number],
    modelMaxMm: hi,
  };
  // A simulated mold's name carries its own 'Simulated:' and time stamp, which
  // the cast's name would otherwise repeat inside its own.
  const moldName = moldNode.name
    .replace(/^Simulated: /, '')
    .replace(/ \d{4}-\d{2}-\d{2} \d{2}:\d{2}(_\d+)?$/, '');
  const added = await addSimulationToScene({
    mesh: castRes.mesh,
    transform: moldTransform,
    kind: 'cast',
    label: `Cast from ${moldName}`,
    placement,
    ...(material ? { material } : {}),
    details: [
      `Simulated casting from mold: ${moldNode.name} (${moldNode.id})`,
      `Cast dimensions: ${castRes.sizeMm.width} × ${castRes.sizeMm.depth} × ${castRes.sizeMm.height} mm`,
      ...(castRes.pour ? pourDetails(castRes.pour) : []),
    ],
  });
  if (castRes.textures && castRes.textures.length > 0) {
    const castGeom = useStore.getState().sceneGraph.nodes.find((n) => n.id === added.id)?.geoms?.[0];
    if (castGeom) {
      useStore.getState().setGeomTextures(added.id, castGeom.name, castRes.textures);
    }
  }
  return added;
}

/** A chain's piece as an MCP reply. */
function pieceReply(p: ChainPiece): Record<string, unknown> {
  return {
    castMaterial: p.material,
    volumeMm3: p.volumeMm3,
    weightG: p.weightG,
    ...(p.mix ? { mixG: { [p.mix.aLabel]: Math.round(p.mix.a * 10) / 10, [p.mix.bLabel]: Math.round(p.mix.b * 10) / 10 } } : {}),
    ...(p.gating ? { gating: p.gating } : {}),
    ...(p.deviation ? { deviationMm: p.deviation } : {}),
    ...(p.notes.length ? { materialNotes: p.notes } : {}),
  };
}

/** method 'silicone', 'sand' or 'lost-pla': the whole job to the finished piece. */
async function runMcpChain(
  msg: Record<string, unknown>,
  scene: SceneGraph,
  pickSubject: () => ReturnType<typeof mcpMoldSubject>,
): Promise<Record<string, unknown>> {
  const subject = pickSubject();
  if ('error' in subject) return { ok: false, error: subject.error };
  const method = msg.method as 'silicone' | 'sand' | 'lost-pla';
  const tab = method;
  const named = resolveCastMaterial(msg.castMaterial);
  if (msg.castMaterial !== undefined && (!named || !materialFitsTab(tab, named))) {
    return { ok: false, error: `For method '${method}', cast_material is one of ${tabMaterials(tab).map((m) => m.id).join(', ')}.` };
  }
  const remembered = method === 'silicone' ? null : lastCastOptions(method);
  const material = named ?? (remembered?.metalId as CastMaterialId | undefined) ?? DEFAULT_TAB_MATERIAL[tab];
  const client = new MoldWorkerClient();
  try {
    if (method === 'silicone') {
      // The box already round the master as physics_make_pour_box made it,
      // else one at its default sizes, with any hole through the silicone asked for.
      const madeBox = pourBoxOptionsFor(scene, subject.ids);
      const boxOptions: Partial<PourBoxOptions> = { ...madeBox };
      const splitSleeve = msg.splitSleeve ?? msg.split_sleeve;
      if (typeof splitSleeve === 'boolean') boxOptions.splitSleeve = splitSleeve;
      const coverMm = msg.coverMm ?? msg.cover_mm;
      if (typeof coverMm === 'number' && Number.isFinite(coverMm) && coverMm > 0) boxOptions.coverMm = coverMm;
      const siliconeBudgetG = msg.siliconeBudgetG ?? msg.silicone_budget_g;
      if (typeof siliconeBudgetG === 'number' && Number.isFinite(siliconeBudgetG) && siliconeBudgetG > 0) {
        boxOptions.siliconeBudgetG = siliconeBudgetG;
      }
      if (msg.shape !== undefined) {
        if (msg.shape === 'fit' || msg.shape === 'round' || msg.shape === 'box') boxOptions.shape = msg.shape;
        else return { ok: false, error: "shape is 'fit', 'round' or 'box'." };
      }
      if (msg.hole === 'wick' || msg.hole === 'pour' || msg.hole === 'fixing') boxOptions.hole = msg.hole;
      else if (msg.hole === 'none') boxOptions.hole = null;
      else if (msg.hole !== undefined && msg.hole !== null) {
        return { ok: false, error: "hole is 'wick', 'pour', 'fixing' or 'none'." };
      }
      const holeDia = msg.holeDiaMm ?? msg.hole_dia_mm;
      if (typeof holeDia === 'number' && holeDia > 0) boxOptions.holeDiaMm = holeDia;
      const holeAt = msg.holeAtMm ?? msg.hole_at_mm;
      if (Array.isArray(holeAt) && holeAt.length === 2 && holeAt.every((v) => typeof v === 'number')) {
        boxOptions.holeAtMm = holeAt as [number, number];
      }
      const wallMm = msg.wallMm ?? msg.wall_mm;
      if (typeof wallMm === 'number' && Number.isFinite(wallMm) && wallMm > 0) boxOptions.wallMm = wallMm;
      const baseMm = msg.baseMm ?? msg.base_mm ?? msg.floorMm;
      if (typeof baseMm === 'number' && Number.isFinite(baseMm) && baseMm > 0) boxOptions.baseMm = baseMm;
      const clearanceMm = msg.clearanceMm ?? msg.clearance_mm;
      if (typeof clearanceMm === 'number' && Number.isFinite(clearanceMm) && clearanceMm >= 0) boxOptions.clearanceMm = clearanceMm;
      const grooveMm = msg.grooveMm ?? msg.groove_mm;
      if (typeof grooveMm === 'number' && Number.isFinite(grooveMm) && grooveMm >= 0) boxOptions.grooveMm = grooveMm;
      const freeboardMm = msg.freeboardMm ?? msg.freeboard_mm;
      if (typeof freeboardMm === 'number' && Number.isFinite(freeboardMm) && freeboardMm >= 0) boxOptions.freeboardMm = freeboardMm;
      const rimMm = msg.rimMm ?? msg.rim_mm;
      if (typeof rimMm === 'number' && Number.isFinite(rimMm) && rimMm >= 0) boxOptions.rimMm = rimMm;
      if (msg.pullDirection !== undefined && msg.pullDirection !== null) {
        if (!isCardinalPullDirection(msg.pullDirection)) {
          return { ok: false, error: "pull_direction must be '+z', '-z', '+x', '-x', '+y', or '-y'." };
        }
        if (msg.pullDirection !== '+z') {
          return { ok: false, error: "For method='silicone' simulation, rotate the master in the scene (or use physics_make_pour_box with out_dir for a non-'+z' pull_direction)." };
        }
      }
      if (msg.silicone !== undefined) {
        const silicone = resolveCastMaterial(msg.silicone);
        if (silicone && castMaterialSpec(silicone).silicone) boxOptions.silicone = silicone as PourBoxOptions['silicone'];
        else return { ok: false, error: `Unknown silicone '${String(msg.silicone)}'.` };
      }
      const chainWarnings: string[] = [];
      if (msg.placement === 'overlay') chainWarnings.push("placement='overlay' is not supported for silicone chains; placed beside the master.");
      if (msg.trimChannels !== undefined || msg.orientUpright !== undefined || msg.airAware !== undefined) {
        chainWarnings.push('trim_channels, orient_upright, and air_aware apply to rigid mold pours, not silicone chains.');
      }
      const r = await client.siliconeChain(scene, subject.ids, boxOptions, material);
      if (!r.ok) return { ok: false, error: r.error };
      const added = await addSiliconeChain(r, subject.ids);
      return {
        ok: true, kind: 'mold_cast', method,
        molded: { label: subject.label, ids: subject.ids },
        id: added.piece.id, name: added.piece.name,
        siliconeMold: { id: added.siliconeMold!.id, name: added.siliconeMold!.name, selected: true, vents: r.vents, silicone: r.silicone },
        pouredThrough: r.pouredThrough,
        pourBoxFrom: madeBox ? 'the pour box in the scene' : 'the defaults',
        ...pieceReply(r.piece),
        ...(added.replaced.length ? { replaced: added.replaced } : {}),
        warnings: [...chainWarnings, ...r.warnings],
      };
    }
    // The parting, riser, sprue and gating last planned for this method, as
    // the rigid mold takes the Rigid tab's.
    const chainWarnings: string[] = [];
    if (msg.placement === 'overlay') chainWarnings.push(`placement='overlay' is not supported for ${method} chains; placed beside the master.`);
    if (msg.trimChannels !== undefined || msg.orientUpright !== undefined || msg.airAware !== undefined) {
      chainWarnings.push(`trim_channels, orient_upright, and air_aware apply to rigid mold pours, not ${method} chains.`);
    }
    const normMetalDraftMode = msg.draftMode === 'center' ? 'centre' : msg.draftMode;
    if (normMetalDraftMode !== undefined && normMetalDraftMode !== null && normMetalDraftMode !== 'add' && normMetalDraftMode !== 'remove' && normMetalDraftMode !== 'centre') {
      return { ok: false, error: "draft_mode is 'add', 'remove' or 'centre'." };
    }
    if (msg.riserType !== undefined && msg.riserType !== null && msg.riserType !== 'blind' && msg.riserType !== 'open') {
      return { ok: false, error: "riser_type is 'blind' or 'open'." };
    }
    if (msg.pullDirection !== undefined && msg.pullDirection !== null && !isCardinalPullDirection(msg.pullDirection)) {
      return { ok: false, error: "pull_direction must be '+z', '-z', '+x', '-x', '+y', or '-y'." };
    }
    const options: Partial<CastOptions> = {
      ...remembered,
      splitPattern: false,
      method,
      metalId: material,
      draftDeg: typeof msg.draftDeg === 'number' ? msg.draftDeg : remembered?.draftDeg ?? DEFAULT_TAB_DRAFT[tab],
      ...(normMetalDraftMode === 'add' || normMetalDraftMode === 'remove' || normMetalDraftMode === 'centre' ? { draftMode: normMetalDraftMode } : {}),
      ...(typeof msg.shrinkPercent === 'number' && msg.shrinkPercent >= 0 ? { shrinkPercent: msg.shrinkPercent } : {}),
      ...(typeof msg.addGating === 'boolean' ? { addGating: msg.addGating } : {}),
      ...(msg.partingFromBaseMm === 'auto' || (typeof msg.partingFromBaseMm === 'number' && Number.isFinite(msg.partingFromBaseMm) && msg.partingFromBaseMm >= 0)
        ? { partingFromBaseMm: msg.partingFromBaseMm } : {}),
      ...(typeof msg.sprueDiaMm === 'number' && Number.isFinite(msg.sprueDiaMm) && msg.sprueDiaMm >= 0 ? { sprueDiaMm: msg.sprueDiaMm } : {}),
      ...(Array.isArray(msg.sprueAtMm) && msg.sprueAtMm.length >= 2 && msg.sprueAtMm.slice(0, 2).every((v: unknown) => typeof v === 'number' && Number.isFinite(v))
        ? { sprueAtMm: [msg.sprueAtMm[0], msg.sprueAtMm[1]] as [number, number] } : {}),
      ...(typeof msg.riserDiaMm === 'number' && Number.isFinite(msg.riserDiaMm) && msg.riserDiaMm >= 0 ? { riserDiaMm: msg.riserDiaMm } : {}),
      ...(Array.isArray(msg.riserAtMm) && msg.riserAtMm.length >= 2 && msg.riserAtMm.slice(0, 2).every((v: unknown) => typeof v === 'number' && Number.isFinite(v))
        ? { riserAtMm: [msg.riserAtMm[0], msg.riserAtMm[1]] as [number, number] } : {}),
      ...(typeof msg.addRiser === 'boolean' ? { addRiser: msg.addRiser } : {}),
      ...(msg.riserType === 'blind' || msg.riserType === 'open' ? { riserType: msg.riserType } : {}),
      ...(typeof msg.pouringCup === 'boolean' ? { pouringCup: msg.pouringCup } : {}),
      ...(isCardinalPullDirection(msg.pullDirection) ? { pullDirection: msg.pullDirection } : {}),
      ...(typeof msg.includeVents === 'boolean' ? { includeVents: msg.includeVents } : {}),
      ...(typeof msg.ventDiaMm === 'number' && Number.isFinite(msg.ventDiaMm) && msg.ventDiaMm >= 0 ? { ventDiaMm: msg.ventDiaMm } : {}),
      ...(typeof msg.maxVents === 'number' && Number.isFinite(msg.maxVents) && msg.maxVents >= 0 ? { maxVents: Math.round(msg.maxVents) } : {}),
      ...(typeof msg.copeDragHeightMm === 'number' && Number.isFinite(msg.copeDragHeightMm) && msg.copeDragHeightMm >= 0
        ? { copeDragHeightMm: msg.copeDragHeightMm } : {}),
    };
    const r = await client.metalChain(subject.scene, options);
    if (!r.ok) return { ok: false, error: r.error };
    const added = await addMetalChain(r, method, subject.ids);
    return {
      ok: true, kind: 'mold_cast', method,
      molded: { label: subject.label, ids: subject.ids },
      id: added.piece.id, name: added.piece.name,
      flask: r.flask,
      optionsFrom: remembered ? 'the pattern last planned (Mold dialog or physics_export_cast)' : 'the defaults',
      ...(method === 'sand' ? { sandG: r.fillG } : { investmentPowderG: r.fillG }),
      filledShare: r.filledShare,
      ...pieceReply(r.piece),
      ...(added.replaced.length ? { replaced: added.replaced } : {}),
      warnings: [...chainWarnings, ...r.warnings],
    };
  } finally {
    client.dispose();
  }
}

/** What a pour weighs in this material, and how to mix it. */
function pourWeight(
  material: CastMaterialId,
  volumeMm3: number,
  mold: { pla: boolean; softenC?: number; name?: string } = { pla: true },
): Record<string, unknown> {
  const grams = castWeightG(material, volumeMm3);
  const mix = mixGrams(material, grams);
  const notes = castMaterialWarnings(material, volumeMm3 / 1000, mold);
  return {
    castMaterial: material,
    weightG: Math.round(grams * 10) / 10,
    ...(mix ? { mixG: { [mix.aLabel]: Math.round(mix.a * 10) / 10, [mix.bLabel]: Math.round(mix.b * 10) / 10 } } : {}),
    ...(notes.length ? { materialNotes: notes } : {}),
  };
}

export async function runMcpMoldSimulation(params: {
  msg: Record<string, unknown>;
  scene: SceneGraph;
  placement: 'beside' | 'overlay';
  toId: (s: string) => string;
  findNodeInScene: (nodes: SceneNode[], id: string) => SceneNode | null;
  /** The bridge's file packer, for a lined mold's 3MF. */
  describeFiles?: (files: { name: string; bytes: Uint8Array }[], include: boolean) => unknown[];
}): Promise<Record<string, unknown>> {
  const { msg, placement, toId, findNodeInScene, describeFiles } = params;
  const fullScene = params.scene;
  const rawIncludeChildren = msg.includeChildren !== undefined ? msg.includeChildren : msg.include_children;
  if (rawIncludeChildren !== undefined && typeof rawIncludeChildren !== 'boolean') {
    return { ok: false, error: 'include_children must be a boolean.' };
  }
  // A new mold is of master_id, else every body.
  const pickSubject = () => mcpMoldSubject(
    fullScene,
    msg.masterId,
    (id) => findNodeInScene(fullScene.nodes, toId(id)),
    'mold',
    'master_id',
    rawIncludeChildren !== false,
  );

  // The Silicone, Sand and Lost PLA tabs' one-click chains: a new mold only,
  // never a pour into one that body_id names.
  if (msg.method !== undefined && msg.method !== 'rigid') {
    if (msg.method !== 'silicone' && msg.method !== 'sand' && msg.method !== 'lost-pla') {
      return { ok: false, error: "method is 'rigid', 'silicone', 'sand' or 'lost-pla'." };
    }
    if (msg.kind !== 'mold_cast' && msg.kind !== 'cast') return { ok: false, error: "method goes with kind 'mold_cast'." };
    if (msg.bodyId !== undefined || msg.targetId !== undefined) {
      return { ok: false, error: 'method makes a new mold of the master; body_id pours into one already in the scene. Pass one or the other.' };
    }
    return runMcpChain(msg, fullScene, pickSubject);
  }
  const { options: moldOpts, fromDialog, error: optionError } = moldOptionsFor(msg, fullScene);
  if (optionError) return { ok: false, error: optionError };
  const optionsFrom = fromDialog ? "the Mold dialog's Rigid tab" : 'the scene defaults';

  const withWorker = async <T,>(fn: (c: MoldWorkerClient) => Promise<T>): Promise<T> => {
    const client = new MoldWorkerClient();
    try {
      return await fn(client);
    } finally {
      client.dispose();
    }
  };

  if (msg.kind === 'mold_cast' || msg.kind === 'cast') {
    const rawBodyId =
      typeof msg.bodyId === 'string'
        ? msg.bodyId
        : typeof msg.targetId === 'string'
          ? msg.targetId
          : undefined;
    // Several bodies, comma separated, pour as one mold: a master and its sleeve.
    const rawIds = rawBodyId ? rawBodyId.split(',').map((s) => s.trim()).filter(Boolean) : [];
    if (rawIds.length > 0) {
      const missing = rawIds.filter((id) => !findNodeInScene(fullScene.nodes, toId(id)));
      if (missing.length > 0) {
        return { ok: false, error: `No mold body with id '${missing.join("', '")}'.` };
      }
      const picked = pourSelection(fullScene.nodes, rawIds.map(toId));
      if (!picked) {
        return { ok: false, error: `No mold body with id '${rawBodyId}'.` };
      }
      if (picked.apart.length > 0) {
        return {
          ok: false,
          error: `${picked.apart.map((n) => `'${n.id}'`).join(', ')} ${picked.apart.length === 1 ? 'does' : 'do'} not touch '${rawIds[0]}', `
            + 'so together they hold nothing: pass only bodies that make one mold, such as a master and its sleeve.',
        };
      }
      const moldNode = picked.node;
      const moldLiner = moldNode.simulation?.mold?.liner;
      if (msg.castMaterial !== undefined && moldOpts.castMaterial) {
        const spec = castMaterialSpec(moldOpts.castMaterial);
        if (spec.silicone && isSiliconeMold(moldNode)) {
          return { ok: false, error: 'That mold is silicone, and silicone sticks to silicone: pour resin, wax, plaster or another cast_material into it.' };
        }
        if (moldLiner) {
          if (spec.meltsInBath) return { ok: false, error: MELTS_REFUSAL(spec.label) };
          if (spec.waterBased && moldLiner.waterSoluble) return { ok: false, error: WATER_BASED_REFUSAL };
        }
      }
      // A master in its pour box fills to the box's line from the top, unless told otherwise.
      const box = pourBoxIn(moldNode);
      const fillMm = typeof msg.fillMm === 'number' && msg.fillMm > 0 ? msg.fillMm : box?.pourDepthMm;
      const orientOpt = msg.orientUpright ?? msg.orient_upright;
      const airOpt = msg.airAware ?? msg.air_aware;
      const castRes = await withWorker((c) =>
        c.castNode(moldNode, {
          trimChannels: msg.trimChannels === true,
          orientUpright: orientOpt !== false,
          ...(moldOpts.castMaterial ? { castMaterial: moldOpts.castMaterial } : {}),
          // Silicone poured round a master in its box is degassed and poured
          // slowly; the air that matters is in what is later poured into it.
          ...(typeof airOpt === 'boolean' ? { airAware: airOpt } : box ? { airAware: false } : {}),
          pour: {
            direction: POUR_DIRECTIONS.includes(msg.pourDirection as PourDirection) ? (msg.pourDirection as PourDirection) : box ? '+z' : 'auto',
            ...(fillMm ? { fillMm } : {}),
          },
        }),
      );
      if (!castRes.success) {
        return {
          ok: false,
          error: castRes.error || 'Could not simulate casting from mold body.',
          warnings: castRes.warnings,
        };
      }
      const added = await addPourToScene(moldNode, castRes, placement, msg.castMaterial !== undefined ? moldOpts.castMaterial : undefined);
      return {
        ok: true,
        id: added.id,
        name: added.name,
        kind: 'mold_cast',
        sourceMoldId: moldNode.id,
        ...(moldNode.simulation?.mold?.featureLines ? { featureNotes: moldNode.simulation.mold.featureLines } : {}),
        ...(castRes.pour ? { pour: castRes.pour } : {}),
        placement,
        fillFrom: typeof msg.fillMm === 'number' && msg.fillMm > 0 ? 'fill_mm' : box ? 'pour box' : 'rim',
        sizeMm: castRes.sizeMm,
        volumeMm3: Math.round(castRes.castVolumeMm3),
        // What a pour with the air in it left unfilled.
        ...(castRes.fill ? { fill: castRes.fill } : {}),
        // Against the master the mold was made from, when it was made here.
        ...(moldNode.simulation?.mold?.masterVolumeMm3
          ? {
              masterVolumeMm3: moldNode.simulation.mold.masterVolumeMm3,
              ofMasterPercent: Math.round((castRes.castVolumeMm3 / moldNode.simulation.mold.masterVolumeMm3) * 100),
            }
          : {}),
        ...(moldOpts.castMaterial && msg.castMaterial !== undefined
          ? pourWeight(moldOpts.castMaterial, castRes.castVolumeMm3, {
              pla: !isSiliconeMold(moldNode),
              softenC: moldLiner?.softenC,
              name: moldLiner?.label,
            })
          : {}),
        cavityComponents: castRes.cavityComponents,
        // What the pour asks of whoever pours it: a hole to plug, and an
        // undercut a rigid mold cannot let go of (silicone, either side, bends).
        warnings: [
          ...castRes.warnings,
          ...(castRes.pour ? [pourPlugNote(castRes.pour)] : []),
          ...(castRes.pour && !box && !isSiliconeMold(moldNode) && !(moldOpts.castMaterial && castMaterialSpec(moldOpts.castMaterial).silicone) ? [pourUndercutWarning(castRes.pour)] : []),
        ].filter((w): w is string => Boolean(w)),
      };
    }

    const subject = pickSubject();
    if ('error' in subject) {
      return { ok: false, error: subject.error };
    }
    const scene = subject.scene;
    const orientOpt = msg.orientUpright ?? msg.orient_upright;
    const airOpt = msg.airAware ?? msg.air_aware;
    const { preview, castRes } = await withWorker(async (c) => {
      const p = await c.generate(scene, moldOpts);
      if (!p.summary.success) return { preview: p, castRes: null };
      const cr = await c.cast({
        trimChannels: msg.trimChannels === true,
        orientUpright: orientOpt !== false,
        ...(typeof airOpt === 'boolean' ? { airAware: airOpt } : {}),
        ...(moldOpts.castMaterial ? { castMaterial: moldOpts.castMaterial } : {}),
      }, true);
      return { preview: p, castRes: cr };
    });
    const moldRes = preview.summary;
    if (!moldRes.success || !castRes) {
      return {
        ok: false,
        error: moldRes.error || 'The mold could not be generated.',
        warnings: moldRes.warnings.filter((w) => w !== moldRes.error),
      };
    }
    if (!castRes.success) {
      return {
        ok: false,
        error: castRes.error || 'The casting could not be simulated from the mold.',
        warnings: castRes.warnings,
      };
    }
    const added = await addSimulationToScene({
      mesh: castRes.mesh,
      transform: sceneStockTransform(),
      kind: 'cast',
      label: 'Mold cast',
      placement,
      ...(msg.castMaterial !== undefined && moldOpts.castMaterial ? { material: moldOpts.castMaterial } : {}),
      details: [
        `Cast dimensions: ${castRes.sizeMm.width} × ${castRes.sizeMm.depth} × ${castRes.sizeMm.height} mm`,
        `Mold type: ${moldRes.moldType === 'open' ? 'One-part open mold' : 'Two-part clamshell mold'}`,
      ],
    });
    if (castRes.textures && castRes.textures.length > 0) {
      const addedNode = findNodeInScene(useStore.getState().sceneGraph.nodes, added.id);
      const castGeom = addedNode?.geoms?.[0];
      if (castGeom) {
        useStore.getState().setGeomTextures(added.id, castGeom.name, castRes.textures);
      }
    }
    const lp = moldRes.liner ? linerPair(moldRes.liner.pair) : null;
    return {
      ok: true,
      id: added.id,
      name: added.name,
      kind: 'mold_cast',
      placement,
      molded: { label: subject.label, ids: subject.ids },
      optionsFrom,
      method: 'rigid',
      moldType: moldRes.moldType,
      pullDirection: moldRes.pullDirection,
      ...(moldRes.setupNote ? { setupNote: moldRes.setupNote } : {}),
      // What the mold it was poured in had, in words: an agent once took the pry notches for channels.
      ...(moldRes.features ? { featureNotes: moldFeatureLines(moldRes.features) } : {}),
      sizeMm: castRes.sizeMm,
      volumeMm3: Math.round(castRes.castVolumeMm3),
      ...(castRes.fill ? { fill: castRes.fill } : {}),
      ...(castRes.deviation ? { deviationMm: castRes.deviation } : {}),
      ...(moldOpts.castMaterial && msg.castMaterial !== undefined
        ? pourWeight(
            moldOpts.castMaterial,
            castRes.castVolumeMm3,
            lp ? { pla: true, softenC: pairSoftenC(lp), name: lp.label } : { pla: true },
          )
        : {}),
      cavityComponents: castRes.cavityComponents,
      warnings: [
        ...moldRes.warnings,
        ...castRes.warnings,
        ...[shortfallWarning(castRes.castVolumeMm3, moldMasterRecord(scene, moldRes).masterVolumeMm3, "the master's volume")].filter((w): w is string => Boolean(w)),
        ...(await thinSectionWarnings(scene, moldOpts.castMaterial)),
      ],
    };
  }

  // msg.kind === 'mold'
  const subject = pickSubject();
  if ('error' in subject) return { ok: false, error: subject.error };
  const scene = subject.scene;
  const { preview, stl, threeMf } = await withWorker(async (c) => {
    const p = await c.generate(scene, moldOpts);
    const bytes = p.summary.success ? await c.stl() : new Uint8Array(84);
    const lined = p.summary.success && p.summary.liner ? await c.threeMf() : null;
    return { preview: p, stl: bytes, threeMf: lined };
  });
  const moldRes = preview.summary;
  if (!moldRes.success) {
    return {
      ok: false,
      error: moldRes.error || 'The mold could not be generated.',
      warnings: moldRes.warnings.filter((w) => w !== moldRes.error),
    };
  }
  const added = await addSimulationToScene({
    mesh: stlToMesh(stl),
    parts: moldSceneParts(moldRes),
    mold: moldMasterRecord(scene, moldRes),
    transform: sceneStockTransform(),
    kind: 'mold',
    label: 'Mold',
    placement: 'beside',
    details: [
      `Mold block: ${moldRes.moldWidthMm} × ${moldRes.moldDepthMm} × ${moldRes.moldHeightMm} mm`,
      `Cavity depth: ${moldRes.cavityDepthMm} mm (${moldRes.minDraftDeg}° min draft)`,
      ...moldFeatureLines(moldRes.features),
      ...moldStepLines(moldRes),
    ],
  });
  return {
    ok: true,
    id: added.id,
    name: added.name,
    kind: 'mold',
    placement: 'beside',
    molded: { label: subject.label, ids: subject.ids },
    optionsFrom,
    moldType: moldRes.moldType,
    pullDirection: moldRes.pullDirection,
    ...(moldRes.setupNote ? { setupNote: moldRes.setupNote } : {}),
    moldSizeMm: [moldRes.moldWidthMm, moldRes.moldDepthMm, moldRes.moldHeightMm],
    cavityDepthMm: moldRes.cavityDepthMm,
    minDraftDeg: moldRes.minDraftDeg,
    ...(moldRes.features ? { features: moldRes.features, featureNotes: moldFeatureLines(moldRes.features) } : {}),
    // One geom per piece that prints apart: a half, or a lined half's shell and liner.
    pieces: moldRes.parts.map((p) => ({ name: p.name, material: p.material })),
    volumeMm3: Math.round(added.volumeMm3),
    ...(moldRes.liner ? { liner: moldRes.liner } : {}),
    ...(moldRes.lostFraction > 0 ? { lostFraction: Math.round(moldRes.lostFraction * 1000) / 1000 } : {}),
    warnings: [
      ...(msg.placement === 'overlay' ? ["placement='overlay' is not supported for kind='mold'; placed beside the master."] : []),
      ...moldRes.warnings,
      ...(!moldRes.liner && !moldOpts.allowUndercuts && moldRes.lostFraction > 0.02
        ? [
            `${Math.round(moldRes.lostFraction * 100)}% of the part's surface is undercut and was filled in so the rigid mold can pull; use dissolvable_liner=true or a silicone pour box to keep undercuts.`,
          ]
        : []),
      ...(await thinSectionWarnings(scene, moldOpts.castMaterial)),
    ],
    // The printable mold file (3MF when lined, STL when unlined); bytes encoded only when kept.
    ...(describeFiles
      ? {
          files: describeFiles(
            threeMf
              ? [{ name: `casting_mold_${moldRes.moldType === 'open' ? 'open' : 'plate'}_${moldRes.liner?.pair ?? 'pla_pva'}.3mf`, bytes: threeMf }]
              : [{ name: 'casting-mold.stl', bytes: stl }],
            msg.includeFiles !== false,
          ),
        }
      : {}),
  };
}
