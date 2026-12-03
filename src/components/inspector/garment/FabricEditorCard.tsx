import { useState } from 'react';
import type { SceneNode } from '../../../types/scene';
import type { ClothMaterial, ClothSpec, FabricLook } from '../../../types/cloth';
import { useStore } from '../../../store/useStore';
import { useFabricEditor } from '../../../store/fabricEditorStore';
import { SliderValue } from '../../SliderValue';
import { clothBendRigidity, CLOTH_MATERIALS, resolveClothMaterial } from '../../../utils/cloth/clothMesh';
import { clothFabricName, fabricLabel, fabricNames, fabricUsers, isBuiltInFabric, normalizeSceneFabric, resolveBaseFabricLook, resolveFabricLook, resolveSceneFabric } from '../../../utils/cloth/clothFabrics';
import { capEase } from '../../../utils/cloth/garmentFullness';
import { FabricSelect } from './FabricSelect';
import { FABRIC_FIELDS, FABRIC_LOOK_FIELDS, shownLookValue, shownValue } from './fabricFields';
import { Check, Heading } from './garmentUi';
import { cardCls, labelCls, selectCls, smallButtonCls } from './garmentStyle';


/**
 * A fabric's numbers, and the scene's own fabrics made from them: pick any
 * fabric, change its weight, thickness, stretch, bending, give and ease, and
 * save it under a name; the scene's fabric is then in every fabric picker, for
 * any piece. One of the scene's own is edited in place, and every cloth using
 * it follows. As MCP's physics_set_fabric does.
 */
