import { useState } from 'react';
import { useStore } from '../../../store/useStore';
import type { SceneNode } from '../../../types/scene';
import type { GarmentAttachment, GarmentOutline, MotifKind } from '../../../types/cloth';
import { MOTIF_KINDS } from '../../../utils/cloth/clothValidate';
import { detachable } from '../../../utils/cloth/garmentDetach';
import { detachOnNode } from '../../../utils/cloth/garmentDetachNode';
import { SEW_ON_SHAPES, sewOnNode, type SewOnShapeName } from '../../../utils/cloth/garmentSewOn';
import { addHandle, insertOutlinePoint, moveHandle, moveOutlinePoint, panelHandles, removeHandle, removeOutlinePoint } from '../../../utils/cloth/pieceOutline';
import { Check, FieldSlider, Heading } from './garmentUi';
import { cardCls, labelCls, selectCls, smallButtonCls } from './garmentStyle';
import { PatternPieceSvg } from './PatternPieceSvg';
import { PatternEditorModal } from './PatternEditorModal';
import { SewnOnFields } from './SewnOnFields';
import { useClothPieces, useGarmentWriters } from './useGarmentDraft';
import { computeSeamMatches } from '../../../utils/cloth/patternSeamMatch';

type V2 = [number, number];

/** A new piece sewn on: a strip along the hem, to begin with. */
const NEW_PIECE: Omit<GarmentAttachment, 'name'> = { outline: [[0, 0], [0.3, 0], [0.3, 0.12], [0, 0.12]], sewn: [3, 2], along: 'hem' };

/**
 * Every pattern piece edited flat: a panel's outline redrawn (the draft's
 * `outlines`), a piece sewn on drawn as its own outline, what it is sewn
 * along and its fabric; a piece the garment's settings make (a collar, a
 * pocket, a belt, an appliqué, a strap) detached first into a piece of its own,
 * keeping its shape, seams, fabric and place. As MCP writes the same fields.
 */
