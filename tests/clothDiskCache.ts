// A content-addressed disk cache for cloth's slow pure functions, for the
// tests (Node only; nothing in src/ imports it). Set as the memo of
// src/utils/cloth/clothMemo by tests/clothDiskCacheSetup.ts when
// MESH_CLOTH_CACHE=1 (vitest.config.ts: on locally, off under CI).
//
// The key is a SHA-256 over the function's name, its arguments (as
// structured clone writes them, typed arrays and all), the source of the
// module that computes it and of every module it imports, transitively, the
// dependency lockfile, and the Node/V8 version: an edit to any file the
// result could depend on makes a new key, so nothing has to be cleared by
// hand. The stored value is its structured-clone bytes, so it reads back bit
// for bit as computed (the same copy a worker would have got).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import { fileURLToPath } from 'node:url';
import type { ClothMemo } from '../src/utils/cloth/clothMemo';

const HERE = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(HERE), '..');
/** Where it is kept: node_modules/.cache/mesh-cloth (gitignored), or MESH_CLOTH_CACHE_DIR. */
export const DEFAULT_CACHE_DIR = process.env.MESH_CLOTH_CACHE_DIR || path.join(ROOT, 'node_modules', '.cache', 'mesh-cloth');
/** Each test file's counts, written by the setup file, summed by the global setup. */
export const statsDir = (dir: string = DEFAULT_CACHE_DIR) => path.join(dir, '.stats');
/** Bumped when the stored format or the keying changes. */
const FORMAT = 1;

/** Each memoised function's module: whose import closure its key hashes. */
const ENTRIES: Record<string, string> = {
  clothModel: 'src/utils/cloth/clothModel.ts',
  garmentShell: 'src/utils/cloth/garmentShell.ts',
  buildSdf: 'src/utils/cloth/clothColliders.ts',
  bodyFormGeoms: 'src/utils/cloth/bodyForm.ts',
};

