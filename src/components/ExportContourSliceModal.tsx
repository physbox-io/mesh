import React, { useState, useMemo, useEffect } from 'react';
import {
  X, Download, ExternalLink, AlertCircle, Layers, Mountain, Cpu, RefreshCw, Info, ChevronRight,
} from 'lucide-react';
import type { SceneGraph } from '../types/scene';
import { type ContourSliceOptions, type ContourSliceResult } from '../utils/contourSliceExporter';
import { canStartSheetJob, layoutCutOutset, layoutKerf, layoutMargin, routerStepdownMm } from '../utils/sheetCutRecipe';
import { useLaserPowers } from '../hooks/useLaserPowers';
import { useExportJob } from '../utils/exportWorkerClient';
import { DEFAULT_GCODE_OPTIONS } from '../utils/gcodeExporter';
import { runSettings } from '../utils/runSettings';
import { webSerialManager, type MachineState } from '../utils/webSerialManager';
import { type ProbeGrid } from '../utils/meshLeveler';
import { NumberInput } from '@physbox-io/ui';
import { useStore } from '../store/useStore';
import { useSettled } from '../hooks/useSettled';
import { AddSimulationButton, JobOverrides, JobPreflight, JobProgress, JobResumeBanner, JobTransport } from './MachineJobControls';
import { InlineJobPause } from './JobPauseModal';
import { MachineFaultBanner } from './MachineFaultBanner';
import { formatDuration } from '../utils/timeEstimate';
import {
  MATERIALS,
  describeSpeedRecommendation,
  materialSpec,
  recommendSpeeds,
} from '../utils/feedsAndSpeeds';
import { useEscapeToClose } from '../hooks/useEscapeToClose';
import { HintAnchor } from './ExportFields';
import { RackToolPicker } from './RackToolPicker';
import { useAddSimulation } from '../hooks/useAddSimulation';
import { contourSheetParts } from '../utils/sheetSimulation';
import { ExportSubjectLine } from './ExportSubjectLine';
import { buildEtchHandoffUrl, openInEtch } from '../utils/etchHandoff';
import {
  buildContourSvgLayout,
  deriveSvgLiveState,
  parseSheetGcodeProgram,
} from '../utils/svgLiveOverlay';
import { StaticSvgLayer, SvgLiveHud, SvgLiveOverlay } from './SvgLiveOverlay';

interface ExportContourSliceModalProps {
  /** What it works on: the selection, or the whole scene (shown under the title). */
  subjectLabel?: string;
  isOpen: boolean;
  onClose: () => void;
  scene: SceneGraph;
  /** Opens the app's zeroing walkthrough from the machine panel. */
}

const inputClass =
  'w-full px-3 py-1.5 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg ' +
  'text-xs font-mono text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-emerald-500 focus:outline-none disabled:opacity-40';

const labelClass = 'text-xs font-semibold text-slate-600 dark:text-slate-300';

const sectionClass =
  'p-4 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800 space-y-4';

const sectionTitleClass =
  'text-[11px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500';

function HintIcon() {
  return (
    <Info
      className="w-3.5 h-3.5 flex-shrink-0 text-slate-400 hover:text-emerald-500 cursor-help"
      tabIndex={0}
      aria-label="What is this?"
    />
  );
}

function Field({
  label, hint, hintAlign = 'start', className, children,
}: {
  label: string;
  hint: string;
  hintAlign?: 'start' | 'end';
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`flex flex-col min-w-0 ${className ?? ''}`}>
      {/* Portalled, not absolutely positioned: the dialog body scrolls, and a
          scroll container clips its positioned descendants, which cut the
          hints on the right-hand fields off at the dialog's edge. */}
      <HintAnchor hint={hint} align={hintAlign} className="flex items-center space-x-1 mb-1.5">
        <label className={labelClass}>{label}</label>
        <HintIcon />
      </HintAnchor>
      <div className="mt-auto">{children}</div>
    </div>
  );
}

/**
 * Collapsed tail of a section, holding the controls whose defaults are already
 * right for most jobs. The point is that a first-time user can read a section
 * top to bottom without meeting kerf compensation or GRBL's `$30`.
 */
function Advanced({ label = 'Advanced', children }: { label?: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="pt-3 border-t border-slate-200 dark:border-slate-800">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex items-center space-x-1 text-[11px] font-bold uppercase tracking-wider text-slate-400
                   dark:text-slate-500 hover:text-emerald-600 dark:hover:text-emerald-400 cursor-pointer transition-colors"
      >
        <ChevronRight className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-90' : ''}`} />
        <span>{label}</span>
      </button>
      {open && (
        <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-4">{children}</div>
      )}
    </div>
  );
}

/**
 * A two- or three-way switch that fits the column it is put in.
 *
 * `min-w-0` and `truncate` rather than `whitespace-nowrap`: a flex child will
 * not shrink below its content's width unless it is told it may, so a label a
 * few characters too long for its grid cell used to push the whole control out
 * past the field beside it. Now it ellipsizes instead, and the `title` keeps
 * the full text reachable.
 *
 * That is the backstop, not the plan — a label people have to hover to read is
 * a label that is too long. Keep them short enough that the ellipsis never
 * appears at the widths these grids actually use.
 */
