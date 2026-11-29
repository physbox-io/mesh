import { describe, expect, it } from 'vitest';
import instantiateVhacd from '../src/vendor/vhacd/vhacd-wasm.js';

// The vendored Emscripten build must not take over the Node process: upstream
// installs uncaughtException / unhandledRejection handlers that rethrow, so a
// stray rejection anywhere in a test file killed the whole Vitest worker.
describe('vendored V-HACD under Node', () => {
  it('installs no process-wide error handlers when it loads', async () => {
    const before = {
      exc: process.listeners('uncaughtException').length,
      rej: process.listeners('unhandledRejection').length,
    };
    const mod = await instantiateVhacd();
    expect(mod).toBeTruthy();
    expect(process.listeners('uncaughtException').length).toBe(before.exc);
    expect(process.listeners('unhandledRejection').length).toBe(before.rej);
  });

  it('neither hooks the process nor exits it', async () => {
    const src = await import('node:fs').then((fs) =>
      fs.readFileSync(new URL('../src/vendor/vhacd/vhacd-wasm.js', import.meta.url), 'utf8'));
    expect(src).not.toMatch(/process(\.|\[")(exit|on)\b/);
  });
});
