/**
 * Body contact and friction on WebGPU (src/utils/cloth/gpu/clothGpuContact)
 * against the CPU's collideRange and applyFriction on real presets: parity
 * after one contact pass and one friction pass, and time a simulated second
 * takes at the CPU's rate (5 contact passes and 4 of friction a substep).
 * Reads dumps/<preset>.contact.{json,bin} (tests/clothGpuDump.test.ts).
 */

import { GpuContact } from '../../src/utils/cloth/gpu/clothGpuContact';
import { POSE_WORDS, SHAPE_WORDS } from '../../src/utils/cloth/gpu/clothGpuColliders';

interface Meta { name: string; n: number; colliders: number; gridWords: number; margin: number; touching: number }

const post = (o: object) => fetch('/__bench', { method: 'POST', body: JSON.stringify({ at: new Date().toISOString(), ...o }) }).catch(() => {});
const say = (s: string) => { document.getElementById('status')!.textContent = s; };
const row = (cells: (string | number)[]) => {
  const tr = document.createElement('tr');
  for (const c of cells) { const td = document.createElement('td'); td.textContent = String(c); tr.appendChild(td); }
  document.getElementById('rows')!.appendChild(tr);
};

async function read(dev: GPUDevice, src: GPUBuffer, bytes: number) {
  const rb = dev.createBuffer({ size: bytes, usage: 0x8 | 0x1 });
  const enc = dev.createCommandEncoder(); enc.copyBufferToBuffer(src, 0, rb, 0, bytes); dev.queue.submit([enc.finish()]);
  await rb.mapAsync(0x1); const out = new Float32Array(rb.getMappedRange()).slice(); rb.unmap(); rb.destroy(); return out;
}

/** Largest difference over particles, mm, of the first three (or `w`: the fourth) components. */
const worst = (a: Float32Array, b: Float32Array, w = false) => {
  let m = 0;
  for (let i = 0; i < a.length; i += 4) m = Math.max(m, w ? Math.abs(a[i + 3] - b[i + 3]) : Math.hypot(a[i] - b[i], a[i + 1] - b[i + 1], a[i + 2] - b[i + 2]));
  return 1000 * m;
};

async function main() {
  const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
  const adapter = await gpu?.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) { say('No WebGPU adapter.'); post({ error: 'no adapter' }); return; }
  const dev = await adapter.requestDevice({ requiredLimits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize } });
  let errors = 0;
  dev.addEventListener('uncapturederror', (e) => { if (errors++ < 3) post({ error: 'gpu', message: (e as GPUUncapturedErrorEvent).error.message }); });
  post({ test: 'contact', adapter: { vendor: adapter.info.vendor, architecture: adapter.info.architecture }, ua: navigator.userAgent });
  const params = new URLSearchParams(location.search);
  const names = (params.get('presets') ?? 'flag_in_wind,tshirt_on_form,boned_gown_on_form,menswear_on_form,urban_collection').split(',');
  const sim = params.has('quick') ? 30 : 600;

  for (const name of names) {
    say(`${name}…`);
    try {
      const meta = await (await fetch(`dumps/${name}.contact.json`)).json() as Meta;
      const bin = await (await fetch(`dumps/${name}.contact.bin`)).arrayBuffer();
      const nc = meta.colliders, n = meta.n, vb = 16 * n;
      let o = 0;
      const take = (bytes: number) => { const s = bin.slice(o, o + bytes); o += bytes; return s; };
      const shapes = take(4 * SHAPE_WORDS * nc), grids = new Float32Array(take(4 * meta.gridWords)), poses = new Float32Array(take(4 * POSE_WORDS * nc));
      const [x0, prev, afterCollide, cn, afterFriction] = [0, 1, 2, 3, 4].map(() => new Float32Array(take(vb)));

      dev.pushErrorScope('validation');
      const pos = dev.createBuffer({ size: vb, usage: 0x80 | 0x8 | 0x4 });
      const gc = new GpuContact(dev, pos, n, { count: nc, shapes, grids }, meta.margin);
      gc.setPoses(poses);
      dev.queue.writeBuffer(pos, 0, x0); dev.queue.writeBuffer(gc.prev, 0, prev);
      let enc = dev.createCommandEncoder(), cp = enc.beginComputePass();
      gc.encodeCollide(cp, true); cp.end(); dev.queue.submit([enc.finish()]);
      const xc = await read(dev, pos, vb), gn = await read(dev, gc.contactN, vb);
      enc = dev.createCommandEncoder(); cp = enc.beginComputePass(); gc.encodeFriction(cp); cp.end(); dev.queue.submit([enc.finish()]);
      const xf = await read(dev, pos, vb);
      const bad = await dev.popErrorScope();
      if (bad) throw new Error(bad.message);
      if (params.has('where')) {
        const off: object[] = [];
        for (let i = 0; i < n; i++) { const k = 4 * i; if (Math.hypot(xc[k] - afterCollide[k], xc[k + 1] - afterCollide[k + 1], xc[k + 2] - afterCollide[k + 2]) > 1e-5) off.push({ i, gpu: Array.from(xc.slice(k, k + 3)), cpu: Array.from(afterCollide.slice(k, k + 3)), x0: Array.from(x0.slice(k, k + 4)) }); }
        post({ test: 'contact', name, off: off.slice(0, 10), count: off.length });
      }
      const pc = worst(xc, afterCollide), pn = worst(gn, cn), pp = worst(gn, cn, true), pf = worst(xf, afterFriction);

      // A simulated second at the CPU's rate: per substep 5 contact passes and 4 of friction.
      const runFor = async (substeps: number) => {
        for (let s = 0; s < substeps; s += 10) {
          const e = dev.createCommandEncoder(), c = e.beginComputePass();
          for (let q = 0; q < 10; q++) { gc.encodeCollide(c, true); for (let k = 0; k < 4; k++) { gc.encodeFriction(c); gc.encodeCollide(c); } }
          c.end(); dev.queue.submit([e.finish()]);
        }
        await dev.queue.onSubmittedWorkDone();
      };
      dev.queue.writeBuffer(pos, 0, x0);
      await runFor(20);
      const t = performance.now(); await runFor(sim); const ms = (performance.now() - t) * 600 / sim;
      gc.destroy(); pos.destroy();
      row([name, n, nc, meta.touching, pc.toFixed(4), pn.toFixed(4), pp.toFixed(4), pf.toFixed(4), ms.toFixed(1)]);
      post({ test: 'contact', name, particles: n, colliders: nc, touching: meta.touching, collideMm: pc, normalMm: pn, pushMm: pp, frictionMm: pf, msPerSimS: ms });
    } catch (e) { post({ test: 'contact', name, error: String(e) }); row([name, 'error: ' + String(e)]); }
  }
  say('done — you can close this tab.');
  post({ test: 'contact', done: true });
}

main().catch((e) => { say('error: ' + e); post({ error: String(e), stack: (e as Error).stack }); });
