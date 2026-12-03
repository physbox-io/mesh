/**
 * Sewing a shape on (sewOnShapes) onto a garment body as the scene has it:
 * the editor's "Sew on" and MCP's SEW_ON, one way. The line is measured on
 * the garment's model as built (the modelling pool's), the part of the body
 * it goes round found on its form, and the shape's `attached` entries added
 * to the draft as plain data.
 */

import * as THREE from 'three';
import type { GarmentAttachment, GarmentDraft, SceneFabric } from '../../types/cloth';
import type { SceneNode } from '../../types/scene';
import { chainLineRuns, type ClothModel } from './clothModel';
import { modelForReadBack } from './clothReadBack';
import { clothWorldMatrix } from './clothFrame';
import { garmentForm } from './garments';
import { formLimbs, LIMB_NAMES, type FormLimb } from './formLimbs';
import { limbThrough, type FitLimbs } from './attachedFit';
import { orientRun } from './garmentAttached';
import {
  bowShape, brimShape, hoodShape, patchShape, pocketShape, ruffleShape, tubeShape,
  type BowShape, type BrimShape, type HoodShape, type PatchShape, type PocketShape, type RuffleShape, type SewOnLine, type TubeShape,
} from './sewOnShapes';
import type { BodyFormMeasurements } from '../../types/cloth';
import { sleevedDraft, sleeveEntries, type SleeveShape } from './sewOnSleeve';
import { clothModel } from './clothModel';
import { modelClothAside } from './clothModelClient';
import { garmentSettings } from './garments';

/** The shapes there are to sew on. */
export const SEW_ON_SHAPES = ['sleeve', 'tube', 'hood', 'brim', 'ruffle', 'pocket', 'bow', 'patch'] as const;
export type SewOnShapeName = (typeof SEW_ON_SHAPES)[number];

export interface SewOnRequest {
  shape: SewOnShapeName;
  /** The garment line it goes on (an edge, a seam, a drawn curve), naming one line. */
  along: string;
  /** The shape's own settings; unset, its defaults. */
  options?: SleeveShape | TubeShape | HoodShape | BrimShape | RuffleShape | PocketShape | BowShape | PatchShape;
}

/** The form's limbs in the garment's world, for finding the one a line goes round. */
export function formFitLimbs(m: BodyFormMeasurements, world: THREE.Matrix4): FitLimbs & { limbs: Record<string, FormLimb> } {
  const limbs = formLimbs(m), inverse = world.clone().invert(), w = new THREE.Vector3();
  return {
    limbs,
    paths: LIMB_NAMES.map((name) => ({ name, path: limbs[name].path, length: limbs[name].length })),
    toWorld: (p) => { w.set(p[0], p[1], p[2]).applyMatrix4(world); return [w.x, w.y, w.z]; },
    fromWorld: (p) => { w.set(p[0], p[1], p[2]).applyMatrix4(inverse); return [w.x, w.y, w.z]; },
  };
}

/** Round a limb's section, metres. */
function girthOf(limb: FormLimb, s: number): number {
  const sec = limb.section(Math.max(0, Math.min(limb.length, s)));
  if (sec.shape) {
    let g = 0, prev = sec.shape(0);
    for (let k = 1; k <= 48; k++) { const q = sec.shape((k / 48) * 2 * Math.PI); g += Math.hypot(q[0] - prev[0], q[1] - prev[1]); prev = q; }
    return g;
  }
  const a = sec.w, b = sec.h;
  return Math.PI * (3 * (a + b) - Math.sqrt((3 * a + b) * (a + 3 * b)));
}

/** A line of a garment's model, measured: its length and the part of the body it goes round. Throws if it names no line, or several where `one`. */
export function measureLine(model: Pick<ClothModel, 'lines' | 'x0'>, along: string, fit: ReturnType<typeof formFitLimbs> | null, one: boolean): SewOnLine {
  const runs = chainLineRuns(model.lines ?? [], along).filter((r) => r.run.length >= 2);
  if (!runs.length) throw new Error(`'${along}' is no line of this garment: ${[...new Set((model.lines ?? []).map((l) => l.name))].join(', ')}.`);
  if (one && runs.length > 1) throw new Error(`'${along}' names ${runs.length} lines: name one of them (as its L or R).`);
  const { run, closed } = runs[0], x = model.x0, P = run.map((p) => [x[3 * p], x[3 * p + 1], x[3 * p + 2]]);
  const orderedIdx = orientRun(P.map((_, i) => i), closed, P);
  const linePoints = orderedIdx.map((i) => P[i]);
  let length = 0;
  for (let k = 1; k < P.length + (closed ? 1 : 0); k++) { const a = P[k - 1], b = P[k % P.length]; length += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]); }
  const axis = closed && fit ? limbThrough(P, fit) : null;
  const limb = axis ? fit!.limbs[axis.name] : null;
  return {
    along, length, closed, linePoints,
    ...(axis && limb ? {
      part: {
        name: axis.name,
        toEnd: Math.min(limb.path.length, limb.length) - axis.s0,
        reach: limb.length + (limb.endCap ?? 0) - axis.s0,
        girthAt: (d: number) => girthOf(limb, axis.s0 + d),
      },
    } : {}),
  };
}

