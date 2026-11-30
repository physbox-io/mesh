// Normalisation and merging of scene nodes returned by the copilot LLM.
//
// These were closures inside AICopilotPanel, which made them untestable: they
// only ever closed over `sceneGraph.nodes`, so they are pure functions once that
// is passed in explicitly. They are the last line of defence between a model's
// JSON and the store, and several silent scene-corruption bugs lived here.

import type { SceneGeom, SceneJoint, SceneNode } from '../types/scene';
import { normalizeMeshGeomData } from './geom';

// What the model hands back: any subset of the scene types, plus the ids the
// merge keys on. A real SceneNode satisfies RawNode, so the current scene can
// be passed in as the "existing" side without conversion.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RawGeom = Partial<SceneGeom> & { id?: string; [key: string]: any };
export type RawJoint = Partial<SceneJoint> & { id?: string };
export type RawNode = Partial<Omit<SceneNode, 'geoms' | 'joints' | 'children'>> & {
  geoms?: RawGeom[];
  joints?: RawJoint[];
  children?: RawNode[];
  rgba?: number[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [key: string]: any;
};

const randomSuffix = (len: number) => Math.random().toString(36).substring(2, 2 + len);

/**
 * Fills in defaults and repairs a raw node array from the LLM, resolving each
 * field against the matching node already in the scene so a model that restates
 * only what it changed doesn't blank out everything it left out.
 */
export function sanitizeAndNormalizeNodes(rawNodes: RawNode[], existingNodes: RawNode[] = []): SceneNode[] {
  if (!Array.isArray(rawNodes)) return [];

  const usedBodyNames = new Set<string>();
  const usedGeomNames = new Set<string>();

  const existingNodeMap = new Map<string, RawNode>();
  const collectExisting = (list: RawNode[]) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (item.id) existingNodeMap.set(item.id, item);
      if (item.name) existingNodeMap.set(item.name, item);
      if (item.children) collectExisting(item.children);
    }
  };
  collectExisting(existingNodes);

  const normalizeNode = (n: RawNode, idx: number): RawNode | null => {
    if (!n || typeof n !== 'object') return null;

    const baseId = n.id || `node_${Date.now()}_${idx}_${randomSuffix(4)}`;
    let baseName = n.name || baseId;

    if (usedBodyNames.has(baseName)) {
      baseName = `${baseName}_${randomSuffix(4)}`;
    }
    usedBodyNames.add(baseName);

    const existingNode = existingNodeMap.get(baseId) || existingNodeMap.get(baseName);
    const scadScript = n.scad !== undefined ? n.scad : existingNode?.scad;
    const meshScript = n.meshScript !== undefined ? n.meshScript : existingNode?.meshScript;
    const hasProceduralScript = Boolean(scadScript || meshScript);

    // An omitted pos falls back to the existing node here. There used to be a
    // second guard below this that ALSO reverted an all-zero pos to the existing
    // one - but omission is already handled by this ternary, so that guard could
    // only ever fire when the model deliberately sent [0,0,0]. It silently undid
    // every "move it to the origin" / "drop it to the floor" / "centre it"
    // request while the chat still reported success. Do not reintroduce it: an
    // explicit zero is a real instruction.
    const pos = Array.isArray(n.pos) && n.pos.length === 3
      ? n.pos.map((v: unknown) => typeof v === 'number' ? v : 0)
      : (existingNode?.pos || [0, 0, 0]);

    const euler = Array.isArray(n.euler) && n.euler.length === 3
      ? n.euler.map((v: unknown) => typeof v === 'number' ? v : 0)
      : (existingNode?.euler || [0, 0, 0]);

    const rawGeomsInput: RawGeom[] | undefined =
      Array.isArray(n.geoms) && n.geoms.length > 0
        ? n.geoms
        : !existingNode?.geoms &&
            (n.type ||
              n.size ||
              n.polygon ||
              n.profile ||
              n.vertices ||
              n.verticesZUp ||
              n.renderVertices)
          ? [
              {
                type: n.type,
                size: n.size,
                rgba: n.rgba,
                mass: n.mass,
                radius: n.radius,
                height: n.height,
                width: n.width,
                depth: n.depth,
                majorRadius: n.majorRadius,
                minorRadius: n.minorRadius,
                tubeRadius: n.tubeRadius,
                innerRadius: n.innerRadius,
                outerRadius: n.outerRadius,
                wallThickness: n.wallThickness,
                segments: n.segments,
                radialSegments: n.radialSegments,
                tubularSegments: n.tubularSegments,
                polygon: n.polygon,
                holes: n.holes,
                centered: n.centered,
                profile: n.profile,
                vertices: n.vertices,
                verticesZUp: n.verticesZUp,
                renderVertices: n.renderVertices,
                faces: n.faces,
              } as RawGeom,
            ]
          : undefined;

    const geoms = Array.isArray(rawGeomsInput) && rawGeomsInput.length > 0 ? rawGeomsInput.map((rawG: RawGeom, gIdx: number): RawGeom => {
      const g: RawGeom = { ...rawG };
      normalizeMeshGeomData(g);

      let gName = g.name || `${baseName}_geom_${gIdx}`;
      if (usedGeomNames.has(gName)) {
        gName = `${gName}_${randomSuffix(4)}`;
      }
      usedGeomNames.add(gName);

      const existingGeom = existingNode?.geoms?.[gIdx];
      const vertices = g.vertices || existingGeom?.vertices;
      const faces = g.faces || existingGeom?.faces;
      const renderVertices = g.renderVertices || existingGeom?.renderVertices;

      const hasMeshData = Array.isArray(vertices) && vertices.length > 0 && Array.isArray(faces) && faces.length > 0;
      let gType = g.type || existingGeom?.type || (hasProceduralScript || hasMeshData ? 'mesh' : 'box');
      if (gType === 'mesh' && !hasMeshData && !hasProceduralScript) {
        gType = 'box';
      }

      // size resolves against the existing geom like every other field here. It
      // used to fall straight through to [0.1, 0.1, 0.1] when the model didn't
      // restate it, silently resizing any primitive the model merely mentioned.
      const sourceSize = Array.isArray(g.size) && g.size.length > 0
        ? g.size
        : (Array.isArray(existingGeom?.size) && existingGeom.size.length > 0 ? existingGeom.size : null);

      let rawSize = sourceSize
        ? sourceSize.map((v: unknown) => typeof v === 'number' && !isNaN(v) && v > 0 ? v : 0.1)
        : [0.1, 0.1, 0.1];

      if (gType === 'box' && rawSize.length < 3) {
        rawSize = [rawSize[0] || 0.1, rawSize[1] || rawSize[0] || 0.1, rawSize[2] || rawSize[0] || 0.1];
      }
      // A capsule/cylinder needs [radius, half_length]; a 1-element size does not
      // error, it falls back to half_length = radius in the MJCF writer and
      // collapses the geom into a stub pill at its pos. Only fill this in when
      // there is no fromto, which specifies the span directly.
      if ((gType === 'capsule' || gType === 'cylinder') && rawSize.length < 2 && !Array.isArray(g.fromto)) {
        rawSize = [rawSize[0] || 0.1, rawSize[0] || 0.1];
      }

      const isDynamic = g.dynamic !== undefined
        ? g.dynamic
        : (existingGeom?.dynamic !== undefined ? existingGeom.dynamic : (hasProceduralScript || hasMeshData ? true : false));

      // Carry over fields this normaliser has no opinion on - fromto, contype,
      // conaffinity, condim, friction, solref, csg - from the geom already in
      // the scene, then let anything the model restated win. The old version
      // built a fixed object literal and dropped every one of them, so a mutate
      // that merely mentioned a geom silently deleted its span and its collision
      // filtering (the very thing the copilot's own system prompt tells the model
      // to preserve). Extras are only inherited when the type is unchanged: a
      // fromto inherited onto a geom the model just turned into a box would
      // override the size it asked for.
      const inherited = existingGeom && (g.type === undefined || g.type === existingGeom.type)
        ? existingGeom
        : {};

      return {
        ...inherited,
        ...g,
        id: g.id || existingGeom?.id || `geom_${randomSuffix(6)}`,
        name: gName,
        type: gType,
        size: rawSize,
        pos: Array.isArray(g.pos) ? g.pos : (existingGeom?.pos || [0, 0, 0]),
        rgba: Array.isArray(g.rgba) && g.rgba.length === 4 ? g.rgba : (existingGeom?.rgba || [0.6, 0.6, 0.9, 1]),
        mass: typeof g.mass === 'number' ? g.mass : (existingGeom?.mass ?? 1.0),
        dynamic: isDynamic,
        vertices,
        faces,
        renderVertices,
      };
    }) : (existingNode?.geoms ? [...existingNode.geoms] : []);

    if (hasProceduralScript && geoms.length === 0) {
      geoms.push({
        id: `geom_${randomSuffix(6)}`,
        name: `${baseName}_${meshScript ? 'proc' : 'scad'}_mesh`,
        type: 'mesh',
        size: [0.1, 0.1, 0.1],
        pos: [0, 0, 0],
        rgba: [0.6, 0.6, 0.9, 1],
        mass: 1.0,
        dynamic: true
      });
    }

    const joints: RawJoint[] = Array.isArray(n.joints) ? n.joints.map((j: RawJoint, jIdx: number): RawJoint => {
      const existingJoint = existingNode?.joints?.find((ej) => ej.name && ej.name === j.name) ?? existingNode?.joints?.[jIdx];
      const sameType = existingJoint && (j.type === undefined || j.type === existingJoint.type);
      const inherited = sameType ? existingJoint : {};
      return {
        ...inherited,
        ...j,
        id: j.id || existingJoint?.id || `joint_${randomSuffix(6)}`,
        name: j.name || existingJoint?.name || `${baseName}_joint_${jIdx}`,
        type: j.type || existingJoint?.type || 'hinge',
        axis: Array.isArray(j.axis) ? j.axis : (sameType && Array.isArray(existingJoint?.axis) ? existingJoint.axis : [0, 0, 1]),
        pos: Array.isArray(j.pos) ? j.pos : (sameType && Array.isArray(existingJoint?.pos) ? existingJoint.pos : [0, 0, 0]),
        damping: typeof j.damping === 'number' ? j.damping : (sameType && typeof existingJoint?.damping === 'number' ? existingJoint.damping : 0.1),
        stiffness: typeof j.stiffness === 'number' ? j.stiffness : (sameType && typeof existingJoint?.stiffness === 'number' ? existingJoint.stiffness : 0.0),
        ...(typeof j.springref === 'number' ? { springref: j.springref } : (sameType && typeof existingJoint?.springref === 'number' ? { springref: existingJoint.springref } : {})),
        ...(typeof j.limited === 'boolean' ? { limited: j.limited } : (sameType && typeof existingJoint?.limited === 'boolean' ? { limited: existingJoint.limited } : {})),
        ...(Array.isArray(j.range) ? { range: j.range } : (sameType && Array.isArray(existingJoint?.range) ? { range: existingJoint.range } : {})),
        actuator: j.actuator !== undefined ? j.actuator : (sameType ? existingJoint?.actuator : undefined),
      };
    }) : (existingNode?.joints || []);

    const children = Array.isArray(n.children)
      ? n.children.map((c: RawNode, cIdx: number) => normalizeNode(c, cIdx)).filter((c): c is RawNode => c !== null)
      : [];

    return {
      ...n,
      id: baseId,
      name: baseName,
      pos,
      euler,
      geoms,
      joints,
      children,
      ...(scadScript ? { scad: scadScript } : {}),
      ...(meshScript ? { meshScript } : {}),
    };
  };

  return rawNodes.map((n, idx) => normalizeNode(n, idx)).filter((n): n is RawNode => n !== null) as SceneNode[];
}

