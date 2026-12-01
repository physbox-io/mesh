import { beforeAll, describe, expect, it } from 'vitest';
import loadMujoco from '@mujoco/mujoco';
import { PRESETS } from '../src/presets/presetScenes';
import { compileToMJCF } from '../src/utils/mjcf';

/* eslint-disable @typescript-eslint/no-explicit-any */
let mj: any;

beforeAll(async () => {
  mj = await loadMujoco();
}, 30000);

describe('Build Quality sweep across all presets', () => {
  it('compiles and steps every preset under sloppy and poorly_handmade without exploding or diverging', () => {
    const failures: string[] = [];
    const entries = Object.entries(PRESETS);

    for (const [key, preset] of entries) {
      // Skip cloth-only / huge-mesh-only checks? No — compile and step EVERY preset!
      for (const level of ['sloppy', 'poorly_handmade'] as const) {
        let model: any = null;
        let data: any = null;
        try {
          const xml = compileToMJCF({ ...preset.scene, badlyMade: level, badlyMadeSeed: 1 });
          model = mj.MjModel.from_xml_string(xml);
          data = new mj.MjData(model);
          mj.mj_forward(model, data);

          const startPos = Float64Array.from(data.xpos);
          const nbody = model.nbody;
          const steps = 200; // 0.20 s
          let maxSpeed = 0;
          let maxDisp = 0;
          let worstDispBody = '';
          let worstSpeedBody = '';
          let diverged = false;

          for (let s = 0; s < steps; s++) {
            const prevTime = data.time;
            mj.mj_step(model, data);
            if (data.time <= prevTime) {
              diverged = true;
              break;
            }
            const qvel = data.qvel;
            for (let i = 0; i < model.nv; i++) {
              if (!Number.isFinite(qvel[i])) {
                diverged = true;
                break;
              }
            }
            if (diverged) break;
          }

          if (diverged) {
            failures.push(`${key} [${level}]: DIVERGED / auto-reset`);
            continue;
          }

          for (let b = 1; b < nbody; b++) {
            const dx = data.xpos[b * 3] - startPos[b * 3];
            const dy = data.xpos[b * 3 + 1] - startPos[b * 3 + 1];
            const dz = data.xpos[b * 3 + 2] - startPos[b * 3 + 2];
            const disp = Math.hypot(dx, dy, dz);
            const vx = data.cvel[b * 6 + 3], vy = data.cvel[b * 6 + 4], vz = data.cvel[b * 6 + 5];
            const spd = Math.hypot(vx, vy, vz);
            const name = mj.mj_id2name(model, mj.mjtObj.mjOBJ_BODY.value, b) || `body_${b}`;
            if (disp > maxDisp) {
              maxDisp = disp;
              worstDispBody = name;
            }
            if (spd > maxSpeed) {
              maxSpeed = spd;
              worstSpeedBody = name;
            }
          }

          // In 0.20 s of free fall, gravity moves a body 0.5*9.81*0.04 = 0.20 m.
          // Anything flying > 2.5 m (or > 6 m with initialVelocity) in 0.2 s is an explosion.
          const hasFastInitVel = JSON.stringify(preset.scene.nodes).includes('initialVelocity');
          const dispLimit = hasFastInitVel ? 6 : 2.5;
          if (maxDisp > dispLimit) {
            failures.push(
              `${key} [${level}]: EXPLODED (disp=${worstDispBody}:${maxDisp.toFixed(2)}m, speed=${worstSpeedBody}:${maxSpeed.toFixed(1)}m/s)`
            );
          }
        } catch (err) {
          failures.push(`${key} [${level}]: ERROR ${String((err as Error)?.message || err).slice(0, 120)}`);
        } finally {
          data?.delete();
          model?.delete();
        }
      }
    }

    if (failures.length > 0) {
      console.error('Preset sweep failures:\n' + failures.join('\n'));
    }
    expect(failures).toEqual([]);
  }, 180000);
});
