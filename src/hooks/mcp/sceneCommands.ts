// ---------------------------------------------------------------------------
// MCP commands for the scene as a whole: play and reset, presets, scene
// files and STL import, the environment, build_scene
// ---------------------------------------------------------------------------

import { captureViewportThumb } from '../../utils/viewportCapture';
import { savePreset } from '../../utils/presetStorage';
import { announcePresetSave } from '../../utils/presetNotices';
import { bodyNamer, emptySceneRefusal, frameSections, jointTypes, reportHeadless } from '../../utils/headlessReport';
import { digestTelemetry } from '../../utils/telemetryDigest';
import { useStore, getPhysicsWorkerClient } from '../../store/useStore';
import { clearBreakage } from '../../store/breakage';
import { compileToMJCF } from '../../utils/mjcf';
import { compileBodyScad } from '../../utils/openscad';
import { makePresetNoteCard, updateOrCreateNotecard, type NoteCard } from '../../utils/noteCards';
import { compileCsgNodes, pendingColliderBodies, resolveBodyFormsForBuild } from '../useCsgCompile';
import { headlessImpactWarning } from '../../utils/headlessLimits';
import { headlessImpacts } from './headlessImpacts';
import { PRESETS } from '../../presets/presetScenes';
import { parseSTL } from '../../utils/stlParser';
import {
  detectMeshFormat,
  parseOBJ,
  parsePLY,
  vertexColorsToPaintLayer,
  type MeshFormat,
} from '../../utils/plyParser';
import type { PaintLayer } from '../../utils/vertexPaint';
import { analyzeMesh } from '../../utils/meshIntegrity';
import { colliderCopyOf, denseFingerprintOf, denseImportNote, headlessMeshBudgetError } from '../../utils/denseMesh';
import { denseCollidersSettled } from '../../store/denseColliders';
import {
  deleteUserPreset, readUserPreset, listUserPresetNames, ensureUserPreset, type SavedCopilotMessage,
} from '../../utils/userPresets';
import { unpackMeshArrays } from '../../utils/meshPacking';
import type { SceneGraph, SceneNode, SceneGeom } from '../../types/scene';
import { restingPos } from '../../utils/spawnPlacement';
import type { RawNode } from '../../utils/sceneNodes';
import { bboxMm, bboxOf, stockReport } from '../../utils/sceneSummary';
import { framingPatch } from '../../store/sceneFraming';
import { BACKGROUND_OPTIONS, isBackgroundId, withEnvironment } from '../../store/sceneEnvironment';
import type { HeadlessResult } from '../../workers/physicsWorkerProtocol';
import {
  type PhysicsWindow, workerStatusNow, countBodies, type Msg, HEADLESS_WAIT_FOR_COLLIDERS_MS,
  SUSPICIOUSLY_LARGE_DIAGONAL_M, findNodeInScene, isPlainObject, isFiniteNumber, isFiniteVec3,
} from './bridgeUtils';
import { graphFromMcp } from '../../utils/sceneUnits';
import { fabricNamesOf, normalizeSceneFabrics } from '../../utils/cloth/clothFabrics';
import { frameToMcp } from '../../utils/historyUnits';
import { metresToMm } from '../../utils/unitTable';
import { vecMToMm } from './mcpUnits';
import { fillBodyDefaults, applyPendingTuneTo, type PendingDeclarativeOps } from './bodyDefaults';
import { useSoundStore } from '../../store/soundStore';
import { prewarmSceneAcousticIRs, waitForPendingAcousticBakes } from '../../store/physicsEngine';
import { unlockAudioContext } from '../../utils/modalAudio';
import { getSharedAcousticCaptureNode } from '../../utils/modalAudioWorklet';
import { captureSharedAudioOutput, type WavSampleFormat } from '../../utils/audioCapture';
import { buildMeshVstPreset } from '../../utils/vstExporter';
import { settleScene } from './settleScene';
import { withUniqueRawIds } from '../../utils/uniqueNames';
import { scriptWarnings } from '../../utils/scriptCheck';
import { jointAxisWarnings } from '../../utils/jointAxisCheck';
import type { McpCommands } from './types';

/** The reply says which ids were taken and what the later body is called now. */
const withRenamedIds = <R extends object>(result: R, renamed: { from: string; to: string }[]): R & { renamedIds?: { from: string; to: string }[]; note?: string } => {
  if (renamed.length === 0) return result;
  const said = renamed.map((r) => `"${r.from}" -> "${r.to}"`).join(', ');
  const prior = (result as { note?: string }).note;
  return {
    ...result,
    renamedIds: renamed,
    note: `${prior ? `${prior} ` : ''}Body ids must be unique; a later body reusing an id was renamed: ${said}. Use the new id to address it.`,
  };
};

/**
 * A scene reply, plus a warning for each script that does not compile (applied
 * all the same) and each hinge or slide left on MuJoCo's default axis.
 */
const withScriptWarnings = <R extends object>(result: R, nodes: SceneNode[]): R & { scriptWarnings?: string[]; warnings?: string[] } => {
  const warnings = scriptWarnings(nodes);
  const axes = jointAxisWarnings(nodes);
  const prior = (result as { warnings?: unknown }).warnings;
  return {
    ...result,
    ...(warnings.length ? { scriptWarnings: warnings } : {}),
    ...(axes.length ? { warnings: [...(Array.isArray(prior) ? prior : []), ...axes] } : {}),
  };
};

const FORBIDDEN_PRESET_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HEADLESS_SECTIONS = new Set(['bodies', 'joints', 'contacts', 'aero']);
const STL_IMPORT_MODES = new Set(['scad_parametric', 'scad_raw', 'scad_csg', 'mesh', 'primitive']);
let audioCaptureInFlight = false;

function validateRawNodeTree(list: unknown[], path = 'bodies'): string | null {
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!isPlainObject(item)) {
      return `${path}[${i}] must be a plain object.`;
    }
    if (item.children !== undefined) {
      if (!Array.isArray(item.children)) {
        return `${path}[${i}].children must be an array of body descriptors.`;
      }
      const childErr = validateRawNodeTree(item.children, `${path}[${i}].children`);
      if (childErr) return childErr;
    }
  }
  return null;
}

/** Warnings for bodies in BUILD_SCENE that specify both non-empty `scad` and non-empty `geoms`. */
export function scadGeomsConflictWarnings(list: RawNode[]): string[] {
  const out: string[] = [];
  const walk = (nodes: RawNode[] | undefined) => {
    for (const b of nodes || []) {
      const hasScad = typeof b.scad === 'string' && b.scad.trim().length > 0;
      const hasGeoms = Array.isArray(b.geoms) && b.geoms.length > 0;
      if (hasScad && hasGeoms) {
        const label = b.name || b.id || 'unnamed';
        out.push(
          `Body '${label}' specifies both 'scad' and 'geoms'; omit 'geoms' to compile 'scad' cleanly, or omit 'scad' to use explicit 'geoms' (passing both causes 'scad' to overwrite the first geom in 'geoms').`,
        );
      }
      if (Array.isArray(b.children)) walk(b.children);
    }
  };
  walk(list);
  return out;
}

