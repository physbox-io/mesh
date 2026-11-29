// Writes real presets' packed constraints for the WebGPU garment bench
// (scripts/clothGpuBench/garments.html): each preset built and run 0.5 s,
// its constraints packed (clothGpuPack), its positions, and the CPU's
// coloured single-precision result after 3 and 30 passes. Only with
// DUMP_DIR set (skipped in the suite):
//   DUMP_DIR=scripts/clothGpuBench/dumps PRESETS=tshirt_on_form,menswear_on_form npx vitest run tests/clothGpuDump.test.ts
// Layout of <preset>.bin: records (48 B each), positions, 3-pass, 30-pass (vec4 f32 each).
// <preset>.contact.bin: shapes, grids, poses (clothGpuColliders), then vec4 f32 a particle:
// positions, previous positions, after body contact, contact normal + push, after friction.

import { expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { clothRun } from './clothSimHarness';
import { PRESETS } from '../src/presets/presetScenes';
import { packConstraints } from '../src/utils/cloth/gpu/clothGpuPack';
import { ColouredBackend } from '../src/utils/cloth/clothColoured';
import { setClothBackend } from '../src/utils/cloth/clothBackend';
import { collideRange, solvePassPlan, wholePlan, type ConstraintArrays, type ContactArrays } from '../src/utils/cloth/clothKernels';
import { packColliders, packPoses } from '../src/utils/cloth/gpu/clothGpuColliders';
import { packAirData } from '../src/utils/cloth/gpu/clothGpuAir';
import { packCcdData } from '../src/utils/cloth/gpu/clothGpuCcd';
import { packLayerGroups } from '../src/utils/cloth/gpu/clothGpuLayers';
import { packSelfData } from '../src/utils/cloth/gpu/clothGpuSelf';
import { TIE_WORDS } from '../src/utils/cloth/gpu/clothGpuSubstep';
import { findCrossings, untangleMesh } from '../src/utils/cloth/clothUntangle';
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
      const C = copy(S), b = new ColouredBackend(C, n, { ...(copy(sim) as any), x: C.x, w: C.w, extra: sim.self.extra }, true, 1);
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

/** Every cloth in the scene with self contact off (the GPU substep does not do it yet). */
const noSelf = (nodes: SceneNode[]): SceneNode[] => nodes.map((n: any) => ({ ...n, cloth: n.cloth ? { ...n.cloth, selfCollide: false } : n.cloth, children: n.children ? noSelf(n.children) : n.children }));

// A whole substep against bodies: <preset>.substep.{json,bin}. Self contact off, no air,
// run 0.3 s on the CPU in the GPU's colour order; then its state, and its result after 1 and 10 substeps.
// Layout: records, shapes, grids, poses, ties (TIE_WORDS each), then vec4 f32 a particle:
// x, prev, v, after 1 substep, after 10, velocity after 10; then floatUntil and extra (f32 each).
for (const name of (process.env.SUBSTEP_PRESETS ?? 'tshirt_on_form').split(',')) {
  it.skipIf(!DIR)(`${name} substep`, async () => {
    const env = { gravity: [0, 0, -9.81] as [number, number, number], wind: [0, 0, 0] as [number, number, number], airDensity: 0 };
    // The CPU on the GPU's schedule (colour order, single precision), so only the arithmetic differs.
    setClothBackend('coloured-f32');
    const r = await clothRun(noSelf(structuredClone(PRESETS[name].scene.nodes) as SceneNode[]));
    setClothBackend('cpu');
    r.run(0.3, env);
    const sim = r.sim as any, n = sim.n as number, h = CLOTH_SUBSTEP;
    expect([sim.layers.active, sim.self.active, sim.boards.active, sim.zips.length, sim.grabbed]).toEqual([false, false, false, 0, -1]);
    for (const a of [sim.x, sim.prev, sim.v]) for (let i = 0; i < a.length; i++) a[i] = Math.fround(a[i]);
    // The poses as the CPU's next substep reads them (collide fills these from its matrices).
    for (let ci = 0; ci < sim.colliders.length; ci++) { sim.ks.poseInv.set(sim.inv[ci].elements, 16 * ci); sim.ks.poseWorld.set(sim.world[ci].elements, 16 * ci); sim.ks.posePrev.set(sim.prevWorld[ci].elements, 16 * ci); }
    const pack = packConstraints(sim.ks, n, sim), cols = packColliders(sim.colliders), poses = packPoses(sim.ks, sim.colliders.length, 1);
    const ties = new ArrayBuffer(4 * TIE_WORDS * Math.max(1, sim.ties.length)), TU = new Uint32Array(ties), TF = new Float32Array(ties);
    sim.ties.forEach((t: any, k: number) => { const o = TIE_WORDS * k; TU[o] = t.p; TF[o + 1] = t.sew; TF[o + 2] = t.anchorWorld ? 1 : 0; TF.set(t.from, o + 4); if (t.anchorWorld) TF.set(t.anchorWorld, o + 8); });
    const x0 = vec4(sim.x, sim.w), p0 = vec4(sim.prev, sim.w), v0 = vec4(sim.v, sim.w), time = sim.time;
    const fu = Float32Array.from(sim.floatUntil), extra = Float32Array.from(sim.self.extra);
    const step = () => { sim.externalForces(env); sim.substep(h, env, true); };
    step();
    const x1 = vec4(sim.x, sim.w);
    for (let k = 1; k < 10; k++) step();
    const x10 = vec4(sim.x, sim.w), v10 = vec4(sim.v, sim.w);
    const parts = [pack.words, cols.shapes, cols.grids.buffer, poses.buffer, ties, x0.buffer, p0.buffer, v0.buffer, x1.buffer, x10.buffer, v10.buffer, fu.buffer, extra.buffer].map((b) => new Uint8Array(b as ArrayBuffer));
    const bin = new Uint8Array(parts.reduce((t, q) => t + q.length, 0)); let o = 0; for (const q of parts) { bin.set(q, o); o += q.length; }
    writeFileSync(`${DIR}/${name}.substep.bin`, bin);
    writeFileSync(`${DIR}/${name}.substep.json`, JSON.stringify({
      name, n, count: pack.count, segments: pack.segments, kindBase: pack.kindBase, colliders: sim.colliders.length, gridWords: cols.grids.length, ties: sim.ties.length,
      time, h, thickness: CLOTH_THICKNESS, gravity: env.gravity, stitches: sim.stitches.length / 2, tacks: sim.tackP.length,
    }));
  }, 600_000);
}

// Step 4 full cloth-cloth substep + CCD dump: <preset>.full.{json,bin}.
// Self contact, layer contact, stitches, tacks, and CCD active; no air.
for (const name of (process.env.FULL_PRESETS ?? '').split(',').filter(Boolean)) {
  it.skipIf(!DIR)(`${name} full`, async () => {
    const env = { gravity: [0, 0, -9.81] as [number, number, number], wind: [0, 0, 0] as [number, number, number], airDensity: 0 };
    setClothBackend('coloured-f32');
    const r = await clothRun(structuredClone(PRESETS[name].scene.nodes) as SceneNode[]);
    setClothBackend('cpu');
    r.run(0.3, env);
    const sim = r.sim as any, n = sim.n as number, h = CLOTH_SUBSTEP;
    for (const a of [sim.x, sim.prev, sim.v]) for (let i = 0; i < a.length; i++) a[i] = Math.fround(a[i]);
    for (let ci = 0; ci < sim.colliders.length; ci++) { sim.ks.poseInv.set(sim.inv[ci].elements, 16 * ci); sim.ks.poseWorld.set(sim.world[ci].elements, 16 * ci); sim.ks.posePrev.set(sim.prevWorld[ci].elements, 16 * ci); }
    const pack = packConstraints(sim.ks, n, sim), cols = packColliders(sim.colliders), poses = packPoses(sim.ks, sim.colliders.length, 1);
    const ties = new ArrayBuffer(4 * TIE_WORDS * Math.max(1, sim.ties.length)), TU = new Uint32Array(ties), TF = new Float32Array(ties);
    sim.ties.forEach((t: any, k: number) => { const o = TIE_WORDS * k; TU[o] = t.p; TF[o + 1] = t.sew; TF[o + 2] = t.anchorWorld ? 1 : 0; TF.set(t.from, o + 4); if (t.anchorWorld) TF.set(t.anchorWorld, o + 8); });
    const sg = sim.self.group();
    const selfData = sg ? packSelfData(sg, n) : null;
    const layerData = sim.layers.active ? packLayerGroups(sim.layers.arrays().groups) : [];
    const ccdData = sim.ccd ? packCcdData(n, sim.ccd.arrays().tris, sim.ccd.arrays().root) : null;

    const x0 = vec4(sim.x, sim.w), p0 = vec4(sim.prev, sim.w), v0 = vec4(sim.v, sim.w), time = sim.time;
    const fu = Float32Array.from(sim.floatUntil), extra = Float32Array.from(sim.self.extra);
    const ccdStart = sim.x.slice();
    // Reset CPU rebuild cadences so step 1 rebuilds hashes just like GPU.
    sim.self.sinceBuild = 4;
    if (sg) sg.sinceHash = 4;
    sim.layers.sinceBuild = 4;
    sim.layerTick = 0;

    const step = () => { sim.externalForces(env); sim.substep(h, env, true); };
    step();
    const x1 = vec4(sim.x, sim.w);
    for (let k = 1; k < 8; k++) step();
    const ccdStats = sim.ccd ? sim.ccd.resolve(ccdStart, sim.x.slice(), sim.w) : { met: 0 };
    for (let k = 8; k < 10; k++) step();
    const x10 = vec4(sim.x, sim.w), v10 = vec4(sim.v, sim.w);

    const parts: Uint8Array[] = [
      pack.words, cols.shapes, cols.grids.buffer, poses.buffer, ties,
      x0.buffer, p0.buffer, v0.buffer, x1.buffer, x10.buffer, v10.buffer, fu.buffer, extra.buffer,
    ].map((b) => new Uint8Array(b as ArrayBuffer));
    const selfMeta = selfData ? {
      np: selfData.np, nt: selfData.nt, nAll: selfData.nAll, nPieces: selfData.nPieces, reach: selfData.reach,
      nearStartOff: selfData.nearStartOff, nearOff: selfData.nearOff, layeredOff: selfData.layeredOff,
      vtStartOff: selfData.vtStartOff, vtOff: selfData.vtOff, veStartOff: selfData.veStartOff, veOff: selfData.veOff, allOff: selfData.allOff,
      metaLen: selfData.meta.length, topoLen: selfData.topo.length, sagTopoLen: selfData.sagTopo.length, allHalfLen: selfData.allHalf.length,
    } : null;
    if (selfData) {
      parts.push(
        new Uint8Array(selfData.meta.buffer), new Uint8Array(selfData.topo.buffer),
        new Uint8Array(selfData.sagTopo.buffer), new Uint8Array(selfData.allHalf.buffer),
      );
    }
    const layersMeta = layerData.map((g) => ({
      np: g.np, nt: g.nt, outward: g.outward, pushTris: g.pushTris,
      pMetaLen: g.pMeta.length, trisLen: g.tris.length,
    }));
    for (const g of layerData) {
      parts.push(new Uint8Array(g.pMeta.buffer), new Uint8Array(g.tris.buffer));
    }
    const ccdMeta = ccdData ? {
      n: ccdData.n, nt: ccdData.nt, ne: ccdData.ne, cell: ccdData.cell,
      pInfoLen: ccdData.pInfo.length, trisLen: ccdData.tris.length, edgesLen: ccdData.edges.length,
      cpuMet8: ccdStats.met,
    } : null;
    if (ccdData) {
      parts.push(new Uint8Array(ccdData.pInfo.buffer), new Uint8Array(ccdData.tris.buffer), new Uint8Array(ccdData.edges.buffer));
    }

    const bin = new Uint8Array(parts.reduce((t, q) => t + q.length, 0));
    let o = 0; for (const q of parts) { bin.set(q, o); o += q.length; }
    writeFileSync(`${DIR}/${name}.full.bin`, bin);
    writeFileSync(`${DIR}/${name}.full.json`, JSON.stringify({
      name, n, count: pack.count, segments: pack.segments, kindBase: pack.kindBase,
      colliders: sim.colliders.length, gridWords: cols.grids.length, ties: sim.ties.length,
      time, h, thickness: CLOTH_THICKNESS, gravity: env.gravity,
      stitches: sim.stitches.length / 2, tacks: sim.tackP.length,
      self: selfMeta, layers: layersMeta, ccd: ccdMeta,
    }));
  }, 600_000);
}

function strainPct(x: ArrayLike<number>, edges: ArrayLike<number>, rest: ArrayLike<number>): { p95: number; p99: number } {
  const ne = rest.length;
  if (!ne) return { p95: 0, p99: 0 };
  const s = new Float64Array(ne);
  for (let e = 0; e < ne; e++) {
    const a = 3 * edges[2 * e], b = 3 * edges[2 * e + 1], r = rest[e];
    if (r <= 1e-9) continue;
    const d = Math.hypot(x[a] - x[b], x[a + 1] - x[b + 1], x[a + 2] - x[b + 2]);
    s[e] = Math.abs(d - r) / r * 100;
  }
  s.sort();
  return { p95: s[Math.min(ne - 1, Math.floor(0.95 * ne))], p99: s[Math.min(ne - 1, Math.floor(0.99 * ne))] };
}

// 13-preset GPU acceptance sweep dump: <preset>.accept.{json,bin}.
// Includes air/wind, self, layers, stitches, tacks, CCD, and 0.25 s CPU reference metrics.
for (const name of (process.env.ACCEPT_PRESETS ?? '').split(',').filter(Boolean)) {
  it.skipIf(!DIR)(`${name} accept`, async () => {
    const preset = PRESETS[name];
    const scene = preset.scene as any;
    const wind: [number, number, number] = [scene.windX ?? 0, scene.windY ?? 0, 0];
    const airDensity = scene.airDensity !== undefined ? (scene.airDensity < 0 ? 0 : scene.airDensity > 0 ? scene.airDensity : 1.225) : 1.225;
    const env = { gravity: [0, 0, -9.81] as [number, number, number], wind, airDensity };

    const tSettle0 = performance.now();
    const r = await clothRun(structuredClone(scene.nodes) as SceneNode[]);
    const cpuSettleMs = performance.now() - tSettle0;
    const sim = r.sim as any, n = sim.n as number, h = CLOTH_SUBSTEP;
    for (let ci = 0; ci < sim.colliders.length; ci++) {
      sim.ks.poseInv.set(sim.inv[ci].elements, 16 * ci);
      sim.ks.poseWorld.set(sim.world[ci].elements, 16 * ci);
      sim.ks.posePrev.set(sim.world[ci].elements, 16 * ci);
    }
    const pack = packConstraints(sim.ks, n, sim), cols = packColliders(sim.colliders), poses = packPoses(sim.ks, sim.colliders.length, 1);
    const ties = new ArrayBuffer(4 * TIE_WORDS * Math.max(1, sim.ties.length)), TU = new Uint32Array(ties), TF = new Float32Array(ties);
    sim.ties.forEach((t: any, k: number) => { const o = TIE_WORDS * k; TU[o] = t.p; TF[o + 1] = t.sew; TF[o + 2] = t.anchorWorld ? 1 : 0; TF.set(t.from, o + 4); if (t.anchorWorld) TF.set(t.anchorWorld, o + 8); });
    const sg = sim.self.gpuInput();
    const selfData = sg ? packSelfData(sg, n) : null;
    const layerData = sim.layers.active ? packLayerGroups(sim.layers.arrays().groups) : [];
    const ccdObj = sim.tris.length ? sim.ccdOf() : null;
    const ccdData = ccdObj ? packCcdData(n, ccdObj.arrays().tris, ccdObj.arrays().root) : null;
    const airData = sim.tris.length ? packAirData(sim.tris, sim.triCd, sim.triPiece, sim.pieceChord) : null;
    const wakes = sim.wakeCylinders.map((w: any) => ({
      ax: w.ax, ay: w.ay, az: w.az, bx: w.bx, by: w.by, bz: w.bz,
      diam: w.diam, active: !!sim.worldInit[w.ci],
    }));

    const x0 = vec4(sim.x, sim.w), p0 = vec4(sim.prev, sim.w), v0 = vec4(sim.v, sim.w), time = sim.time;
    const fu = Float32Array.from(sim.floatUntil), extra = Float32Array.from(sim.self.extra);
    const edgesU32 = Uint32Array.from(sim.edges), edgeRestF32 = Float32Array.from(sim.edgeRest);
    const trisU32 = Uint32Array.from(sim.tris), stitchesU32 = Uint32Array.from(sim.stitches);

    const runSec = 0.25;
    const tRun0 = performance.now();
    r.run(runSec, env);
    const cpuMsPerSimS = (performance.now() - tRun0) / runSec;
    const xEnd = vec4(sim.x, sim.w);
    const cpuStrain = strainPct(sim.x, sim.edges, sim.edgeRest);
    const cpuCrossings = sim.tris.length ? findCrossings(sim.x, untangleMesh(n, sim.tris, sim.stitches)).length : 0;

    const parts: Uint8Array[] = [
      pack.words, cols.shapes, cols.grids.buffer, poses.buffer, ties,
      x0.buffer, p0.buffer, v0.buffer, xEnd.buffer, fu.buffer, extra.buffer,
      edgesU32.buffer, edgeRestF32.buffer, trisU32.buffer, stitchesU32.buffer,
    ].map((b) => new Uint8Array(b as ArrayBuffer));

    const selfMeta = selfData ? {
      np: selfData.np, nt: selfData.nt, nAll: selfData.nAll, nPieces: selfData.nPieces, reach: selfData.reach,
      nearStartOff: selfData.nearStartOff, nearOff: selfData.nearOff, layeredOff: selfData.layeredOff,
      vtStartOff: selfData.vtStartOff, vtOff: selfData.vtOff, veStartOff: selfData.veStartOff, veOff: selfData.veOff, allOff: selfData.allOff,
      metaLen: selfData.meta.length, topoLen: selfData.topo.length, sagTopoLen: selfData.sagTopo.length, allHalfLen: selfData.allHalf.length,
    } : null;
    if (selfData) parts.push(new Uint8Array(selfData.meta.buffer), new Uint8Array(selfData.topo.buffer), new Uint8Array(selfData.sagTopo.buffer), new Uint8Array(selfData.allHalf.buffer));

    const layersMeta = layerData.map((g) => ({ np: g.np, nt: g.nt, outward: g.outward, pushTris: g.pushTris, pMetaLen: g.pMeta.length, trisLen: g.tris.length }));
    for (const g of layerData) parts.push(new Uint8Array(g.pMeta.buffer), new Uint8Array(g.tris.buffer));

    const ccdMeta = ccdData ? { n: ccdData.n, nt: ccdData.nt, ne: ccdData.ne, cell: ccdData.cell, pInfoLen: ccdData.pInfo.length, trisLen: ccdData.tris.length, edgesLen: ccdData.edges.length } : null;
    if (ccdData) parts.push(new Uint8Array(ccdData.pInfo.buffer), new Uint8Array(ccdData.tris.buffer), new Uint8Array(ccdData.edges.buffer));

    const airMeta = airData ? { nt: airData.nt, trisLen: airData.tris.length, triAirLen: airData.triAir.length } : null;
    if (airData) parts.push(new Uint8Array(airData.tris.buffer), new Uint8Array(airData.triAir.buffer));

    const bin = new Uint8Array(parts.reduce((t, q) => t + q.length, 0));
    let o = 0; for (const q of parts) { bin.set(q, o); o += q.length; }
    writeFileSync(`${DIR}/${name}.accept.bin`, bin);
    writeFileSync(`${DIR}/${name}.accept.json`, JSON.stringify({
      name, n, count: pack.count, segments: pack.segments, kindBase: pack.kindBase,
      colliders: sim.colliders.length, gridWords: cols.grids.length, ties: sim.ties.length,
      time, h, thickness: CLOTH_THICKNESS, gravity: env.gravity, wind, airDensity, wakes,
      edgesLen: edgesU32.length, edgeRestLen: edgeRestF32.length, trisLen: trisU32.length, stitchesLen: stitchesU32.length,
      hasBoards: sim.boards.active, hasZips: sim.zips.length > 0,
      cpuSettleMs, cpuMsPerSimS, cpuStrain, cpuCrossings,
      self: selfMeta, layers: layersMeta, ccd: ccdMeta, air: airMeta,
    }));
  }, 600_000);
}
