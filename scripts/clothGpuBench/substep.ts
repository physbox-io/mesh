/**
 * Whole substeps against bodies on WebGPU (src/utils/cloth/gpu/clothGpuSubstep)
 * against the CPU's own substep on real presets with self contact off and no
 * air: parity after 1 and 10 substeps, and time a simulated second takes.
 * Reads dumps/<preset>.substep.{json,bin} (tests/clothGpuDump.test.ts).
 */

import { GpuSubstep, TIE_WORDS, type GpuTie } from '../../src/utils/cloth/gpu/clothGpuSubstep';
import { POSE_WORDS, SHAPE_WORDS } from '../../src/utils/cloth/gpu/clothGpuColliders';
import { RECORD_WORDS, type Segment } from '../../src/utils/cloth/gpu/clothGpuPack';

interface Meta { name: string; n: number; count: number; segments: Segment[]; kindBase: number[]; colliders: number; gridWords: number; ties: number; time: number; h: number; thickness: number; gravity: number[] }

const post = (o: object) => fetch('/__bench', { method: 'POST', body: JSON.stringify({ at: new Date().toISOString(), test: 'substep', ...o }) }).catch(() => {});
const say = (s: string) => { document.getElementById('status')!.textContent = s; };
const row = (cells: (string | number)[]) => {
  const tr = document.createElement('tr');
  for (const c of cells) { const td = document.createElement('td'); td.textContent = String(c); tr.appendChild(td); }
  document.getElementById('rows')!.appendChild(tr);
};
const worst = (a: Float32Array, b: Float32Array) => { let m = 0; for (let i = 0; i < b.length; i += 4) m = Math.max(m, Math.hypot(a[i] - b[i], a[i + 1] - b[i + 1], a[i + 2] - b[i + 2])); return m; };
const mean = (a: Float32Array, b: Float32Array) => { let m = 0; for (let i = 0; i < b.length; i += 4) m += Math.hypot(a[i] - b[i], a[i + 1] - b[i + 1], a[i + 2] - b[i + 2]); return m / (b.length / 4); };
const unv4 = (a: Float32Array) => { const o = new Float32Array(3 * a.length / 4); for (let i = 0; i < a.length / 4; i++) o.set(a.subarray(4 * i, 4 * i + 3), 3 * i); return o; };
const wOf = (a: Float32Array) => { const o = new Float32Array(a.length / 4); for (let i = 0; i < o.length; i++) o[i] = a[4 * i + 3]; return o; };

