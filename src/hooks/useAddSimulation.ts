// Add Simulation, from a modal or from the MCP bridge.
//
// The cut runs on its own export worker, started for the job and stopped after
// it, so a simulation never queues behind the dialog's next re-plan and the
// dialog's own worker is not held up by it. The body then goes into the scene
// as one undo step, with a section on the scene's note card saying what it is.

import { dropNoteSections } from '../utils/noteSection';
import { useCallback, useState } from 'react';
import { ExportWorkerClient } from '../utils/exportWorkerClient';
import {
  simulatedBody,
  type SimulationJobOptions,
  type SimulationJobResult,
  type SimulationPlacement,
  type SimulationPart,
} from '../utils/simulatedPart';
import type { SheetJobOptions, SheetJobResult } from '../utils/sheetSimulation';
import type { TimberSimJobOptions, TimberSimJobResult } from '../utils/timberSimulation';
import type { IndexedMesh } from '../utils/stlMesh';
import { enclosedVolume } from '../utils/simulationMesh';
import { collectSceneTriangles } from '../utils/contourSliceExporter';
import type { StockTransform } from '../utils/reliefCarveExporter';
import type { SceneNode } from '../types/scene';
import { useStore } from '../store/useStore';
import { physicsGlobals } from '../physicsGlobals';
import { withUniqueNames } from '../utils/uniqueNames';
import { castMaterial, resolveCastMaterial } from '../utils/castMaterials';
import { imperfectCncJob, imperfectSheetJob, imperfectSimulatedMesh } from '../utils/fabricationImperfection';

export interface AddSimulationRequest {
  /**
   * What to add, one of three: a milling program to cut out of a block, sheet
   * parts to extrude, or a mesh an exporter made already (mm, Z up).
   */
  job?: SimulationJobOptions;
  sheets?: SheetJobOptions;
  mesh?: IndexedMesh;
  /** `mesh`'s faces in runs that are pieces of their own, one geom each (see simulatedBody). */
  parts?: SimulationPart[];
  transform: StockTransform;
  kind: NonNullable<SceneNode['simulation']>['kind'];
  /** What the program is, for the body's name: "Relief carve". */
  label: string;
  placement: SimulationPlacement;
  /** Lines for the note card: tools, run time. */
  details?: string[];
  /** The model's own volume at the size cut, to set against what `job.measureMask` measures. */
  modelVolumeMm3?: number;
  /** Select the body once it is built (the default); false leaves the selection to the caller. */
  select?: boolean;
  /** What a cast was poured in, kept on the body (`simulation.material`). */
  material?: string;
  /** A generated mold's master, kept on the body (`simulation.mold`). */
  mold?: NonNullable<SceneNode['simulation']>['mold'];
  /**
   * One step of a machining job (`job.stage`): stood as the block stands for
   * that step's setup (`machineFrame`), and named and described as a step.
   */
  step?: { index: number; of: number; planKey: string; machineFrame: number[]; title: string };
  /**
   * What made it, as a key: a body added with the same key before (the same
   * chain run again for the same part) is replaced, not stacked beside it.
   */
  source?: string;
}

export interface AddedSimulation {
  id: string;
  name: string;
  /** Volume of the part as simulated, mm³. */
  volumeMm3: number;
  /** A milling job's own figures; absent for sheet parts. */
  milled?: SimulationJobResult;
  /** Bodies the same `source` added before, which this replaced. */
  replaced?: { id: string; name: string }[];
}

const stamp = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

const mm3 = (v: number) => `${Math.round(v).toLocaleString()} mm³`;

