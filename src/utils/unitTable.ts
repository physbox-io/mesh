/**
 * Unit tables: which fields of a stored structure are lengths, and a walker
 * that converts exactly those, so a protocol boundary (MCP, in millimetres)
 * can read and write a structure stored in metres without hand-written
 * per-field code.
 *
 * A table names every field of its type (the compiler holds it to that), each
 * with what it is: `'len'` (every finite number in it is a length: a scalar,
 * a point, a list of points, a [from, to] range), a unit-less tag (left as
 * it is), a nested table, or a rule for a field whose unit depends on its
 * neighbours. Anything that is not a finite number (a name, a flag, null) is
 * never touched, so a union of a number and a word (`top: 'waist' | 0.9`)
 * converts only when it is the number.
 */

/** What a unit-less field is. All are left as they are; the tag says why. */
export type Unitless =
  | 'fraction' | 'deg' | 'ratio' | 'count' | 'index' | 'dir'
  | 'text' | 'flag' | 'rgba' | 'seconds' | 'newtons' | 'modulus' | 'density' | 'markup' | 'refs'
  | 'rad' | 'kg' | 'velocity' | 'volume' | 'inertia' | 'hertz'
  /** The field's name says its unit (`…Mm`, `…Mm3`, `…Hz`, `…M`), and it crosses in that unit. */
  | 'named'
  /** Working state or an opaque blob a tool owns: crosses exactly as stored. */
  | 'stored'
  /** A one-off request read by its own code (in mm where it has lengths), never stored. */
  | 'request';

export type UnitNode =
  | 'len'
  | Unitless
  /** A plain object (or a list of them) read by `table`; a bare number or list of numbers in its place is `bare`. */
  | { table: () => UnitTable<object>; bare?: 'len' }
  /** `then` when `when` holds of the object the field is in; else left as it is. */
  | { when: (parent: Record<string, unknown>) => boolean; then: UnitNode }
  /** A list of rows (tuples), or one flat row: only these columns are lengths. */
  | { columns: number[] }
  /** A record keyed by anything, each value read by `each`. */
  | { each: UnitNode }
  /** Lengths written as text: every number in a space-separated string. */
  | 'lenText'
  /**
   * A length stored in metres under a name that says so (`boreLengthM`): it
   * crosses as `mm`, in millimetres, and is never given back under the stored
   * name. The stored name is still taken, in metres, as an alias.
   */
  | { mm: string };

/** Every key of every member of a union. */
type AllKeys<T> = T extends unknown ? keyof T : never;

/** A table for `T`: every one of its fields, none missing and none extra. */
export type UnitTable<T> = { [K in AllKeys<T>]-?: UnitNode };

/** Declare a nested table (lazily, so tables may refer to each other). */
export const sub = <T>(table: () => UnitTable<T>, bare?: 'len'): UnitNode =>
  ({ table: table as () => UnitTable<object>, ...(bare ? { bare } : {}) });

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Every finite number in `v`, at any depth of nesting in lists, through `f`. */
function lengths(v: unknown, f: (x: number) => number): unknown {
  if (isNum(v)) return f(v);
  if (Array.isArray(v)) return v.map((x) => lengths(x, f));
  return v;
}

function convertNode(v: unknown, node: UnitNode, f: (x: number) => number, parent: Record<string, unknown>): unknown {
  if (v === undefined || v === null) return v;
  if (node === 'len') return lengths(v, f);
  if (node === 'lenText') {
    if (typeof v !== 'string') return lengths(v, f);
    return v.split(/(\s+)/).map((t) => (t.trim() && Number.isFinite(Number(t)) ? String(f(Number(t))) : t)).join('');
  }
  if (typeof node === 'string') return v;
  if ('when' in node) return node.when(parent) ? convertNode(v, node.then, f, parent) : v;
  if ('mm' in node) return lengths(v, f);
  if ('columns' in node) {
    if (!Array.isArray(v)) return v;
    if (v.every(isNum)) return v.map((x, i) => (node.columns.includes(i) ? f(x) : x));
    return v.map((row) => (Array.isArray(row) ? row.map((x, i) => (node.columns.includes(i) && isNum(x) ? f(x) : x)) : row));
  }
  if ('each' in node) {
    if (!isObj(v)) return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, convertNode(x, node.each, f, v)]));
  }
  if (isObj(v)) return convertByTable(v, node.table(), f);
  if (Array.isArray(v)) {
    return v.map((x) => (isObj(x) || Array.isArray(x) ? convertNode(x, node, f, parent) : node.bare ? lengths(x, f) : x));
  }
  return node.bare ? lengths(v, f) : v;
}

/** A copy of `obj` with every length its table names put through `f`; fields the table does not name are copied as they are. */
export function convertByTable<T>(obj: T, table: UnitTable<T> | UnitTable<object>, f: (x: number) => number): T {
  if (!isObj(obj)) return obj;
  const out: Record<string, unknown> = { ...obj };
  const t = table as Record<string, UnitNode>;
  for (const key of Object.keys(obj)) {
    const node = t[key];
    if (node === undefined || (typeof node === 'object' && 'mm' in node)) continue;
    out[key] = convertNode(obj[key], node, f, obj);
  }
  // Renamed lengths: metres stored under one name, millimetres across the boundary under another.
  const toMm = f === metresToMm;
  for (const [key, node] of Object.entries(t)) {
    if (typeof node !== 'object' || !('mm' in node)) continue;
    if (toMm) {
      if (key in obj) {
        const v = (obj as Record<string, unknown>)[key];
        delete out[key];
        out[node.mm] = lengths(v, f);
      }
    } else if (node.mm in obj) {
      const v = (obj as Record<string, unknown>)[node.mm];
      delete out[node.mm];
      out[key] = lengths(v, f);
    }
  }
  return out as T;
}

/** Millimetres to metres. */
export const mmToMetres = (mm: number): number => mm / 1000;

/**
 * Metres to millimetres, as the shortest decimal that reads back to the very
 * same metres: 0.035 comes out 35, not 35.00000000000001, and what an agent
 * reads it can write back unchanged.
 */
export function metresToMm(m: number): number {
  const raw = m * 1000;
  if (!Number.isFinite(raw)) return raw;
  for (let p = 1; p <= 17; p++) {
    const c = +raw.toPrecision(p);
    if (c / 1000 === m) return c;
  }
  // No decimal of it reads back exactly: the double next to it may.
  for (let k = 1; k <= 8; k++) {
    for (const c of [stepDouble(raw, k), stepDouble(raw, -k)]) if (c / 1000 === m) return c;
  }
  return raw;
}

const f64 = new Float64Array(1);
const i64 = new BigInt64Array(f64.buffer);
/** The double `k` steps from `x` (away from zero for k > 0 when x > 0). */
function stepDouble(x: number, k: number): number {
  if (x === 0) return x;
  f64[0] = x;
  i64[0] += BigInt(x > 0 ? k : -k);
  return f64[0];
}
