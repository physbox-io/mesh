import type { PaintLayer } from './vertexPaint';
import {
  buildParsedSTLResult,
  type BoundingBox,
  type ParsedSTLResult,
  type STLParseOptions,
} from './stlParser';

export type MeshFormat = 'stl' | 'ply' | 'obj';

export interface ParsedMeshResult extends ParsedSTLResult {
  /** Flat sRGB uint8 triples [r0,g0,b0, ...] (length = vertCount * 3), when the source mesh carries vertex colors. */
  vertexColors?: Uint8Array;
  /** Mesh PaintLayer populated directly from vertexColors (res: [], coverage 255). */
  paint?: PaintLayer;
  /** Detected or requested source format. */
  format: MeshFormat;
}

export const MAX_PLY_VERTICES = 5_000_000;
export const MAX_PLY_FACES = 5_000_000;

/**
 * Convert flat RGB uint8 vertex colors (length = vertCount * 3) into Mesh's
 * native `PaintLayer` format (`res: []`, full coverage 255) so imported colors
 * work immediately in Three.js raster view, Path-Traced Render, `physics_paint`,
 * and 3MF color export.
 */
export function vertexColorsToPaintLayer(
  colors: Uint8Array | ArrayLike<number>,
  vertCount: number,
): PaintLayer | undefined {
  if (!colors || vertCount <= 0 || colors.length < vertCount * 3) return undefined;
  const idx = new Array<number>(vertCount);
  const rgba = new Array<number>(vertCount * 4);
  for (let v = 0; v < vertCount; v++) {
    idx[v] = v;
    const c = v * 3;
    const o = v * 4;
    rgba[o] = clampByte(colors[c]);
    rgba[o + 1] = clampByte(colors[c + 1]);
    rgba[o + 2] = clampByte(colors[c + 2]);
    rgba[o + 3] = 255;
  }
  return { res: [], idx, rgba };
}

function clampByte(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  if (v >= 255) return 255;
  return Math.round(v);
}

/** Detect mesh format from an optional hint (format name or filename) or raw data header. */
export function detectMeshFormat(
  data: ArrayBuffer | string,
  hint?: string,
): MeshFormat {
  if (hint) {
    const h = hint.trim().toLowerCase();
    if (h === 'ply' || h.endsWith('.ply')) return 'ply';
    if (h === 'obj' || h.endsWith('.obj')) return 'obj';
    if (h === 'stl' || h.endsWith('.stl')) return 'stl';
  }

  let head: string;
  if (typeof data === 'string') {
    head = data.slice(0, 16384);
  } else {
    const bytes = new Uint8Array(data, 0, Math.min(data.byteLength, 16384));
    // PLY always starts with ASCII "ply\n" or "ply\r\n" even for binary PLY.
    if (
      bytes.length >= 4 &&
      bytes[0] === 0x70 && // 'p'
      bytes[1] === 0x6c && // 'l'
      bytes[2] === 0x79 && // 'y'
      (bytes[3] === 0x0a || bytes[3] === 0x0d || bytes[3] === 0x20)
    ) {
      return 'ply';
    }
    // Check for null bytes -> binary STL (OBJ is strictly ASCII).
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 0) return 'stl';
    }
    head = new TextDecoder('latin1').decode(bytes);
  }

  if (/^\s*ply[\r\n\s]/i.test(head)) return 'ply';
  if (/^\s*solid\b/i.test(head) && /\bfacet\b/i.test(head)) return 'stl';
  // Wavefront OBJ: vertex/normal/texcoord lines (including scientific notation) or mtllib/usemtl
  if (
    /(?:^|\r?\n)\s*(?:v|vn|vt)\s+[-+\d.eE]+\s+[-+\d.eE]+/.test(head) ||
    /(?:^|\r?\n)\s*(?:mtllib|usemtl)\s+\S+/.test(head)
  ) {
    return 'obj';
  }
  return 'stl';
}

// ---------------------------------------------------------------------------
// Shared normalization for indexed meshes (PLY & OBJ)
// ---------------------------------------------------------------------------

