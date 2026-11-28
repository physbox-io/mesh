import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Settings, Zap } from 'lucide-react';
import { useStore } from '../../store/useStore';
import { compileCsgNodes } from '../../hooks/useCsgCompile';
import { compileBodyScad, isCompilerReady } from '../../utils/openscad';
import { findNodeById } from '../../utils/sceneTree';
import { generateScadForNode, parseScadVariables, replaceVarInCode } from '../../utils/scadSource';
import type { SceneNode } from '../../types/scene';
import { RangeInput } from '../RangeInput';
import { SliderValue } from '../SliderValue';

/** Digits a number is written to, up to six: 0.05 has two and 1 none. */
function digitsOf(n: number): number {
  if (!Number.isFinite(n)) return 0;
  for (let d = 0; d <= 6; d++) if (Math.abs(Math.round(n * 10 ** d) - n * 10 ** d) < 1e-9 * Math.max(1, 10 ** d)) return d;
  return 6;
}

/**
 * The OpenSCAD editor, for a body whose shape is OpenSCAD source.
 *
 * For a legacy OpenSCAD body that has no stored `scad` field yet, derives the
 * display code locally (`generateScadForNode`) without mutating the store on
 * selection; the code is only persisted when the user actually edits/compiles.
 */
export function ScadEditorCard({ node }: { node: SceneNode }) {
  const isLegacyScad = node.scad === undefined && (node.id.includes('openscad') || node.id.includes('scad'));
  if (node.scad === undefined && !isLegacyScad) return null;
  // One editor per body, so a slider timer, a compile in flight or a slider
  // held mid-drag cannot carry over to the next body selected.
  return <ScadEditor key={node.id} node={node} />;
}

