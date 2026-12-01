/**
 * Fabrics by name, the scene's own with the built-in ones. A scene fabric
 * (SceneGraph.fabrics) is a built-in fabric with its numbers changed under a
 * name of its own; any cloth, piece, collar, belt or attachment of the scene
 * names it as its `material`. Its numbers reach the cloth where the cloth is
 * built (clothInputs: the spec's `sceneFabrics`), so editing it reaches every
 * piece using it, and its name goes on into the pattern and the yardage.
 */

import type { ClothMaterial, ClothMaterialName, ClothSpec, FabricLook, ResolvedFabric, ResolvedFabricLook, SceneFabric } from '../../types/cloth';
import type { SceneNode } from '../../types/scene';
import { CLOTH_MATERIALS, fabricMaterial, resolveClothMaterial } from './clothMesh';
import { BUILT_IN_FABRIC_LOOK, FABRIC_GROUPS, FABRIC_INFO, fabricLabel, type FabricGroup } from './clothFabricData';

export { BUILT_IN_FABRIC_LOOK, fabricLabel };
import { garmentFabricName } from './garments';

export { garmentFabricName };

export type FabricTable = Record<string, ResolvedFabric>;

export const isBuiltInFabric = (name: unknown): name is ClothMaterialName => typeof name === 'string' && Object.hasOwn(CLOTH_MATERIALS, name);

const clamp01 = (v: number | undefined, fallback = 0): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fallback;

/** Resolve a fabric's surface look from a built-in base and optional overrides, all clamped to [0, 1]. */
export function resolveBaseFabricLook(base: ClothMaterialName, override?: FabricLook): ResolvedFabricLook {
  const b = BUILT_IN_FABRIC_LOOK[base] ?? BUILT_IN_FABRIC_LOOK.jersey;
  return {
    roughness: clamp01(override?.roughness, clamp01(b.roughness, 0.85)),
    clearcoat: clamp01(override?.clearcoat, clamp01(b.clearcoat, 0)),
    sheen: clamp01(override?.sheen, clamp01(b.sheen, 0)),
    metalness: clamp01(override?.metalness, clamp01(b.metalness, 0)),
    sparkle: clamp01(override?.sparkle, clamp01(b.sparkle, 0)),
    transmission: clamp01(override?.transmission, clamp01(b.transmission, 0)),
    pile: clamp01(override?.pile, clamp01(b.pile, 0)),
  };
}

/** A scene fabric's numbers in full: its base's, overridden (resolveClothMaterial's rule for bendFactor), plus its resolved look. */
export function resolveSceneFabric(f: SceneFabric): ResolvedFabric {
  const base = isBuiltInFabric(f.base) ? f.base : 'woven';
  return { ...resolveClothMaterial(CLOTH_MATERIALS[base], f.overrides), base, look: resolveBaseFabricLook(base, f.look) };
}

/** The scene's fabrics, resolved, by name. */
export function fabricTable(fabrics: readonly SceneFabric[] | undefined): FabricTable {
  const out: FabricTable = {};
  for (const f of fabrics ?? []) if (f && typeof f.name === 'string' && !isBuiltInFabric(f.name)) out[f.name] = resolveSceneFabric(f);
  return out;
}

/** Every fabric name a scene can use: the built-in ones, then its own. */
export function fabricNames(fabrics?: readonly SceneFabric[]): string[] {
  return [...Object.keys(CLOTH_MATERIALS), ...(fabrics ?? []).map((f) => f.name).filter((n) => !isBuiltInFabric(n))];
}

/** The built-in fabric a fabric's weave normal map comes from: itself, or a scene fabric's base. */
export function fabricLook(name: string | undefined, fabrics?: readonly SceneFabric[] | FabricTable): ClothMaterialName {
  if (isBuiltInFabric(name)) return name;
  const own = Array.isArray(fabrics) ? fabrics.find((f) => f.name === name) : name != null ? (fabrics as FabricTable | undefined)?.[name] : undefined;
  return own && isBuiltInFabric(own.base) ? own.base : 'jersey';
}