export async function addSimulationToScene(
  req: AddSimulationRequest,
  onProgress?: (fraction: number) => void
): Promise<AddedSimulation> {
  const client = new ExportWorkerClient();
  const initialGraph = useStore.getState().sceneGraph;
  const badlyMade = initialGraph.badlyMade;
  // Salt each checkpoint with its kind + stage so sequential stages (e.g. CNC
  // master -> mold -> poured cast) each introduce fresh compounding defects.
  const kindSalt = req.kind.split('').reduce((acc, ch) => ((acc * 31) + ch.charCodeAt(0)) | 0, 0);
  const checkpointSeed = ((initialGraph.badlyMadeSeed ?? 1) * 131 + kindSalt + (req.step?.index ?? 0) * 17) | 0;
  const defectNotes: string[] = [];

  let mesh: Pick<SimulationJobResult, 'positions' | 'faces' | 'cellMm' | 'toleranceMm' | 'volumeMm3'>;
  let milled: SimulationJobResult | undefined;
  let sheets: SheetJobResult | undefined;
  try {
    if (req.job) {
      const { job: effectiveJob, notes } = imperfectCncJob(req.job, badlyMade, checkpointSeed);
      defectNotes.push(...notes);
      milled = await client.run('simulate', { nodes: [] }, effectiveJob, onProgress);
      mesh = milled;
    } else if (req.mesh) {
      const { positions, notes } = imperfectSimulatedMesh(
        req.kind,
        req.mesh.positions,
        badlyMade,
        checkpointSeed,
        { partingZMm: req.mold?.partingZMm?.cavity },
      );
      defectNotes.push(...notes);
      mesh = { ...req.mesh, positions, cellMm: 0, toleranceMm: 0, volumeMm3: enclosedVolume(positions, req.mesh.faces) };
    } else if (req.sheets) {
      const { sheets: effectiveSheets, notes } = imperfectSheetJob(req.sheets, badlyMade, checkpointSeed);
      defectNotes.push(...notes);
      sheets = await client.run('simulateSheets', { nodes: [] }, effectiveSheets, onProgress);
      mesh = { ...sheets, cellMm: 0, toleranceMm: 0 };
    } else {
      throw new Error('Nothing to simulate.');
    }
  } finally {
    client.dispose();
  }

  // The same thing made again replaces what it made before.
  const replaced = req.source
    ? useStore.getState().sceneGraph.nodes.filter((n) => n.simulation?.source === req.source).map((n) => ({ id: n.id, name: n.name }))
    : [];
  if (replaced.length) {
    useStore.getState().deleteNodes(replaced.map((r) => r.id));
    dropNoteSections(replaced.map((r) => r.name));
  }
  const store = useStore.getState();
  const now = new Date();
  const id = `sim_${Math.random().toString(36).substring(2, 10)}`;
  const node = simulatedBody(
    mesh,
    req.transform,
    {
      id,
      name: req.step ? `Simulated step ${req.step.index}: ${req.step.title}` : `Simulated: ${req.label} ${stamp(now)}`,
      kind: req.kind,
      placement: req.step ? 'beside' : req.placement,
      existing: store.sceneGraph.nodes.filter((n) => n.simulation),
      createdAt: now.toISOString(),
      machineFrame: req.step?.machineFrame,
      stage: req.step,
      ...(req.mesh && req.parts ? { parts: req.parts } : {}),
    }
  );
  // Named here as the store would rename it on the way in, so the card and
  // the caller have the name it ends up with.
  if (req.material && node.simulation) node.simulation = { ...node.simulation, material: req.material };
  if (req.mold && node.simulation) node.simulation = { ...node.simulation, mold: req.mold };
  if (req.source && node.simulation) node.simulation = { ...node.simulation, source: req.source };
  // Drawn in what it was poured in (a clear epoxy see-through, bronze bronze)
  // with its real material density so MuJoCo's inertial.massKg matches weightG.
  const poured = resolveCastMaterial(req.material);
  if (poured) {
    const spec = castMaterial(poured);
    const density = Math.round(spec.densityGcm3 * 1000);
    node.density = density;
    node.geoms = node.geoms?.map((g) => ({ ...g, rgba: [...spec.rgba], density }));
  }
  const named = withUniqueNames({ ...store.sceneGraph, nodes: [...store.sceneGraph.nodes, node] });
  const name = named.nodes[named.nodes.length - 1].name;
  store.addHardwareComponentNode({ ...node, name }, { select: req.select !== false });

  const where = req.placement === 'overlay' ? ', laid over the model.' : ', at full size beside the model.';
  const lines = [`## ${name}`, ''];
  if (milled && req.job && req.step) {
    const s = req.step;
    lines.push(
      s.index === 0
        ? `Step 0 of ${s.of - 1}: the ${+req.job.widthMm.toFixed(1)} × ${+req.job.depthMm.toFixed(1)} × ` +
            `${+req.job.thicknessMm.toFixed(1)} mm block as it goes on the machine, standing as it does for setup 1.`
        : `Step ${s.index} of ${s.of - 1}: ${s.title}, standing as the block does on the machine for it.`,
      '',
      ...(req.details ?? []).map((d) => `- ${d}`),
      s.index === 0
        ? milled.stockVolumeMm3 - milled.volumeMm3 > 1
          ? `- The registration pin holes are bored first: ${mm3(milled.stockVolumeMm3 - milled.volumeMm3)}`
          : '- Nothing is cut before setup 1'
        : `- ${mm3(milled.stockVolumeMm3 - milled.volumeMm3)} removed so far, ${mm3(milled.volumeMm3)} left`,
      ...(milled.rapidCuts > 0
        ? [`- **${milled.rapidCuts} rapid move${milled.rapidCuts === 1 ? '' : 's'} cut material**, up to ${milled.deepestRapidMm.toFixed(2)} mm deep`]
        : []),
    );
  } else if (milled && req.job) {
    lines.push(
      `What the ${req.label.toLowerCase()} program leaves, cut back out of a ` +
        `${+req.job.widthMm.toFixed(1)} × ${+req.job.depthMm.toFixed(1)} × ${+req.job.thicknessMm.toFixed(1)} mm block${where}`,
      '',
      ...(req.details ?? []).map((d) => `- ${d}`),
      `- Removes ${mm3(milled.stockVolumeMm3 - milled.volumeMm3)} of ${mm3(milled.stockVolumeMm3)}`,
      ...(milled.measuredVolumeMm3 !== undefined && req.modelVolumeMm3
        ? [`- The part itself: ${mm3(milled.measuredVolumeMm3)}, against ${mm3(req.modelVolumeMm3)} in the model, inside its outline`]
        : []),
      milled.drawnCellMm > milled.cellMm * 1.01
        ? `- Simulated on a ${milled.cellMm.toFixed(2)} mm grid, drawn on a ${milled.drawnCellMm.toFixed(2)} mm one: too much detail to draw finer`
        : `- Simulated on a ${milled.cellMm.toFixed(2)} mm grid, drawn to within ${milled.toleranceMm.toFixed(3)} mm`,
      ...(milled.rapidCuts > 0
        ? [`- **${milled.rapidCuts} rapid move${milled.rapidCuts === 1 ? '' : 's'} cut material**, up to ${milled.deepestRapidMm.toFixed(2)} mm deep`]
        : []),
    );
  } else if (req.mesh) {
    lines.push(
      `The ${req.label.toLowerCase()} as exported${where}`,
      '',
      ...(req.details ?? []).map((d) => `- ${d}`),
      `- ${mm3(mesh.volumeMm3)}`,
    );
  } else if (sheets && req.sheets) {
    const lost = sheets.drawnAreaMm2 - sheets.cutAreaMm2;
    lines.push(
      `The ${req.label.toLowerCase()} parts as they come off the machine, ${req.sheets.parts.length} of them${where}`,
      '',
      ...(req.details ?? []).map((d) => `- ${d}`),
      `- ${mm3(sheets.volumeMm3)} of material in the parts`,
      ...(req.sheets.routerRadiusMm
        ? [Math.abs(lost) > 0.5
          ? lost < 0
            ? `- The ${(req.sheets.routerRadiusMm * 2).toFixed(2)} mm bit leaves ${Math.round(-lost)} mm² more than drawn, in inside corners and slots it cannot enter`
            : `- The ${(req.sheets.routerRadiusMm * 2).toFixed(2)} mm bit removes ${Math.round(lost)} mm² more than drawn`
          : '- The bit reaches every corner as drawn']
        : []),
    );
  }
  if (defectNotes.length) {
    lines.push(...defectNotes.map((n) => `- ${n}`));
  }
  // The scene has one note card; the body gets a section at the end of it.
  const [card, ...rest] = physicsGlobals._physics_getNoteCards?.() ?? [];
  const section = lines.join('\n');
  physicsGlobals._physics_setNoteCards?.(card
    ? [{ ...card, markdown: `${card.markdown.trimEnd()}\n\n${section}` }, ...rest]
    : [{ id: `note_card_${id}`, markdown: section, minimized: true, x: 16, y: 16 }]);

  return { id, name, volumeMm3: mesh.volumeMm3, milled, ...(replaced.length ? { replaced } : {}) };
}