const IMPORT_RE = /(?:^|[\s;])(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|(?:^|[\s;(])import\s*\(\s*['"]([^'"]+)['"]\s*\)|(?:^|[\s;])import\s*['"]([^'"]+)['"]/gm;
const EXTS = ['', '.ts', '.tsx', '.js', '.mjs', '/index.ts', '/index.tsx', '/index.js'];

function resolveImport(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null; // a package: covered by the lockfile
  const base = path.resolve(path.dirname(from), spec.replace(/\?.*$/, ''));
  for (const e of EXTS) {
    const p = base + e;
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  if (base.endsWith('.js')) {
    for (const e of ['.ts', '.tsx']) { const p = base.slice(0, -3) + e; if (fs.existsSync(p)) return p; }
  }
  return null;
}

/** Every local module `entry` imports, itself included, transitively. */
export function importClosure(entry: string): string[] {
  const seen = new Set<string>();
  const stack = [path.resolve(ROOT, entry)];
  while (stack.length) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    let src: string;
    try { src = fs.readFileSync(f, 'utf8'); } catch { continue; }
    if (!/\.(ts|tsx|js|mjs)$/.test(f)) continue;
    for (const m of src.matchAll(IMPORT_RE)) {
      const r = resolveImport(f, m[1] ?? m[2] ?? m[3]);
      if (r && !seen.has(r)) stack.push(r);
    }
  }
  return [...seen].sort();
}

const sourceHashes = new Map<string, string>();
/** The hash of what computes `name`: its module's import closure, the lockfile, this file, and the runtime. */
export function sourceHash(name: string): string | null {
  const hit = sourceHashes.get(name);
  if (hit) return hit;
  const entry = ENTRIES[name];
  if (!entry) return null;
  const h = crypto.createHash('sha256');
  h.update(`format ${FORMAT}\nnode ${process.versions.node} v8 ${process.versions.v8}\n`);
  for (const f of [...importClosure(entry), path.join(ROOT, 'package-lock.json'), HERE]) {
    h.update(path.relative(ROOT, f));
    h.update('\0');
    try { h.update(fs.readFileSync(f)); } catch { h.update('missing'); }
    h.update('\0');
  }
  const out = h.digest('hex');
  sourceHashes.set(name, out);
  return out;
}

/**
 * v8.deserialize makes each typed array a view into the one buffer it read:
 * each given its own, as computed, so nothing that reads `.buffer` (a
 * transfer to a worker, a GPU upload) sees the rest of the file. In place;
 * an array shared between two places stays shared.
 */
function ownBuffers<T>(root: T): T {
  const copies = new Map<ArrayBufferView, ArrayBufferView>(), seen = new Set<object>();
  const own = (v: unknown): unknown => {
    if (!v || typeof v !== 'object') return v;
    if (ArrayBuffer.isView(v)) {
      let c = copies.get(v);
      if (!c) { c = v instanceof DataView ? new DataView(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)) : (v as unknown as { slice(): ArrayBufferView }).slice(); copies.set(v, c); }
      return c;
    }
    if (seen.has(v)) return v;
    seen.add(v);
    if (v instanceof Map) { for (const [k, x] of v) v.set(k, own(x)); return v; }
    if (v instanceof Set) { const xs = [...v]; v.clear(); for (const x of xs) v.add(own(x)); return v; }
    const o = v as Record<string, unknown>;
    for (const k of Object.keys(o)) o[k] = own(o[k]);
    return v;
  };
  return own(root) as T;
}

/**
 * The bytes a key hashes for `v`: every number as its float64 bits, typed
 * arrays by type and bytes, objects by their keys in order. Not v8.serialize:
 * it writes the same number one way held as a small integer and another held
 * as a double, so a scene holding a copy read back from the cache keyed
 * differently from the one computed. Throws on a function or symbol.
 */
function canonical(root: unknown): Buffer {
  const parts: Buffer[] = [];
  const num = Buffer.alloc(8);
  const tag = (t: string) => parts.push(Buffer.from(t));
  const seen = new Map<object, number>();
  const walk = (v: unknown): void => {
    switch (typeof v) {
      case 'number': num.writeDoubleLE(v); tag('n'); parts.push(Buffer.from(num)); return;
      case 'string': tag(`s${v.length}:`); parts.push(Buffer.from(v)); return;
      case 'boolean': tag(v ? 'T' : 'F'); return;
      case 'undefined': tag('u'); return;
      case 'bigint': tag(`b${v}:`); return;
      case 'function': case 'symbol': throw new Error('not data');
    }
    if (v === null) { tag('0'); return; }
    const o = v as object;
    const at = seen.get(o);
    if (at !== undefined) { tag(`r${at}:`); return; }
    seen.set(o, seen.size);
    if (ArrayBuffer.isView(o)) { tag(`v${o.constructor.name}${o.byteLength}:`); parts.push(Buffer.from(o.buffer, o.byteOffset, o.byteLength)); return; }
    if (o instanceof ArrayBuffer) { tag(`B${o.byteLength}:`); parts.push(Buffer.from(o)); return; }
    if (o instanceof Map) { tag(`M${o.size}:`); for (const [k, x] of o) { walk(k); walk(x); } return; }
    if (o instanceof Set) { tag(`S${o.size}:`); for (const x of o) walk(x); return; }
    if (Array.isArray(o)) { tag(`a${o.length}:`); for (let i = 0; i < o.length; i++) walk(o[i]); return; }
    const keys = Object.keys(o);
    tag(`o${keys.length}:`);
    for (const k of keys) { tag(`${k.length}:${k}`); walk((o as Record<string, unknown>)[k]); }
  };
  walk(root);
  return Buffer.concat(parts);
}

export interface CacheStats { hits: number; misses: number; uncacheable: number; hitMs: number; missMs: number; bytesRead: number; bytesWritten: number; byName: Record<string, { hits: number; misses: number }> }
export const newStats = (): CacheStats => ({ hits: 0, misses: 0, uncacheable: 0, hitMs: 0, missMs: 0, bytesRead: 0, bytesWritten: 0, byName: {} });

/** A ClothMemo over files in `dir`, counting into `stats`. */
export function diskClothMemo(dir: string = DEFAULT_CACHE_DIR, stats: CacheStats = newStats()): ClothMemo {
  fs.mkdirSync(dir, { recursive: true });
  const tally = (name: string, hit: boolean) => {
    const s = (stats.byName[name] ??= { hits: 0, misses: 0 });
    if (hit) s.hits++; else s.misses++;
  };
  return <T>(name: string, args: readonly unknown[], compute: () => T, revive?: (stored: unknown) => T): T => {
    const src = sourceHash(name);
    let key: string | null = null;
    if (src) {
      try {
        key = crypto.createHash('sha256').update(name).update('\0').update(src).update('\0').update(canonical(args)).digest('hex');
      } catch {
        key = null; // arguments that are not data (a function): not kept
      }
    }
    if (!key) { stats.uncacheable++; return compute(); }
    const file = path.join(dir, key.slice(0, 2), `${key}.bin`);
    const t0 = performance.now();
    let bytes: Buffer | null;
    try { bytes = fs.readFileSync(file); } catch { bytes = null; }
    if (bytes) {
      try {
        const stored = ownBuffers(v8.deserialize(bytes));
        // Most recently used: what eviction keeps.
        const now = new Date();
        try { fs.utimesSync(file, now, now); } catch { /* evicted meanwhile */ }
        stats.hits++; stats.bytesRead += bytes.length; stats.hitMs += performance.now() - t0;
        tally(name, true);
        return revive ? revive(stored) : (stored as T);
      } catch {
        // Torn or foreign: computed again and written over.
      }
    }
    const out = compute();
    let data: Buffer;
    try { data = v8.serialize(out); } catch { stats.uncacheable++; return out; }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Written whole, then renamed into place: another worker never reads half of it.
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, file);
      stats.bytesWritten += data.length;
    } catch { /* a full disk only loses the speed-up */ }
    stats.misses++; stats.missMs += performance.now() - t0;
    tally(name, false);
    return out;
  };
}