/**
 * Merges normalised LLM nodes over the current scene. `isFullReplacement` (the
 * generate path) discards the current scene entirely; otherwise every node the
 * model didn't mention is carried through untouched.
 */
export function mergeAndNormalizeNodes(
  rawNodes: RawNode[],
  existingNodes: RawNode[] = [],
  isFullReplacement: boolean = false
): SceneNode[] {
  const normalizedRaw = sanitizeAndNormalizeNodes(rawNodes, isFullReplacement ? [] : existingNodes);

  if (isFullReplacement || !existingNodes || existingNodes.length === 0) {
    return normalizedRaw;
  }

  const resultMap = new Map<string, RawNode>();
  existingNodes.forEach((node, index) => {
    const key = node.id || node.name || `node_${index}`;
    resultMap.set(key, JSON.parse(JSON.stringify(node)));
  });

  normalizedRaw.forEach((newNode: RawNode, idx: number) => {
    let matchedKey: string | null = null;

    for (const [k, existing] of resultMap.entries()) {
      if (k === newNode.id || k === newNode.name || existing.name === newNode.name || existing.id === newNode.id) {
        matchedKey = k;
        break;
      }
    }

    // There used to be a positional fallback here: an unmatched node was merged
    // onto whatever existing node sat at the same index. That is only correct
    // when the model restated the whole scene in order - when it returned just
    // the one body it added (against instructions, but it happens), the new body
    // was merged ONTO the first existing body instead of appended, corrupting a
    // node the user never asked to touch. An id/name that matches nothing now
    // means what it says: a new body.

    if (matchedKey && resultMap.has(matchedKey)) {
      // Guarded by the `resultMap.has` immediately above.
      const existingNode = resultMap.get(matchedKey)!;

      const mergedGeoms = (newNode.geoms && newNode.geoms.length > 0)
        ? newNode.geoms.map((g: RawGeom, gIdx: number): RawGeom => {
            const existingG = existingNode.geoms?.[gIdx];
            const vertices = g.vertices || existingG?.vertices;
            const faces = g.faces || existingG?.faces;
            const renderVertices = g.renderVertices || existingG?.renderVertices;
            const hasMesh = Array.isArray(vertices) && vertices.length > 0 && Array.isArray(faces) && faces.length > 0;
            const scadScript = newNode.scad !== undefined ? newNode.scad : existingNode.scad;
            const meshScript = newNode.meshScript !== undefined ? newNode.meshScript : existingNode.meshScript;

            return {
              ...g,
              type: g.type === 'box' && hasMesh ? 'mesh' : g.type,
              dynamic: g.dynamic !== undefined ? g.dynamic : (existingG?.dynamic !== undefined ? existingG.dynamic : (scadScript || meshScript || hasMesh ? true : false)),
              vertices,
              faces,
              renderVertices,
            };
          })
        : existingNode.geoms;

      resultMap.set(matchedKey, {
        ...existingNode,
        ...newNode,
        id: existingNode.id,
        name: newNode.name || existingNode.name,
        scad: newNode.scad !== undefined ? newNode.scad : existingNode.scad,
        ...(newNode.meshScript !== undefined || existingNode.meshScript !== undefined
          ? { meshScript: newNode.meshScript !== undefined ? newNode.meshScript : existingNode.meshScript }
          : {}),
        geoms: mergedGeoms,
        joints: (newNode.joints && newNode.joints.length > 0) ? newNode.joints : existingNode.joints,
        children: (newNode.children && newNode.children.length > 0) ? newNode.children : existingNode.children,
      });
    } else {
      const key = newNode.id || newNode.name || `node_${Date.now()}_${idx}`;
      resultMap.set(key, newNode);
    }
  });

  const finalNodes = Array.from(resultMap.values());

  for (const originalNode of existingNodes) {
    const exists = finalNodes.some(fn => fn.id === originalNode.id || fn.name === originalNode.name);
    if (!exists) {
      finalNodes.push(JSON.parse(JSON.stringify(originalNode)));
    }
  }

  return finalNodes as SceneNode[];
}