/** A fabric's resolved surface look by name (built-in or scene fabric). */
export function resolveFabricLook(name: string | undefined, fabrics?: readonly SceneFabric[] | FabricTable): ResolvedFabricLook {
  if (isBuiltInFabric(name)) return resolveBaseFabricLook(name);
  const own = Array.isArray(fabrics) ? fabrics.find((f) => f.name === name) : name != null ? (fabrics as FabricTable | undefined)?.[name] : undefined;
  if (!own) return resolveBaseFabricLook('jersey');
  const base = isBuiltInFabric(own.base) ? own.base : 'jersey';
  return resolveBaseFabricLook(base, own.look);
}

/** A fabric's numbers by name, in a scene with these fabrics. */
export const sceneFabricMaterial = (name: string | undefined, fabrics?: readonly SceneFabric[], fallback: ClothMaterialName = 'jersey'): ClothMaterial =>
  fabricMaterial(name, fabricTable(fabrics), fallback);


/** The fabrics to pick from, in their families, the scene's own first. */
export function fabricOptions(fabrics?: readonly SceneFabric[]): { group: FabricGroup | 'This scene'; options: { id: string; label: string }[] }[] {
  const own = (fabrics ?? []).filter((f) => !isBuiltInFabric(f.name)).map((f) => ({ id: f.name, label: f.name }));
  const groups = FABRIC_GROUPS.map((group) => ({
    group,
    options: (Object.keys(FABRIC_INFO) as ClothMaterialName[]).filter((k) => FABRIC_INFO[k].group === group).map((id) => ({ id, label: FABRIC_INFO[id].label })),
  }));
  return own.length ? [{ group: 'This scene' as const, options: own }, ...groups] : groups;
}

/** Every fabric name a cloth spec uses, wherever in it (a piece, a collar, a belt, an attachment, a piece's own fabric). */
export function fabricsUsed(spec: ClothSpec | undefined): Set<string> {
  const out = new Set<string>();
  const walk = (v: unknown) => {
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v)) {
      if (k === 'sceneFabrics') continue;
      if (k === 'material' && typeof x === 'string') out.add(x);
      else if (x && typeof x === 'object') walk(x);
    }
  };
  walk(spec);
  return out;
}

/**
 * `node` with the scene fabrics its cloth names filled in (ClothSpec.sceneFabrics),
 * as it is built; the same node when it names none. Only those it uses, so a
 * fabric it does not use changing leaves its model as it was.
 */
export function withSceneFabrics(node: SceneNode, fabrics: readonly SceneFabric[] | undefined): SceneNode {
  if (!node.cloth || !fabrics?.length) return node;
  const table = fabricTable(fabrics), used: FabricTable = {};
  for (const name of fabricsUsed(node.cloth)) if (Object.hasOwn(table, name)) used[name] = table[name];
  if (!Object.keys(used).length) return node;
  return { ...node, cloth: { ...node.cloth, sceneFabrics: used } };
}

/** A cloth's own fabric by name: a garment's (garmentFabricName), else the cloth's, jersey when unset as the model takes it. */
export const clothFabricName = (spec: ClothSpec): string => (spec.garment ? garmentFabricName(spec) : spec.material ?? 'jersey');

/** A cloth's own fabric (a garment's by garmentFabricName), its overrides applied. */
export function specFabric(spec: ClothSpec): ClothMaterial {
  const name = spec.garment ? garmentFabricName(spec) : spec.material;
  return resolveClothMaterial(fabricMaterial(name, spec.sceneFabrics), spec.materialOverrides);
}

/** The names of the scene's own fabrics. */
export const fabricNamesOf = (fabrics: readonly SceneFabric[] | undefined): string[] => (fabrics ?? []).map((f) => f.name);

/** What a fabric's numbers may be: each override is held to its range, with what it means. */
export const FABRIC_LIMITS: Record<Exclude<keyof ClothMaterial, 'bending'>, { min: number; max: number; what: string }> = {
  arealDensity: { min: 0.005, max: 5, what: 'kg/m²' },
  young: { min: 1e3, max: 1e10, what: 'Pa' },
  weftScale: { min: 0.05, max: 5, what: 'a ratio' },
  biasScale: { min: 0.05, max: 5, what: 'a ratio' },
  poisson: { min: 0, max: 0.49, what: 'a ratio' },
  thickness: { min: 2e-5, max: 0.05, what: 'metres' },
  bendFactor: { min: 1e-6, max: 100, what: 'a factor' },
  damping: { min: 0, max: 1, what: 'a fraction' },
  friction: { min: 0, max: 2, what: 'a coefficient' },
  windCd: { min: 0, max: 3, what: 'a drag coefficient' },
  give: { min: 0, max: 1, what: 'a fraction' },
  easeIn: { min: 0, max: 0.5, what: 'a fraction' },
};

