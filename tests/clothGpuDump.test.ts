// Writes real presets' packed constraints for the WebGPU garment bench
// (scripts/clothGpuBench/garments.html): each preset built and run 0.5 s,
// its constraints packed (clothGpuPack), its positions, and the CPU's
// coloured single-precision result after 3 and 30 passes. Only with
// DUMP_DIR set (skipped in the suite):
//   DUMP_DIR=scripts/clothGpuBench/dumps PRESETS=tshirt_on_form,menswear_on_form npx vitest run tests/clothGpuDump.test.ts
// Layout of <preset>.bin: records (48 B each), positions, 3-pass, 30-pass (vec4 f32 each).
// <preset>.contact.bin: shapes, grids, poses (clothGpuColliders), then vec4 f32 a particle:
// positions, previous positions, after body contact, contact normal + push, after friction.

import { it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { clothRun } from './clothSimHarness';
import { PRESETS } from '../src/presets/presetScenes';
import { packConstraints } from '../src/utils/cloth/gpu/clothGpuPack';
import { ColouredBackend } from '../src/utils/cloth/clothColoured';
import { collideRange, solvePassPlan, wholePlan, type ConstraintArrays, type ContactArrays } from '../src/utils/cloth/clothKernels';
import { packColliders, packPoses } from '../src/utils/cloth/gpu/clothGpuColliders';
import { CLOTH_SUBSTEP, CLOTH_THICKNESS, ClothSim } from '../src/utils/cloth/xpbd';
import type { SceneNode } from '../src/types';
/* eslint-disable @typescript-eslint/no-explicit-any */
const DIR = process.env.DUMP_DIR!;
const copy = (S: any): ConstraintArrays => Object.fromEntries(Object.entries(S).map(([k, v]) => [k, ArrayBuffer.isView(v) ? (v as any).slice() : v])) as any;
const vec4 = (x: Float64Array, w: Float64Array) => { const o = new Float32Array(4 * w.length); for (let i = 0; i < w.length; i++) { o[4 * i] = x[3 * i]; o[4 * i + 1] = x[3 * i + 1]; o[4 * i + 2] = x[3 * i + 2]; o[4 * i + 3] = w[i]; } return o; };
for (const name of (process.env.PRESETS ?? 'tshirt_on_form').split(',')) {
  it.skipIf(!DIR)(name, async () => {
    const r = await clothRun(structuredClone(PRESETS[name].scene.nodes) as SceneNode[]);
    r.run(0.5);
    const sim = r.sim as any, S = sim.ks as ConstraintArrays, n = sim.n as number, time = sim.time as number, h2 = CLOTH_SUBSTEP * CLOTH_SUBSTEP;
    // Start from single precision, as the GPU does.
    for (let i = 0; i < S.x.length; i++) S.x[i] = Math.fround(S.x[i]);
    const pack = packConstraints(S, n);
    const ref = (passes: number) => {
      const C = copy(S), b = new ColouredBackend(C, n, true, 1);
      for (let p = 0; p < passes; p++) { if (p % 3 === 0) b.resetLambdas(); b.pass(h2, time); }
      return vec4(C.x, C.w);
    };
    const r3 = ref(3), r30 = ref(30);
    const C = copy(S), plan = wholePlan(C);
    const t0 = performance.now(); for (let p = 0; p < 300; p++) solvePassPlan(C, plan, h2, time); const cpuMsPerSimS = (performance.now() - t0) / 300 * 1800;
    const x0 = vec4(S.x, S.w);
    const parts = [new Uint8Array(pack.words), new Uint8Array(x0.buffer), new Uint8Array(r3.buffer), new Uint8Array(r30.buffer)];
    const bin = new Uint8Array(parts.reduce((s, p) => s + p.length, 0)); let o = 0; for (const p of parts) { bin.set(p, o); o += p.length; }
    writeFileSync(`${DIR}/${name}.bin`, bin);
    // Body contact: from where the run left the cloth, with a 12 mm margin (many points in
    // contact) and every collider moved 1 mm along x this step (friction follows the surface).
    {
      const K = copy(S) as ConstraintArrays & ContactArrays, nc = sim.colliders.length, margin = 3 * CLOTH_THICKNESS;
      for (let ci = 0; ci < nc; ci++) { K.poseInv.set(sim.inv[ci].elements, 16 * ci); K.poseWorld.set(sim.world[ci].elements, 16 * ci); K.posePrev.set(sim.world[ci].elements, 16 * ci); K.posePrev[16 * ci + 12] -= 0.001; }
      K.colD = null;
      // The world boxes are grown by the thickness, the usual margin: grown by this one too.
      for (let ci = 0; ci < nc; ci++) for (let q = 0; q < 6; q++) K.worldBox[6 * ci + q] += (q < 3 ? -1 : 1) * (margin - CLOTH_THICKNESS);
      const active: number[] = []; for (let i = 0; i < n; i++) if (K.w[i] > 0) active.push(i);
      K.activeIdx = Int32Array.from(active);
      for (const a of [K.contactN, K.contactDisp, K.contactPush, K.contactMu]) a.fill(0);
      const cols = packColliders(sim.colliders), poses = packPoses(K, nc, 1);
      const before = vec4(K.x, K.w), prev = vec4(K.prev, K.w);
      collideRange(K, 0, active.length, margin, false, 1, CLOTH_THICKNESS, { d: 0, nx: 0, ny: 0, nz: 0 });
      const afterCollide = vec4(K.x, K.w);
      const cn = new Float32Array(4 * n); let touching = 0;
      for (let i = 0; i < n; i++) { cn.set([K.contactN[3 * i], K.contactN[3 * i + 1], K.contactN[3 * i + 2], K.contactPush[i]], 4 * i); if (K.contactPush[i] > 0) touching++; }
      const held = new Float64Array(n);
      (ClothSim.prototype as any).applyFriction.call({ x: K.x, prev: K.prev, n, contactPush: K.contactPush, contactN: K.contactN, contactMu: K.contactMu, contactDisp: K.contactDisp, contactHeld: held });
      const afterFriction = vec4(K.x, K.w);
      const cparts = [new Uint8Array(cols.shapes), new Uint8Array(cols.grids.buffer), new Uint8Array(poses.buffer), ...[before, prev, afterCollide, cn, afterFriction].map((a) => new Uint8Array(a.buffer))];
      const cb = new Uint8Array(cparts.reduce((t, q) => t + q.length, 0)); let co = 0; for (const q of cparts) { cb.set(q, co); co += q.length; }
      writeFileSync(`${DIR}/${name}.contact.bin`, cb);
      writeFileSync(`${DIR}/${name}.contact.json`, JSON.stringify({ name, n, colliders: nc, gridWords: cols.grids.length, margin, touching, kinds: sim.colliders.map((c: any) => c.shape.kind) }));
    }
    writeFileSync(`${DIR}/${name}.json`, JSON.stringify({ name, n, count: pack.count, segments: pack.segments, kindBase: pack.kindBase, time, h2, cpuMsPerSimS }));
  }, 600_000);
}
