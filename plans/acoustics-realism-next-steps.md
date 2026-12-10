# Acoustics Realism Roadmap — Next Session Plan

A prioritized plan for the next wave of physical-modeling realism gains across the **Mesh webapp** and **`physbox_vst`**, building directly on the spatial ITD/air-absorption stage, 2×-oversampled MSW bowed waveguide, 1D Kelly–Lochbaum wind/brass waveguide, WebGPU orthotropic stereo FDTD body IR (`src/utils/acoustics/fdtdBodyIrGpu.ts`), and 3D Tet-FEM modal eigensolver (`src/utils/acoustics/tetFemModal.ts`).

---

## Tier 1 — High-Impact Webapp Upgrades (Completed)

### 1. Live WebGPU Stereo IR Hot-Swap for Cached Soundboxes & Sculpting Feedback *(Done)*
- **Gap:** `coupledSoundboxCache` in `src/utils/stringAcoustics.ts` caches the first `resolveBestVibroAcousticIR` result (the fast CPU IR on frame 1). Once the background WebGPU orthotropic stereo bake finishes (~150–300 ms later), `coupledSoundboxCache` should refresh `vibroIr` automatically so `Bowed Cello` and `Soundbox Lyre` seamlessly upgrade to the 250 ms 2-channel stereo IR on the very next frame without requiring a scene edit.
- **UX:** Show a subtle, non-intrusive status indicator when WebGPU is baking a high-res stereo IR after a user sculpts an f-hole, thins a top plate, or moves a soundpost/bridge.

### 2. Expand 3D Tet-FEM to Sculpted/Cast Solids, Tuning Forks & Asymmetric Plates *(Done)*
- **Current scope:** `solve3DTetFemModes` currently activates on single-body hollow shells (`hollowFraction >= 0.18`).
- **Next:** Run `solve3DTetFemModes` asynchronously in a Web Worker (with instant analytical fallback while computing) for arbitrary freehand Sculpt meshes, asymmetric CSG castings, tuning forks, and irregular plates — giving every sculpted solid real 3D flexural/torsional/shell modes, Rayleigh radiation weighting, frequency-dependent $Q_k(\omega_k)$, and 3D barycentric strike-position response.

### 3. Two-Polarization Time-Domain Plucked String Waveguide *(Done)*
- **Why:** Plucked strings (`soundboxLyre`, guitars, harps) still use modal oscillators.
- **Next:** Add a `PLUCK` excitation mode to `public/bowedStringProcessor.js` (or a shared string waveguide worklet) using the existing 2-polarization stiff waveguide + orthogonal bridge coupling.
- **Payoff:** Genuine **two-stage decay** (fast vertical polarization + slow horizontal polarization beating), authentic Kirchhoff–Carrier tension pitch droop, and physical fretboard buzz on low action.

### 4. Reflection-Function Wind Exciter for Non-Tubular 3D Bores *(Done)*
- **Why:** The 1D Kelly–Lochbaum ladder excels at cylindrical/conical/flared bores and live trombone slides/valves, but non-axisymmetric 3D cavities (ocarinas, sculpted whistles, branched horns) aren't strictly 1D tubes.
- **Next:** Compute the exact reflection impulse response $r[n] = \text{IFFT}\!\left(\frac{Z_{\text{in}}(\omega) - Z_0}{Z_{\text{in}}(\omega) + Z_0}\right)$ (256–512 taps) from 3D FDTD/TMM input impedance and couple it sample-by-sample to our nonlinear reed/lip/jet exciters inside `windBoreProcessor.js`.

---

## Tier 2 — Deeper Nonlinear & Spatial Room Physics (Completed)

### 5. VK-Modal (von Kármán Cubic-Coupled Modal ODEs) for Cymbals, Gongs & Thin Plates *(Done)*
- **Current:** `nonlinearPlateAcoustics.ts` uses a phenomenological Chu–Herrmann pitch glide + 10 delayed-bloom cascade partials + filtered shimmer noise.
- **Next:** Precompute the sparse cubic geometric-nonlinearity coupling tensor $C_{ijkl}$ over the lowest 24–40 3D Tet-FEM plate/shell modes and integrate the coupled modal ODEs in an AudioWorklet using an energy-conserving SAV (Scalar Auxiliary Variable) scheme.
- **Payoff:** Authentic chaotic gong crash, arch-dependent pitch dip/surge, and cymbal wash emerging directly from the 3D thickness and curvature.

### 6. Scene-Aware Early Reflections & Frequency-Dependent Source Directivity *(Done)*
- **Current:** Fixed 0.68 s synthetic studio reverb + omnidirectional `StereoPanner` / ITD / air-absorption lowpass.
- **Next:**
  - Add lightweight image-source **early reflections** from the actual scene floor/enclosure geometry (e.g., sound bouncing off the floor under a cello or marimba).
  - Model **frequency-dependent directivity** (high-frequency beaming out of brass bells; dipole/quadrupole radiation lobes on strings and open bars as you orbit the camera).

### 7. Two-Way Coupled Membrane + 3D Cavity FDTD for Drums & Timpani *(Done)*
- Couple the 2D tensioned drumhead PDE directly to the 3D FDTD kettle/vented shell air cavity so rimshots, off-center strikes, kettle pitch-shifting, and snare-bed air coupling emerge from one unified simulation.

---

## Tier 2.5 — Webapp Perceptual Realism & Excitation Polish (Bake-Heavy, Real-Time Lean)

> **Design constraint:** Preserve low-overhead real-time audio performance; pre-play / geometry-edit bakes can take as long as needed to compute rich physical parameters.

