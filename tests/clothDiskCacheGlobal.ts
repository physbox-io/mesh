// Once per run (vitest globalSetup): the cloth disk cache (tests/clothDiskCache.ts)
// trimmed to its cap, least recently used first, and its hit rate reported
// (written straight to stdout: vitest exits before a teardown's console.log or stdout.write is flushed).
// MESH_CLOTH_CACHE_REPORT=1 lists each test file's.

import fs from 'node:fs';
import path from 'node:path';
import { cacheCapBytes, clothCacheEnabled, pruneCache, statsDir, type CacheStats } from './clothDiskCache';

export function setup() {
  if (!clothCacheEnabled()) return;
  pruneCache(undefined, cacheCapBytes());
  fs.rmSync(statsDir(), { recursive: true, force: true });
}

export function teardown() {
  if (!clothCacheEnabled()) return;
  const dir = statsDir();
  let files: string[] = [];
  try { files = fs.readdirSync(dir); } catch { /* none kept */ }
  const all = files.flatMap((f) => { try { return [JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as CacheStats & { file: string }]; } catch { return []; } });
  const [entries, bytes] = pruneCache(undefined, cacheCapBytes());
  if (!all.length) return;
  const sum = (k: 'hits' | 'misses' | 'uncacheable' | 'hitMs' | 'missMs') => all.reduce((a, s) => a + s[k], 0);
  const hits = sum('hits'), misses = sum('misses');
  const pct = (h: number, m: number) => (h + m ? ((100 * h) / (h + m)).toFixed(0) : '-');
  if (process.env.MESH_CLOTH_CACHE_REPORT === '1') {
    for (const s of all.sort((a, b) => a.file.localeCompare(b.file))) {
      const names = Object.entries(s.byName).map(([n, c]) => `${n} ${c.hits}/${c.hits + c.misses}`).join(', ');
      fs.writeSync(1, `[cloth cache] ${s.file}: ${s.hits} hits, ${s.misses} misses (${pct(s.hits, s.misses)}%) ${names}\n`);
    }
  }
  fs.writeSync(1, `[cloth cache] ${hits} hits, ${misses} misses (${pct(hits, misses)}% hit), ${sum('uncacheable')} not cacheable; read ${(sum('hitMs') / 1000).toFixed(1)} s, computed ${(sum('missMs') / 1000).toFixed(1)} s; ${entries} entries, ${(bytes / 1024 ** 2).toFixed(0)} MB (MESH_CLOTH_CACHE=0 turns it off)\n`);
}
