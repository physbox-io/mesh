// ---------------------------------------------------------------------------
// Rigid: a printed mold, open or two halves, with the cast it makes
// ---------------------------------------------------------------------------

import React, { useState, useRef, useEffect, useMemo } from 'react';
import { Info, AlertTriangle, Download } from 'lucide-react';
import type { SceneGraph } from '../../types/scene';
import {
  emptyMoldResult,
  moldSummary,
  rememberMoldOptions,
  DEFAULT_MOLD_OPTIONS,
  type MoldOptions,
  type MoldSummary,
} from '../../utils/moldExporter';
import { MoldWorkerClient, moldMasterRecord, moldSceneParts, moldStepLines, type MoldPreview } from '../../utils/moldWorkerClient';
import { clampGrams, DEFAULT_LINER_SKIN_MM } from '../../utils/moldLiner';
import { LINER_PAIRS, linerPair, pairSoftenC, type LinerPairId } from '../../utils/linerMaterials';
import { moldFeatureLines } from '../../utils/moldExporter';
import { ventBoreDiaMm } from '../../utils/moldSprue';
import { castMaterial, castMaterialWarnings, castWeightG, defaultSprueFeed, mixGrams, type CastMaterialId } from '../../utils/castMaterials';
import { ChainResult } from './ChainRun';
import { OPEN_MOLD_ALLOWANCE } from '../../utils/moldExporter';
import { soupVolume } from '../../utils/siliconeMold';
import { collectSceneTriangles } from '../../utils/contourSliceExporter';
import type { MoldCastSimulationResult } from '../../utils/moldCastSimulation';
import { NumberInput } from '@physbox-io/ui';
import { CastingGuide } from '../CastingGuide';
import { HintAnchor } from '../ExportFields';
import { AdvancedBlock, CastTopFields, MaterialNotes } from './CastTopFields';
import { useSettled } from '../../hooks/useSettled';
import { AddSimulationButton } from '../MachineJobControls';
import { sceneStockTransform, useAddSimulation } from '../../hooks/useAddSimulation';
import { stlToMesh } from '../../utils/stlMesh';
import type { SimulationPlacement } from '../../utils/simulatedPart';
import { useStore } from '../../store/useStore';
import { PanelBody, PanelFooter } from './CastDialogFrame';
import { MoldPreviewView } from './MoldPreviewView';
import { effectiveMoldView, type PreviewViewMode } from './moldViewMode';

const inputClass =
  'w-full px-3 py-1.5 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg ' +
  'text-xs font-mono text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-purple-500 focus:outline-none disabled:opacity-40';

const sectionClass =
  'p-4 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800 space-y-4 min-w-0';

const sectionTitleClass =
  'text-[11px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500';

function Field({
  label,
  hint,
  hintAlign = 'start',
  children,
  className = '',
}: {
  label: string;
  hint?: string;
  hintAlign?: 'start' | 'end';
  children: React.ReactNode;
  className?: string;
}) {
  // The bubble is portalled rather than absolutely positioned: this column
  // scrolls, and a scroll container clips its positioned descendants whatever
  // their z-index says, which is what cut the longer hints off at the card's edge.
  return (
    <div className={`space-y-1.5 min-w-0 relative ${className}`}>
      <HintAnchor hint={hint} align={hintAlign} className="flex items-center justify-between gap-1">
        <label className="text-xs font-semibold text-slate-600 dark:text-slate-300 truncate">{label}</label>
        {hint && (
          <span
            tabIndex={0}
            aria-label={hint}
            className="shrink-0 text-slate-400 hover:text-slate-200 focus:text-slate-200 cursor-help p-0.5 focus:outline-none"
          >
            <Info className="w-3.5 h-3.5" />
          </span>
        )}
      </HintAnchor>
      {children}
    </div>
  );
}

