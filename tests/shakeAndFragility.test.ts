import { beforeAll, describe, expect, it } from 'vitest';
import loadMujoco from '@mujoco/mujoco';
import { compileToMJCF } from '../src/utils/mjcf';
import { evaluateShake, SHAKE_PROFILES } from '../src/utils/shakeSignal';
import { BADLY_MADE_PROFILES, badlyMadeProfileOf } from '../src/utils/imperfection';
import { collectNominalOverlaps, maxNonNominalPenetration } from '../src/utils/imperfectionSeparation';
import { prepareScene } from '../src/utils/mjcfPrepare';
import { spaghettiBridgePreset, spaghettiTowersPreset } from '../src/presets/spaghetti';
import { birdhousePreset, ovalTrackPreset } from '../src/presets/presetScenes';
import { pipeStructureScene } from '../src/utils/tubeAndWireExporter';
import { imperfectCncJob, imperfectSheetJob, imperfectSimulatedMesh } from '../src/utils/fabricationImperfection';
import type { SceneGraph, ShakeLevel } from '../src/types/scene';
import { runWithBreaks } from './breakHarness';

/* eslint-disable @typescript-eslint/no-explicit-any */
let mj: any;

beforeAll(async () => {
  mj = await loadMujoco();
}, 30000);

function stepWithShake(model: any, data: any, level: ShakeLevel, seconds: number) {
  const steps = Math.round(seconds / model.opt.timestep);
  const mass = model.body_mass;
  const inertia = model.body_inertia;
  const dofnum = model.body_dofnum;
  const nbody = model.nbody;
  for (let s = 0; s < steps; s++) {
    data.xfrc_applied.fill(0);
    if (level !== 'off') {
      const { accel, angAccel } = evaluateShake(level, data.time);
      for (let b = 1; b < nbody; b++) {
        if (dofnum[b] <= 0 || !(mass[b] > 0)) continue;
        const o = b * 6;
        data.xfrc_applied[o + 0] += mass[b] * accel[0];
        data.xfrc_applied[o + 1] += mass[b] * accel[1];
        data.xfrc_applied[o + 2] += mass[b] * accel[2];
        const io = b * 3;
        data.xfrc_applied[o + 3] += inertia[io + 0] * angAccel[0];
        data.xfrc_applied[o + 4] += inertia[io + 1] * angAccel[1];
        data.xfrc_applied[o + 5] += inertia[io + 2] * angAccel[2];
      }
    }
    mj.mj_step(model, data);
  }
}

describe('shakeSignal', () => {
  it('returns exact zeros when off and increases monotonically across levels', () => {
    const off = evaluateShake('off', 1.23);
    expect(off.accel).toEqual([0, 0, 0]);
    expect(off.angAccel).toEqual([0, 0, 0]);

    let prev = -1;
    for (const p of SHAKE_PROFILES) {
      expect(p.peakG).toBeGreaterThanOrEqual(prev);
      prev = p.peakG;
    }
  });

  it('has near-zero time average (no steady drift)', () => {
    let sx = 0, sy = 0, sz = 0;
    const N = 4000;
    for (let i = 0; i < N; i++) {
      const { accel } = evaluateShake('quake_strong', 0.2 + i * 0.005);
      sx += accel[0]; sy += accel[1]; sz += accel[2];
    }
    expect(Math.abs(sx / N)).toBeLessThan(0.25);
    expect(Math.abs(sy / N)).toBeLessThan(0.25);
    expect(Math.abs(sz / N)).toBeLessThan(0.25);
  });
});

describe('badly-madeness imperfection compiler', () => {
  it('produces byte-identical MJCF when off and never mutates the input SceneGraph', () => {
    const base: SceneGraph = {
      name: 'Box',
      nodes: [{
        id: 'b1', name: 'b1', type: 'body', pos: [0, 0, 0.2],
        joints: [{ name: 'b1_free', type: 'free' }],
        geoms: [{ name: 'b1_g', type: 'box', size: [0.05, 0.05, 0.05], density: 1000 }],
        children: [],
      }],
    };
    const snapBefore = JSON.stringify(base);
    const xmlDefault = compileToMJCF(base);
    const xmlOff = compileToMJCF({ ...base, badlyMade: 'off' });
    expect(xmlOff).toBe(xmlDefault);

    const xmlSloppy1 = compileToMJCF({ ...base, badlyMade: 'sloppy', badlyMadeSeed: 1 });
    const xmlSloppy1b = compileToMJCF({ ...base, badlyMade: 'sloppy', badlyMadeSeed: 1 });
    const xmlSloppy2 = compileToMJCF({ ...base, badlyMade: 'sloppy', badlyMadeSeed: 2 });
    expect(xmlSloppy1).toBe(xmlSloppy1b);
    expect(xmlSloppy1).not.toBe(xmlDefault);
    expect(xmlSloppy1).not.toBe(xmlSloppy2);
    expect(JSON.stringify(base)).toBe(snapBefore);
    expect(BADLY_MADE_PROFILES.length).toBeGreaterThanOrEqual(5);
    expect(badlyMadeProfileOf('off').id).toBe('off');
  });
});