const BULKY_GEOM_KEYS = new Set([
  'vertices',
  'faces',
  'renderVertices',
  'baseVertices',
  'baseRenderVertices',
  'baseColliderVertices',
  'colliderVertices',
  'colliders',
  'paint',
  'paintLayer',
  'bakedMesh',
  'cachedMesh',
  'meshCache',
]);

const BULKY_NODE_KEYS = new Set([
  'colliders',
  'colliderVertices',
  'bakedMesh',
  'cachedMesh',
  'meshCache',
  'csgHash',
]);

const roundNum = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Produces a compact, LLM-friendly snapshot of the scene graph by stripping
 * bulky mesh/collider/cache arrays via a denylist while preserving all
 * structural, physics, material, acoustic, CSG, cloth, and feature metadata.
 */
export function serializeNodesCompact(nodes: SceneNode[]): RawNode[] {
  const serializeNode = (node: SceneNode): RawNode => {
    const compactNode: RawNode = {};

    for (const [key, value] of Object.entries(node)) {
      if (value === undefined || BULKY_NODE_KEYS.has(key)) continue;
      if (key === 'geoms' || key === 'joints' || key === 'children') continue;
      if (key === 'pos' && Array.isArray(value)) {
        compactNode.pos = (value as number[]).map(roundNum) as [number, number, number];
      } else if (key === 'euler' && Array.isArray(value)) {
        if ((value as number[]).some((e) => e !== 0)) {
          compactNode.euler = (value as number[]).map(roundNum) as [number, number, number];
        }
      } else {
        compactNode[key] = value;
      }
    }

    if (Array.isArray(node.geoms) && node.geoms.length > 0) {
      compactNode.geoms = node.geoms.map((g: SceneGeom) => {
        const geomObj: RawGeom = {};
        for (const [key, value] of Object.entries(g)) {
          if (value === undefined || BULKY_GEOM_KEYS.has(key)) continue;
          if (key === 'size' && Array.isArray(value)) {
            geomObj.size = (value as number[]).map(roundNum);
          } else if (key === 'pos' && Array.isArray(value)) {
            if ((value as number[]).some((p) => p !== 0)) {
              geomObj.pos = (value as number[]).map(roundNum) as [number, number, number];
            }
          } else if (key === 'fromto' && Array.isArray(value)) {
            geomObj.fromto = (value as number[]).map(roundNum) as [number, number, number, number, number, number];
          } else if (key === 'rgba' && Array.isArray(value)) {
            geomObj.rgba = (value as number[]).map((c) => Math.round(c * 100) / 100);
          } else if (key === 'mass' && typeof value === 'number') {
            geomObj.mass = roundNum(value);
          } else {
            geomObj[key] = value;
          }
        }
        return geomObj;
      });
    }

    if (Array.isArray(node.joints) && node.joints.length > 0) {
      compactNode.joints = node.joints.map((j: SceneJoint) => {
        const jointObj: RawJoint = {};
        for (const [key, value] of Object.entries(j)) {
          if (value === undefined) continue;
          if ((key === 'damping' || key === 'stiffness' || key === 'frictionloss') && typeof value === 'number') {
            if (value !== 0) (jointObj as Record<string, unknown>)[key] = roundNum(value);
          } else if (key === 'springref' && typeof value === 'number') {
            if (value !== 0) jointObj.springref = roundNum(value);
          } else if (key === 'range' && Array.isArray(value)) {
            jointObj.range = (value as number[]).map(roundNum) as [number, number];
          } else {
            (jointObj as Record<string, unknown>)[key] = value;
          }
        }
        return jointObj;
      });
    }

    const filteredChildren = node.children
      ?.filter((child: SceneNode) => !child.name?.includes('tooth') && !child.id?.includes('cog_'))
      .map(serializeNode);
    if (filteredChildren && filteredChildren.length > 0) {
      compactNode.children = filteredChildren;
    }

    return compactNode;
  };

  return (nodes || []).map(serializeNode);
}