function Segmented<T extends string>({
  value,
  onChange,
  options,
  disabled = false,
}: {
  value: T;
  onChange: (val: T) => void;
  options: readonly (readonly [T, string])[];
  disabled?: boolean;
}) {
  return (
    <div className={`flex bg-slate-200 dark:bg-slate-700/60 p-0.5 rounded-lg text-xs font-medium min-w-0${disabled ? ' opacity-50 pointer-events-none' : ''}`}>
      {options.map(([optVal, label]) => (
        <button
          key={optVal}
          type="button"
          onClick={() => onChange(optVal)}
          className={`flex-1 py-1.5 px-2 rounded-md transition-all cursor-pointer truncate ${
            value === optVal
              ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs font-semibold'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

const EMPTY_SUMMARY: MoldSummary = moldSummary(emptyMoldResult());

interface RigidMoldPanelProps {
  /** What is being molded: the selection, or the whole scene. */
  scene: SceneGraph;
  material: CastMaterialId;
  onMaterial: (id: CastMaterialId) => void;
  /** Draft the model carries from Prepare for Casting, degrees; 0 for none. */
  bakedDraftDeg: number;
  onClose: () => void;
  /** Over to the Silicone tab, for a part a rigid mold locks onto. */
  onSilicone: () => void;
  /** The tab on show: a hidden one builds nothing. */
  active: boolean;
}

export const RigidMoldPanel: React.FC<RigidMoldPanelProps> = ({ scene, material, onMaterial, bakedDraftDeg, onClose, onSilicone, active }) => {
  // Prep rewrites the scene several times on its way through; build from where it lands.
  const prepBusy = useStore((s) => s.castPrepBusy);
  // 'auto' picks the simplest mold that keeps the part, and the direction it
  // opens along; both stay overridable below.
  const [chosen, setOptions] = useState<MoldOptions>({ ...DEFAULT_MOLD_OPTIONS, moldType: 'auto' });
  const set = <K extends keyof MoldOptions>(key: K, value: MoldOptions[K] | undefined) => {
    if (value === undefined) return;
    setOptions((prev) => ({ ...prev, [key]: value }));
  };
  const draftLocked = bakedDraftDeg > 0;
  const highFidelity = useStore((s) => s.sceneGraph.simFidelity === 'print');
  // The pour is about the part's own volume until a cast preview measures it.
  const partVolumeMm3 = useMemo(() => Math.abs(soupVolume(collectSceneTriangles(scene).tris)) * 1e9, [scene]);
  // The material is the tab's, and draft the model already has is not cut again.
  const options = useMemo<MoldOptions>(
    () => ({ ...chosen, castMaterial: material, highFidelity, ...(draftLocked ? { draftAngleDeg: 0 } : {}) }),
    [chosen, material, highFidelity, draftLocked],
  );
  /** What a lined mold is printed in, and what dissolves its liner. */
  const pair = linerPair(options.linerPair);
  const matSpec = castMaterial(material);

  const toggleDissolvableLiner = (on: boolean) => {
    setOptions((prev) => {
      if (!on) return { ...prev, dissolvableLiner: false };
      const currentPair = linerPair(prev.linerPair);
      return {
        ...prev,
        dissolvableLiner: true,
        // Separable sliding clips are for unlined rigid molds; clear any sticky state.
        separable: false,
        // Liners dissolve off the casting rather than pulling off, so reset any
        // rigid-release draft (e.g. from clicking "Add 3° draft") back to 0°.
        draftAngleDeg: 0,
        ...(matSpec.waterBased && currentPair.waterSoluble ? { linerPair: 'abs_hips' as const } : {}),
      };
    });
  };

  const handleMaterialChange = (nextId: CastMaterialId) => {
    const nextMat = castMaterial(nextId);
    if (options.dissolvableLiner) {
      if (nextMat.meltsInBath) {
        setOptions((prev) => ({ ...prev, dissolvableLiner: false }));
      } else if (nextMat.waterBased && pair.waterSoluble) {
        setOptions((prev) => ({ ...prev, linerPair: 'abs_hips' }));
      }
    }
    onMaterial(nextId);
  };

  const downloadBaseStem = useMemo(() => {
    const raw =
      (scene.name && scene.name !== 'empty' ? scene.name : '') ||
      (scene.nodes.length === 1 ? scene.nodes[0]?.name : '') ||
      '';
    const slug = raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (!slug || slug === 'empty' || slug === 'modified_scene') return 'casting_mold';
    return `${slug}_mold`;
  }, [scene]);

  const [viewMode, setViewMode] = useState<PreviewViewMode>('clamshell_exploded');
  const [trimCastChannels, setTrimCastChannels] = useState(false);
  const [castPreview, setCastPreview] = useState<MoldCastSimulationResult | null>(null);
  const [castPreviewBusy, setCastPreviewBusy] = useState(false);

  // Mold generation runs in a worker, and the modal keeps showing the last mold
  // it finished while the next one is on its way — a preview that blanks on
  // every keystroke is worse than one that is a moment out of date.
  const clientRef = useRef<MoldWorkerClient | null>(null);
  const [preview, setPreview] = useState<MoldPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // Every keystroke in a number field is a new options object and so a new
  // mold. Typing "12" into the wall margin asks for a mold at 1 mm and then at
  // 12; the first is work nobody wanted, and on a relief it is most of a
  // second of it.
  const settledOptions = useSettled(options, 250);
  const isBusy = busy || settledOptions !== options;

  useEffect(() => {
    const client = new MoldWorkerClient();
    clientRef.current = client;
    return () => {
      client.dispose();
      clientRef.current = null;
      setPreview(null);
    };
  }, []);

  useEffect(() => {
    const client = clientRef.current;
    if (!client || !active || prepBusy) return;

    rememberMoldOptions(settledOptions);
    let live = true;
    setBusy(true);
    client
      .generate(scene, settledOptions)
      .then((next) => {
        if (!live) return;
        setPreview(next);
        if (!next.summary.success) setCastPreview(null);
        setFailure(null);
      })
      .catch((e: Error) => {
        if (live) setFailure(e.message);
      })
      .finally(() => {
        if (live) setBusy(false);
      });

    // The worker answers in order, so an unmounted or superseded request is
    // dropped here rather than racing the one that replaced it.
    return () => {
      live = false;
    };
  }, [scene, settledOptions, active, prepBusy]);

  const result = preview?.summary ?? EMPTY_SUMMARY;
  /** The mold actually built: 'auto' resolved by the exporter. */
  const moldType: 'clamshell' | 'open' =
    preview?.summary.success ? result.moldType : options.moldType === 'auto' ? 'clamshell' : options.moldType;

  const effectiveViewMode = effectiveMoldView(moldType, viewMode);
  // The auto choice still fills in more of the part than an open mold is
  // allowed to: a rigid mold would hold it in for good.
  const locksOn = result.success && !options.dissolvableLiner && !options.allowUndercuts
    && result.lostFraction > OPEN_MOLD_ALLOWANCE;
  // Even without undercuts, deep vertical walls (< 3° draft over >= 8 mm depth)
  // grip rigid castings along print layer lines unless drafted or lined.
  const steepWallsGrip = result.success && !options.dissolvableLiner && !options.allowUndercuts
    && !locksOn && result.flexibleMoldAdvised;

  useEffect(() => {
    const client = clientRef.current;
    if (!client || !active || !preview || !result.success || effectiveViewMode !== 'cast_preview') return;
    let live = true;
    setCastPreviewBusy(true);
    client
      .cast({ trimChannels: trimCastChannels, castMaterial: material })
      .then((res) => {
        if (live) setCastPreview(res);
      })
      .catch(() => {
        if (live) setCastPreview(null);
      })
      .finally(() => {
        if (live) setCastPreviewBusy(false);
      });
    return () => {
      live = false;
    };
  }, [active, preview, result.success, effectiveViewMode, trimCastChannels, material]);

  const [saving, setSaving] = useState(false);
  const [castBusy, setCastBusy] = useState(false);
  const [castError, setCastError] = useState<string | null>(null);
  const [castLines, setCastLines] = useState<string[] | null>(null);
  // A result is for the mold it was cast from: gone when the mold changes.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCastLines(null);
  }, [preview, material]);
  const addToScene = useAddSimulation();
  const addCastToScene = useAddSimulation();

  /** The halves as they print, flat side by side, beside the part they mold. */
  const handleAddToScene = async () => {
    const client = clientRef.current;
    if (!client) return;
    let bytes: Uint8Array;
    try {
      bytes = await client.stl();
    } catch (e) {
      setFailure((e as Error).message);
      return;
    }
    await addToScene.add({
      mesh: stlToMesh(bytes),
      ...(preview ? { parts: moldSceneParts(preview.summary), mold: moldMasterRecord(scene, preview.summary) } : {}),
      transform: sceneStockTransform(),
      kind: 'mold',
      label: 'Mold',
      placement: 'beside',
      select: false,
      details: [...moldFeatureLines(preview?.summary.features), ...(preview ? moldStepLines(preview.summary) : [])],
    });
  };

  /** Simulates pouring into the closed mold and adds the resulting cast solid to the scene. */
  const handleSimulateCast = async (placement: SimulationPlacement) => {
    const client = clientRef.current;
    if (!client || !preview || !result.success) return;
    setCastBusy(true);
    setCastError(null);
    try {
      const castRes = await client.cast({ trimChannels: trimCastChannels, castMaterial: material }, true);
      if (!castRes.success) {
        setCastError(castRes.error || 'Could not simulate cast from mold.');
        return;
      }
      const grams = castWeightG(material, castRes.castVolumeMm3);
      const mix = mixGrams(material, grams);
      const lines = [
        `${Math.round(castRes.castVolumeMm3).toLocaleString()} mm³, ${Math.round(grams * 10) / 10} g of ${castMaterial(material).label.toLowerCase()}` +
          (mix ? ` (${Math.round(mix.a)} g ${mix.aLabel} + ${Math.round(mix.b)} g ${mix.bLabel})` : ''),
        ...(castRes.deviation ? [`From the master: ${castRes.deviation.maxMm} mm at most, ${castRes.deviation.meanMm} mm on average`] : []),
      ];
      setCastLines(lines);
      const added = await addCastToScene.add({
        mesh: castRes.mesh,
        transform: sceneStockTransform(),
        kind: 'cast',
        label: 'Mold cast',
        placement,
        select: false,
        material,
        details: [
          ...lines,
          `Cast dimensions: ${castRes.sizeMm.width} × ${castRes.sizeMm.depth} × ${castRes.sizeMm.height} mm`,
          `Mold type: ${moldType === 'open' ? 'One-part open mold' : 'Two-part clamshell mold'}`,
        ],
      });
      if (added && castRes.textures && castRes.textures.length > 0) {
        const addedNode = useStore.getState().sceneGraph.nodes.find((n) => n.id === added.id);
        const castGeom = addedNode?.geoms?.[0];
        if (castGeom) {
          useStore.getState().setGeomTextures(added.id, castGeom.name, castRes.textures);
        }
      }
    } catch (e) {
      setCastError((e as Error)?.message || 'Could not simulate cast from mold.');
    } finally {
      setCastBusy(false);
    }
  };

  const handleDownload = async (filename: string) => {
    const client = clientRef.current;
    if (!client) return;
    setSaving(true);
    try {
      // A lined mold is two materials, which only the 3MF can say.
      saveBytes(result.liner ? await client.threeMf() : await client.stl(), filename);
    } catch (e) {
      // A worker that died took the mold it held with it.
      setFailure((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const saveBytes = (bytes: Uint8Array, filename: string) => {
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 0);
  };

  const errorBanner = failure
    ? `The mold could not be built: ${failure}`
    : preview && !result.success
      ? (result.error ?? 'The mold could not be built.')
      : null;
  const visibleWarnings = !result.success && result.error
    ? result.warnings.filter((w) => w !== result.error)
    : result.warnings;
  const hasClips = result.parts.some((p) => p.role === 'clip');

  return (
    <>
      <PanelBody className="p-4 sm:p-6 grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left Column: 3D WebGL Viewport */}
        <div className="lg:col-span-7 flex flex-col gap-3 min-w-0">
          <MoldPreviewView
            preview={preview}
            result={result}
            moldType={moldType}
            viewMode={viewMode}
            onViewMode={setViewMode}
            busy={isBusy}
            castPreview={result.success ? castPreview : null}
            castPreviewBusy={castPreviewBusy}
            trimCastChannels={trimCastChannels}
            onTrimCastChannels={setTrimCastChannels}
          />

          {/* Geometry Info Stats */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
            <div className="bg-slate-100 dark:bg-slate-800 p-2.5 rounded-lg">
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">Part Size</span>
              <span className="font-mono font-medium truncate block">
                {result.partWidthMm} × {result.partDepthMm} × {result.partHeightMm} mm
              </span>
            </div>
            <div className="bg-slate-100 dark:bg-slate-800 p-2.5 rounded-lg">
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">Mold Block</span>
              <span className="font-mono font-medium text-purple-600 dark:text-purple-400 truncate block">
                {result.moldWidthMm} × {result.moldDepthMm} × {result.moldHeightMm} mm
              </span>
            </div>
            <div className="bg-slate-100 dark:bg-slate-800 p-2.5 rounded-lg">
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">{result.liner ? '3MF Triangles' : 'STL Triangles'}</span>
              <span className="font-mono font-medium">{result.totalTriangles.toLocaleString()}</span>
            </div>
            <div className="bg-slate-100 dark:bg-slate-800 p-2.5 rounded-lg">
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">Cavity</span>
              <span className="font-mono font-medium truncate block">
                {result.cavityDepthMm} mm deep · {result.minDraftDeg}° draft
              </span>
            </div>
          </div>

          {result.success && result.setupNote && (
            <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">{result.setupNote}</p>
          )}

          {errorBanner && (
            <div className="flex items-start gap-2 text-[11px] leading-snug rounded-lg px-2.5 py-2 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-rose-800 dark:text-rose-200">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />
              <span>{errorBanner}</span>
            </div>
          )}

          {/* Shown once the casting has gaps the printer cannot line, or a choice was made. */}
          {((options.thinGaps ?? 'leave') !== 'leave' || result.warnings.some((w) => w.startsWith('The casting has '))) && (
            <Field
              label="Thin Gaps"
              hint="Gaps in the casting thinner than the printer (wrench, bottom bar) can line. Close fills them with casting; Fix model trims the part back until they print."
            >
              <Segmented
                value={options.thinGaps ?? 'leave'}
                onChange={(v) => set('thinGaps', v)}
                options={[['leave', 'Leave'], ['close', 'Close gaps'], ['fix', 'Fix model']] as const}
              />
            </Field>
          )}

          {(visibleWarnings.length > 0 || (result.lidIsBackingPlate && moldType === 'clamshell')) && (
            <div className="space-y-1.5 max-h-32 overflow-y-auto pr-1">
              {visibleWarnings.map((w, i) => (
                <div
                  key={i}
                  className="flex items-start gap-2 text-[11px] leading-snug rounded-lg px-2.5 py-2 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-200"
                >
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />
                  <span>{w}</span>
                </div>
              ))}
              {result.lidIsBackingPlate && moldType === 'clamshell' && (
                <button
                  type="button"
                  onClick={() => set('moldType', 'open')}
                  className="text-[11px] font-semibold px-2.5 py-1.5 rounded-lg border border-purple-300 dark:border-purple-800
                             text-purple-700 dark:text-purple-300 hover:bg-purple-50 dark:hover:bg-purple-950/40 cursor-pointer transition-colors"
                >
                  Drop the lid: switch to a one-part open mold
                </button>
              )}
            </div>
          )}
        </div>

        {/* Right Column: Mold Configuration Form */}
        <div className="lg:col-span-5 space-y-4 overflow-y-auto overflow-x-hidden pr-1 min-w-0">
          <div className={sectionClass}>
            <CastTopFields
              tab="rigid"
              material={material}
              onMaterial={handleMaterialChange}
              draftDeg={draftLocked ? bakedDraftDeg : chosen.draftAngleDeg}
              onDraft={(v) => set('draftAngleDeg', v)}
              draftLocked={draftLocked}
              draftHint={
                options.dissolvableLiner
                  ? `A dissolvable liner melts away in ${pair.solvent} instead of pulling off the casting, so 0° draft keeps exact vertical walls and undercuts. Set above 0° only if you want tapered walls on the part itself.`
                  : 'Taper on the cavity walls, off the pull direction. A vertical wall grips the casting; ' +
                    'a couple of degrees lets a rigid mold let go. It costs depth x tan(angle) of lateral ' +
                    `detail, here ${(result.cavityDepthMm * Math.tan((Math.max(chosen.draftAngleDeg, 0.0001) * Math.PI) / 180)).toFixed(2)} mm at the deepest wall. ` +
                    'Set 0 to reproduce the part exactly and demold by hand.'
              }
            />
            <MaterialNotes notes={castMaterialWarnings(material, (castPreview?.castVolumeMm3 ?? partVolumeMm3) / 1000,
              options.dissolvableLiner ? { pla: true, softenC: pairSoftenC(pair), name: pair.label } : { pla: true })} />

            {locksOn && (
              <div className="flex flex-wrap items-center gap-2 text-[11px] leading-snug rounded-lg px-2.5 py-2 bg-purple-50 dark:bg-purple-950/40 border border-purple-200 dark:border-purple-900 text-purple-800 dark:text-purple-200">
                <span className="basis-full">
                  Undercut area detected. Rigid molds may lock; consider a Silicone Pour Box{!matSpec.meltsInBath ? ' or a dissolvable liner' : ''}.
                </span>
                {/* A water-based cast dissolves a water-soluble liner, so it is offered HIPS, which limonene takes; ice and chocolate melt in any bath. */}
                {!matSpec.meltsInBath && (
                  <button type="button" onClick={() => toggleDissolvableLiner(true)}
                    className="font-semibold px-2 py-1 rounded-md border border-purple-300 dark:border-purple-800 hover:bg-purple-100 dark:hover:bg-purple-900/40 cursor-pointer">
                    {matSpec.waterBased && pair.waterSoluble ? 'ABS + HIPS liner' : `${pair.liner.name} liner`}
                  </button>
                )}
                <button type="button" onClick={onSilicone}
                  className="font-semibold px-2 py-1 rounded-md border border-purple-300 dark:border-purple-800 hover:bg-purple-100 dark:hover:bg-purple-900/40 cursor-pointer">
                  Silicone
                </button>
              </div>
            )}

            {steepWallsGrip && (
              <div className="flex flex-wrap items-center gap-2 text-[11px] leading-snug rounded-lg px-2.5 py-2 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-200">
                <span className="basis-full">
                  Steep cavity walls ({result.minDraftDeg.toFixed(1)}° min draft over {result.cavityDepthMm.toFixed(1)} mm depth) can lock rigid castings onto print layer lines. Add 3° draft,{!matSpec.meltsInBath ? ' a dissolvable liner,' : ''} or use Silicone.
                </span>
                {!draftLocked && (
                  <button type="button" onClick={() => set('draftAngleDeg', 3)}
                    className="font-semibold px-2 py-1 rounded-md border border-amber-300 dark:border-amber-800 hover:bg-amber-100 dark:hover:bg-amber-900/40 cursor-pointer">
                    Add 3° draft
                  </button>
                )}
                {moldType === 'open' && !options.separable && (
                  <button type="button" onClick={() => set('separable', true)}
                    className="font-semibold px-2 py-1 rounded-md border border-amber-300 dark:border-amber-800 hover:bg-amber-100 dark:hover:bg-amber-900/40 cursor-pointer">
                    Split + sliding clips
                  </button>
                )}
                {!matSpec.meltsInBath && (
                  <button type="button" onClick={() => toggleDissolvableLiner(true)}
                    className="font-semibold px-2 py-1 rounded-md border border-amber-300 dark:border-amber-800 hover:bg-amber-100 dark:hover:bg-amber-900/40 cursor-pointer">
                    {matSpec.waterBased && pair.waterSoluble ? 'ABS + HIPS liner' : `${pair.liner.name} liner`}
                  </button>
                )}
                <button type="button" onClick={onSilicone}
                  className="font-semibold px-2 py-1 rounded-md border border-amber-300 dark:border-amber-800 hover:bg-amber-100 dark:hover:bg-amber-900/40 cursor-pointer">
                  Silicone
                </button>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <HintAnchor
                hint={
                  matSpec.meltsInBath
                    ? `${matSpec.label} melts or spoils in a solvent bath before any soluble liner can dissolve; use the Silicone tab for undercuts instead.`
                    : 'A rigid shell with a soluble liner wherever the pour touches: cavity, sprue, vents, runner. Keeps every undercut.'
                }
              >
                <label
                  title={matSpec.meltsInBath ? `${matSpec.label} cannot soak in a solvent bath; use Silicone instead.` : undefined}
                  className={`flex items-center gap-2 text-xs font-semibold ${matSpec.meltsInBath ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}
                >
                  <input
                    type="checkbox"
                    checked={Boolean(options.dissolvableLiner)}
                    disabled={Boolean(matSpec.meltsInBath)}
                    onChange={(e) => toggleDissolvableLiner(e.target.checked)}
                    className="rounded border-slate-300 dark:border-slate-700 text-purple-600 focus:ring-purple-500 disabled:cursor-not-allowed"
                  />
                  Dissolvable Liner
                </label>
              </HintAnchor>
              {options.dissolvableLiner && (
                <select
                  value={pair.id}
                  onChange={(e) => set('linerPair', e.target.value as LinerPairId)}
                  aria-label="Liner filaments"
                  title={`Liner dissolves in ${pair.solvent}`}
                  className="text-xs px-2 py-1 rounded-md bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700"
                >
                  {LINER_PAIRS.map((p) => {
                    const blocked = Boolean(matSpec.waterBased && p.waterSoluble);
                    return (
                      <option key={p.id} value={p.id} disabled={blocked}>
                        {p.label} ({p.waterSoluble ? 'water' : p.liner.name === 'PVB' ? 'IPA' : 'limonene'}){blocked ? ' — dissolves in water-based cast' : ''}
                      </option>
                    );
                  })}
                </select>
              )}
            </div>
            {options.dissolvableLiner && (
              <div className="pl-6 grid grid-cols-[1fr_auto] gap-2 items-end">
                <Field label="Print As" hint="One print: shell and liner together, two filaments. Holder + insert: four single-filament prints; the insert dissolves from every side.">
                  <Segmented
                    value={options.linerConstruction ?? 'combined'}
                    onChange={(v) => set('linerConstruction', v)}
                    options={[['combined', 'One print'], ['insert', 'Holder + insert']] as const}
                  />
                </Field>
                <Field label="Skin (mm)" hint="Minimum soluble liner thickness around the cavity." hintAlign="end">
                  <NumberInput
                    min={0.6}
                    max={4.0}
                    step={0.2}
                    value={options.linerSkinMm ?? DEFAULT_LINER_SKIN_MM}
                    onChange={(v) => set('linerSkinMm', v ?? DEFAULT_LINER_SKIN_MM)}
                    className={`${inputClass} w-20`}
                  />
                </Field>
              </div>
            )}
            {!options.dissolvableLiner && (
              <div className="flex flex-wrap items-center gap-2">
                <HintAnchor
                  hint={
                    moldType === 'open'
                      ? 'Splits the open mold across the middle of its long edges with a labyrinth floor seal and two tapered sliding C-clips, so expanding plaster, concrete, Jesmonite, or steep resin castings release sideways without breaking the print.'
                      : 'Adds 45°-printable T-slot clamping brackets and two horizontal-sliding wedge C-clips that lock the lid down during the pour without external binder clips or weights.'
                  }
                >
                  <label className="flex items-center gap-2 text-xs font-semibold cursor-pointer">
                    <input
                      type="checkbox"
                      checked={Boolean(options.separable)}
                      onChange={(e) => set('separable', e.target.checked)}
                      className="rounded border-slate-300 dark:border-slate-700 text-purple-600 focus:ring-purple-500"
                    />
                    {moldType === 'open' ? 'Separable + Sliding Clips' : 'Printed Sliding Clips'}
                  </label>
                </HintAnchor>
              </div>
            )}
            {!result.liner && moldType === 'clamshell' && (
              <p className="text-[11px] leading-snug text-slate-500 dark:text-slate-400">
                <span className="font-semibold text-slate-600 dark:text-slate-300">Before pouring: </span>
                {options.separable
                  ? 'wipe mold release or petroleum jelly over the parting faces, pins and cavity, then slide both printed C-clips onto the side rails to lock the halves shut.'
                  : `wipe mold release or petroleum jelly over the parting faces, pins and cavity, then clamp the halves (binder clips, or at least ${clampGrams(material, result.moldWidthMm, result.moldDepthMm, result.topHalf?.partingZMm ?? 0)} g on the lid). Tape alone lets the lid float once the pour reaches the funnel.`}
              </p>
            )}
            {result.liner && (
              <div className="pl-6 text-[11px] leading-snug text-slate-600 dark:text-slate-300 space-y-1">
                <div>
                  {result.liner.linerMaterial} <strong>{result.liner.linerGrams} g</strong> · {result.liner.shellMaterial} <strong>{result.liner.shellGrams} g</strong> ·
                  about {result.liner.dissolveHours} h in {result.liner.solvent}
                </div>
                <div className="font-semibold">How to use it</div>
                <ol className="max-h-40 overflow-y-auto pr-1 list-decimal pl-4 space-y-0.5 text-slate-500 dark:text-slate-400">
                  {result.liner.steps.map((step, i) => <li key={i}>{step}</li>)}
                </ol>
              </div>
            )}
          </div>

          <AdvancedBlock>
          <div className={sectionClass}>
            <div className={sectionTitleClass}>Mold Architecture</div>
            <Field label="Mold Style" hint="Auto uses a one-part open mold when that keeps the shape, and two interlocking halves when it does not.">
              <Segmented
                value={options.moldType}
                onChange={(v) => set('moldType', v)}
                options={[
                  ['auto', 'Auto'],
                  ['clamshell', 'Two-Part'],
                  ['open', 'One-Part Open'],
                ] as const}
              />
            </Field>
            <Field
              label="Opens Along"
              hint="The direction the mold pulls off the part. Auto tries every one and keeps the one that fills in the least of the shape."
            >
              <select
                value={options.pullDirection ?? 'auto'}
                onChange={(e) => set('pullDirection', e.target.value as MoldOptions['pullDirection'])}
                className={inputClass}
              >
                <option value="auto">Auto</option>
                <option value="+z">Top to bottom (Z)</option>
                <option value="+y">Front to back (Y)</option>
                <option value="+x">Side to side (X)</option>
                <option value="-z">Upside down (−Z)</option>
                <option value="-y">Back to front (−Y)</option>
                <option value="-x">Other side (−X)</option>
              </select>
            </Field>
            <Field
              label="Draft Direction"
              hint="Which way the draft leans the walls. Remove keeps the opening's size and takes the taper off the casting, so a thin wall gets thinner at the bottom. Add keeps the bottom's size and puts it on, widening the opening. Centre pivots each wall at mid-height."
            >
              <Segmented
                value={options.draftMode ?? 'remove'}
                onChange={(v) => set('draftMode', v)}
                options={[['remove', 'Remove'], ['add', 'Add'], ['centre', 'Centre']] as const}
                disabled={draftLocked || options.draftAngleDeg === 0}
              />
            </Field>

            <Field label="Block Shape" hint="Box is the part's bounding box plus the wall. Follow part traces the part's outline plus the wall, with the pins moved onto it: much less filament round a round part.">
              <Segmented
                value={options.blockShape ?? 'box'}
                onChange={(v) => set('blockShape', v)}
                options={[['box', 'Box'], ['fit', 'Follow part']] as const}
              />
            </Field>

            <div className="grid grid-cols-2 gap-3 min-w-0">
              <Field label="Wall Margin (mm)" hint="Perimeter flange width around the cast part." hintAlign="start">
                <NumberInput
                  min={4}
                  max={50}
                  step={1}
                  value={options.wallMarginMm}
                  onChange={(v) => set('wallMarginMm', v)}
                  className={inputClass}
                />
              </Field>
              <Field label="Base Floor (mm)" hint="Slab thickness behind the cavity floor/roof." hintAlign="end">
                <NumberInput
                  min={2}
                  max={30}
                  step={1}
                  value={options.baseThicknessMm}
                  onChange={(v) => set('baseThicknessMm', v)}
                  className={inputClass}
                />
              </Field>
            </div>

            <div className="grid grid-cols-2 gap-3 min-w-0">
              <Field label="Cavity Depth (mm)" hint="0 uses the scene's natural height. Set a value to scale total depth." hintAlign="start">
                <NumberInput
                  min={0}
                  /*
                   * This does not trim the mold, it *rescales the part in Z*
                   * — `moldExporter` divides it by the scene's own height to
                   * get a Z scale. A ceiling of 200 meant asking for 250 on a
                   * 250 mm scene silently squashed every Z dimension to 80%.
                   * No 200 mm limit exists anywhere in the exporter.
                   */
                  max={1000}
                  step={1}
                  value={options.cavityDepthMm}
                  onChange={(v) => set('cavityDepthMm', v)}
                  className={inputClass}
                />
              </Field>
            </div>

            <label className={`flex items-center gap-2 text-xs font-semibold ${options.dissolvableLiner ? 'opacity-50' : 'cursor-pointer'}`}>
              <input
                type="checkbox"
                checked={Boolean(options.allowUndercuts) || Boolean(options.dissolvableLiner)}
                disabled={Boolean(options.dissolvableLiner)}
                onChange={(e) => set('allowUndercuts', e.target.checked)}
                className="rounded border-slate-300 dark:border-slate-700 text-purple-600 focus:ring-purple-500"
              />
              Keep 3D Undercuts (Flexible / Silicone Mold)
            </label>

            {options.dissolvableLiner && moldType === 'clamshell' && (
              <HintAnchor hint="A tongue on the lid's shell and a groove in the cavity half's, round the liner, so resin stays out of the seam without tape.">
                <label className="flex items-center gap-2 text-xs font-semibold cursor-pointer">
                  <input
                    type="checkbox"
                    checked={options.sealRidge !== false}
                    onChange={(e) => set('sealRidge', e.target.checked)}
                    className="rounded border-slate-300 dark:border-slate-700 text-purple-600 focus:ring-purple-500"
                  />
                  Sealing Ridge
                </label>
              </HintAnchor>
            )}

            {options.dissolvableLiner && (
              <div className="grid grid-cols-2 gap-3 min-w-0">
                <Field label="Liner Skin (mm)" hint="Liner between the casting and the shell. 1.2 mm is three beads." hintAlign="end">
                  <NumberInput
                    min={0.8}
                    max={4}
                    step={0.1}
                    value={options.linerSkinMm ?? DEFAULT_LINER_SKIN_MM}
                    onChange={(v) => set('linerSkinMm', v)}
                    className={inputClass}
                  />
                </Field>
              </div>
            )}
          </div>

          {/* Registration Pins & Tolerances (Clamshell only) */}
          {moldType === 'clamshell' && (
            <div className={sectionClass}>
              <div className={sectionTitleClass}>Interlocking Registration Pins</div>
              <div className="grid grid-cols-3 gap-2 min-w-0">
                <Field label="Pin Dia (mm)" hint="Base diameter of tapered alignment cone." hintAlign="start">
                  <NumberInput
                    min={3}
                    max={20}
                    step={0.5}
                    value={options.pinDiameterMm}
                    onChange={(v) => set('pinDiameterMm', v)}
                    className={inputClass}
                  />
                </Field>
                <Field label="Height (mm)" hint="Pin height above parting plane." hintAlign="start">
                  <NumberInput
                    min={2}
                    max={15}
                    step={0.5}
                    value={options.pinHeightMm}
                    onChange={(v) => set('pinHeightMm', v)}
                    className={inputClass}
                  />
                </Field>
                <Field
                  label="Tolerance"
                  hint={
                    options.dissolvableLiner && options.linerConstruction === 'insert'
                      ? 'Clearance offset added to registration sockets and the holder-to-insert pocket for 3D printer fit.'
                      : 'Clearance offset added to female sockets for 3D printer fit.'
                  }
                  hintAlign="end"
                >
                  <NumberInput
                    min={0.1}
                    max={1.0}
                    step={0.05}
                    value={options.pinToleranceMm}
                    onChange={(v) => set('pinToleranceMm', v)}
                    className={inputClass}
                  />
                </Field>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Corner 1 is keyed with an asymmetric offset so the two halves cannot be assembled reversed.
              </p>
            </div>
          )}

          {/* Pour Sprue & Air Bleed Channels */}
          <div className={sectionClass}>
            <div className={sectionTitleClass}>Pouring & Vents</div>
            <div className="space-y-3 min-w-0">
              {moldType === 'clamshell' && (
                <>
                  <label className="flex items-center gap-2 text-xs font-semibold cursor-pointer">
                    <input
                      type="checkbox"
                      checked={options.includeSprue}
                      onChange={(e) => set('includeSprue', e.target.checked)}
                      className="rounded border-slate-300 dark:border-slate-700 text-purple-600 focus:ring-purple-500"
                    />
                    Include Pour Sprue
                  </label>

                  {options.includeSprue && (
                    <div className="grid grid-cols-2 gap-3 pl-6 min-w-0">
                      <Field
                        label="Fill From"
                        hint="Bottom: down the wall and into the lowest point, so the resin rises and pushes the air out. Top: straight down through the lid, for plaster, concrete and Jesmonite, which settle in a runner."
                        hintAlign="start"
                        className="col-span-2"
                      >
                        <select
                          value={options.sprueFeed ?? defaultSprueFeed(material)}
                          onChange={(e) => set('sprueFeed', e.target.value as 'bottom' | 'top')}
                          className={inputClass}
                        >
                          <option value="bottom">Bottom{defaultSprueFeed(material) === 'bottom' ? ' (recommended)' : ''}</option>
                          <option value="top">Top{defaultSprueFeed(material) === 'top' ? ' (recommended)' : ''}</option>
                        </select>
                      </Field>
                      <Field label="Funnel Dia (mm)" hint="The funnel's mouth on the lid's outside. It goes as deep as the lid allows." hintAlign="start">
                        <NumberInput
                          min={Math.max(4, Math.max(options.sprueBottomDiaMm, castMaterial(material).sprueNeckMm) * 2)}
                          max={40}
                          step={1}
                          value={Math.max(options.sprueTopDiaMm, Math.max(options.sprueBottomDiaMm, castMaterial(material).sprueNeckMm) * 2)}
                          onChange={(v) => set('sprueTopDiaMm', v)}
                          className={inputClass}
                        />
                      </Field>
                      <Field label="Neck Dia (mm)" hint={`Into the cavity. ${castMaterial(material).label} needs at least ${castMaterial(material).sprueNeckMm} mm, or air can't get out past it.`} hintAlign="end">
                        <NumberInput
                          min={castMaterial(material).sprueNeckMm}
                          max={20}
                          step={0.5}
                          value={Math.max(options.sprueBottomDiaMm, castMaterial(material).sprueNeckMm)}
                          onChange={(v) => set('sprueBottomDiaMm', v)}
                          className={inputClass}
                        />
                      </Field>
                    </div>
                  )}
                </>
              )}

              <label className="flex items-center gap-2 text-xs font-semibold cursor-pointer">
                <input
                  type="checkbox"
                  checked={options.includeVents}
                  onChange={(e) => set('includeVents', e.target.checked)}
                  className="rounded border-slate-300 dark:border-slate-700 text-purple-600 focus:ring-purple-500"
                />
                Include Air Riser Bleed Holes (Prevents Bubbles)
              </label>
              {options.includeVents && (
                <div className="pl-5 border-l-2 border-purple-200 dark:border-purple-900">
                  <Field label="Vent Dia (mm)" hint={`${castMaterial(material).label} needs at least ${ventBoreDiaMm(0, material)} mm for a bubble to rise through a printed hole.`} hintAlign="end">
                    <NumberInput
                      value={ventBoreDiaMm(options.ventDiaMm, material)}
                      min={ventBoreDiaMm(0, material)}
                      max={12}
                      step={0.1}
                      onChange={(v) => set('ventDiaMm', v)}
                      className={inputClass}
                    />
                  </Field>
                </div>
              )}

              {moldType === 'clamshell' && (
                <label className="flex items-center gap-2 text-xs font-semibold cursor-pointer">
                  <input
                    type="checkbox"
                    checked={options.includePryNotches}
                    onChange={(e) => set('includePryNotches', e.target.checked)}
                    className="rounded border-slate-300 dark:border-slate-700 text-purple-600 focus:ring-purple-500"
                  />
                  Include Side Demolding Pry Slots
                </label>
              )}
            </div>
          </div>
          </AdvancedBlock>
          <ChainResult title="Simulated: poured and taken out" lines={castLines} />
          {!options.dissolvableLiner && !result.liner && (
            <CastingGuide result={result} moldType={moldType} material={material} dissolvableLiner={false} />
          )}
        </div>
      </PanelBody>

      {/* Footer Actions */}
      <PanelFooter>
        <div className="text-xs text-slate-500 dark:text-slate-400">
          Export layout:{' '}
          <strong className="text-slate-700 dark:text-slate-200">
            {result.liner?.construction === 'insert'
              ? 'Holders & soluble inserts flat on Z=0 build plate'
              : moldType === 'open'
                ? hasClips ? 'Split open mold + 2 sliding clips on Z=0 build plate' : 'Single open mold flat on Z=0 build plate'
                : hasClips ? 'Both halves + 2 sliding clips on Z=0 build plate' : 'Both halves flat on Z=0 build plate'}
          </strong>
        </div>

        <div className="flex items-center gap-3">
          <button
            onClick={onClose}
            className="px-4 py-2 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors cursor-pointer"
          >
            Cancel
          </button>

          <AddSimulationButton
            disabled={!result.success || result.totalTriangles === 0 || isBusy || saving || castBusy}
            onSimulate={(placement) => void handleSimulateCast(placement)}
            progress={castBusy ? 0.5 : addCastToScene.progress}
            error={castError ?? addCastToScene.error}
            label="Simulate Cast"
          />

          <AddSimulationButton
            disabled={!result.success || result.totalTriangles === 0 || isBusy || saving}
            onSimulate={() => void handleAddToScene()}
            progress={addToScene.progress}
            error={addToScene.error}
            label="Add Mold"
            besideOnly
          />

          <button
            onClick={() =>
              void handleDownload(
                result.liner
                  ? `${downloadBaseStem}_${moldType === 'open' ? 'open' : 'plate'}_${pair.id}.3mf`
                  : `${downloadBaseStem}_${moldType === 'open' ? 'open' : 'plate'}.stl`
              )
            }
            disabled={!result.success || result.totalTriangles === 0 || isBusy || saving}
            className="flex items-center gap-2 px-5 py-2 text-xs font-semibold text-white bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 rounded-xl shadow-md hover:shadow-lg disabled:opacity-50 transition-all cursor-pointer"
          >
            <Download className="w-4 h-4" />
            <span>{result.liner ? (saving ? 'Encoding 3MF…' : 'Download 3MF') : saving ? 'Encoding STL…' : 'Download STL'}</span>
          </button>
        </div>
      </PanelFooter>
    </>
  );
};