function normalizeIndexedMesh(
  rawPositions: Float64Array | number[],
  rawFaces: number[],
  rawColors: Uint8Array | null,
  options: STLParseOptions,
  format: 'ply' | 'obj',
): ParsedMeshResult {
  const rawVertCount = Math.floor(rawPositions.length / 3);
  if (rawVertCount === 0 || rawFaces.length < 3) {
    throw new Error('The file contains no triangles.');
  }

  // Filter valid triangles and compute raw bounding box over referenced finite vertices.
  const used = new Uint8Array(rawVertCount);
  const validFaces: number[] = [];
  for (let i = 0; i + 2 < rawFaces.length; i += 3) {
    const a = rawFaces[i];
    const b = rawFaces[i + 1];
    const c = rawFaces[i + 2];
    if (
      a < 0 || a >= rawVertCount ||
      b < 0 || b >= rawVertCount ||
      c < 0 || c >= rawVertCount ||
      a === b || b === c || c === a
    ) {
      continue;
    }
    const ax = rawPositions[a * 3], ay = rawPositions[a * 3 + 1], az = rawPositions[a * 3 + 2];
    const bx = rawPositions[b * 3], by = rawPositions[b * 3 + 1], bz = rawPositions[b * 3 + 2];
    const cx = rawPositions[c * 3], cy = rawPositions[c * 3 + 1], cz = rawPositions[c * 3 + 2];
    if (
      !Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az) ||
      !Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz) ||
      !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)
    ) {
      continue;
    }
    used[a] = 1;
    used[b] = 1;
    used[c] = 1;
    validFaces.push(a, b, c);
  }

  if (validFaces.length === 0) {
    throw new Error('The file contains no valid finite triangles.');
  }

  const rawMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const rawMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let v = 0; v < rawVertCount; v++) {
    if (!used[v]) continue;
    const x = rawPositions[v * 3];
    const y = rawPositions[v * 3 + 1];
    const z = rawPositions[v * 3 + 2];
    if (x < rawMin[0]) rawMin[0] = x;
    if (x > rawMax[0]) rawMax[0] = x;
    if (y < rawMin[1]) rawMin[1] = y;
    if (y > rawMax[1]) rawMax[1] = y;
    if (z < rawMin[2]) rawMin[2] = z;
    if (z > rawMax[2]) rawMax[2] = z;
  }

  const rawBbox: BoundingBox = {
    min: rawMin,
    max: rawMax,
    size: [rawMax[0] - rawMin[0], rawMax[1] - rawMin[1], rawMax[2] - rawMin[2]],
    center: [
      (rawMin[0] + rawMax[0]) / 2,
      (rawMin[1] + rawMax[1]) / 2,
      (rawMin[2] + rawMax[2]) / 2,
    ],
  };
  const diagM = Math.hypot(...rawBbox.size);

  let scaleX = 1.0;
  let scaleY = 1.0;
  let scaleZ = 1.0;

  if (options.scale !== undefined) {
    if (typeof options.scale === 'number') {
      scaleX = scaleY = scaleZ = options.scale;
    } else {
      [scaleX, scaleY, scaleZ] = options.scale;
    }
  } else if (options.autoScaleMmToMeters !== false && diagM > 2.0) {
    scaleX = scaleY = scaleZ = 0.001;
  }

  const [ox, oy, oz] = options.recentre
    ? [rawBbox.center[0] * scaleX, rawBbox.center[1] * scaleY, rawBbox.min[2] * scaleZ]
    : [0, 0, 0];

  // Compact referenced vertices while preserving exact order and per-vertex colors.
  const remap = new Int32Array(rawVertCount).fill(-1);
  const zUpVerts: number[] = [];
  const yUpVerts: number[] = [];
  const compactColors: number[] | null = rawColors ? [] : null;

  for (let v = 0; v < rawVertCount; v++) {
    if (!used[v]) continue;
    const newIdx = zUpVerts.length / 3;
    remap[v] = newIdx;
    const x = rawPositions[v * 3] * scaleX - ox;
    const y = rawPositions[v * 3 + 1] * scaleY - oy;
    const z = rawPositions[v * 3 + 2] * scaleZ - oz;
    zUpVerts.push(x, y, z);
    yUpVerts.push(x, z, -y);
    if (compactColors && rawColors) {
      compactColors.push(rawColors[v * 3], rawColors[v * 3 + 1], rawColors[v * 3 + 2]);
    }
  }

  const faces = new Array<number>(validFaces.length);
  for (let i = 0; i < validFaces.length; i++) {
    faces[i] = remap[validFaces[i]];
  }

  const partName =
    (options.name || `imported_${format}`).replace(/[\r\n{}]+/g, ' ').trim() || `imported_${format}`;
  const base = buildParsedSTLResult(zUpVerts, yUpVerts, faces, [scaleX, scaleY, scaleZ], partName);

  const vertexColors = compactColors ? new Uint8Array(compactColors) : undefined;
  const paint = vertexColors ? vertexColorsToPaintLayer(vertexColors, zUpVerts.length / 3) : undefined;

  return {
    ...base,
    ...(vertexColors ? { vertexColors } : {}),
    ...(paint ? { paint } : {}),
    format,
  };
}