describe('MuJoCo physics: Symmetry Breaker & Spaghetti Towers', () => {
  it('Symmetry Breaker tips a ball off a thin horizontal rope/bar while leaving a stable block still', () => {
    const ballOnRope: SceneGraph = {
      name: 'Ball on Rope',
      nodes: [
        // Static thin horizontal rope/bar along X at z = 0.20, radius = 4 mm
        {
          id: 'rope', name: 'rope', type: 'body', pos: [0, 0, 0.2],
          joints: [],
          geoms: [{ name: 'rope_g', type: 'capsule', fromto: [-0.3, 0, 0, 0.3, 0, 0], size: [0.004, 0] }],
          children: [],
        },
        // Ball dropped vertically dead-center onto the rope
        {
          id: 'ball', name: 'ball', type: 'body', pos: [0, 0, 0.26],
          joints: [{ name: 'ball_free', type: 'free' }],
          geoms: [{ name: 'ball_g', type: 'sphere', size: [0.025], mass: 0.1 }],
          children: [],
        },
        // Stable box resting on the floor off to the side
        {
          id: 'block', name: 'block', type: 'body', pos: [0.4, 0, 0.05],
          joints: [{ name: 'block_free', type: 'free' }],
          geoms: [{ name: 'block_g', type: 'box', size: [0.05, 0.05, 0.05], mass: 0.5 }],
          children: [],
        },
      ],
    };

    const xml = compileToMJCF(ballOnRope);

    // 1. Shake OFF: ball stays balanced on the thin rope!
    const mOff = mj.MjModel.from_xml_string(xml);
    const dOff = new mj.MjData(mOff);
    const ballIdOff = mj.mj_name2id(mOff, mj.mjtObj.mjOBJ_BODY.value, 'ball');
    stepWithShake(mOff, dOff, 'off', 1.5);
    const ballZOff = dOff.xpos[ballIdOff * 3 + 2];
    expect(ballZOff).toBeGreaterThan(0.21);
    dOff.delete(); mOff.delete();

    // 2. Shake = Symmetry Breaker: ball tips off and falls to the floor, while block stays still!
    const mSym = mj.MjModel.from_xml_string(xml);
    const dSym = new mj.MjData(mSym);
    const ballIdSym = mj.mj_name2id(mSym, mj.mjtObj.mjOBJ_BODY.value, 'ball');
    const blockIdSym = mj.mj_name2id(mSym, mj.mjtObj.mjOBJ_BODY.value, 'block');
    stepWithShake(mSym, dSym, 'symmetry', 1.5);
    const ballZSym = dSym.xpos[ballIdSym * 3 + 2];
    const blockX = dSym.xpos[blockIdSym * 3 + 0];
    const blockY = dSym.xpos[blockIdSym * 3 + 1];
    expect(ballZSym).toBeLessThan(0.08);
    expect(Math.hypot(blockX - 0.4, blockY)).toBeLessThan(0.001);
    dSym.delete(); mSym.delete();
  }, 20000);

  it('Spaghetti Towers: stands when Perfection (Off), collapses when Poorly Handmade', () => {
    const perfect = runWithBreaks(mj, spaghettiTowersPreset, 1.0);
    const triZPerfect = perfect.bodyPos('tri_load')[2];
    const triBreaksPerfect = perfect.events.filter((e) => e.key.includes('tri_'));
    perfect.done();
    expect(triZPerfect).toBeGreaterThan(0.35);
    expect(triBreaksPerfect.length).toBe(0);

    const poorly = runWithBreaks(
      mj,
      { ...spaghettiTowersPreset, badlyMade: 'poorly_handmade', badlyMadeSeed: 1 },
      1.0,
    );
    const triZPoorly = poorly.bodyPos('tri_load')[2];
    const triBreaksPoorly = poorly.events.filter((e) => e.key.includes('tri_'));
    poorly.done();

    // Under Poorly Handmade, the triangulated spaghetti tower breaks and collapses!
    expect(triBreaksPoorly.length).toBeGreaterThan(0);
    expect(triZPoorly).toBeLessThan(triZPerfect - 0.05);
  }, 60000);

  it('Birdhouse (Primitives): panels mismatch in size/alignment without interpenetrating, and fall down under Poorly Handmade', () => {
    const nominal = prepareScene(birdhousePreset);
    const nominalOverlaps = collectNominalOverlaps(nominal.nodes);
    for (const level of ['workshop', 'handbuilt', 'sloppy', 'poorly_handmade'] as const) {
      for (const seed of [1, 2, 3]) {
        const prepared = prepareScene({ ...birdhousePreset, badlyMade: level, badlyMadeSeed: seed });
        const maxPen = maxNonNominalPenetration(prepared.nodes, nominalOverlaps);
        expect(maxPen).toBeLessThan(0.0002);
      }
    }

    const xmlPerfect = compileToMJCF(birdhousePreset);
    const xmlPoorly = compileToMJCF({ ...birdhousePreset, badlyMade: 'poorly_handmade', badlyMadeSeed: 1 });
    expect(xmlPoorly).not.toBe(xmlPerfect);

    const m = mj.MjModel.from_xml_string(xmlPoorly);
    const d = new mj.MjData(m);
    mj.mj_forward(m, d);

    const panelNames = ['Front Wall', 'Back Wall', 'Left Wall', 'Right Wall', 'Roof Left', 'Roof Right'];
    const ids = panelNames.map((name) => mj.mj_name2id(m, mj.mjtObj.mjOBJ_BODY.value, name));
    for (const id of ids) {
      expect(id).toBeGreaterThan(0);
      expect(m.body_dofnum[id]).toBe(6);
    }

    const startPos = ids.map((id) => [d.xpos[id * 3], d.xpos[id * 3 + 1], d.xpos[id * 3 + 2]]);
    stepWithShake(m, d, 'off', 1.0);
    const moved = ids.filter((id, i) => {
      const dx = d.xpos[id * 3] - startPos[i][0];
      const dy = d.xpos[id * 3 + 1] - startPos[i][1];
      const dz = d.xpos[id * 3 + 2] - startPos[i][2];
      return Math.hypot(dx, dy, dz) > 0.02;
    });
    d.delete(); m.delete();

    // Most/all birdhouse panels should tumble down right after Run!
    expect(moved.length).toBeGreaterThanOrEqual(4);
  }, 20000);

  it('Geodesic Dome (PVC Pipe): top-level struts and hubs unstick and collapse under Poorly Handmade', () => {
    const dome: SceneGraph = { name: 'Geodesic Dome', nodes: pipeStructureScene('geodesic_dome') };
    const xmlPerfect = compileToMJCF(dome);
    const xmlPoorly = compileToMJCF({ ...dome, badlyMade: 'poorly_handmade', badlyMadeSeed: 1 });
    expect(xmlPoorly).not.toBe(xmlPerfect);

    const m = mj.MjModel.from_xml_string(xmlPoorly);
    const d = new mj.MjData(m);
    mj.mj_forward(m, d);

    let freeCount = 0;
    const startZ: number[] = [];
    for (let b = 1; b < m.nbody; b++) {
      if (m.body_dofnum[b] === 6) freeCount++;
      startZ.push(d.xpos[b * 3 + 2]);
    }
    expect(freeCount).toBeGreaterThan(20);

    stepWithShake(m, d, 'off', 0.6);
    let dropped = 0;
    for (let b = 1; b < m.nbody; b++) {
      if (startZ[b - 1] - d.xpos[b * 3 + 2] > 0.03) dropped++;
    }
    d.delete(); m.delete();
    expect(dropped).toBeGreaterThan(10);
  }, 30000);
});

