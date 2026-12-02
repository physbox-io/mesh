import { Trash2 } from 'lucide-react';
import { useStore } from '../../store/useStore';
import { geomIsRebuilt } from '../../utils/generatedGeoms';
import { useTreeView } from '../../store/treeViewStore';
import { sliderSpan } from '../../utils/sliderSpan';
import type { SceneGeom, SceneNode } from '../../types/scene';
import { SliderValue } from '../SliderValue';
import { RangeInput } from '../RangeInput';
import { SettledColorInput } from '../SettledInputs';
import { DocsInfoButton } from '../docs/DocsInfoButton';
import { MaterialCard } from './MaterialCard';
import { CouplingCard } from './CouplingCard';
import { displayedGeomMass, primitiveVolume } from '../../utils/geomMassDisplay';
import { getStickyRotation } from '../../utils/geom';
import * as THREE from 'three';

/** A geom's rotation in degrees, read from euler or, failing that, its quat (w, x, y, z). */
function geomEuler(geom: SceneGeom): [number, number, number] {
  if (geom.quat && geom.quat.length === 4) {
    const [w, x, y, z] = geom.quat;
    const e = new THREE.Euler().setFromQuaternion(new THREE.Quaternion(x, y, z, w).normalize(), 'XYZ');
    const deg = (r: number) => Math.round((r * 180) / Math.PI * 100) / 100;
    return [deg(e.x), deg(e.y), deg(e.z)];
  }
  const e = geom.euler ?? [0, 0, 0];
  return [e[0] ?? 0, e[1] ?? 0, e[2] ?? 0];
}

/**
 * The active sub-geom's properties, split by inspector tab: its colour on
 * Main, its offset on Shape, its mass, contact and material on Physics. Main
 * puts SubGeomSelector above Resize itself; the other tabs get it here.
 */