/** The shape's entries for a measured line, named clear of what the draft has. */
export function sewOnEntries(draft: GarmentDraft, line: SewOnLine, req: SewOnRequest): GarmentAttachment[] {
  const name = freeName(draft, (req.options as { name?: string } | undefined)?.name ?? req.shape);
  const o = { ...req.options, name };
  switch (req.shape) {
    case 'hood': return hoodShape(line, o as HoodShape);
    case 'brim': return brimShape(line, o as BrimShape);
    case 'ruffle': return ruffleShape(line, o as RuffleShape);
    case 'pocket': return pocketShape(line, o as PocketShape);
    case 'bow': return bowShape(line, o as BowShape);
    case 'patch': return patchShape(line, o as PatchShape);
    case 'tube':
    case 'sleeve':
    default: return tubeShape(line, o as TubeShape);
  }
}

/** A name for a new entry clear of what the draft has. */
function freeName(draft: GarmentDraft, base: string): string {
  const taken = new Set((draft.attached ?? []).map((a) => a.name));
  let name = base;
  for (let k = 2; [name, `${name}L`, `${name}R`, `${name}Panel`, `${name}Top`, `${name}Under`, `${name}Tails`].some((q) => taken.has(q)); k++) name = `${base}${k}`;
  return name;
}

/**
 * A set-in sleeve for the arm `line` goes round, as the engine drafts one:
 * the garment modelled with its own sleeves (`model` does it: off the main
 * thread in the app), and that arm's sleeve pieces taken off it, sewn along
 * the line. Null where the line goes round no arm.
 */
export async function sleeveFor(node: SceneNode, line: SewOnLine, o: SleeveShape, world: THREE.Matrix4,
  model: (n: SceneNode) => Promise<ClothModel | null>): Promise<GarmentAttachment[] | null> {
  const draft = node.cloth!.garment!, arm = line.part?.name;
  if (arm !== 'armL' && arm !== 'armR') return null;
  const sleeved: SceneNode = { ...node, cloth: { ...node.cloth!, garment: sleevedDraft(draft, o, garmentSettings(draft).sleeve) } };
  const m = await model(sleeved);
  if (!m) throw new Error('the sleeve could not be drafted: try again once the garment is built.');
  const inverse = world.clone().invert(), w = new THREE.Vector3();
  const made = sleeveEntries(m, arm === 'armL' ? 'L' : 'R', line.along, freeName(draft, o.name ?? 'sleeve'), (p) => { w.set(p[0], p[1], p[2]).applyMatrix4(inverse); return [w.x, w.y, w.z]; });
  return made.length ? made : null;
}

/** Sews the shape on: the draft with its entries added, and their names. A sleeve round no arm is a tube. */
export async function sewOnNode(node: SceneNode, scene: SceneNode[], req: SewOnRequest, fabrics?: readonly SceneFabric[]): Promise<{ draft: GarmentDraft; attached: string[] }> {
  const draft = node.cloth?.garment;
  if (!draft) throw new Error(`'${node.name || node.id}' is not a garment.`);
  if (!(SEW_ON_SHAPES as readonly string[]).includes(req.shape)) throw new Error(`Unknown shape '${req.shape}': one of ${SEW_ON_SHAPES.join(', ')}.`);
  if (typeof req.along !== 'string' || !req.along) throw new Error('Missing along: the garment line to sew it on.');
  const form = garmentForm(draft, scene);
  if (!form) throw new Error(`the garment '${node.name || node.id}' is fitted to '${draft.fitTo}', which is not a body form here.`);
  const model = modelForReadBack(node, scene, fabrics);
  if (!model) throw new Error(`'${node.name || node.id}' is still being modelled: sew on again once it is built.`);
  const world = clothWorldMatrix(scene, node);
  const line = measureLine(model, req.along, formFitLimbs(form, world), req.shape !== 'tube' && req.shape !== 'ruffle');
  const aside = (n: SceneNode) => (typeof Worker !== 'undefined' ? modelClothAside(n, world.elements.slice(), scene) : Promise.resolve(clothModel(n, world, scene)));
  const made = (req.shape === 'sleeve' ? await sleeveFor(node, line, (req.options ?? {}) as SleeveShape, world, aside) : null) ?? sewOnEntries(draft, line, req.shape === 'sleeve' ? { ...req, shape: 'tube' } : req);
  return { draft: { ...draft, attached: [...(draft.attached ?? []), ...made] }, attached: made.map((a) => a.name) };
}
