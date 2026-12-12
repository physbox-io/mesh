/**
 * `.meshvst` v3 exporter for PhysBox Acoustic VST (`physbox_vst`).
 *
 * Cleanly separates **3D-geometry-derived physical models** from **lumped
 * micro-material / boundary voicing controls** (`voicing`), while remaining
 * backwards-compatible with v2 field names (`wind`, `bowed`, `modal`, `string`,
 * `body_ir`, `preview_png_base64`).
 *
 * Extracts real physical parameters directly from Mesh's acoustic solvers:
 * - `windAcoustics.ts` (`extractBoreWaveguide`) -> `wind_bore` (1D KL + TMM + reflection IR + Burgers brassiness)
 * - `stringAcoustics.ts` (`solveBowedStringVoice`, `evaluateTautString`) -> `bowed_string` / `plucked_string` + `string_bank` + `bridge_admittance` + `pluck_waveguide`
 * - `membraneAcoustics.ts` (`evaluateTensionedMembrane`) -> `modal_percussion` + `membrane`
 * - `modalAudio.ts` (`estimateBodyModes`) -> `modal_percussion` + Legendre `mode_vectors` + 3D `tet_fem` + `nonlinear_plate`
 * - `solidAcoustics3D.ts` / `fdtdBodyIrGpu.ts` -> mono or stereo 48 kHz 3D FDTD `body_ir` (up to 24,000 taps)
 */

import type {
  MembraneMaterialId,
  MembraneShapeKind,
  SceneGraph,
  SceneNode,
  StringMaterialId,
  WindExciterKind,
} from '../types/scene';
import { extractBoreWaveguide, type BoreWaveguideModel } from './windAcoustics';
import {
  evaluateTautString,
  solveBowedStringVoice,
  type SoundboxResonance,
} from './stringAcoustics';
import { estimateBodyModes, type BodyModalProfile } from './modalAudio';
import { evaluateTensionedMembrane } from './membraneAcoustics';
import type { BridgeAdmittanceMode, BridgeAdmittanceProfile } from './acoustics/bridgeAdmittance';

export const MESHVST_SCHEMA_VERSION = 3;
export const MESHVST_SCHEMA_ID = 'meshvst/v3';
export const MESHVST_BODY_IR_SAMPLE_RATE = 48_000;
/** High-res WebGPU orthotropic stereo FDTD IR cap (500 ms @ 48 kHz). */
export const MESHVST_MAX_BODY_IR_TAPS = 24_000;

export type VstInstrumentKind =
  | 'wind_bore'
  | 'bowed_string'
  | 'plucked_string'
  | 'modal_percussion';

export type VstWindExciter = 'reed' | 'brass_lip' | 'flute_jet';
export type VstBoreShape = 'cylindrical' | 'conical' | 'flared_horn';
export type VstModalRegime = 'bar' | 'arched_bar' | 'tube' | 'plate' | 'block';

export type VstArticulationMode =
  | 'bow'
  | 'pluck'
  | 'mallet_strike'
  | 'sul_ponticello'
  | 'sul_tasto'
  | 'wind_normal'
  | 'wind_soft'
  | 'wind_overblow'
  | 'wind_muted'
  | 'perc_mallet'
  | 'perc_hard_stick'
  | 'perc_choke'
  | 'chime_run_up'
  | 'chime_run_down'
  | 'rim_rub'
  | 'drum_center'
  | 'drum_edge'
  | 'drum_rimshot';

export interface MeshVstKeyswitch {
  midi_note: number;
  mode: VstArticulationMode;
  momentary?: boolean;
}

export interface MeshVstMeta {
  schema: string;
  exported_at: string;
  exporter: string;
  scene_name: string;
  node_count: number;
  solver_features: string[];
}

export interface MeshVstImpedanceGrid {
  f_min: number;
  f_step: number;
  mag_norm: number[];
}

export interface MeshVstTonehole {
  cell_index: number;
  axial_fraction: number;
  radius_mm: number;
  shunt_coeff: number;
  open_amount: number;
  key_joint_name: string | null;
  from_geometry: boolean;
}

export interface MeshVstWindBore {
  exciter: VstWindExciter;
  /** Exact Mesh exciter kind (preserves `flap_valve` alongside v2-compatible `exciter`). */
  native_exciter: WindExciterKind;
  bore_shape: VstBoreShape;
  bore_mode: 'kl_ladder' | 'reflection';
  non_tubular_kind: 'globular_cavity' | 'branched_horn' | 'sculpted_chamber' | null;
  length_m: number;
  mouth_radius_m: number;
  bell_radius_m: number;
  bell_cutoff_hz: number;
  mute_factor: number;
  breach_factor: number;
  cell_count: number;
  exact_cells: number;
  junction_k: number[];
  profile_radii_m: number[];
  resonant_modes_hz: number[];
  mode_impedance_peaks: number[];
  impedance_grid: MeshVstImpedanceGrid | null;
  /** Causal reflection impulse response r[n] (little-endian f32 base64) for non-tubular 3D cavities. */
  reflection_ir_f32_base64: string | null;
  reflection_ir_taps: number;
  characteristic_impedance_z0: number | null;
  /** Hirschberg / Gilbert / Myers geometric brassiness B in [0..1] for Burgers weak-shock steepening. */
  brassiness: number;
  tonehole_cutoff_hz: number | null;
  reed_formant_q: number | null;
  shunt_rad_scale: number | null;
  reed_cutoff_hz: number | null;
  reed_air_scale: number | null;
  mouthpiece_cup_hz: number | null;
  lip_q: number | null;
  labium_length_m: number | null;
  toneholes: MeshVstTonehole[];
  default_breath_kpa: number;
  default_embouchure_hz: number;
}

export interface MeshVstSoundbox {
  has_hollow_cavity: boolean;
  cavity_volume_litres: number;
  port_count: number;
  port_radius_mm: number | null;
  port_length_mm: number | null;
  top_plate_thickness_mm: number | null;
  helmholtz_hz: number | null;
  helmholtz_q: number;
  top_plate_hz: number;
  body_mode_hz: number;
  dipole_cancel_hz: number;
  dipole_cancel_db: number;
  bridge_hill_hz: number;
  bridge_hill_gain_db: number;
  radiation_gain: number;
}

export interface MeshVstBridgeAdmittanceMode {
  freq_hz: number;
  q: number;
  admittance_gain: number;
  mobility_m_per_ns: number;
}

export interface MeshVstBridgeAdmittance {
  body_id: string;
  signature: string;
  base_mobility_m_per_ns: number;
  modes: MeshVstBridgeAdmittanceMode[];
}

export interface MeshVstStringBankEntry {
  node_id: string;
  name: string;
  midi_note: number;
  fundamental_hz: number;
  material: StringMaterialId;
  length_m: number;
  diameter_mm: number;
  tension_n: number;
  inharmonicity_b: number;
  wave_impedance_z0: number;
}

export interface MeshVstBowedString {
  material: StringMaterialId;
  length_m: number;
  diameter_mm: number;
  tension_n: number;
  open_fundamental_hz: number;
  wave_impedance_z0: number;
  inharmonicity_b: number;
  intrinsic_q: number;
  brightness: number;
  default_bow_velocity_mps: number;
  default_bow_force_n: number;
  bow_beta: number;
  bow_ribbon_width_m: number;
  soundbox: MeshVstSoundbox | null;
}

export interface MeshVstAcousticMaterial {
  label: string;
  density: number;
  modulus_gpa: number;
  quality_q: number;
  brightness: number;
}

export interface MeshVstModalVoice {
  freq_hz: number;
  gain: number;
  decay_sec: number;
  fixed_body_mode?: boolean;
}

export interface MeshVstTetFemMode {
  freq_hz: number;
  q: number;
  radiation_efficiency: number;
  decay_sec: number;
  normal_energy_ratio: number;
}

export interface MeshVstTetFem {
  node_count: number;
  tet_count: number;
  mode_count: number;
  modes: MeshVstTetFemMode[];
}

export interface MeshVstMembrane {
  material: MembraneMaterialId;
  shape: MembraneShapeKind;
  radius_m: number;
  span_x_m: number;
  span_y_m: number;
  thickness_m: number;
  tension_n_per_m: number;
  areal_density_kg_m2: number;
  wave_speed_mps: number;
  mode_ratios: number[];
  has_shell_cavity: boolean;
  is_closed_kettle: boolean;
  shell_volume_litres: number;
  shell_helmholtz_hz: number | null;
  snare_strainer_tension: number;
  rimshot_sensitivity: number;
  pitch_glide: {
    semitones: number;
    decay_sec: number;
  };
  snare_rattle: {
    gain: number;
    decay_sec: number;
    mod_hz: number;
    bandpass_hz: number;
    highshelf_hz: number;
  } | null;
}

export interface MeshVstNonlinearPlate {
  crash_sensitivity: number;
  bloom_delay_ms: number;
  pitch_glide_cents: number;
  shimmer_mix: number;
  arch_ratio: number;
  wash_decay_sec: number;
  sizzle_decay_sec: number;
  air_rolloff_hz: number;
  stick_attack_gain: number;
  bronze_damping: number;
}

export interface MeshVstRimSingingMode {
  n: number;
  freq_hz: number;
  modal_mass_kg: number;
  quality_q: number;
  gain: number;
}

export interface MeshVstRimSinging {
  rim_radius_m: number;
  default_normal_force_n: number;
  default_slip_speed_mps: number;
  mu_friction: number;
  roughness: number;
  doublet_split_frac: number;
  modes: MeshVstRimSingingMode[];
}

export interface MeshVstModalBody {
  fundamental_hz: number;
  overtone_ratio: number;
  regime: VstModalRegime;
  material: MeshVstAcousticMaterial;
  contact_duration_sec: number;
  is_pluck: boolean;
  inharmonicity_b: number;
  pluck_pos: number;
  strike_xi: number;
  radiating_width_m: number;
  mass_kg: number;
  raw_freqs_hz?: number[];
  raw_base_gains?: number[];
  raw_mode_qs?: number[];
  mode_vectors?: number[][];
  modes: MeshVstModalVoice[];
  soundbox: MeshVstSoundbox | null;
  tet_fem?: MeshVstTetFem | null;
}

export interface MeshVstPluckWaveguide {
  excitation_type: 'pluck' | 'hammer';
  pitch_hz: number;
  pluck_pos: number;
  polarization_angle_deg: number;
  inharmonicity_b: number;
  intrinsic_q: number;
  material_brightness: number;
  bridge_coupling: number;
  wave_impedance_z0: number;
  pitch_droop_frac: number;
  pitch_droop_scale: number;
  action_height_mm: number;
  pick_width_frac: number;
  radiation_gain: number;
  unison_detune_cents: number;
  sympathetic_resonance: number;
  hammer_contact_sec: number | null;
  felt_hardness: number | null;
  felt_hysteresis: number | null;
  soundboard_bloom_ms: number | null;
  hammer_knock_gain: number | null;
}

export interface MeshVstPluckedString {
  material: StringMaterialId;
  length_m: number;
  diameter_mm: number;
  tension_n: number;
  inharmonicity_b: number;
  pluck_pos: number;
  fundamental_hz: number;
  soundbox: MeshVstSoundbox | null;
  waveguide?: MeshVstPluckWaveguide | null;
}