function ScadEditor({ node }: { node: SceneNode }) {
  const displayScad = useMemo(
    () => (node.scad !== undefined ? node.scad : generateScadForNode(node)),
    // Re-derive only when `node.scad` changes (or on remount for a new `node.id`).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [node.id, node.scad],
  );
  const [scadText, setScadText] = useState(displayScad);
  const [scadError, setScadError] = useState<string | null>(null);
  const [isScadCompiling, setIsScadCompiling] = useState(false);

  // OpenSCAD Slider Debouncing State
  const [slidingValues, setSlidingValues] = useState<Record<string, number>>({});

  const scadTextRef = useRef(scadText);
  useEffect(() => {
    scadTextRef.current = scadText;
  }, [scadText]);

  const slidingValuesRef = useRef(slidingValues);
  useEffect(() => {
    slidingValuesRef.current = slidingValues;
  }, [slidingValues]);

  const updateCodeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const compileGenRef = useRef(0);
  const mountedRef = useRef(true);
  const lastCommittedScadRef = useRef<string | undefined>(displayScad);
  const nodeId = node.id;
  // What the source is written in: a body's own, or millimetres for source
  // first written here (generateScadForNode writes mm).
  const [units, setUnits] = useState<'mm' | 'm'>(node.scad === undefined ? 'mm' : (node.scadUnits ?? 'm'));

  const cancelPendingSlide = useCallback(() => {
    if (updateCodeTimeoutRef.current !== null) {
      clearTimeout(updateCodeTimeoutRef.current);
      updateCodeTimeoutRef.current = null;
    }
    slidingValuesRef.current = {};
    if (mountedRef.current) {
      setSlidingValues({});
    }
  }, []);

  // The editor follows the stored source: a compile, an undo or the MCP
  // bridge can each change it underneath the textarea. Only the source — an
  // edit anywhere else on the body leaves an unsaved draft alone.
  const [shownScad, setShownScad] = useState(displayScad);
  if (displayScad !== shownScad) {
    setShownScad(displayScad);
    setScadText(displayScad);
    setScadError(null);
    setSlidingValues({});
  }

  // An external source change (Undo, preset reload, MCP) supersedes any
  // in-flight compile or pending slider timer from before it.
  useEffect(() => {
    if (displayScad !== lastCommittedScadRef.current) {
      lastCommittedScadRef.current = displayScad;
      compileGenRef.current += 1;
      setIsScadCompiling(false);
      if (updateCodeTimeoutRef.current !== null) {
        clearTimeout(updateCodeTimeoutRef.current);
        updateCodeTimeoutRef.current = null;
      }
      slidingValuesRef.current = {};
      scadTextRef.current = displayScad;
    }
  }, [displayScad]);

  const scadVars = useMemo(() => parseScadVariables(scadText), [scadText]);

  // Writes the slider values into the source and compiles it, for this body.
  const commitSlide = useCallback(async () => {
    updateCodeTimeoutRef.current = null;
    const pendingSlides = slidingValuesRef.current;
    // Clear taken slider deltas now rather than in `finally`, so a new slider
    // drag made while WASM compiles is preserved for the next debounce.
    slidingValuesRef.current = {};
    if (mountedRef.current) {
      setSlidingValues({});
    }

    if (!findNodeById(useStore.getState().sceneGraph.nodes, nodeId)) {
      return;
    }

    let updated = scadTextRef.current;
    for (const [name, value] of Object.entries(pendingSlides)) {
      updated = replaceVarInCode(updated, name, value);
    }
    scadTextRef.current = updated;
    if (mountedRef.current) {
      setScadText(updated);
      setIsScadCompiling(true);
      setScadError(null);
    }

    const myGen = ++compileGenRef.current;
    try {
      const compiled = await compileBodyScad(updated, units);
      if (myGen !== compileGenRef.current) return;
      const current = findNodeById(useStore.getState().sceneGraph.nodes, nodeId);
      if (!current) return;
      lastCommittedScadRef.current = updated;
      useStore.getState().updateNodeScad(nodeId, updated, compiled, false, false, units);
      if (findNodeById(useStore.getState().sceneGraph.nodes, nodeId)?.csgEnabled) {
        await compileCsgNodes();
      }
    } catch (e) {
      if (myGen !== compileGenRef.current) return;
      console.error('OpenSCAD Auto-Compilation Error:', e);
      if (mountedRef.current) {
        setScadError((e as Error).message || 'Auto-compilation failed.');
      }
    } finally {
      if (mountedRef.current && myGen === compileGenRef.current) {
        setIsScadCompiling(false);
      }
    }
  }, [nodeId, units]);

  const debouncedUpdateCode = useCallback(() => {
    if (updateCodeTimeoutRef.current !== null) {
      clearTimeout(updateCodeTimeoutRef.current);
    }
    updateCodeTimeoutRef.current = setTimeout(commitSlide, 300);
  }, [commitSlide]);

  // A slide still waiting when the editor goes (another body selected) is
  // saved now, to the body it was made on, rather than dropped.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (updateCodeTimeoutRef.current !== null) {
        clearTimeout(updateCodeTimeoutRef.current);
        updateCodeTimeoutRef.current = null;
        void commitSlide();
      }
    };
  }, [commitSlide]);

  const handleCompileScad = useCallback(async () => {
    let sourceToCompile = scadTextRef.current;
    if (updateCodeTimeoutRef.current !== null || Object.keys(slidingValuesRef.current).length > 0) {
      if (updateCodeTimeoutRef.current !== null) {
        clearTimeout(updateCodeTimeoutRef.current);
        updateCodeTimeoutRef.current = null;
      }
      for (const [name, value] of Object.entries(slidingValuesRef.current)) {
        sourceToCompile = replaceVarInCode(sourceToCompile, name, value);
      }
      slidingValuesRef.current = {};
      setSlidingValues({});
      scadTextRef.current = sourceToCompile;
      setScadText(sourceToCompile);
    }

    const myGen = ++compileGenRef.current;
    setIsScadCompiling(true);
    setScadError(null);
    try {
      const compiled = await compileBodyScad(sourceToCompile, units);
      if (myGen !== compileGenRef.current) return;
      const current = findNodeById(useStore.getState().sceneGraph.nodes, nodeId);
      if (!current) return;
      lastCommittedScadRef.current = sourceToCompile;
      useStore.getState().updateNodeScad(nodeId, sourceToCompile, compiled, false, false, units);
      // A part with a cut or a rounding is a boolean over this mesh: build it
      // now rather than leave it to the debounced auto-compiler, which does
      // not reliably pick up a source change (see compileCsgNodes).
      if (findNodeById(useStore.getState().sceneGraph.nodes, nodeId)?.csgEnabled) {
        await compileCsgNodes();
      }
    } catch (e) {
      if (myGen !== compileGenRef.current) return;
      console.error('OpenSCAD Compilation Error:', e);
      if (mountedRef.current) {
        setScadError((e as Error).message || 'Compilation failed.');
      }
    } finally {
      if (mountedRef.current && myGen === compileGenRef.current) {
        setIsScadCompiling(false);
      }
    }
  }, [nodeId, units]);

  return (
    <>
      <div className="p-3 bg-white rounded-lg border border-slate-200 shadow-sm flex flex-col gap-2.5">
        <h3 className="text-sm font-medium text-slate-700 border-b border-slate-100 pb-2 mb-1 flex items-center justify-between">
          <span className="flex items-center gap-1.5 font-semibold text-slate-800">
            <Settings className="w-4 h-4 text-violet-500" />
            OpenSCAD CAD Code
          </span>
          <div className="flex items-center gap-1.5">
            {isScadCompiling ? (
              <span className="flex items-center gap-1 text-[10px] font-semibold text-amber-600 bg-amber-50 px-1.5 py-0.5 rounded-full border border-amber-100 animate-pulse">
                Compiling...
              </span>
            ) : (
              <span className="text-[10px] font-medium text-slate-400 bg-slate-50 px-1.5 py-0.5 rounded-full border border-slate-100">
                CAD Shape
              </span>
            )}
          </div>
        </h3>

        <p className="text-[10px] text-slate-400 -mt-1 leading-tight">
          Write constructive solid geometry code to generate custom physics structures.
        </p>

        {!isCompilerReady() && (
          <div className="text-[9px] text-violet-600 font-semibold bg-violet-50 border border-violet-100/60 p-1.5 rounded text-center leading-snug animate-pulse">
            🌐 Loading CAD engine in background...
          </div>
        )}

        {/* Templates Selector */}
        <div className="flex items-center justify-between text-xs text-slate-500 gap-1.5 bg-slate-50 p-1.5 rounded-md border border-slate-100">
          <span className="text-[10px] font-medium text-slate-400 uppercase tracking-wider">Templates:</span>
          <select
            onChange={(e) => {
              const templateVal = e.target.value;
              if (!templateVal) return;
              cancelPendingSlide();
              compileGenRef.current += 1;
              setIsScadCompiling(false);
              setScadError(null);
              // Templates are millimetres, so the body's source is from now on.
              setUnits('mm');
              if (templateVal === 'hollow_cube') {
                setScadText(`// Hollow Cube\nsize = 600; // [200:50:1200]\nhole_d = 750; // [300:50:1500]\ndifference() {\n  cube([size, size, size], center=true);\n  sphere(d=hole_d, $fn=24);\n}`);
              } else if (templateVal === 'wheel') {
                setScadText(`// Wheel with Hole\nheight = 150; // [50:50:500]\nouter_r = 350; // [100:50:1000]\ninner_r = 80; // [20:20:500]\ndifference() {\n  cylinder(h=height, r=outer_r, center=true, $fn=30);\n  cylinder(h=height*1.5, r=inner_r, center=true, $fn=16);\n}`);
              } else if (templateVal === 'wedge') {
                setScadText(`// Wedge with multiple holes\nwidth = 1000; // [500:100:2000]\nheight = 500; // [200:100:1500]\nthickness = 400; // [100:100:1000]\nhole_r = 80; // [20:10:200]\ndifference() {\n  // Base wedge block\n  linear_extrude(height=thickness, center=true)\n    polygon([[0,0], [width,0], [0,height]]);\n  \n  // Cylindrical holes\n  translate([width*0.2, height*0.2, 0])\n    cylinder(h=thickness*1.5, r=hole_r, center=true, $fn=16);\n  translate([width*0.5, height*0.3, 0])\n    cylinder(h=thickness*1.5, r=hole_r, center=true, $fn=16);\n}`);
              } else if (templateVal === 'funnel') {
                setScadText(`// Funnel / Bowl\nheight = 400; // [200:50:1000]\nbase_r = 150; // [50:50:500]\ntop_r = 400; // [200:50:1000]\npassage_r = 50; // [20:10:200]\ndifference() {\n  cylinder(h=height, r1=base_r, r2=top_r, center=true, $fn=24);\n  translate([0, 0, height*0.125])\n    cylinder(h=height, r1=base_r*0.66, r2=top_r*0.95, center=true, $fn=24);\n  // vertical passage hole\n  cylinder(h=height*1.5, r=passage_r, center=true, $fn=16);\n}`);
              } else if (templateVal === 'clear') {
                setScadText('');
              }
              e.target.value = ''; // Reset selection
            }}
            className="text-xs bg-white border border-slate-200 rounded px-1.5 py-0.5 text-slate-700 outline-none focus:border-blue-500 cursor-pointer"
          >
            <option value="">-- Select Template --</option>
            <option value="hollow_cube">Hollow Cube</option>
            <option value="wheel">Wheel with Hole</option>
            <option value="wedge">Wedge with Holes</option>
            <option value="funnel">Funnel / Bowl</option>
            <option value="clear">Clear Editor</option>
          </select>
        </div>

        {/* Procedural parameters sliders */}
        {scadVars.length > 0 && (
          <div className="flex flex-col gap-2 p-2 bg-slate-50 dark:bg-slate-900/50 rounded-lg border border-slate-100 dark:border-slate-800 mb-1">
            <span className="text-[9px] font-bold text-slate-500 uppercase tracking-wider">
              Procedural Parameters
            </span>
            <div className="grid grid-cols-1 gap-2">
              {scadVars.map((v) => (
                <div key={v.name} className="flex flex-col gap-1">
                  <div className="flex justify-between items-center text-xs">
                    <span className="font-mono text-slate-700 dark:text-slate-300 font-medium">{v.name}</span>
                    {/* Typeable, and not held to the slider's range: the range is the
                        customizer's hint for dragging, not a limit on the model. */}
                    <SliderValue
                      value={slidingValues[v.name] ?? v.value}
                      decimals={Math.max(digitsOf(v.step), digitsOf(slidingValues[v.name] ?? v.value))}
                      onChange={(val) => {
                        setSlidingValues(prev => ({ ...prev, [v.name]: val }));
                        debouncedUpdateCode();
                      }}
                      className="text-violet-600 dark:text-violet-400 font-bold"
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[9px] text-slate-400 font-mono w-8 text-right">{Number(v.min.toPrecision(3))}</span>
                    <RangeInput
                      min={v.min}
                      max={v.max}
                      step={v.step}
                      value={slidingValues[v.name] ?? v.value}
                      onChange={(next) => {
                        // Only the float noise off the step comes off: two decimals would turn
                        // a 5 mm value, written in metres, into 10 mm.
                        const val = Number(next.toPrecision(10));
                        setSlidingValues(prev => ({ ...prev, [v.name]: val }));
                        debouncedUpdateCode();
                      }}
                      className="flex-1 h-1 bg-slate-200 dark:bg-slate-700 rounded-lg appearance-none cursor-pointer accent-violet-600"
                    />
                    <span className="text-[9px] text-slate-400 font-mono w-8">{Number(v.max.toPrecision(3))}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Text Area Code Editor */}
        <div className="relative">
          <textarea
            value={scadText}
            onChange={(e) => {
              cancelPendingSlide();
              compileGenRef.current += 1;
              setIsScadCompiling(false);
              setScadText(e.target.value);
            }}
            placeholder="// Write OpenSCAD here... e.g. cube(10);"
            className="w-full h-44 font-mono text-[11px] leading-relaxed p-2.5 bg-slate-950 text-violet-300 rounded-lg border border-slate-800 focus:outline-none focus:ring-2 focus:ring-violet-500 focus:border-transparent resize-y shadow-inner"
            spellCheck={false}
          />
          <div className="absolute right-2.5 bottom-2.5 text-[8px] font-mono text-slate-600 bg-slate-900/50 px-1 rounded pointer-events-none select-none border border-slate-800" title={units === 'mm' ? 'Written in millimetres' : 'Written in metres (a body saved before OpenSCAD source was millimetres)'}>
            SCAD · {units}
          </div>
        </div>

        {/* Compilation Error Display */}
        {scadError && (
          <div className="p-2.5 bg-amber-50 border border-amber-200 text-amber-800 rounded-lg text-[10px] flex gap-1.5 items-start leading-tight">
            <span className="font-bold shrink-0">⚠️ Error:</span>
            <span className="font-mono text-slate-700 break-all">{scadError}</span>
          </div>
        )}

        {/* Action Buttons Row */}
        <div className="flex gap-2 items-center justify-end">
          <button
            onClick={handleCompileScad}
            disabled={isScadCompiling}
            className="px-3 py-1.5 bg-violet-600 hover:bg-violet-700 disabled:bg-slate-400 active:bg-violet-800 text-white rounded-lg text-[11px] font-semibold shadow transition-colors flex items-center gap-1 cursor-pointer"
          >
            <Zap className="w-3.5 h-3.5" />
            {isScadCompiling ? 'Compiling...' : 'Compile & Update'}
          </button>
        </div>
      </div>
    </>
  );
}
