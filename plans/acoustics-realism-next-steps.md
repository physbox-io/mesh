# Acoustics Realism Roadmap — Next Session Plan

A prioritized plan for the next wave of physical-modeling realism gains across the **Mesh webapp** and **`physbox_vst`**, building directly on the spatial ITD/air-absorption stage, 2×-oversampled MSW bowed waveguide, 1D Kelly–Lochbaum wind/brass waveguide, WebGPU orthotropic stereo FDTD body IR (`src/utils/acoustics/fdtdBodyIrGpu.ts`), and 3D Tet-FEM modal eigensolver (`src/utils/acoustics/tetFemModal.ts`).

---

## Tier 1 — High-Impact Webapp Upgrades (Directly Extending Today's Solvers)

### 1. Live WebGPU Stereo IR Hot-Swap for Cached Soundboxes & Sculpting Feedback
- **Gap:** `coupledSoundboxCache` in `src/utils/stringAcoustics.ts` caches the first `resolveBestVibroAcousticIR` result (the fast CPU IR on frame 1). Once the background WebGPU orthotropic stereo bake finishes (~150–300 ms later), `coupledSoundboxCache` should refresh `vibroIr` automatically so `Bowed Cello` and `Soundbox Lyre` seamlessly upgrade to the 250 ms 2-channel stereo IR on the very next frame without requiring a scene edit.
- **UX:** Show a subtle, non-intrusive status indicator when WebGPU is baking a high-res stereo IR after a user sculpts an f-hole, thins a top plate, or moves a soundpost/bridge.

### 2. Expand 3D Tet-FEM to Sculpted/Cast Solids, Tuning Forks & Asymmetric Plates
- **Current scope:** `solve3DTetFemModes` currently activates on single-body hollow shells (`hollowFraction >= 0.18`).
- **Next:** Run `solve3DTetFemModes` asynchronously in a Web Worker (with instant analytical fallback while computing) for arbitrary freehand Sculpt meshes, asymmetric CSG castings, tuning forks, and irregular plates — giving every sculpted solid real 3D flexural/torsional/shell modes, Rayleigh radiation weighting, frequency-dependent $Q_k(\omega_k)$, and 3D barycentric strike-position response.

### 3. Two-Polarization Time-Domain Plucked String Waveguide
- **Why:** Plucked strings (`soundboxLyre`, guitars, harps) still use modal oscillators.
- **Next:** Add a `PLUCK` excitation mode to `public/bowedStringProcessor.js` (or a shared string waveguide worklet) using the existing 2-polarization stiff waveguide + orthogonal bridge coupling.
- **Payoff:** Genuine **two-stage decay** (fast vertical polarization + slow horizontal polarization beating), authentic Kirchhoff–Carrier tension pitch droop, and physical fretboard buzz on low action.

### 4. Reflection-Function Wind Exciter for Non-Tubular 3D Bores
- **Why:** The 1D Kelly–Lochbaum ladder excels at cylindrical/conical/flared bores and live trombone slides/valves, but non-axisymmetric 3D cavities (ocarinas, sculpted whistles, branched horns) aren't strictly 1D tubes.
- **Next:** Compute the exact reflection impulse response $r[n] = \text{IFFT}\!\left(\frac{Z_{\text{in}}(\omega) - Z_0}{Z_{\text{in}}(\omega) + Z_0}\right)$ (256–512 taps) from 3D FDTD/TMM input impedance and couple it sample-by-sample to our nonlinear reed/lip/jet exciters inside `windBoreProcessor.js`.

---

## Tier 2 — Deeper Nonlinear & Spatial Room Physics

### 5. VK-Modal (von Kármán Cubic-Coupled Modal ODEs) for Cymbals, Gongs & Thin Plates
- **Current:** `nonlinearPlateAcoustics.ts` uses a phenomenological Chu–Herrmann pitch glide + 10 delayed-bloom cascade partials + filtered shimmer noise.
- **Next:** Precompute the sparse cubic geometric-nonlinearity coupling tensor $C_{ijkl}$ over the lowest 24–40 3D Tet-FEM plate/shell modes and integrate the coupled modal ODEs in an AudioWorklet using an energy-conserving SAV (Scalar Auxiliary Variable) scheme.
- **Payoff:** Authentic chaotic gong crash, arch-dependent pitch dip/surge, and cymbal wash emerging directly from the 3D thickness and curvature.

### 6. Scene-Aware Early Reflections & Frequency-Dependent Source Directivity
- **Current:** Fixed 0.68 s synthetic studio reverb + omnidirectional `StereoPanner` / ITD / air-absorption lowpass.
- **Next:**
  - Add lightweight image-source **early reflections** from the actual scene floor/enclosure geometry (e.g., sound bouncing off the floor under a cello or marimba).
  - Model **frequency-dependent directivity** (high-frequency beaming out of brass bells; dipole/quadrupole radiation lobes on strings and open bars as you orbit the camera).

### 7. Two-Way Coupled Membrane + 3D Cavity FDTD for Drums & Timpani
- Couple the 2D tensioned drumhead PDE directly to the 3D FDTD kettle/vented shell air cavity so rimshots, off-center strikes, kettle pitch-shifting, and snare-bed air coupling emerge from one unified simulation.

---

## Tier 3 — `physbox_vst` Parity & Offline ("Falls Behind Real-Time") Tiers

### 8. `.meshvst` v3 Bake Payload (Zero Extra VST CPU)
- Embed the **high-res orthotropic stereo 12k–24k tap FDTD body IR**, **64-mode 3D Tet-FEM eigenmodes + 2D/3D surface strike-shape table**, and **bore reflection function $r[n]$** directly into `.meshvst` at export time.
- Upgrade `physbox_vst/src/dsp/convolver.rs` from uniform 64-tap partitions to **non-uniform partitioned stereo convolution** (64-tap direct + 256/1024-tap FFT tail partitions) to handle 250–500 ms stereo IRs at <1% CPU.

### 9. Port Time-Domain Waveguides to Rust `physbox_vst`
- Port `bowedStringProcessor.js` (2×-oversampled MSW + Friedlander–Keller + orthogonal 2-polarization bridge coupling) into `physbox_vst/src/dsp/bowed.rs`.
- Port `windBoreProcessor.js` (1D KL + inductive Keefe toneholes + Van der Pol brass lip / MSW reed / jet-delay flute) into `physbox_vst/src/dsp/wind.rs`.
- Expand `physbox_vst/src/dsp/modal.rs` from 16 to **64–128 SIMD 2-pole resonators** with 2D/3D strike-position lookup.

### 10. DAW Offline-Bounce Tier (`ProcessMode::Offline`) & Progressive Background Cache
- Detect `ProcessMode::Offline` in `nih-plug` during DAW freeze/render to automatically engage **4×–8× oversampled waveguides**, **full 64–128 mode VK-modal nonlinear plate coupling**, and **un-truncated stereo body IRs**.
- For genuinely non-real-time solvers (full 3D nonlinear FDTD cymbals or 3D aero-acoustic whistles), play the fast real-time proxy immediately during live tracking while a background worker renders and caches the exact `(note, velocity_bin, hit_pos)` waveform and crossfades/swaps it in on subsequent passes.