export const sceneCommands: McpCommands = {
  RUN_HEADLESS: async (msg) => {
    let ticks = 300;
    if (msg.ticks !== undefined) {
      if (!isFiniteNumber(msg.ticks) || !Number.isInteger(msg.ticks) || msg.ticks < 1 || msg.ticks > 1_000_000) {
        return { ok: false, error: 'ticks must be a positive integer between 1 and 1000000' };
      }
      ticks = msg.ticks;
    }
    let requestedStride = 1;
    if (msg.stride !== undefined) {
      if (!isFiniteNumber(msg.stride) || !Number.isInteger(msg.stride) || msg.stride < 1) {
        return { ok: false, error: 'stride must be a positive integer' };
      }
      requestedStride = msg.stride;
    }
    if (msg.bodies !== undefined && (!Array.isArray(msg.bodies) || !msg.bodies.every((b) => typeof b === 'string'))) {
      return { ok: false, error: 'bodies must be an array of body ids or names (strings)' };
    }
    if (msg.include !== undefined) {
      if (!Array.isArray(msg.include) || !msg.include.every((s) => typeof s === 'string' && HEADLESS_SECTIONS.has(s))) {
        return { ok: false, error: "include must be an array of 'bodies', 'joints', 'contacts', 'aero'" };
      }
    }
    // A body still being broken into convex pieces collides as its hull
    // until they land, so a run straight after a load could throw a car
    // off a track that is solid across its channel and say nothing. Wait
    // a while for them, then say which bodies ran as hulls.
    const pendingBodies = pendingColliderBodies;
    for (const until = Date.now() + HEADLESS_WAIT_FOR_COLLIDERS_MS; pendingBodies().length > 0 && Date.now() < until;) {
      await new Promise(r => setTimeout(r, 250));
    }
    const stillPending = pendingBodies();
    // A dense part edited before the simplifier loaded is rebuilt once it has.
    await denseCollidersSettled();
    // Nothing to run: an empty scene used to come back ok and settled.
    const empty = emptySceneRefusal(useStore.getState().sceneGraph);
    if (empty) return empty;
    const { gravityZ, floorFriction, windX, windY, density, floorBounce, waterLevel } = useStore.getState();
    // A dress form not built yet is built on its worker, not by the compiler on this thread (mjcfPrepare's fallback).
    const sceneGraph = await resolveBodyFormsForBuild(useStore.getState().sceneGraph);
    // Runs inside the same physics worker that owns the live simulation
    // (see src/workers/physicsWorker.ts's runHeadless) — its own isolated
    // model/data built from the one already-loaded mujoco module, so a
    // headless "what-if" run can never diverge from what's actually
    // rendered live, and never costs a second loaded WASM module.
    const client = getPhysicsWorkerClient();
    const stats = { meshTriangles: 0 };
    const xml = compileToMJCF(sceneGraph, gravityZ, floorFriction, windX, windY, density, floorBounce, {
      meshFiles: client.meshFiles, stats,
    });
    // Said before the build rather than found by it: a model too dense to sit
    // beside the live one aborts the engine part way through, and the run came
    // back as a crash with nothing to say why.
    const tooDense = headlessMeshBudgetError(stats.meshTriangles);
    if (tooDense) return { ok: false, error: tooDense };
    // Decimated in the worker, not here: a full per-tick, per-body
    // trajectory is ~500KB per 900 ticks, and striding only after the run
    // left the worker's 20,000-frame cap in force, so a long run stopped
    // early and told the caller to raise the stride it had already raised.
    // summary: the digest is read from the frames, and a few hundred across
    // the run is plenty for it; the frames themselves are not returned.
    const summaryOnly = msg.summary === true;
    const stride = Math.max(1, requestedStride, summaryOnly ? Math.ceil(ticks / 400) : 1);
    // Every blow is judged as the live run's are: a body that shatters is
    // rebuilt as its pieces at that tick (with sleeping on, as live), and
    // dents are recorded. See headlessImpacts.ts.
    const impacts = headlessImpacts(sceneGraph, (graph) => compileToMJCF(
      graph, gravityZ, floorFriction, windX, windY, density, floorBounce, { sleep: true, meshFiles: client.meshFiles },
    ));
    // include: ['bodies','joints','contacts','aero'] as physics_get_history's; contacts left out
    // are never gathered, which is most of a frame on a scene of a few bodies.
    const sections = frameSections(msg.include);
    const result: HeadlessResult = await client.runHeadless(xml, sceneGraph, ticks, stride, impacts.judge, {
      contacts: !sections || sections.has('contacts'),
      waterLevel,
      shake: useStore.getState().shake,
    });
    if (stillPending.length > 0) {
      result.warnings = [
        `Gave up waiting after ${HEADLESS_WAIT_FOR_COLLIDERS_MS / 1000} s: the convex pieces of ${stillPending.join(', ')} were still being worked out, so ${stillPending.length === 1 ? 'it' : 'they'} collided as a convex hull with any hollow filled in, and this run does not show their real contact. Wait until physics_get_scene_summary no longer reports collisionPending, then run again.`,
        ...(result.warnings ?? []),
      ];
    }
    // Damage the live solver feels and this run does not (utils/headlessLimits.ts).
    const impactWarning = headlessImpactWarning(sceneGraph.nodes);
    if (impactWarning) result.warnings = [...(result.warnings ?? []), impactWarning];
    // The shards are bodies of the trajectory too: known by id, and kept
    // whenever the body they came from is asked for.
    const shards = impacts.shards();
    const reportGraph = shards.length ? { ...sceneGraph, nodes: [...sceneGraph.nodes, ...shards] } : sceneGraph;
    const asked: string[] = Array.isArray(msg.bodies) ? msg.bodies.map(String) : [];
    const requested = asked.length
      ? [...asked, ...impacts.shattered.filter((b) => asked.includes(b.id) || asked.includes(b.name)).flatMap((b) => b.shards)]
      : msg.bodies;
    // Names or ids; `final` judged on the whole scene before the filter.
    const reply = reportHeadless(result, reportGraph, requested, msg.include);
    if (summaryOnly) {
      // `final.bodies` lists every body; the digest lists the ones that moved.
      const { trajectory, final, ...rest } = reply;
      const { bodies: _bodies, ...finalLean } = final ?? { bodies: undefined };
      void _bodies;
      return {
        ...rest,
        final: final ? finalLean : final,
        digest: trajectory
          ? digestTelemetry(trajectory, {
              jointTypes: jointTypes(reportGraph),
              nameOf: bodyNamer(reportGraph),
              settled: final?.settled,
            })
          : null,
        ...(impacts.shattered.length ? { shattered: impacts.shattered } : {}),
        ...(impacts.dented.length ? { dented: impacts.dented } : {}),
      };
    }
    const types = jointTypes(reportGraph);
    return {
      ...reply,
      // Positions in millimetres, as every length over MCP (utils/historyUnits.ts).
      ...(reply.trajectory ? { trajectory: reply.trajectory.map((f) => frameToMcp(f, types)) } : {}),
      ...(impacts.shattered.length ? { shattered: impacts.shattered } : {}),
      ...(impacts.dented.length ? { dented: impacts.dented } : {}),
    };
  },
  TOGGLE_PLAY: async (_msg, { store }) => {
    store.togglePlay();
    // `store` is the snapshot from before the toggle.
    return { ok: true, isPlaying: useStore.getState().isPlaying };
  },
  PLAY: async (_msg, { store }) => {
    if (!store.isPlaying) store.togglePlay();
    // Whether there is anything to play: a scene the worker never built
    // used to play nothing and report ok all the same.
    const { sceneBuilt, compiling, note } = workerStatusNow(useStore.getState(), false);
    return {
      ok: true,
      isPlaying: useStore.getState().isPlaying,
      sceneBuilt,
      ...(sceneBuilt ? {} : { compiling, warning: note }),
    };
  },
  STOP: async (_msg, { store }) => {
    if (store.isPlaying) store.togglePlay();
    return { ok: true };
  },
  RESET: async (_msg, { store }) => {
    // The worker clears the history itself on a build that starts over from
    // t = 0. Clearing it here too, after the build was posted, wiped the
    // opening frame that build had just recorded.
    store.resetSimulation();
    return { ok: true };
  },
  EXPORT_VST: async (msg) => {
    try {
      const soundStore = useSoundStore.getState();
      const prevSound = soundStore.soundEnabled;
      if (!prevSound) soundStore.setSoundEnabled(true);
      try {
        prewarmSceneAcousticIRs(useStore.getState().sceneGraph.nodes, true);
        await waitForPendingAcousticBakes();
      } finally {
        if (!prevSound) useSoundStore.getState().setSoundEnabled(false);
      }
      const res = buildMeshVstPreset(useStore.getState().sceneGraph, {
        name: typeof msg.name === 'string' ? msg.name : undefined,
        nodeId: typeof msg.nodeId === 'string' ? msg.nodeId : undefined,
        includeBodyIr: msg.includeBodyIr !== false,
      });
      return {
        ok: true,
        filename: res.filename,
        bytes: res.json.length,
        hasStereoIr: Boolean(res.preset.body_ir?.right_f32_base64),
        irSignature: res.preset.body_ir?.signature ?? null,
        json: res.json,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
  RECORD_AUDIO: async (msg, { store }) => {
    if (audioCaptureInFlight) {
      return { ok: false, error: 'An audio recording is already in progress. Wait for it to finish before starting another.' };
    }
    const rawDuration = msg.durationSec ?? msg.duration_sec;
    let durationSec = 3.0;
    if (rawDuration !== undefined) {
      if (!isFiniteNumber(rawDuration) || rawDuration < 0.1 || rawDuration > 30) {
        return { ok: false, error: 'duration_sec must be a finite number between 0.1 and 30.' };
      }
      durationSec = rawDuration;
    }

    const rawFmt = msg.sampleFormat ?? msg.sample_format ?? 'pcm16';
    if (rawFmt !== 'pcm16' && rawFmt !== 'float32') {
      return { ok: false, error: `Invalid sample_format "${String(rawFmt)}". Expected "pcm16" or "float32".` };
    }
    const sampleFormat: WavSampleFormat = rawFmt;

    const resetFirst = Boolean(msg.resetFirst ?? msg.reset_first ?? false);
    const autoPlay = (msg.autoPlay ?? msg.auto_play) !== undefined ? Boolean(msg.autoPlay ?? msg.auto_play) : true;
    const rawReverb = msg.studioReverb ?? msg.studio_reverb;
    if (rawReverb !== undefined && typeof rawReverb !== 'boolean') {
      return { ok: false, error: 'studio_reverb must be a boolean when provided.' };
    }
    const includeAudio = (msg.includeAudio ?? msg.include_audio) !== false;

    const soundStore = useSoundStore.getState();
    const prevSoundEnabled = soundStore.soundEnabled;
    const prevReverbEnabled = soundStore.reverbEnabled;
    const warnings: string[] = [];

    audioCaptureInFlight = true;
    let startedByUs = false;
    try {
      const toggledSound = !prevSoundEnabled;
      const toggledReverb = typeof rawReverb === 'boolean' && rawReverb !== prevReverbEnabled;
      if (toggledSound) {
        soundStore.setSoundEnabled(true);
      }
      if (toggledReverb) {
        soundStore.setReverbEnabled(rawReverb);
      }

      const ctx = unlockAudioContext();
      if (!ctx) {
        return { ok: false, error: 'Web Audio API is unavailable in this browser context.' };
      }
      const tapNode = getSharedAcousticCaptureNode(ctx);
      if (!tapNode) {
        return { ok: false, error: 'Shared acoustic master bus could not be initialized.' };
      }

      if (resetFirst) {
        if (useStore.getState().isPlaying) {
          store.togglePlay();
        }
        store.resetSimulation();
        await useStore.getState().recompile(undefined, undefined, true, true, false, true);
      }

      // Kick and await all 3D FDTD IR / Tet-FEM bakes BEFORE connecting captureNode so sample 0 never records bake silence.
      prewarmSceneAcousticIRs(useStore.getState().sceneGraph.nodes, true);
      await waitForPendingAcousticBakes();

      // Let suspendGain (20 ms) or wet/dry reverb crossfade (55 ms) settle to unity before sample 0.
      if (toggledSound || toggledReverb) {
        await new Promise((r) => setTimeout(r, toggledReverb ? 70 : 35));
      }

      const needPlay = autoPlay && !useStore.getState().isPlaying;
      const result = await captureSharedAudioOutput(ctx, tapNode, {
        durationSec,
        sampleFormat,
        onReady: () => {
          if (needPlay) {
            startedByUs = true;
            useStore.getState().togglePlay();
          }
        },
      });

      if (!result.nonSilent) {
        warnings.push('Captured audio is silent (peak <= -80 dBFS). Verify the scene has active acoustic bodies/scripts and sound is unmuted.');
      }
      if (result.clippedSamples > 0) {
        warnings.push(`Captured audio hit digital full scale on ${result.clippedSamples} sample(s).`);
      }

      const rawTitle = (useStore.getState().activePreset || 'mesh_scene')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'mesh_scene';

      return {
        ok: true,
        filename: `${rawTitle}.wav`,
        bytes: result.wavBytes.byteLength,
        sampleRate: result.sampleRate,
        channels: result.channels,
        frames: result.frames,
        durationSec: result.durationSec,
        sampleFormat: result.sampleFormat,
        peakDbfs: result.peakDbfs,
        rmsDbfs: result.rmsDbfs,
        clippedSamples: result.clippedSamples,
        nonSilent: result.nonSilent,
        studioReverb: useSoundStore.getState().reverbEnabled,
        warnings,
        ...(includeAudio ? { wavBase64: result.wavBase64 } : {}),
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      audioCaptureInFlight = false;
      if (startedByUs && useStore.getState().isPlaying) {
        useStore.getState().togglePlay();
      }
      if (!prevSoundEnabled) {
        useSoundStore.getState().setSoundEnabled(false);
      }
      if (typeof rawReverb === 'boolean' && useSoundStore.getState().reverbEnabled !== prevReverbEnabled) {
        useSoundStore.getState().setReverbEnabled(prevReverbEnabled);
      }
    }
  },
  LOAD_PRESET: async (msg, { store }) => {
    if (typeof msg.preset !== 'string' || !msg.preset.trim()) {
      return { ok: false, error: 'Missing preset name (must be a non-empty string)' };
    }
    const name = msg.preset.trim() as Parameters<typeof store.loadPreset>[0];
    if (name.startsWith('user:')) {
      const key = name.slice('user:'.length);
      if (!key || FORBIDDEN_PRESET_KEYS.has(key)) {
        return { ok: false, error: `Invalid preset name "${name}".` };
      }
    }
    // loadPreset ignores a name it doesn't know, and this handler used to
    // report ok and then clear the note cards and chat anyway.
    const known = name.startsWith('user:')
      ? listUserPresetNames().includes(name.slice('user:'.length))
      : Object.hasOwn(PRESETS, name);
    if (!known) return { ok: false, error: `No preset named "${name}". Call physics_list_presets for the valid names.` };
    // Listed from the account by name: its data is fetched on first open.
    if (name.startsWith('user:') && !(await ensureUserPreset(name))) {
      return { ok: false, error: `Preset "${name}" is in the account but could not be fetched from it. Try again.` };
    }
    // History: cleared by the worker on the fresh build, as for RESET.
    store.loadPreset(name);
    // The preset's boolean bodies build asynchronously, and this used to
    // answer before they had: a contour slice sent straight after
    // loading the casting flask cut solid blocks, its holes not yet made.
    await compileCsgNodes();
    // Mirror App.tsx's loadPresetWithCard/loadUserPresetWithCard: replace
    // whatever note card is showing with this preset's own card (or clear
    // it) instead of leaving a stale card from whatever was loaded before -
    // this path (MCP LOAD_PRESET) used to skip that entirely, since it
    // calls store.loadPreset directly rather than through those UI wrappers.
    const setter = typeof window !== 'undefined' ? (window as unknown as PhysicsWindow)._physics_setNoteCards : undefined;
    if (setter) {
      if (name.startsWith('user:')) {
        const saved = readUserPreset(name);
        setter(saved && Array.isArray(saved.noteCards) ? saved.noteCards : []);
      } else {
        const presetCard = makePresetNoteCard(name);
        setter(presetCard ? [presetCard] : []);
      }
    }
    const msgSetter = typeof window !== 'undefined' ? (window as unknown as PhysicsWindow)._physics_setCopilotMessages : undefined;
    if (msgSetter) {
      if (name.startsWith('user:')) {
        const saved = readUserPreset(name);
        msgSetter(saved && Array.isArray(saved.copilotMessages) ? saved.copilotMessages : []);
      } else {
        msgSetter([]);
      }
    }
    // No card refresh here: loading is not an edit, and the preset's card is
    // what it says. The refresh used to merge bounding boxes into it, and for
    // a saved preset it read them off the scene being left.
    return { ok: true, preset: name };
  },
  SAVE_PRESET: async (msg, { store }) => {
    const rawName = msg.preset !== undefined ? msg.preset : msg.name;
    if (typeof rawName !== 'string') return { ok: false, error: 'Missing preset name (must be a string)' };
    const userPresetKey = rawName.trim().replace(/^user:/, '').trim();
    if (!userPresetKey) return { ok: false, error: 'Missing preset name' };
    if (FORBIDDEN_PRESET_KEYS.has(userPresetKey)) {
      return { ok: false, error: `Invalid preset name "${userPresetKey}"` };
    }
    // Through savePreset, the path the Save button takes, so an agent's
    // save lands where a person's would: in this browser and the account,
    // or the account alone when the browser cannot hold it. This used to
    // write localStorage only, and a big scene failed signed in or not.
    // The graph is SPREAD, not nested under a `sceneGraph` key. A user
    // preset is read back as `{ nodes, noteCards, ... }` — that is the
    // shape App.tsx's own save writes and the shape loadPreset looks for.
    // Nesting it put the nodes one level down, where loadPreset's
    // `Array.isArray(saved.nodes)` guard found nothing and returned
    // quietly: every preset saved over MCP reported ok and then loaded as
    // an empty scene.
    // Pictured like a save by hand, so it sits in the scene browser the
    // same way; savePreset dates it.
    const thumbnail = captureViewportThumb();
    const preset = {
      ...withEnvironment(store.sceneGraph, store),
      noteCards: (typeof window !== 'undefined' ? (window as unknown as PhysicsWindow)._physics_getNoteCards?.() : undefined) || [],
      copilotMessages: (typeof window !== 'undefined' ? (window as unknown as PhysicsWindow)._physics_getCopilotMessages?.() : undefined) || [],
      ...(thumbnail ? { thumbnail } : {}),
    };
    const result = await savePreset(userPresetKey, preset);
    // The same notice a person's save raises, so the user sees it happen.
    announcePresetSave(userPresetKey, preset, result);
    if (!result.ok) return { ok: false, error: result.message, bytes: result.bytes };
    // Waited for here, unlike the toast: the agent's answer should say
    // whether the account has it, not that it might.
    const inAccount = result.savedTo === 'cloud' || (result.cloudPending ? await result.cloudPending : false);
    return {
      ok: true,
      preset: `user:${userPresetKey}`,
      savedTo: result.savedTo === 'cloud' ? 'account' : inAccount ? 'browser and account' : 'browser',
      ...(result.signedIn && !inAccount ? { warning: 'Saved in this browser only: the account did not take it.' } : {}),
      message: result.message,
    };
  },
  DELETE_PRESET: async (msg) => {
    const rawName = msg.preset !== undefined ? msg.preset : msg.name;
    if (typeof rawName !== 'string') return { ok: false, error: 'Missing preset name (must be a string)' };
    const userPresetKey = rawName.trim().replace(/^user:/, '').trim();
    if (!userPresetKey) return { ok: false, error: 'Missing preset name' };
    if (FORBIDDEN_PRESET_KEYS.has(userPresetKey)) {
      return { ok: false, error: `Invalid preset name "${userPresetKey}"` };
    }
    if (!listUserPresetNames().includes(userPresetKey)) {
      return { ok: false, error: `No user preset named "user:${userPresetKey}". Call physics_list_presets for existing presets.` };
    }
    if (!deleteUserPreset(userPresetKey)) {
      return { ok: false, error: 'Could not write the preset list to local storage' };
    }
    return { ok: true, preset: `user:${userPresetKey}` };
  },
  LIST_PRESETS: async () => {
    const userKeys = listUserPresetNames().map(k => `user:${k}`);
    return [...Object.keys(PRESETS), ...userKeys];
  },
  IMPORT_STL: async (msg, { store }) => {
    const { stlData, name, importMode, pos, scale, dynamic, replaceId, format, vertexColors, center } =
      msg as Msg<{
        stlData?: unknown;
        name?: unknown;
        importMode?: unknown;
        pos?: unknown;
        scale?: unknown;
        dynamic?: unknown;
        replaceId?: unknown;
        format?: unknown;
        vertexColors?: unknown;
        center?: unknown;
      }>;
    if (replaceId !== undefined && typeof replaceId !== 'string') {
      return { ok: false, error: 'replaceId must be a string' };
    }
    if (format !== undefined && format !== 'stl' && format !== 'ply' && format !== 'obj') {
      return { ok: false, error: `format must be 'stl', 'ply', or 'obj', not '${String(format)}'.` };
    }
    if (vertexColors !== undefined && typeof vertexColors !== 'string') {
      return { ok: false, error: 'vertexColors must be a Base64 string of RGB bytes (3 bytes per vertex)' };
    }
    if (center !== undefined && typeof center !== 'boolean') {
      return { ok: false, error: 'center must be a boolean' };
    }
    // A body imported before, to take the new file's shape in its place.
    const replacing = replaceId ? findNodeInScene(store.sceneGraph.nodes, replaceId) : null;
    if (replaceId && !replacing) return { ok: false, error: `No body called ${replaceId} to replace.` };
    if (typeof stlData !== 'string' || stlData.length === 0) {
      return { ok: false, error: 'Missing or invalid stlData (must be a non-empty Base64 string or ASCII STL/PLY/OBJ text)' };
    }
    if (importMode !== undefined && (typeof importMode !== 'string' || !STL_IMPORT_MODES.has(importMode))) {
      return { ok: false, error: `importMode must be one of ${[...STL_IMPORT_MODES].join(', ')}, not '${String(importMode)}'.` };
    }
    if (scale !== undefined) {
      const validScalar = isFiniteNumber(scale) && scale > 0;
      const validTuple = isFiniteVec3(scale) && scale.every((v) => v > 0);
      if (!validScalar && !validTuple) {
        return { ok: false, error: 'scale must be a positive finite number or [sx, sy, sz] of positive finite numbers' };
      }
    }
    if (pos !== undefined && !isFiniteVec3(pos)) {
      return { ok: false, error: 'pos must be [x, y, z] of finite numbers in millimetres' };
    }

    let data: ArrayBuffer | string;
    try {
      if (stlData.startsWith('data:')) {
        // Not split(',', 1): its limit keeps only the first piece, so the
        // payload was never found and every data URL failed to decode.
        const b64 = stlData.slice(stlData.indexOf(',') + 1);
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        data = bytes.buffer;
      } else if (
        /^\s*solid\b[\s\S]*?\bfacet\b/i.test(stlData) ||
        /^\s*ply[\r\n\s]/i.test(stlData) ||
        /(?:^|\r?\n)\s*(?:v|vn|vt)\s+[-+\d.eE]+\s+[-+\d.eE]+/.test(stlData) ||
        /(?:^|\r?\n)\s*(?:mtllib|usemtl)\s+\S+/.test(stlData)
      ) {
        data = stlData;
      } else {
        try {
          const binary = atob(stlData.trim());
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          data = bytes.buffer;
        } catch {
          data = stlData;
        }
      }
    } catch (e) {
      return { ok: false, error: `Failed to decode mesh payload: ${String(e)}` };
    }

    const baseName = (typeof name === 'string' && name) || replacing?.name || 'imported_stl';
    const dynamicBool = typeof dynamic === 'boolean' ? dynamic : undefined;
    // Replacing a body keeps it static or moving, as it was, unless told otherwise.
    const dynamicNow = dynamicBool ?? (replacing ? replacing.geoms?.[0]?.dynamic !== false && (replacing.joints?.length ?? 0) > 0 : undefined);
    const detectedFormat: MeshFormat = detectMeshFormat(
      data,
      (format as string | undefined) || (typeof name === 'string' ? name : undefined),
    );
    let parsed: ReturnType<typeof parseSTL>;
    let parsedPaint: PaintLayer | undefined;
    try {
      // Recentred as the import dialog does (footprint centre at the origin,
      // underside at z = 0) by default for both initial import and replaceId,
      // so hot-swapping the same file via replaceId never shifts the body's
      // world position. Callers can opt out explicitly with center: false.
      const parseOpts = {
        name: baseName,
        scale: scale as number | [number, number, number] | undefined,
        recentre: typeof center === 'boolean' ? center : true,
      };
      if (detectedFormat === 'ply') {
        const res = parsePLY(data, parseOpts);
        parsed = res;
        parsedPaint = res.paint;
      } else if (detectedFormat === 'obj') {
        const res = parseOBJ(data, parseOpts);
        parsed = res;
        parsedPaint = res.paint;
      } else {
        parsed = parseSTL(data, parseOpts);
      }
    } catch (e) {
      return { ok: false, error: `Could not read the ${detectedFormat.toUpperCase()}: ${(e as Error)?.message || String(e)}` };
    }

    if (typeof vertexColors === 'string' && vertexColors.length > 0) {
      try {
        const b64 = vertexColors.startsWith('data:')
          ? vertexColors.slice(vertexColors.indexOf(',') + 1)
          : vertexColors.trim();
        const bin = atob(b64);
        const rgb = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) rgb[i] = bin.charCodeAt(i);
        const vertCount = parsed.renderVertices.length / 3;
        if (rgb.length !== vertCount * 3) {
          return {
            ok: false,
            error: `vertexColors byte length (${rgb.length}) does not match vertCount * 3 (${vertCount * 3} for ${vertCount} vertices).`,
          };
        }
        parsedPaint = vertexColorsToPaintLayer(rgb, vertCount);
      } catch (e) {
        return { ok: false, error: `Failed to decode vertexColors base64: ${String(e)}` };
      }
    }

    // A dense part is never an OpenSCAD polyhedron (the compile runs out of
    // memory, and the body was left a placeholder box under a reply of ok),
    // and collides as a simplified copy of itself (utils/denseMesh.ts).
    const warnings: string[] = [];
    if (
      scale === undefined &&
      parsed.appliedScale[0] === 0.001 &&
      parsed.appliedScale[1] === 0.001 &&
      parsed.appliedScale[2] === 0.001
    ) {
      warnings.push('STL coordinates looked like millimetres (diagonal > 2), so it was auto-scaled by 0.001 to metres. Pass scale: 1 if the file was already in metres.');
    }
    const integrity = analyzeMesh(parsed.renderVertices, parsed.faces);
    if (integrity) {
      if (integrity.volume < 0) {
        warnings.push('Imported mesh has inverted winding (negative signed volume); normals face inward. Consider repairing it with physics_repair_mesh.');
      }
      if (integrity.boundaryEdges > 0) {
        warnings.push(`Imported mesh is not watertight (${integrity.boundaryEdges} open boundary edge${integrity.boundaryEdges === 1 ? '' : 's'}).`);
      }
      if (integrity.nonManifoldEdges > 0) {
        warnings.push(`Imported mesh has ${integrity.nonManifoldEdges} non-manifold edge${integrity.nonManifoldEdges === 1 ? '' : 's'} (shared by more than 2 triangles).`);
      }
    }
    const requested = (importMode as string | undefined) || (parsedPaint ? 'mesh' : 'scad_parametric');
    const scadPolyMode = requested === 'scad_parametric' || requested === 'scad_raw';
    let mode = requested;
    if (parsed.dense && scadPolyMode) {
      warnings.push(`importMode '${requested}' was not used: ${parsed.triangleCount.toLocaleString()} triangles is too many for an OpenSCAD polyhedron, which runs out of memory compiling, so the part was imported as a mesh.`);
      mode = 'mesh';
    } else if (requested === 'scad_csg' && !parsed.scadCsg) {
      warnings.push("importMode 'scad_csg' was not used: the mesh could not be represented as clean CSG without a dense polyhedron, so the part was imported as a mesh.");
      mode = 'mesh';
    } else if (parsedPaint && mode !== 'mesh') {
      warnings.push(`Vertex colors were ignored because importMode='${mode}' does not preserve per-vertex paint; use importMode='mesh' to keep vertex colors.`);
    }
    // The free joint is named: a nameless one failed every build (the worker
    // looked it up by name), so an imported body never simulated.
    const collider = mode === 'mesh' ? await colliderCopyOf(parsed.renderVertices, parsed.faces) : null;
    if (collider) {
      warnings.push(denseImportNote(collider));
      if (dynamicNow === false) {
        warnings.push('It was imported static (dynamic: false), and a static mesh is found by the renderer in the physics model, so its full mesh stays in the model. Import it dynamic unless it has to be fixed in place.');
      }
    }
    // Re-read fresh scene nodes after awaiting colliderCopyOf so concurrent
    // additions/edits/deletions are never overwritten by a stale snapshot.
    const currentNodes = useStore.getState().sceneGraph.nodes || [];
    const freshReplacing = replaceId ? findNodeInScene(currentNodes, replaceId) : null;
    if (replaceId && !freshReplacing) {
      return { ok: false, error: `Body '${replaceId}' was deleted while importing the STL.` };
    }
    const effectiveName = (typeof name === 'string' && name) || freshReplacing?.name || 'imported_stl';
    const nodePos: [number, number, number] = isFiniteVec3(pos) ? [pos[0] / 1000, pos[1] / 1000, pos[2] / 1000] : [0, 0, 0];
    const id = freshReplacing?.id ?? `stl_${Math.random().toString(36).slice(2, 7)}`;
    const isDynamic = dynamicNow !== false;
    const joints = isDynamic ? [{ name: `${id}_free`, type: 'free' as const }] : [];
    let newNode: SceneNode;

    if (mode === 'scad_parametric') {
      newNode = {
        id,
        name: effectiveName,
        pos: nodePos,
        scad: parsed.scadParametric,
        scadUnits: 'mm',
        geoms: [{ type: 'mesh', size: [1], dynamic: isDynamic } as SceneGeom],
        joints,
        children: [],
      };
    } else if (mode === 'scad_raw') {
      newNode = {
        id,
        name: effectiveName,
        pos: nodePos,
        scad: parsed.scadRaw,
        scadUnits: 'mm',
        geoms: [{ type: 'mesh', size: [1], dynamic: isDynamic } as SceneGeom],
        joints,
        children: [],
      };
    } else if (mode === 'scad_csg') {
      newNode = {
        id,
        name: effectiveName,
        pos: nodePos,
        scad: parsed.scadCsg,
        scadUnits: 'mm',
        geoms: [{ type: 'mesh', size: [1], dynamic: isDynamic } as SceneGeom],
        joints,
        children: [],
      };
    } else if (mode === 'mesh') {
      newNode = {
        id,
        name: effectiveName,
        pos: nodePos,
        geoms: [{
          name: `${id}_geom`,
          type: 'mesh',
          vertices: parsed.vertices,
          faces: parsed.faces,
          renderVertices: parsed.renderVertices,
          ...(parsedPaint ? { paint: parsedPaint } : {}),
          ...(collider ? { colliderVertices: collider.colliderVertices, colliderFaces: collider.colliderFaces } : {}),
          dynamic: isDynamic,
        } as SceneGeom],
        joints,
        children: [],
      };
    } else {
      newNode = {
        id,
        name: effectiveName,
        pos: nodePos,
        geoms: [{
          type: parsed.primitiveGeom.type,
          size: parsed.primitiveGeom.size,
          rgba: [0.3, 0.7, 0.9, 1],
          dynamic: isDynamic,
        } as SceneGeom],
        joints,
        children: [],
      };
    }

    // Marked with what its copy was made from, in the terms the store checks
    // it by (store/denseColliders): renderVertices if it moves, else vertices.
    if (collider) newNode.geoms[0].denseColliderOf = denseFingerprintOf(newNode.geoms[0]) ?? collider.source;
    let updatedNodes: SceneNode[];
    if (freshReplacing) {
      // The new shape in the old body: where it stands, how it is jointed,
      // what hangs off it and its non-geometry material/physics overrides stay;
      // only the shape changes.
      const oldGeom = freshReplacing.geoms?.[0] as (SceneGeom & Record<string, unknown>) | undefined;
      const preservedGeomProps: Record<string, unknown> = {};
      if (oldGeom) {
        for (const key of ['roughness', 'metalness', 'density', 'friction', 'deformMaterial', 'mass', 'glow', 'solref', 'solimp'] as const) {
          if (oldGeom[key] !== undefined) preservedGeomProps[key] = oldGeom[key];
        }
        if (oldGeom.rgba !== undefined && !(parsedPaint && mode === 'mesh')) {
          preservedGeomProps.rgba = oldGeom.rgba;
        }
      }
      const swapped: SceneNode = {
        ...newNode,
        pos: isFiniteVec3(pos) ? [pos[0] / 1000, pos[1] / 1000, pos[2] / 1000] : freshReplacing.pos,
        ...(freshReplacing.quat ? { quat: freshReplacing.quat } : {}),
        ...(freshReplacing.euler ? { euler: freshReplacing.euler } : {}),
        ...(freshReplacing.deformMaterial !== undefined ? { deformMaterial: freshReplacing.deformMaterial } : {}),
        joints: dynamicBool === false
          ? []
          : dynamicBool === true && !(freshReplacing.joints?.length)
            ? newNode.joints
            : (freshReplacing.joints ?? newNode.joints),
        children: freshReplacing.children ?? [],
        geoms: newNode.geoms.map((g, i) => (i === 0 ? ({ ...g, ...preservedGeomProps } as SceneGeom) : g)),
      };
      const put = (list: SceneNode[]): SceneNode[] => list.map((n) => (n.id === freshReplacing.id ? swapped : { ...n, children: put(n.children || []) }));
      updatedNodes = put(currentNodes);
    } else {
      // Given no pos (and unless the caller explicitly opted out of recentring
      // with center: false to keep raw file coordinates), it stands on the
      // floor at the origin, stepped aside past anything already there.
      // Measured on the parsed mesh: an OpenSCAD-mode body has no vertices
      // until its compile lands, so it had no extent to step aside by.
      if (!isFiniteVec3(pos) && center !== false) {
        const extent = { ...newNode, pos: [0, 0, 0], geoms: [{ type: 'mesh', renderVertices: parsed.renderVertices, faces: parsed.faces } as SceneGeom] };
        newNode.pos = restingPos(extent, currentNodes, [0, 0]);
      }
      updatedNodes = [...currentNodes, newNode];
    }
    const res = await settleScene(updatedNodes, { replacesScene: false });

    return {
      ok: res.ok,
      ...(res.error ? { error: res.error } : {}),
      ...(res.collisionPending ? { collisionPending: res.collisionPending } : {}),
      ...(res.note ? { note: res.note } : {}),
      nodeId: id,
      name: effectiveName,
      ...(freshReplacing ? { replaced: true } : {}),
      // Millimetres, as every MCP length.
      posMm: vecMToMm((updatedNodes.length && findNodeInScene(updatedNodes, id)?.pos) || nodePos),
      importMode: mode,
      format: detectedFormat,
      hasVertexColors: Boolean(parsedPaint && mode === 'mesh'),
      ...(parsedPaint && mode === 'mesh' ? { paintedVertCount: parsedPaint.idx.length } : {}),
      appliedScale: parsed.appliedScale,
      vertCount: parsed.vertices.length / 3,
      faceCount: parsed.faces.length / 3,
      ...(collider ? { colliderFaceCount: collider.colliderTriangles } : {}),
      ...(warnings.length ? { warnings } : {}),
      subComponentCount: parsed.subComponents.length,
      inferredSpacing: parsed.inferredSpacing && { ...parsed.inferredSpacing, delta: metresToMm(parsed.inferredSpacing.delta) },
      boundingBox: Object.fromEntries(Object.entries(parsed.boundingBox).map(([k, v]) => [k, v.map(metresToMm)])),
      scadCode: newNode.scad,
    };
  },
  VALIDATE_SCAD: async (msg) => {
    if (typeof msg.scad !== 'string') {
      return { ok: false, error: 'Missing or invalid scad parameter (must be a string)' };
    }
    const scadCode = msg.scad;
    // Millimetres, as a body's scad is written over MCP; 'm' checks a body whose source predates that.
    const units: 'mm' | 'm' = msg.scadUnits === 'm' ? 'm' : 'mm';
    try {
      const result = await compileBodyScad(scadCode, units);
      if (!result || result.faces.length === 0) {
        return { ok: false, error: 'Compilation produced an empty mesh (0 faces)' };
      }
      const bbox = bboxOf(result.renderVertices || result.vertices);
      const sizeM = bbox ? [0, 1, 2].map(a => bbox.max[a] - bbox.min[a]) : undefined;
      const diagonalM = sizeM ? Math.hypot(...sizeM) : undefined;
      const sizeText = sizeM ? `${sizeM.map(v => +(v * 1000).toPrecision(3)).join(' x ')} mm` : '';
      // A design 1000x off is the one scale mistake there is: a leftover
      // scale([0.001, ...]) from metre-era source, or millimetres checked as metres.
      const warning = diagonalM === undefined ? undefined
        : diagonalM > SUSPICIOUSLY_LARGE_DIAGONAL_M
          ? `Compiled bounding box is ${sizeText}, over ${SUSPICIOUSLY_LARGE_DIAGONAL_M} m across: is it scaled up by 1000 somewhere?`
          : diagonalM < 0.002 && units === 'mm'
            ? `Compiled bounding box is ${sizeText}: scad is millimetres, so a scale([0.001, 0.001, 0.001]) left in it makes the part 1000x too small.`
            : undefined;
      return {
        ok: true,
        vertCount: (result.renderVertices || result.vertices || []).length / 3,
        faceCount: (result.faces || []).length / 3,
        // Millimetres, as every MCP length.
        boundingBoxMm: bboxMm(bbox),
        ...(warning ? { warning } : {}),
      };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  },
  LOAD_SCENE_FILE: async (msg, { store }) => {
    // An Export JSON file, read off disk by the MCP server so that a scene
    // of many megabytes never passes through a tool call. Loaded the way
    // App.tsx's Import JSON loads one: the whole graph as written (name,
    // castPrep and simFidelity included, no default-filling - the file came
    // out of this app), its note cards and chat, the sim stopped, and no
    // preset claiming the scene, so Save cannot overwrite one with it.
    let scene: (SceneGraph & { noteCards?: unknown; copilotMessages?: unknown }) | undefined;
    try {
      scene = unpackMeshArrays(msg.scene) as (SceneGraph & { noteCards?: unknown; copilotMessages?: unknown }) | undefined;
    } catch (e) {
      return { ok: false, error: `Could not unpack scene file: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (!isPlainObject(scene) || !Array.isArray(scene.nodes)) {
      return { ok: false, error: 'The file is not a Mesh scene: it has no "nodes" array.' };
    }
    const { noteCards, copilotMessages, ...graph } = scene;
    if (store.isPlaying) store.togglePlay();
    clearBreakage(useStore.setState);
    store.setSculptNodeId(null);
    store.setLatticeNodeId(null);
    store.setActivePreset(undefined);
    store.updateScene(graph as SceneGraph, true);
    // Awaited, unlike Import JSON's: the reply has to say whether it built.
    // From rest: a new scene with as many degrees of freedom as the old one
    // used to inherit its poses and clock. That fresh build also clears the
    // history, so the old scene's frames cannot mix with this one's.
    await useStore.getState().recompile(useStore.getState().sceneGraph, null, true, true);
    if (typeof window !== 'undefined') {
      const win = window as unknown as PhysicsWindow;
      win._physics_setNoteCards?.(Array.isArray(noteCards) ? noteCards as NoteCard[] : []);
      win._physics_setCopilotMessages?.(Array.isArray(copilotMessages) ? copilotMessages as SavedCopilotMessage[] : []);
    }
    const error = useStore.getState().lastCompileError;
    return {
      ok: !error,
      ...(error ? { error } : {}),
      nodeCount: countBodies((graph as SceneGraph).nodes),
      topLevelCount: (graph as SceneGraph).nodes.length,
      noteCardCount: Array.isArray(noteCards) ? noteCards.length : 0,
    };
  },
  UPDATE_SCENE: async (msg) => {
    if (!msg.sceneGraph) return { ok: false, error: 'Missing sceneGraph' };
    // The MCP tool schema passes sceneGraph as a bare array of nodes (matching
    // BUILD_SCENE's convention); also accept the internal { nodes: [...] } shape,
    // which is what GET_SCENE answers with.
    const rawScene = msg.sceneGraph as RawNode[] | (Omit<SceneGraph, 'nodes'> & { nodes?: RawNode[]; noteCards?: unknown });
    if (!Array.isArray(rawScene) && !isPlainObject(rawScene)) {
      return { ok: false, error: 'sceneGraph must be an array of nodes, or an object of the form { nodes: SceneNode[] }' };
    }
    const rawNodes = Array.isArray(rawScene) ? rawScene : rawScene.nodes;
    if (!Array.isArray(rawNodes)) {
      return { ok: false, error: 'sceneGraph must be an array of nodes, or an object of the form { nodes: SceneNode[] }' };
    }
    const shapeErr = validateRawNodeTree(rawNodes, 'sceneGraph');
    if (shapeErr) return { ok: false, error: shapeErr };
    // Run through the same default-filling as BUILD_SCENE so a node missing
    // joints/geoms/children (very easy to hand-author without, e.g. by
    // editing the output of GET_SCENE_SUMMARY, which strips these arrays)
    // doesn't crash compileToMJCF's unconditional .forEach on those fields.
    // Two bodies with one id were one body to every lookup; the later is renamed.
    // The fabrics its cloth may name: those it brings (GET_SCENE's answer), else the scene's.
    const fabricsIn = Array.isArray(rawScene) || rawScene.fabrics === undefined
      ? { fabrics: useStore.getState().sceneGraph.fabrics ?? [] }
      : normalizeSceneFabrics(graphFromMcp({ fabrics: rawScene.fabrics }).fabrics);
    if ('error' in fabricsIn) return { ok: false, error: fabricsIn.error };
    const opsMap = new Map<string, PendingDeclarativeOps>();
    let nodes: SceneNode[];
    let renamed: { from: string; to: string }[];
    try {
      const unique = withUniqueRawIds(rawNodes);
      renamed = unique.renamed;
      // Strings and heads with a `tuneTo` are retuned with the whole scene in view.
      nodes = applyPendingTuneTo(unique.bodies.map((b) => fillBodyDefaults(b, null, opsMap, fabricNamesOf(fabricsIn.fabrics))));
    } catch (err) {
      opsMap.clear();
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    // What the scene says about itself. The object form is GET_SCENE's answer
    // coming back, and carries all of it: fidelity, pictures, environment,
    // cast prep, name and note cards. A bare array is new bodies for the scene
    // on screen: it keeps the pictures being modelled from and the fidelity
    // the work is being done at (dropping that changed the physics), but not
    // cast prep or a name, which describe the bodies that were replaced.
    const current = useStore.getState().sceneGraph;
    let sceneFields: Omit<SceneGraph, 'nodes'>;
    let noteCards: NoteCard[] | null = null;
    if (Array.isArray(rawScene)) {
      sceneFields = {
        ...(current.simFidelity ? { simFidelity: current.simFidelity } : {}),
        ...(current.badlyMade ? { badlyMade: current.badlyMade } : {}),
        ...(current.badlyMadeSeed !== undefined ? { badlyMadeSeed: current.badlyMadeSeed } : {}),
        ...(current.referenceImages?.length ? { referenceImages: current.referenceImages } : {}),
        ...(current.brickwork ? { brickwork: current.brickwork } : {}),
        // The scene's own fabrics, which the new bodies may name.
        ...(current.fabrics?.length ? { fabrics: current.fabrics } : {}),
      };
    } else {
      const { nodes: _nodes, noteCards: cards, ...fields } = rawScene;
      // Get_scene's own answer: its lengths (cast prep, pictures, water) are millimetres.
      sceneFields = { ...graphFromMcp(fields), fabrics: fabricsIn.fabrics.length ? fabricsIn.fabrics : undefined };
      if (Array.isArray(cards)) noteCards = cards as NoteCard[];
    }
    if (typeof msg.name === 'string' && msg.name.trim()) {
      sceneFields = { ...sceneFields, name: msg.name.trim() };
    }
    const result = await settleScene(nodes, { sceneFields, opsMap });
    const liveNodes = useStore.getState().sceneGraph.nodes;
    if (typeof window !== 'undefined') {
      if (noteCards) {
        (window as unknown as PhysicsWindow)._physics_setNoteCards?.(noteCards);
      } else {
        updateOrCreateNotecard({
          mode: 'mcp',
          nodes: liveNodes
        });
      }
    }
    return withRenamedIds(withScriptWarnings(result, liveNodes), renamed);
  },
  SET_ENVIRONMENT: async (msg, { store }) => {
    const { name, gravityZ, windX, windY, windGusting, density, floorFriction, floorBounce, background, waterLevel, fidelity, stockWidthMm, stockDepthMm, stockThicknessMm, sound, reverb } =
      msg as Msg<{ name?: unknown; sound?: unknown; reverb?: unknown; gravityZ?: unknown; windX?: unknown; windY?: unknown; windGusting?: unknown; density?: unknown; floorFriction?: unknown; floorBounce?: unknown; background?: unknown; waterLevel?: unknown; fidelity?: unknown; stockWidthMm?: unknown; stockDepthMm?: unknown; stockThicknessMm?: unknown }>;

    // Validate EVERY field before mutating any store state so a rejected call
    // never leaves partial stock/fidelity/environment edits behind.
    if (name !== undefined && name !== null && typeof name !== 'string') {
      return { ok: false, error: 'name must be a string or null.' };
    }
    if (stockWidthMm !== undefined && (!isFiniteNumber(stockWidthMm) || stockWidthMm <= 0)) {
      return { ok: false, error: 'stockWidthMm must be a positive finite number.' };
    }
    if (stockDepthMm !== undefined && (!isFiniteNumber(stockDepthMm) || stockDepthMm <= 0)) {
      return { ok: false, error: 'stockDepthMm must be a positive finite number.' };
    }
    if (stockThicknessMm !== undefined && (!isFiniteNumber(stockThicknessMm) || stockThicknessMm <= 0)) {
      return { ok: false, error: 'stockThicknessMm must be a positive finite number.' };
    }
    if (fidelity !== undefined && fidelity !== 'standard' && fidelity !== 'print' && fidelity !== 'high') {
      return { ok: false, error: `fidelity must be 'standard', 'print' or 'high', not '${String(fidelity)}'.` };
    }
    if (background !== undefined && (typeof background !== 'string' || !isBackgroundId(background))) {
      return {
        ok: false,
        error: `background must be one of ${BACKGROUND_OPTIONS.map((o) => `'${o.id}'`).join(', ')}, not '${String(background)}'.`,
      };
    }
    if (gravityZ !== undefined && !isFiniteNumber(gravityZ)) {
      return { ok: false, error: 'gravityZ must be a finite number.' };
    }
    if (windX !== undefined && !isFiniteNumber(windX)) {
      return { ok: false, error: 'windX must be a finite number.' };
    }
    if (windY !== undefined && !isFiniteNumber(windY)) {
      return { ok: false, error: 'windY must be a finite number.' };
    }
    if (windGusting !== undefined && typeof windGusting !== 'boolean') {
      return { ok: false, error: 'windGusting must be a boolean.' };
    }
    if (density !== undefined && (!isFiniteNumber(density) || density < 0)) {
      return { ok: false, error: 'density must be a non-negative finite number.' };
    }
    if (floorFriction !== undefined && (!isFiniteNumber(floorFriction) || floorFriction < 0)) {
      return { ok: false, error: 'floorFriction must be a non-negative finite number.' };
    }
    if (floorBounce !== undefined && (!isFiniteNumber(floorBounce) || floorBounce < 0 || floorBounce > 1)) {
      return { ok: false, error: 'floorBounce must be a finite number between 0 and 1.' };
    }
    if (waterLevel !== undefined && waterLevel !== null && waterLevel !== false && !isFiniteNumber(waterLevel)) {
      return { ok: false, error: 'waterLevel must be a finite number, null, or false.' };
    }
    if (sound !== undefined && typeof sound !== 'boolean') {
      return { ok: false, error: 'sound must be a boolean.' };
    }
    if (reverb !== undefined && typeof reverb !== 'boolean') {
      return { ok: false, error: 'reverb must be a boolean.' };
    }

    // The board on the bench: what every carve, export and fit check uses.
    const stockPatch = {
      ...(typeof stockWidthMm === 'number' ? { widthMm: stockWidthMm } : {}),
      ...(typeof stockDepthMm === 'number' ? { depthMm: stockDepthMm } : {}),
      ...(typeof stockThicknessMm === 'number' ? { thicknessMm: stockThicknessMm } : {}),
    };
    const stockClamped: string[] = [];
    if (Object.keys(stockPatch).length > 0) {
      store.setStock(stockPatch);
      const applied = useStore.getState().stock;
      if (typeof stockWidthMm === 'number' && Math.abs(applied.widthMm - stockWidthMm) > 1e-6) {
        stockClamped.push(`stockWidthMm clamped from ${stockWidthMm} to ${applied.widthMm} mm (valid range: 1..3000 mm)`);
      }
      if (typeof stockDepthMm === 'number' && Math.abs(applied.depthMm - stockDepthMm) > 1e-6) {
        stockClamped.push(`stockDepthMm clamped from ${stockDepthMm} to ${applied.depthMm} mm (valid range: 1..3000 mm)`);
      }
      if (typeof stockThicknessMm === 'number' && Math.abs(applied.thicknessMm - stockThicknessMm) > 1e-6) {
        stockClamped.push(`stockThicknessMm clamped from ${stockThicknessMm} to ${applied.thicknessMm} mm (valid range: 0.1..300 mm)`);
      }
    }
    if (fidelity !== undefined) {
      store.setSimFidelity(fidelity === 'standard' ? 'standard' : 'print');
    }
    const env: Parameters<typeof store.setEnvironment>[0] = {};
    if (gravityZ !== undefined) env.gravityZ = gravityZ;
    if (windX !== undefined) env.windX = windX;
    if (windY !== undefined) env.windY = windY;
    if (windGusting !== undefined) env.windGusting = windGusting;
    if (density !== undefined) env.density = density;
    if (floorFriction !== undefined) env.floorFriction = floorFriction;
    if (floorBounce !== undefined) env.floorBounce = floorBounce;
    if (background !== undefined) env.background = background;
    if (waterLevel !== undefined) {
      env.waterLevel = typeof waterLevel === 'number' ? waterLevel / 1000 : null;
    }
    if (Object.keys(env).length > 0) store.setEnvironment(env);
    // Sound is the app's own switch (header speaker, settings): the store and
    // the worker both, as the header does. Reverb is the store's alone.
    if (typeof sound === 'boolean') {
      useSoundStore.getState().setSoundEnabled(sound);
      getPhysicsWorkerClient().setSound(sound);
    }
    if (typeof reverb === 'boolean') useSoundStore.getState().setReverbEnabled(reverb);
    let appliedName: string | null | undefined;
    if (name !== undefined) {
      const trimmed = typeof name === 'string' ? name.trim() : '';
      const cur = useStore.getState().sceneGraph;
      const next = { ...cur };
      if (trimmed) {
        next.name = trimmed;
      } else {
        delete next.name;
      }
      useStore.getState().updateScene(next, true);
      if (trimmed && useStore.getState().activePreset && useStore.getState().activePreset !== 'empty') {
        useStore.getState().setActivePreset('empty');
      }
      appliedName = trimmed || null;
    }
    return {
      ok: true,
      ...(appliedName !== undefined ? { name: appliedName } : {}),
      ...(Object.keys(stockPatch).length > 0
        ? { stock: stockReport(useStore.getState().sceneGraph, useStore.getState().stock) }
        : {}),
      ...(stockClamped.length > 0 ? { warning: stockClamped.join('; ') } : {}),
    };
  },
  BUILD_SCENE: async (msg) => {
    // High-level helper: accepts an array of body descriptors and assembles a valid sceneGraph.
    // Each descriptor can have the same fields as SceneNode but `geoms` may be a shorthand array
    // of plain objects — missing fields are filled with safe defaults so agents don't need to
    // supply every field.
    const bodies = msg.bodies as RawNode[];
    if (!Array.isArray(bodies)) {
      return { ok: false, error: 'bodies must be an array of body descriptors ([] clears the scene)' };
    }
    const shapeErr = validateRawNodeTree(bodies, 'bodies');
    if (shapeErr) return { ok: false, error: shapeErr };

    // A new scene's own fabrics (mm), which its cloth may name.
    const fabricsIn = normalizeSceneFabrics(msg.fabrics == null ? undefined : graphFromMcp({ fabrics: msg.fabrics }).fabrics);
    if ('error' in fabricsIn) return { ok: false, error: fabricsIn.error };
    // Two bodies with one id were one body to every lookup; the later is renamed.
    const opsMap = new Map<string, PendingDeclarativeOps>();
    let nodes: SceneNode[];
    let renamed: { from: string; to: string }[];
    let scadGeomsWarnings: string[];
    try {
      const unique = withUniqueRawIds(bodies);
      renamed = unique.renamed;
      scadGeomsWarnings = scadGeomsConflictWarnings(unique.bodies);
      nodes = applyPendingTuneTo(unique.bodies.map((b) => fillBodyDefaults(b, null, opsMap, fabricNamesOf(fabricsIn.fabrics))));
    } catch (err) {
      opsMap.clear();
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    // What the scene is called: the scene button shows it in place of
    // "Modified scene", the save dialog starts from it and exports are named
    // for it. A fresh start drops any earlier name and clears activePreset.
    const name = typeof msg.name === 'string' ? msg.name.trim().slice(0, 120) : '';
    useStore.getState().setActivePreset(undefined);
    const settled = await settleScene(nodes, {
      freshStart: true,
      sceneFields: { ...(name ? { name } : {}), ...(fabricsIn.fabrics.length ? { fabrics: fabricsIn.fabrics } : {}) },
      opsMap,
    });
    const liveNodes = useStore.getState().sceneGraph.nodes;
    const settledWithWarnings = scadGeomsWarnings.length
      ? { ...settled, warnings: scadGeomsWarnings }
      : settled;
    const result = withRenamedIds(withScriptWarnings(settledWithWarnings, liveNodes), renamed);
    // An empty list clears the scene. It used to be refused, which left
    // physics_update_scene([]) as the only way to start from nothing; there
    // is no scene to frame or describe on a card.
    if (nodes.length === 0) return result;
    // A new scene is framed as a loaded preset is: the whole of it, every
    // child and geom at its real pose. The camera used to stay wherever
    // it was, which for a 300 mm ride was a close-up of its base.
    useStore.setState(framingPatch(useStore.getState().sceneGraph, null));
    if (typeof window !== 'undefined') {
      updateOrCreateNotecard({
        mode: 'mcp',
        nodes: liveNodes
      });
    }
    return result;
  },
};
