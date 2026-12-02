import React, { useMemo, useState } from 'react';
import { X, AlertCircle, Cpu, RefreshCw, Layers, Mountain } from 'lucide-react';
import type { SceneGraph } from '../types/scene';
import { rememberReliefOptions } from '../utils/lastReliefOptions';
import {
  APP_RELIEF_DEFAULTS,
  DEFAULT_RELIEF_OPTIONS,
  recommendReliefTooling,
} from '../utils/reliefCarveExporter';
import { runSettings } from '../utils/runSettings';
import { webSerialManager } from '../utils/webSerialManager';
import { canStartProgram } from '../utils/machineGates';
import { formatDuration } from '../utils/timeEstimate';
import { NumberInput } from '@physbox-io/ui';
import { useStore } from '../store/useStore';
import { AddSimulationButton, JobOverrides, JobPreflight, JobProgress, JobResumeBanner, JobTransport } from './MachineJobControls';
import { InlineJobPause } from './JobPauseModal';
import { MachineFaultBanner } from './MachineFaultBanner';
import { ToolpathView } from './ToolpathView';
import {
  inputClass, sectionClass, sectionTitleClass,
  Field, Advanced, Segmented, PassesField, RoughingPassFields, FinishingPassFields, BedLevellingFields, PreviewPlaceholder,
} from './CarveFields';
import { toolingOnly, useAutoTooling, useBedProbe, useCarveTooling } from './carveTooling';
import { MATERIALS } from '../utils/feedsAndSpeeds';
import { useExportJob } from '../utils/exportWorkerClient';
import { useEscapeToClose } from '../hooks/useEscapeToClose';
import { useAddSimulation } from '../hooks/useAddSimulation';
import { reliefSimulationTools } from '../utils/simulatedPart';
import type { SolidMachiningOptions } from '../utils/solidMachiningExporter';
import { ExportSubjectLine } from './ExportSubjectLine';

interface Props {
  /** What it works on: the selection, or the whole scene (shown under the title). */
  subjectLabel?: string;
  isOpen: boolean;
  onClose: () => void;
  scene: SceneGraph;
  /**
   * Opens solid machining on the same block and bits, for a model with an
   * undercut a relief can only leave solid. Relief stays a single face.
   */
  onMachineAsPart?: (seed: Partial<SolidMachiningOptions>) => void;
}

/** Where a relief starts: the model at its own size if it fits the stock. */
const RELIEF_START = { ...DEFAULT_RELIEF_OPTIONS, ...APP_RELIEF_DEFAULTS };

