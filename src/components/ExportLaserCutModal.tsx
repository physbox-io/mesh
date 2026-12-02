import React, { useState, useMemo, useEffect } from 'react';
import {
  X, Download, AlertCircle, Layers, Scissors, Cpu, RefreshCw, Info, ChevronRight, ExternalLink,
} from 'lucide-react';
import type { SceneGraph } from '../types/scene';
import { derivedFingerWidthMm, type LaserCutOptions, type LaserCutResult, type StockItem } from '../utils/laserCutExporter';
import { canStartSheetJob, defaultCornerRelief, layoutCutOutset, layoutKerf, layoutMargin, routerStepdownMm } from '../utils/sheetCutRecipe';
import { useLaserPowers } from '../hooks/useLaserPowers';
import { useExportJob } from '../utils/exportWorkerClient';
import { buildEtchHandoffUrl, openInEtch } from '../utils/etchHandoff';
import { DEFAULT_GCODE_OPTIONS, FACING_MIN_EXCESS_MM, pickFacingTool } from '../utils/gcodeExporter';
import { rackToolsFor, useToolRack } from '../utils/toolRack';
import { runSettings } from '../utils/runSettings';
import { webSerialManager, type MachineState } from '../utils/webSerialManager';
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
import type { ProbeGrid } from '../utils/meshLeveler';
import { gridStillHolds, probedGridStamp, type ProbedGridStamp } from '../utils/probedGrid';
import { useEscapeToClose } from '../hooks/useEscapeToClose';
import { HintAnchor } from './ExportFields';
import { RackToolPicker } from './RackToolPicker';
import { useAddSimulation } from '../hooks/useAddSimulation';
import { laserSheetParts, laserStockTransform } from '../utils/sheetSimulation';
import { ExportSubjectLine } from './ExportSubjectLine';
import {
  buildLaserSvgLayout,
  deriveSvgLiveState,
  parseSheetGcodeProgram,
} from '../utils/svgLiveOverlay';
import { StaticSvgLayer, SvgLiveHud, SvgLiveOverlay } from './SvgLiveOverlay';

interface ExportLaserCutModalProps {
  /** What it works on: the selection, or the whole scene (shown under the title). */
  subjectLabel?: string;
  isOpen: boolean;
  onClose: () => void;
  scene: SceneGraph;
  /** Opens the app's zeroing walkthrough from the machine panel. */
}

const inputClass =
  'w-full px-3 py-1.5 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg ' +
  'text-xs font-mono text-slate-800 dark:text-slate-100 focus:ring-2 focus:ring-amber-500 focus:outline-none disabled:opacity-40';

const labelClass = 'text-xs font-semibold text-slate-600 dark:text-slate-300';

const sectionClass =
  'p-4 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800 space-y-4';

const sectionTitleClass =
  'text-[11px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500';

