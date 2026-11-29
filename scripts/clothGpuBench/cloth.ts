/**
 * Step 4 bench: whole substeps on WebGPU WITH self contact, layer contact,
 * stitches, tacks, body contact, friction, and swept GPU CCD (every 8 substeps).
 * Reads dumps/<preset>.full.{json,bin} (tests/clothGpuDump.test.ts).
 */

import { type GpuCcdData } from '../../src/utils/cloth/gpu/clothGpuCcd';
import { POSE_WORDS, SHAPE_WORDS } from '../../src/utils/cloth/gpu/clothGpuColliders';
import { type GpuLayerGroupData } from '../../src/utils/cloth/gpu/clothGpuLayers';
import { RECORD_WORDS, type Segment } from '../../src/utils/cloth/gpu/clothGpuPack';
import { type GpuSelfData } from '../../src/utils/cloth/gpu/clothGpuSelf';
import { GpuSubstep, TIE_WORDS, type GpuTie } from '../../src/utils/cloth/gpu/clothGpuSubstep';

interface SelfMeta {
  np: number; nt: number; nAll: number; nPieces: number; reach: number;
  nearStartOff: number; nearOff: number; layeredOff: number;
  vtStartOff: number; vtOff: number; veStartOff: number; veOff: number; allOff: number;
  metaLen: number; topoLen: number; sagTopoLen: number; allHalfLen: number;
}
interface LayerMeta { np: number; nt: number; outward: boolean; pushTris: boolean; pMetaLen: number; trisLen: number }
interface CcdMeta { n: number; nt: number; ne: number; cell: number; pInfoLen: number; trisLen: number; edgesLen: number; cpuMet8: number }
interface FullMeta {
  name: string; n: number; count: number; segments: Segment[]; kindBase: number[];
  colliders: number; gridWords: number; ties: number; time: number; h: number; thickness: number; gravity: number[];
  stitches: number; tacks: number;
  self: SelfMeta | null; layers: LayerMeta[]; ccd: CcdMeta | null;
}