/** What a fabric's surface look properties may be: each is a 0..1 fraction. */
export const FABRIC_LOOK_LIMITS: Record<keyof FabricLook, { min: number; max: number; what: string }> = {
  roughness: { min: 0, max: 1, what: 'a fraction' },
  clearcoat: { min: 0, max: 1, what: 'a fraction' },
  sheen: { min: 0, max: 1, what: 'a fraction' },
  metalness: { min: 0, max: 1, what: 'a fraction' },
  sparkle: { min: 0, max: 1, what: 'a fraction' },
  transmission: { min: 0, max: 1, what: 'a fraction' },
  pile: { min: 0, max: 1, what: 'a fraction' },
};

/**
 * Directional tensile stiffness multiplier for a fabric edge along pattern
 * vector `(du, dv)` when the piece's grain (warp) is tilted by `grainDeg`
 * degrees from `+v` (`0` = straight/warp along `+v`, `90` = cross-grain along
 * `+u`, `45` = true bias).
 *
 * Smooth π-periodic interpolation:
 *   - θ = 0°  -> `1` (warp)
 *   - θ = 90° -> `weftScale` (weft / cross-grain)
 *   - θ = 45° -> `biasScale` (true bias)
 */
export function anisotropicEdgeScale(
  material: Pick<ClothMaterial, 'weftScale' | 'biasScale'>,
  du: number,
  dv: number,
  grainDeg = 0,
): number {
  if (du === 0 && dv === 0) return 1;
  const w = material.weftScale ?? 1;
  const b = material.biasScale ?? 0.5 * (1 + w);
  if (w === 1 && b === 1) return 1;
  const len = Math.hypot(du, dv);
  if (len < 1e-12) return 1;
  const eu = du / len, ev = dv / len;
  const g = (grainDeg * Math.PI) / 180;
  const cosTheta = eu * Math.sin(g) + ev * Math.cos(g);
  const c2 = cosTheta * cosTheta;
  const s2 = 1 - c2;
  const sin2_2theta = 4 * c2 * s2;
  const scale = c2 + w * s2 + (b - 0.5 * (1 + w)) * sin2_2theta;
  const floor = Math.max(1e-3, 0.05 * Math.min(1, w > 0 ? w : 1, b > 0 ? b : 1));
  return Math.max(floor, scale);
}

/**
 * A fabric definition as given (the editor's, or MCP's once its lengths are
 * metres), checked: a name of its own, a base that is a fabric (a scene
 * fabric's is taken as its base, overrides and look, under these), overrides
 * that are fabric numbers in range, and look properties in [0, 1]. A null
 * override or look field clears it back to the base's. `existing` are the
 * scene's fabrics as they stand.
 */
