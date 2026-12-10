import { useMemo, useRef, useState } from 'react';
import { AudioWaveform, Download, Music, RefreshCw, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../store/useStore';
import { useDialogA11y } from '../hooks/useDialogA11y';
import { useEscapeToClose } from '../hooks/useEscapeToClose';
import { captureViewportPng } from '../utils/viewportCapture';
import { exportBaseName } from '../utils/exportBaseName';
import type { NoteCard } from '../utils/noteCards';
import {
  buildMeshVstPreset,
  discoverVstCandidates,
  pickDefaultVstCandidate,
} from '../utils/vstExporter';

export interface ExportVstModalProps {
  isOpen: boolean;
  onClose: () => void;
  noteCards: NoteCard[];
}

function formatKb(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return kb >= 100 ? `${Math.round(kb)} KB` : `${kb.toFixed(1)} KB`;
}

/** Exports the active acoustic instrument as a self-contained `.meshvst` v3 preset. */
export function ExportVstModal({ isOpen, onClose, noteCards }: ExportVstModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogA11y(dialogRef, isOpen);
  useEscapeToClose(isOpen, onClose);

  const { sceneGraph, activePreset, selectedNodeId } = useStore(
    useShallow((s) => ({
      sceneGraph: s.sceneGraph,
      activePreset: s.activePreset,
      selectedNodeId: s.selectedNodeId,
    })),
  );

  const candidates = useMemo(
    () => (isOpen ? discoverVstCandidates(sceneGraph) : []),
    [isOpen, sceneGraph],
  );

  const [selectedCandidateId, setSelectedCandidateId] = useState<string>(
    () => pickDefaultVstCandidate(sceneGraph, selectedNodeId)?.nodeId ?? '',
  );
  const [presetName, setPresetName] = useState<string>(() => {
    const best = pickDefaultVstCandidate(sceneGraph, selectedNodeId);
    const baseName = exportBaseName(noteCards, activePreset, sceneGraph.name);
    const niceName = baseName
      .replace(/[_-]+/g, ' ')
      .replace(/\b\w/g, (ch) => ch.toUpperCase());
    return niceName || best?.nodeName || 'Mesh Instrument';
  });
  const [description, setDescription] = useState<string>('');
  const [includePreview, setIncludePreview] = useState<boolean>(true);
  const [includeBodyIr, setIncludeBodyIr] = useState<boolean>(true);
  const [includeStringBank, setIncludeStringBank] = useState<boolean>(true);
  const [previewPng, setPreviewPng] = useState<string | null>(() => captureViewportPng(384, 224));
  const [exportError, setExportError] = useState<string | null>(null);

  const previewResult = useMemo(() => {
    if (!isOpen || candidates.length === 0) return { data: null, error: null as string | null };
    try {
      const data = buildMeshVstPreset(sceneGraph, {
        nodeId: selectedCandidateId || undefined,
        name: presetName.trim() || undefined,
        description: description.trim() || undefined,
        previewPngBase64: includePreview ? previewPng : null,
        includeBodyIr,
        includeStringBank,
      });
      return { data, error: null as string | null };
    } catch (err) {
      return {
        data: null,
        error: err instanceof Error ? err.message : 'Unable to analyze instrument acoustics.',
      };
    }
  }, [
    isOpen,
    candidates.length,
    sceneGraph,
    selectedCandidateId,
    presetName,
    description,
    includePreview,
    previewPng,
    includeBodyIr,
    includeStringBank,
  ]);

  if (!isOpen) return null;

  const activeCandidate = candidates.find((c) => c.nodeId === selectedCandidateId) ?? candidates[0] ?? null;
  const result = previewResult.data;
  const displayError = exportError || previewResult.error;
  const isStringKind =
    activeCandidate?.kind === 'bowed_string' || activeCandidate?.kind === 'plucked_string';

  const handleDownload = () => {
    if (!result) return;
    try {
      const blob = new Blob([result.json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = result.filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      onClose();
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Failed to write .meshvst file.');
    }
  };

  return (
    <div
      className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-vst-modal-title"
        className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xl max-w-lg w-full max-h-[90vh] flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-200"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-indigo-100 dark:bg-indigo-950/70 flex items-center justify-center text-indigo-600 dark:text-indigo-400">
              <AudioWaveform className="w-5 h-5" />
            </div>
            <div>
              <h2
                id="export-vst-modal-title"
                className="font-bold text-slate-800 dark:text-slate-100 text-base"
              >
                Export VST Instrument
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Self-contained <code className="font-mono">.meshvst</code> v3 physical-modeling preset
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="px-5 py-4 overflow-y-auto flex flex-col gap-4 text-xs">
          {candidates.length === 0 ? (
            <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/30 p-4 text-amber-800 dark:text-amber-200">
              Add at least one 3D body or acoustic instrument to the scene before exporting a VST preset.
            </div>
          ) : (
            <>
              {/* Instrument Selector */}
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="vst-instrument-select"
                  className="font-semibold text-slate-700 dark:text-slate-300"
                >
                  Instrument / Resonator Body
                </label>
                <select
                  id="vst-instrument-select"
                  value={selectedCandidateId}
                  onChange={(e) => setSelectedCandidateId(e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 rounded-lg text-xs outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  {candidates.map((c) => (
                    <option key={c.nodeId} value={c.nodeId}>
                      {c.nodeName} — {c.subtitle}
                    </option>
                  ))}
                </select>
              </div>

              {/* Preset Name */}
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="vst-preset-name"
                  className="font-semibold text-slate-700 dark:text-slate-300"
                >
                  Preset Name
                </label>
                <input
                  id="vst-preset-name"
                  type="text"
                  value={presetName}
                  onChange={(e) => setPresetName(e.target.value)}
                  placeholder="e.g. Cremonese Bowed Cello"
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 placeholder:text-slate-400 rounded-lg text-xs outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              {/* Description */}
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="vst-preset-desc"
                  className="font-semibold text-slate-700 dark:text-slate-300"
                >
                  Description <span className="font-normal text-slate-400">(optional)</span>
                </label>
                <textarea
                  id="vst-preset-desc"
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={result?.preset.description || 'Auto-generated from 3D geometry'}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 placeholder:text-slate-400 rounded-lg text-xs outline-none focus:ring-2 focus:ring-indigo-500 resize-none"
                />
              </div>

              {/* Preview + Physical Telemetry Card */}
              {result && (
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-800/50 p-3 flex flex-col gap-3">
                  <div className="flex items-start gap-3">
                    {includePreview && previewPng && (
                      <div className="relative shrink-0 group">
                        <img
                          src={previewPng}
                          alt="3D viewport preview"
                          className="w-28 h-16 object-cover rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-950"
                        />
                        <button
                          type="button"
                          onClick={() => setPreviewPng(captureViewportPng(384, 224))}
                          className="absolute bottom-1 right-1 p-1 rounded bg-slate-900/75 text-white opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
                          title="Refresh 3D viewport snapshot"
                        >
                          <RefreshCw className="w-3 h-3" />
                        </button>
                      </div>
                    )}

                    <div className="flex-1 min-w-0 flex flex-col gap-1">
                      <div className="flex items-center flex-wrap gap-1.5">
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-100 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 font-semibold text-[11px]">
                          <Music className="w-3 h-3" />
                          {result.summary.kindLabel}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-slate-200/80 dark:bg-slate-700 text-slate-700 dark:text-slate-200 font-mono text-[11px]">
                          {result.summary.fundamentalHz} Hz
                        </span>
                        {result.summary.hasBodyIr && (
                          <span className="px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 font-mono text-[11px]">
                            IR {result.summary.bodyIrTaps}t {result.summary.bodyIrChannels === 2 ? 'Stereo' : 'Mono'}
                          </span>
                        )}
                      </div>

                      <ul className="mt-1 space-y-0.5 text-[11px] text-slate-600 dark:text-slate-300">
                        {result.summary.detailLines.map((line, i) => (
                          <li key={i} className="truncate" title={line}>
                            {line}
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>

                  {result.summary.solverFeatures.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-2 border-t border-slate-200/70 dark:border-slate-700/60">
                      {result.summary.solverFeatures.map((feat) => (
                        <span
                          key={feat}
                          className="px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-[10px] font-mono text-slate-500 dark:text-slate-400"
                        >
                          {feat}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Export Options */}
              <div className="flex flex-col gap-2">
                <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={includePreview}
                    onChange={(e) => setIncludePreview(e.target.checked)}
                    className="rounded border-slate-300 dark:border-slate-600 text-indigo-600 focus:ring-indigo-500"
                  />
                  <span>Embed 3D viewport PNG snapshot (384×224)</span>
                </label>

                <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={includeBodyIr}
                    onChange={(e) => setIncludeBodyIr(e.target.checked)}
                    className="rounded border-slate-300 dark:border-slate-600 text-indigo-600 focus:ring-indigo-500"
                  />
                  <span>Embed 3D Vibro-Acoustic Body IR (48 kHz) when available</span>
                </label>

                {isStringKind && (
                  <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={includeStringBank}
                      onChange={(e) => setIncludeStringBank(e.target.checked)}
                      className="rounded border-slate-300 dark:border-slate-600 text-indigo-600 focus:ring-indigo-500"
                    />
                    <span>Include full multi-string keyboard bank</span>
                  </label>
                )}
              </div>
            </>
          )}

          {displayError && (
            <div className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-red-700 dark:text-red-300">
              {displayError}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-5 py-3.5 border-t border-slate-100 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/80 text-xs">
          <span className="text-slate-500 dark:text-slate-400 font-mono text-[11px] truncate max-w-[220px]">
            {result ? `${result.filename} · ${formatKb(result.json.length)}` : '—'}
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={onClose}
              className="px-3.5 py-2 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors font-semibold cursor-pointer"
            >
              Cancel
            </button>
            <button
              onClick={handleDownload}
              disabled={!result || !presetName.trim()}
              className="flex items-center gap-1.5 px-4 py-2 font-semibold text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg transition-colors cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Export .meshvst
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
