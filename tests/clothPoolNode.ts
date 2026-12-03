// The cloth solver's helper threads (src/utils/cloth/clothPool) in Node: the
// helper module bundled (rolldown, as Vite does for the app's worker) and run
// on worker_threads, so the tests and the scratch harnesses use the same
// helpers the physics worker starts in the browser.

import { Worker } from 'node:worker_threads';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ClothPool, type HelperPort } from '../src/utils/cloth/clothPool';

let bundled: Promise<string> | null = null;

function bundle(): Promise<string> {
  return (bundled ??= (async () => {
    const { build } = await import('rolldown');
    const dir = mkdtempSync(join(tmpdir(), 'cloth-helper-'));
    const entry = join(dir, 'entry.ts'), out = join(dir, 'clothHelper.mjs');
    const helper = resolve(__dirname, '../src/utils/cloth/clothHelper.ts');
    writeFileSync(entry, `import { parentPort } from 'node:worker_threads';
import { runClothHelper } from ${JSON.stringify(helper)};
runClothHelper((m) => parentPort!.postMessage(m), (cb) => { parentPort!.on('message', cb); });
`);
    await build({ input: entry, platform: 'node', logLevel: 'silent', output: { file: out, format: 'esm' } });
    return out;
  })());
}

/** A pool of `helpers` Node threads, ready. Pass `unref: true` so idle helpers never keep a test process alive on exit. */
export async function nodeClothPool(helpers: number, opts?: { unref?: boolean }): Promise<ClothPool> {
  const file = await bundle();
  const ports: HelperPort[] = Array.from({ length: helpers }, () => {
    const w = new Worker(file);
    if (opts?.unref) w.unref();
    return { postMessage: (m) => w.postMessage(m), onMessage: (cb) => { w.on('message', cb); }, terminate: () => { void w.terminate(); } };
  });
  const pool = new ClothPool(ports);
  const until = Date.now() + 60_000;
  while (!pool.ready) {
    if (Date.now() > until) throw new Error('cloth helpers did not start');
    await new Promise((r) => setTimeout(r, 20));
  }
  return pool;
}
