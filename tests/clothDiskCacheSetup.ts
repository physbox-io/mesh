// Per test file (vitest setupFiles): with MESH_CLOTH_CACHE=1, cloth's slow
// pure functions read and write the disk cache (tests/clothDiskCache.ts), and
// the file's hits and misses are left for the global setup to sum.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, expect } from 'vitest';
import { setClothMemo } from '../src/utils/cloth/clothMemo';
import { clothCacheEnabled, diskClothMemo, newStats, statsDir } from './clothDiskCache';

if (clothCacheEnabled()) {
  const stats = newStats();
  setClothMemo(diskClothMemo(undefined, stats));
  afterAll(() => {
    if (!stats.hits && !stats.misses && !stats.uncacheable) return;
    try {
      const dir = statsDir();
      fs.mkdirSync(dir, { recursive: true });
      const file = path.relative(process.cwd(), expect.getState().testPath ?? 'unknown');
      fs.writeFileSync(path.join(dir, `${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`), JSON.stringify({ file, ...stats }));
    } catch { /* counts only */ }
  });
}