describe('fabrication checkpoint imperfections', () => {
  it('perturbs CNC G-code/runout, laser sheets, and mold/cast/timber meshes deterministically (and is a no-op when off)', () => {
    const job = {
      gcode: 'G0 X0 Y0 Z5\nG1 Z-2 F300\nG1 X40 Y0\nG1 X40 Y30\nG1 X0 Y30\nG0 Z5',
      widthMm: 60, depthMm: 50, thicknessMm: 10,
      tools: { 1: { shape: 'flat' as const, diameterMm: 3.175 } },
      initialTool: 1,
    };
    expect(imperfectCncJob(job, 'off', 1).job).toBe(job);
    const cncBad = imperfectCncJob(job, 'poorly_handmade', 1);
    expect(cncBad.job.tools[1].diameterMm).toBeGreaterThan(3.175);
    expect(cncBad.job.gcode).not.toBe(job.gcode);
    expect(cncBad.notes.length).toBeGreaterThan(0);

    const sheets = {
      parts: [{
        loops: [[{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 30 }, { x: 0, y: 30 }]],
        origin: [0, 0, 0] as [number, number, number],
        u: [1, 0, 0] as [number, number, number],
        v: [0, 1, 0] as [number, number, number],
        zFrom: 0, zTo: 3,
      }],
      routerRadiusMm: 0,
    };
    expect(imperfectSheetJob(sheets, 'off', 1).sheets).toBe(sheets);
    const sheetBad = imperfectSheetJob(sheets, 'sloppy', 2);
    // Laser cuts (routerRadiusMm === 0) must keep routerRadiusMm at 0 (no fake router corner rounding)
    expect(sheetBad.sheets.routerRadiusMm).toBe(0);
    expect(sheetBad.sheets.parts[0].loops).not.toEqual(sheets.parts[0].loops);
    expect(sheetBad.notes.length).toBeGreaterThan(0);

    // G91 incremental moves, G2/G3 arcs, and (...) comments must stay intact
    const arcJob = {
      ...job,
      gcode: '(X10 Y20 comment)\nG90\nG1 X10 Y0 Z-1\nG2 X20 Y10 I0 J10\nG91\nG1 X5 Y0\nG90\nG0 Z5',
    };
    const arcBad = imperfectCncJob(arcJob, 'poorly_handmade', 1);
    expect(arcBad.job.gcode).toContain('(X10 Y20 comment)');
    expect(arcBad.job.gcode).toContain('G2 X20 Y10 I0 J10');
    expect(arcBad.job.gcode).toContain('G1 X5 Y0');

    // Mold parting-plane smoothstep: vertices at z = partingZMm ± 1e-6 must not tear apart
    const partingVerts = new Float32Array([
      0, 0, 10 - 1e-6,
      0, 0, 10 + 1e-6,
      0, 0, 0,
      0, 0, 20,
    ]);
    const moldBad = imperfectSimulatedMesh('mold', partingVerts, 'poorly_handmade', 1, { partingZMm: 10 });
    expect(Math.abs(moldBad.positions[0] - moldBad.positions[3])).toBeLessThan(0.001);
    expect(Math.abs(moldBad.positions[1] - moldBad.positions[4])).toBeLessThan(0.001);

    const boxVerts = new Float32Array([
      -10, -10, 0,  10, -10, 0,  10, 10, 0,  -10, 10, 0,
      -10, -10, 20, 10, -10, 20, 10, 10, 20, -10, 10, 20,
    ]);
    expect(imperfectSimulatedMesh('cast', boxVerts, 'off', 1).positions).toBe(boxVerts);
    for (const kind of ['mold', 'cast', 'timber', 'tube', 'sheet'] as const) {
      const res = imperfectSimulatedMesh(kind, boxVerts, 'poorly_handmade', 1);
      expect(res.positions).not.toBe(boxVerts);
      expect(Array.from(res.positions)).not.toEqual(Array.from(boxVerts));
      expect(res.notes.length).toBe(1);
    }
  });

  it('audit regressions: disconnected static tables stay fixed and split member halves do not shear at mid-span', () => {
    // Disconnected bridge abutment tables must NOT become free bodies
    const preparedBridge = prepareScene({ ...spaghettiBridgePreset, badlyMade: 'poorly_handmade', badlyMadeSeed: 1 });
    const leftTable = preparedBridge.nodes.find((n) => n.id === 'table_left');
    const rightTable = preparedBridge.nodes.find((n) => n.id === 'table_right');
    expect(leftTable?.joints?.length ?? 0).toBe(0);
    expect(rightTable?.joints?.length ?? 0).toBe(0);

    // Split member halves (id and id~2) must share exact pos & quat after imperfection
    const preparedTowers = prepareScene({ ...spaghettiTowersPreset, badlyMade: 'poorly_handmade', badlyMadeSeed: 1 });
    const byId = new Map(preparedTowers.nodes.map((n) => [n.id, n]));
    let checkedHalves = 0;
    for (const node of preparedTowers.nodes) {
      const half = byId.get(`${node.id}~2`);
      if (!half) continue;
      checkedHalves++;
      expect(half.pos).toEqual(node.pos);
      expect(half.quat).toEqual(node.quat);
    }
    expect(checkedHalves).toBeGreaterThan(10);

    // Oval Curve Track: banked curve track & curbs stay fixed (do not explode) on Sloppy
    const xmlOval = compileToMJCF({ ...ovalTrackPreset, badlyMade: 'sloppy', badlyMadeSeed: 1 });
    const mOval = mj.MjModel.from_xml_string(xmlOval);
    const dOval = new mj.MjData(mOval);
    const trackId = mj.mj_name2id(mOval, mj.mjtObj.mjOBJ_BODY.value, 'oval_track');
    const marbleId = mj.mj_name2id(mOval, mj.mjtObj.mjOBJ_BODY.value, 'marble');
    expect(mOval.body_dofnum[trackId]).toBe(0);
    stepWithShake(mOval, dOval, 'off', 0.5);
    const mx = dOval.xpos[marbleId * 3], my = dOval.xpos[marbleId * 3 + 1], mz = dOval.xpos[marbleId * 3 + 2];
    expect(Number.isFinite(mx) && Number.isFinite(my) && Number.isFinite(mz)).toBe(true);
    expect(Math.hypot(mx, my, mz)).toBeLessThan(3.0);
    dOval.delete(); mOval.delete();
  });
});