/** Deletes the least recently used entries until the cache is under `capBytes`. Returns [entries, bytes] left. */
export function pruneCache(dir: string = DEFAULT_CACHE_DIR, capBytes: number): [number, number] {
  const entries: { file: string; size: number; at: number }[] = [];
  let total = 0;
  let subs: string[];
  try { subs = fs.readdirSync(dir); } catch { return [0, 0]; }
  const now = Date.now();
  for (const s of subs) {
    if (s.startsWith('.')) continue; // the stats
    const sub = path.join(dir, s);
    let names: string[];
    try { if (!fs.statSync(sub).isDirectory()) continue; names = fs.readdirSync(sub); } catch { continue; }
    for (const n of names) {
      const file = path.join(sub, n);
      try {
        const st = fs.statSync(file);
        // A temporary file left by a killed worker.
        if (n.endsWith('.tmp')) { if (now - st.mtimeMs > 3600_000) fs.rmSync(file, { force: true }); continue; }
        entries.push({ file, size: st.size, at: st.mtimeMs });
        total += st.size;
      } catch { /* gone */ }
    }
  }
  entries.sort((a, b) => a.at - b.at);
  let i = 0;
  while (total > capBytes && i < entries.length) {
    try { fs.rmSync(entries[i].file, { force: true }); } catch { /* gone */ }
    total -= entries[i].size;
    i++;
  }
  return [entries.length - i, total];
}

/** The cap, from MESH_CLOTH_CACHE_MB (default 2048 MB). */
export const cacheCapBytes = () => {
  const mb = Number(process.env.MESH_CLOTH_CACHE_MB);
  return (Number.isFinite(mb) && mb > 0 ? mb : 2048) * 1024 * 1024;
};

/** Whether the tests use it: MESH_CLOTH_CACHE=1 (vitest.config.ts sets it, unless CI). */
export const clothCacheEnabled = () => process.env.MESH_CLOTH_CACHE === '1';
