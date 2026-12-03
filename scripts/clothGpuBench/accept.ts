/**
 * Full 14-preset WebGPU acceptance sweep:
 *   - 2x coloured constraint iterations per stretch pass
 *   - Air/wind + wakes, self contact + sagitta, layer contact, swept CCD (with CPU Bridson fallback)
 *   - GPU settle timing (15 passes)
 *   - Reports strain p95/p99, crossings, mean distance to CPU, settle ms, and ms/sim-s.
 */

import { ClothCcd } from '../../src/utils/cloth/clothCcd';
import { findCrossings, untangleMesh } from '../../src/utils/cloth/clothUntangle';
import { type GpuAirData, type GpuWakeCylinder } from '../../src/utils/cloth/gpu/clothGpuAir';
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
interface CcdMeta { n: number; nt: number; ne: number; cell: number; pInfoLen: number; trisLen: number; edgesLen: number }
interface AirMeta { nt: number; trisLen: number; triAirLen: number }
interface AcceptMeta {
  name: string; n: number; count: number; segments: Segment[]; kindBase: number[];
  colliders: number; gridWords: number; ties: number; time: number; h: number; thickness: number;
  gravity: number[]; wind: [number, number, number]; airDensity: number; wakes: GpuWakeCylinder[];
  edgesLen: number; edgeRestLen: number; trisLen: number; stitchesLen: number;
  hasBoards: boolean; hasZips: boolean;
  cpuSettleMs: number; cpuMsPerSimS: number; cpuStrain: { p95: number; p99: number }; cpuCrossings: number;
  self: SelfMeta | null; layers: LayerMeta[]; ccd: CcdMeta | null; air: AirMeta | null;
}

const DEFAULT_PRESETS = [
  'tshirt_on_form', 'skirt_on_form', 'dress_on_form', 'darted_sheath_on_form',
  'gathers_and_pleats_on_form', 'knitwear_on_form', 'menswear_on_form', 'shirt_and_jacket_on_form',
  'tailored_outfit_on_form', 'ballgown_on_form', 'boned_gown_on_form', 'urban_collection', 'shade_sail', 'flag_in_wind',
];