export interface MeshVstBodyIr {
  sample_rate: number;
  channels: 1 | 2;
  tap_count: number;
  radiation_gain: number;
  signature: string;
  /** Left / mono channel impulse response (little-endian Float32 base64). */
  f32_base64: string;
  /** Optional right channel impulse response for stereo WebGPU orthotropic FDTD IRs. */
  right_f32_base64?: string | null;
}

/**
 * Lumped micro-material & boundary voicing defaults, explicitly separated from
 * 3D-geometry-derived physics so DAWs/VSTs expose them as automatable parameters.
 */
export interface MeshVstVoicing {
  soundboard_wet_mix: number;
  inharmonicity_scale: number;
  // String / Piano voicing
  felt_hardness?: number;
  felt_hysteresis?: number;
  soundboard_bloom_ms?: number;
  hammer_knock_gain?: number;
  polarization_angle_deg?: number;
  action_height_mm?: number;
  pluck_pos?: number;
  unison_detune_cents?: number;
  sympathetic_resonance?: number;
  // Bowed string voicing
  bow_velocity_mps?: number;
  bow_force_n?: number;
  bow_beta?: number;
  vibrato_rate_hz?: number;
  vibrato_depth_cents?: number;
  // Wind voicing
  brass_shock_steepening?: number;
  breath_kpa?: number;
  embouchure_hz?: number;
  vibrato_depth?: number;
  reed_stiffness?: number;
  breath_smoothing_ms?: number;
  free_reed_bend_cents?: number;
  double_reed_nasality?: number;
  // Drum / Membrane voicing
  snare_strainer_tension?: number;
  rimshot_sensitivity?: number;
}

export interface MeshVstGestureEvent {
  time_sec: number;
  semitone_offset: number;
  velocity: number;
  pan: number;
  is_secondary?: boolean;
}

export interface MeshVstGesture {
  id: string;
  label: string;
  articulation: VstArticulationMode;
  duration_sec: number;
  events: MeshVstGestureEvent[];
}

export interface MeshVstSequencerStep {
  active: boolean;
  accent: boolean;
  volume: number;
  duration: number;
  pitch_semitones: number;
}

export interface MeshVstSequencer {
  enabled: boolean;
  tempo_sync: boolean;
  bpm: number;
  subdivision: '1/8' | '1/16' | '1/16T' | '1/32';
  shuffle: number;
  accent_boost: number;
  length: number;
  steps: MeshVstSequencerStep[];
}

export interface MeshVstPerformance {
  gestures?: MeshVstGesture[];
  sequencer?: MeshVstSequencer | null;
}

export interface MeshVstPreset {
  version: number;
  meta: MeshVstMeta;
  id: string;
  name: string;
  category: string;
  description: string;
  source_mesh_node: string | null;
  preview_png_base64: string | null;
  instrument_kind: VstInstrumentKind;
  wind: MeshVstWindBore | null;
  bowed: MeshVstBowedString | null;
  modal: MeshVstModalBody | null;
  string: MeshVstPluckedString | null;
  membrane: MeshVstMembrane | null;
  nonlinear_plate: MeshVstNonlinearPlate | null;
  rim_singing?: MeshVstRimSinging | null;
  /** Full multi-string bank when the scene contains multiple tuned strings (piano, guitar, lyre, cello). */
  string_bank: MeshVstStringBankEntry[];
  /** Two-way bridge driving-point admittance Y_b(w) for string <-> soundboard coupling. */
  bridge_admittance: MeshVstBridgeAdmittance | null;
  /** Simulated 48 kHz 3D Vibro-Acoustic Body Impulse Response (mono or stereo). */
  body_ir: MeshVstBodyIr | null;
  /** Lumped micro-material / boundary voicing defaults for VST parameter automation. */
  voicing: MeshVstVoicing;
  /** Default physical excitation mode on preset load (e.g. 'bow', 'pluck', 'mallet_strike'). */
  default_articulation?: VstArticulationMode;
  /** Default MIDI keyswitches (C0 = 24 base) for switching excitation modes in real time. */
  keyswitches?: MeshVstKeyswitch[];
  /** Optional physics-captured one-shot gestures (e.g. Mark Tree runs) and 16-step groove sequencer. */
  performance?: MeshVstPerformance | null;
  /** Searchable browser tags (e.g. 'bowed', 'piano', 'membrane', 'vk_plate'). */
  tags?: string[];
}

export interface VstExportCandidate {
  nodeId: string;
  nodeName: string;
  kind: VstInstrumentKind;
  kindLabel: string;
  isPrimaryInstrument: boolean;
  subtitle: string;
}

export interface ExportVstOptions {
  /** Target node id to export (defaults to best candidate / selected node). */
  nodeId?: string;
  /** Override preset display name. */
  name?: string;
  /** Override preset description. */
  description?: string;
  /** Optional `data:image/png;base64,...` or raw base64 PNG preview snapshot. */
  previewPngBase64?: string | null;
  /** Whether to include the 3D Vibro-Acoustic Body IR when available (default true). */
  includeBodyIr?: boolean;
  /** Whether to include all sibling tuned strings in `string_bank` (default true). */
  includeStringBank?: boolean;
}