export function GarmentPieceEditCard({ node }: { node: SceneNode }) {
  const { setDraft } = useGarmentWriters(node);
  const pieces = useClothPieces(node).filter((p) => p.flat);
  const [pick, setPick] = useState<string>('');
  const [editorOpen, setEditorOpen] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [shape, setShape] = useState<SewOnShapeName>('sleeve');
  const [sewLine, setSewLine] = useState<string>('');
  const [hoodUp, setHoodUp] = useState(true);
  const [drawn, setDrawn] = useState(1);
  const [panel, setPanel] = useState(0);
  const [sleeveLen, setSleeveLen] = useState(0.6);
  const [brimDepth, setBrimDepth] = useState(0.075);
  const [brimBend, setBrimBend] = useState(0.16);
  const [brimBoard, setBrimBoard] = useState(true);
  const [ruffleLen, setRuffleLen] = useState(0.16);
  const [ruffleRatio, setRuffleRatio] = useState(1.6);
  const [pocketW, setPocketW] = useState(0.11);
  const [pocketH, setPocketH] = useState(0.12);
  const [bowW, setBowW] = useState(0.16);
  const [bowTail, setBowTail] = useState(0.16);
  const [patchKind, setPatchKind] = useState<MotifKind>('patch');
  const [patchSize, setPatchSize] = useState(0.08);
  const draft = node.cloth?.garment;
  if (!draft) return null;
  const body = node.name || node.id;
  const attached = draft.attached ?? [];
  const made = detachable(pieces.map((p) => ({ name: p.name, flat: p.flat })), body);
  const names = [...pieces.map((p) => p.piece), ...made.flatMap((m) => m.pieces), ...attached.map((a) => a.name)].filter((v, i, a) => a.indexOf(v) === i);
  const current = names.includes(pick) ? pick : names[0] ?? '';
  const flex = pieces.find((p) => p.piece === current);
  const source = flex?.flat?.source ?? made.find((m) => m.pieces.includes(current))?.source;
  const ai = attached.findIndex((a) => a.name === current);
  const detach = async (which: string) => {
    try {
      const r = await detachOnNode(node, useStore.getState().sceneGraph.nodes, which, useStore.getState().sceneGraph.fabrics);
      setProblem(null);
      setDraft(r.draft);
      if (r.sources[0] !== 'darts') setPick(r.sources[0] && r.pieces.includes(current) ? current : r.pieces[0]);
    } catch (e) { setProblem(e instanceof Error ? e.message : String(e)); }
  };
  const setAttached = (list: GarmentAttachment[]) => setDraft({ ...draft, attached: list.length ? list : undefined });
  const addPiece = () => {
    const taken = new Set(names);
    let k = 1;
    while (taken.has(`piece${k}`)) k++;
    setAttached([...attached, { name: `piece${k}`, ...structuredClone(NEW_PIECE) }]);
    setPick(`piece${k}`);
  };
  const curveNames = (draft.curves ?? []).filter((c) => !c.on && c.kind !== 'seam').flatMap((c) => (c.mirror ? [`${c.name}L`, `${c.name}R`] : [c.name]));
  const garmentLines = [...new Set([...pieces.filter((p) => !p.flat?.source).flatMap((p) => (p.flat?.edges ?? []).map((e) => e.line).filter((l): l is string => !!l)), ...curveNames])].sort();
  const lineNow = garmentLines.includes(sewLine) ? sewLine : garmentLines.includes('neckline') ? 'neckline' : garmentLines[0] ?? '';
  const shapeOptions = () => {
    switch (shape) {
      case 'hood': return { up: hoodUp, panel, ...(drawn < 1 ? { drawn } : {}) };
      case 'sleeve': return { length: sleeveLen };
      case 'brim': return { depth: brimDepth, ...(brimBend > 0 ? { bend: brimBend } : {}), board: brimBoard };
      case 'ruffle': return { length: ruffleLen, ratio: ruffleRatio };
      case 'pocket': return { width: pocketW, height: pocketH };
      case 'bow': return { width: bowW, tail: bowTail };
      case 'patch': return { kind: patchKind, size: patchSize };
      default: return undefined;
    }
  };
  const sewOn = async () => {
    try {
      const opts = shapeOptions();
      const r = await sewOnNode(node, useStore.getState().sceneGraph.nodes, { shape, along: lineNow, ...(opts ? { options: opts } : {}) }, useStore.getState().sceneGraph.fabrics);
      setProblem(null);
      setDraft(r.draft);
      setPick(r.attached[0]);
    } catch (e) { setProblem(e instanceof Error ? e.message : String(e)); }
  };
  const entry = (draft.outlines ?? []).find((o) => o.piece === current);
  const setEntry = (e: GarmentOutline | null) => {
    const rest = (draft.outlines ?? []).filter((o) => o.piece !== current);
    const list = e ? [...rest, e] : rest;
    setDraft({ ...draft, outlines: list.length ? list : undefined });
  };
  const outlineOf = (f: NonNullable<typeof flex>['flat']) => (f ? f.outline.map((l) => [f.uv[l][0], f.uv[l][1]] as V2) : []);
  const isPanel = !!flex?.flat && !source;
  const handles = isPanel ? panelHandles(flex!.flat!.uv, flex!.flat!.outline, entry) : [];
  const edgeRuns = isPanel ? computeSeamMatches(current, pieces) : [];
  return (
    <div className={cardCls}>
      <div className="flex items-center justify-between gap-1">
        <Heading>Pattern pieces</Heading>
        <button type="button" className={smallButtonCls} disabled={!names.length} onClick={() => setEditorOpen(true)} title="Open resizable split-pane 2D Pattern Editor with zoom, rulers, edge labels, and seam-length matching">
          Expand 2D
        </button>
      </div>
      <div className="flex items-center gap-1.5">
        <select className={`${selectCls} flex-1`} value={current} onChange={(e) => setPick(e.target.value)} title="The piece to edit flat">
          {names.map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
        <button type="button" className={smallButtonCls} onClick={addPiece} title="A new piece of cloth sewn on: a strip along the hem to begin with; draw its outline and say where it is sewn">Add piece</button>
      </div>
      <div className="flex items-center gap-1.5">
        <select className={selectCls} value={shape} onChange={(e) => setShape(e.target.value as SewOnShapeName)} title="A fabric piece shape to sew on (sleeve, tube, hood, brim, ruffle, pocket, bow, or appliqué patch), added as an ordinary editable pattern piece">
          {SEW_ON_SHAPES.map((k) => <option key={k} value={k}>{k}</option>)}
        </select>
        <select className={`${selectCls} flex-1`} value={lineNow} onChange={(e) => setSewLine(e.target.value)} title="The garment line it is sewn along: an edge, a seam, a drawn curve">
          {garmentLines.map((l) => <option key={l} value={l}>on {l}</option>)}
        </select>
        <button type="button" className={smallButtonCls} disabled={!lineNow} onClick={() => void sewOn()} title="Sew it on as an ordinary editable fabric piece">Sew on</button>
      </div>
      {shape === 'sleeve' && (
        <FieldSlider title="Sleeve length" tip="From the shoulder down the arm; a set-in sleeve drafted as the garment's own, or a tube round a line that goes round no arm" value={sleeveLen} min={0.1} max={0.8} step={0.01} onChange={setSleeveLen} />
      )}
      {shape === 'hood' && (
        <div className="flex flex-col gap-1.5">
          <Check label="Up over what it goes round" tip="Starts worn up over the part of the body its line goes round; off, it hangs from the line" checked={hoodUp} onChange={setHoodUp} />
          <FieldSlider title="Centre panel" tip="A panel this wide between the two sides, along the crown seam; 0: the sides seamed to each other" value={panel} min={0} max={0.15} step={0.005} onChange={setPanel} />
          <FieldSlider title="Face drawn in" tip="The face opening drawn in by elastic or a drawstring to this share of its length; 100%: neither" value={drawn} min={0.5} max={1} step={0.01} unit="%" scale={100} onChange={setDrawn} />
        </div>
      )}
      {shape === 'brim' && (
        <div className="flex flex-col gap-1.5">
          <FieldSlider title="Brim depth" tip="Projection depth outward from the seam" value={brimDepth} min={0.02} max={0.2} step={0.005} onChange={setBrimDepth} />
          <FieldSlider title="Pre-curve" tip="Curved peak radius (0 = flat brim)" value={brimBend} min={0} max={0.4} step={0.01} onChange={setBrimBend} />
          <Check label="Stiff board" tip="Reinforced peak/brim board" checked={brimBoard} onChange={setBrimBoard} />
        </div>
      )}
      {shape === 'ruffle' && (
        <div className="grid grid-cols-2 gap-1.5">
          <FieldSlider title="Drop" tip="Ruffle tier length" value={ruffleLen} min={0.03} max={0.5} step={0.01} onChange={setRuffleLen} />
          <FieldSlider title="Gather" tip="Cloth ratio along the seam" value={ruffleRatio} min={1} max={3} step={0.05} unit="×" scale={1} decimals={2} onChange={setRuffleRatio} />
        </div>
      )}
      {shape === 'pocket' && (
        <div className="grid grid-cols-2 gap-1.5">
          <FieldSlider title="Width" tip="Patch pocket width" value={pocketW} min={0.04} max={0.3} step={0.005} onChange={setPocketW} />
          <FieldSlider title="Height" tip="Patch pocket height" value={pocketH} min={0.04} max={0.3} step={0.005} onChange={setPocketH} />
        </div>
      )}
      {shape === 'bow' && (
        <div className="grid grid-cols-2 gap-1.5">
          <FieldSlider title="Width" tip="Span across both bow loops" value={bowW} min={0.05} max={0.35} step={0.005} onChange={setBowW} />
          <FieldSlider title="Tails" tip="Hanging tail length" value={bowTail} min={0.04} max={0.4} step={0.01} onChange={setBowTail} />
        </div>
      )}
      {shape === 'patch' && (
        <div className="grid grid-cols-[auto_1fr_1fr] gap-1.5 items-center">
          <span className={labelCls}>Shape</span>
          <select className={selectCls} value={patchKind} onChange={(e) => setPatchKind(e.target.value as MotifKind)}>
            {MOTIF_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
          </select>
          <FieldSlider title="Size" tip="Across the appliqué cloth patch" value={patchSize} min={0.02} max={0.25} step={0.005} onChange={setPatchSize} />
        </div>
      )}
      {isPanel && (
        <>
          <PatternPieceSvg outline={outlineOf(flex!.flat)} handles={handles} edgeRuns={edgeRuns}
            onMove={(h, p) => setEntry(moveHandle(entry, current, handles, h, p))}
            onAdd={(p) => setEntry(addHandle(entry, current, handles, p))}
            onRemove={(h) => setEntry(removeHandle(entry, current, handles, h))} />
          <div className="flex items-center gap-2">
            <Check label="Both sides" tip="Its mirror image (the piece cut as its pair) redrawn the same" checked={entry?.mirror !== false} disabled={!entry} onChange={(v) => entry && setEntry({ ...entry, mirror: v ? undefined : false })} />
            <button type="button" className={`${smallButtonCls} ml-auto`} disabled={!entry} onClick={() => setEntry(null)} title="Back to the piece as the garment's settings cut it">Reset</button>
          </div>
          <FieldSlider title="Grain" tip="Grain angle for this panel relative to +v: 0° straight, 45° bias, 90° cross-grain"
            value={draft.pieceGrains?.[current] ?? 0} min={-90} max={90} step={5} unit="°" scale={1}
            onChange={(v) => {
              const next = { ...(draft.pieceGrains ?? {}) };
              if (Math.abs(v) < 1e-6) delete next[current];
              else next[current] = v;
              setDraft({ ...draft, pieceGrains: Object.keys(next).length ? next : undefined }, true);
            }} />
        </>
      )}
      {source && !source.startsWith('attached.') && (
        <div className="flex flex-col gap-1.5 text-xs text-slate-600 dark:text-slate-300">
          <span>{current} is made from the garment&apos;s settings ({source.split('=')[0]}). Detached, it is a piece of its own, kept as it is now, and drawn here.</span>
          <button type="button" className={smallButtonCls} onClick={() => detach(current)} title="Make it an ordinary piece sewn on: same shape, seams, fabric and place, freely editable">Detach to edit</button>
        </div>
      )}
      {ai >= 0 && (
        <>
          <PatternPieceSvg outline={flex?.flat ? outlineOf(flex.flat) : attached[ai].outline} handles={attached[ai].outline}
            sewn={[...(attached[ai].sewn && attached[ai].sewn![0] !== attached[ai].sewn![1] ? [attached[ai].sewn!] : []), ...(attached[ai].tacked ?? [])]}
            onMove={(k, p) => setAttached(moveOutlinePoint(attached, ai, k, p))}
            onAdd={(p) => setAttached(insertOutlinePoint(attached, ai, p))}
            onRemove={(k) => setAttached(removeOutlinePoint(attached, ai, k))} />
          <SewnOnFields node={node} index={ai} pieces={pieces} />
        </>
      )}
      {problem && <span className="text-xs text-red-600 dark:text-red-400">{problem}</span>}
      {editorOpen && (
        <PatternEditorModal
          draft={draft}
          setDraft={setDraft}
          pieces={pieces}
          names={names}
          current={current}
          onSelectPiece={setPick}
          onClose={() => setEditorOpen(false)}
        />
      )}
    </div>
  );
}
