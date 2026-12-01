import { Dices, Settings, X } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import type { BackgroundId, BadlyMadeLevel, ShakeLevel } from '../../types/scene';
import { BACKGROUND_OPTIONS } from '../../store/sceneEnvironment';
import { SHAKE_PROFILES } from '../../utils/shakeSignal';
import { BADLY_MADE_PROFILES } from '../../utils/imperfection';
import { useStore } from '../../store/useStore';
import { getPhysicsWorkerClient } from '../../store/physicsEngine';
import { useSoundStore } from '../../store/soundStore';
import { playModalImpact, unlockAudioContext } from '../../utils/modalAudio';
import { useViewQuality } from '../../store/viewQualityStore';
import { SliderValue } from '../SliderValue';
import { RangeInput } from '../RangeInput';
import { DocsInfoButton } from '../docs/DocsInfoButton';
import { useLlmSettings } from '../../hooks/useLlmSettings';

/**
 * The Environment popover: view quality, gravity, wind, drag, the floor,
 * simulation and mold fidelity, and the copilot's keys, model and reply budget.
 *
 * Mounted all the time and empty while closed, so the copilot settings are
 * read (and the live model lists fetched) when the app opens, not on first
 * opening this.
 */
export function SettingsPopover() {
  const isSettingsOpen = useStore((s) => s.isSettingsOpen);
  const llm = useLlmSettings(isSettingsOpen);
  if (!isSettingsOpen) return null;
  return <SettingsPopoverBody llm={llm} />;
}

