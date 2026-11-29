/**
 * Real garments' stretch passes on WebGPU, through the solver's own kernels
 * (src/utils/cloth/gpu): parity against the CPU's coloured single-precision
 * schedule, and time per simulated second for each way of grouping the
 * dispatches. Reads dumps/<preset>.{json,bin} written by a Node run; posts
 * every result to /__bench (server.py). Bundled to garments.js (see README).
 */

import { GpuPass, type GpuPassOptions } from '../../src/utils/cloth/gpu/clothGpuPass';
import { RECORD_WORDS, type GpuPack, type Segment } from '../../src/utils/cloth/gpu/clothGpuPack';

interface Meta { name: string; n: number; count: number; segments: Segment[]; kindBase: number[]; time: number; h2: number; cpuMsPerSimS: number }

const post = (o: object) => fetch('/__bench', { method: 'POST', body: JSON.stringify({ at: new Date().toISOString(), ...o }) }).catch(() => {});
const say = (s: string) => { document.getElementById('status')!.textContent = s; };
const row = (cells: (string | number)[]) => {
  const tr = document.createElement('tr');
  for (const c of cells) { const td = document.createElement('td'); td.textContent = String(c); tr.appendChild(td); }
  document.getElementById('rows')!.appendChild(tr);
};

async function load(name: string) {
  const meta = await (await fetch(`dumps/${name}.json`)).json() as Meta;
  const bin = await (await fetch(`dumps/${name}.bin`)).arrayBuffer();
  const rb = 4 * RECORD_WORDS * meta.count, pb = 16 * meta.n;
  const pack: GpuPack = { words: bin.slice(0, rb), count: meta.count, segments: meta.segments, kindBase: meta.kindBase, order: [] };
  return { meta, pack, x0: new Float32Array(bin, rb, 4 * meta.n), ref3: new Float32Array(bin, rb + pb, 4 * meta.n), ref30: new Float32Array(bin, rb + 2 * pb, 4 * meta.n) };
}

/** Runs `passes` passes from x0 (multipliers reset every 3, a substep), `chunk` substeps a submit. */
async function run(dev: GPUDevice, gp: GpuPass, x0: Float32Array, substeps: number, perSubstep: number, chunk = 10) {
  dev.queue.writeBuffer(gp.pos, 0, x0);
  for (let s = 0; s < substeps; s += chunk) {
    const enc = dev.createCommandEncoder();
    for (let q = s; q < Math.min(substeps, s + chunk); q++) {
      gp.encodeResetLambdas(enc);
      const cp = enc.beginComputePass();
      for (let p = 0; p < perSubstep; p++) gp.encodePass(cp);
      cp.end();
    }
    dev.queue.submit([enc.finish()]);
  }
  await dev.queue.onSubmittedWorkDone();
}

const worst = (a: Float32Array, b: Float32Array) => { let m = 0; for (let i = 0; i < a.length; i += 4) m = Math.max(m, Math.hypot(a[i] - b[i], a[i + 1] - b[i + 1], a[i + 2] - b[i + 2])); return 1000 * m; };

async function main() {
  const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
  const adapter = await gpu?.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) { say('No WebGPU adapter.'); post({ error: 'no adapter' }); return; }
  const maxWG = adapter.limits.maxComputeInvocationsPerWorkgroup;
  const dev = await adapter.requestDevice({ requiredLimits: { maxComputeInvocationsPerWorkgroup: maxWG, maxComputeWorkgroupSizeX: adapter.limits.maxComputeWorkgroupSizeX } });
  let errors = 0;
  dev.addEventListener('uncapturederror', (e) => { if (errors++ < 3) post({ error: 'gpu', message: (e as GPUUncapturedErrorEvent).error.message }); });
  post({ adapter: { vendor: adapter.info.vendor, architecture: adapter.info.architecture }, maxWG, ua: navigator.userAgent });

  const params = new URLSearchParams(location.search);
  const names = (params.get('presets') ?? 'flag_in_wind,tshirt_on_form,boned_gown_on_form,menswear_on_form,urban_collection').split(',');
  const sim = params.has('quick') ? 30 : 600;
  const variants: GpuPassOptions[] = [{ batchMax: 0, batchWorkgroup: 256 }];
  if (!params.has('onlyWide')) for (const wg of [256, 1024].filter((w) => w <= maxWG)) for (const bm of [256, 1024, 4096, Infinity]) variants.push({ batchMax: bm, batchWorkgroup: wg });

  for (const name of names) {
    const { meta, pack, x0, ref3, ref30 } = await load(name);
    row([name, 'cpu (app, 1 thread)', '', '', meta.cpuMsPerSimS.toFixed(0), '', '']);
    post({ name, method: 'cpu', particles: meta.n, constraints: meta.count, colours: meta.segments.length, msPerSimS: meta.cpuMsPerSimS });
    for (const v of variants) {
      say(`${name}: batch ≤ ${v.batchMax} × ${v.batchWorkgroup}…`);
      try {
        dev.pushErrorScope('validation');
        const gp = new GpuPass(dev, pack, meta.n, v);
        gp.setClock(meta.time, meta.h2);
        await run(dev, gp, x0, 1, 3);
        const p3 = worst(await gp.readPositions(), ref3);
        await run(dev, gp, x0, 10, 3);
        const x30 = await gp.readPositions();
        const p30 = worst(x30, ref30);
        if (params.has('where')) {
          const off: number[] = [];
          for (let i = 0; i < meta.n; i++) { const k = 4 * i; if (Math.hypot(x30[k] - ref30[k], x30[k + 1] - ref30[k + 1], x30[k + 2] - ref30[k + 2]) > 1e-4) off.push(i); }
          post({ name, where: off.slice(0, 400), off: off.length });
        }
        const bad = await dev.popErrorScope();
        if (bad) throw new Error(bad.message);
        await run(dev, gp, x0, 20, 3);
        let t = performance.now(); await run(dev, gp, x0, sim, 3); const ms1 = (performance.now() - t) * 600 / sim;
        t = performance.now(); await run(dev, gp, x0, sim, 6); const ms2 = (performance.now() - t) * 600 / sim;
        gp.destroy();
        const label = v.batchMax === 0 ? 'per colour' : `batch ≤ ${v.batchMax === Infinity ? '∞' : v.batchMax} × ${v.batchWorkgroup}`;
        row([name, label, gp.dispatches, p3.toFixed(4), ms1.toFixed(1), ms2.toFixed(1), p30.toFixed(4)]);
        post({ name, method: label, particles: meta.n, dispatchesPerPass: gp.dispatches, parity3Mm: p3, parity30Mm: p30, msPerSimS: ms1, msPerSimS2iter: ms2 });
      } catch (e) { post({ name, method: JSON.stringify(v), error: String(e) }); }
    }
  }
  say('done — you can close this tab.');
  post({ done: true });
}

main().catch((e) => { say('error: ' + e); post({ error: String(e), stack: (e as Error).stack }); });
