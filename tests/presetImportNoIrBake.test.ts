import { describe, expect, it } from 'vitest';
import { PRESETS } from '../src/presets/presetScenes';
import {
  getAcousticsIrBakeStatus,
  hasPendingAcousticsIrBakes,
} from '../src/utils/acoustics/fdtdBodyIrGpu';
import { tetFemJobsPending } from '../src/utils/tetFemWorkerClient';
import { tuneStringToPitch } from '../src/utils/stringAcoustics';
import { useSoundStore } from '../src/store/soundStore';
import { hasPendingAcousticBakes, prewarmSceneAcousticIRs } from '../src/store/physicsEngine';

describe('Preset catalog module import triggers zero acoustic IR bakes', () => {
  it('importing PRESETS (including grand_piano) never starts or completes an IR bake or Tet-FEM job', () => {
    expect(PRESETS.grand_piano).toBeDefined();
    expect(PRESETS.grand_piano.scene.nodes.length).toBeGreaterThan(0);

    const status = getAcousticsIrBakeStatus();
    expect(status.bakingCount).toBe(0);
    expect(status.completedCount).toBe(0);
    expect(status.activeBodyLabel).toBeNull();
    expect(status.lastBodyLabel).toBeNull();
    expect(hasPendingAcousticsIrBakes()).toBe(false);
    expect(tetFemJobsPending()).toBe(0);
  });

  it('first-time user pendulum preset starts with sound off and triggers zero IR bakes on prewarm', () => {
    expect(useSoundStore.getState().soundEnabled).toBe(false);
    expect(PRESETS.pendulum.sound).not.toBe(true);

    prewarmSceneAcousticIRs(PRESETS.pendulum.scene.nodes, true);

    const status = getAcousticsIrBakeStatus();
    expect(status.bakingCount).toBe(0);
    expect(status.completedCount).toBe(0);
    expect(status.activeBodyLabel).toBeNull();
    expect(hasPendingAcousticBakes()).toBe(false);
  });

  it('tuneStringToPitch with a coupled soundbox resolves span without triggering an IR bake', () => {
    const soundbox = PRESETS.grand_piano.scene.nodes.find((n) => n.id === 'grand_piano_soundbox')!;
    const stringNode = (soundbox.children ?? []).find((c) => !!c.acousticString)!;
    const before = getAcousticsIrBakeStatus();

    const tuned = tuneStringToPitch(stringNode, 440, [soundbox]);
    expect(tuned.tunedPitchHz).toBeCloseTo(440, 2);
    expect(tuned.acousticString?.tensionN).toBeGreaterThan(10);

    const after = getAcousticsIrBakeStatus();
    expect(after.bakingCount).toBe(0);
    expect(after.completedCount).toBe(before.completedCount);
    expect(after.activeBodyLabel).toBeNull();
    expect(hasPendingAcousticsIrBakes()).toBe(false);
  });
});
