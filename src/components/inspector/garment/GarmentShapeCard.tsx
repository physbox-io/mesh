import type { SceneNode } from '../../../types/scene';
import { garmentSettings } from '../../../utils/cloth/garments';
import { fabricTable, specFabric } from '../../../utils/cloth/clothFabrics';
import { GarmentDetails } from '../GarmentDetails';
import { GarmentSculptPanel } from '../GarmentSculptPanel';
import { GarmentCurvesPanel } from '../GarmentCurvesPanel';
import { ClothArrangePanel } from '../ClothArrangePanel';
import { useGarmentSculpt } from '../../../store/garmentSculptStore';
import { Check } from './garmentUi';
import { GarmentDartsPanel } from './GarmentDartsPanel';
import { GarmentFullnessPanel } from './GarmentFullnessPanel';
import { cardCls } from './garmentStyle';
import { useGarmentWriters } from './useGarmentDraft';
import { GarmentPieceEditCard } from './GarmentPieceEditCard';
import { useMemo, useState } from 'react';
import { useStore } from '../../../store/useStore';
import { detachOnNode, planDarts, planInserts } from '../../../utils/cloth/garmentDetachNode';
import { GarmentInsertsPanel } from './GarmentInsertsPanel';
import { GarmentPlanesPanel } from './GarmentPlanesPanel';
import { GarmentStructurePanel } from './GarmentStructurePanel';

/** A garment's Shape tab: its edges, collar and lapels, darts, gathers and pleats, pockets and belt, sculpt and drawn lines. */
export function GarmentShapeCard({ node }: { node: SceneNode }) {
  const { setDraft, setCloth } = useGarmentWriters(node);
  const showGizmos = useGarmentSculpt((st) => st.showGizmos);
  const fabrics = useStore((st) => st.sceneGraph.fabrics);
  const scene = useStore((st) => st.sceneGraph.nodes);
  const [dartProblem, setDartProblem] = useState<string | null>(null);
  // The plan's own darts, to detach: from the draft and the form alone.
  const auto = useMemo(() => planDarts(node, scene, fabrics), [node, scene, fabrics]);
  const autoInserts = useMemo(() => planInserts(node, scene, fabrics), [node, scene, fabrics]);
  const [insertProblem, setInsertProblem] = useState<string | null>(null);
  const draft = node.cloth?.garment;
  if (!draft) return null;
  const s = garmentSettings(draft);
  const detachDart = async (which: string) => {
    try { setDraft((await detachOnNode(node, scene, which, fabrics)).draft); setDartProblem(null); } catch (e) { setDartProblem(e instanceof Error ? e.message : String(e)); }
  };
  const detachInsert = async (which: string) => {
    try { setDraft((await detachOnNode(node, scene, which, fabrics)).draft); setInsertProblem(null); } catch (e) { setInsertProblem(e instanceof Error ? e.message : String(e)); }
  };
  return (
    <>
      <div className={cardCls}>
        <GarmentDetails draft={draft} s={s} setDraft={setDraft} />
        <GarmentPlanesPanel draft={draft} s={s} setDraft={setDraft} />
        {!s.over && <GarmentDartsPanel draft={draft} setDraft={setDraft} planDarts={auto} onDetach={detachDart} problem={dartProblem} />}
        {!s.over && <GarmentInsertsPanel draft={draft} setDraft={setDraft} planInserts={autoInserts} onDetach={detachInsert} problem={insertProblem} />}
        <GarmentFullnessPanel draft={draft} setDraft={setDraft} fabric={specFabric({ ...node.cloth!, sceneFabrics: fabricTable(fabrics) })} />
        <GarmentStructurePanel draft={draft} s={s} setDraft={setDraft} />
        <GarmentSculptPanel nodeId={node.id} draft={draft} setDraft={setDraft} />
        <GarmentCurvesPanel nodeId={node.id} draft={draft} setDraft={setDraft} />
        <ClothArrangePanel nodeId={node.id} cloth={node.cloth!} setCloth={setCloth} />
        <div className="pt-1 border-t border-slate-200/70 dark:border-slate-700/70">
          <Check
            label="Show 3D overlays (curves, planes, darts)"
            tip="Display interactive 3D curve handles, translucent seam/cut plane previews, and dart overlays on the garment"
            checked={showGizmos}
            onChange={(v) => useGarmentSculpt.getState().set({ showGizmos: v })}
          />
        </div>
      </div>
      <GarmentPieceEditCard node={node} />
    </>
  );
}