// ---------------------------------------------------------------------------
// PLY Parser (ASCII + binary_little_endian + binary_big_endian)
// ---------------------------------------------------------------------------

type PlyScalarType =
  | 'char' | 'int8'
  | 'uchar' | 'uint8'
  | 'short' | 'int16'
  | 'ushort' | 'uint16'
  | 'int' | 'int32'
  | 'uint' | 'uint32'
  | 'float' | 'float32'
  | 'double' | 'float64';

interface PlyScalarProp {
  kind: 'scalar';
  type: PlyScalarType;
  name: string;
}

interface PlyListProp {
  kind: 'list';
  countType: PlyScalarType;
  itemType: PlyScalarType;
  name: string;
}

type PlyProp = PlyScalarProp | PlyListProp;

interface PlyElement {
  name: string;
  count: number;
  properties: PlyProp[];
}

const SCALAR_SIZES: Record<PlyScalarType, number> = {
  char: 1, int8: 1,
  uchar: 1, uint8: 1,
  short: 2, int16: 2,
  ushort: 2, uint16: 2,
  int: 4, int32: 4,
  uint: 4, uint32: 4,
  float: 4, float32: 4,
  double: 8, float64: 8,
};

function isScalarType(t: string): t is PlyScalarType {
  return Object.prototype.hasOwnProperty.call(SCALAR_SIZES, t);
}

function isFloatType(t: PlyScalarType): boolean {
  return t === 'float' || t === 'float32' || t === 'double' || t === 'float64';
}

function readBinaryScalar(
  view: DataView,
  offset: number,
  type: PlyScalarType,
  littleEndian: boolean,
): number {
  switch (type) {
    case 'char':
    case 'int8':
      return view.getInt8(offset);
    case 'uchar':
    case 'uint8':
      return view.getUint8(offset);
    case 'short':
    case 'int16':
      return view.getInt16(offset, littleEndian);
    case 'ushort':
    case 'uint16':
      return view.getUint16(offset, littleEndian);
    case 'int':
    case 'int32':
      return view.getInt32(offset, littleEndian);
    case 'uint':
    case 'uint32':
      return view.getUint32(offset, littleEndian);
    case 'float':
    case 'float32':
      return view.getFloat32(offset, littleEndian);
    case 'double':
    case 'float64':
      return view.getFloat64(offset, littleEndian);
  }
}

function normalizeColorValue(val: number, type: PlyScalarType): number {
  if (isFloatType(type)) {
    return clampByte(val <= 1.0 ? val * 255 : val);
  }
  return clampByte(val);
}

function findHeaderEndByte(bytes: Uint8Array): { headerText: string; bodyOffset: number } {
  // Scan for "end_header" followed by \n or \r\n within the first 64 KB.
  const limit = Math.min(bytes.length, 65536);
  const headText = new TextDecoder('latin1').decode(bytes.subarray(0, limit));
  const match = /(?:^|\r?\n)end_header[ \t]*(?:\r?\n|$)/.exec(headText);
  if (!match) {
    throw new Error('Invalid PLY file: missing end_header.');
  }
  const bodyOffset = match.index + match[0].length;
  const headerText = headText.slice(0, match.index + match[0].length);
  return { headerText, bodyOffset };
}