function HintIcon() {
  return (
    <Info
      className="w-3.5 h-3.5 flex-shrink-0 text-slate-400 hover:text-amber-500 cursor-help"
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
                   dark:text-slate-500 hover:text-amber-600 dark:hover:text-amber-400 cursor-pointer transition-colors"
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
              ? 'bg-white dark:bg-slate-800 text-amber-600 dark:text-amber-400 shadow-sm'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export const ExportLaserCutModal: React.FC<ExportLaserCutModalProps> = ({
  isOpen,
  onClose,
  scene,
  subjectLabel,
  }) => {
  useEscapeToClose(isOpen, onClose);
  const probeStock = useStore((s) => s.stock);
  const [jointMode, setJointMode] = useState<'finger' | 'slot' | 'glue'>('finger');
  const [materialThicknessOverride, setMaterialThicknessMm] = useState<number | null>(null);
  const materialThicknessMm =
    materialThicknessOverride ??
    (probeStock.thicknessMm > 0 && probeStock.thicknessMm <= 100 ? probeStock.thicknessMm : 3.0);
  const [fingerWidthMm, setFingerWidthMm] = useState<number>(10.0);
  /**
   * Whether the finger width follows the stock instead of the number above.
   *
   * On by default. A fixed width cannot be right across the range — 10 mm
   * fingers are sensible in 3 mm ply and far too narrow in 18 mm — and the
   * derived figure is shown in the field so it is never a number nobody can
   * see. See `derivedFingerWidthMm`.
   */
  const [fingerWidthAuto, setFingerWidthAuto] = useState<boolean>(true);
  const [kerfMm, setKerfMm] = useState<number>(0.15);
  // Unset until the operator picks one: a router then relieves its inside
  // corners, since a round bit leaves every one too tight for a tab to seat.
  const [cornerReliefChoice, setCornerRelief] = useState<'none' | 'dogbone' | 'tbone' | null>(null);
  const [bitDiameterMm, setBitDiameterMm] = useState<number>(3.175);
  const [tabOverhangMm, setTabOverhangMm] = useState<number>(0);
  const [jointClearanceMm, setJointClearanceMm] = useState<number>(0);
  const [sheetWidthOverride, setSheetWidthMm] = useState<number | null>(null);
  const [sheetHeightOverride, setSheetHeightMm] = useState<number | null>(null);
  const sheetWidthMm = sheetWidthOverride ?? (probeStock.widthMm >= 10 ? probeStock.widthMm : 600);
  const sheetHeightMm = sheetHeightOverride ?? (probeStock.depthMm >= 10 ? probeStock.depthMm : 400);
  /**
   * Extra pieces of stock, beyond the one the Sheet Size fields describe.
   *
   * Empty by default and the whole section stays hidden, so the dialog is
   * exactly what it always was for anyone cutting from one size of sheet. Rows
   * here are the offcuts you actually have, which is what makes a job bigger
   * than your machine cuttable at all.
   */
  const [extraStock, setExtraStock] = useState<StockItem[]>([]);
  const [showStockRack, setShowStockRack] = useState<boolean>(false);
  /**
   * Whether the preview draws at true millimetres rather than fitted to the
   * panel. Fitted is right for "where did everything land"; actual size is the
   * only way to look at a joint.
   */
  const [previewActualSize, setPreviewActualSize] = useState<boolean>(false);
  /** Why the last hand-over to Etch did not happen, or null. */
  const [etchError, setEtchError] = useState<string | null>(null);
  /**
   * Cut parts from stock thinner than they were drawn.
   *
   * Off, and the export refuses rather than warns — see `allowThinnerStock`.
   * It lives beside the rack because that is the only place the situation can
   * arise, and it is phrased as a decision rather than as a setting.
   */
  const [allowThinnerStock, setAllowThinnerStock] = useState<boolean>(false);
  /**
   * Cut a part the rack cannot hold whole as several joined pieces.
   *
   * Off. It turns one part into four that have to be glued up — a change to the
   * object, not to how it is cut — so it waits to be asked for, and the
   * "too big" warning is where you find out it would help.
   */
  const [splitOversized, setSplitOversized] = useState<boolean>(false);
  const [autoScale, setAutoScale] = useState<boolean>(false);
  const [maxSheets, setMaxSheets] = useState<number>(2);
  const [customScalePct, setCustomScalePct] = useState<number>(100);
  const [annotations, setAnnotations] = useState<'all' | 'sheets' | 'none'>('all');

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
  const cornerRelief = cornerReliefChoice ?? defaultCornerRelief(machineMode);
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
  const [laserPasses, setLaserPasses] = useState<number>(1);
  const [engraveFeedrate, setEngraveFeedrate] = useState<number>(DEFAULT_GCODE_OPTIONS.engraveFeedrate);
  const [attachments, setAttachments] = useState<boolean>(DEFAULT_GCODE_OPTIONS.attachmentsEnabled);
  const [attachmentWidthMm, setAttachmentWidthMm] = useState<number>(DEFAULT_GCODE_OPTIONS.attachmentWidthMm);
  const [attachmentSpacingMm, setAttachmentSpacingMm] = useState<number>(DEFAULT_GCODE_OPTIONS.attachmentSpacingMm);
  const [attachmentHeightMm, setAttachmentHeightMm] = useState<number>(DEFAULT_GCODE_OPTIONS.attachmentHeightMm);
  const [heldGrid, setHeldGrid] = useState<{ grid: ProbeGrid; stamp: ProbedGridStamp } | null>(null);
  const [isProbing, setIsProbing] = useState<boolean>(false);
  const [machineState, setMachineState] = useState<MachineState>(webSerialManager.getState());
  // Dropped by a re-zero or another stock, which leave it describing somewhere else.
  const probedGrid = gridStillHolds(heldGrid, probedGridStamp(machineState.datumEpoch, probeStock));
  const { laserMaxPower, laserPower, engravePower, pickLaserMaxPower, setLaserPower, setEngravePower } = useLaserPowers(machineMode, machineState);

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
   * Laying the panels out is main-thread work, and every keystroke in a field
   * below used to ask for it again — typing "12" into the thickness box nested
   * the whole sheet once at 1 mm and then again at 12. The fields are held
   * still until the typing stops; `layoutPending` is what the preview says
   * meanwhile, so a stale drawing never reads as a finished one.
   */
  // Only a laser is sent a kerf (sheetCutRecipe), as the MCP simulation is.
  const layoutKerfMm = layoutKerf(machineMode, kerfMm);
  const marginM = layoutMargin(machineMode, bitDiameterMm / 1000);
  const cutOutsetM = layoutCutOutset(machineMode, bitDiameterMm / 1000);
  const liveLayoutFields = useMemo(() => ({
    jointMode, materialThicknessMm, fingerWidthMm, fingerWidthAuto, kerfMm: layoutKerfMm, cornerRelief,
    bitDiameterMm, tabOverhangMm, jointClearanceMm, sheetWidthMm, sheetHeightMm, extraStock,
    allowThinnerStock, splitOversized, customScalePct, autoScale, maxSheets, annotations, marginM, cutOutsetM,
  }), [jointMode, materialThicknessMm, fingerWidthMm, fingerWidthAuto, layoutKerfMm, cornerRelief,
      bitDiameterMm, tabOverhangMm, jointClearanceMm, sheetWidthMm, sheetHeightMm, extraStock,
      allowThinnerStock, splitOversized, customScalePct, autoScale, maxSheets, annotations, marginM, cutOutsetM]);
  const layoutFields = useSettled(liveLayoutFields, 250);
  // Nesting a big model takes long enough to freeze the tab, so it runs on the
  // export worker; the drawing on screen stays up, dimmed, until the new one lands.
  const layoutJob = useExportJob(isOpen, (client) => {
    const f = layoutFields;
    const options: Partial<LaserCutOptions> = {
      jointMode: f.jointMode,
      materialThickness: f.materialThicknessMm / 1000,
      fingerWidth: f.fingerWidthMm / 1000,
      fingerWidthAuto: f.fingerWidthAuto,
      kerf: f.kerfMm / 1000,
      cornerRelief: f.cornerRelief,
      bitDiameter: f.bitDiameterMm / 1000,
      tabOverhang: f.tabOverhangMm / 1000,
      jointClearance: f.jointClearanceMm / 1000,
      // The rack is only sent once there is more than one piece in it; a single
      // entry is exactly what `resolveStock` derives from the fields anyway, and
      // sending it would make every default job take the new code path.
      stock: f.extraStock.length
        ? [
            { widthMm: f.sheetWidthMm, heightMm: f.sheetHeightMm, thicknessMm: f.materialThicknessMm, quantity: null },
            ...f.extraStock,
          ]
        : undefined,
      allowThinnerStock: f.allowThinnerStock,
      splitOversized: f.splitOversized,
      sheetWidth: Math.max(0.05, f.sheetWidthMm / 1000),
      sheetHeight: Math.max(0.05, f.sheetHeightMm / 1000),
      margin: f.marginM,
      cutOutset: f.cutOutsetM,
      scaleFactor: f.customScalePct / 100,
      autoScale: f.autoScale,
      maxSheets: f.autoScale ? f.maxSheets : 0,
      includeLabels: f.annotations === 'all',
      includeSheetOutline: f.annotations !== 'none',
    };
    return client.run('laser', scene, options);
  }, [scene, layoutFields]);
  // Memoised so a failure is one object, not a new one per render that would
  // re-run the G-code and preview memos below every time.
  const exportResult = useMemo<LaserCutResult | null>(
    () => (layoutJob.failure ? { success: false, error: layoutJob.failure } : layoutJob.result),
    [layoutJob.failure, layoutJob.result],
  );
  const layoutPending = layoutFields !== liveLayoutFields || layoutJob.busy;
  const simulation = useAddSimulation();
  const hasEngraving = !!exportResult?.panels?.some((p) => p.engrave2D?.length);

  const liveGcodeFields = useMemo(() => ({
    machineMode, cutFeedrate, spindleRpm, laserPower, laserMaxPower, laserPasses,
    engravePower, engraveFeedrate,
    materialThicknessMm, attachments, attachmentWidthMm, attachmentSpacingMm,
    attachmentHeightMm, bitDiameterMm,
  }), [machineMode, cutFeedrate, spindleRpm, laserPower, laserMaxPower, laserPasses,
      engravePower, engraveFeedrate,
      materialThicknessMm, attachments, attachmentWidthMm, attachmentSpacingMm,
      attachmentHeightMm, bitDiameterMm]);
  const gcodeFields = useSettled(liveGcodeFields, 250);
  // Facing runs on the widest flat bit in the rack worth a tool change, else on
  // the job's own bit; the rack's T numbers name both at the change.
  const toolRack = useToolRack();
  const rackTooling = useMemo(() => {
    const flats = rackToolsFor(toolRack, ['flat']);
    const facing = pickFacingTool(flats, gcodeFields.bitDiameterMm);
    const profile = flats.find((t) => Math.abs(t.diameterMm - gcodeFields.bitDiameterMm) < 1e-3 && t !== facing);
    return {
      facingBitDiameterMm: facing?.diameterMm,
      facingToolNumber: facing?.toolNumber,
      profileToolNumber: profile?.toolNumber,
    };
  }, [toolRack, gcodeFields.bitDiameterMm]);

  // Compute G-Code output result
  // Offsetting a dense outline for the router bit is real work; it runs on the
  // export worker like the layout, so a big rack does not freeze the tab.
  const gcodeJob = useExportJob(isOpen, (client) => {
    if (!exportResult?.success || !exportResult.panels) return null;
    const f = gcodeFields;
    const sheetStockThicknessMm = exportResult.sheets?.map((s) => s.thicknessMm);
    const faceToThickness =
      f.machineMode === 'cnc' &&
      !!sheetStockThicknessMm &&
      exportResult.panels.some((p) => {
        const stockMm = sheetStockThicknessMm[p.sheetIndex ?? 0];
        return stockMm !== undefined && stockMm - p.thickness * 1000 > FACING_MIN_EXCESS_MM;
      });
    return client.run('laserGcode', scene, {
      panels: exportResult.panels,
      gcodeOptions: {
        ...DEFAULT_GCODE_OPTIONS,
        machineMode: f.machineMode,
        cutFeedrate: f.cutFeedrate,
        spindleRpm: f.spindleRpm,
        motionProfile: machineState.motion,
        laserPower: f.laserPower,
        laserMaxPower: f.laserMaxPower,
        laserPasses: f.laserPasses,
        laserEngravePower: f.engravePower,
        engraveFeedrate: f.engraveFeedrate,
        cutDepthZ: f.materialThicknessMm,
        faceToThickness,
        ...rackTooling,
        // Each sheet's own thickness and stepdown, for a rack of mixed stock.
        sheetStockThicknessMm,
        sheetZStepdownMm: exportResult.sheets?.map((s) => routerStepdownMm(s.thicknessMm, f.bitDiameterMm)),
        // And their sizes, so a surfacing bit's edge is kept on the sheet.
        sheetSizeMm: exportResult.sheets?.map((s) => ({ widthMm: s.widthMm, heightMm: s.heightMm })),
        zStepdown: routerStepdownMm(f.materialThicknessMm, f.bitDiameterMm),
        attachmentsEnabled: f.attachments,
        attachmentWidthMm: f.attachmentWidthMm,
        attachmentSpacingMm: f.attachmentSpacingMm,
        attachmentHeightMm: f.attachmentHeightMm,
        bitDiameterMm: f.bitDiameterMm,
      },
      probedGrid,
    });
  }, [exportResult, gcodeFields, machineState.motion, probedGrid, rackTooling, scene]);
  const gcodeResult = exportResult?.success && exportResult.panels ? gcodeJob.result : null;
  const failure = exportResult?.success ? (gcodeResult?.error ?? gcodeJob.failure) : exportResult?.error;

  // The sheet SVG is written at physical size — a 600 mm sheet is far wider than
  // the modal — so the preview is scaled to the panel instead of being dragged
  // around behind a scrollbar, and its hairlines thickened to stay visible.
  const previewSvg = useMemo(() => {
    const thickened = (exportResult?.svg || '').replace(/stroke-width="0.2"/g, 'stroke-width="0.6"');
    return previewActualSize
      ? thickened
      : thickened.replace(/<svg width="[^"]*" height="[^"]*"/, '<svg width="100%"');
  }, [exportResult, previewActualSize]);

  const svgLayout = useMemo(
    () =>
      buildLaserSvgLayout(
        exportResult,
        layoutFields.sheetWidthMm,
        layoutFields.sheetHeightMm,
        machineMode,
        bitDiameterMm,
      ),
    [exportResult, layoutFields.sheetWidthMm, layoutFields.sheetHeightMm, machineMode, bitDiameterMm],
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
        bitDiameterMm: machineMode === 'cnc' ? bitDiameterMm : undefined,
      }),
    [machineState, machineMode, isLiveJob, svgLayout, parsedGcode, bitDiameterMm],
  );

  if (!isOpen) return null;

  /**
   * The panels as they come off the machine, put back together where the
   * model is: a router's inside corners rounded to its bit, a laser's as drawn.
   */
  const handleSimulate = (placement: 'beside' | 'overlay') => {
    if (!exportResult?.success || !exportResult.panels?.length) return;
    const routerRadiusMm = machineMode === 'cnc' ? (gcodeResult?.compensationMm ?? bitDiameterMm / 2) : 0;
    const faceToThickness =
      machineMode === 'cnc' &&
      !!exportResult.sheets &&
      exportResult.panels.some((p) => {
        const stockMm = exportResult.sheets?.[p.sheetIndex ?? 0]?.thicknessMm;
        return stockMm !== undefined && stockMm - p.thickness * 1000 > FACING_MIN_EXCESS_MM;
      });
    const distinctStockMm = exportResult.sheets
      ? Array.from(new Set(exportResult.sheets.map((s) => s.thicknessMm)))
      : [materialThicknessMm];
    const stockSummary = distinctStockMm.length > 1
      ? `${exportResult.sheetCount ?? 1} sheets (${distinctStockMm.join(' / ')} mm stock)`
      : `${exportResult.sheetCount ?? 1} sheet${(exportResult.sheetCount ?? 1) === 1 ? '' : 's'} of ${distinctStockMm[0] ?? materialThicknessMm} mm stock`;
    void simulation.add({
      sheets: { parts: laserSheetParts(exportResult.panels, exportResult.sheets, { faceToThickness }), routerRadiusMm },
      transform: laserStockTransform(exportResult.panels, exportResult.scaleFactor ?? 1),
      kind: 'laser',
      label: machineMode === 'cnc' ? 'Router cut' : 'Laser cut',
      placement,
      details: [
        stockSummary,
        machineMode === 'cnc' ? `${bitDiameterMm} mm bit` : null,
        (exportResult.scaleFactor ?? 1) !== 1 ? `At ${Math.round((exportResult.scaleFactor ?? 1) * 100)}% of the model` : null,
      ].filter((d): d is string => !!d),
    });
  };

  const handleDownloadSvg = () => {
    if (!exportResult || !exportResult.success || !exportResult.svg) return;
    const blob = new Blob([exportResult.svg], { type: 'image/svg+xml' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `laser_cnc_export_${jointMode}${cornerRelief === 'none' ? '' : `_${cornerRelief}`}.svg`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  /**
   * Opens this cut in Etch, the 2D end of the same bench.
   *
   * A new tab rather than this one: the model is still here, and anyone sending
   * panels over is going to come back and change something. The stock thickness
   * travels with it because Etch derives every feed, power and depth from the
   * material and how thick it is.
   */
  const handleSendToEtch = async () => {
    if (!exportResult || !exportResult.success || !exportResult.svg) return;
    setEtchError(null);
    const svg = exportResult.svg;
    try {
      await openInEtch(() =>
        buildEtchHandoffUrl({
          svg,
          name: `${jointMode} cut`,
          thicknessMm: materialThicknessMm,
          material,
          machine: machineMode,
          sheets: exportResult.sheets,
        })
      );
    } catch (err) {
      setEtchError(err instanceof Error ? err.message : 'That cut could not be sent to Etch.');
    }
  };


  const handleStartJob = () => {
    if (!gcodeResult?.gcode) return;
    void webSerialManager.runJob(gcodeResult.gcode, {
      machine: machineMode,
      name: 'Laser cut',
      estimatedSeconds: gcodeResult.estimatedTimeSeconds,
      // What this run was cut from and at, for the archive. The machine layer
      // is handed a string of G-code and can reconstruct none of it.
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

  /**
   * Probes the bed across the job's own bounds. The grid it returns is what
   * `warpGcode` rides the Z axis on, so a bed that is not flat still cuts to a
   * constant depth. Routing only — a laser has no Z to correct.
   */
  const handleProbeBed = async () => {
    if (!gcodeResult?.bounds) return;
    setIsProbing(true);
    try {
      const grid = await webSerialManager.probeGrid(gcodeResult.bounds, 3, 3);
      setHeldGrid({
        grid,
        stamp: probedGridStamp(webSerialManager.getState().datumEpoch, useStore.getState().stock),
      });
    } finally {
      setIsProbing(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-2 sm:p-4 animate-in fade-in duration-200">
      <div role="dialog" aria-modal="true" aria-label="Export to Laser / CNC" className="bg-white dark:bg-slate-900 rounded-xl shadow-2xl border border-slate-200 dark:border-slate-800 w-full max-w-7xl max-h-[95dvh] sm:max-h-[90dvh] flex flex-col overflow-hidden">
        
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-4 sm:px-6 py-3 sm:py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50">
          <div className="flex items-center space-x-2.5 min-w-0">
            <div className="hidden sm:block p-2 bg-amber-500/10 text-amber-600 dark:text-amber-400 rounded-lg">
              <Scissors className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base sm:text-lg font-bold text-slate-800 dark:text-slate-100">
                Export to Laser / CNC
              </h2>
              <ExportSubjectLine verb="Cutting" label={subjectLabel} />
              <p className="hidden sm:block text-xs text-slate-500 dark:text-slate-400">
                Unwrap 3D panel faces into 2D cut patterns. Download the SVG, or cut straight from here over WebSerial USB (GRBL / Marlin)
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

        {/* Content Body: 2-column split on desktop (controls left, preview + diagnostics right) */}
        <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-y-auto lg:overflow-hidden">
          <div className="lg:w-[52%] lg:overflow-y-auto overflow-x-clip p-4 sm:p-5 space-y-4 lg:border-r border-slate-200 dark:border-slate-800">

          {/* Machine & material */}
          <div className={sectionClass}>
            <h3 className={sectionTitleClass}>
              Machine &amp; Material
              <span className="ml-2 normal-case tracking-normal font-normal text-slate-400 dark:text-slate-500">
                (machine and material are set in the status bar)
              </span>
            </h3>
            {/* Twelve columns rather than six. The two readouts hold words and
                the three number boxes hold at most five digits, so an even
                split gave "Hardwood (oak, maple, walnut)" four lines of wrapping
                while `Passes` sat in a column wide enough for a sentence. */}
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

              <Field
                className="lg:col-span-2"
                label="Thickness (mm)"
                hint="Thickness of the stock you are actually cutting. Finger length, slot depth and CNC cut depth are all derived from it."
              >
                <NumberInput
                  /*
                   * 100 mm, matching the stock rack rows below. The old ceiling
                   * of 50 silently clamped anything thicker — typing 60 for a
                   * casting flask left the field reading 50, and the whole job
                   * was then jointed and cut for stock half a centimetre
                   * thinner than the one on the bench.
                   */
                  step={0.5} min={0.5} max={100}
                  value={materialThicknessMm}
                  onChange={(v) => v !== undefined && setMaterialThicknessMm(v)}
                  className={inputClass}
                />
              </Field>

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
                    hintAlign="end"
                    hint="How many times the laser retraces each cut path. Raise it when one pass scores but does not cut through; slowing the feedrate is the other lever."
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

              {hasEngraving && (
                <>
                  <Field
                    className="lg:col-span-2"
                    label="Engrave Power"
                    hint={`Beam power for the surface patterns (the blue lines), currently ${Math.round((engravePower / Math.max(1, laserMaxPower)) * 100)}% of S${laserMaxPower}. Try it on scrap first.`}
                  >
                    <NumberInput
                      step={laserMaxPower >= 10000 ? 250 : 25} min={0} max={laserMaxPower} integer
                      disabled={machineMode !== 'laser'}
                      value={engravePower}
                      onChange={(v) => v !== undefined && setEngravePower(v)}
                      className={inputClass}
                    />
                  </Field>
                  <Field
                    className="lg:col-span-2"
                    label="Engrave Speed"
                    hintAlign="end"
                    hint="Feedrate for the surface patterns, mm/min. Faster marks lighter."
                  >
                    <NumberInput
                      step={250} min={100} max={30000} integer
                      disabled={machineMode !== 'laser'}
                      value={engraveFeedrate}
                      onChange={(v) => v !== undefined && setEngraveFeedrate(v)}
                      className={inputClass}
                    />
                  </Field>
                </>
              )}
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
                className="lg:col-span-2"
                hintAlign="end"
                label="Bit Ø (mm)"
                hint={
                  machineMode === 'cnc'
                    ? 'Diameter of the end mill. In CNC mode every path is offset by half of this (outlines run outside the line and holes inside it) so that the cut edge lands where the model says. Get it wrong and every part is out by the difference.'
                    : 'Diameter of the end mill. It sets how far the relief cuts have to reach into each inside corner. Only read when corner relief is on.'
                }
              >
                <div className="flex gap-1.5">
                  <NumberInput
                    step={0.1} min={0.1} max={50}
                    disabled={machineMode !== 'cnc' && cornerRelief === 'none'}
                    value={bitDiameterMm}
                    onChange={(v) => v !== undefined && setBitDiameterMm(v)}
                    className={`${inputClass} min-w-0`}
                  />
                  {/* Every path is offset by half this, so it is the profile
                      bit's own diameter: a flat end mill. */}
                  <RackToolPicker
                    shapes={['flat']}
                    diameterMm={bitDiameterMm}
                    disabled={machineMode !== 'cnc' && cornerRelief === 'none'}
                    onPick={(t) => setBitDiameterMm(t.diameterMm)}
                  />
                </div>
              </Field>
              <Field
                label="Feedrate (mm/m)"
                hint="How fast the head travels while cutting, in mm per minute. Slower burns/cuts deeper; it also sets the estimated job time."
              >
                <NumberInput
                  step={100} min={100} max={10000} integer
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
                  onChange={(v) => v !== undefined && setSpindleRpmOverride(v)}
                  className={inputClass}
                />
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
                  ? 'Width of material the beam burns away. Joints are offset by half of it so parts come out at their drawn size.'
                  : 'Laser only. On a router the paths are offset by half the bit diameter instead.'}
              >
                <NumberInput
                  step={0.05} min={0} max={2.0}
                  disabled={machineMode !== 'laser'}
                  value={kerfMm}
                  onChange={(v) => v !== undefined && setKerfMm(v)}
                  className={inputClass}
                />
              </Field>

              <Field
                className="lg:col-span-2"
                label="Holding Tabs"
                hint="Leaves short stretches of each panel outline uncut, so finished panels stay held in the sheet instead of dropping out or shifting mid-job. You snap or pare them off afterwards. Joint mortises are always cut clean. Affects the G-code only; the SVG download is unchanged."
              >
                <Segmented
                  value={attachments ? 'on' : 'off'}
                  onChange={(v) => setAttachments(v === 'on')}
                  options={[['off', 'Cut Free'], ['on', 'Hold In Sheet']] as const}
                />
              </Field>

              <Field
                label="Attach Size (mm)"
                hint="How long each attachment is along the outline. Big enough to hold the panel, small enough to snap. 2-5 mm suits thin ply and acrylic."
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
                hint="Target spacing between attachments around an outline. An outline too short for even one at this spacing gets none, and they are never packed closer than half the run they sit in."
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

          {/* Joints */}
          <div className={sectionClass}>
            <h3 className={sectionTitleClass}>Joints</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-4">
              <Field
                className="lg:col-span-3"
                label="Joint Interlocking"
                hint="Finger joints comb both edges together. Tab & Slot cuts a tab on one panel and a mortise through the other. Glue leaves plain edges."
              >
                <Segmented
                  value={jointMode}
                  onChange={(v) => v !== undefined && setJointMode(v)}
                  options={[['finger', 'Finger Joints'], ['slot', 'Tab & Slot'], ['glue', 'Glue (Plain)']] as const}
                />
              </Field>

              <Field
                className="lg:col-span-3"
                hintAlign="end"
                label="Tab Width (mm)"
                hint="Nominal width of a single finger along the joint. Left on Auto it follows the stock at twice the thickness — a finger narrower than the material is thick is short-grained and snaps out, and one much wider leaves too few fingers to hold the corner square. Switch it off to set a width yourself."
              >
                <div className="flex items-center gap-2">
                  <NumberInput
                    step={1} min={3} max={50}
                    disabled={jointMode === 'glue' || fingerWidthAuto}
                    value={fingerWidthAuto ? derivedFingerWidthMm(materialThicknessMm) : fingerWidthMm}
                    onChange={(v) => v !== undefined && setFingerWidthMm(v)}
                    className={inputClass}
                  />
                  <label className="flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400 whitespace-nowrap cursor-pointer">
                    <input
                      type="checkbox"
                      checked={fingerWidthAuto}
                      disabled={jointMode === 'glue'}
                      onChange={(e) => {
                        // Turning Auto off hands over the number that was on
                        // screen, so the field does not jump the moment it
                        // becomes editable.
                        if (!e.target.checked) setFingerWidthMm(derivedFingerWidthMm(materialThicknessMm));
                        setFingerWidthAuto(e.target.checked);
                      }}
                      className="w-3.5 h-3.5 cursor-pointer"
                    />
                    Auto
                  </label>
                </div>
              </Field>
            </div>

            <Advanced>
              <Field
                className="lg:col-span-3"
                label="Joint Fit (mm)"
                hint="Fit adjustment across each finger. Negative makes tabs wider than their slots for a press fit; positive leaves clearance for glue or a loose fit."
              >
                <NumberInput
                  step={0.05} min={-1} max={1}
                  disabled={jointMode === 'glue'}
                  value={jointClearanceMm}
                  onChange={(v) => v !== undefined && setJointClearanceMm(v)}
                  className={inputClass}
                />
              </Field>

              <Field
                className="lg:col-span-3"
                hintAlign="end"
                label="Overhang (mm)"
                hint="Extra tab length past flush. At 0 a tab finishes level with the mating panel's outer face; raising it leaves tabs proud so they can be sanded back."
              >
                <NumberInput
                  step={0.5} min={0} max={20}
                  disabled={jointMode === 'glue'}
                  value={tabOverhangMm}
                  onChange={(v) => v !== undefined && setTabOverhangMm(v)}
                  className={inputClass}
                />
              </Field>

              <Field
                className="lg:col-span-4"
                label="Inside Corner Relief"
                hint="A round end mill cannot cut a sharp inside corner, so a tab will not seat. Dogbone overcuts along the corner bisector; T-Bone hides the same overcut in the wall, keeping the mating face flat. Use None for a laser."
              >
                <Segmented
                  value={cornerRelief}
                  onChange={(v) => v !== undefined && setCornerRelief(v)}
                  options={[['none', 'Laser (None)'], ['dogbone', 'Dogbone'], ['tbone', 'T-Bone']] as const}
                />
              </Field>

            </Advanced>
          </div>

          {/* Sheet & nesting */}
          <div className={sectionClass}>
            <h3 className={sectionTitleClass}>Sheet &amp; Nesting</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-4">
              {/*
                Sheet Size and the stock rack are the *same* setting, so only one
                of them is ever on screen. Showing both asked the operator to
                enter a sheet size and then a list of stock that already
                contained it — two controls for one fact, and no way to tell
                which one the job was actually cut from.

                Closed, this is exactly the field it has always been. Opened, it
                becomes the first row of the rack and the standalone field goes
                away.
              */}
              {!showStockRack && (
                <Field
                  className="lg:col-span-2"
                  label="Sheet Size (mm)"
                  hint="Usable cutting area of one sheet of stock, width by height. Panels are nested left to right; when a row no longer fits, nesting starts a new sheet below."
                >
                  <div className="flex items-center space-x-1.5">
                    <NumberInput
                      step={1} min={10} max={5000}
                      value={sheetWidthMm}
                      onChange={(v) => v !== undefined && setSheetWidthMm(v)}
                      className={`${inputClass} px-2`}
                      aria-label="Sheet width in mm"
                    />
                    <span className="text-xs font-medium text-slate-400">&times;</span>
                    <NumberInput
                      step={1} min={10} max={5000}
                      value={sheetHeightMm}
                      onChange={(v) => v !== undefined && setSheetHeightMm(v)}
                      className={`${inputClass} px-2`}
                      aria-label="Sheet height in mm"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowStockRack(true)}
                    className="mt-1.5 text-[11px] text-indigo-500 hover:text-indigo-400 cursor-pointer"
                  >
                    Use several stock sizes…
                  </button>
                </Field>
              )}

              {showStockRack && (
                <Field
                  className="lg:col-span-6"
                  label="Stock Rack — width × height × thickness (mm)"
                  hint="Everything you have to cut from. The first row is your usual sheet, as much of it as you need; add a row for each offcut and say how many. Panels are cut from stock matching the thickness they were drawn at, so a 6 mm back and 18 mm sides come off different piles."
                >
                  <div className="space-y-1.5">
                    {/*
                      Row one is the sheet, edited here rather than in a separate
                      field above — it is the same stock, and having it in two
                      places meant entering a size and then a rack that already
                      held it. "As needed" rather than a count, because a sheet
                      is something you buy more of and an offcut is not.
                    */}
                    <div className="flex items-center gap-1.5">
                      <NumberInput
                        step={1} min={10} max={5000} value={sheetWidthMm}
                        onChange={(v) => v !== undefined && setSheetWidthMm(v)}
                        className={`${inputClass} px-2`} aria-label="Sheet width in mm"
                      />
                      <span className="text-xs font-medium text-slate-400">&times;</span>
                      <NumberInput
                        step={1} min={10} max={5000} value={sheetHeightMm}
                        onChange={(v) => v !== undefined && setSheetHeightMm(v)}
                        className={`${inputClass} px-2`} aria-label="Sheet height in mm"
                      />
                      <span className="text-xs font-medium text-slate-400">&times;</span>
                      <NumberInput
                        step={0.5} min={0.5} max={100} value={materialThicknessMm}
                        onChange={(v) => v !== undefined && setMaterialThicknessMm(v)}
                        className={`${inputClass} px-2`} aria-label="Sheet thickness in mm"
                      />
                      <span className="text-[11px] text-slate-400 px-1 whitespace-nowrap">as needed</span>
                      <button
                        type="button"
                        onClick={() => setShowStockRack(false)}
                        className="px-2 text-[11px] text-indigo-500 hover:text-indigo-400 cursor-pointer whitespace-nowrap"
                        disabled={extraStock.length > 0}
                        title={extraStock.length > 0 ? 'Remove the offcut rows first' : 'Back to a single sheet size'}
                      >
                        {extraStock.length > 0 ? '' : 'one size only'}
                      </button>
                    </div>
                    {extraStock.map((item, i) => (
                      <div key={i} className="flex items-center gap-1.5">
                        <NumberInput
                          step={1} min={10} max={5000} value={item.widthMm}
                          onChange={(v) => v !== undefined && setExtraStock(extraStock.map((r, j) => j === i ? { ...r, widthMm: v } : r))}
                          className={`${inputClass} px-2`} aria-label="Stock width in mm"
                        />
                        <span className="text-xs font-medium text-slate-400">&times;</span>
                        <NumberInput
                          step={1} min={10} max={5000} value={item.heightMm}
                          onChange={(v) => v !== undefined && setExtraStock(extraStock.map((r, j) => j === i ? { ...r, heightMm: v } : r))}
                          className={`${inputClass} px-2`} aria-label="Stock height in mm"
                        />
                        <span className="text-xs font-medium text-slate-400">&times;</span>
                        <NumberInput
                          step={1} min={0.5} max={100} value={item.thicknessMm}
                          onChange={(v) => v !== undefined && setExtraStock(extraStock.map((r, j) => j === i ? { ...r, thicknessMm: v } : r))}
                          className={`${inputClass} px-2`} aria-label="Stock thickness in mm"
                        />
                        <span className="text-[11px] text-slate-400 px-1">qty</span>
                        <NumberInput
                          step={1} min={1} max={999} value={item.quantity ?? 1}
                          onChange={(v) => v !== undefined && setExtraStock(extraStock.map((r, j) => j === i ? { ...r, quantity: v } : r))}
                          className={`${inputClass} px-2`} aria-label="How many pieces"
                        />
                        <button
                          type="button"
                          onClick={() => setExtraStock(extraStock.filter((_, j) => j !== i))}
                          className="px-2 text-slate-400 hover:text-red-400 cursor-pointer"
                          aria-label="Remove this stock size"
                        >
                          &times;
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={() =>
                        setExtraStock([
                          ...extraStock,
                          { widthMm: 300, heightMm: 200, thicknessMm: materialThicknessMm, quantity: 1 },
                        ])
                      }
                      className="text-[11px] text-indigo-500 hover:text-indigo-400 cursor-pointer"
                    >
                      + Add stock size
                    </button>
                    <label
                      className="flex items-start gap-2 pt-1 text-[11px] text-slate-500 dark:text-slate-400 cursor-pointer"
                      title="Cut from thinner stock than drawn. Off, the export stops instead: a part cut thinner goes together exactly as drawn and is markedly weaker."
                    >
                      <input
                        type="checkbox"
                        checked={allowThinnerStock}
                        onChange={(e) => setAllowThinnerStock(e.target.checked)}
                        className="w-3.5 h-3.5 mt-px cursor-pointer"
                      />
                      <span>Cut from thinner stock than drawn</span>
                    </label>
                    <label
                      className="flex items-start gap-2 text-[11px] text-slate-500 dark:text-slate-400 cursor-pointer"
                      title="Cut parts too big for the rack as joined pieces. A flat frame becomes four mitred lengths glued at the corners."
                    >
                      <input
                        type="checkbox"
                        checked={splitOversized}
                        onChange={(e) => setSplitOversized(e.target.checked)}
                        className="w-3.5 h-3.5 mt-px cursor-pointer"
                      />
                      <span>Split oversized parts into joined pieces</span>
                    </label>
                  </div>
                </Field>
              )}

              <Field
                className="lg:col-span-2"
                label="Auto-Scale Mode"
                hint="Manual keeps the model at the scale you set. Auto-Fit searches for the largest scale whose finished cut patterns, joints included, still land within the sheet limit."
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
                hint="How many sheets of stock the job may use. Auto-Fit shrinks the model until the nested parts fit within this many sheets."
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
                    hint="Manual scale applied to the model before nesting. Joint tabs and slots stay sized for your stock thickness, so they do not shrink with it."
                    className="flex items-center space-x-1"
                  >
                    <label className={labelClass}>Scale Factor ({customScalePct}%)</label>
                    <HintIcon />
                  </HintAnchor>
                  {exportResult?.scaleFactor && Math.abs(exportResult.scaleFactor - 1.0) > 1e-3 && (
                    <span className="text-[10px] font-bold text-amber-600 dark:text-amber-400 bg-amber-500/10 px-1.5 py-0.5 rounded">
                      Active: {(exportResult.scaleFactor * 100).toFixed(0)}%
                    </span>
                  )}
                </div>
                <input
                  type="range" min="10" max="200" step="5"
                  disabled={autoScale}
                  value={customScalePct}
                  onChange={(e) => setCustomScalePct(parseInt(e.target.value) || 100)}
                  className="mt-auto w-full h-1.5 bg-slate-300 dark:bg-slate-700 rounded-lg appearance-none cursor-pointer accent-amber-500 disabled:opacity-40"
                />
              </div>

            </div>
            <Advanced>
              <Field
                className="lg:col-span-3"
                hintAlign="end"
                label="Annotations"
                hint="Label panels and matching finger joints"
              >
                <Segmented
                  value={annotations}
                  onChange={(v) => setAnnotations(v)}
                  options={[['all', 'Labels'], ['sheets', 'Outlines'], ['none', 'Cuts only']] as const}
                />
              </Field>
            </Advanced>
          </div>
          </div>

          {/* Right column: blocking errors, warnings, live SVG preview, and machine status */}
          <div className="lg:w-[48%] lg:overflow-y-auto overflow-x-clip p-4 sm:p-5 space-y-4 bg-slate-50/50 dark:bg-slate-950/30">

          {failure && (
            <div className="p-4 rounded-xl bg-red-500/10 border border-red-500/40 flex items-start space-x-2 text-xs text-red-700 dark:text-red-300">
              <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
              <span className="leading-relaxed">{failure}</span>
            </div>
          )}

          {/* Nesting & joint warnings — these decide whether the cut is usable */}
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

          {/* Features the cutter is too fat to reach. Separate from the nesting
              warnings above because these are not a fit problem to be tuned —
              they are geometry that will not be on the finished part at all. */}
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

          {/* Results SVG Live Preview */}
          {exportResult && exportResult.success && (
            <div className="space-y-3">
              <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-400">
                <div className="flex items-center space-x-4">
                  <span className="flex items-center space-x-1.5 font-medium">
                    <Layers className="w-4 h-4 text-amber-500" />
                    <span>{exportResult.panels?.length || 0} Panels</span>
                  </span>
                  <span>Sheets: {exportResult.sheetCount}</span>
                  {gcodeResult && (
                    <span className="font-mono bg-slate-200 dark:bg-slate-800 px-2 py-0.5 rounded text-[10px] uppercase font-bold text-amber-600 dark:text-amber-400">
                      Est. Time: {formatDuration(gcodeResult.estimatedTimeSeconds)} ({gcodeResult.totalCutDistanceMm} mm cut)
                    </span>
                  )}
                  {attachments && gcodeResult && (
                    <span title="Uncut bridges holding panels in the sheet. Snap or pare them off after the job.">
                      Holding Tabs: {gcodeResult.attachmentCount}
                    </span>
                  )}
                  {liveOverlayState?.isLiveJob && (
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-emerald-500/20 text-emerald-500 border border-emerald-500/40 whitespace-nowrap">
                      Tracing the machine
                    </span>
                  )}
                </div>
                {/*
                  Fit squeezes the whole layout into the panel width, which is
                  what you want to see where things landed and useless for
                  checking a 4 mm finger. Actual size draws it at its real
                  millimetres and lets the box scroll — which it could not do
                  before, because the SVG was pinned to the container width and
                  so could never overflow to scroll to.
                */}
                <button
                  type="button"
                  onClick={() => setPreviewActualSize((v) => !v)}
                  className="text-[11px] text-indigo-500 hover:text-indigo-400 cursor-pointer whitespace-nowrap"
                >
                  {previewActualSize ? 'Fit to width' : 'Actual size'}
                </button>
              </div>

              <div className="relative rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 overflow-hidden">
                <div className="relative w-full h-[380px] lg:h-[440px] p-4 overflow-auto">
                  <div
                    className={`relative transition-opacity ${layoutPending ? 'opacity-40 ' : ''}${
                      previewActualSize ? 'inline-block' : 'w-full'
                    }`}
                  >
                    <StaticSvgLayer
                      html={previewSvg}
                      className={
                        previewActualSize
                          ? '[&>svg]:max-w-none [&>svg]:block'
                          : 'w-full [&>svg]:w-full [&>svg]:h-auto [&>svg]:block'
                      }
                    />
                    {liveOverlayState && <SvgLiveOverlay state={liveOverlayState} />}
                  </div>
                  {/* The sheet on screen is the one before the edit being typed.
                      Saying so beats letting a stale drawing read as a finished one. */}
                  {layoutPending && (
                    <span className="sticky top-0 float-right flex items-center gap-1 text-[10px] font-medium text-slate-400 dark:text-slate-500 bg-white/90 dark:bg-slate-950/90 px-1.5 py-0.5 rounded">
                      <RefreshCw className="w-3 h-3 animate-spin" />
                      Re-nesting…
                    </span>
                  )}
                </div>
                {liveOverlayState && <SvgLiveHud state={liveOverlayState} />}
              </div>
            </div>
          )}

          {/* What this job needs of the machine.
              Connecting, homing, unlocking and zeroing moved to the shared
              Machine Setup dialog off the status bar — they are the machine's
              business and were repeated identically in every export modal.
              What stays is what cannot be answered without the job: which
              cutter it wants, where its outline falls, and starting it. */}

          <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-white space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center space-x-3">
                <Cpu className="w-5 h-5 text-amber-400" />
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
                className="px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-600 text-slate-950 flex items-center gap-1.5 cursor-pointer"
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
                resumeLabel="Resume Job (Cycle Start)"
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
                  <RefreshCw className="w-3.5 h-3.5 text-amber-400" />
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

        {/* Modal Footer */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-4 sm:px-6 py-3 sm:py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50">
          <div className="hidden 2xl:block text-xs text-slate-500 dark:text-slate-400">
            Vector SVG opens in LightBurn, Inkscape, or any CAM tool. Or cut it directly over USB.
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2 sm:gap-3 sm:ml-auto">
            <button
              onClick={onClose}
              className="px-4 py-2 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg transition-colors"
            >
              Close
            </button>
            {etchError && (
              <span className="text-[11px] text-red-600 dark:text-red-400 max-w-xs leading-snug">{etchError}</span>
            )}
            <AddSimulationButton
              disabled={!exportResult?.success || layoutPending}
              onSimulate={handleSimulate}
              progress={simulation.progress}
              error={simulation.error}
            />
            <button
              onClick={handleSendToEtch}
              disabled={!exportResult || !exportResult.success}
              title="Open these panels in Etch, with the stock thickness, ready to assign layers and cut"
              className="flex items-center space-x-2 whitespace-nowrap px-4 py-2 bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 dark:hover:bg-slate-600 disabled:opacity-40 text-slate-800 dark:text-slate-100 font-bold text-xs rounded-lg shadow-sm transition-all cursor-pointer"
            >
              <ExternalLink className="w-4 h-4" />
              <span>Open in Etch</span>
            </button>
            <button
              onClick={handleDownloadSvg}
              disabled={!exportResult || !exportResult.success}
              className="flex items-center space-x-2 whitespace-nowrap px-4 py-2 bg-amber-500 hover:bg-amber-600 disabled:opacity-40 text-slate-950 font-bold text-xs rounded-lg shadow-sm transition-all cursor-pointer"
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