const post = (o: object) => fetch('/__bench', { method: 'POST', body: JSON.stringify({ at: new Date().toISOString(), test: 'cloth', ...o }) }).catch(() => {});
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
  const dev = await adapter.requestDevice({
    requiredLimits: {
      maxStorageBufferBindingSize: L.maxStorageBufferBindingSize,
      maxComputeInvocationsPerWorkgroup: L.maxComputeInvocationsPerWorkgroup,
      maxComputeWorkgroupSizeX: L.maxComputeWorkgroupSizeX,
    },
  });
  let errors = 0;
  dev.addEventListener('uncapturederror', (e) => { if (errors++ < 5) post({ error: 'gpu', message: (e as GPUUncapturedErrorEvent).error.message }); });
  post({ adapter: { vendor: adapter.info.vendor, architecture: adapter.info.architecture }, ua: navigator.userAgent });
  const params = new URLSearchParams(location.search);
  const names = (params.get('presets') ?? 'tshirt_on_form,gathers_and_pleats_on_form,shirt_and_jacket_on_form,menswear_on_form').split(',');
  const sim = params.has('quick') ? 40 : 240;

  for (const name of names) {
    say(`${name}…`);
    try {
      const meta = await (await fetch(`dumps/${name}.full.json`)).json() as FullMeta;
      const bin = await (await fetch(`dumps/${name}.full.bin`)).arrayBuffer();
      const n = meta.n, vb = 16 * n;
      let o = 0;
      const take = (bytes: number) => { const s = bin.slice(o, o + bytes); o += bytes; return s; };
      const words = take(4 * RECORD_WORDS * meta.count);
      const shapes = take(4 * SHAPE_WORDS * meta.colliders);
      const grids = new Float32Array(take(4 * meta.gridWords));
      const poses = new Float32Array(take(4 * POSE_WORDS * meta.colliders));
      const tieBytes = new Uint8Array(take(4 * TIE_WORDS * Math.max(1, meta.ties)));
      const [x0, p0, v0, x1, x10] = [0, 1, 2, 3, 4].map(() => new Float32Array(take(vb)));
      take(vb); // v10
      const floatUntil = new Float32Array(take(4 * n));
      const extra = new Float32Array(take(4 * n));

      let selfData: GpuSelfData | null = null;
      if (meta.self) {
        const sm = meta.self;
        selfData = {
          np: sm.np, nt: sm.nt, nAll: sm.nAll, nPieces: sm.nPieces, reach: sm.reach,
          nearStartOff: sm.nearStartOff, nearOff: sm.nearOff, layeredOff: sm.layeredOff,
          vtStartOff: sm.vtStartOff, vtOff: sm.vtOff, veStartOff: sm.veStartOff, veOff: sm.veOff, allOff: sm.allOff,
          meta: new Float32Array(take(4 * sm.metaLen)),
          topo: new Uint32Array(take(4 * sm.topoLen)),
          sagTopo: new Uint32Array(take(4 * sm.sagTopoLen)),
          allHalf: new Float32Array(take(4 * sm.allHalfLen)),
        };
      }
      const layersData: GpuLayerGroupData[] = meta.layers.map((lm) => ({
        np: lm.np, nt: lm.nt, outward: lm.outward, pushTris: lm.pushTris,
        pMeta: new Float32Array(take(4 * lm.pMetaLen)),
        tris: new Uint32Array(take(4 * lm.trisLen)),
      }));
      let ccdData: GpuCcdData | null = null;
      if (meta.ccd) {
        const cm = meta.ccd;
        ccdData = {
          n: cm.n, nt: cm.nt, ne: cm.ne, cell: cm.cell,
          pInfo: new Uint32Array(take(4 * cm.pInfoLen)),
          tris: new Uint32Array(take(4 * cm.trisLen)),
          edges: new Uint32Array(take(4 * cm.edgesLen)),
        };
      }

      const TU = new Uint32Array(tieBytes.buffer), TF = new Float32Array(tieBytes.buffer);
      const ties: GpuTie[] = Array.from({ length: meta.ties }, (_, k) => {
        const q = TIE_WORDS * k;
        return { p: TU[q], sew: TF[q + 1], from: [TF[q + 4], TF[q + 5], TF[q + 6]], anchorWorld: TF[q + 2] ? [TF[q + 8], TF[q + 9], TF[q + 10]] : null };
      });

      dev.pushErrorScope('validation');
      const g = new GpuSubstep(dev, {
        n,
        pack: { words, count: meta.count, segments: meta.segments, kindBase: meta.kindBase, order: [] },
        colliders: { count: meta.colliders, shapes, grids },
        ties,
        h: meta.h, passes: 3, iterations: 1, thickness: meta.thickness, gravity: meta.gravity, windSpeed: 0,
        self: selfData, layers: layersData, ccd: ccdData,
      });
      g.contact.setPoses(poses);
      g.writeState({ x: unv4(x0), prev: unv4(p0), v: unv4(v0), w: wOf(x0), floatUntil, extra, time: meta.time });

      const runSteps = async (k: number, withCcd = false) => {
        let lastHits = 0;
        for (let s = 0; s < k; s += 8) {
          const enc = dev.createCommandEncoder();
          if (withCcd && g.ccd) g.ccd.encodeSnapshot(enc);
          const batch = Math.min(k - s, 8);
          for (let q = 0; q < batch; q++) g.encodeSubstep(enc);
          if (withCcd && g.ccd) g.ccd.encodeDetect(enc);
          dev.queue.submit([enc.finish()]);
          if (withCcd && g.ccd) lastHits = await g.ccd.readHitCount();
        }
        await dev.queue.onSubmittedWorkDone();
        return lastHits;
      };

      // Snapshot x0 for the 8-substep CCD check, then run 1, 7 (CCD), and 2 substeps.
      if (g.ccd) { const enc = dev.createCommandEncoder(); g.ccd.encodeSnapshot(enc); dev.queue.submit([enc.finish()]); }
      await runSteps(1);
      const a1 = await g.read();
      await runSteps(7);
      let gpuCcdHits = 0;
      if (g.ccd) {
        const enc = dev.createCommandEncoder();
        g.ccd.encodeDetect(enc);
        dev.queue.submit([enc.finish()]);
        gpuCcdHits = await g.ccd.readHitCount();
      }
      await runSteps(2);
      const a10 = await g.read();

      const bad = await dev.popErrorScope();
      if (bad) throw new Error(bad.message);

      // Warmup + timing without CCD and with CCD every 8 substeps.
      await runSteps(16);
      const t0 = performance.now();
      await runSteps(sim, false);
      const msNoCcd = (performance.now() - t0) * 600 / sim;

      const t1 = performance.now();
      await runSteps(sim, true);
      const msWithCcd = (performance.now() - t1) * 600 / sim;

      g.destroy();
      const cpuCcd = meta.ccd?.cpuMet8 ?? 0;
      const r = {
        name, particles: n, stitches: meta.stitches, layers: meta.layers.length,
        after1Mm: 1000 * worst(a1, x1),
        after10Mm: 1000 * worst(a10, x10),
        mean10Mm: 1000 * mean(a10, x10),
        gpuCcdHits, cpuCcdHits: cpuCcd,
        msNoCcd, msWithCcd,
      };
      row([name, n, r.after1Mm.toFixed(4), r.after10Mm.toFixed(4), r.mean10Mm.toFixed(4), `${gpuCcdHits}/${cpuCcd}`, msNoCcd.toFixed(1), msWithCcd.toFixed(1)]);
      post(r);
    } catch (e) {
      post({ name, error: String(e) });
      row([name, 'error: ' + String(e)]);
    }
  }
  say('done — you can close this tab.');
  post({ done: true });
}

main().catch((e) => { say('error: ' + e); post({ error: String(e), stack: (e as Error).stack }); });