export function GeomPropertiesCard({ node: selectedNode, part }: { node: SceneNode; part: 'main' | 'shape' | 'physics' | 'physics-mass' | 'physics-material' }) {
  const activeGeomIndex = useStore((s) => s.activeGeomIndex);
  const density = useStore((s) => s.density);
  const gravityZ = useStore((s) => s.gravityZ);
  const updateNodeGeom = useStore((s) => s.updateNodeGeom);
  const model = useStore((s) => s.model);

  if (!selectedNode.geoms || selectedNode.geoms.length === 0) return null;
  const activeIndex = (activeGeomIndex >= 0 && activeGeomIndex < selectedNode.geoms.length) ? activeGeomIndex : 0;
  const geom = selectedNode.geoms[activeIndex];
  if (!geom) return null;
  // Rebuilt from the body's measurements: anything set here would be lost on the next rebuild.
  if (geomIsRebuilt(selectedNode, geom)) return part === 'main' || part === 'physics-material' ? null : <SubGeomSelector node={selectedNode} />;
  const bodyId = model?._idMaps?.body?.[selectedNode.id];
  const bodyMass = bodyId !== undefined && bodyId >= 0 ? model?.body_mass?.[bodyId] : undefined;
  const mass = displayedGeomMass(selectedNode, activeIndex, bodyMass);
  const shownMass = mass?.kg ?? 0;
  return (
    <div className="flex flex-col gap-4">
      {(part === 'shape' || part === 'physics' || part === 'physics-mass') && <SubGeomSelector node={selectedNode} />}

      {/* Position Offset Control for Sub-Geom */}
      {part === 'shape' && (() => {
        const pos = geom.pos || [0, 0, 0];
        return (
          // Folded until opened: most bodies never move a sub-geom off its origin.
          // The class is only the starting state; the header click toggles it (see
          // the collapse effect), and React leaves it alone while the prop is unchanged.
          <div className="is-collapsed p-3 bg-white rounded-lg border border-slate-200 shadow-sm flex flex-col gap-3">
            <h3 className="text-sm font-medium text-slate-700 border-b border-slate-100 pb-2 flex items-center gap-1.5">
              <span className="flex items-center gap-1">📍 Geom Offset &amp; Rotation</span>
              <DocsInfoButton tab="offset" />
            </h3>
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium text-slate-500 flex justify-between">X Offset <SliderValue value={pos[0]} onChange={(v) => {
                    const val = v;
                    updateNodeGeom(selectedNode.id, { pos: [val, pos[1], pos[2]] }, activeIndex);
                  }} decimals={1} unit="mm" scale={1000} /></label>
                <RangeInput 
                  {...sliderSpan(pos[0], -1, 1)}
                  value={pos[0]}
                  onChange={(v) => {
                    const val = v;
                    updateNodeGeom(selectedNode.id, { pos: [val, pos[1], pos[2]] }, activeIndex);
                  }}
                  className="w-full accent-blue-500 cursor-pointer" 
                />
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium text-slate-500 flex justify-between">Y Offset <SliderValue value={pos[1]} onChange={(v) => {
                    const val = v;
                    updateNodeGeom(selectedNode.id, { pos: [pos[0], val, pos[2]] }, activeIndex);
                  }} decimals={1} unit="mm" scale={1000} /></label>
                <RangeInput 
                  {...sliderSpan(pos[1], -1, 1)}
                  value={pos[1]}
                  onChange={(v) => {
                    const val = v;
                    updateNodeGeom(selectedNode.id, { pos: [pos[0], val, pos[2]] }, activeIndex);
                  }}
                  className="w-full accent-blue-500 cursor-pointer" 
                />
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-xs font-medium text-slate-500 flex justify-between">Z Offset <SliderValue value={pos[2]} onChange={(v) => {
                    const val = v;
                    updateNodeGeom(selectedNode.id, { pos: [pos[0], pos[1], val] }, activeIndex);
                  }} decimals={1} unit="mm" scale={1000} /></label>
                <RangeInput 
                  {...sliderSpan(pos[2], -1, 1)}
                  value={pos[2]}
                  onChange={(v) => {
                    const val = v;
                    updateNodeGeom(selectedNode.id, { pos: [pos[0], pos[1], val] }, activeIndex);
                  }}
                  className="w-full accent-blue-500 cursor-pointer" 
                />
              </div>
              {/* Turns this geom inside its body; the body's own rotation is on Main.
                  A geom set with a quat is shown as its euler, and editing writes
                  euler and drops the quat, which would otherwise win in MJCF. */}
              {(() => {
                const euler = geomEuler(geom);
                return (['X', 'Y', 'Z'] as const).map((axis, i) => {
                  const setAngle = (v: number) => {
                    const next: [number, number, number] = [euler[0], euler[1], euler[2]];
                    next[i] = getStickyRotation(v);
                    updateNodeGeom(selectedNode.id, { euler: next, quat: undefined }, activeIndex);
                  };
                  return (
                    <div key={axis} className={`flex flex-col gap-1 ${i === 0 ? 'pt-2 border-t border-slate-100' : ''}`}>
                      <label className="text-xs font-medium text-slate-500 flex justify-between">{axis} Rotation <SliderValue value={euler[i]} onChange={setAngle} decimals={0} unit="°" min={-360} max={360} /></label>
                      <RangeInput min="-180" max="180" step="1" value={euler[i]} onChange={setAngle} className="w-full accent-blue-500 cursor-pointer" />
                    </div>
                  );
                });
              })()}
            </div>
          </div>
        );
      })()}

      {(part === 'physics' || part === 'physics-mass') && (
      <div className="p-3 bg-white rounded-lg border border-slate-200 shadow-sm flex flex-col gap-2">
        <h3 className="text-sm font-medium text-slate-700 border-b border-slate-100 pb-2 mb-1 flex items-center gap-1.5">
          <span>Mass</span>
          <DocsInfoButton tab="gravity" />
        </h3>
        {(() => {
          const isDynamic = (selectedNode.joints?.length ?? 0) > 0;
          const setMass = (v: number) => {
            if (!Number.isFinite(v)) return;
            if (v <= 0) {
              updateNodeGeom(selectedNode.id, { mass: isDynamic ? 0.001 : undefined }, activeIndex);
            } else {
              updateNodeGeom(selectedNode.id, { mass: isDynamic ? Math.max(0.001, v) : v }, activeIndex);
            }
          };
          return (
            <>
              <label className="text-xs font-medium text-slate-500 flex justify-between">Value <SliderValue value={shownMass} onChange={setMass} decimals={shownMass > 0 && shownMass < 0.1 ? 3 : 2} unit="kg" min={isDynamic ? 0.001 : 0} max={50} /></label>
              <RangeInput min={isDynamic ? '0.001' : '0'} max="50" step="0.001" value={shownMass} onChange={setMass} className="w-full accent-blue-500 cursor-pointer" />
            </>
          );
        })()}
        {mass?.computed && (
          <p className="text-[10px] text-slate-500">
            {mass.scope === 'body' ? 'Whole body, computed' : 'Computed'} from volume × density
            {typeof geom.density === 'number' ? ` (${Math.round(geom.density)} kg/m³)` : ' (1000 kg/m³)'}. Setting a value fixes it.
          </p>
        )}
        {mass && !mass.computed && geom.type === 'mesh' && (
          <button
            type="button"
            className="self-start text-[10px] text-blue-600 hover:underline"
            onClick={() => updateNodeGeom(selectedNode.id, { mass: undefined }, activeIndex)}
          >
            Weigh by volume instead
          </button>
        )}

        {(() => {
          // fromto capsules included: see primitiveVolume.
          const volM3 = primitiveVolume(geom);
          if (!(volM3 > 0) || !Number.isFinite(volM3)) return null;
          const m = shownMass;
          const objDensity = m / volM3;
          const gAbs = Math.abs(gravityZ);
          // Against the ambient medium set in Environment.
          const buoyancyN = density * volM3 * gAbs;
          const weightN = m * gAbs;
          const status = buoyancyN > weightN * 1.02 ? 'floats' : buoyancyN < weightN * 0.98 ? 'sinks' : 'neutral';

          return (
            <div className="pt-2 border-t border-slate-100 flex flex-col gap-1 text-[11px] text-slate-600">
              <div className="flex justify-between items-center font-mono text-[10px]">
                <span>Volume:</span>
                <span>{(volM3 * 1000).toFixed(2)} L ({Math.round(volM3 * 1e9).toLocaleString()} mm³)</span>
              </div>
              <div className="flex justify-between items-center font-mono text-[10px]">
                <span>Object Density:</span>
                <span className="font-bold">{objDensity.toFixed(0)} kg/m³</span>
              </div>
              {density > 0 && (
                <>
                  <div className="flex justify-between items-center font-mono text-[10px] text-slate-500">
                    <span>Buoyancy / Weight @ {density.toFixed(2)} kg/m³:</span>
                    <span>{buoyancyN.toFixed(2)}N / {weightN.toFixed(2)}N</span>
                  </div>
                  <div className="flex justify-between items-center mt-0.5">
                    <span className="font-semibold text-slate-500 text-[10px]">Fluid Status:</span>
                    {status === 'floats' && <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 font-bold text-[10px]">🟢 FLOATS (F_b &gt; W)</span>}
                    {status === 'sinks' && <span className="px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 font-bold text-[10px]">🔴 SINKS (W &gt; F_b)</span>}
                    {status === 'neutral' && <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-bold text-[10px]">🟡 NEUTRAL (F_b ≈ W)</span>}
                  </div>
                </>
              )}
            </div>
          );
        })()}
      </div>
      )}

      {(part === 'physics' || part === 'physics-material') && (
      <>
      <MaterialCard node={selectedNode} geom={geom} activeIndex={activeIndex} />

      <div className="p-3 bg-white rounded-lg border border-slate-200 shadow-sm flex flex-col gap-2">
        <h3 className="text-sm font-medium text-slate-700 border-b border-slate-100 pb-2 mb-1 flex items-center gap-1.5">
          <span className="flex items-center gap-1">💥 Collision Physics</span>
          <DocsInfoButton tab="collision" />
        </h3>
        <label className="text-xs font-semibold text-slate-500 flex items-center gap-2 cursor-pointer py-1">
          <input 
            type="checkbox" 
            checked={geom.contype !== 0 && geom.conaffinity !== 0}
            onChange={(e) => {
              const enabled = e.target.checked;
              updateNodeGeom(selectedNode.id, {
                contype: enabled ? 1 : 0,
                conaffinity: enabled ? 1 : 0
              }, activeIndex);
            }}
            className="w-4 h-4 rounded text-blue-500 focus:ring-blue-400 accent-blue-500 cursor-pointer"
          />
          Enable Collisions
        </label>
      </div>

      <CouplingCard node={selectedNode} />
      </>
      )}

      {part === 'main' && (() => {
        const rgba = geom.rgba || [0.5, 0.5, 0.5, 1];
        const toHex = (c: number | undefined) =>
          Math.round(Math.max(0, Math.min(255, (c ?? 0.5) * 255)))
            .toString(16)
            .padStart(2, '0');
        const rHex = toHex(rgba[0]);
        const gHex = toHex(rgba[1]);
        const bHex = toHex(rgba[2]);
        return (
          <div className="p-3 bg-white rounded-lg border border-slate-200 shadow-sm flex flex-col gap-2">
            <h3 className="text-sm font-medium text-slate-700 border-b border-slate-100 pb-2 mb-1">Appearance</h3>
            <div className="flex items-center justify-between">
              <span className="text-xs text-slate-500">Color (RGB)</span>
              <SettledColorInput
                value={`#${rHex}${gHex}${bHex}`}
                onChange={(hex) => {
                  const r = parseInt(hex.slice(1, 3), 16) / 255;
                  const g = parseInt(hex.slice(3, 5), 16) / 255;
                  const b = parseInt(hex.slice(5, 7), 16) / 255;
                  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return;
                  // Keep the alpha: picking a colour must not
                  // silently turn a pane of glass back into a wall.
                  updateNodeGeom(selectedNode.id, { rgba: [r, g, b, rgba[3] ?? 1] }, activeIndex);
                }}
                className="w-8 h-8 rounded cursor-pointer border-0 p-0 shadow-sm"
              />
            </div>
            <label className="text-xs font-medium text-slate-500 flex justify-between mt-1">
              Opacity <span>{Math.round((rgba[3] ?? 1) * 100)}%</span>
            </label>
            <RangeInput min="0" max="1" step="0.01" value={rgba[3] ?? 1}
              onChange={(v) => updateNodeGeom(
                selectedNode.id,
                {rgba: [rgba[0] ?? 0.5, rgba[1] ?? 0.5, rgba[2] ?? 0.5, v]},
                activeIndex,
              )}
              className="w-full accent-blue-500 cursor-pointer"
            />
            <label className="text-xs font-medium text-slate-500 flex justify-between mt-1" title="Shines in its own colour, with a neon halo. Looks only: no effect on the physics.">
              Glow <span>{Math.round((geom.glow ?? 0) * 100)}%</span>
            </label>
            <RangeInput min="0" max="1" step="0.01" value={geom.glow ?? 0}
              onChange={(v) => updateNodeGeom(selectedNode.id, {glow: v}, activeIndex)}
              className="w-full accent-blue-500 cursor-pointer"
            />
          </div>
        );
      })()}
    </div>
  );
}