/**
 * `addSimulationToScene` with the progress and any failure, for a dialog to
 * show. `req` can be a step that builds it first (a simulation run on its own
 * worker job), whose progress is shown the same way.
 */
export function useAddSimulation() {
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const add = useCallback(async (req: AddSimulationRequest | ((onProgress: (f: number) => void) => Promise<AddSimulationRequest>)) => {
    setError(null);
    setProgress(0);
    try {
      return await addSimulationToScene(typeof req === 'function' ? await req(setProgress) : req, setProgress);
    } catch (e) {
      setError((e as Error)?.message ?? String(e));
      return null;
    } finally {
      setProgress(null);
    }
  }, []);
  return { add, progress, error };
}

/**
 * Where the scene's own parts are, as a transform that changes nothing: for a
 * mesh an exporter made at the model's size, which is only ever put beside it.
 */
export function sceneStockTransform(): StockTransform {
  const scene = useStore.getState().sceneGraph;
  const tris = collectSceneTriangles(scene).tris;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < tris.length; i++) {
    lo[i % 3] = Math.min(lo[i % 3], tris[i] * 1000);
    hi[i % 3] = Math.max(hi[i % 3], tris[i] * 1000);
  }
  if (!tris.length) {
    lo.fill(0);
    hi.fill(0);
  } else if (scene.nodes.some((n) => n.pourBox)) {
    // A pour box base sits below z = 0 (under the master); do not drag
    // beside-placed simulations down to the pour base's underside.
    const nonBoxNodes = scene.nodes.filter((n) => !n.pourBox);
    const modelTris = nonBoxNodes.length ? collectSceneTriangles({ ...scene, nodes: nonBoxNodes }).tris : [];
    if (modelTris.length) {
      let minZ = Infinity;
      for (let i = 2; i < modelTris.length; i += 3) minZ = Math.min(minZ, modelTris[i] * 1000);
      if (Number.isFinite(minZ)) lo[2] = minZ;
    }
  }
  return {
    modelOriginMm: [0, 0, 0],
    workOriginMm: [0, 0, 0],
    scale: [1, 1, 1],
    modelMinMm: lo as [number, number, number],
    modelMaxMm: hi as [number, number, number],
  };
}

/** The timber simulation, on its own export worker. */
export async function simulateTimberOffThread(
  options: TimberSimJobOptions,
  onProgress?: (fraction: number) => void
): Promise<TimberSimJobResult> {
  const client = new ExportWorkerClient();
  try {
    return await client.run('simulateTimber', { nodes: [] }, options, onProgress);
  } finally {
    client.dispose();
  }
}
