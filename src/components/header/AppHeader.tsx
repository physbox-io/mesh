import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Play, Square, Settings, X, RotateCcw, Trash2, CopyPlus, Info, Menu, Save, Download, Upload, Undo, Redo, PanelRight, Hammer, Sparkles, Sun, Moon, Image as ImageIcon, Share2, Braces, Cpu, Shapes, ChevronDown, AudioWaveform } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../store/useStore';
import { getPhysicsWorkerClient } from '../../store/physicsEngine';
import { useSoundStore } from '../../store/soundStore';
import { unlockAudioContext } from '../../utils/modalAudio';
import { usePanels } from '../../store/panelsStore';
import { findNodeById } from '../../utils/sceneTree';
import type { PresetActions } from '../../hooks/usePresetActions';
import { pressHistoryKey } from '../../utils/historyKeys';
import { SHOW_EXPORTS_EVENT } from '../BottomStatusBar';
import { AgentMachineBanner } from '../AgentMachineBanner';
import { UserProfileButton } from '../UserProfileButton';
import { AppLogo } from './AppLogo';
import { PresetPicker } from './PresetPicker';

/** The top bar: presets, Run/Reset, files and history, and the app's switches. */
export function AppHeader({
  presets, onExportJson, onExportVst, onImportJson, onShare, darkMode, onToggleDarkMode,
}: {
  presets: PresetActions;
  onExportJson: () => void;
  onExportVst: () => void;
  onImportJson: () => void;
  onShare: () => void;
  darkMode: boolean;
  onToggleDarkMode: () => void;
}) {
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exportMenuPos, setExportMenuPos] = useState<{ top: number; left: number } | null>(null);
  const exportBtnRef = useRef<HTMLButtonElement>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!exportMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (exportBtnRef.current?.contains(target) || exportMenuRef.current?.contains(target)) return;
      setExportMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExportMenuOpen(false);
    };
    const onScrollOrResize = () => setExportMenuOpen(false);
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [exportMenuOpen]);

  const toggleExportMenu = () => {
    if (exportMenuOpen) {
      setExportMenuOpen(false);
      return;
    }
    const rect = exportBtnRef.current?.getBoundingClientRect();
    if (rect) {
      const menuWidth = 236;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8));
      setExportMenuPos({ top: rect.bottom + 6, left });
    }
    setExportMenuOpen(true);
  };
  const { handleSavePresetClick } = presets;
  const {
    isLeftSidebarOpen, setLeftSidebarOpen: setIsLeftSidebarOpen,
    isPropertiesOpen, setPropertiesOpen: setIsPropertiesOpen,
    isCopilotOpen, setCopilotOpen,
    openDocs, openStlImport, openImageImport, openProfileImport, setPcbImportOpen,
  } = usePanels(useShallow((s) => ({
    isLeftSidebarOpen: s.isLeftSidebarOpen, setLeftSidebarOpen: s.setLeftSidebarOpen,
    isPropertiesOpen: s.isPropertiesOpen, setPropertiesOpen: s.setPropertiesOpen,
    isCopilotOpen: s.isCopilotOpen, setCopilotOpen: s.setCopilotOpen,
    openDocs: s.openDocs, openStlImport: s.openStlImport, openImageImport: s.openImageImport,
    openProfileImport: s.openProfileImport, setPcbImportOpen: s.setPcbImportOpen,
  })));
  const {
    isPlaying, togglePlay, isLoaded, resetSimulation,
    isSettingsOpen, setSettingsOpen,
    selectedNodeId, hasExtraSelected, geomFocused, sculptNodeId, latticeNodeId,
    canUndo, canRedo, hasSelectedNode,
  } = useStore(useShallow((s) => ({
    isPlaying: s.isPlaying, togglePlay: s.togglePlay, isLoaded: s.isLoaded, resetSimulation: s.resetSimulation,
    isSettingsOpen: s.isSettingsOpen, setSettingsOpen: s.setSettingsOpen,
    selectedNodeId: s.selectedNodeId, hasExtraSelected: s.extraSelectedIds.length > 0, geomFocused: s.geomFocused,
    sculptNodeId: s.sculptNodeId, latticeNodeId: s.latticeNodeId,
    canUndo: s.undoStack.length > 0, canRedo: s.redoStack.length > 0,
    hasSelectedNode: Boolean(s.selectedNodeId && findNodeById(s.sceneGraph.nodes, s.selectedNodeId)),
  })));
  const soundEnabled = useSoundStore((s) => s.soundEnabled);
  return (
    <>
      {/*
        Below `lg` the bar wraps onto as many rows as it needs rather than
        squeezing. Everything in here is a file operation, an export or a
        simulation control — deciding on the operator's behalf that they will
        not want to export an STL on a phone is how a mobile layout ends up
        being a demo of the app rather than the app.
      */}
      <header className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-3 md:px-6 py-2 flex items-center justify-between shadow-xs z-10 transition-colors shrink-0 max-xl:flex-wrap max-xl:justify-start max-xl:gap-y-1.5">
        {/* Left: Logo, Title & Preset Selector */}
        <div className="flex items-center gap-2 md:gap-4 min-w-0 max-lg:w-full">
          {/* Mobile Sidebar Toggle */}
          <button
            onClick={() => setIsLeftSidebarOpen(!isLeftSidebarOpen)}
            className="p-1.5 rounded-md text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-200 transition-colors md:hidden focus:outline-none cursor-pointer flex-shrink-0"
            title="Toggle Sidebar"
          >
            {isLeftSidebarOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
          </button>

          {/* Logo & Title */}
          <AppLogo />

          <div className="h-5 w-px bg-slate-200 dark:bg-slate-800 hidden md:block" />

          <PresetPicker presets={presets} />
        </div>

        {/* Center/Right: Simulation Toolbar & Files */}
        <div className="flex items-center gap-2 md:gap-3 min-w-0 max-lg:w-full max-lg:flex-wrap max-lg:justify-between max-lg:gap-y-1.5">
          {/* Simulation Controller Block */}
          <div data-tour="sim-run" className={`flex items-center max-lg:shrink-0 p-0.5 rounded-lg border transition-all duration-300 ${
            isPlaying
              ? 'bg-emerald-50/80 dark:bg-emerald-950/35 border-emerald-400/60 dark:border-emerald-500/40 shadow-[0_0_12px_-2px_rgba(16,185,129,0.28)]'
              : 'bg-slate-100 dark:bg-slate-800/80 border-slate-200/80 dark:border-slate-700/60 shadow-inner'
          }`}>
            {/* Simulate / Stop */}
            <button 
              onClick={() => {
                if (!isPlaying && soundEnabled) {
                  unlockAudioContext();
                  getPhysicsWorkerClient().setSound(true);
                }
                togglePlay();
              }}
              disabled={!isLoaded}
              className={`flex items-center justify-center gap-1.5 px-3 py-1 rounded-md font-semibold text-xs transition-all disabled:opacity-50 flex-shrink-0 cursor-pointer ${
                isPlaying
                  ? 'bg-red-500 hover:bg-red-600 text-white shadow-xs'
                  : 'hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-100'
              }`}
              title={isPlaying ? "Stop Simulation" : "Start Simulation"}
            >
              {isPlaying ? <Square className="w-3 h-3" /> : <Play className="w-3 h-3 text-emerald-500 dark:text-emerald-400" />}
              <span className="hidden md:inline">{isPlaying ? 'Stop' : 'Run'}</span>
            </button>

            {/* Reset */}
            <button 
              onClick={resetSimulation}
              disabled={!isLoaded}
              className="flex items-center justify-center gap-1.5 px-3 py-1 rounded-md font-semibold text-xs hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition-colors disabled:opacity-50 flex-shrink-0 cursor-pointer"
              title="Reset Simulation"
            >
              <RotateCcw className="w-3 h-3" />
              <span className="hidden md:inline">Reset</span>
            </button>
          </div>

          {/* Make: the same control, in the same place, in every PhysBox app. Exporting
              is done from the status bar, beside the machine it is exported for, so this
              sends people there. */}
          <div className="flex items-center max-lg:shrink-0 bg-slate-100 dark:bg-slate-800/80 p-0.5 rounded-lg border border-slate-200/80 dark:border-slate-700/60 shadow-inner">
            <button
              onClick={() => window.dispatchEvent(new CustomEvent(SHOW_EXPORTS_EVENT))}
              className="flex items-center justify-center gap-1.5 px-3 py-1 rounded-md font-semibold text-xs hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-100 transition-all cursor-pointer"
              title="Make this on a printer, laser or router. The options are on the bottom bar, beside the machine and material they depend on."
            >
              <Hammer className="w-3 h-3 text-amber-500 dark:text-amber-400" />
              <span className="hidden md:inline">Make</span>
            </button>
          </div>

          {/* Files Segmented Group */}
          <div className="flex items-center max-md:flex-1 max-md:min-w-0 max-md:overflow-x-auto max-md:[scrollbar-width:none] max-md:[&::-webkit-scrollbar]:hidden [&>button]:shrink-0 bg-slate-100 dark:bg-slate-800/80 p-0.5 rounded-lg border border-slate-200/80 dark:border-slate-700/60 shadow-inner">
            <button 
              onClick={handleSavePresetClick}
              className="flex items-center justify-center p-1 rounded-md hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition-colors focus:outline-none cursor-pointer"
              title="Save scene (Ctrl+S)"
            >
              <Save className="w-3.5 h-3.5" />
            </button>

            <button
              onClick={() => useStore.getState().duplicateSelection()}
              disabled={!selectedNodeId || isPlaying}
              className="flex items-center justify-center p-1 rounded-md hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 disabled:opacity-30 disabled:hover:bg-transparent transition-colors focus:outline-none cursor-pointer"
              title={selectedNodeId ? "Duplicate selected item into the middle of the view (Ctrl+D). Ctrl+C / Ctrl+V copy and paste, also between scenes" : "No item selected"}
            >
              <CopyPlus className="w-3.5 h-3.5" />
            </button>

            <button
              onClick={() => {
                if (selectedNodeId) useStore.getState().deleteSelectionOrFocusedGeom();
              }}
              disabled={!selectedNodeId}
              className="flex items-center justify-center p-1 rounded-md hover:bg-red-50 dark:hover:bg-red-950/40 text-red-500 disabled:opacity-30 disabled:hover:bg-transparent transition-colors focus:outline-none cursor-pointer"
              title={
                selectedNodeId
                  ? geomFocused && !hasExtraSelected
                    ? "Delete selected sub-shape (Delete / Backspace)"
                    : "Delete selected item (Delete / Backspace)"
                  : "No item selected"
              }
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>

            <button
              ref={exportBtnRef}
              onClick={toggleExportMenu}
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
              className={`flex items-center justify-center gap-0.5 px-1.5 py-1 rounded-md text-xs font-medium transition-colors focus:outline-none cursor-pointer ${
                exportMenuOpen
                  ? 'bg-slate-200 dark:bg-slate-700 text-slate-900 dark:text-slate-100'
                  : 'hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300'
              }`}
              title="Export (JSON, VST)"
            >
              <Download className="w-3.5 h-3.5" />
              <ChevronDown className="w-2.5 h-2.5 opacity-70" />
            </button>

            {exportMenuOpen && exportMenuPos && createPortal(
              <div
                ref={exportMenuRef}
                role="menu"
                aria-label="Export options"
                style={{ top: exportMenuPos.top, left: exportMenuPos.left }}
                className="fixed z-50 w-[236px] rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 shadow-xl p-1.5 flex flex-col gap-0.5 animate-in fade-in zoom-in-95 duration-150"
              >
                <button
                  role="menuitem"
                  onClick={() => {
                    setExportMenuOpen(false);
                    onExportJson();
                  }}
                  className="w-full flex items-start gap-2.5 px-2.5 py-2 rounded-lg text-left hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                >
                  <Braces className="w-4 h-4 mt-0.5 shrink-0 text-slate-500 dark:text-slate-400" />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                      JSON <span className="font-mono font-normal text-slate-400">.json</span>
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Scene graph, notes &amp; chat
                    </div>
                  </div>
                </button>
                <button
                  role="menuitem"
                  onClick={() => {
                    setExportMenuOpen(false);
                    onExportVst();
                  }}
                  className="w-full flex items-start gap-2.5 px-2.5 py-2 rounded-lg text-left hover:bg-indigo-50 dark:hover:bg-indigo-950/50 transition-colors cursor-pointer"
                >
                  <AudioWaveform className="w-4 h-4 mt-0.5 shrink-0 text-indigo-500 dark:text-indigo-400" />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                      VST Instrument <span className="font-mono font-normal text-slate-400">.meshvst</span>
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Physical-modeling preset &amp; 3D IR
                    </div>
                  </div>
                </button>
              </div>,
              document.body,
            )}

            {/* Share: a link with the scene inside it. Next to the JSON
                download because it is one — the same scene, addressed to a
                browser instead of a disk. */}
            <button
              onClick={onShare}
              className="flex items-center justify-center p-1 rounded-md hover:bg-slate-200 dark:hover:bg-slate-700 text-sky-600 dark:text-sky-400 transition-colors focus:outline-none cursor-pointer"
              title="Copy a share link — the scene travels inside it"
            >
              <Share2 className="w-3.5 h-3.5" />
            </button>

            <button
              onClick={() => openImageImport()}
              className="flex items-center justify-center p-1 rounded-md hover:bg-slate-200 dark:hover:bg-slate-700 text-fuchsia-600 dark:text-fuchsia-400 transition-colors focus:outline-none cursor-pointer"
              title="Import Image as 3D Relief (heightmap)"
            >
              <ImageIcon className="w-3.5 h-3.5" />
            </button>

            <button
              onClick={() => openProfileImport()}
              className="flex items-center justify-center p-1 rounded-md hover:bg-slate-200 dark:hover:bg-slate-700 text-emerald-600 dark:text-emerald-400 transition-colors focus:outline-none cursor-pointer"
              title="Import a profile: an SVG, or the outline of a part traced from a photo or logo, made into a flat part"
            >
              <Shapes className="w-3.5 h-3.5" />
            </button>

            <button
              onClick={() => openStlImport()}
              className="flex items-center justify-center p-1 rounded-md hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition-colors focus:outline-none cursor-pointer"
              title="Import STL (3D file)"
            >
              <Upload className="w-3.5 h-3.5" />
            </button>

            <button
              onClick={() => setPcbImportOpen(true)}
              className="flex items-center justify-center p-1 rounded-md hover:bg-slate-200 dark:hover:bg-slate-700 text-teal-600 dark:text-teal-400 transition-colors focus:outline-none cursor-pointer"
              title="Import a PCB (from Volt, or a stock board) and build an enclosure with standoffs and front-panel cutouts around it"
            >
              <Cpu className="w-3.5 h-3.5" />
            </button>

            <button
              onClick={onImportJson}
              className="flex items-center justify-center p-1 rounded-md hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition-colors focus:outline-none cursor-pointer"
              title="Import JSON"
            >
              <Braces className="w-3.5 h-3.5" />
            </button>

            {/* The buttons press Ctrl+Z rather than calling the store, so they
                do exactly what the keys do: while sculpt or lattice is open
                that is the tool's own last step, falling through to the
                document once the tool's history is spent. Calling undo()
                directly stepped the document back from under the tool and
                threw its history away. */}
            <button
              onClick={() => pressHistoryKey(false)}
              disabled={!canUndo && !sculptNodeId && !latticeNodeId}
              className="flex items-center justify-center p-1 rounded-md hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 disabled:opacity-30 disabled:hover:bg-transparent transition-colors focus:outline-none cursor-pointer"
              title="Undo"
            >
              <Undo className="w-3.5 h-3.5" />
            </button>

            <button
              onClick={() => pressHistoryKey(true)}
              disabled={!canRedo && !sculptNodeId && !latticeNodeId}
              className="flex items-center justify-center p-1 rounded-md hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 disabled:opacity-30 disabled:hover:bg-transparent transition-colors focus:outline-none cursor-pointer"
              title="Redo"
            >
              <Redo className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Right Utilities (Dark Mode, Docs, Settings, Copilot, User Profile, GitHub) */}
          <div data-tour="copilot-docs" className="flex items-center justify-end gap-1.5 max-sm:gap-1 shrink-0">
            {/* Dark Mode Toggle - immediately left of Docs button */}
            <button
              onClick={onToggleDarkMode}
              className="flex items-center justify-center w-8 h-8 rounded-full border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors focus:outline-none flex-shrink-0 cursor-pointer shadow-xs"
              title={darkMode ? "Switch to Light Mode" : "Switch to Dark Mode"}
            >
              {darkMode ? <Sun className="w-4 h-4 text-amber-500" /> : <Moon className="w-4 h-4 text-indigo-500 dark:text-indigo-400" />}
            </button>

            {/*
              Properties inspector — a permanent column at `lg`, a drawer below
              it, opened from here. The mirror of the hierarchy hamburger on the
              other end of the bar: one button for the palette going in, one for
              the inspector coming out. Disabled rather than hidden with nothing
              selected, so the bar does not reflow as things are picked and
              dropped, and the button says why it is dark.
            */}
            <button
              onClick={() => setIsPropertiesOpen(!isPropertiesOpen)}
              disabled={!hasSelectedNode || isPlaying}
              className={`lg:hidden flex items-center justify-center w-8 h-8 rounded-full border transition-colors focus:outline-none flex-shrink-0 cursor-pointer shadow-xs disabled:opacity-40 disabled:cursor-not-allowed ${
                isPropertiesOpen
                  ? 'bg-blue-100 border-blue-400 text-blue-700 dark:bg-blue-950 dark:border-blue-700 dark:text-blue-400'
                  : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900'
              }`}
              title={isPlaying ? 'Stop the simulation to edit properties' : hasSelectedNode ? 'Properties' : 'Select a component to see its properties'}
            >
              <PanelRight className="w-4 h-4" />
            </button>

            {/* Docs (Info) */}
            <button
              onClick={() => openDocs('quickref')}
              className="flex items-center justify-center w-8 h-8 rounded-full border border-indigo-200 dark:border-indigo-800 text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-950/30 hover:bg-indigo-100 dark:hover:bg-indigo-900/40 transition-colors focus:outline-none flex-shrink-0 cursor-pointer shadow-xs"
              title="Documentation"
            >
              <Info className="w-4 h-4" />
            </button>

            {/* Settings */}
            <button 
              onClick={() => setSettingsOpen(!isSettingsOpen)}
              className={`flex items-center justify-center w-8 h-8 rounded-full border transition-colors focus:outline-none flex-shrink-0 cursor-pointer shadow-xs ${
                isSettingsOpen 
                  ? 'bg-blue-100 border-blue-400 text-blue-700 dark:bg-blue-950 dark:border-blue-700 dark:text-blue-400' 
                  : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
              title="Global Settings"
            >
              <Settings className="w-4 h-4" />
            </button>

            {/* AI Copilot */}
            <button
              onClick={() => setCopilotOpen(!isCopilotOpen)}
              className={`flex items-center justify-center w-8 h-8 rounded-full border transition-colors focus:outline-none flex-shrink-0 cursor-pointer shadow-xs ${
                isCopilotOpen 
                  ? 'bg-blue-100 border-blue-400 text-blue-700 dark:bg-blue-950 dark:border-blue-700 dark:text-blue-400' 
                  : 'border-indigo-200 dark:border-indigo-800 text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-950/30 hover:bg-indigo-100 dark:hover:bg-indigo-900/40'
              }`}
              title="AI Copilot"
            >
              <Sparkles className="w-4 h-4" />
            </button>

            {/* User Profile & Cloud Sync */}
            {/* Whether Claude may move the machine — see AgentMachineBanner */}
            <AgentMachineBanner />

            <UserProfileButton />

            {/* GitHub */}
            <a
              href="https://github.com/physbox-io/mesh"
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center justify-center w-8 h-8 rounded-full border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors focus:outline-none flex-shrink-0 cursor-pointer shadow-xs"
              title="View on GitHub"
            >
              <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4"/><path d="M9 18c-4.51 2-5-2-7-2"/></svg>
            </a>
          </div>
        </div>
      </header>
    </>
  );
}