const post = (o: object) => fetch('/__bench', { method: 'POST', body: JSON.stringify({ at: new Date().toISOString(), test: 'accept', ...o }) }).catch(() => {});
const say = (s: string) => { document.getElementById('status')!.textContent = s; };
const row = (cells: (string | number)[]) => {
  const tr = document.createElement('tr');
  for (const c of cells) { const td = document.createElement('td'); td.textContent = String(c); tr.appendChild(td); }
  document.getElementById('rows')!.appendChild(tr);
};
const unv4 = (a: Float32Array) => { const o = new Float64Array(3 * a.length / 4); for (let i = 0; i < a.length / 4; i++) { o[3 * i] = a[4 * i]; o[3 * i + 1] = a[4 * i + 1]; o[3 * i + 2] = a[4 * i + 2]; } return o; };
const wOf = (a: Float32Array) => { const o = new Float64Array(a.length / 4); for (let i = 0; i < o.length; i++) o[i] = a[4 * i + 3]; return o; };
const meanDist = (a: Float64Array, b: Float32Array) => { let m = 0; const n = b.length / 4; for (let i = 0; i < n; i++) m += Math.hypot(a[3 * i] - b[4 * i], a[3 * i + 1] - b[4 * i + 1], a[3 * i + 2] - b[4 * i + 2]); return m / Math.max(1, n); };
const strainPct = (x: Float64Array, edges: Uint32Array, rest: Float32Array) => {
  const ne = rest.length;
  if (!ne) return { p95: 0, p99: 0 };
  const s = new Float64Array(ne);
  for (let e = 0; e < ne; e++) {
    const a = 3 * edges[2 * e], b = 3 * edges[2 * e + 1], r = rest[e];
    if (r <= 1e-9) continue;
    s[e] = Math.abs(Math.hypot(x[a] - x[b], x[a + 1] - x[b + 1], x[a + 2] - x[b + 2]) - r) / r * 100;
  }
  s.sort();
  return { p95: s[Math.min(ne - 1, Math.floor(0.95 * ne))], p99: s[Math.min(ne - 1, Math.floor(0.99 * ne))] };
};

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
  const names = params.get('presets')?.split(',') ?? DEFAULT_PRESETS;
  const iters = Number(params.get('iters') ?? '2');

  for (const name of names) {
    say(`${name}…`);
    try {
      const meta = await (await fetch(`dumps/${name}.accept.json`)).json() as AcceptMeta;
      const bin = await (await fetch(`dumps/${name}.accept.bin`)).arrayBuffer();
      const n = meta.n, vb = 16 * n;
      let o = 0;
      const take = (bytes: number) => { const s = bin.slice(o, o + bytes); o += bytes; return s; };
      const words = take(4 * RECORD_WORDS * meta.count);
      const shapes = take(4 * SHAPE_WORDS * meta.colliders);
      const grids = new Float32Array(take(4 * meta.gridWords));
      const poses = new Float32Array(take(4 * POSE_WORDS * meta.colliders));
      const tieBytes = new Uint8Array(take(4 * TIE_WORDS * Math.max(1, meta.ties)));
      const [x0, p0, v0, xCpuEnd] = [0, 1, 2, 3].map(() => new Float32Array(take(vb)));
      const floatUntil = new Float32Array(take(4 * n));
      const extra = new Float32Array(take(4 * n));
      const edges = new Uint32Array(take(4 * meta.edgesLen));
      const edgeRest = new Float32Array(take(4 * meta.edgeRestLen));
      const tris = new Uint32Array(take(4 * meta.trisLen));
      const stitches = new Uint32Array(take(4 * meta.stitchesLen));

      let selfData: GpuSelfData | null = null;
      if (meta.self) {
        const sm = meta.self;
        selfData = {
          np: sm.np, nt: sm.nt, nAll: sm.nAll, nPieces: sm.nPieces, reach: sm.reach,
          nearStartOff: sm.nearStartOff, nearOff: sm.nearOff, layeredOff: sm.layeredOff,
          vtStartOff: sm.vtStartOff, vtOff: sm.vtOff, veStartOff: sm.veStartOff, veOff: sm.veOff, allOff: sm.allOff,
          meta: new Float32Array(take(4 * sm.metaLen)), topo: new Uint32Array(take(4 * sm.topoLen)),
          sagTopo: new Uint32Array(take(4 * sm.sagTopoLen)), allHalf: new Float32Array(take(4 * sm.allHalfLen)),
        };
      }
      const layersData: GpuLayerGroupData[] = meta.layers.map((lm) => ({
        np: lm.np, nt: lm.nt, outward: lm.outward, pushTris: lm.pushTris,
        pMeta: new Float32Array(take(4 * lm.pMetaLen)), tris: new Uint32Array(take(4 * lm.trisLen)),
      }));
      let ccdData: GpuCcdData | null = null;
      if (meta.ccd) {
        const cm = meta.ccd;
        ccdData = {
          n: cm.n, nt: cm.nt, ne: cm.ne, cell: cm.cell,
          pInfo: new Uint32Array(take(4 * cm.pInfoLen)), tris: new Uint32Array(take(4 * cm.trisLen)), edges: new Uint32Array(take(4 * cm.edgesLen)),
        };
      }
      let airData: GpuAirData | null = null;
      if (meta.air) {
        const am = meta.air;
        airData = { nt: am.nt, tris: new Uint32Array(take(4 * am.trisLen)), triAir: new Float32Array(take(4 * am.triAirLen)) };
      }

      const TU = new Uint32Array(tieBytes.buffer), TF = new Float32Array(tieBytes.buffer);
      const ties: GpuTie[] = Array.from({ length: meta.ties }, (_, k) => {
        const q = TIE_WORDS * k;
        return { p: TU[q], sew: TF[q + 1], from: [TF[q + 4], TF[q + 5], TF[q + 6]], anchorWorld: TF[q + 2] ? [TF[q + 8], TF[q + 9], TF[q + 10]] : null };
      });

      dev.pushErrorScope('validation');
      const g = new GpuSubstep(dev, {
        n, pack: { words, count: meta.count, segments: meta.segments, kindBase: meta.kindBase, order: [] },
        colliders: { count: meta.colliders, shapes, grids }, ties,
        h: meta.h, passes: 3, iterations: iters, thickness: meta.thickness, gravity: meta.gravity, windSpeed: 0,
        self: selfData, layers: layersData, ccd: ccdData, air: airData,
      });
      g.contact.setPoses(poses);
      g.setAirEnv(meta.wind, meta.airDensity, true, meta.wakes);

      // 1. Time 15-pass GPU settle.
      const xStart = unv4(x0), pStart = unv4(p0), vStart = unv4(v0), wArr = wOf(x0);
      g.writeState({ x: xStart, prev: pStart, v: vStart, w: wArr, floatUntil, extra, time: meta.time });
      const ts0 = performance.now();
      {
        const enc = dev.createCommandEncoder();
        g.encodeSettle(enc, 15);
        dev.queue.submit([enc.finish()]);
        await dev.queue.onSubmittedWorkDone();
      }
      const gpuSettleMs = performance.now() - ts0;

      // 2. Reset to initial post-settle state and run 0.25 s (150 substeps) with CCD fallback.
      g.writeState({ x: xStart, prev: pStart, v: vStart, w: wArr, floatUntil, extra, time: meta.time });
      const tangle = tris.length ? untangleMesh(n, Int32Array.from(tris), Int32Array.from(stitches)) : null;
      const cpuCcd = tangle ? new ClothCcd(n, Int32Array.from(tris), tangle.root) : null;
      const steps = 150;
      let ccdFallbacks = 0;
      const t0 = performance.now();
      for (let s = 0; s < steps; s += 8) {
        const batch = Math.min(steps - s, 8);
        const enc = dev.createCommandEncoder();
        if (g.ccd) g.ccd.encodeSnapshot(enc);
        for (let q = 0; q < batch; q++) g.encodeSubstep(enc);
        if (g.ccd) g.ccd.encodeDetect(enc);
        dev.queue.submit([enc.finish()]);
        if (g.ccd && cpuCcd) {
          const hits = await g.ccd.readHitCount();
          if (hits > 0) {
            ccdFallbacks++;
            const xBefore = unv4(await g.read(g.ccd.pos0));
            const xCur = unv4(await g.read(g.pos));
            const vCur = unv4(await g.read(g.vel));
            cpuCcd.resolve(xBefore, xCur, wArr);
            g.writeState({ x: xCur, prev: xCur, v: vCur, w: wArr, floatUntil, extra, time: meta.time + (s + batch) * meta.h });
          }
        }
      }
      await dev.queue.onSubmittedWorkDone();
      const gpuMsPerSimS = (performance.now() - t0) / 0.25;
      const xGpuEnd = unv4(await g.read(g.pos));
      const bad = await dev.popErrorScope();
      if (bad) throw new Error(bad.message);
      g.destroy();

      const gpuStrain = strainPct(xGpuEnd, edges, edgeRest);
      const gpuCrossings = tangle ? findCrossings(xGpuEnd, tangle).length : 0;
      const meanMm = 1000 * meanDist(xGpuEnd, xCpuEnd);
      const r = {
        name, particles: n, iters, hasBoards: meta.hasBoards, hasZips: meta.hasZips,
        gpuP95: gpuStrain.p95, cpuP95: meta.cpuStrain.p95,
        gpuP99: gpuStrain.p99, cpuP99: meta.cpuStrain.p99,
        gpuCrossings, cpuCrossings: meta.cpuCrossings, ccdFallbacks,
        meanMm, gpuSettleMs, cpuSettleMs: meta.cpuSettleMs,
        gpuMsPerSimS, cpuMsPerSimS: meta.cpuMsPerSimS,
      };
      row([
        name, n,
        `${r.gpuP95.toFixed(2)} / ${r.cpuP95.toFixed(2)}`,
        `${r.gpuP99.toFixed(2)} / ${r.cpuP99.toFixed(2)}`,
        `${r.gpuCrossings} / ${r.cpuCrossings}`,
        r.meanMm.toFixed(2),
        `${r.gpuSettleMs.toFixed(0)} / ${r.cpuSettleMs.toFixed(0)}`,
        `${r.gpuMsPerSimS.toFixed(0)} / ${r.cpuMsPerSimS.toFixed(0)}`,
      ]);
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