/** Parse an ASCII or binary PLY mesh (with optional per-vertex RGB colors). */
export function parsePLY(
  data: ArrayBuffer | string,
  options: STLParseOptions = {},
): ParsedMeshResult {
  const bytes =
    typeof data === 'string'
      ? new TextEncoder().encode(data)
      : new Uint8Array(data);

  if (bytes.byteLength < 10) {
    throw new Error('Invalid or empty PLY file.');
  }

  const { headerText, bodyOffset } = findHeaderEndByte(bytes);
  const headerLines = headerText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  if (headerLines[0] !== 'ply') {
    throw new Error('Invalid PLY file: header must start with "ply".');
  }

  let plyFormat: 'ascii' | 'binary_little_endian' | 'binary_big_endian' | null = null;
  const elements: PlyElement[] = [];
  let currentElem: PlyElement | null = null;

  for (let i = 1; i < headerLines.length; i++) {
    const line = headerLines[i];
    if (line === 'end_header') break;
    if (line.startsWith('comment') || line.startsWith('obj_info')) continue;

    const parts = line.split(/\s+/);
    if (parts[0] === 'format') {
      if (
        parts[1] === 'ascii' ||
        parts[1] === 'binary_little_endian' ||
        parts[1] === 'binary_big_endian'
      ) {
        plyFormat = parts[1];
      } else {
        throw new Error(`Unsupported PLY format: ${parts[1] ?? '(missing)'}`);
      }
    } else if (parts[0] === 'element') {
      const name = parts[1];
      const count = Number.parseInt(parts[2] ?? '', 10);
      if (!name || !Number.isFinite(count) || count < 0) {
        throw new Error(`Invalid PLY element declaration: "${line}"`);
      }
      if (name === 'vertex' && count > MAX_PLY_VERTICES) {
        throw new Error(`PLY declares ${count.toLocaleString()} vertices, exceeding limit ${MAX_PLY_VERTICES.toLocaleString()}.`);
      }
      if (name === 'face' && count > MAX_PLY_FACES) {
        throw new Error(`PLY declares ${count.toLocaleString()} faces, exceeding limit ${MAX_PLY_FACES.toLocaleString()}.`);
      }
      currentElem = { name, count, properties: [] };
      elements.push(currentElem);
    } else if (parts[0] === 'property') {
      if (!currentElem) continue;
      if (parts[1] === 'list') {
        const countType = parts[2];
        const itemType = parts[3];
        const name = parts[4];
        if (!isScalarType(countType) || !isScalarType(itemType) || !name) {
          throw new Error(`Invalid PLY list property: "${line}"`);
        }
        currentElem.properties.push({ kind: 'list', countType, itemType, name });
      } else {
        const type = parts[1];
        const name = parts[2];
        if (!isScalarType(type) || !name) {
          throw new Error(`Invalid PLY scalar property: "${line}"`);
        }
        currentElem.properties.push({ kind: 'scalar', type, name });
      }
    }
  }

  if (!plyFormat) {
    throw new Error('Invalid PLY file: missing format declaration.');
  }

  const vertexElem = elements.find((e) => e.name === 'vertex');
  const faceElem = elements.find((e) => e.name === 'face');
  if (!vertexElem || vertexElem.count === 0) {
    throw new Error('The PLY file contains no vertices.');
  }
  if (!faceElem || faceElem.count === 0) {
    throw new Error('The PLY file contains no triangles.');
  }

  // Locate x, y, z and optional color properties on vertex element.
  const findProp = (elem: PlyElement, names: string[]) =>
    elem.properties.findIndex((p) => p.kind === 'scalar' && names.includes(p.name));

  const xIdx = findProp(vertexElem, ['x']);
  const yIdx = findProp(vertexElem, ['y']);
  const zIdx = findProp(vertexElem, ['z']);
  if (xIdx < 0 || yIdx < 0 || zIdx < 0) {
    throw new Error('PLY vertex element is missing x, y, or z properties.');
  }

  const rIdx = findProp(vertexElem, ['red', 'r', 'diffuse_red']);
  const gIdx = findProp(vertexElem, ['green', 'g', 'diffuse_green']);
  const bIdx = findProp(vertexElem, ['blue', 'b', 'diffuse_blue']);
  const hasColors = rIdx >= 0 && gIdx >= 0 && bIdx >= 0;

  const faceIndicesPropIdx = faceElem.properties.findIndex(
    (p) => p.kind === 'list' && (p.name === 'vertex_indices' || p.name === 'vertex_index'),
  );
  if (faceIndicesPropIdx < 0) {
    throw new Error('PLY face element is missing vertex_indices list property.');
  }

  const rawPositions = new Float64Array(vertexElem.count * 3);
  const rawColors = hasColors ? new Uint8Array(vertexElem.count * 3) : null;
  const rawFaces: number[] = [];

  if (plyFormat === 'ascii') {
    // Always decode from UTF-8 byte offset so multi-byte UTF-8 chars in PLY header comments never misalign slicing.
    const bodyText = new TextDecoder('utf-8').decode(bytes.subarray(bodyOffset));
    const lines = bodyText.split(/\r?\n/);
    let lineCursor = 0;

    const nextLineTokens = (): string[] => {
      while (lineCursor < lines.length) {
        const trimmed = lines[lineCursor++].trim();
        if (trimmed.length > 0) return trimmed.split(/\s+/);
      }
      throw new Error('Unexpected end of ASCII PLY data.');
    };

    const rType = hasColors ? (vertexElem.properties[rIdx] as PlyScalarProp).type : 'uchar';
    const gType = hasColors ? (vertexElem.properties[gIdx] as PlyScalarProp).type : 'uchar';
    const bType = hasColors ? (vertexElem.properties[bIdx] as PlyScalarProp).type : 'uchar';

    for (const elem of elements) {
      if (elem === vertexElem) {
        for (let v = 0; v < elem.count; v++) {
          const tok = nextLineTokens();
          rawPositions[v * 3] = Number(tok[xIdx]);
          rawPositions[v * 3 + 1] = Number(tok[yIdx]);
          rawPositions[v * 3 + 2] = Number(tok[zIdx]);
          if (rawColors) {
            rawColors[v * 3] = normalizeColorValue(Number(tok[rIdx]), rType);
            rawColors[v * 3 + 1] = normalizeColorValue(Number(tok[gIdx]), gType);
            rawColors[v * 3 + 2] = normalizeColorValue(Number(tok[bIdx]), bType);
          }
        }
      } else if (elem === faceElem) {
        for (let f = 0; f < elem.count; f++) {
          const tok = nextLineTokens();
          let t = 0;
          for (let p = 0; p < elem.properties.length; p++) {
            const prop = elem.properties[p];
            if (prop.kind === 'scalar') {
              t += 1;
            } else {
              const cnt = Number.parseInt(tok[t++], 10);
              if (!Number.isFinite(cnt) || cnt < 0) {
                throw new Error('Invalid ASCII PLY list count.');
              }
              if (p === faceIndicesPropIdx && cnt >= 3) {
                const i0 = Number.parseInt(tok[t], 10);
                for (let k = 1; k + 1 < cnt; k++) {
                  rawFaces.push(
                    i0,
                    Number.parseInt(tok[t + k], 10),
                    Number.parseInt(tok[t + k + 1], 10),
                  );
                }
              }
              t += cnt;
            }
          }
        }
      } else {
        for (let k = 0; k < elem.count; k++) {
          nextLineTokens();
        }
      }
    }
  } else {
    // Binary PLY (little-endian or big-endian)
    const littleEndian = plyFormat === 'binary_little_endian';
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = bodyOffset;

    const ensureBytes = (need: number) => {
      if (need < 0 || offset + need > bytes.byteLength) {
        throw new Error('Truncated or corrupt binary PLY file.');
      }
    };

    for (const elem of elements) {
      if (elem === vertexElem) {
        // Precompute fixed vertex stride if all vertex properties are scalar (standard case).
        const allScalar = elem.properties.every((p) => p.kind === 'scalar');
        if (allScalar) {
          let stride = 0;
          const propOffsets: number[] = [];
          for (const p of elem.properties) {
            propOffsets.push(stride);
            stride += SCALAR_SIZES[(p as PlyScalarProp).type];
          }
          ensureBytes(stride * elem.count);

          const xOff = propOffsets[xIdx], xType = (elem.properties[xIdx] as PlyScalarProp).type;
          const yOff = propOffsets[yIdx], yType = (elem.properties[yIdx] as PlyScalarProp).type;
          const zOff = propOffsets[zIdx], zType = (elem.properties[zIdx] as PlyScalarProp).type;
          const rOff = hasColors ? propOffsets[rIdx] : 0;
          const gOff = hasColors ? propOffsets[gIdx] : 0;
          const bOff = hasColors ? propOffsets[bIdx] : 0;
          const rType = hasColors ? (elem.properties[rIdx] as PlyScalarProp).type : 'uchar';
          const gType = hasColors ? (elem.properties[gIdx] as PlyScalarProp).type : 'uchar';
          const bType = hasColors ? (elem.properties[bIdx] as PlyScalarProp).type : 'uchar';

          for (let v = 0; v < elem.count; v++) {
            const base = offset + v * stride;
            rawPositions[v * 3] = readBinaryScalar(view, base + xOff, xType, littleEndian);
            rawPositions[v * 3 + 1] = readBinaryScalar(view, base + yOff, yType, littleEndian);
            rawPositions[v * 3 + 2] = readBinaryScalar(view, base + zOff, zType, littleEndian);
            if (rawColors) {
              rawColors[v * 3] = normalizeColorValue(readBinaryScalar(view, base + rOff, rType, littleEndian), rType);
              rawColors[v * 3 + 1] = normalizeColorValue(readBinaryScalar(view, base + gOff, gType, littleEndian), gType);
              rawColors[v * 3 + 2] = normalizeColorValue(readBinaryScalar(view, base + bOff, bType, littleEndian), bType);
            }
          }
          offset += stride * elem.count;
        } else {
          // Rare case: vertex element contains a list property
          for (let v = 0; v < elem.count; v++) {
            for (let p = 0; p < elem.properties.length; p++) {
              const prop = elem.properties[p];
              if (prop.kind === 'scalar') {
                const sz = SCALAR_SIZES[prop.type];
                ensureBytes(sz);
                const val = readBinaryScalar(view, offset, prop.type, littleEndian);
                offset += sz;
                if (p === xIdx) rawPositions[v * 3] = val;
                else if (p === yIdx) rawPositions[v * 3 + 1] = val;
                else if (p === zIdx) rawPositions[v * 3 + 2] = val;
                else if (rawColors && p === rIdx) rawColors[v * 3] = normalizeColorValue(val, prop.type);
                else if (rawColors && p === gIdx) rawColors[v * 3 + 1] = normalizeColorValue(val, prop.type);
                else if (rawColors && p === bIdx) rawColors[v * 3 + 2] = normalizeColorValue(val, prop.type);
              } else {
                const cSz = SCALAR_SIZES[prop.countType];
                ensureBytes(cSz);
                const cnt = readBinaryScalar(view, offset, prop.countType, littleEndian);
                offset += cSz;
                const skip = cnt * SCALAR_SIZES[prop.itemType];
                ensureBytes(skip);
                offset += skip;
              }
            }
          }
        }
      } else if (elem === faceElem) {
        const tmp: number[] = [];
        for (let f = 0; f < elem.count; f++) {
          for (let p = 0; p < elem.properties.length; p++) {
            const prop = elem.properties[p];
            if (prop.kind === 'scalar') {
              const sz = SCALAR_SIZES[prop.type];
              ensureBytes(sz);
              offset += sz;
            } else {
              const cSz = SCALAR_SIZES[prop.countType];
              ensureBytes(cSz);
              const cnt = readBinaryScalar(view, offset, prop.countType, littleEndian);
              offset += cSz;
              const iSz = SCALAR_SIZES[prop.itemType];
              ensureBytes(cnt * iSz);
              if (p === faceIndicesPropIdx && cnt >= 3) {
                tmp.length = cnt;
                for (let k = 0; k < cnt; k++) {
                  tmp[k] = readBinaryScalar(view, offset + k * iSz, prop.itemType, littleEndian);
                }
                const i0 = tmp[0];
                for (let k = 1; k + 1 < cnt; k++) {
                  rawFaces.push(i0, tmp[k], tmp[k + 1]);
                }
              }
              offset += cnt * iSz;
            }
          }
        }
      } else {
        // Skip any other element cleanly
        for (let k = 0; k < elem.count; k++) {
          for (const prop of elem.properties) {
            if (prop.kind === 'scalar') {
              const sz = SCALAR_SIZES[prop.type];
              ensureBytes(sz);
              offset += sz;
            } else {
              const cSz = SCALAR_SIZES[prop.countType];
              ensureBytes(cSz);
              const cnt = readBinaryScalar(view, offset, prop.countType, littleEndian);
              offset += cSz;
              const skip = cnt * SCALAR_SIZES[prop.itemType];
              ensureBytes(skip);
              offset += skip;
            }
          }
        }
      }
    }
  }

  return normalizeIndexedMesh(rawPositions, rawFaces, rawColors, options, 'ply');
}