### 8. Nonlinear Mallet/Hammer Contact & Continuous Friction Exciter *(Done)*
- **Why:** Even with 3D Tet-FEM and coupled-drum resonators, contact excitation is still simpler than the bodies it strikes.
- **Next:**
  - Model nonlinear hysteretic felt/yarn/wood mallet compression (Hunt–Crossley / Stulov hammer law) so strike velocity naturally governs contact duration and spectral roll-off on pianos, marimbas, bells, and timpani.
  - Add a lightweight real-time continuous **scrape / roll / slide** friction exciter (stick-slip + surface roughness micro-impacts) driven by ongoing contact tangential velocity.
- **Performance:** Negligible real-time CPU (a few scalar ops per impact / active contact); material stiffness and hysteresis curves precomputed at bake time.

### 9. Nonlinear Brass Shock-Steepening (Fortissimo "Brassy Blare") *(Done)*
- **Why:** At high playing pressures, acoustic waves in trumpets, trombones, and horns steepen nonlinearly along the bore (Burgers' equation), generating the bright, edgy *fortissimo* harmonic cascade that linear waveguides miss.
- **Next:** Precompute the bore's cumulative geometric nonlinearity factor (from cross-sectional area profile $S(x)$) at bake time, and apply a lightweight per-sample wave-steepening / weak-shock distortion stage inside `windBoreProcessor.js` scaled by instantaneous bore pressure.
- **Performance:** ~5–10 flops/sample in the existing worklet.

### 10. True Two-Way String ↔ Soundboard / Bridge Admittance Coupling *(Done)*
- **Why:** Today the string waveguide feeds the WebGPU stereo FDTD body IR one-way, so body resonances don't pull back on the string.
- **Next:** During the WebGPU/CPU body bake, extract a compact **low-order modal bridge admittance** $Y_b(\omega)$ (top 8–16 dominant body/air resonances at the bridge point) and couple it bi-directionally into `bowedStringProcessor.js` at the bridge termination.
- **Payoff:** Authentic **wolf notes**, bridge-hill formant shaping, natural attack/decay energy transfer, and sympathetic string-to-string ringing through the shared bridge.
- **Performance:** Heavy lifting happens during bake; real-time cost is just 8–16 2-pole biquads per bridge in the worklet.

### 11. Tier 2 Preset Musicality & Parameter Audit
- **Why:** Ensure the newly shipped Tier 2 solvers (`vkPlateProcessor`, `coupledDrumProcessor`, `roomDirectivity`) are properly exercised and musically tuned on existing presets (timpani, gong, snare, cello, wind/brass, etc.).
- **Next:** Run an acoustic verification & listening pass across existing presets to eliminate any remaining synthetic artifacts or parameter mismatches.

---

## Tier 3 — `physbox_vst` Parity & Offline ("Falls Behind Real-Time") Tiers

### 12. `.meshvst` v3 Bake Payload (Zero Extra VST CPU)
- Embed the **high-res orthotropic stereo 12k–24k tap FDTD body IR**, **64-mode 3D Tet-FEM eigenmodes + 2D/3D surface strike-shape table**, and **bore reflection function $r[n]$** directly into `.meshvst` at export time.
- Serialize all lumped waveguide/contact voicing defaults (hammer felt stiffness $K$ / hardness, hammer mass ratio, string loop damping cutoff, vertical/horizontal bridge $Q$, attack bloom, soundboard wet/dry mix, unison detune, brass shock-steepening) into `.meshvst` v3 so exported instruments load with their tuned voicing intact.
- Upgrade `physbox_vst/src/dsp/convolver.rs` from uniform 64-tap partitions to **non-uniform partitioned stereo convolution** (64-tap direct + 256/1024-tap FFT tail partitions) to handle 250–500 ms stereo IRs at <1% CPU.

### 13. Port Time-Domain Waveguides to Rust `physbox_vst`
- Port `bowedStringProcessor.js` (2×-oversampled MSW + Friedlander–Keller + coupled 1-DOF nonlinear felt hammer + orthogonal 2-polarization & 2-way modal bridge coupling) into `physbox_vst/src/dsp/bowed.rs`.
- Port `windBoreProcessor.js` (1D KL + inductive Keefe toneholes + Van der Pol brass lip / MSW reed / jet-delay flute + Burgers weak-shock brass steepening) into `physbox_vst/src/dsp/wind.rs`.
- Expand `physbox_vst/src/dsp/modal.rs` from 16 to **64–128 SIMD 2-pole resonators** with 2D/3D strike-position lookup.
- **Expose all hand-tuned / lumped micro-material & boundary constants as adjustable VST parameters** (automatable `FloatParam`s with typeable numeric inputs in the VST UI): hammer felt hardness/stiffness, hammer mass ratio, loop HF damping cutoff, prompt/aftersound bridge $Q$, soundboard wet/dry balance, attack bloom, unison detune, inharmonicity dispersion, and brass shock-steepening — so musicians can voice the instrument live in their DAW.

### 14. DAW Offline-Bounce Tier (`ProcessMode::Offline`) & Progressive Background Cache
- Detect `ProcessMode::Offline` in `nih-plug` during DAW freeze/render to automatically engage **4×–8× oversampled waveguides**, **full 64–128 mode VK-modal nonlinear plate coupling**, and **un-truncated stereo body IRs**.
- For genuinely non-real-time solvers (full 3D nonlinear FDTD cymbals or 3D aero-acoustic whistles), play the fast real-time proxy immediately during live tracking while a background worker renders and caches the exact `(note, velocity_bin, hit_pos)` waveform and crossfades/swaps it in on subsequent passes.
