import { describe, expect, it } from 'vitest';
import { PRESETS } from '../src/presets/presetScenes';
import {
  MESHVST_SCHEMA_ID,
  MESHVST_SCHEMA_VERSION,
  buildMeshVstPreset,
  discoverVstCandidates,
  encodeBodyIrToBase64,
  pickDefaultVstCandidate,
} from '../src/utils/vstExporter';

function decodeF32Base64(b64: string): Float32Array {
  const buf = Buffer.from(b64, 'base64');
  expect(buf.byteLength % 4).toBe(0);
  const out = new Float32Array(buf.byteLength / 4);
  for (let i = 0; i < out.length; i++) {
    out[i] = buf.readFloatLE(i * 4);
  }
  return out;
}

describe('vstExporter (.meshvst v3)', () => {
  it('encodes and decodes little-endian Float32 body IR payloads with clamping', () => {
    const samples = new Float32Array([0, 0.5, -0.75, 4.2, -9.0, Number.NaN, 0.125]);
    const b64 = encodeBodyIrToBase64(samples);
    const decoded = decodeF32Base64(b64);
    expect(decoded.length).toBe(samples.length);
    expect(decoded[0]).toBeCloseTo(0, 6);
    expect(decoded[1]).toBeCloseTo(0.5, 6);
    expect(decoded[2]).toBeCloseTo(-0.75, 6);
    expect(decoded[3]).toBeCloseTo(2.0, 6);
    expect(decoded[4]).toBeCloseTo(-2.0, 6);
    expect(decoded[5]).toBe(0);
    expect(decoded[6]).toBeCloseTo(0.125, 6);
  });

  it('exports wind bore instruments (clarinet reed & brass horn) from wind_instruments', () => {
    const scene = PRESETS.wind_instruments.scene;
    const candidates = discoverVstCandidates(scene);
    const windCandidates = candidates.filter((c) => c.kind === 'wind_bore');
    expect(windCandidates.length).toBeGreaterThanOrEqual(2);

    for (const cand of windCandidates) {
      const res = buildMeshVstPreset(scene, {
        nodeId: cand.nodeId,
        previewPngBase64: 'data:image/png;base64,iVBORw0KGgo=',
      });
      expect(res.preset.version).toBe(MESHVST_SCHEMA_VERSION);
      expect(res.preset.meta.schema).toBe(MESHVST_SCHEMA_ID);
      expect(res.preset.instrument_kind).toBe('wind_bore');
      expect(res.preset.preview_png_base64).toBe('iVBORw0KGgo=');
      expect(res.preset.wind).not.toBeNull();
      const w = res.preset.wind!;
      expect(w.length_m).toBeGreaterThan(0.05);
      expect(w.bell_cutoff_hz).toBeGreaterThan(80);
      expect(w.resonant_modes_hz.length).toBeGreaterThan(0);
      expect(w.profile_radii_m.length).toBe(36);
      expect(res.preset.voicing.vibrato_rate_hz).toBeGreaterThan(0);
      expect(res.preset.voicing.breath_smoothing_ms).toBeGreaterThan(0);
      if (w.exciter === 'reed') {
        expect(res.preset.voicing.reed_stiffness).toBeGreaterThan(0);
      }
      expect(res.filename.endsWith('.meshvst')).toBe(true);
      expect(() => JSON.parse(res.json)).not.toThrow();
    }
  });

  it('exports non-tubular ceramic_ocarina with reflection IR when computed', () => {
    const scene = PRESETS.ceramic_ocarina.scene;
    const res = buildMeshVstPreset(scene);
    expect(res.preset.instrument_kind).toBe('wind_bore');
    expect(res.preset.wind).not.toBeNull();
    expect(res.preset.wind!.exciter).toBe('flute_jet');
    expect(res.preset.wind!.resonant_modes_hz.length).toBeGreaterThan(0);
    if (res.preset.wind!.bore_mode === 'reflection') {
      expect(res.preset.wind!.reflection_ir_f32_base64).toBeTruthy();
      expect(res.preset.wind!.reflection_ir_taps).toBeGreaterThanOrEqual(16);
      const ir = decodeF32Base64(res.preset.wind!.reflection_ir_f32_base64!);
      expect(ir.length).toBe(res.preset.wind!.reflection_ir_taps);
    }
  });

  it('exports bowed_cello with Schelleng parameters, soundbox, bridge admittance, string bank, and 3D body IR', () => {
    const scene = PRESETS.bowed_cello.scene;
    const best = pickDefaultVstCandidate(scene);
    expect(best?.kind).toBe('bowed_string');

    const res = buildMeshVstPreset(scene);
    expect(res.preset.instrument_kind).toBe('bowed_string');
    expect(res.preset.bowed).not.toBeNull();
    const b = res.preset.bowed!;
    expect(b.open_fundamental_hz).toBeGreaterThan(40);
    expect(b.wave_impedance_z0).toBeGreaterThan(0.01);
    expect(b.soundbox).not.toBeNull();
    expect(b.soundbox!.has_hollow_cavity).toBe(true);
    expect(res.preset.string_bank.length).toBeGreaterThanOrEqual(4);
    expect(res.preset.body_ir).not.toBeNull();
    expect(res.preset.body_ir!.sample_rate).toBe(48_000);
    expect(res.preset.body_ir!.tap_count).toBeGreaterThanOrEqual(16);
    const decodedIr = decodeF32Base64(res.preset.body_ir!.f32_base64);
    expect(decodedIr.length).toBe(res.preset.body_ir!.tap_count);
    expect(res.preset.bridge_admittance).not.toBeNull();
    expect(res.preset.bridge_admittance!.modes.length).toBeGreaterThan(0);
    expect(res.preset.voicing.vibrato_rate_hz).toBeGreaterThan(0);
    expect(res.preset.voicing.vibrato_depth_cents).toBeGreaterThanOrEqual(0);
    expect(res.preset.voicing.sympathetic_resonance).toBeGreaterThanOrEqual(0);
  });

  it('exports grand_piano with hammered string waveguide, felt voicing, and full multi-string bank', () => {
    const scene = PRESETS.grand_piano.scene;
    const res = buildMeshVstPreset(scene);
    expect(res.preset.instrument_kind).toBe('plucked_string');
    expect(res.preset.string).not.toBeNull();
    expect(res.preset.modal).not.toBeNull();
    expect(res.preset.string_bank.length).toBeGreaterThanOrEqual(12);
    expect(res.preset.voicing.felt_hardness).toBeDefined();
    expect(res.preset.voicing.soundboard_bloom_ms).toBeDefined();
    expect(res.preset.voicing.unison_detune_cents).toBeDefined();
    expect(res.preset.voicing.sympathetic_resonance).toBeDefined();
    expect(res.preset.body_ir).not.toBeNull();
  });

  it('exports soundbox_lyre and concert_guitar as plucked strings with soundboxes', () => {
    for (const key of ['soundbox_lyre', 'concert_guitar'] as const) {
      const res = buildMeshVstPreset(PRESETS[key].scene);
      expect(res.preset.instrument_kind).toBe('plucked_string');
      expect(res.preset.string).not.toBeNull();
      expect(res.preset.string!.fundamental_hz).toBeGreaterThan(50);
      expect(res.preset.string!.soundbox).not.toBeNull();
      expect(res.preset.modal).not.toBeNull();
      expect(res.preset.modal!.is_pluck).toBe(true);
      expect(res.preset.modal!.modes.length).toBeGreaterThan(2);
    }
  });

  it('exports marimba_cascade and tuning_fork_c4 as modal_percussion', () => {
    for (const key of ['marimba_cascade', 'tuning_fork_c4'] as const) {
      const res = buildMeshVstPreset(PRESETS[key].scene);
      expect(res.preset.instrument_kind).toBe('modal_percussion');
      expect(res.preset.modal).not.toBeNull();
      expect(res.preset.modal!.fundamental_hz).toBeGreaterThan(50);
      expect(res.preset.modal!.modes.length).toBeGreaterThan(0);
    }
  });

  it('exports percussion_kit membrane drums with dedicated Bessel membrane physics', () => {
    const scene = PRESETS.percussion_kit.scene;
    const candidates = discoverVstCandidates(scene);
    const drumCand = candidates.find((c) => c.subtitle.includes('Membrane'));
    expect(drumCand).toBeDefined();

    const res = buildMeshVstPreset(scene, { nodeId: drumCand!.nodeId });
    expect(res.preset.instrument_kind).toBe('modal_percussion');
    expect(res.preset.membrane).not.toBeNull();
    expect(res.preset.membrane!.mode_ratios.length).toBeGreaterThan(2);
    expect(res.preset.membrane!.snare_strainer_tension).toBeGreaterThanOrEqual(0);
    expect(res.preset.membrane!.rimshot_sensitivity).toBeGreaterThan(0);
    expect(res.preset.voicing.snare_strainer_tension).toBeDefined();
    expect(res.preset.voicing.rimshot_sensitivity).toBeDefined();
    expect(res.preset.meta.solver_features).toContain('bessel_membrane');
  });

  it('respects includeBodyIr=false and includeStringBank=false options', () => {
    const scene = PRESETS.bowed_cello.scene;
    const res = buildMeshVstPreset(scene, {
      includeBodyIr: false,
      includeStringBank: false,
      name: 'Custom Cello Test',
      description: 'Custom description',
    });
    expect(res.preset.name).toBe('Custom Cello Test');
    expect(res.preset.description).toBe('Custom description');
    expect(res.filename).toBe('custom_cello_test.meshvst');
    expect(res.preset.body_ir).toBeNull();
    expect(res.preset.string_bank).toEqual([]);
  });
});