export const ExportReliefCarveModal: React.FC<Props> = ({ isOpen, onClose, scene, subjectLabel, onMachineAsPart }) => {
  useEscapeToClose(isOpen, onClose);
  const setMachineConfigOpen = useStore((s) => s.setMachineConfigOpen);

  /*
   * Stock is the workshop's, like the material beside it on the status bar.
   *
   * It used to be three numbers that reset to 150 x 150 x 18 every time this
   * dialog mounted, so the board was retyped per export and two exports from
   * one session could disagree about what they were cutting.
   *
   * `carveSettings` is the other half: a preset or a generator can say how the
   * thing it made is meant to be cut, and the store has already folded any
   * stock it named into the bench.
   */
  const stock = useStore((s) => s.stock);
  const carveSettings = useStore((s) => s.carveSettings);

  // The feeds are derated for the depth of the carve, which here is one of the
  // options rather than something measured off the part.
  const {
    options, setOptions, set, overrides, setOverrides, override, machineState, cuttingRateLimit,
    derived, effective, settled, pending, materialLabel, finishTool, roughTool, speedNote,
  } = useCarveTooling(
    isOpen,
    {
      ...RELIEF_START,
      ...carveSettings,
      stockWidthMm: stock.widthMm,
      stockDepthMm: stock.depthMm,
      stockThicknessMm: stock.thicknessMm,
    },
    (o) =>
      (o.cutThroughMm ?? 0) > 0 && !o.invertRelief
        ? o.stockThicknessMm + (o.cutThroughMm ?? 0)
        : Math.min(o.carveDepthMm, Math.max(0.1, o.stockThicknessMm - 1))
  );

  /*
   * Fold the bench's stock in during render rather than from an effect, so no
   * frame is ever drawn with a carve planned against the previous board. Same
   * reasoning as the material sync inside `useCarveTooling`.
   */
  const [syncedStock, setSyncedStock] = useState(stock);
  if (syncedStock !== stock) {
    setSyncedStock(stock);
    setOptions((prev) => ({
      ...prev,
      stockWidthMm: stock.widthMm,
      stockDepthMm: stock.depthMm,
      stockThicknessMm: stock.thicknessMm,
    }));
  }

  /*
   * The same for a scene that arrives carrying its own carve settings -- and
   * for one that arrives without, which has to take the last scene's back off.
   *
   * This dialog stays mounted between scenes, so whatever a generated board
   * asked for (a fixed 100% scale, no background cut, a cut right through the
   * stock) used to stay in force for the next model too. Each key the previous
   * scene set goes back to its default before the new scene's are laid on.
   * The stock is the bench's, not the scene's, and is left alone.
   */
  const [syncedCarve, setSyncedCarve] = useState(carveSettings);
  if (syncedCarve !== carveSettings) {
    const previous = syncedCarve;
    setSyncedCarve(carveSettings);
    setOptions((prev) => {
      const next: Record<string, unknown> = { ...prev };
      for (const key of Object.keys(previous ?? {})) {
        if (key.startsWith('stock')) continue;
        next[key] = (RELIEF_START as unknown as Record<string, unknown>)[key];
      }
      return { ...(next as typeof prev), ...(carveSettings ?? {}) };
    });
  }

  const bed = useBedProbe(() => set('applyMeshLeveling', true));
  const simulation = useAddSimulation();
  const { probedGrid } = bed;

  // Sampling the surface and dilating it by the cutter is a few hundred
  // milliseconds of solid work, and on a large relief at a fine stepover a good
  // deal more — enough to freeze the tab if it ran on the main thread. It runs
  // on a worker instead, and the modal keeps the last carve it finished on
  // screen while the next is on its way.
  const { result, busy, failure } = useExportJob(
    isOpen,
    (client) => {
      // Kept for the MCP relief export, so an agent plans the same job.
      rememberReliefOptions(settled);
      return client.run('relief', scene, {
        ...settled,
        // The connected machine's own acceleration and traverse limits, so the
        // run-time estimate sharpens from a guess into a measurement the moment
        // the USB lead goes in.
        motionProfile: machineState.motion,
        meshLevelGrid: probedGrid,
        applyMeshLeveling: settled.applyMeshLeveling && probedGrid !== null,
      });
    },
    [scene, settled, probedGrid, machineState.motion]
  );

  // Cut as modelled, asked for or chosen by Auto: the depth and plan scale are
  // the model's, so their fields only report.
  const asModelled =
    options.verticalScaleMode === 'model' ||
    (options.verticalScaleMode === 'auto' && result?.heightMode === 'model');

  // Tooling is a function of the carve, not of the model, so it is derived from
  // what the carve actually came out as — the relief's real depth and the plan
  // it landed on — rather than shipped alongside the mesh.
  const recommendTooling = () => {
    if (!result?.success) return null;
    // Tooling only. Feeds and speeds follow from it and are derived rather
    // than stored, so the ones this returns are dropped instead of being
    // written into state where they would sit shadowed and misleading.
    return toolingOnly(recommendReliefTooling({
      reliefDepthMm: result.reliefDepthMm,
      detailMm: result.detailMm,
      planWidthMm: result.carveBounds.maxX - result.carveBounds.minX,
      planDepthMm: result.carveBounds.maxY - result.carveBounds.minY,
      material: options.material,
      // What this spindle can be dialled to, from the controller when it said.
      spindle: machineState.motion.spindle,
      maxFeedMmMin: cuttingRateLimit,
    }));
  };
  const applyTooling = (patch: Partial<typeof options>) => {
    // Clearing the overrides is the point as much as the tooling is: a feed
    // typed for the old bit must not survive a change of bit.
    setOverrides({});
    setOptions((prev) => ({ ...prev, ...patch }));
  };
  // A scene whose carve settings name a bit has chosen it already.
  const sceneChoseTooling = !!carveSettings && ('finishingToolDiaMm' in carveSettings || 'roughingToolDiaMm' in carveSettings || 'finishingToolType' in carveSettings);
  const { suggest: applyRecommendedTooling } = useAutoTooling(
    result?.success ? result : null, busy, options, recommendTooling, applyTooling, sceneChoseTooling
  );

  // Pair ToolpathView's options with the result's own stock bounds (so the
  // wireframe never shifts off-center while a resize recalculates) and pass
  // the connected machine's motion profile instead of the default one.
  const previewOptions = useMemo(
    () =>
      result?.success
        ? {
            ...settled,
            stockWidthMm: result.bounds.maxX - result.bounds.minX,
            stockDepthMm: result.bounds.maxY - result.bounds.minY,
            stockThicknessMm: result.bounds.maxZ - result.bounds.minZ,
            motionProfile: machineState.motion,
          }
        : null,
    [settled, result, machineState.motion]
  );

  if (!isOpen) return null;

  const swaps = !!result?.toolChange;
  const preflight = {
    material: materialLabel,
    firstTool: settled.roughingEnabled ? roughTool : finishTool,
    secondTool: swaps ? finishTool : undefined,
    // Only worth saying when the number in the box is not the number the
    // material and the bit ask for, or when the recommendation itself had to
    // give something up.
    caveat: speedNote,
  };

  const canCarve = canStartProgram(machineState, { ready: !!result?.success, busy, pending, failure });

  const handleStartCarve = () => {
    if (!result?.gcode) return;
    void webSerialManager.runJob(result.gcode, {
      machine: 'cnc',
      name: 'Relief carve',
      estimatedSeconds: result.estimatedTimeSeconds,
      // The same preflight the operator is shown before pressing this, kept
      // for the archive: what it was cut from, with which bits, how hard.
      settings: runSettings({
        material: materialLabel,
        machine: 'cnc',
        tool: preflight.firstTool,
        secondTool: preflight.secondTool,
        spindleRpm: settled.spindleRpm,
        cutFeedrate: settled.finishingFeedrate,
        plungeRate: settled.finishingPlungeRate,
        depthMm: result.reliefDepthMm ?? settled.carveDepthMm,
      }),
    });
  };

  /**
   * Cuts the program shown out of a block of the stock and puts the result in
   * the scene. Offered only once the plan on screen is the plan for the
   * settings on screen, so the tools it simulates are the ones the program
   * was written for.
   */
  const handleSimulate = (placement: 'beside' | 'overlay') => {
    if (!result?.success || !result.stockTransform) return;
    void simulation.add({
      job: {
        gcode: result.gcode,
        widthMm: settled.stockWidthMm,
        depthMm: settled.stockDepthMm,
        thicknessMm: settled.stockThicknessMm,
        ...reliefSimulationTools(settled),
      },
      transform: result.stockTransform,
      kind: 'relief',
      label: 'Relief carve',
      placement,
      details: [
        settled.roughingEnabled ? `Roughing: ${roughTool}` : null,
        `Finishing: ${finishTool}`,
        `Estimated ${formatDuration(result.estimatedTimeSeconds)} on the machine`,
        settled.applyMeshLeveling && probedGrid ? 'Bed levelling applied, so the surface carries the probed bed' : null,
      ].filter((d): d is string => !!d),
    });
  };

  const handleFrameTrace = async () => {
    if (!result?.carveBounds) return;
    // A carve is always a router, and it frames at the same clearance height
    // the toolpath itself retracts to.
    // Out to the cutter's reach where the cut runs off the board edge, so the
    // trace shows whether the clamps are clear.
    await webSerialManager.frameJob(result.frameBounds ?? result.carveBounds, 0, {
      laserMode: false,
      safeZMm: options.safeZ,
    });
  };

  /**
   * Probes the bed across the carve's own footprint. A relief's finishing pass
   * can be a couple of tenths deep at its shallowest, so a bed half a millimetre
   * out of true is the difference between a surface and a scratch.
   */
  const handleProbeBed = () => {
    if (!result?.carveBounds) return;
    void bed.probe(result.carveBounds);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-2 sm:p-4 animate-in fade-in duration-200">
      <div role="dialog" aria-modal="true" aria-label="Carve 3D Relief on CNC" className="bg-white dark:bg-slate-900 rounded-xl shadow-2xl border border-slate-200 dark:border-slate-800 w-full max-w-7xl max-h-[95dvh] sm:max-h-[90dvh] flex flex-col overflow-hidden">

        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-4 sm:px-6 py-3 sm:py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50">
          <div className="flex items-center space-x-2.5 min-w-0">
            <div className="hidden sm:block p-2 bg-blue-500/10 text-blue-600 dark:text-blue-400 rounded-lg">
              <Mountain className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base sm:text-lg font-bold text-slate-800 dark:text-slate-100">
                Carve 3D Relief on CNC
              </h2>
              <ExportSubjectLine verb="Carving" label={subjectLabel} />
              <p className="hidden sm:block text-xs text-slate-500 dark:text-slate-400">
                Squash the model's height into the face of a block and cut it over WebSerial USB (GRBL / Marlin)
              </p>
            </div>
          </div>
          <button aria-label="Close" title="Close"
            onClick={onClose}
            className="flex-shrink-0 p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-200/50 dark:hover:bg-slate-700/50 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body: 2-column split on desktop (controls left, preview + diagnostics right) */}
        <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-y-auto lg:overflow-hidden">
          <div className="lg:w-[54%] lg:overflow-y-auto overflow-x-clip p-4 sm:p-5 space-y-4 lg:border-r border-slate-200 dark:border-slate-800">

          {/* Relief */}
          <div className={sectionClass}>
            <h3 className={sectionTitleClass}>Relief</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-4">
              {/* The stock is not shown here: it is the bench's, set once in the
                  status bar for every export. */}
              {/* Material is set once, in the status bar, and every export reads
                  it from there — it describes what is clamped on the bed rather
                  than anything about this carve. Named here anyway, because
                  every feed and speed below is derived from it and a number
                  whose origin is off-screen looks arbitrary. */}
              <Field
                className="lg:col-span-3"
                label="Material"
                hint="What is clamped on the bed, chosen in the status bar along the bottom of the window. Every feed and speed follows from it: surface speed over cutter diameter gives the spindle RPM, and chip-per-tooth times teeth times RPM gives the feed. 18,000 RPM is right for pine and ruinous for aluminium, and nothing about a mesh can tell the difference."
              >
                <div className={`${inputClass} flex items-center justify-between`}>
                  <span className="font-semibold">
                    {MATERIALS.find((m) => m.id === options.material)?.label ?? options.material}
                  </span>
                  <span className="text-[10px] text-slate-500">set in the status bar</span>
                </div>
              </Field>

              <Field
                className="lg:col-span-3"
                label="Height Scale"
                hint="True Size cuts the model exactly as modelled, 1:1 in every direction, as deep as it goes. Auto uses True Size when the model fits the stock and Fill when it does not. Fill stretches the model's height onto the relief depth. Proportional puts Z on the plan scale, times the exaggeration."
              >
                <Segmented
                  value={options.verticalScaleMode}
                  onChange={(v) => set('verticalScaleMode', v)}
                  options={[['auto', 'Auto'], ['model', 'True Size'], ['fill', 'Fill'], ['proportional', 'Proportional']] as const}
                />
              </Field>


              <Field
                label="Relief Depth (mm)"
                hint={asModelled
                  ? 'Taken from the model: its top down to the lowest point a cutter can reach from above.'
                  : "How deep the lowest point of the carve sits below the top face. The model's whole height is compressed into this."}
              >
                {asModelled ? (
                  <div className={`${inputClass} text-slate-500`}>
                    {result?.success ? `${result.reliefDepthMm.toFixed(1)} from model` : 'from model'}
                  </div>
                ) : (
                  <NumberInput
                    step={1} min={0.5} max={200}
                    value={options.carveDepthMm}
                    onChange={(v) => set('carveDepthMm', v)}
                    className={inputClass}
                  />
                )}
              </Field>

              {/* Background and Cut Through are a raised relief's: an intaglio
                  leaves the stock round its impression whole and is never cut
                  through, so they are not offered with it. */}
              {!options.invertRelief && (<>
              <Field
                className="lg:col-span-2"
                hintAlign="end"
                label="Background"
                hint="What happens to the stock the model does not cover. Carve takes it down to the floor so the model stands proud of a flat field; Leave keeps it at full height and only cuts where the model dips, which is far quicker. Auto leaves it for a model cut at true size and carves it otherwise."
              >
                <Segmented
                  value={options.backgroundMode}
                  onChange={(v) => set('backgroundMode', v)}
                  options={[['auto', 'Auto'], ['carve', 'Carve Away'], ['skip', 'Leave']] as const}
                />
              </Field>

              <Field
                className="lg:col-span-2"
                hintAlign="end"
                label="Cut Through"
                hint="Keep Base stops inside the stock under the deepest cut (at least 1 mm in Fill mode, or whatever stock remains in True Size). Through cuts the model's holes right through the stock and 0.3 mm into the spoilboard."
              >
                <Segmented
                  value={(options.cutThroughMm ?? 0) > 0 ? 'through' : 'leave'}
                  onChange={(v) => set('cutThroughMm', v === 'through' ? 0.3 : 0)}
                  options={[['leave', 'Keep Base'], ['through', 'Through']] as const}
                />
              </Field>

              {(options.cutThroughMm ?? 0) > 0 && (
                <>
                  <Field
                    label="Overcut (mm)"
                    hint="How far past the bottom of the stock the cutter cuts into the spoilboard to guarantee a clean break-through."
                  >
                    <NumberInput
                      step={0.1} min={0.1} max={5}
                      value={options.cutThroughMm ?? 0.3}
                      onChange={(v) => set('cutThroughMm', Math.max(0.1, v ?? 0.3))}
                      className={inputClass}
                    />
                  </Field>
                  <Field
                    hintAlign="end"
                    label="Holding Tabs"
                    hint="Bridges left across the slot wherever the cut would set a piece loose, so the cutter cannot throw it. Saw or chisel them off afterwards."
                  >
                    <Segmented
                      value={options.holdingTabs === false ? 'off' : 'on'}
                      onChange={(v) => set('holdingTabs', v === 'on')}
                      options={[['on', 'On'], ['off', 'Off']] as const}
                    />
                  </Field>
                  <Field
                    label="Tab Height (mm)"
                    hint="How thick each tab is, from the bottom of the stock up."
                  >
                    <NumberInput
                      step={0.5} min={0.2} max={20}
                      disabled={options.holdingTabs === false}
                      value={options.tabHeightMm ?? 2}
                      onChange={(v) => set('tabHeightMm', v)}
                      className={inputClass}
                    />
                  </Field>
                  <Field
                    label="Tab Width (mm)"
                    hint="How long each tab runs along the slot. The cutter leaves it a little longer than this, by its own radius at each end."
                  >
                    <NumberInput
                      step={1} min={0.5} max={50}
                      disabled={options.holdingTabs === false}
                      value={options.tabWidthMm ?? 6}
                      onChange={(v) => set('tabWidthMm', v)}
                      className={inputClass}
                    />
                  </Field>
                </>
              )}
              </>)}

              <Field
                className="lg:col-span-2"
                hintAlign="end"
                label="Relief Polarity"
                hint="Standard (Cameo) raises peaks toward the stock surface. Invert (Intaglio / Mold) carves peaks deepest into the block as negative cavities, for casting molds or sunken engravings."
              >
                <Segmented
                  value={options.invertRelief ? 'invert' : 'normal'}
                  onChange={(v) => set('invertRelief', v === 'invert')}
                  options={[['normal', 'Cameo (Raised)'], ['invert', 'Intaglio (Sunken)']] as const}
                />
              </Field>



              <Field
                className="lg:col-span-3"
                hintAlign="end"
                label="Fitted Size"
                hint="The footprint the carve actually occupies on the stock."
              >
                <div className="px-3 py-1.5 text-xs font-mono text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg">
                  {result?.success
                    ? `${(result.carveBounds.maxX - result.carveBounds.minX).toFixed(1)} × ` +
                      `${(result.carveBounds.maxY - result.carveBounds.minY).toFixed(1)} mm ` +
                      `at ${(result.scaleFactor * 100).toFixed(0)}%`
                    : busy || pending
                      ? 'Computing…'
                      : '—'}
                </div>
              </Field>
            </div>
            <Advanced>
              <Field
                label="Exaggeration (×)"
                hint="How much the height is stretched relative to the plan when using Model Proportions. 1 is the model's own shape. Terrain wants more than that, since real mountains over a map-sized plan are a flat board."
              >
                <NumberInput
                  step={0.5} min={0.01} max={100}
                  value={options.verticalExaggeration}
                  onChange={(v) => set('verticalExaggeration', v)}
                  className={inputClass}
                  disabled={options.verticalScaleMode !== 'proportional'}
                />
              </Field>
              <Field
                className="lg:col-span-2"
                label="Plan Scale"
                hint="Fit to Stock sizes the model to the block. Actual Size cuts it at its modelled size, millimetre for millimetre, and crops anything hanging over the edge. To cut it at another size, resize it in the scene."
              >
                <Segmented
                  value={options.fitMode}
                  onChange={(v) => set('fitMode', v)}
                  options={[['fit', 'Fit to Stock'], ['manual', 'Actual Size']] as const}
                  disabled={asModelled}
                />
              </Field>
            </Advanced>
          </div>

          <PassesField options={options} set={set} />

          <RoughingPassFields
            options={options}
            effective={effective}
            derived={derived}
            overrides={overrides}
            set={set}
            override={override}
            materialLabel={materialLabel}
            bitePercent={result?.success ? result.roughingBitePercent : null}
          />

          <FinishingPassFields
            options={options}
            effective={effective}
            derived={derived}
            overrides={overrides}
            set={set}
            override={override}
            materialLabel={materialLabel}
            speedNote={speedNote}
            passCount={result?.success ? result.finishingRasterLines : null}
            onSuggestTooling={applyRecommendedTooling}
            canSuggest={!!result?.success}
          />


          <BedLevellingFields
            {...bed}
            onProbe={handleProbeBed}
            canProbe={!!result?.success}
            connected={machineState.connected}
            applyMeshLeveling={options.applyMeshLeveling}
            setApplyMeshLeveling={(on) => set('applyMeshLeveling', on)}
          />
          </div>

          {/* Right column: errors, warnings, 3D toolpath preview, and machine status */}
          <div className="lg:w-[46%] lg:overflow-y-auto overflow-x-clip p-4 sm:p-5 space-y-4 bg-slate-50/50 dark:bg-slate-950/30">

          {((result && !result.success) || failure) && (
            <div className="p-4 rounded-xl bg-red-500/10 border border-red-500/40 flex items-start space-x-2 text-xs text-red-700 dark:text-red-300">
              <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
              <span className="leading-relaxed">{failure ?? (result && !result.success ? result.error : '')}</span>
            </div>
          )}

          {result && result.warnings.length > 0 && (
            <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/40 space-y-1.5">
              {result.warnings.map((w, i) => (
                <div key={i} className="flex items-start space-x-2 text-xs text-amber-800 dark:text-amber-300">
                  <AlertCircle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
                  <span className="leading-relaxed">{w}</span>
                </div>
              ))}
              {result.success && result.undercut && result.heightMode === 'model' && onMachineAsPart && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => onMachineAsPart({
                      setups: 'auto',
                      stockWidthMm: settled.stockWidthMm,
                      stockDepthMm: settled.stockDepthMm,
                      stockThicknessMm: settled.stockThicknessMm,
                      material: settled.material,
                      roughingEnabled: settled.roughingEnabled,
                      roughingToolDiaMm: settled.roughingToolDiaMm,
                      finishingToolType: settled.finishingToolType,
                      finishingToolDiaMm: settled.finishingToolDiaMm,
                      toolStickoutMm: settled.toolStickoutMm,
                      holderDiaMm: settled.holderDiaMm,
                    })}
                    className="py-1 px-2.5 rounded-lg text-xs font-bold bg-blue-500 hover:bg-blue-600 text-slate-950 cursor-pointer"
                  >
                    Machine as a part instead
                  </button>
                  <span className="text-[11px] text-amber-800 dark:text-amber-300">
                    Solid machining turns the block onto the faces that can reach under the overhang, and shows you each setup.
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Toolpath preview */}
          {result?.success && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600 dark:text-slate-400">
                <span className="flex items-center space-x-1.5 font-medium">
                  <Layers className="w-4 h-4 text-blue-500" />
                  <span>{result.finishingRasterLines} finishing passes</span>
                </span>
                <span>{result.roughingPassCount} roughing layers</span>
                <span className="font-mono bg-slate-200 dark:bg-slate-800 px-2 py-0.5 rounded text-[10px] uppercase font-bold text-blue-600 dark:text-blue-400">
                  Est. Time: {formatDuration(result.estimatedTimeSeconds)}
                  ({Math.round(result.totalCutDistanceMm).toLocaleString()} mm cut)
                </span>
                {result.roughingTimeSeconds > 0 && (
                  // The split, because a roughing pass that leaves the work to
                  // the finishing tool shows up here before it shows at the machine.
                  <span title="How the time divides between the roughing and finishing passes">
                    Roughing {formatDuration(result.roughingTimeSeconds)}, finishing{' '}
                    {formatDuration(Math.max(0, result.estimatedTimeSeconds - result.roughingTimeSeconds))}
                  </span>
                )}
                {result.toolChange && (
                  <span className="text-amber-600 dark:text-amber-400 font-medium">
                    Pauses for a tool change between passes
                  </span>
                )}
                {(busy || pending) && <span className="text-slate-400 italic">recalculating…</span>}
              </div>

              {previewOptions && (
                <ToolpathView
                  result={result}
                  options={previewOptions}
                  machineState={machineState}
                  isLiveJob={webSerialManager.matchesRunningGcode(result.gcode)}
                />
              )}

              <div className="flex items-center space-x-4 text-[11px] text-slate-500 dark:text-slate-400">
                <span>Right-drag orbits, middle-drag pans, scroll zooms, the same as the scene view. The wireframe box is the stock.</span>
              </div>
            </div>
          )}

          {/* Nothing has come back yet (an unsuccessful result shows the error
              card instead): keep the box on screen with a note rather than
              collapsing the dialog until the first carve arrives. */}
          {!result && !failure && (
            <PreviewPlaceholder label="Calculating the carve…" />
          )}

          {/* What this job needs of the machine.
              Connecting, homing and zeroing are the machine's business rather
              than this carve's, and live in the setup dialog off the status
              bar. What is left here is what cannot be answered without the
              job: which cutters it wants, and whether its outline lands on the
              stock. */}

          <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-white space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center space-x-3">
                <Cpu className="w-5 h-5 text-blue-400" />
                <div>
                  <h3 className="text-sm font-bold flex items-center space-x-2">
                    <span>Machine</span>
                    <span className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase ${
                      machineState.status === 'RUNNING' ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40' :
                      machineState.status.startsWith('PAUSED') ? 'bg-amber-500/20 text-amber-400 border border-amber-500/40 animate-pulse' :
                      machineState.connected ? 'bg-blue-500/20 text-blue-600 dark:text-blue-400 border border-blue-500/40' : 'bg-slate-200 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
                    }`}>
                      {machineState.status}
                    </span>
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    {machineState.connected
                      ? `Connected via USB serial (${machineState.portName})`
                      : 'Not connected. Open Machine Setup to connect, home and zero.'}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  onClick={handleFrameTrace}
                  disabled={!result?.success || !machineState.connected}
                  title="Trace the carve's outline so you can check it lands on the stock"
                  className="py-1.5 px-2 bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 disabled:opacity-40 text-slate-700 dark:text-slate-200 text-xs font-semibold rounded-lg flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5 text-blue-400" />
                  <span>Frame Job</span>
                </button>
                <button
                  onClick={() => setMachineConfigOpen(true)}
                  className="px-3 py-1.5 rounded-lg text-xs font-bold bg-blue-500 hover:bg-blue-600 text-slate-950 flex items-center gap-1.5 cursor-pointer"
                >
                  <Cpu className="w-3.5 h-3.5" />
                  <span>Machine Setup</span>
                </button>
              </div>
            </div>

            <MachineFaultBanner machineState={machineState} />

            {/* The pause prompt belongs with the machine, not a scroll above
                it: a carve stopped for its tool change said so in one place and
                offered the way out of it in another. */}
            <InlineJobPause machineState={machineState} resumeLabel="Resume Carve (Cycle Start)" />

            {/* A relief is the longest job this app produces and the one that
                hurts most to restart from scratch. */}
            <JobResumeBanner machineState={machineState} />

            {/* Takes over from the preflight checklist the moment the job
                starts: this modal covers the status bar's progress readout, so
                without it a running carve reports nothing at all. */}
            <JobProgress machineState={machineState} />
            <JobOverrides machineState={machineState} />

            <JobPreflight
              machineState={machineState}
              tool={preflight.firstTool}
              secondTool={preflight.secondTool}
              rpm={settled.spindleRpm}
              material={preflight.material}
              origin="the near-left corner of the stock's top face"
              caveat={
                result?.finishingZOffsetMm && Math.abs(result.finishingZOffsetMm) >= 0.01
                  ? [
                      preflight.caveat,
                      `At the T2 M6 tool change, re-zero Z on the roughed shelf where the spindle parks (${Math.abs(result.finishingZOffsetMm).toFixed(2)} mm below original Z0).`,
                    ]
                      .filter(Boolean)
                      .join(' ')
                  : preflight.caveat
              }
              extent={result?.bounds}
            />
          </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-4 sm:px-6 py-3 sm:py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50">
          <div className="hidden lg:block text-xs text-slate-500 dark:text-slate-400">
            Zero the machine on the near-left corner of the stock's top face, then carve.
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 sm:gap-3 sm:ml-auto">
            <button
              onClick={onClose}
              className="px-4 py-2 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg transition-colors"
            >
              Close
            </button>

            <AddSimulationButton
              disabled={!result?.success || busy || pending}
              onSimulate={handleSimulate}
              progress={simulation.progress}
              error={simulation.error}
            />

            {machineState.connected ? (
              <JobTransport
                machineState={machineState}
                canStart={canCarve}
                onStart={handleStartCarve}
                startLabel="Start Carving"
              />
            ) : (
              /* Opens the shared setup rather than connecting here: which wire
                 to use — the USB cable or a Tekno Box over WiFi — is a choice
                 that lives there, and a button that silently picked USB would
                 be wrong for half the benches. */
              <button
                onClick={() => setMachineConfigOpen(true)}
                className="flex items-center space-x-2 whitespace-nowrap px-4 py-2 bg-blue-500 hover:bg-blue-600 text-slate-950 font-bold text-xs rounded-lg shadow-sm transition-all cursor-pointer"
              >
                <Cpu className="w-4 h-4" />
                <span>Connect CNC to Carve</span>
              </button>
            )}
          </div>
        </div>

      </div>
    </div>
  );
};