function SettingsPopoverBody({ llm }: { llm: ReturnType<typeof useLlmSettings> }) {
  const hiRes = useViewQuality(s => s.hiRes);
  const setHiRes = useViewQuality(s => s.setHiRes);
  const soundEnabled = useSoundStore((s) => s.soundEnabled);
  const toggleSound = useSoundStore((s) => s.toggleSound);
  const simFidelity = useStore((s) => s.sceneGraph.simFidelity ?? 'standard');
  const setSimFidelity = useStore((s) => s.setSimFidelity);
  const badlyMade = useStore((s) => s.sceneGraph.badlyMade ?? 'off');
  const badlyMadeSeed = useStore((s) => s.sceneGraph.badlyMadeSeed ?? 1);
  const setBadlyMade = useStore((s) => s.setBadlyMade);
  const rerollBadlyMadeSeed = useStore((s) => s.rerollBadlyMadeSeed);
  const highFidelity = simFidelity === 'print';
  const {
    setSettingsOpen,
    gravityZ, windX, windY, windGusting, density, floorFriction, floorBounce, background, shake, setEnvironment,
  } = useStore(useShallow((s) => ({
    setSettingsOpen: s.setSettingsOpen,
    gravityZ: s.gravityZ, windX: s.windX, windY: s.windY, windGusting: s.windGusting, density: s.density, floorFriction: s.floorFriction, floorBounce: s.floorBounce, background: s.background, shake: s.shake, setEnvironment: s.setEnvironment,
  })));
  return (
    /* Anchored to the settings button on a desktop. Below `lg` there is
       nothing reliable to anchor to — the header wraps, so the button
       moves — and a 16rem popover in the corner of a phone is mostly
       off-screen anyway, so it becomes a centred sheet instead. */
    <div className="absolute top-4 right-6 w-[17rem] max-h-[calc(100dvh-5rem)] flex flex-col max-lg:inset-x-2 max-lg:right-auto max-lg:top-1/2 max-lg:-translate-y-1/2 max-lg:w-auto max-lg:max-h-[80dvh] glass-panel rounded-lg py-4 pl-4 pr-2 z-30 max-lg:z-50 shadow-lg border border-slate-200 dark:border-slate-800 bg-white/90 dark:bg-slate-900/90 text-slate-800 dark:text-slate-100">
      <h3 className="font-semibold text-sm mb-3 pr-2 shrink-0 flex items-center justify-between text-slate-800 dark:text-slate-100">
        <span className="flex items-center gap-2"><Settings className="w-4 h-4 text-slate-500 dark:text-slate-400" /> Environment</span>
        <button aria-label="Close" title="Close" onClick={() => setSettingsOpen(false)}><X className="w-4 h-4 text-slate-400 dark:text-slate-500 hover:text-slate-600 dark:hover:text-slate-300 cursor-pointer" /></button>
      </h3>
      <div className="flex flex-col gap-4 overflow-y-auto overscroll-contain [scrollbar-gutter:stable] pr-2 min-h-0">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5">
            <span id="hiResLabel" className="text-xs font-medium text-slate-500 dark:text-slate-400" title="Antialiasing, tone mapping and smoother curves. Turn off if the viewport is slow.">Hi-Res</span>
            <DocsInfoButton tab="environment" />
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={hiRes}
            aria-labelledby="hiResLabel"
            title="Antialiasing, tone mapping and smoother curves. Turn off if the viewport is slow."
            onClick={() => setHiRes(!hiRes)}
            className={`relative inline-flex h-4 w-7 shrink-0 cursor-pointer items-center rounded-full transition-colors ${hiRes ? 'bg-blue-500' : 'bg-slate-300 dark:bg-slate-700'}`}
          >
            <span className={`inline-block h-3 w-3 rounded-full bg-white shadow transition-transform ${hiRes ? 'translate-x-3.5' : 'translate-x-0.5'}`} />
          </button>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5">
            <span id="soundEnabledLabel" className="text-xs font-medium text-slate-500 dark:text-slate-400" title="3D vibro-acoustic impulse responses, modal impacts, taut plucked/bowed strings, and wind/brass bore synthesis (muted by default).">Sound</span>
            <DocsInfoButton tab="sound" />
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={soundEnabled}
            aria-labelledby="soundEnabledLabel"
            title={soundEnabled ? 'Mute physical simulation audio' : 'Enable physical modal impact, string, and wind audio'}
            onClick={() => {
              const next = !soundEnabled;
              if (next) {
                unlockAudioContext();
                playModalImpact(
                  {
                    fundamentalHz: 1046.5,
                    overtoneRatio: 2.32,
                    regime: 'plate',
                    material: { label: 'Crystal Glass', density: 2500, modulusGPa: 72, qualityQ: 1350, brightness: 0.80 },
                    contactDurationSec: 0.00035,
                    modes: [
                      { freqHz: 1046.5, gain: 0.52, decaySec: 1.95 },
                      { freqHz: 1048.1, gain: 0.24, decaySec: 1.80 },
                      { freqHz: 2428.0, gain: 0.30, decaySec: 1.15 },
                      { freqHz: 2430.6, gain: 0.12, decaySec: 1.05 },
                      { freqHz: 4301.0, gain: 0.14, decaySec: 0.62 },
                      { freqHz: 6551.0, gain: 0.06, decaySec: 0.34 },
                    ],
                  },
                  0.22,
                );
              }
              toggleSound();
              getPhysicsWorkerClient().setSound(next);
            }}
            className={`relative inline-flex h-4 w-7 shrink-0 cursor-pointer items-center rounded-full transition-colors ${soundEnabled ? 'bg-violet-500' : 'bg-slate-300 dark:bg-slate-700'}`}
          >
            <span className={`inline-block h-3 w-3 rounded-full bg-white shadow transition-transform ${soundEnabled ? 'translate-x-3.5' : 'translate-x-0.5'}`} />
          </button>
        </div>
        <div className="flex flex-col gap-1">
          <label
            htmlFor="envBackground"
            className="text-xs font-medium text-slate-500 dark:text-slate-400"
            title="Visual skybox and realistic-scale backdrop scenery for renders (non-interactive; does not affect physics or exports)."
          >
            Background
          </label>
          <select
            id="envBackground"
            value={background}
            onChange={(e) => setEnvironment({ background: e.target.value as BackgroundId })}
            title={BACKGROUND_OPTIONS.find((o) => o.id === background)?.description}
            className="w-full px-2 py-1.5 text-xs border border-slate-200 dark:border-slate-800 rounded bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 shadow-inner focus:outline-none focus:ring-1 focus:ring-blue-500 cursor-pointer"
          >
            {BACKGROUND_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-xs font-medium text-slate-500 dark:text-slate-400 flex justify-between">Gravity Z <SliderValue value={gravityZ} onChange={(v) => setEnvironment({gravityZ: v})} decimals={1} unit="m/s²" min={-20} max={20} /></label>
          <RangeInput min="-20" max="20" step="0.1" value={gravityZ} onChange={(v) => setEnvironment({gravityZ: v})} className="w-full accent-blue-500 cursor-pointer" />
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-xs font-medium text-slate-500 dark:text-slate-400 flex justify-between">Wind X <SliderValue value={windX} onChange={(v) => setEnvironment({windX: v})} decimals={1} unit="m/s" min={-10} max={10} /></label>
          <RangeInput min="-10" max="10" step="0.1" value={windX} onChange={(v) => setEnvironment({windX: v})} className="w-full accent-blue-500 cursor-pointer" />
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-xs font-medium text-slate-500 dark:text-slate-400 flex justify-between">Wind Y <SliderValue value={windY} onChange={(v) => setEnvironment({windY: v})} decimals={1} unit="m/s" min={-10} max={10} /></label>
          <RangeInput min="-10" max="10" step="0.1" value={windY} onChange={(v) => setEnvironment({windY: v})} className="w-full accent-blue-500 cursor-pointer" />
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5">
            <span id="windGustingLabel" className="text-xs font-medium text-slate-500 dark:text-slate-400" title="Vary wind speed and crosswind with turbulent gusts instead of a steady constant breeze.">Wind Gusting</span>
            <DocsInfoButton tab="environment" />
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={windGusting}
            aria-labelledby="windGustingLabel"
            title="Vary wind speed and crosswind with turbulent gusts instead of a steady constant breeze."
            onClick={() => setEnvironment({ windGusting: !windGusting })}
            className={`relative inline-flex h-4 w-7 shrink-0 cursor-pointer items-center rounded-full transition-colors ${windGusting ? 'bg-blue-500' : 'bg-slate-300 dark:bg-slate-700'}`}
          >
            <span className={`inline-block h-3 w-3 rounded-full bg-white shadow transition-transform ${windGusting ? 'translate-x-3.5' : 'translate-x-0.5'}`} />
          </button>
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-xs font-medium text-slate-500 dark:text-slate-400 flex justify-between">Air Density (Drag) <SliderValue value={density} onChange={(v) => setEnvironment({density: v})} decimals={2} unit="kg/m³" min={0} max={5} /></label>
          <RangeInput min="0" max="5" step="0.01" value={density} onChange={(v) => setEnvironment({density: v})} className="w-full accent-blue-500 cursor-pointer" />
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-xs font-medium text-slate-500 dark:text-slate-400 flex justify-between">Floor Friction <SliderValue value={floorFriction} onChange={(v) => setEnvironment({floorFriction: v})} decimals={2} min={0} max={2} /></label>
          <RangeInput min="0" max="2" step="0.01" value={floorFriction} onChange={(v) => setEnvironment({floorFriction: v})} className="w-full accent-blue-500 cursor-pointer" />
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-xs font-medium text-slate-500 dark:text-slate-400 flex justify-between">Floor Bounciness <SliderValue value={floorBounce ?? 0} onChange={(v) => setEnvironment({floorBounce: v})} decimals={2} min={0} max={1} /></label>
          <RangeInput min="0" max="1" step="0.01" value={floorBounce ?? 0} onChange={(v) => setEnvironment({floorBounce: v})} className="w-full accent-blue-500 cursor-pointer" />
        </div>
        {/* High fidelity: stiff contact and exact pin-and-hole collision for
            millimetre clearances, plus rigid molds sampled twice as fine. A
            property of the scene, so it is undone and saved with it. */}
        <div className="flex items-center justify-between gap-2">
          <span id="highFidelityLabel" className="text-xs font-medium text-slate-500 dark:text-slate-400" title="Stiff contact and exact pin-and-hole collision for millimetre clearances, plus rigid molds sampled twice as fine (larger files, slower to build).">High Fidelity</span>
          <button
            type="button"
            role="switch"
            aria-checked={highFidelity}
            aria-labelledby="highFidelityLabel"
            title="Stiff contact and exact pin-and-hole collision for millimetre clearances, plus rigid molds sampled twice as fine (larger files, slower to build)."
            onClick={() => setSimFidelity(highFidelity ? 'standard' : 'print')}
            className={`relative inline-flex h-4 w-7 shrink-0 cursor-pointer items-center rounded-full transition-colors ${highFidelity ? 'bg-blue-500' : 'bg-slate-300 dark:bg-slate-700'}`}
          >
            <span className={`inline-block h-3 w-3 rounded-full bg-white shadow transition-transform ${highFidelity ? 'translate-x-3.5' : 'translate-x-0.5'}`} />
          </button>
        </div>
        <div className="flex flex-col gap-1">
          <span className="flex items-center gap-1.5">
            <label
              htmlFor="envShake"
              className="text-xs font-medium text-slate-500 dark:text-slate-400"
              title="Apply base-excitation shaking to the world: from a super-light symmetry breaker (tips balls off ropes) up to Max Richter Scale."
            >
              Shake
            </label>
            <DocsInfoButton tab="realism" />
          </span>
          <select
            id="envShake"
            value={shake}
            onChange={(e) => setEnvironment({ shake: e.target.value as ShakeLevel })}
            title={SHAKE_PROFILES.find((o) => o.id === shake)?.description}
            className="w-full px-2 py-1.5 text-xs border border-slate-200 dark:border-slate-800 rounded bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 shadow-inner focus:outline-none focus:ring-1 focus:ring-blue-500 cursor-pointer"
          >
            {SHAKE_PROFILES.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-1">
            <span className="flex items-center gap-1.5">
              <label
                htmlFor="envBadlyMade"
                className="text-xs font-medium text-slate-500 dark:text-slate-400"
                title="Simulate imperfect construction: crooked assembly, flimsy joints, part tolerances, material flaws, and fragile garment seams. Never alters exported CAD geometry."
              >
                Build Quality
              </label>
              <DocsInfoButton tab="realism" />
            </span>
            {badlyMade !== 'off' && (
              <button
                type="button"
                onClick={rerollBadlyMadeSeed}
                title={`Re-roll random build flaws (current seed #${badlyMadeSeed})`}
                className="flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 cursor-pointer"
              >
                <Dices className="w-3 h-3" /> #{badlyMadeSeed}
              </button>
            )}
          </div>
          <select
            id="envBadlyMade"
            value={badlyMade}
            onChange={(e) => setBadlyMade(e.target.value as BadlyMadeLevel)}
            title={BADLY_MADE_PROFILES.find((o) => o.id === badlyMade)?.description}
            className="w-full px-2 py-1.5 text-xs border border-slate-200 dark:border-slate-800 rounded bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 shadow-inner focus:outline-none focus:ring-1 focus:ring-blue-500 cursor-pointer"
          >
            {BADLY_MADE_PROFILES.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
        <div className="pt-2.5 border-t border-slate-200 dark:border-slate-800 flex flex-col gap-2.5">
          <div className="flex flex-col gap-1">
            <label htmlFor="geminiApiKey" className="text-[10px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider flex items-center gap-1">
              🔑 Google Gemini API Key
            </label>
            <input 
              type="password" 
              id="geminiApiKey"
              value={llm.settingsGeminiKey} 
              onChange={(e) => llm.handleUpdateGeminiKeyInSettings(e.target.value)} 
              placeholder="Paste AIzaSy... here" 
              className="w-full px-2 py-1.5 text-xs border border-slate-200 dark:border-slate-800 rounded bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 shadow-inner focus:outline-none focus:ring-1 focus:ring-blue-500 font-mono" 
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="claudeApiKey" className="text-[10px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider flex items-center gap-1">
              🔑 Anthropic Claude API Key
            </label>
            <input 
              type="password" 
              id="claudeApiKey"
              value={llm.settingsClaudeKey} 
              onChange={(e) => llm.handleUpdateClaudeKeyInSettings(e.target.value)} 
              placeholder="Paste sk-ant-... here" 
              className="w-full px-2 py-1.5 text-xs border border-slate-200 dark:border-slate-800 rounded bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 shadow-inner focus:outline-none focus:ring-1 focus:ring-amber-500 font-mono" 
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="geminiModel" className="text-[10px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider flex items-center gap-1">
              🤖 Copilot AI Model
            </label>
            <select 
              id="geminiModel"
              value={llm.settingsSelectedModel} 
              onChange={(e) => llm.selectModel(e.target.value)} 
              className="w-full px-2 py-1.5 text-xs border border-slate-200 dark:border-slate-800 rounded bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 shadow-inner focus:outline-none focus:ring-1 focus:ring-blue-500 cursor-pointer" 
            >
              <optgroup label="Google Gemini">
                {llm.liveSettingsGeminiModels.length > 0 ? (
                  llm.liveSettingsGeminiModels.map(m => (
                    <option key={m.id} value={m.id}>{m.name}</option>
                  ))
                ) : (
                  <>
                    <option value="gemini-3.6-flash">Gemini 3.6 Flash (Recommended)</option>
                    <option value="gemini-3.5-flash">Gemini 3.5 Flash</option>
                    <option value="gemini-2.5-flash">Gemini 2.5 Flash</option>
                  </>
                )}
              </optgroup>
              <optgroup label="Anthropic Claude">
                {llm.liveSettingsClaudeModels.length > 0 ? (
                  llm.liveSettingsClaudeModels.map(m => (
                    <option key={m.id} value={m.id}>{m.name}</option>
                  ))
                ) : (
                  <>
                    <option value="claude-opus-5">Claude Opus 5</option>
                    <option value="claude-sonnet-5">Claude Sonnet 5</option>
                    <option value="claude-fable-5">Claude Fable 5</option>
                    <option value="claude-3-7-sonnet-20250219">Claude 3.7 Sonnet</option>
                    <option value="claude-3-5-sonnet-20241022">Claude 3.5 Sonnet</option>
                  </>
                )}
              </optgroup>
            </select>
          </div>
        </div>
      </div>
    </div>
  );
}