function Segmented<T extends string>({
  value, options, onChange,
}: { value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void }) {
  return (
    <div className="flex bg-slate-200 dark:bg-slate-700/60 p-0.5 rounded-lg">
      {options.map(([v, label]) => (
        <button
          key={v}
          type="button"
          onClick={() => onChange(v)}
          title={label}
          className={`flex-1 min-w-0 py-1 px-2 rounded-md text-xs font-medium transition-all truncate ${
            value === v
              ? 'bg-white dark:bg-slate-800 text-emerald-600 dark:text-emerald-400 shadow-sm'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export const ExportContourSliceModal: React.FC<ExportContourSliceModalProps> = ({
  isOpen,
  onClose,
  scene,
  subjectLabel,
  }) => {
  useEscapeToClose(isOpen, onClose);
  /*
   * The sheet is the bench's stock: its thickness is the slice pitch and its
   * width and depth are one sheet's cutting area. These used to be local (3 mm,
   * 600 x 400), so stock set in the status bar never reached this dialog.
   * Set in the status bar, not here.
   */
  const stock = useStore((s) => s.stock);
  const materialThicknessMm = stock.thicknessMm;
  const sheetWidthMm = stock.widthMm;
  const sheetHeightMm = stock.depthMm;
  const [layerOverride, setLayerOverride] = useState('');
  const [slicePosition, setSlicePosition] = useState<ContourSliceOptions['slicePosition']>('middle');
  const [kerfMm, setKerfMm] = useState(0.15);
  const [pinCount, setPinCount] = useState(2);
  const [pinDiameterOverrideMm, setPinDiameterOverrideMm] = useState<number | null>(null);
  const [probeState, setProbeState] = useState<{ scene: SceneGraph; key: string; grid: ProbeGrid; datumEpoch: number } | null>(null);
  const [isProbing, setIsProbing] = useState(false);
  const [autoScale, setAutoScale] = useState<boolean>(false);
  const [maxSheets, setMaxSheets] = useState<number>(2);
  const [customScalePct, setCustomScalePct] = useState<number>(100);
  const [annotations, setAnnotations] = useState<'all' | 'sheets' | 'none'>('all');
  const [preview, setPreview] = useState<'sheets' | 'map'>('sheets');

  // G-Code & WebSerial States
  /*
   * The machine and the material describe the bench, not this export, so they
   * are chosen once in the status bar and read from the store here. They used
   * to be local state in each modal, which let a laser cut and a contour slice
   * of the same scene disagree about what they were being cut on.
   */
  /*
   * A printer on the bench does not change what this export is.
   *
   * The G-code is still written for whatever would cut it, so FDM reads as a
   * router here — depth passes, a spindle, corner relief. What changes is that
   * the machine section is not the answer for this operator — which is said
   * where the machine is chosen, not here.
   */
  const machineTarget = useStore((s) => s.machineTarget);
  const machineMode: 'laser' | 'cnc' = machineTarget === 'laser' ? 'laser' : 'cnc';
  const material = useStore((s) => s.material);
  const materialLabel = MATERIALS.find((m) => m.id === material)?.label ?? material;
  const setMachineConfigOpen = useStore((s) => s.setMachineConfigOpen);
  /** What is on the bed. Routing feeds and spindle speed both come from it. */
  /**
   * Spindle speed, or null to take the one the material and the bit imply.
   *
   * Null by default because this is not a number a beginner should have to
   * produce: it is surface speed over cutter diameter, and getting it wrong
   * burns the work. Someone who wants to override it can, under Advanced.
   */
  const [spindleRpmOverride, setSpindleRpmOverride] = useState<number | null>(null);
  /**
   * Cutting feed, or null to take the one the material and the bit imply.
   *
   * Null by default in routing mode for the same reason the spindle speed is:
   * feed is chip-per-tooth times teeth times RPM, and a beginner asked to pick
   * one in a box will pick the number that was already there. The laser keeps a
   * plain default, since a beam has no chipload.
   */
  const [cutFeedrateOverride, setCutFeedrateOverride] = useState<number | null>(null);
  /** Cutter diameter, for the feeds-and-speeds arithmetic in routing mode. */
  const [bitDiameterMm, setBitDiameterMm] = useState<number>(3.175);
  // On a CNC router, default the alignment dowel to at least the fitted end mill
  // diameter (e.g. 3.175 mm = 1/8") unless the user explicitly overrides it, so
  // dowel bores are never dropped out of the box for being narrower than the bit.
  const pinDiameterMm =
    pinDiameterOverrideMm ?? (machineMode === 'cnc' ? Math.max(3.0, bitDiameterMm) : 3.0);
  const [laserPasses, setLaserPasses] = useState<number>(1);
  const [attachments, setAttachments] = useState<boolean>(DEFAULT_GCODE_OPTIONS.attachmentsEnabled);
  const [attachmentWidthMm, setAttachmentWidthMm] = useState<number>(DEFAULT_GCODE_OPTIONS.attachmentWidthMm);
  const [attachmentSpacingMm, setAttachmentSpacingMm] = useState<number>(DEFAULT_GCODE_OPTIONS.attachmentSpacingMm);
  const [attachmentHeightMm, setAttachmentHeightMm] = useState<number>(DEFAULT_GCODE_OPTIONS.attachmentHeightMm);
  const [machineState, setMachineState] = useState<MachineState>(webSerialManager.getState());
  const { laserMaxPower, laserPower, pickLaserMaxPower, setLaserPower } = useLaserPowers(machineMode, machineState);

  /**
   * What to run the spindle and the feed at, from the material and the cutter.
   *
   * The machine's own `$30`/`$31` bound it when a controller is connected — a
   * recommendation of 24,000 RPM is no use to someone whose spindle tops out at
   * 12,000, and the feed has to come down with it.
   */
  const speeds = useMemo(
    () =>
      recommendSpeeds({
        diameterMm: bitDiameterMm,
        flutes: 2,
        material,
        spindle: machineState.motion.spindle,
        // A cut is a two-axis move, so the slower of X and Y governs it.
        maxFeedMmMin: Math.min(machineState.motion.maxRate.x, machineState.motion.maxRate.y),
      }),
    [bitDiameterMm, material, machineState.motion.spindle, machineState.motion.maxRate]
  );

  const spindleRpm = spindleRpmOverride ?? speeds.rpm;
  const cutFeedrate =
    cutFeedrateOverride ?? (machineMode === 'cnc' ? speeds.feedMmMin : 1200);

  useEffect(() => {
    if (!isOpen) return;
    const unsub = webSerialManager.addListener(setMachineState);
    return () => unsub();
  }, [isOpen]);

  /*
   * Slicing the whole model and laying the layers out is main-thread work, and
   * every keystroke in a field below used to ask for it again: typing "12" into
   * the thickness box sliced once at 1 mm and then again at 12, and the first
   * slice was for a number nobody meant. The fields are collected here and held
   * still until the typing stops; `slicePending` is what the preview says while
   * the wait is on, so an out-of-date drawing never reads as a finished one.
   */
  // Only a laser is sent a kerf (sheetCutRecipe), as the MCP simulation is.
  const slicedKerfMm = layoutKerf(machineMode, kerfMm);
  const marginM = layoutMargin(machineMode, bitDiameterMm / 1000);
  const cutOutsetM = layoutCutOutset(machineMode, bitDiameterMm / 1000);
  const liveSliceFields = useMemo(() => ({
    materialThicknessMm, layerOverride, slicePosition, kerfMm: slicedKerfMm, pinCount, pinDiameterMm,
    sheetWidthMm, sheetHeightMm, customScalePct, autoScale, maxSheets, annotations, marginM, cutOutsetM,
  }), [materialThicknessMm, layerOverride, slicePosition, slicedKerfMm, pinCount, pinDiameterMm,
      sheetWidthMm, sheetHeightMm, customScalePct, autoScale, maxSheets, annotations, marginM, cutOutsetM]);
  const probeParamsKey = useMemo(
    () => JSON.stringify([liveSliceFields, machineMode, bitDiameterMm]),
    [liveSliceFields, machineMode, bitDiameterMm],
  );
  const probedGrid =
    // A re-zero moves every point of it, as a change of stock does.
    probeState && probeState.scene === scene && probeState.key === probeParamsKey &&
    probeState.datumEpoch === machineState.datumEpoch
      ? probeState.grid
      : null;
  const sliceFields = useSettled(liveSliceFields, 250);
  // Slicing a big model takes long enough to freeze the tab, so it runs on the
  // export worker; the drawing on screen stays up, dimmed, until the new one lands.
  const sliceJob = useExportJob(isOpen, (client) => {
    const f = sliceFields;
    const override = parseInt(f.layerOverride, 10);
    return client.run('contour', scene, {
      materialThickness: f.materialThicknessMm / 1000,
      sliceCount: Number.isFinite(override) && override > 0 ? override : null,
      slicePosition: f.slicePosition,
      kerf: f.kerfMm / 1000,
      pinHoles: f.pinCount > 0,
      pinCount: f.pinCount,
      pinDiameter: f.pinDiameterMm / 1000,
      sheetWidth: Math.max(0.05, f.sheetWidthMm / 1000),
      sheetHeight: Math.max(0.05, f.sheetHeightMm / 1000),
      margin: f.marginM,
      cutOutset: f.cutOutsetM,
      scaleFactor: f.customScalePct / 100,
      autoScale: f.autoScale,
      maxSheets: f.autoScale ? f.maxSheets : 0,
      includeLabels: f.annotations === 'all',
      includeSheetOutline: f.annotations !== 'none',
    });
  }, [scene, sliceFields]);
  // Memoised so a failure is one object, not a new one per render that would
  // re-run the G-code and preview memos below every time.
  const exportResult = useMemo<ContourSliceResult | null>(
    () => (sliceJob.failure ? { success: false, error: sliceJob.failure } : sliceJob.result),
    [sliceJob.failure, sliceJob.result],
  );
  const slicePending = sliceFields !== liveSliceFields || sliceJob.busy;
  const simulation = useAddSimulation();

  // Compute G-Code output result
  const liveGcodeFields = useMemo(() => ({
    machineMode, cutFeedrate, spindleRpm, laserPower, laserMaxPower, laserPasses,
    materialThicknessMm, attachments, attachmentWidthMm, attachmentSpacingMm,
    attachmentHeightMm, bitDiameterMm,
  }), [machineMode, cutFeedrate, spindleRpm, laserPower, laserMaxPower, laserPasses,
      materialThicknessMm, attachments, attachmentWidthMm, attachmentSpacingMm,
      attachmentHeightMm, bitDiameterMm]);
  const gcodeFields = useSettled(liveGcodeFields, 250);

  const gcodeJob = useExportJob(isOpen, (client) => {
    if (!exportResult?.success || !exportResult.layers) return null;
    const f = gcodeFields;
    // Strip heavy svg/mapSvg strings before posting layers to the worker.
    const slimResult: ContourSliceResult = {
      ...exportResult,
      svg: undefined,
      mapSvg: undefined,
    };
    return client.run('contourGcode', scene, {
      sliceResult: slimResult,
      gcodeOptions: {
        ...DEFAULT_GCODE_OPTIONS,
        machineMode: f.machineMode,
        cutFeedrate: f.cutFeedrate,
        spindleRpm: f.spindleRpm,
        motionProfile: machineState.motion,
        laserPower: f.laserPower,
        laserMaxPower: f.laserMaxPower,
        laserPasses: f.laserPasses,
        cutDepthZ: f.materialThicknessMm,
        zStepdown: routerStepdownMm(f.materialThicknessMm, f.bitDiameterMm),
        attachmentsEnabled: f.attachments,
        attachmentWidthMm: f.attachmentWidthMm,
        attachmentSpacingMm: f.attachmentSpacingMm,
        attachmentHeightMm: f.attachmentHeightMm,
        bitDiameterMm: f.bitDiameterMm,
      },
      probedGrid,
    });
  }, [exportResult, gcodeFields, machineState.motion, probedGrid, scene]);
  const gcodeResult = exportResult?.success && exportResult.layers ? gcodeJob.result : null;
  const failure = exportResult?.success ? (gcodeResult?.error ?? gcodeJob.failure) : exportResult?.error;

  const previewSvg = useMemo(() => {
    if (!exportResult?.success) return '';
    if (preview === 'map') return exportResult.mapSvg || '';
    return (exportResult.svg || '')
      .replace(/<svg width="[^"]*" height="[^"]*"/, '<svg width="100%"')
      .replace(/stroke-width="0.2"/g, 'stroke-width="0.9"');
  }, [exportResult, preview]);

  const svgLayout = useMemo(
    () =>
      buildContourSvgLayout(
        exportResult,
        sliceFields.sheetWidthMm,
        sliceFields.sheetHeightMm,
        machineMode,
        bitDiameterMm,
      ),
    [exportResult, sliceFields.sheetWidthMm, sliceFields.sheetHeightMm, machineMode, bitDiameterMm],
  );

  const parsedGcode = useMemo(
    () => parseSheetGcodeProgram(gcodeResult?.gcode, svgLayout),
    [gcodeResult?.gcode, svgLayout],
  );

  const isLiveJob = webSerialManager.matchesRunningGcode(gcodeResult?.gcode);
  const liveOverlayState = useMemo(
    () =>
      deriveSvgLiveState({
        machineState,
        machineMode,
        isLiveJob,
        layout: svgLayout,
        program: parsedGcode,
        viewMode: preview,
        bitDiameterMm: machineMode === 'cnc' ? bitDiameterMm : undefined,
      }),
    [machineState, machineMode, isLiveJob, svgLayout, parsedGcode, preview, bitDiameterMm],
  );

  // Why the last hand-over to Etch did not happen (handleOpenInEtch), before the early return.
  const [etchError, setEtchError] = useState<string | null>(null);
  if (!isOpen) return null;

  /** The layers as cut, stacked back up into the model they were sliced from. */
  const handleSimulate = (placement: 'beside' | 'overlay') => {
    if (!exportResult?.success || !exportResult.layers?.length || !exportResult.stockTransform) return;
    const thickness = sliceFields.materialThicknessMm;
    const routerRadiusMm = machineMode === 'cnc' ? (gcodeResult?.compensationMm ?? bitDiameterMm / 2) : 0;
    void simulation.add({
      sheets: { parts: contourSheetParts(exportResult.layers, thickness), routerRadiusMm },
      transform: exportResult.stockTransform,
      kind: 'contour',
      label: 'Contour stack',
      placement,
      details: [
        `${exportResult.layers.length} layers of ${thickness} mm stock`,
        machineMode === 'cnc' ? `${bitDiameterMm} mm bit` : null,
      ].filter((d): d is string => !!d),
    });
  };

  // Opens the slices in Etch, the 2D end of the same bench, at the stock
  // thickness: the SVG and Unfold dialogs had this, Contour did not.
  const handleOpenInEtch = async () => {
    if (!exportResult?.success || !exportResult.svg) return;
    setEtchError(null);
    const svg = exportResult.svg;
    try {
      const sheetCount = Math.max(1, exportResult.sheetCount ?? 1);
      await openInEtch(() =>
        buildEtchHandoffUrl({
          svg,
          name: `${subjectLabel ?? 'Contour'} slices`,
          thicknessMm: materialThicknessMm,
          material,
          machine: machineMode,
          sheets: Array.from({ length: sheetCount }, () => ({
            widthMm: sliceFields.sheetWidthMm,
            heightMm: sliceFields.sheetHeightMm,
            thicknessMm: materialThicknessMm,
          })),
        })
      );
    } catch (err) {
      setEtchError(err instanceof Error ? err.message : 'The slices could not be sent to Etch.');
    }
  };

  const handleDownloadSvg = () => {
    if (!exportResult?.success || !exportResult.svg) return;
    const blob = new Blob([exportResult.svg], { type: 'image/svg+xml' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `contour_slices_${exportResult.layers?.length ?? 0}x${materialThicknessMm}mm.svg`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };


  const handleStartJob = () => {
    if (!gcodeResult?.gcode) return;
    void webSerialManager.runJob(gcodeResult.gcode, {
      machine: machineMode,
      name: 'Contour slices',
      estimatedSeconds: gcodeResult.estimatedTimeSeconds,
      // What the sheet was and what it was cut at — see `runSettings`.
      settings: runSettings({
        material: materialLabel,
        machine: machineMode,
        stockThicknessMm: materialThicknessMm,
        cutFeedrate,
        ...(machineMode === 'laser'
          ? { laserPower, passes: laserPasses }
          : { spindleRpm, tool: `${bitDiameterMm}mm end mill` }),
      }),
    });
  };

  const handleFrameTrace = async () => {
    if (!gcodeResult?.bounds) return;
    await webSerialManager.frameJob(gcodeResult.bounds, machineMode === 'laser' ? 5 : 0, {
      laserMode: machineMode === 'laser',
    });
  };

  /** Probes the bed across the job's bounds, so cut depth follows it. Routing only. */
  const handleProbeBed = async () => {
    if (!gcodeResult?.bounds) return;
    setIsProbing(true);
    try {
      const grid = await webSerialManager.probeGrid(gcodeResult.bounds, 3, 3);
      setProbeState({ scene, key: probeParamsKey, grid, datumEpoch: webSerialManager.getState().datumEpoch });
    } finally {
      setIsProbing(false);
    }
  };

  const mm = (m?: number) => `${((m ?? 0) * 1000).toFixed(0)} mm`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-2 sm:p-4 animate-in fade-in duration-200">
      <div role="dialog" aria-modal="true" aria-label="Export Contour Slices" className="bg-white dark:bg-slate-900 rounded-xl shadow-2xl border border-slate-200 dark:border-slate-800 w-full max-w-7xl max-h-[95dvh] sm:max-h-[90dvh] flex flex-col overflow-hidden">

        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-4 sm:px-6 py-3 sm:py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50">
          <div className="flex items-center space-x-2.5 min-w-0">
            <div className="hidden sm:block p-2 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 rounded-lg">
              <Mountain className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base sm:text-lg font-bold text-slate-800 dark:text-slate-100">
                Export Contour Slices
              </h2>
              <ExportSubjectLine verb="Slicing" label={subjectLabel} />
              <p className="hidden sm:block text-xs text-slate-500 dark:text-slate-400">
                Cut the model into stacked layers. Download the SVG, or cut straight from here over WebSerial USB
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
          <div className="lg:w-[52%] lg:overflow-y-auto overflow-x-clip p-4 sm:p-5 space-y-4 lg:border-r border-slate-200 dark:border-slate-800">
          {/* Machine & material */}
          <div className={sectionClass}>
            <h3 className={sectionTitleClass}>
              Machine &amp; Material
              <span className="ml-2 normal-case tracking-normal font-normal text-slate-400 dark:text-slate-500">
                (machine, material, and stock are set in the status bar)
              </span>
            </h3>
            {/* Twelve columns rather than six. The two readouts hold words and
                the number boxes hold at most five digits, so an even split gave
                "Hardwood (oak, maple, walnut)" four lines of wrapping while
                `Passes` sat in a column wide enough for a sentence. */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-4">
              <Field
                className="lg:col-span-3"
                label="Target Cutter Type"
                hint="Chosen in the status bar along the bottom of the window, because it is the same machine for every export. Laser fires a beam and cuts sharp inside corners. CNC spins an end mill, so it needs corner relief and cuts in depth passes."
              >
                <div className={`${inputClass} flex items-center`}>
                  <span className="font-semibold truncate">{machineMode === 'laser' ? 'Laser Cutter' : 'CNC Router'}</span>
                </div>
              </Field>

              {/* Thickness and sheet size are the bench stock, set in the status
                  bar: each layer is one sheet of it. */}

              <Field
                className="lg:col-span-3"
                label="Material"
                hint="What is on the bed, chosen in the status bar. In routing mode it sets the spindle speed and the feed: surface speed over cutter diameter gives the RPM, and chip-per-tooth times teeth times RPM gives the feed. Both are shown under Before You Start once a machine is connected."
              >
                <div className={`${inputClass} flex items-center`} title={materialLabel}>
                  <span className="font-semibold truncate">{materialLabel}</span>
                </div>
              </Field>


              {machineMode === 'laser' && (
                <>
                  <Field
                    className="lg:col-span-2"
                    label="Laser Power"
                    hint={`Beam power as a GRBL S-value, currently ${Math.round((laserPower / Math.max(1, laserMaxPower)) * 100)}% of this machine's S${laserMaxPower} maximum. Ignored on a CNC router.`}
                  >
                    <NumberInput
                      step={laserMaxPower >= 10000 ? 500 : 50} min={0} max={laserMaxPower} integer
                      value={laserPower}
                      onChange={(v) => v !== undefined && setLaserPower(v)}
                      className={inputClass}
                    />
                  </Field>

                  <Field
                    className="lg:col-span-2"
                    label="Passes"
                    hint="How many times the laser retraces each contour. Raise it when one pass scores but does not cut through; slowing the feedrate is the other lever."
                  >
                    <NumberInput
                      step={1} min={1} max={20} integer
                      value={laserPasses}
                      onChange={(v) => v !== undefined && setLaserPasses(v)}
                      className={inputClass}
                    />
                  </Field>
                </>
              )}

              <Field
                className="lg:col-span-2"
                hintAlign="end"
                label="Layers"
                hint="Leave empty to slice one layer per sheet thickness, so the stack matches the model's height. A number overrides that, which stretches or squashes the finished stack."
              >
                <input
                  type="number" min="1" max="600"
                  placeholder={`auto (${exportResult?.layers?.length ?? 0})`}
                  value={layerOverride}
                  onChange={(e) => setLayerOverride(e.target.value)}
                  className={inputClass}
                />
              </Field>
            </div>

            {machineMode === 'cnc' && (
              <div className="rounded-lg bg-slate-100 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 px-2.5 py-2">
                <span className="text-[9px] uppercase font-semibold text-slate-500 dark:text-slate-400">
                  Derived for {materialSpec(material).label.toLowerCase()}
                </span>
                <p className="mt-0.5 font-mono text-[11px] text-slate-800 dark:text-slate-100">
                  {spindleRpm.toLocaleString()} RPM · {cutFeedrate} mm/min ·{' '}
                  {speeds.chiploadMm.toFixed(3)} mm per tooth
                </p>
                {speeds.clampedBy && (
                  <p className="mt-1 flex items-start gap-1 text-[10px] text-amber-600 dark:text-amber-400 leading-snug">
                    <AlertCircle className="w-3 h-3 mt-px flex-shrink-0" />
                    <span>{describeSpeedRecommendation(speeds, material, bitDiameterMm)}</span>
                  </p>
                )}
              </div>
            )}

            <Advanced label="Advanced: override the derived feeds">
              <Field
                label="Feedrate (mm/m)"
                hint="How fast the head travels while cutting, in mm per minute. It also drives the estimated job time."
              >
                <NumberInput
                  /*
                   * 10, not 100. The panel above shows a derived feed floored at
                   * 50 (`feedsAndSpeeds`), so a minimum of 100 meant the number
                   * being recommended could not be typed — 60 became 100, a 65%
                   * overfeed in a material the planner had decided wants to be
                   * cut slowly. The ceiling covers laser engraving, which runs
                   * at 12-18 k.
                   */
                  step={10} min={10} max={30000} integer
                  allowEmpty
                  placeholder={String(machineMode === 'cnc' ? speeds.feedMmMin : 1200)}
                  value={cutFeedrateOverride}
                  onChange={(v) => setCutFeedrateOverride(v ?? null)}
                  className={inputClass}
                />
              </Field>
              <Field
                label="Spindle (RPM)"
                hint="Recommended spindle speed for this tool and material. If your router has a manual speed dial, set it to this RPM."
              >
                <NumberInput
                  step={1000} min={0} max={60000} integer
                  disabled={machineMode !== 'cnc'}
                  allowEmpty
                  placeholder={String(speeds.rpm)}
                  value={spindleRpmOverride}
                  onChange={(v) => setSpindleRpmOverride(v ?? null)}
                  className={inputClass}
                />
              </Field>

              <Field
                label="Bit Ø (mm)"
                hint="Routing only. The cutter that will do the cutting. Spindle speed and feed are worked out from its diameter."
              >
                <div className="flex gap-1.5">
                  <NumberInput
                    /* 60 mm: a 2" surfacing cutter is 50.8 and was unreachable. */
                    step={0.1} min={0.1} max={60}
                    disabled={machineMode !== 'cnc'}
                    value={bitDiameterMm}
                    onChange={(v) => v !== undefined && setBitDiameterMm(v)}
                    className={`${inputClass} min-w-0`}
                  />
                  {/* A profile is cut with a flat end mill: anything else
                      leaves a rounded or bevelled foot on every edge. */}
                  <RackToolPicker
                    shapes={['flat']}
                    diameterMm={bitDiameterMm}
                    disabled={machineMode !== 'cnc'}
                    onPick={(t) => setBitDiameterMm(t.diameterMm)}
                  />
                </div>
              </Field>
              <Field
                className="lg:col-span-2"
                label="Max S-value ($30)"
                hint="Your controller's maximum spindle/laser S-value. Most diode boards ship 10000; stock GRBL is 1000. Set it too low and a strong laser acts weak: send S1000 to a 10000 machine and you get 10% power. Run $$ on the machine and match its $30 line."
              >
                <select
                  disabled={machineMode !== 'laser'}
                  value={laserMaxPower}
                  onChange={(e) => pickLaserMaxPower(parseInt(e.target.value) || 10000)}
                  className={`${inputClass} font-sans cursor-pointer`}
                >
                  <option value={10000}>10000 (most diode boards)</option>
                  <option value={1000}>1000 (stock GRBL)</option>
                  <option value={255}>255</option>
                  {![10000, 1000, 255].includes(laserMaxPower) && (
                    <option value={laserMaxPower}>{laserMaxPower}</option>
                  )}
                </select>
              </Field>

              <Field
                label="Kerf (mm)"
                hint={machineMode === 'laser'
                  ? 'Width of material the beam burns away. Contours are offset by half of it so each layer comes out at its true size.'
                  : 'Laser only. On a router the paths are offset by half the bit diameter instead.'}
              >
                <NumberInput
                  step={0.05} min={0} max={2}
                  disabled={machineMode !== 'laser'}
                  value={kerfMm}
                  onChange={(v) => v !== undefined && setKerfMm(v)}
                  className={inputClass}
                />
              </Field>

              <Field
                className="lg:col-span-2"
                label="Holding Tabs"
                hint="Leaves short stretches of each contour uncut, so a cut layer stays held in the sheet instead of dropping out or shifting mid-job. You snap or pare them off before gluing the stack. Affects the G-code only; the SVG download is unchanged."
              >
                <Segmented
                  value={attachments ? 'on' : 'off'}
                  onChange={(v) => setAttachments(v === 'on')}
                  options={[['off', 'Cut Free'], ['on', 'Hold In Sheet']] as const}
                />
              </Field>

              <Field
                label="Attach Size (mm)"
                hint="How long each attachment is along a contour. Big enough to hold the layer, small enough to snap. 2-5 mm suits thin ply and card."
              >
                <NumberInput
                  step={0.5} min={0.5} max={30}
                  disabled={!attachments}
                  value={attachmentWidthMm}
                  onChange={(v) => v !== undefined && setAttachmentWidthMm(v)}
                  className={inputClass}
                />
              </Field>

              <Field
                label="Attach Every (mm)"
                hint="Target spacing between attachments around a contour. A contour too short for even one at this spacing gets none, and they are never packed closer than half the run they sit in."
              >
                <NumberInput
                  step={10} min={5} max={1000}
                  disabled={!attachments}
                  value={attachmentSpacingMm}
                  onChange={(v) => v !== undefined && setAttachmentSpacingMm(v)}
                  className={inputClass}
                />
              </Field>

              <Field
                label="Attach Depth (mm)"
                hintAlign="end"
                hint="CNC only: stock left under the bit as it rides over an attachment. The cutter ramps up and back down so it never plunges into uncut material. A laser has no Z, so it just stops firing for the attachment's length."
              >
                <NumberInput
                  step={0.1} min={0.1} max={10}
                  disabled={!attachments || machineMode !== 'cnc'}
                  value={attachmentHeightMm}
                  onChange={(v) => v !== undefined && setAttachmentHeightMm(v)}
                  className={inputClass}
                />
              </Field>
            </Advanced>
          </div>

          {/* Slicing & alignment */}
          <div className={sectionClass}>
            <h3 className={sectionTitleClass}>Slicing &amp; Alignment</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-4">
              <Field
                className="lg:col-span-3"
                label="Sample Height"
                hint="Where inside its own slab each layer is measured. Bottom keeps every layer at least as big as the model (good for sanding back), top undercuts it, middle splits the difference."
              >
                <Segmented
                  value={slicePosition}
                  onChange={(v) => v !== undefined && setSlicePosition(v)}
                  options={[['bottom', 'Bottom'], ['middle', 'Middle'], ['top', 'Top']] as const}
                />
              </Field>

              <Field
                label="Dowels"
                hint="Alignment holes cut through every layer so the stack cannot shift as you glue it. Optional. Set None to glue up freehand against the printed layer map."
              >
                <select
                  value={pinCount}
                  onChange={(e) => setPinCount(parseInt(e.target.value, 10))}
                  className={`${inputClass} font-sans cursor-pointer`}
                >
                  <option value={0}>None (glue only)</option>
                  <option value={1}>1 pin</option>
                  <option value={2}>2 pins</option>
                  <option value={3}>3 pins</option>
                </select>
              </Field>

              <Field
                className="lg:col-span-2"
                hintAlign="end"
                label="Dowel ⌀ (mm)"
                hint="Diameter of the rod you will thread the stack onto. Holes are cut a kerf undersize on a laser so the dowel is a push fit; on a CNC router Dowel ⌀ must be at least Bit Ø."
              >
                <NumberInput
                  step={0.1} min={0.5} max={20}
                  disabled={pinCount === 0}
                  value={pinDiameterMm}
                  onChange={(v) => v != null && setPinDiameterOverrideMm(v)}
                  className={inputClass}
                />
              </Field>
            </div>
            {machineMode === 'cnc' && pinCount > 0 && pinDiameterMm < bitDiameterMm - 1e-3 && (
              <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/40 flex items-start gap-2 text-xs text-amber-800 dark:text-amber-300">
                <AlertCircle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
                <span className="leading-snug">
                  Dowel ⌀ ({pinDiameterMm} mm) is narrower than the {bitDiameterMm} mm router bit, so alignment holes cannot be milled. Increase Dowel ⌀ to at least {bitDiameterMm} mm or fit a smaller bit.
                </span>
              </div>
            )}
          </div>

          {/* Sheet & nesting */}
          <div className={sectionClass}>
            <h3 className={sectionTitleClass}>Sheet &amp; Nesting</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-4">
              {/* Sheet size: the bench stock, set in the status bar. */}

              <Field
                className="lg:col-span-2"
                label="Auto-Scale Mode"
                hint="Manual keeps the model at the scale you set. Auto-Fit searches for the largest scale whose nested layers still land within the sheet limit."
              >
                <Segmented
                  value={autoScale ? 'auto' : 'manual'}
                  onChange={(v) => setAutoScale(v === 'auto')}
                  options={[['manual', 'Manual'], ['auto', 'Auto-Fit']] as const}
                />
              </Field>

              <Field
                className="lg:col-span-2"
                hintAlign="end"
                label="Max Sheet Limit"
                hint="How many sheets of stock the job may use. Auto-Fit shrinks the model until every layer fits within this many."
              >
                <div className="flex items-center space-x-2">
                  <NumberInput
                    min={1} max={20} step={1} integer
                    disabled={!autoScale}
                    value={maxSheets}
                    onChange={(v) => v !== undefined && setMaxSheets(v)}
                    className={`${inputClass} px-2`}
                  />
                  <span className="text-xs text-slate-500 font-medium whitespace-nowrap">sheet(s)</span>
                </div>
              </Field>

              <div className="flex flex-col min-w-0 lg:col-span-3">
                <div className="flex justify-between items-center mb-1.5">
                  <HintAnchor
                    hint="Manual scale applied to the model before slicing. The layer count follows the model's height, so scaling down cuts smaller, and fewer, layers."
                    className="flex items-center space-x-1"
                  >
                    <label className={labelClass}>Scale Factor ({customScalePct}%)</label>
                    <HintIcon />
                  </HintAnchor>
                  {exportResult?.scaleFactor && Math.abs(exportResult.scaleFactor - 1.0) > 1e-3 && (
                    <span className="text-[10px] font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 px-1.5 py-0.5 rounded">
                      Active: {(exportResult.scaleFactor * 100).toFixed(0)}%
                    </span>
                  )}
                </div>
                <input
                  type="range" min="10" max="200" step="5"
                  disabled={autoScale}
                  value={customScalePct}
                  onChange={(e) => setCustomScalePct(parseInt(e.target.value) || 100)}
                  className="mt-auto w-full h-1.5 bg-slate-300 dark:bg-slate-700 rounded-lg appearance-none cursor-pointer accent-emerald-500 disabled:opacity-40"
                />
              </div>

            </div>
            <Advanced>
              <Field
                className="lg:col-span-3"
                hintAlign="end"
                label="Annotations"
                hint="What the SVG carries besides cut lines. Layer numbers and sheet outlines are what let you stack the pieces in order, but they are engraved. Strip to Cuts only before sending real material."
              >
                <Segmented
                  value={annotations}
                  onChange={(v) => v !== undefined && setAnnotations(v)}
                  options={[['all', 'Numbers'], ['sheets', 'Outlines'], ['none', 'Cuts only']] as const}
                />
              </Field>
            </Advanced>
          </div>
          </div>

          {/* Right column: errors, warnings, live preview, and machine status */}
          <div className="lg:w-[48%] lg:overflow-y-auto overflow-x-clip p-4 sm:p-5 space-y-4 bg-slate-50/50 dark:bg-slate-950/30">

          {failure && (
            <div className="p-4 rounded-xl bg-red-500/10 border border-red-500/40 flex items-start space-x-2 text-xs text-red-700 dark:text-red-300">
              <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
              <span className="leading-relaxed">{failure}</span>
            </div>
          )}

          {exportResult?.success && exportResult.warnings && exportResult.warnings.length > 0 && (
            <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/40 space-y-1.5">
              {exportResult.warnings.map((w, i) => (
                <div key={i} className="flex items-start space-x-2 text-xs text-amber-800 dark:text-amber-300">
                  <AlertCircle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
                  <span className="leading-relaxed">{w}</span>
                </div>
              ))}
            </div>
          )}

          {/* Contours the cutter is too fat to follow. Not a fit problem to be
              tuned like the warnings above — this is geometry that will not be
              on the finished stack at all. */}
          {gcodeResult?.warnings && gcodeResult.warnings.length > 0 && (
            <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/40 space-y-1.5">
              <div className="text-[10px] uppercase font-semibold tracking-wide text-red-700 dark:text-red-300">
                Left out of the program
              </div>
              {gcodeResult.warnings.map((w, i) => (
                <div key={i} className="flex items-start space-x-2 text-xs text-red-800 dark:text-red-300">
                  <AlertCircle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
                  <span className="leading-relaxed">{w}</span>
                </div>
              ))}
            </div>
          )}

          {exportResult?.success && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600 dark:text-slate-400">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <span className="flex items-center space-x-1.5 font-medium">
                    <Layers className="w-4 h-4 text-emerald-500" />
                    <span>
                      {exportResult.layers?.length ?? 0}{' '}
                      {(exportResult.layers?.length ?? 0) === 1 ? 'layer' : 'layers'}
                    </span>
                  </span>
                  <span>Sheets: {exportResult.sheetCount}</span>
                  <span>Model {mm(exportResult.modelHeight)} tall → stack {mm(exportResult.stackHeight)}</span>
                  {gcodeResult && (
                    <span className="font-mono bg-slate-200 dark:bg-slate-800 px-2 py-0.5 rounded text-[10px] uppercase font-bold text-emerald-600 dark:text-emerald-400">
                      Est. Time: {formatDuration(gcodeResult.estimatedTimeSeconds)}
                    </span>
                  )}
                  {attachments && gcodeResult && (
                    <span title="Uncut bridges holding cut layers in the sheet. Snap or pare them off before gluing the stack.">
                      Holding Tabs: {gcodeResult.attachmentCount}
                    </span>
                  )}
                  {liveOverlayState?.isLiveJob && (
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-emerald-500/20 text-emerald-500 border border-emerald-500/40 whitespace-nowrap">
                      Tracing the machine
                    </span>
                  )}
                </div>
                <div className="shrink-0 min-w-[180px]">
                  <Segmented
                    value={preview}
                    onChange={(v) => v !== undefined && setPreview(v)}
                    options={[['sheets', 'Cut sheets'], ['map', 'Relief map']] as const}
                  />
                </div>
              </div>

              <div className="relative rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 overflow-hidden">
                <div className="relative w-full h-[380px] lg:h-[440px] p-4 overflow-y-auto overflow-x-hidden">
                  <div className={`relative w-full transition-opacity ${slicePending ? 'opacity-40' : ''}`}>
                    <StaticSvgLayer
                      html={previewSvg}
                      className="w-full [&>svg]:w-full [&>svg]:h-auto [&>svg]:block"
                    />
                    {liveOverlayState && <SvgLiveOverlay state={liveOverlayState} />}
                  </div>
                  {/* The drawing on screen is the one before the edit being typed.
                      Saying so beats letting a stale picture read as a finished one. */}
                  {slicePending && (
                    <span className="absolute top-2 right-2 flex items-center gap-1 text-[10px] font-medium text-slate-400 dark:text-slate-500 bg-white/90 dark:bg-slate-950/90 px-1.5 py-0.5 rounded">
                      <RefreshCw className="w-3 h-3 animate-spin" />
                      Re-slicing…
                    </span>
                  )}
                </div>
                {liveOverlayState && <SvgLiveHud state={liveOverlayState} />}
              </div>
            </div>
          )}

          {/* What this job needs of the machine.
              Connecting, homing, unlocking and zeroing live in the shared
              Machine Setup dialog off the status bar — they describe the
              machine rather than this job, and were repeated identically in
              every export modal. What stays is job-specific: the cutter, where
              the outline falls, and starting it. */}

          <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-white space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center space-x-3">
                <Cpu className="w-5 h-5 text-emerald-400" />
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

              <button
                onClick={() => setMachineConfigOpen(true)}
                className="px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-500 hover:bg-emerald-600 text-slate-950 flex items-center gap-1.5 cursor-pointer"
              >
                <Cpu className="w-3.5 h-3.5" />
                <span>Machine Setup</span>
              </button>
            </div>

            {machineState.connected && (
              <>
              <MachineFaultBanner machineState={machineState} />
              {/* The pause prompt belongs with the buttons that answer it.
                  It used to sit near the top of the modal, a scroll away from
                  the Resume and E-Stop it is asking about — so a machine
                  stopped mid-job said so in one place and offered the way out
                  of it in another. */}
              <InlineJobPause
                machineState={machineState}
                resumeLabel="Resume Next Sheet (Cycle Start)"
                showZTools={machineMode === 'cnc'}
              />
              {/* The offer to pick a stopped job back up rather than recut it all */}
              <JobResumeBanner machineState={machineState} showZTools={machineMode === 'cnc'} />
              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                <button
                  onClick={handleFrameTrace}
                  disabled={!gcodeResult?.bounds}
                  title="Trace the job's outline so you can check it lands on the sheet"
                  className="py-1.5 px-2 bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 disabled:opacity-40 text-slate-700 dark:text-slate-200 text-xs font-semibold rounded-lg flex items-center justify-center space-x-1 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5 text-emerald-400" />
                  <span>{machineMode === 'laser' ? 'Frame Laser' : 'Frame Job'}</span>
                </button>
                {machineMode === 'cnc' && (
                  <button
                    onClick={handleProbeBed}
                    disabled={!gcodeResult?.bounds || isProbing}
                    title={probedGrid
                      ? 'Bed probed: cut depths follow the measured surface'
                      : 'Probe a 3x3 grid over the job so cut depth follows the bed'}
                    className="py-1.5 px-2 bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 disabled:opacity-40 text-slate-700 dark:text-slate-200 text-xs font-semibold rounded-lg flex items-center justify-center space-x-1 cursor-pointer"
                  >
                    <Layers className={`w-3.5 h-3.5 ${probedGrid ? 'text-emerald-400' : 'text-blue-400'}`} />
                    <span>{isProbing ? 'Probing…' : probedGrid ? 'Bed Levelled' : 'Probe Bed'}</span>
                  </button>
                )}
                <div className="ml-auto">
                  <JobTransport
                    machineState={machineState}
                    canStart={canStartSheetJob(exportResult, gcodeResult)}
                    onStart={handleStartJob}
                    startLabel="Start Cut Job"
                    variant="inline"
                    requiresZZero={machineMode === 'cnc'}
                  />
                </div>
              </div>
              <JobProgress machineState={machineState} />
              <JobOverrides machineState={machineState} />
              <JobPreflight
                machineState={machineState}
                tool={machineMode === 'cnc' ? `${bitDiameterMm} mm flat end mill, 2-flute upcut` : undefined}
                rpm={machineMode === 'cnc' ? spindleRpm : undefined}
                material={materialSpec(material).label.toLowerCase()}
                origin={
                  machineMode === 'cnc'
                    ? "the near-left corner of the sheet's top face"
                    : 'the near-left corner of the sheet'
                }
                caveat={
                  machineMode === 'cnc' && speeds.clampedBy
                    ? describeSpeedRecommendation(speeds, material, bitDiameterMm)
                    : null
                }
                extent={
                  gcodeResult?.bounds
                }
              />
              </>
            )}
          </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-4 sm:px-6 py-3 sm:py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50">
          <div className="hidden xl:block text-xs text-slate-500 dark:text-slate-400">
            Stack layers in number order, thread onto dowels, and glue.
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 sm:gap-3 sm:ml-auto">
            <button
              onClick={onClose}
              className="px-4 py-2 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg transition-colors"
            >
              Close
            </button>
            <AddSimulationButton
              disabled={!exportResult?.success || slicePending}
              onSimulate={handleSimulate}
              progress={simulation.progress}
              error={simulation.error}
            />
            {etchError && (
              <span className="text-[11px] text-red-600 dark:text-red-400 max-w-xs leading-snug">{etchError}</span>
            )}
            <button
              onClick={handleOpenInEtch}
              disabled={!exportResult?.success}
              title="Open these slices in Etch with the stock thickness set"
              className="flex items-center space-x-2 whitespace-nowrap px-4 py-2 bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 dark:hover:bg-slate-600 disabled:opacity-40 text-slate-800 dark:text-slate-100 font-bold text-xs rounded-lg shadow-sm transition-all cursor-pointer"
            >
              <ExternalLink className="w-4 h-4" />
              <span>Open in Etch</span>
            </button>
            <button
              onClick={handleDownloadSvg}
              disabled={!exportResult?.success}
              className="flex items-center space-x-2 whitespace-nowrap px-4 py-2 bg-emerald-500 hover:bg-emerald-600 disabled:opacity-40 text-slate-950 font-bold text-xs rounded-lg shadow-sm transition-all cursor-pointer"
            >
              <Download className="w-4 h-4" />
              <span>Download SVG</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