export interface VstExportResult {
  preset: MeshVstPreset;
  json: string;
  filename: string;
  summary: {
    kindLabel: string;
    fundamentalHz: number;
    hasBodyIr: boolean;
    bodyIrTaps: number;
    bodyIrChannels: 0 | 1 | 2;
    hasPreviewPng: boolean;
    modeCount: number;
    stringBankCount: number;
    solverFeatures: string[];
    detailLines: string[];
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function finite(v: number | undefined | null, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function roundTo(v: number, decimals: number): number {
  const f = Math.pow(10, decimals);
  return Math.round(v * f) / f;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function hzToMidi(hz: number): number {
  if (!Number.isFinite(hz) || hz <= 0) return 60;
  return clamp(Math.round(69 + 12 * Math.log2(hz / 440)), 0, 127);
}

function slugifyId(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return slug || 'custom_mesh_preset';
}

function stripDataUrlPrefix(b64: string | null | undefined): string | null {
  if (!b64 || !b64.trim()) return null;
  const trimmed = b64.trim();
  const idx = trimmed.indexOf(';base64,');
  const raw = idx >= 0 ? trimmed.slice(idx + ';base64,'.length) : trimmed;
  return raw.trim() || null;
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Encodes a Float32Array impulse response into little-endian `f32_base64`. */
export function encodeBodyIrToBase64(
  samples: ArrayLike<number>,
  maxTaps = MESHVST_MAX_BODY_IR_TAPS,
): string {
  const len = Math.min(samples.length, maxTaps);
  const buf = new ArrayBuffer(len * 4);
  const view = new DataView(buf);
  for (let i = 0; i < len; i++) {
    const raw = samples[i];
    const clean = Number.isFinite(raw) ? clamp(raw, -2.0, 2.0) : 0;
    view.setFloat32(i * 4, clean, true);
  }
  return encodeBytesToBase64(new Uint8Array(buf));
}

function flattenNodes(nodes: SceneNode[]): SceneNode[] {
  const out: SceneNode[] = [];
  const walk = (list: SceneNode[]) => {
    for (const n of list) {
      out.push(n);
      if (n.children && n.children.length > 0) walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

function kindToCategory(kind: VstInstrumentKind): string {
  switch (kind) {
    case 'wind_bore':
      return 'Wind Bore (TMM)';
    case 'bowed_string':
      return 'Bowed String (3D Lutherie)';
    case 'plucked_string':
      return 'Plucked String';
    case 'modal_percussion':
      return 'Modal Percussion';
  }
}

const SKIP_BODY_RE =
  /(?:^|_|\s)(?:floor|ground|table|bench|stand|rack|frame|base|rail|support|mount|wall|cabinet|lid|pedal|mallet|striker|hammer|beater|pick|plectrum|piston|plunger|finger|key|pad|rod|cam|crank|motor|guide|sleeve|collar|post|peg|bridge|nut|saddle|pin|screw|bolt)(?:$|_|\s|\d)/i;

const MUSICAL_RESONATOR_RE =
  /(?:marimba|xylophone|vibraphone|glock|carillon|bell|chime|gong|cymbal|drum|timpani|snare|tom|kick|bar|fork|tuning|plate|kalimba|mbira|handpan|steelpan|singing|bowl|resonator|clave|woodblock|cowbell)/i;

function hasVisualOnlyGeoms(node: SceneNode): boolean {
  if (!node.geoms || node.geoms.length === 0) return true;
  return node.geoms.every((g) => g.role === 'visual' && !g.size && !g.vertices);
}

const BOW_NODE_RE = /(?:^|_|\s)(?:bow|horsehair|rosin)(?:$|_|\s|\d)/i;
const HAMMER_NODE_RE = /(?:^|_|\s)(?:hammer|felt_hammer)(?:$|_|\s|\d)/i;

function sceneHasBow(all: SceneNode[]): boolean {
  return all.some(
    (n) =>
      Boolean(n.acousticBow) ||
      BOW_NODE_RE.test(`${n.id} ${n.name || ''}`) ||
      (n.geoms ?? []).some((g) => BOW_NODE_RE.test(g.name || '')),
  );
}

function sceneHasHammers(all: SceneNode[]): boolean {
  return all.some(
    (n) =>
      HAMMER_NODE_RE.test(`${n.id} ${n.name || ''}`) ||
      (n.geoms ?? []).some((g) => HAMMER_NODE_RE.test(g.name || '')),
  );
}

/**
 * Discovers exportable acoustic instruments and resonant bodies in a scene,
 * sorted with explicit instruments first.
 */
export function discoverVstCandidates(scene: SceneGraph): VstExportCandidate[] {
  const all = flattenNodes(scene.nodes);
  const hasBow = sceneHasBow(all);
  const candidates: VstExportCandidate[] = [];

  for (const node of all) {
    if (node.windInstrument) {
      const exc = node.windInstrument.exciter;
      const excLabel =
        exc === 'reed'
          ? 'Single/Double Reed'
          : exc === 'flute_jet'
            ? 'Air-Jet Flute'
            : exc === 'flap_valve'
              ? 'Flap-Valve Horn'
              : 'Brass Lip-Reed';
      candidates.push({
        nodeId: node.id,
        nodeName: node.name || node.id,
        kind: 'wind_bore',
        kindLabel: kindToCategory('wind_bore'),
        isPrimaryInstrument: true,
        subtitle: excLabel,
      });
      continue;
    }

    if (node.acousticString) {
      const kind: VstInstrumentKind = hasBow ? 'bowed_string' : 'plucked_string';
      const mat = node.acousticString.material;
      const matLabel = mat.charAt(0).toUpperCase() + mat.slice(1);
      candidates.push({
        nodeId: node.id,
        nodeName: node.name || node.id,
        kind,
        kindLabel: kindToCategory(kind),
        isPrimaryInstrument: true,
        subtitle: `${matLabel} ${hasBow ? 'Bowed' : 'Plucked'} String`,
      });
      continue;
    }

    if (node.acousticMembrane) {
      candidates.push({
        nodeId: node.id,
        nodeName: node.name || node.id,
        kind: 'modal_percussion',
        kindLabel: kindToCategory('modal_percussion'),
        isPrimaryInstrument: true,
        subtitle: `Tensioned ${node.acousticMembrane.material} Membrane`,
      });
      continue;
    }

    if (node.acousticBow || node.resonatorTube || node.hardwarePart || node.simulation) {
      continue;
    }
    if (hasVisualOnlyGeoms(node)) continue;

    const label = `${node.name || ''} ${node.id}`;
    if (SKIP_BODY_RE.test(label) && !MUSICAL_RESONATOR_RE.test(label)) continue;

    const isMusical = MUSICAL_RESONATOR_RE.test(label) || Boolean(node.nonlinearPlate);
    candidates.push({
      nodeId: node.id,
      nodeName: node.name || node.id,
      kind: 'modal_percussion',
      kindLabel: kindToCategory('modal_percussion'),
      isPrimaryInstrument: isMusical,
      subtitle: node.nonlinearPlate
        ? 'Nonlinear Plate / Cymbal'
        : isMusical
          ? 'Resonant Percussion Body'
          : '3D Modal Solid Body',
    });
  }

  const kindRank: Record<VstInstrumentKind, number> = {
    wind_bore: 0,
    bowed_string: 1,
    plucked_string: 2,
    modal_percussion: 3,
  };
  candidates.sort((a, b) => {
    if (a.isPrimaryInstrument !== b.isPrimaryInstrument) {
      return a.isPrimaryInstrument ? -1 : 1;
    }
    return kindRank[a.kind] - kindRank[b.kind];
  });

  if (candidates.length === 0) {
    for (const node of all) {
      if (node.geoms && node.geoms.length > 0) {
        candidates.push({
          nodeId: node.id,
          nodeName: node.name || node.id,
          kind: 'modal_percussion',
          kindLabel: kindToCategory('modal_percussion'),
          isPrimaryInstrument: false,
          subtitle: '3D Modal Solid Body',
        });
      }
    }
  }

  return candidates;
}

/**
 * Picks the best default candidate for a scene, preferring `selectedNodeId` when
 * it matches a candidate (or is a soundbox hosting string candidates).
 */
export function pickDefaultVstCandidate(
  scene: SceneGraph,
  selectedNodeId?: string | null,
): VstExportCandidate | null {
  const candidates = discoverVstCandidates(scene);
  if (candidates.length === 0) return null;

  if (selectedNodeId) {
    const direct = candidates.find((c) => c.nodeId === selectedNodeId);
    if (direct) return direct;

    const all = flattenNodes(scene.nodes);
    const childString = all.find(
      (n) => n.acousticString?.resonatorNodeId === selectedNodeId,
    );
    if (childString) {
      const match = candidates.find((c) => c.nodeId === childString.id);
      if (match) return match;
    }
  }

  const firstKind = candidates[0].kind;
  if (firstKind === 'bowed_string' || firstKind === 'plucked_string') {
    const sameKind = candidates.filter((c) => c.kind === firstKind && c.isPrimaryInstrument);
    if (sameKind.length >= 3) {
      return sameKind[Math.floor(sameKind.length / 2)];
    }
  }

  return candidates[0];
}

// ---------------------------------------------------------------------------
// Shared Payload Builders
// ---------------------------------------------------------------------------

function buildSoundboxPreset(
  sb: SoundboxResonance | null | undefined,
  bridgeHillHz = 2150,
  bridgeHillGainDb = 0,
): MeshVstSoundbox | null {
  if (!sb) return null;
  return {
    has_hollow_cavity: Boolean(sb.hasHollowCavity),
    cavity_volume_litres: roundTo(Math.max(0, finite(sb.cavityVolumeLitres, 0)), 3),
    port_count: Math.max(0, Math.round(finite(sb.portCount, 0))),
    port_radius_mm: sb.portRadiusMm != null && Number.isFinite(sb.portRadiusMm) ? roundTo(sb.portRadiusMm, 2) : null,
    port_length_mm: sb.portLengthMm != null && Number.isFinite(sb.portLengthMm) ? roundTo(sb.portLengthMm, 2) : null,
    top_plate_thickness_mm:
      Number.isFinite(sb.topPlateThicknessMm) && sb.topPlateThicknessMm > 0
        ? roundTo(sb.topPlateThicknessMm, 2)
        : null,
    helmholtz_hz: sb.helmholtzHz != null && Number.isFinite(sb.helmholtzHz) ? roundTo(sb.helmholtzHz, 2) : null,
    helmholtz_q: roundTo(clamp(finite(sb.helmholtzQ, 10.5), 1.0, 60.0), 2),
    top_plate_hz: roundTo(Math.max(20, finite(sb.topPlateHz, 220)), 2),
    body_mode_hz: roundTo(Math.max(20, finite(sb.bodyModeHz, 340)), 2),
    dipole_cancel_hz: roundTo(Math.max(40, finite(sb.dipoleCancelHz, 800)), 2),
    dipole_cancel_db: roundTo(clamp(finite(sb.dipoleCancelDb, 0), 0, 24), 2),
    bridge_hill_hz: roundTo(clamp(finite(bridgeHillHz, 2150), 300, 6000), 1),
    bridge_hill_gain_db: roundTo(clamp(finite(bridgeHillGainDb, 0), 0, 14), 2),
    radiation_gain: roundTo(clamp(finite(sb.radiationGain, 1.0), 0.1, 4.0), 3),
  };
}

function buildBodyIrPayload(
  irLeft: Float32Array | null | undefined,
  irRight: Float32Array | null | undefined,
  radiationGain: number,
  signature: string,
): MeshVstBodyIr | null {
  if (!irLeft || irLeft.length < 16) return null;
  const tapCount = Math.min(irLeft.length, MESHVST_MAX_BODY_IR_TAPS);
  const hasRight = Boolean(irRight && irRight.length >= 16);
  return {
    sample_rate: MESHVST_BODY_IR_SAMPLE_RATE,
    channels: hasRight ? 2 : 1,
    tap_count: tapCount,
    radiation_gain: roundTo(clamp(finite(radiationGain, 1.0), 0.1, 4.0), 3),
    signature: signature || 'mesh_3d_fdtd_ir_v3',
    f32_base64: encodeBodyIrToBase64(irLeft, tapCount),
    ...(hasRight && irRight ? { right_f32_base64: encodeBodyIrToBase64(irRight, tapCount) } : {}),
  };
}

function buildBridgeAdmittancePayload(
  admittance: BridgeAdmittanceProfile | null | undefined,
  scaledModes: BridgeAdmittanceMode[] | undefined,
  bodyId: string | undefined,
): MeshVstBridgeAdmittance | null {
  const modes = scaledModes ?? admittance?.modes ?? [];
  if (modes.length === 0) return null;
  return {
    body_id: bodyId || admittance?.bodyId || 'soundbox',
    signature: admittance?.signature || 'bridge_admittance_v3',
    base_mobility_m_per_ns: roundTo(Math.max(0, finite(admittance?.baseMobilityMPerNs, 0)), 6),
    modes: modes.slice(0, 16).map((m) => ({
      freq_hz: roundTo(Math.max(20, finite(m.freqHz, 200)), 2),
      q: roundTo(clamp(finite(m.q, 10), 1, 80), 2),
      admittance_gain: roundTo(clamp(finite(m.admittanceGain, 0.02), 0, 0.25), 5),
      mobility_m_per_ns: roundTo(Math.max(0, finite(m.mobilityMPerNs, 0)), 6),
    })),
  };
}

function buildStringBank(
  allNodes: SceneNode[],
  targetNode: SceneNode,
): MeshVstStringBankEntry[] {
  const stringNodes = allNodes.filter((n) => Boolean(n.acousticString));
  if (stringNodes.length <= 1) return [];

  // Only include strings sharing the same resonator (or all strings if uncoupled).
  const targetRes = targetNode.acousticString?.resonatorNodeId;
  const relevant = targetRes
    ? stringNodes.filter((n) => n.acousticString?.resonatorNodeId === targetRes)
    : stringNodes;

  const entries: MeshVstStringBankEntry[] = [];
  for (const sNode of relevant.slice(0, 88)) {
    const spec = sNode.acousticString!;
    const ev = evaluateTautString(sNode, allNodes);
    if (!ev) continue;
    const f0 = Math.max(16, finite(ev.fundamentalHz, 220));
    entries.push({
      node_id: sNode.id,
      name: sNode.name || sNode.id,
      midi_note: hzToMidi(f0),
      fundamental_hz: roundTo(f0, 2),
      material: spec.material,
      length_m: roundTo(Math.max(0.04, finite(ev.lengthM, 0.5)), 4),
      diameter_mm: roundTo(Math.max(0.1, finite(spec.diameterMm, 0.6)), 3),
      tension_n: roundTo(Math.max(1.0, finite(spec.tensionN, 50)), 2),
      inharmonicity_b: roundTo(clamp(finite(ev.inharmonicityB, 0), 0, 0.05), 6),
      wave_impedance_z0: roundTo(Math.max(0.01, finite(ev.waveImpedanceZ0, 0.2)), 4),
    });
  }
  entries.sort((a, b) => a.fundamental_hz - b.fundamental_hz);
  return entries;
}

function reconstructProfileRadii(bore: BoreWaveguideModel, targetSamples = 36): number[] {
  const r0 = Math.max(0.001, finite(bore.mouthRadiusM, 0.008));
  const rEnd = Math.max(0.001, finite(bore.bellRadiusM, r0));
  const ks = bore.junctionK ?? [];
  if (ks.length === 0) {
    const out: number[] = [];
    for (let i = 0; i < targetSamples; i++) {
      const t = i / Math.max(1, targetSamples - 1);
      out.push(roundTo(r0 + (rEnd - r0) * t, 5));
    }
    return out;
  }

  const rawRadii: number[] = [r0];
  let area = Math.PI * r0 * r0;
  for (let i = 0; i < ks.length; i++) {
    const k = clamp(finite(ks[i], 0), -0.92, 0.92);
    area = Math.max(1e-7, (area * (1 - k)) / (1 + k));
    rawRadii.push(Math.sqrt(area / Math.PI));
  }
  const out: number[] = [];
  for (let i = 0; i < targetSamples; i++) {
    const pos = (i / Math.max(1, targetSamples - 1)) * (rawRadii.length - 1);
    const i0 = Math.floor(pos);
    const i1 = Math.min(rawRadii.length - 1, i0 + 1);
    const frac = pos - i0;
    const r = rawRadii[i0] * (1 - frac) + rawRadii[i1] * frac;
    out.push(roundTo(r, 5));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Per-Kind Builders
// ---------------------------------------------------------------------------

function buildWindPreset(
  node: SceneNode,
): {
  wind: MeshVstWindBore;
  voicing: MeshVstVoicing;
  fundamentalHz: number;
  solverFeatures: string[];
  autoDescription: string;
  detailLines: string[];
} {
  const bore = extractBoreWaveguide(node, undefined, MESHVST_BODY_IR_SAMPLE_RATE);
  if (!bore) {
    throw new Error(`Node "${node.name || node.id}" does not have a valid wind bore.`);
  }

  const isFlapValve = bore.exciter === 'flap_valve';
  const isFreeReed = bore.exciter === 'free_reed';
  const isDoubleReed = bore.exciter === 'double_reed';
  const vstExciter: VstWindExciter =
    bore.exciter === 'reed' || isFreeReed || isDoubleReed
      ? 'reed'
      : bore.exciter === 'flute_jet'
        ? 'flute_jet'
        : 'brass_lip';

  const modesHz = (bore.resonantModesHz ?? [])
    .filter((f) => Number.isFinite(f) && f > 15)
    .slice(0, 12)
    .map((f) => roundTo(f, 2));
  const mode0 = modesHz[0] ?? Math.max(55, roundTo(343 / Math.max(0.08, 4 * bore.lengthM), 2));
  if (modesHz.length === 0) modesHz.push(mode0);

  const peaks = (bore.modeImpedancePeaks ?? [])
    .slice(0, modesHz.length)
    .map((p) => roundTo(Math.max(0.1, finite(p, 10)), 3));

  const specBreath = finite(node.windInstrument?.breathKPa, vstExciter === 'flute_jet' ? 1.8 : 3.1);
  let defaultEmbouchureHz = finite(node.windInstrument?.embouchureHz, mode0);
  if (isFlapValve) {
    defaultEmbouchureHz = Math.min(defaultEmbouchureHz, Math.max(28, roundTo(mode0 * 0.42, 1)));
  }

  const lengthM = Math.max(0.02, finite(bore.lengthM, 0.5));
  const bellCutoffHz = Math.max(80, finite(bore.bellCutoffHz, 1800));
  const hasReflectionIr = Boolean(bore.reflectionIr && bore.reflectionIr.length >= 16);
  const reflectionTaps = hasReflectionIr ? Math.min(bore.reflectionIr!.length, 1024) : 0;
  const brassiness = roundTo(clamp(finite(bore.brassiness, 0), 0, 1), 4);

  const wind: MeshVstWindBore = {
    exciter: vstExciter,
    native_exciter: bore.exciter,
    bore_shape: bore.boreShape,
    bore_mode: bore.boreMode === 'reflection' ? 'reflection' : 'kl_ladder',
    non_tubular_kind: bore.nonTubularKind ?? null,
    length_m: roundTo(lengthM, 4),
    mouth_radius_m: roundTo(Math.max(0.001, finite(bore.mouthRadiusM, 0.0075)), 5),
    bell_radius_m: roundTo(Math.max(0.001, finite(bore.bellRadiusM, 0.025)), 5),
    bell_cutoff_hz: roundTo(bellCutoffHz, 1),
    mute_factor: roundTo(clamp(finite(bore.muteFactor, 0), 0, 1), 3),
    breach_factor: roundTo(clamp(finite(bore.breachFactor, 0), 0, 1), 3),
    cell_count: Math.max(4, Math.round(finite(bore.cellCount, 48))),
    exact_cells: roundTo(Math.max(4, finite(bore.exactCells, 48)), 4),
    junction_k: (bore.junctionK ?? []).map((k) => roundTo(clamp(finite(k, 0), -0.95, 0.95), 5)),
    profile_radii_m: reconstructProfileRadii(bore),
    resonant_modes_hz: modesHz,
    mode_impedance_peaks: peaks,
    impedance_grid: bore.impedanceGrid
      ? {
          f_min: roundTo(finite(bore.impedanceGrid.fMin, 50), 2),
          f_step: roundTo(Math.max(1, finite(bore.impedanceGrid.fStep, 5)), 2),
          mag_norm: bore.impedanceGrid.magNorm.map((m) => roundTo(clamp(finite(m, 0), 0, 100), 4)),
        }
      : null,
    reflection_ir_f32_base64: hasReflectionIr
      ? encodeBodyIrToBase64(bore.reflectionIr!, reflectionTaps)
      : null,
    reflection_ir_taps: reflectionTaps,
    characteristic_impedance_z0:
      bore.characteristicImpedanceZ0 != null && Number.isFinite(bore.characteristicImpedanceZ0)
        ? roundTo(bore.characteristicImpedanceZ0, 1)
        : null,
    brassiness,
    tonehole_cutoff_hz:
      bore.toneholeCutoffHz != null && Number.isFinite(bore.toneholeCutoffHz)
        ? roundTo(bore.toneholeCutoffHz, 1)
        : null,
    reed_formant_q:
      bore.reedFormantQ != null && Number.isFinite(bore.reedFormantQ)
        ? roundTo(bore.reedFormantQ, 3)
        : null,
    shunt_rad_scale:
      bore.shuntRadScale != null && Number.isFinite(bore.shuntRadScale)
        ? roundTo(bore.shuntRadScale, 4)
        : null,
    reed_cutoff_hz:
      bore.reedCutoffHz != null && Number.isFinite(bore.reedCutoffHz)
        ? roundTo(bore.reedCutoffHz, 1)
        : null,
    reed_air_scale:
      bore.reedAirScale != null && Number.isFinite(bore.reedAirScale)
        ? roundTo(bore.reedAirScale, 4)
        : null,
    mouthpiece_cup_hz:
      bore.mouthpieceCupHz != null && Number.isFinite(bore.mouthpieceCupHz)
        ? roundTo(bore.mouthpieceCupHz, 1)
        : null,
    lip_q: bore.lipQ != null && Number.isFinite(bore.lipQ) ? roundTo(bore.lipQ, 3) : null,
    labium_length_m:
      bore.labiumLengthM != null && Number.isFinite(bore.labiumLengthM)
        ? roundTo(bore.labiumLengthM, 5)
        : null,
    toneholes: (bore.toneholes ?? []).map((th) => ({
      cell_index: Math.max(1, Math.round(finite(th.cellIndex, 1))),
      axial_fraction: roundTo(clamp(finite(th.axialFraction, 0.5), 0.02, 0.98), 4),
      radius_mm: roundTo(Math.max(0.5, finite(th.radiusMm, 4.5)), 2),
      shunt_coeff: roundTo(clamp(finite(th.shuntCoeff, -0.65), -0.9, 0), 3),
      open_amount: roundTo(clamp(finite(th.openAmount, 0), 0, 1), 3),
      key_joint_name: th.keyJointName ?? null,
      from_geometry: Boolean(th.fromGeometry),
    })),
    default_breath_kpa: roundTo(clamp(specBreath, 0.3, 12.0), 2),
    default_embouchure_hz: roundTo(clamp(defaultEmbouchureHz, 24, 2400), 1),
  };

  const solverFeatures = ['tmm_bore', wind.bore_mode === 'reflection' ? 'reflection_ir' : 'kl_ladder'];
  if (brassiness > 0.01) solverFeatures.push('burgers_brass');
  if (wind.toneholes.length > 0) solverFeatures.push('keefe_toneholes');
  if (node.windInstrument?.slideJoint) solverFeatures.push('continuous_slide_bore');
  if (isFreeReed) solverFeatures.push('free_reed');
  if (isDoubleReed) solverFeatures.push('double_reed');

  const windSpec = node.windInstrument;
  const voicing: MeshVstVoicing = {
    soundboard_wet_mix: 0,
    inharmonicity_scale: 1.0,
    brass_shock_steepening: brassiness,
    breath_kpa: wind.default_breath_kpa,
    embouchure_hz: wind.default_embouchure_hz,
    vibrato_rate_hz: roundTo(clamp(finite(windSpec?.vibratoRateHz, 5.05), 0.5, 10), 2),
    vibrato_depth: roundTo(clamp(finite(windSpec?.vibratoDepth, 0.014), 0, 0.06), 4),
    breath_smoothing_ms: roundTo(clamp(finite(windSpec?.breathSmoothingMs, 14), 3, 60), 1),
    ...(bore.exciter === 'reed' || isDoubleReed
      ? { reed_stiffness: roundTo(clamp(finite(windSpec?.reedStiffness, 1.0), 0.5, 2.0), 3) }
      : {}),
    ...(isFreeReed
      ? { free_reed_bend_cents: roundTo(clamp(finite(windSpec?.freeReedBendCents, 120), 0, 300), 1) }
      : {}),
    ...(isDoubleReed
      ? { double_reed_nasality: roundTo(clamp(finite(windSpec?.doubleReedNasality, 1.0), 0.3, 2.0), 3) }
      : {}),
  };

  const fundamentalHz = isFlapValve || isFreeReed ? wind.default_embouchure_hz : mode0;
  const shapeLabel =
    wind.bore_mode === 'reflection'
      ? (wind.non_tubular_kind?.replace('_', ' ') ?? '3D cavity')
      : bore.boreShape === 'flared_horn'
        ? 'Flared horn'
        : bore.boreShape === 'conical'
          ? 'Conical'
          : 'Cylindrical';
  const excLabel = isFlapValve
    ? 'flap-valve'
    : isFreeReed
      ? 'free reed'
      : isDoubleReed
        ? 'double reed'
        : vstExciter === 'reed'
          ? 'reed'
          : vstExciter === 'flute_jet'
            ? 'air-jet flute'
            : 'brass lip-reed';

  const autoDescription = `${shapeLabel} ${excLabel} wind bore (${Math.round(lengthM * 1000)} mm length, ${wind.toneholes.length} tonehole${wind.toneholes.length === 1 ? '' : 's'}, f0 = ${roundTo(fundamentalHz, 1)} Hz) exported from Mesh 3D waveguide solver.`;
  const detailLines = [
    `Bore: ${shapeLabel}, ${Math.round(lengthM * 1000)} mm (${wind.bore_mode === 'reflection' ? `${reflectionTaps}-tap reflection IR` : `${wind.cell_count} KL cells`})`,
    `Exciter: ${excLabel}, bell cutoff ${Math.round(bellCutoffHz)} Hz${brassiness > 0.01 ? `, brassiness B = ${brassiness}` : ''}`,
    `Modes: ${modesHz.slice(0, 4).map((f) => `${Math.round(f)} Hz`).join(', ')}`,
    `Toneholes: ${wind.toneholes.length}`,
  ];

  return { wind, voicing, fundamentalHz, solverFeatures, autoDescription, detailLines };
}

function buildBowedStringPreset(
  node: SceneNode,
  allNodes: SceneNode[],
  includeBodyIr: boolean,
  includeStringBank: boolean,
): {
  bowed: MeshVstBowedString;
  stringBank: MeshVstStringBankEntry[];
  bridgeAdmittance: MeshVstBridgeAdmittance | null;
  bodyIr: MeshVstBodyIr | null;
  voicing: MeshVstVoicing;
  fundamentalHz: number;
  solverFeatures: string[];
  autoDescription: string;
  detailLines: string[];
} {
  const spec = node.acousticString;
  if (!spec) {
    throw new Error(`Node "${node.name || node.id}" does not have an acousticString spec.`);
  }

  const stringEval = evaluateTautString(node, allNodes);
  if (!stringEval) {
    throw new Error(`Node "${node.name || node.id}" could not be evaluated as a bowed string.`);
  }
  const bowBeta = 0.094;
  const defaultVel = 0.315;
  const bowRibbonWidthM = 0.009;
  const z0 = Math.max(0.02, finite(stringEval.waveImpedanceZ0, 0.35));
  const fMin = (0.042 * z0 * defaultVel) / (bowBeta * bowBeta);
  const fMax = (4.6 * z0 * defaultVel) / bowBeta;
  const defaultForce = clamp(Math.sqrt(fMin * fMax) * 0.45, fMin * 1.35, fMax * 0.6);

  const voice = solveBowedStringVoice({
    node,
    sceneNodes: allNodes,
    bowVelocityMps: defaultVel,
    bowForceN: defaultForce,
    bowBeta,
    bowRibbonWidthM,
  });

  const sb = buildSoundboxPreset(stringEval.soundbox, voice.bridgeHillHz, voice.bridgeHillGainDb);
  const openF0 = Math.max(16, finite(stringEval.fundamentalHz, voice.pitchHz || 146.83));
  const matBrightness =
    spec.material === 'steel'
      ? 0.82
      : spec.material === 'bronze'
        ? 0.72
        : spec.material === 'nylon'
          ? 0.46
          : 0.54;

  const bowed: MeshVstBowedString = {
    material: spec.material,
    length_m: roundTo(Math.max(0.05, finite(stringEval.lengthM, 0.64)), 4),
    diameter_mm: roundTo(Math.max(0.1, finite(spec.diameterMm, 1.0)), 3),
    tension_n: roundTo(Math.max(1.0, finite(spec.tensionN, 65)), 2),
    open_fundamental_hz: roundTo(openF0, 2),
    wave_impedance_z0: roundTo(Math.max(0.01, z0), 4),
    inharmonicity_b: roundTo(clamp(finite(stringEval.inharmonicityB, 0.00015), 0, 0.05), 6),
    intrinsic_q: roundTo(
      clamp(
        finite(
          stringEval.profile.pluckWaveguide?.intrinsicQ ?? stringEval.profile.material.qualityQ,
          1450,
        ),
        20,
        5000,
      ),
      1,
    ),
    brightness: matBrightness,
    default_bow_velocity_mps: roundTo(defaultVel, 3),
    default_bow_force_n: roundTo(defaultForce, 3),
    bow_beta: bowBeta,
    bow_ribbon_width_m: bowRibbonWidthM,
    soundbox: sb,
  };

  const bridgeAdmittance = buildBridgeAdmittancePayload(
    stringEval.bridgeAdmittance,
    stringEval.bridgeModes,
    stringEval.bridgeBodyId,
  );
  const stringBank = includeStringBank ? buildStringBank(allNodes, node) : [];

  const rawIrLeft = voice.bodyIr ?? stringEval.profile.bodyIr ?? null;
  const rawIrRight = voice.bodyIrRight ?? stringEval.profile.bodyIrRight ?? null;
  const irSig = voice.bodyIrSig || stringEval.profile.bodyIrSig || `${node.id}_bowed_ir_v3`;
  const radGain = stringEval.soundbox?.radiationGain ?? stringEval.profile.bodyIrGain ?? 1.0;
  const bodyIr = includeBodyIr ? buildBodyIrPayload(rawIrLeft, rawIrRight, radGain, irSig) : null;

  const solverFeatures = ['helmholtz_schelleng_bowed'];
  if (bridgeAdmittance) solverFeatures.push('bridge_admittance');
  if (bodyIr) solverFeatures.push(bodyIr.channels === 2 ? 'fdtd_stereo_ir' : 'fdtd_mono_ir');
  if (stringBank.length > 1) solverFeatures.push('multi_string_bank');

  const voicing: MeshVstVoicing = {
    soundboard_wet_mix: bodyIr ? 0.72 : 0.0,
    inharmonicity_scale: 1.0,
    bow_velocity_mps: bowed.default_bow_velocity_mps,
    bow_force_n: bowed.default_bow_force_n,
    bow_beta: bowed.bow_beta,
    sympathetic_resonance: roundTo(clamp(finite(spec.sympatheticResonance, 0.16), 0, 1), 3),
    vibrato_rate_hz: roundTo(clamp(finite(spec.vibratoRateHz, 5.22), 0.5, 10), 2),
    vibrato_depth_cents: roundTo(clamp(finite(spec.vibratoDepthCents, 12), 0, 40), 2),
  };

  const sbDesc = sb
    ? ` coupled to ${sb.cavity_volume_litres} L soundbox${sb.helmholtz_hz ? ` (f_H = ${sb.helmholtz_hz} Hz)` : ''}`
    : '';
  const autoDescription = `Bowed ${spec.material} string (${Math.round(bowed.length_m * 1000)} mm scale, ${bowed.tension_n} N, f0 = ${bowed.open_fundamental_hz} Hz)${sbDesc}, exported from Mesh 3D Helmholtz/Schelleng lutherie solver.`;

  const detailLines = [
    `String: ${spec.material}, ${Math.round(bowed.length_m * 1000)} mm, Ø${bowed.diameter_mm} mm, ${bowed.tension_n} N`,
    `Schelleng Z0: ${bowed.wave_impedance_z0} kg/s, F0 = ${bowed.open_fundamental_hz} Hz${stringBank.length > 1 ? ` (${stringBank.length}-string bank)` : ''}`,
    sb
      ? `Soundbox: ${sb.cavity_volume_litres} L, f_H = ${sb.helmholtz_hz ?? '—'} Hz, bridge hill ${Math.round(sb.bridge_hill_hz)} Hz`
      : 'Soundbox: uncoupled string',
    ...(bridgeAdmittance ? [`Bridge admittance: ${bridgeAdmittance.modes.length} two-way coupling modes`] : []),
  ];

  return {
    bowed,
    stringBank,
    bridgeAdmittance,
    bodyIr,
    voicing,
    fundamentalHz: openF0,
    solverFeatures,
    autoDescription,
    detailLines,
  };
}

function mapModalModes(
  profile: BodyModalProfile,
  fixedBodyFreqsHz?: number[],
): MeshVstModalVoice[] {
  const list = (profile.modes ?? [])
    .filter((m) => Number.isFinite(m.freqHz) && m.freqHz > 10 && Number.isFinite(m.gain) && m.gain > 0)
    .slice(0, 64)
    .map((m) => {
      const isFixed =
        fixedBodyFreqsHz?.some((f) => Number.isFinite(f) && Math.abs(m.freqHz - f) < 2.0) ?? false;
      return {
        freq_hz: roundTo(m.freqHz, 2),
        gain: roundTo(clamp(m.gain, 1e-4, 2.0), 4),
        decay_sec: roundTo(clamp(finite(m.decaySec, 0.4), 0.01, 20.0), 4),
        ...(isFixed ? { fixed_body_mode: true } : {}),
      };
    });
  if (list.length === 0) {
    list.push({
      freq_hz: roundTo(Math.max(20, finite(profile.fundamentalHz, 261.63)), 2),
      gain: 1.0,
      decay_sec: 0.6,
    });
  }
  return list;
}

function buildPluckedStringPreset(
  node: SceneNode,
  allNodes: SceneNode[],
  includeBodyIr: boolean,
  includeStringBank: boolean,
): {
  modal: MeshVstModalBody;
  stringPreset: MeshVstPluckedString;
  stringBank: MeshVstStringBankEntry[];
  bridgeAdmittance: MeshVstBridgeAdmittance | null;
  bodyIr: MeshVstBodyIr | null;
  voicing: MeshVstVoicing;
  fundamentalHz: number;
  solverFeatures: string[];
  autoDescription: string;
  detailLines: string[];
} {
  const spec = node.acousticString;
  if (!spec) {
    throw new Error(`Node "${node.name || node.id}" does not have an acousticString spec.`);
  }

  const ev = evaluateTautString(node, allNodes);
  if (!ev) {
    throw new Error(`Node "${node.name || node.id}" could not be evaluated as a taut string.`);
  }
  const f0 = Math.max(16, finite(ev.fundamentalHz, 261.63));
  const sb = buildSoundboxPreset(ev.soundbox, 1960, ev.soundbox ? 3.4 : 0);
  const fixedFreqs: number[] = [];
  if (ev.soundbox?.helmholtzHz) fixedFreqs.push(ev.soundbox.helmholtzHz);
  if (ev.soundbox?.topPlateHz) fixedFreqs.push(ev.soundbox.topPlateHz);
  const modes = mapModalModes(ev.profile, fixedFreqs);
  const pluckPos = roundTo(clamp(finite(spec.pluckPos, 0.2), 0.05, 0.5), 3);

  const wg = ev.profile.pluckWaveguide;
  const isHammered =
    wg?.excitationType === 'hammer' ||
    spec.feltHardness !== undefined ||
    spec.soundboardBloomMs !== undefined ||
    sceneHasHammers(allNodes);

  const waveguidePayload: MeshVstPluckWaveguide | null = wg
    ? {
        excitation_type: isHammered ? 'hammer' : 'pluck',
        pitch_hz: roundTo(Math.max(16, finite(wg.pitchHz, f0)), 2),
        pluck_pos: roundTo(clamp(finite(wg.pluckPos, pluckPos), 0.04, 0.5), 3),
        polarization_angle_deg: roundTo(
          clamp((finite(wg.polarizationAngleRad, 0.62) * 180) / Math.PI, 0, 90),
          2,
        ),
        inharmonicity_b: roundTo(clamp(finite(wg.inharmonicityB, ev.inharmonicityB), 0, 0.05), 6),
        intrinsic_q: roundTo(clamp(finite(wg.intrinsicQ, 900), 20, 5000), 1),
        material_brightness: roundTo(clamp(finite(wg.materialBrightness, 0.72), 0.05, 1.0), 3),
        bridge_coupling: roundTo(clamp(finite(wg.bridgeCoupling, 0.5), 0, 1.5), 3),
        wave_impedance_z0: roundTo(Math.max(0.01, finite(wg.waveImpedanceZ0, ev.waveImpedanceZ0)), 4),
        pitch_droop_frac: roundTo(clamp(finite(wg.pitchDroopFrac, 0), 0, 0.15), 5),
        pitch_droop_scale: roundTo(clamp(finite(wg.pitchDroopScale, 1.0), 0, 4.0), 3),
        action_height_mm: isHammered
          ? 20
          : roundTo(clamp(finite(wg.actionHeightMm, spec.actionHeightMm ?? 3.5), 0.2, 20), 2),
        pick_width_frac: roundTo(clamp(finite(wg.pickWidthFrac, 0.04), 0.005, 0.25), 4),
        radiation_gain: roundTo(clamp(finite(wg.radiationGain, 1.0), 0.1, 4.0), 3),
        unison_detune_cents: roundTo(
          clamp(finite(wg.unisonDetuneCents ?? spec.unisonDetuneCents, 2.4), 0, 15),
          2,
        ),
        sympathetic_resonance: roundTo(
          clamp(finite(wg.sympatheticResonance ?? spec.sympatheticResonance, 0.16), 0, 1),
          3,
        ),
        hammer_contact_sec:
          wg.hammerContactSec != null && Number.isFinite(wg.hammerContactSec)
            ? roundTo(wg.hammerContactSec, 6)
            : isHammered
              ? 0.002
              : null,
        felt_hardness:
          (wg.feltHardness ?? spec.feltHardness) != null || isHammered
            ? roundTo(clamp(finite(wg.feltHardness ?? spec.feltHardness, 1.0), 0.3, 2.2), 3)
            : null,
        felt_hysteresis:
          (wg.feltHysteresis ?? spec.feltHysteresis) != null || isHammered
            ? roundTo(clamp(finite(wg.feltHysteresis ?? spec.feltHysteresis, 0.0005), 0, 0.003), 6)
            : null,
        soundboard_bloom_ms:
          (wg.soundboardBloomMs ?? spec.soundboardBloomMs) != null || isHammered
            ? roundTo(clamp(finite(wg.soundboardBloomMs ?? spec.soundboardBloomMs, 20), 2, 45), 2)
            : null,
        hammer_knock_gain:
          (wg.hammerKnockGain ?? spec.hammerKnockGain) != null || isHammered
            ? roundTo(clamp(finite(wg.hammerKnockGain ?? spec.hammerKnockGain, 0.007), 0, 0.05), 4)
            : null,
      }
    : null;

  const modal: MeshVstModalBody = {
    fundamental_hz: roundTo(f0, 2),
    overtone_ratio: roundTo(Math.max(1.0, finite(ev.profile.overtoneRatio, 2.0)), 4),
    regime: ev.profile.regime || 'tube',
    material: {
      label: ev.profile.material.label || `${spec.material} string`,
      density: roundTo(Math.max(100, finite(ev.profile.material.density, 7850)), 1),
      modulus_gpa: roundTo(Math.max(0.1, finite(ev.profile.material.modulusGPa, 110)), 2),
      quality_q: roundTo(clamp(finite(ev.profile.material.qualityQ, 1100), 10, 5000), 1),
      brightness: roundTo(clamp(finite(ev.profile.material.brightness, 0.72), 0.05, 1.0), 3),
    },
    contact_duration_sec: roundTo(clamp(finite(ev.profile.contactDurationSec, 0.00075), 0.0001, 0.02), 6),
    is_pluck: true,
    inharmonicity_b: roundTo(clamp(finite(ev.inharmonicityB, 0), 0, 0.05), 6),
    pluck_pos: pluckPos,
    strike_xi: 0.0,
    radiating_width_m: roundTo(Math.max(0.002, finite(ev.profile.radiatingWidthM, 0.02)), 4),
    mass_kg: roundTo(Math.max(0.001, finite(ev.profile.massKg, 0.01)), 4),
    modes,
    soundbox: sb,
  };

  const stringPreset: MeshVstPluckedString = {
    material: spec.material,
    length_m: roundTo(Math.max(0.04, finite(ev.lengthM, 0.5)), 4),
    diameter_mm: roundTo(Math.max(0.1, finite(spec.diameterMm, 0.6)), 3),
    tension_n: roundTo(Math.max(1.0, finite(spec.tensionN, 50)), 2),
    inharmonicity_b: modal.inharmonicity_b,
    pluck_pos: pluckPos,
    fundamental_hz: modal.fundamental_hz,
    soundbox: sb,
    waveguide: waveguidePayload,
  };

  const bridgeAdmittance = buildBridgeAdmittancePayload(
    ev.bridgeAdmittance,
    ev.bridgeModes,
    ev.bridgeBodyId,
  );
  const stringBank = includeStringBank ? buildStringBank(allNodes, node) : [];

  const radGain = ev.soundbox?.radiationGain ?? ev.profile.bodyIrGain ?? 1.0;
  const bodyIr = includeBodyIr
    ? buildBodyIrPayload(
        ev.profile.bodyIr,
        ev.profile.bodyIrRight,
        radGain,
        ev.profile.bodyIrSig || `${node.id}_string_ir_v3`,
      )
    : null;

  const solverFeatures = ['mersenne_fletcher_string'];
  if (waveguidePayload) solverFeatures.push(isHammered ? 'felt_hammer_string_wg' : '2pol_string_wg');
  if (bridgeAdmittance) solverFeatures.push('bridge_admittance');
  if (bodyIr) solverFeatures.push(bodyIr.channels === 2 ? 'fdtd_stereo_ir' : 'fdtd_mono_ir');
  if (stringBank.length > 1) solverFeatures.push('multi_string_bank');

  const voicing: MeshVstVoicing = {
    soundboard_wet_mix: bodyIr ? 0.68 : 0.0,
    inharmonicity_scale: 1.0,
    pluck_pos: pluckPos,
    polarization_angle_deg: waveguidePayload?.polarization_angle_deg ?? spec.polarizationAngleDeg ?? 35.5,
    action_height_mm: waveguidePayload?.action_height_mm ?? spec.actionHeightMm ?? 3.5,
    unison_detune_cents:
      waveguidePayload?.unison_detune_cents ??
      roundTo(clamp(finite(spec.unisonDetuneCents, isHammered ? 1.6 : 2.4), 0, 15), 2),
    sympathetic_resonance:
      waveguidePayload?.sympathetic_resonance ??
      roundTo(clamp(finite(spec.sympatheticResonance, 0.16), 0, 1), 3),
    ...(isHammered
      ? {
          felt_hardness: waveguidePayload?.felt_hardness ?? spec.feltHardness ?? 1.0,
          felt_hysteresis: waveguidePayload?.felt_hysteresis ?? spec.feltHysteresis ?? 0.0005,
          soundboard_bloom_ms: waveguidePayload?.soundboard_bloom_ms ?? spec.soundboardBloomMs ?? 20,
          hammer_knock_gain: waveguidePayload?.hammer_knock_gain ?? spec.hammerKnockGain ?? 0.007,
        }
      : {}),
  };

  const sbDesc = sb
    ? ` coupled to ${sb.cavity_volume_litres} L soundbox${sb.helmholtz_hz ? ` (f_H = ${sb.helmholtz_hz} Hz)` : ''}`
    : '';
  const autoDescription = `Taut ${spec.material} ${isHammered ? 'hammered' : 'plucked'} string (${Math.round(stringPreset.length_m * 1000)} mm, ${stringPreset.tension_n} N, f0 = ${stringPreset.fundamental_hz} Hz)${sbDesc}, exported from Mesh.`;

  const detailLines = [
    `String: ${spec.material}, ${Math.round(stringPreset.length_m * 1000)} mm, Ø${stringPreset.diameter_mm} mm, ${stringPreset.tension_n} N`,
    `Inharmonicity B = ${stringPreset.inharmonicity_b}, ${modes.length} partials${stringBank.length > 1 ? `, ${stringBank.length}-string bank` : ''}`,
    sb
      ? `Soundbox: ${sb.cavity_volume_litres} L, f_H = ${sb.helmholtz_hz ?? '—'} Hz, top plate ${sb.top_plate_hz} Hz`
      : 'Soundbox: uncoupled string',
    ...(bridgeAdmittance ? [`Bridge admittance: ${bridgeAdmittance.modes.length} two-way coupling modes`] : []),
  ];

  return {
    modal,
    stringPreset,
    stringBank,
    bridgeAdmittance,
    bodyIr,
    voicing,
    fundamentalHz: f0,
    solverFeatures,
    autoDescription,
    detailLines,
  };
}

function buildModalPercussionPreset(
  node: SceneNode,
  allNodes: SceneNode[],
  includeBodyIr: boolean,
): {
  modal: MeshVstModalBody;
  membrane: MeshVstMembrane | null;
  nonlinearPlate: MeshVstNonlinearPlate | null;
  rimSinging: MeshVstRimSinging | null;
  bodyIr: MeshVstBodyIr | null;
  voicing: MeshVstVoicing;
  fundamentalHz: number;
  solverFeatures: string[];
  autoDescription: string;
  detailLines: string[];
} {
  const isMembrane = Boolean(node.acousticMembrane);
  const memEval = isMembrane ? evaluateTensionedMembrane(node, allNodes) : null;
  const profile: BodyModalProfile = memEval
    ? memEval.profile
    : estimateBodyModes(node, includeBodyIr, allNodes);

  const f0 = Math.max(16, finite(profile.fundamentalHz, 261.63));
  const modes = mapModalModes(profile);

  const tetFem: MeshVstTetFem | null = profile.tetFemResult
    ? {
        node_count: profile.tetFemResult.stats.nodeCount,
        tet_count: profile.tetFemResult.stats.tetCount,
        mode_count: profile.tetFemResult.frequenciesHz.length,
        modes: profile.tetFemResult.frequenciesHz.slice(0, 64).map((freqHz, idx) => ({
          freq_hz: roundTo(Math.max(10, finite(freqHz, f0)), 2),
          q: roundTo(clamp(finite(profile.tetFemResult!.qualityFactors[idx], 120), 5, 10_000), 1),
          radiation_efficiency: roundTo(
            clamp(finite(profile.tetFemResult!.radiationEfficiency[idx], 0.5), 0, 4),
            4,
          ),
          decay_sec: roundTo(
            clamp(finite(profile.tetFemResult!.decayTimesS[idx], 0.4), 0.005, 30),
            4,
          ),
          normal_energy_ratio: roundTo(
            clamp(finite(profile.tetFemResult!.normalEnergyRatio[idx], 0.5), 0, 1),
            4,
          ),
        })),
      }
    : null;

  const modal: MeshVstModalBody = {
    fundamental_hz: roundTo(f0, 2),
    overtone_ratio: roundTo(Math.max(1.0, finite(profile.overtoneRatio, 2.76)), 3),
    regime: profile.regime || (isMembrane ? 'plate' : 'bar'),
    material: {
      label: profile.material.label || 'Solid Body',
      density: roundTo(Math.max(100, finite(profile.material.density, 1200)), 1),
      modulus_gpa: roundTo(Math.max(0.05, finite(profile.material.modulusGPa, 10)), 2),
      quality_q: roundTo(clamp(finite(profile.material.qualityQ, 120), 5, 5000), 1),
      brightness: roundTo(clamp(finite(profile.material.brightness, 0.55), 0.05, 1.0), 3),
    },
    contact_duration_sec: roundTo(clamp(finite(profile.contactDurationSec, 0.0012), 0.0001, 0.025), 6),
    is_pluck: false,
    inharmonicity_b: 0.0,
    pluck_pos: 0.5,
    strike_xi: 0.0,
    radiating_width_m: roundTo(Math.max(0.005, finite(profile.radiatingWidthM, 0.04)), 4),
    mass_kg: roundTo(Math.max(0.005, finite(profile.massKg, 0.22)), 4),
    ...(profile.rawFreqsHz && profile.rawFreqsHz.length > 0
      ? { raw_freqs_hz: profile.rawFreqsHz.slice(0, 32).map((f) => roundTo(f, 2)) }
      : {}),
    ...(profile.rawBaseGains && profile.rawBaseGains.length > 0
      ? { raw_base_gains: profile.rawBaseGains.slice(0, 32).map((g) => roundTo(g, 4)) }
      : {}),
    ...(profile.rawModeQs && profile.rawModeQs.length > 0
      ? { raw_mode_qs: profile.rawModeQs.slice(0, 32).map((q) => roundTo(q, 2)) }
      : {}),
    ...(profile.modeVectors && profile.modeVectors.length > 0
      ? {
          mode_vectors: profile.modeVectors
            .slice(0, 16)
            .map((vec) => vec.map((c) => roundTo(finite(c, 0), 5))),
        }
      : {}),
    modes,
    soundbox: null,
    ...(tetFem ? { tet_fem: tetFem } : {}),
  };

  const membrane: MeshVstMembrane | null = memEval
    ? {
        material: node.acousticMembrane!.material,
        shape: memEval.shape,
        radius_m: roundTo(Math.max(0.02, finite(memEval.radiusM, 0.18)), 4),
        span_x_m: roundTo(Math.max(0.04, finite(memEval.spanXM, 0.36)), 4),
        span_y_m: roundTo(Math.max(0.04, finite(memEval.spanYM, 0.36)), 4),
        thickness_m: roundTo(Math.max(1e-5, finite(memEval.thicknessM, 0.00025)), 6),
        tension_n_per_m: roundTo(Math.max(50, finite(node.acousticMembrane!.tensionNPerM, 1800)), 1),
        areal_density_kg_m2: roundTo(Math.max(0.01, finite(memEval.arealDensityKgM2, 0.35)), 4),
        wave_speed_mps: roundTo(Math.max(10, finite(memEval.waveSpeedMps, 70)), 2),
        mode_ratios: memEval.modeRatios.slice(0, 12).map((r) => roundTo(r, 4)),
        has_shell_cavity: memEval.hasShellCavity,
        is_closed_kettle: memEval.isClosedKettle,
        shell_volume_litres: roundTo(Math.max(0, finite(memEval.shellVolumeLitres, 0)), 2),
        shell_helmholtz_hz:
          memEval.shellHelmholtzHz != null && Number.isFinite(memEval.shellHelmholtzHz)
            ? roundTo(memEval.shellHelmholtzHz, 2)
            : null,
        snare_strainer_tension: roundTo(
          clamp(finite(node.acousticMembrane!.snareStrainerTension, 0.5), 0, 1),
          3,
        ),
        rimshot_sensitivity: roundTo(
          clamp(finite(node.acousticMembrane!.rimshotSensitivity, 1.0), 0, 2),
          3,
        ),
        pitch_glide: {
          semitones: roundTo(clamp(finite(memEval.pitchGlide.semitones, 0), 0, 12), 3),
          decay_sec: roundTo(clamp(finite(memEval.pitchGlide.glideTauSec, 0.08), 0.01, 1.0), 4),
        },
        snare_rattle: memEval.snareRattle
          ? {
              gain: roundTo(clamp(finite(memEval.snareRattle.gain, 0), 0, 2), 4),
              decay_sec: roundTo(clamp(finite(memEval.snareRattle.decaySec, 0.18), 0.02, 2), 4),
              mod_hz: roundTo(clamp(finite(memEval.snareRattle.modHz, 180), 40, 1200), 1),
              bandpass_hz: roundTo(clamp(finite(memEval.snareRattle.bandpassHz, 2800), 400, 10_000), 1),
              highshelf_hz: roundTo(clamp(finite(memEval.snareRattle.highshelfHz, 5200), 1000, 14_000), 1),
            }
          : null,
      }
    : null;

  const np = node.nonlinearPlate;
  const nonlinearPlate: MeshVstNonlinearPlate | null =
    np && np.enabled !== false
      ? {
          crash_sensitivity: roundTo(clamp(finite(np.crashSensitivity, 1.0), 0, 3.0), 3),
          bloom_delay_ms: roundTo(clamp(finite(np.bloomDelayMs, 110), 10, 500), 1),
          pitch_glide_cents: roundTo(clamp(finite(np.pitchGlideCents, 25), -200, 200), 1),
          shimmer_mix: roundTo(clamp(finite(np.shimmerMix, 0.35), 0, 1), 3),
          arch_ratio: roundTo(clamp(finite(np.archRatio, 0), 0, 2), 3),
          wash_decay_sec: roundTo(clamp(finite(np.washDecaySec, 0.42), 0.015, 1.5), 3),
          sizzle_decay_sec: roundTo(clamp(finite(np.sizzleDecaySec, 0.22), 0.010, 0.8), 3),
          air_rolloff_hz: roundTo(clamp(finite(np.airRolloffHz, 11600), 5000, 18000), 1),
          stick_attack_gain: roundTo(clamp(finite(np.stickAttackGain, 1.0), 0, 2.0), 3),
          bronze_damping: roundTo(clamp(finite(np.bronzeDamping, 1.0), 0.4, 25.0), 3),
        }
      : null;

  const rimSinging: MeshVstRimSinging | null =
    profile.axisymShellModes && profile.axisymShellModes.length >= 2
      ? {
          rim_radius_m: roundTo(clamp(finite(profile.radiatingWidthM, 0.24) * 0.5, 0.03, 0.35), 4),
          default_normal_force_n: 1.65,
          default_slip_speed_mps: 0.20,
          mu_friction: 0.34,
          roughness: node.deformMaterial === 'glass' ? 0.06 : 0.16,
          doublet_split_frac: 0.00055,
          modes: profile.axisymShellModes.slice(0, 3).map((m) => ({
            n: m.n,
            freq_hz: roundTo(m.freqHz, 2),
            modal_mass_kg: roundTo(m.modalMassKg, 4),
            quality_q: roundTo(m.qualityQ, 1),
            gain: roundTo(m.gain, 4),
          })),
        }
      : null;

  const bodyIr = includeBodyIr
    ? buildBodyIrPayload(
        profile.bodyIr,
        profile.bodyIrRight,
        profile.bodyIrGain ?? 1.0,
        profile.bodyIrSig || `${node.id}_modal_ir_v3`,
      )
    : null;

  const solverFeatures: string[] = [];
  if (membrane) solverFeatures.push('bessel_membrane');
  else if (rimSinging) solverFeatures.push('love_kirchhoff_shell', 'stribeck_rim_singing');
  else if (tetFem) solverFeatures.push('tet_fem_3d');
  else if (modal.mode_vectors) solverFeatures.push('legendre_rayleigh_ritz');
  else solverFeatures.push('modal_solid');
  if (nonlinearPlate) solverFeatures.push('vk_nonlinear_plate');
  if (bodyIr) solverFeatures.push(bodyIr.channels === 2 ? 'fdtd_stereo_ir' : 'fdtd_mono_ir');

  const voicing: MeshVstVoicing = {
    soundboard_wet_mix: bodyIr ? 0.65 : 0.0,
    inharmonicity_scale: 1.0,
    ...(membrane
      ? {
          snare_strainer_tension: membrane.snare_strainer_tension,
          rimshot_sensitivity: membrane.rimshot_sensitivity,
        }
      : {}),
  };

  const autoDescription = memEval
    ? `Tensioned ${node.acousticMembrane!.material} drum membrane (f0 = ${modal.fundamental_hz} Hz, ${modes.length} Bessel modes${memEval.hasShellCavity ? `, ${roundTo(memEval.shellVolumeLitres, 1)} L shell` : ''}) exported from Mesh.`
    : rimSinging
      ? `${modal.material.label} singing bowl (f0 = ${modal.fundamental_hz} Hz, Love-Kirchhoff 3D shell modes + Stribeck rubbed-rim & mallet-tap articulations) exported from Mesh.`
      : `${modal.material.label} ${modal.regime.replace('_', ' ')} resonator (f0 = ${modal.fundamental_hz} Hz, overtone ratio ${modal.overtone_ratio}x, ${modes.length} modes) exported from Mesh 3D modal solver.`;

  const detailLines = [
    `Regime: ${modal.regime.replace('_', ' ')}, Material: ${modal.material.label}`,
    `Fundamental: ${modal.fundamental_hz} Hz (overtone ${modal.overtone_ratio}x, Q = ${modal.material.quality_q})`,
    `Modes: ${modes.length} partials${rimSinging ? ` (${rimSinging.modes.length} 3D Love-Kirchhoff doublets + Stribeck rim rub)` : tetFem ? ` (${tetFem.mode_count} 3D Tet-FEM)` : modal.mode_vectors ? ' + Legendre mode shapes' : ''}`,
    ...(membrane ? [`Membrane: ${membrane.material}, ${membrane.tension_n_per_m} N/m${membrane.snare_rattle ? ', snare wires active' : ''}`] : []),
    ...(nonlinearPlate ? [`Nonlinear plate: VK-modal crash=${nonlinearPlate.crash_sensitivity}, bloom=${nonlinearPlate.bloom_delay_ms} ms`] : []),
  ];

  return {
    modal,
    membrane,
    nonlinearPlate,
    rimSinging,
    bodyIr,
    voicing,
    fundamentalHz: f0,
    solverFeatures,
    autoDescription,
    detailLines,
  };
}

/**
 * Extracts physics-derived ascending & descending strike event timelines for graduated
 * chime-rod arrays (e.g. Mark Tree / Bar Chimes) directly from the 3D rod positions,
 * modal fundamentals, smoothstep striker kinematics, and pendulum-rebound neighbor tinkles.
 */
function buildChimeArrayPerformance(allNodes: SceneNode[]): MeshVstPerformance | null {
  const chimeNodes = allNodes.filter((n) => /^mark_chime_\d+$/.test(n.id));
  if (chimeNodes.length < 6) return null;

  const rods = chimeNodes
    .map((n) => {
      const profile = estimateBodyModes(n);
      const x = n.pos?.[0] ?? 0;
      const rodGeom = n.geoms?.find((g) => g.role !== 'visual' && g.type === 'cylinder');
      const lengthM = rodGeom?.size?.[1] ? rodGeom.size[1] * 2 : 0.15;
      return {
        id: n.id,
        x,
        lengthM,
        f0: Math.max(80, finite(profile.fundamentalHz, 1200)),
      };
    })
    .sort((a, b) => a.f0 - b.f0);

  const xMin = rods.reduce((m, r) => Math.min(m, r.x), Infinity);
  const xMax = rods.reduce((m, r) => Math.max(m, r.x), -Infinity);
  const xSpan = Math.max(1e-4, xMax - xMin);

  // Invert cubic smoothstep S(u) = 3u^2 - 2u^3 = y via Newton-Raphson
  const invertSmoothstep = (y: number): number => {
    const yc = clamp(y, 0.001, 0.999);
    let u = yc;
    for (let iter = 0; iter < 6; iter++) {
      const f = u * u * (3 - 2 * u) - yc;
      const df = Math.max(1e-4, 6 * u * (1 - u));
      u = clamp(u - f / df, 0, 1);
    }
    return u;
  };

  const buildSweep = (
    id: string,
    label: string,
    articulation: VstArticulationMode,
    ordered: typeof rods,
    durSec: number,
  ): MeshVstGesture => {
    const fStart = ordered[0].f0;
    const rawEvents: MeshVstGestureEvent[] = [];
    const n = ordered.length;
    const u0 = invertSmoothstep(0.05);
    const u1 = invertSmoothstep(0.95);
    const tOffset = u0 * durSec;

    for (let i = 0; i < n; i++) {
      const rod = ordered[i];
      const frac = n > 1 ? i / (n - 1) : 0;
      // Map rod position along striker sweep (with 5% lead-in/lead-out park clearance like markTree.ts)
      const u = invertSmoothstep(0.05 + 0.90 * frac);
      const tHit = Math.max(0, (u * durSec) - tOffset);
      // Striker velocity peaks in the middle of the smoothstep glide
      const speedNorm = clamp((6 * u * (1 - u)) / 1.5, 0.35, 1.0);
      const velocity = roundTo(clamp(0.58 + 0.36 * speedNorm, 0.35, 0.98), 3);
      const semitoneOffset = roundTo(12 * Math.log2(rod.f0 / fStart), 3);
      const pan = roundTo(clamp(((rod.x - xMin) / xSpan) * 1.3 - 0.65, -0.65, 0.65), 3);

      rawEvents.push({
        time_sec: roundTo(tHit, 4),
        semitone_offset: semitoneOffset,
        velocity,
        pan,
        is_secondary: false,
      });

      // Secondary neighbor gimbal tinkle as rod rebounds on its braided cord (~1/4 pendulum period)
      if (i + 1 < n && i % 2 === 1) {
        const nextRod = ordered[i + 1];
        const reboundSec = 0.085 + 0.18 * Math.sqrt(Math.max(0.05, rod.lengthM));
        const nextSt = roundTo(12 * Math.log2(nextRod.f0 / fStart), 3);
        const nextPan = roundTo(clamp(((nextRod.x - xMin) / xSpan) * 1.3 - 0.65, -0.65, 0.65), 3);
        rawEvents.push({
          time_sec: roundTo(tHit + reboundSec, 4),
          semitone_offset: nextSt,
          velocity: roundTo(velocity * 0.24, 3),
          pan: nextPan,
          is_secondary: true,
        });
      }
    }

    rawEvents.sort((a, b) => a.time_sec - b.time_sec);
    const totalDur = roundTo(
      Math.max(durSec * (u1 - u0), rawEvents[rawEvents.length - 1]?.time_sec ?? durSec),
      3,
    );
    return {
      id,
      label,
      articulation,
      duration_sec: totalDur,
      events: rawEvents,
    };
  };

  return {
    gestures: [
      buildSweep('run_up', 'Run Up (Starfall)', 'chime_run_up', rods, 1.20),
      buildSweep('run_down', 'Run Down', 'chime_run_down', [...rods].reverse(), 1.30),
    ],
    sequencer: null,
  };
}

// ---------------------------------------------------------------------------
// Public Exporter Entry Point
// ---------------------------------------------------------------------------

/**
 * Builds a complete `.meshvst` v3 preset from the active Mesh scene.
 */
export function buildMeshVstPreset(
  scene: SceneGraph,
  options: ExportVstOptions = {},
): VstExportResult {
  const allNodes = flattenNodes(scene.nodes);
  const candidates = discoverVstCandidates(scene);
  if (candidates.length === 0) {
    throw new Error('This scene has no 3D bodies to export as a VST instrument.');
  }

  const chosen =
    (options.nodeId ? candidates.find((c) => c.nodeId === options.nodeId) : null) ??
    pickDefaultVstCandidate(scene, options.nodeId) ??
    candidates[0];

  const node = allNodes.find((n) => n.id === chosen.nodeId);
  if (!node) {
    throw new Error(`Instrument node "${chosen.nodeId}" was not found in the scene.`);
  }

  const includeBodyIr = options.includeBodyIr !== false;
  const includeStringBank = options.includeStringBank !== false;
  const fallbackName =
    (scene.name && scene.name.trim()) ||
    (node.name && node.name.trim()) ||
    node.id;
  const presetName = (options.name && options.name.trim()) || fallbackName;
  const presetId = slugifyId(presetName || node.id);
  const previewPng = stripDataUrlPrefix(options.previewPngBase64);

  let wind: MeshVstWindBore | null = null;
  let bowed: MeshVstBowedString | null = null;
  let modal: MeshVstModalBody | null = null;
  let stringPreset: MeshVstPluckedString | null = null;
  let membrane: MeshVstMembrane | null = null;
  let nonlinearPlate: MeshVstNonlinearPlate | null = null;
  let rimSinging: MeshVstRimSinging | null = null;
  let stringBank: MeshVstStringBankEntry[] = [];
  let bridgeAdmittance: MeshVstBridgeAdmittance | null = null;
  let bodyIr: MeshVstBodyIr | null = null;
  let voicing: MeshVstVoicing = { soundboard_wet_mix: 0, inharmonicity_scale: 1.0 };
  let fundamentalHz = 261.63;
  let solverFeatures: string[] = [];
  let autoDescription = '';
  let detailLines: string[] = [];
  let modeCount = 0;

  switch (chosen.kind) {
    case 'wind_bore': {
      const built = buildWindPreset(node);
      wind = built.wind;
      voicing = built.voicing;
      fundamentalHz = built.fundamentalHz;
      solverFeatures = built.solverFeatures;
      autoDescription = built.autoDescription;
      detailLines = built.detailLines;
      modeCount = built.wind.resonant_modes_hz.length;
      break;
    }
    case 'bowed_string': {
      const built = buildBowedStringPreset(node, allNodes, includeBodyIr, includeStringBank);
      bowed = built.bowed;
      stringBank = built.stringBank;
      bridgeAdmittance = built.bridgeAdmittance;
      bodyIr = built.bodyIr;
      voicing = built.voicing;
      fundamentalHz = built.fundamentalHz;
      solverFeatures = built.solverFeatures;
      autoDescription = built.autoDescription;
      detailLines = built.detailLines;
      modeCount = 24;
      break;
    }
    case 'plucked_string': {
      const built = buildPluckedStringPreset(node, allNodes, includeBodyIr, includeStringBank);
      modal = built.modal;
      stringPreset = built.stringPreset;
      stringBank = built.stringBank;
      bridgeAdmittance = built.bridgeAdmittance;
      bodyIr = built.bodyIr;
      voicing = built.voicing;
      fundamentalHz = built.fundamentalHz;
      solverFeatures = built.solverFeatures;
      autoDescription = built.autoDescription;
      detailLines = built.detailLines;
      modeCount = built.modal.modes.length;
      break;
    }
    case 'modal_percussion': {
      const built = buildModalPercussionPreset(node, allNodes, includeBodyIr);
      modal = built.modal;
      membrane = built.membrane;
      nonlinearPlate = built.nonlinearPlate;
      rimSinging = built.rimSinging;
      bodyIr = built.bodyIr;
      voicing = built.voicing;
      fundamentalHz = built.fundamentalHz;
      solverFeatures = built.solverFeatures;
      autoDescription = built.autoDescription;
      detailLines = built.detailLines;
      modeCount = built.modal.modes.length;
      break;
    }
  }

  const performance: MeshVstPerformance | null =
    chosen.kind === 'modal_percussion' ? buildChimeArrayPerformance(allNodes) : null;
  const hasChimeRuns = Boolean(performance?.gestures && performance.gestures.length > 0);
  if (hasChimeRuns && !solverFeatures.includes('physics_gesture_timeline')) {
    solverFeatures.push('physics_gesture_timeline');
  }

  const defaultArticulation: VstArticulationMode = (() => {
    switch (chosen.kind) {
      case 'wind_bore':
        return 'wind_normal';
      case 'bowed_string':
        return 'bow';
      case 'plucked_string':
        return stringPreset?.waveguide?.excitation_type === 'hammer' ? 'mallet_strike' : 'pluck';
      case 'modal_percussion':
        return hasChimeRuns
          ? 'chime_run_up'
          : rimSinging
            ? 'rim_rub'
            : membrane
              ? 'drum_center'
              : 'perc_mallet';
    }
  })();

  const keyswitches: MeshVstKeyswitch[] = (() => {
    switch (chosen.kind) {
      case 'wind_bore':
        return [
          { midi_note: 24, mode: 'wind_normal' },
          { midi_note: 25, mode: 'wind_soft' },
          { midi_note: 26, mode: 'wind_overblow' },
          { midi_note: 27, mode: 'wind_muted' },
        ];
      case 'bowed_string':
      case 'plucked_string':
        return [
          { midi_note: 24, mode: 'bow' },
          { midi_note: 25, mode: 'pluck' },
          { midi_note: 26, mode: 'mallet_strike' },
          { midi_note: 27, mode: 'sul_ponticello' },
          { midi_note: 28, mode: 'sul_tasto' },
        ];
      case 'modal_percussion':
        if (hasChimeRuns) {
          return [
            { midi_note: 24, mode: 'chime_run_up' },
            { midi_note: 25, mode: 'chime_run_down' },
            { midi_note: 26, mode: 'perc_mallet' },
            { midi_note: 27, mode: 'perc_choke', momentary: true },
          ];
        }
        if (membrane) {
          return [
            { midi_note: 24, mode: 'drum_center' },
            { midi_note: 25, mode: 'drum_edge' },
            { midi_note: 26, mode: 'drum_rimshot' },
          ];
        }
        if (rimSinging) {
          return [
            { midi_note: 24, mode: 'rim_rub' },
            { midi_note: 25, mode: 'perc_mallet' },
            { midi_note: 26, mode: 'perc_hard_stick' },
            { midi_note: 27, mode: 'perc_choke', momentary: true },
          ];
        }
        return [
          { midi_note: 24, mode: 'perc_mallet' },
          { midi_note: 25, mode: 'perc_hard_stick' },
          { midi_note: 26, mode: 'perc_choke', momentary: true },
        ];
    }
  })();

  const tags: string[] = [];
  if (chosen.kind === 'wind_bore' && wind) {
    tags.push('wind', wind.exciter);
    if (wind.bore_mode === 'reflection') tags.push('cavity');
    if (wind.brassiness > 0.05) tags.push('brass');
  } else if (chosen.kind === 'bowed_string') {
    tags.push('string', 'bowed');
    if (bowed?.soundbox) tags.push('soundbox');
  } else if (chosen.kind === 'plucked_string') {
    tags.push('string', stringPreset?.waveguide?.excitation_type === 'hammer' ? 'hammer' : 'plucked');
    if (stringPreset?.soundbox) tags.push('soundbox');
  } else if (chosen.kind === 'modal_percussion') {
    if (membrane) tags.push('drum', 'membrane');
    else if (rimSinging) tags.push('crystal_bowl', 'rim_singing', 'modal');
    else if (nonlinearPlate) tags.push('cymbal', 'vk_plate');
    else tags.push('percussion', 'modal');
  }

  const preset: MeshVstPreset = {
    version: MESHVST_SCHEMA_VERSION,
    meta: {
      schema: MESHVST_SCHEMA_ID,
      exported_at: new Date().toISOString(),
      exporter: 'physbox-mesh',
      scene_name: scene.name || fallbackName,
      node_count: allNodes.length,
      solver_features: solverFeatures,
    },
    id: presetId,
    name: presetName,
    category: kindToCategory(chosen.kind),
    description: (options.description && options.description.trim()) || autoDescription,
    source_mesh_node: node.id,
    preview_png_base64: previewPng,
    instrument_kind: chosen.kind,
    wind,
    bowed,
    modal,
    string: stringPreset,
    membrane,
    nonlinear_plate: nonlinearPlate,
    ...(rimSinging ? { rim_singing: rimSinging } : {}),
    string_bank: stringBank,
    bridge_admittance: bridgeAdmittance,
    body_ir: bodyIr,
    voicing,
    default_articulation: defaultArticulation,
    keyswitches,
    ...(performance ? { performance } : {}),
    tags,
  };

  const json = JSON.stringify(preset, null, 2);
  const filename = `${slugifyId(presetName)}.meshvst`;

  return {
    preset,
    json,
    filename,
    summary: {
      kindLabel: preset.category,
      fundamentalHz: roundTo(fundamentalHz, 2),
      hasBodyIr: Boolean(bodyIr),
      bodyIrTaps: bodyIr?.tap_count ?? 0,
      bodyIrChannels: bodyIr ? bodyIr.channels : 0,
      hasPreviewPng: Boolean(previewPng),
      modeCount,
      stringBankCount: stringBank.length,
      solverFeatures,
      detailLines,
    },
  };
}