/** Which of a multi-geom body's shapes the geom cards below it edit. */
export function SubGeomSelector({ node: selectedNode }: { node: SceneNode }) {
  const activeGeomIndex = useStore((s) => s.activeGeomIndex);
  const setActiveGeomIndex = useStore((s) => s.setActiveGeomIndex);
  const deleteNodeGeom = useStore((s) => s.deleteNodeGeom);
  const showInternal = useTreeView((s) => s.showInternalParts);
  if (!selectedNode.geoms || selectedNode.geoms.length < 2) return null;
  // A builder's parts are picked here only when the tree lists them too.
  // Collision-only geoms are generated proxies and never directly edited here.
  const editableGeoms = selectedNode.geoms.filter(
    (g) => !g.csgDerived && g.role !== 'collision' && (showInternal || !g.internal),
  );
  if (editableGeoms.length < 2) return null;
  const activeIndex = (activeGeomIndex >= 0 && activeGeomIndex < selectedNode.geoms.length) ? activeGeomIndex : 0;
  const geom = selectedNode.geoms[activeIndex];
  const hwGroup = geom?.hardware?.group;
  const canDeleteActive = selectedNode.geoms.filter(
    (g, idx) =>
      idx !== activeIndex &&
      !(hwGroup && g.hardware?.group === hwGroup) &&
      !g.csgDerived &&
      g.role !== 'collision' &&
      g.csg !== 'difference',
  ).length >= 1;

  return (
    <div className="p-3 bg-white dark:bg-slate-900 rounded-lg border border-slate-200 dark:border-slate-800 shadow-sm flex flex-col gap-2">
      <label className="text-xs font-semibold text-slate-600 dark:text-slate-300">Select Sub-Geometry</label>
      <div className="flex items-center gap-1.5">
        <select
          value={activeIndex}
          onChange={(e) => setActiveGeomIndex(parseInt(e.target.value))}
          className="flex-1 min-w-0 px-2.5 py-1.5 border border-slate-200 dark:border-slate-700 rounded text-xs bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 outline-none focus:border-blue-500 cursor-pointer font-medium"
        >
          {selectedNode.geoms.map((g, idx) => (
            // Generated boolean and collision geoms aren't editable — a body with
            // 16 sector colliders would otherwise bury its two real shapes at the
            // bottom of this list. Values stay the real indices so activeGeomIndex
            // still means one thing.
            g.csgDerived || g.role === 'collision' || (g.internal && !showInternal) ? null : (
            <option key={idx} value={idx}>
              {g.csg === 'difference' ? '\u2796 ' : g.csg === 'intersection' ? '\u2229 ' : ''}{g.name || `Geom ${idx + 1}`} ({g.type})
            </option>
            )
          ))}
        </select>
        {canDeleteActive && (
          <button
            type="button"
            onClick={() => {
              deleteNodeGeom(selectedNode.id, activeIndex);
              setActiveGeomIndex(0, false);
            }}
            className="p-1.5 rounded border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-900/50 transition-colors cursor-pointer shrink-0"
            title={`Delete shape "${geom.name || `Geom ${activeIndex + 1}`}"`}
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
      <div className="text-[10px] text-slate-400 font-semibold px-0.5 flex justify-between uppercase tracking-wider">
        <span>Type: {geom.type}</span>
        {geom.name && <span>Name: {geom.name}</span>}
      </div>
    </div>
  );
}