async function main() {
  const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
  const adapter = await gpu?.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) { say('No WebGPU adapter.'); post({ error: 'no adapter' }); return; }
  const L = adapter.limits;
  const dev = await adapter.requestDevice({ requiredLimits: { maxStorageBufferBindingSize: L.maxStorageBufferBindingSize, maxComputeInvocationsPerWorkgroup: L.maxComputeInvocationsPerWorkgroup, maxComputeWorkgroupSizeX: L.maxComputeWorkgroupSizeX } });
  let errors = 0;
  dev.addEventListener('uncapturederror', (e) => { if (errors++ < 3) post({ error: 'gpu', message: (e as GPUUncapturedErrorEvent).error.message }); });
  post({ adapter: { vendor: adapter.info.vendor, architecture: adapter.info.architecture }, ua: navigator.userAgent });
  const params = new URLSearchParams(location.search);
  const names = (params.get('presets') ?? 'flag_in_wind,shade_sail,tshirt_on_form,gathers_and_pleats_on_form').split(',');
  const sim = params.has('quick') ? 30 : 600;

  for (const name of names) {
    say(`${name}…`);
    try {
      const meta = await (await fetch(`dumps/${name}.substep.json`)).json() as Meta;
      const bin = await (await fetch(`dumps/${name}.substep.bin`)).arrayBuffer();
      const n = meta.n, vb = 16 * n;
      let o = 0;
      const take = (bytes: number) => { const s = bin.slice(o, o + bytes); o += bytes; return s; };
      const words = take(4 * RECORD_WORDS * meta.count), shapes = take(4 * SHAPE_WORDS * meta.colliders);
      const grids = new Float32Array(take(4 * meta.gridWords)), poses = new Float32Array(take(4 * POSE_WORDS * meta.colliders));
      const tieBytes = new Uint8Array(take(4 * TIE_WORDS * Math.max(1, meta.ties)));
      const [x0, p0, v0, x1, x10, v10] = [0, 1, 2, 3, 4, 5].map(() => new Float32Array(take(vb)));
      const floatUntil = new Float32Array(take(4 * n)), extra = new Float32Array(take(4 * n));
      const TU = new Uint32Array(tieBytes.buffer), TF = new Float32Array(tieBytes.buffer);
      const ties: GpuTie[] = Array.from({ length: meta.ties }, (_, k) => {
        const q = TIE_WORDS * k;
        return { p: TU[q], sew: TF[q + 1], from: [TF[q + 4], TF[q + 5], TF[q + 6]], anchorWorld: TF[q + 2] ? [TF[q + 8], TF[q + 9], TF[q + 10]] : null };
      });

      dev.pushErrorScope('validation');
      const make = () => {
        const g = new GpuSubstep(dev, { n, pack: { words, count: meta.count, segments: meta.segments, kindBase: meta.kindBase, order: [] }, colliders: { count: meta.colliders, shapes, grids }, ties, h: meta.h, passes: 3, iterations: 1, thickness: meta.thickness, gravity: meta.gravity, windSpeed: 0 });
        g.contact.setPoses(poses);
        g.writeState({ x: unv4(x0), prev: unv4(p0), v: unv4(v0), w: wOf(x0), floatUntil, extra, time: meta.time });
        return g;
      };
      const g = make();
      const steps = async (k: number) => { for (let s = 0; s < k; s += 10) { const enc = dev.createCommandEncoder(); for (let q = s; q < Math.min(k, s + 10); q++) g.encodeSubstep(enc); dev.queue.submit([enc.finish()]); } await dev.queue.onSubmittedWorkDone(); };
      await steps(1);
      const a1 = await g.read();
      if (params.has('where')) {
        const tied = new Set(ties.map((t) => t.p)), off: object[] = [];
        for (let i = 0; i < n; i++) { const k = 4 * i, d = Math.hypot(a1[k] - x1[k], a1[k + 1] - x1[k + 1], a1[k + 2] - x1[k + 2]); if (d > 1e-5) off.push({ i, mm: 1000 * d, tied: tied.has(i), w: x0[k + 3], gpu: Array.from(a1.slice(k, k + 3)), cpu: Array.from(x1.slice(k, k + 3)), start: Array.from(x0.slice(k, k + 3)) }); }
        off.sort((p, q) => (q as { mm: number }).mm - (p as { mm: number }).mm);
        post({ name, off: off.slice(0, 8), count: off.length, ties });
      }
      await steps(9);
      const a10 = await g.read(), av10 = await g.read(g.vel);
      const bad = await dev.popErrorScope();
      if (bad) throw new Error(bad.message);
      // Velocity after 10 against the CPU's, as m/s.
      let vw = 0; for (let i = 0; i < n; i++) vw = Math.max(vw, Math.hypot(av10[4 * i] - v10[4 * i], av10[4 * i + 1] - v10[4 * i + 1], av10[4 * i + 2] - v10[4 * i + 2]));
      await steps(20);
      const t = performance.now(); await steps(sim); const ms = (performance.now() - t) * 600 / sim;
      g.destroy();
      const r = { name, particles: n, ties: meta.ties, after1Mm: 1000 * worst(a1, x1), after10Mm: 1000 * worst(a10, x10), mean10Mm: 1000 * mean(a10, x10), vel10: vw, msPerSimS: ms };
      row([name, n, r.after1Mm.toFixed(4), r.after10Mm.toFixed(4), r.mean10Mm.toFixed(4), vw.toFixed(4), ms.toFixed(1)]);
      post(r);
    } catch (e) { post({ name, error: String(e) }); row([name, 'error: ' + String(e)]); }
  }
  say('done — you can close this tab.');
  post({ done: true });
}

main().catch((e) => { say('error: ' + e); post({ error: String(e), stack: (e as Error).stack }); });