// ---------------------------------------------------------------------------
// Wavefront OBJ Parser (with optional per-vertex RGB `v x y z r g b`)
// ---------------------------------------------------------------------------

/** Parse an ASCII Wavefront OBJ mesh (with optional per-vertex RGB colors). */
export function parseOBJ(
  data: ArrayBuffer | string,
  options: STLParseOptions = {},
): ParsedMeshResult {
  const text =
    typeof data === 'string'
      ? data
      : new TextDecoder('utf-8').decode(new Uint8Array(data));

  const rawPositions: number[] = [];
  const rawColorEntries: (number[] | null)[] = [];
  let anyColor = false;
  const rawFaces: number[] = [];

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const hashIdx = lines[i].indexOf('#');
    const line = (hashIdx >= 0 ? lines[i].slice(0, hashIdx) : lines[i]).trim();
    if (!line) continue;

    if (line.startsWith('v ') || line.startsWith('v\t')) {
      const tok = line.split(/\s+/);
      if (tok.length < 4) continue;
      const x = Number(tok[1]);
      const y = Number(tok[2]);
      const z = Number(tok[3]);
      rawPositions.push(x, y, z);
      if (tok.length >= 7) {
        const r = Number(tok[4]);
        const g = Number(tok[5]);
        const b = Number(tok[6]);
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
          anyColor = true;
          const isFloat = r <= 1 && g <= 1 && b <= 1;
          rawColorEntries.push([
            clampByte(isFloat ? r * 255 : r),
            clampByte(isFloat ? g * 255 : g),
            clampByte(isFloat ? b * 255 : b),
          ]);
          continue;
        }
      }
      rawColorEntries.push(null);
    } else if (line.startsWith('f ') || line.startsWith('f\t')) {
      const tok = line.split(/\s+/);
      if (tok.length < 4) continue;
      const vertCount = rawPositions.length / 3;
      const poly: number[] = [];
      for (let k = 1; k < tok.length; k++) {
        const slash = tok[k].indexOf('/');
        const rawIdx = Number.parseInt(slash >= 0 ? tok[k].slice(0, slash) : tok[k], 10);
        if (!Number.isFinite(rawIdx) || rawIdx === 0) continue;
        const idx = rawIdx > 0 ? rawIdx - 1 : vertCount + rawIdx;
        poly.push(idx);
      }
      if (poly.length >= 3) {
        for (let k = 1; k + 1 < poly.length; k++) {
          rawFaces.push(poly[0], poly[k], poly[k + 1]);
        }
      }
    }
  }

  let rawColors: Uint8Array | null = null;
  if (anyColor) {
    const vertCount = rawPositions.length / 3;
    rawColors = new Uint8Array(vertCount * 3);
    for (let v = 0; v < vertCount; v++) {
      const c = rawColorEntries[v];
      if (c) {
        rawColors[v * 3] = c[0];
        rawColors[v * 3 + 1] = c[1];
        rawColors[v * 3 + 2] = c[2];
      } else {
        rawColors[v * 3] = 204;
        rawColors[v * 3 + 1] = 204;
        rawColors[v * 3 + 2] = 204;
      }
    }
  }

  return normalizeIndexedMesh(rawPositions, rawFaces, rawColors, options, 'obj');
}