export function FabricEditorCard({ node }: { node: SceneNode }) {
  const fabrics = useStore((s) => s.sceneGraph.fabrics);
  const nodes = useStore((s) => s.sceneGraph.nodes);
  const updateNode = useStore((s) => s.updateNode);
  const setSceneFabric = useStore((s) => s.setSceneFabric);
  const removeSceneFabric = useStore((s) => s.removeSceneFabric);
  const { shown, draft, draftLook, show, setDraft, setDraftLook } = useFabricEditor();
  const [saveName, setSaveName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const cloth = node.cloth;
  if (!cloth) return null;
  const own = clothFabricName(cloth);
  const name = shown && fabricNames(fabrics).includes(shown) ? shown : own;
  const scene = fabrics?.find((f) => f.name === name);
  const builtIn = isBuiltInFabric(name) ? name : null;
  const current: ClothMaterial = scene ? resolveSceneFabric(scene) : resolveClothMaterial(CLOTH_MATERIALS[builtIn ?? 'jersey'], draft);
  const currentLook = scene ? resolveFabricLook(scene.name, fabrics) : resolveBaseFabricLook(builtIn ?? 'jersey', draftLook);
  const changed = !scene && (Object.keys(draft).length > 0 || Object.keys(draftLook).length > 0);
  const users = scene ? fabricUsers(nodes, scene.name) : [];

  const change = (patch: Partial<ClothMaterial>) => {
    // A new modulus or thickness keeps the bending factor shown: the override
    // rule would put it back to 1, ten times stiffer for a knit.
    const keep = ('young' in patch || 'thickness' in patch) && !('bendFactor' in patch) ? { bendFactor: current.bendFactor ?? 1 } : {};
    setError(null);
    if (!scene) { setDraft({ ...draft, ...keep, ...patch }); return; }
    const r = normalizeSceneFabric({ name: scene.name, overrides: { ...keep, ...patch } }, fabrics);
    if ('error' in r) setError(r.error); else setSceneFabric(r.fabric);
  };
  const changeLook = (patch: FabricLook) => {
    setError(null);
    if (!scene) { setDraftLook({ ...draftLook, ...patch }); return; }
    const r = normalizeSceneFabric({ name: scene.name, look: patch }, fabrics);
    if ('error' in r) setError(r.error); else setSceneFabric(r.fabric);
  };
  const save = () => {
    const wanted = saveName.trim();
    if (fabricNames(fabrics).includes(wanted)) { setError(`'${wanted}' is a fabric already: pick it to change it.`); return; }
    const r = normalizeSceneFabric({ name: wanted, base: name, overrides: scene ? {} : draft, look: scene ? {} : draftLook }, fabrics);
    if ('error' in r) { setError(r.error); return; }
    setSceneFabric(r.fabric);
    show(r.fabric.name);
    setSaveName('');
    setError(null);
  };
  const useHere = () => {
    const next: ClothSpec = cloth.garment ? { ...cloth, garment: { ...cloth.garment, material: name } } : { ...cloth, material: name };
    updateNode(node.id, { cloth: next } as Partial<SceneNode>, false, false);
  };

  return (
    <div className={cardCls}>
      <Heading>Fabric</Heading>
      <div className="grid grid-cols-[1fr_auto] gap-1.5 items-center">
        <FabricSelect className={selectCls} value={name} title="The fabric to look at and change" onChange={(n) => { show(n === own ? null : n); setError(null); }} />
        {name !== own
          ? <button type="button" className={smallButtonCls} title={`Make ${fabricLabel(name)} this cloth's fabric`} onClick={useHere}>Use here</button>
          : <span className="text-[11px] text-slate-400" title="The fabric this cloth is made of">this cloth's</span>}
      </div>
      <span className="text-[11px] text-slate-500 dark:text-slate-400">
        {scene ? `The scene's own, from ${fabricLabel(scene.base)}${users.length ? `; used by ${users.join(', ')}` : '; not used yet'}.` : changed ? `${fabricLabel(name)}, changed: save it under a name to use it.` : `Built in. Change any number, then save it as a fabric of this scene.`}
      </span>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
        {FABRIC_FIELDS.map((f) => (
          <label key={f.key} className="flex items-center justify-between gap-1" title={f.tip}>
            <span className={`${labelCls} truncate`}>{f.label}</span>
            <SliderValue value={shownValue(current, f.key)} onChange={(v) => change({ [f.key]: v })} scale={f.scale} decimals={f.decimals} min={f.min} max={f.max} unit={f.unit || undefined} className="text-xs text-slate-500 dark:text-slate-400" />
          </label>
        ))}
        <Check label="Resists bending" tip="Off: a membrane (a net, shade cloth): cheaper, and it folds like paper" checked={current.bending} onChange={(v) => change({ bending: v })} />
      </div>
      <span className="text-[11px] text-slate-500 dark:text-slate-400" title="What the numbers come to: bending rigidity (bendFactor E t³ / 12) and the ease a sleeve cap takes in before it is darted">
        Bends at {(clothBendRigidity(current) * 1e6).toFixed(1)} µN·m; a sleeve cap eases {(capEase(current) * 100).toFixed(1)}%{capEase(current) < 0.06 && current.give < 0.06 ? ', the rest darted' : ''}.
      </span>
      <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Look</span>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
        {FABRIC_LOOK_FIELDS.map((f) => (
          <label key={f.key} className="flex items-center justify-between gap-1" title={f.tip}>
            <span className={`${labelCls} truncate`}>{f.label}</span>
            <SliderValue value={shownLookValue(currentLook, f.key)} onChange={(v) => changeLook({ [f.key]: v })} scale={100} decimals={0} min={0} max={1} unit="%" className="text-xs text-slate-500 dark:text-slate-400" />
          </label>
        ))}
      </div>
      <div className="grid grid-cols-[1fr_auto] gap-1.5">
        <input className={selectCls} value={saveName} placeholder="Name to save it as" onChange={(e) => setSaveName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && saveName.trim()) save(); }} />
        <button type="button" className={smallButtonCls} disabled={!saveName.trim()} title="Save these numbers as a fabric of this scene, in every fabric picker" onClick={save}>Save as</button>
      </div>
      <div className="flex gap-1.5">
        {changed && <button type="button" className={smallButtonCls} title="Back to the built-in fabric's numbers" onClick={() => { setDraft({}); setDraftLook({}); }}>Reset</button>}
        {scene && (
          <button type="button" className={smallButtonCls} disabled={users.length > 0} title={users.length ? `Used by ${users.join(', ')}: give them another fabric first` : 'Remove this fabric from the scene'}
            onClick={() => { removeSceneFabric(scene.name); show(null); }}>Remove</button>
        )}
      </div>
      {error && <span role="alert" className="text-[11px] text-red-600 dark:text-red-400">{error}</span>}
    </div>
  );
}