export function normalizeSceneFabric(raw: unknown, existing: readonly SceneFabric[] = []): { fabric: SceneFabric } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'A fabric is an object: { name, base, overrides, look }.' };
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === 'string' ? r.name.trim() : '';
  if (!name) return { error: 'A fabric needs a name.' };
  if (name.length > 60) return { error: `Fabric name '${name.slice(0, 20)}…' is longer than 60 characters.` };
  if (isBuiltInFabric(name)) return { error: `'${name}' is a built-in fabric; give the scene's own fabric a name of its own.` };
  const was = existing.find((f) => f.name === name);
  const baseName = r.base == null ? was?.base : r.base;
  if (baseName == null) return { error: `Fabric '${name}' needs a base: one of ${Object.keys(CLOTH_MATERIALS).join(', ')}, or one of the scene's own.` };
  const from = isBuiltInFabric(baseName) ? null : existing.find((f) => f.name === baseName && f.name !== name);
  if (!isBuiltInFabric(baseName) && !from) {
    return { error: `Fabric '${name}': base ${JSON.stringify(baseName)} is not a fabric: one of ${fabricNames(existing.filter((f) => f.name !== name)).join(', ')}.` };
  }
  if (r.overrides != null && (typeof r.overrides !== 'object' || Array.isArray(r.overrides))) return { error: `Fabric '${name}': overrides is an object of fabric numbers.` };
  const given = (r.overrides ?? {}) as Record<string, unknown>;
  const overrides: Record<string, number | boolean> = { ...(from?.overrides ?? {}), ...(r.base == null || r.base === was?.base ? (was?.overrides ?? {}) : {}) };
  for (const [k, v] of Object.entries(given)) {
    if (k === 'bending') {
      if (v === null) { delete overrides[k]; continue; }
      if (typeof v !== 'boolean') return { error: `Fabric '${name}': overrides.bending is true or false.` };
      overrides[k] = v;
      continue;
    }
    const lim = FABRIC_LIMITS[k as keyof typeof FABRIC_LIMITS];
    if (!lim) return { error: `Fabric '${name}': overrides.${k} is not a fabric number (${[...Object.keys(FABRIC_LIMITS), 'bending'].join(', ')}).` };
    if (v === null) { delete overrides[k]; continue; }
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lim.min || v > lim.max) {
      return { error: `Fabric '${name}': overrides.${k} is ${JSON.stringify(v)}; it is ${lim.what}, ${lim.min} to ${lim.max}.` };
    }
    overrides[k] = v;
  }
  if (r.look != null && (typeof r.look !== 'object' || Array.isArray(r.look))) {
    return { error: `Fabric '${name}': look is an object of look properties (${Object.keys(FABRIC_LOOK_LIMITS).join(', ')}).` };
  }
  const givenLook = (r.look ?? {}) as Record<string, unknown>;
  const look: Record<string, number> = { ...(from?.look ?? {}), ...(r.base == null || r.base === was?.base ? (was?.look ?? {}) : {}) };
  for (const [k, v] of Object.entries(givenLook)) {
    const lim = FABRIC_LOOK_LIMITS[k as keyof typeof FABRIC_LOOK_LIMITS];
    if (!lim) return { error: `Fabric '${name}': look.${k} is not a look property (${Object.keys(FABRIC_LOOK_LIMITS).join(', ')}).` };
    if (v === null) { delete look[k]; continue; }
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lim.min || v > lim.max) {
      return { error: `Fabric '${name}': look.${k} is ${JSON.stringify(v)}; it is ${lim.what}, ${lim.min} to ${lim.max}.` };
    }
    look[k] = v;
  }
  const base = from ? from.base : (baseName as ClothMaterialName);
  return {
    fabric: {
      name,
      base,
      ...(Object.keys(overrides).length ? { overrides: overrides as Partial<ClothMaterial> } : {}),
      ...(Object.keys(look).length ? { look: look as FabricLook } : {}),
    },
  };
}

/** `fabrics` with `fabric` defined in it: in place of one of its name, else at the end. */
export const withFabric = (fabrics: readonly SceneFabric[] | undefined, fabric: SceneFabric): SceneFabric[] => {
  const list = [...(fabrics ?? [])], i = list.findIndex((f) => f.name === fabric.name);
  if (i >= 0) list[i] = fabric; else list.push(fabric);
  return list;
};

/** The bodies whose cloth names `name` anywhere (by name). */
export function fabricUsers(nodes: readonly SceneNode[], name: string): string[] {
  const out: string[] = [];
  const walk = (list: readonly SceneNode[]) => {
    for (const n of list) {
      if (n.cloth && fabricsUsed(n.cloth).has(name)) out.push(n.name || n.id);
      if (n.children?.length) walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

/** A scene's whole list of fabrics, checked one by one in order (a later may build on an earlier). */
export function normalizeSceneFabrics(raw: unknown): { fabrics: SceneFabric[] } | { error: string } {
  if (raw == null) return { fabrics: [] };
  if (!Array.isArray(raw)) return { error: 'fabrics is a list of { name, base, overrides }.' };
  const out: SceneFabric[] = [];
  for (const f of raw) {
    const name = f && typeof f === 'object' ? (f as { name?: unknown }).name : undefined;
    if (typeof name === 'string' && out.some((o) => o.name === name.trim())) return { error: `Two fabrics are called '${name}'.` };
    const r = normalizeSceneFabric(f, out);
    if ('error' in r) return r;
    out.push(r.fabric);
  }
  return { fabrics: out };
}
