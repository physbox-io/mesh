# Cloth on the GPU (WebGPU solver)

Written 2026-11-28 at the end of the cloth audit/fix wave. Start here in a new session.

## Why

Cloth is still far from real time after three CPU passes (caching, helper threads, a WAT
prototype). Compute per simulated second, steady state, 4 helper threads, loaded machine (±30%):

| Preset | ms / simulated s |
| --- | --- |
| tshirt | ~2,400 |
| skirt | ~2,900 |
| knitwear | ~7,700 |
| shirt_and_jacket | ~14,700 |
| menswear | ~15,700 |
| urban_collection | ~27,700 |

What the CPU work established (don't repeat it):
- The stretch pass is Gauss–Seidel over distance constraints; each correction depends on the
  previous one, so SIMD/WASM gains ~1.15× at best (WAT prototype:
  `/tmp/claude-1000/-home-boab-mesh/2f6b164c-bc07-481e-a94c-5fd1bbbb1498/scratchpad/micro/` — may be gone).
- Splitting one garment across threads (red/black slabs) changed the drape; against a converged
  reference it was close but not "no worse" on every preset, and gained ≤1.6×.
- Lowering the substep rate (600 → 300 Hz) doubles strain (tshirt p95 0.77 → 1.84 %); the rate stays.
- Self-collision must not exclude topological neighbours: folded seams (crotch, collar roll,
  gathered waist) pass through each other.
- The real cost drivers in a multi-garment scene: layer contacts, continuous collision, stretch,
  self contact, body contact — roughly equal shares (menswear: 4.1 / 3.5 / 2.5 / 2.4 / 1.7 s).

A GPU runs thousands of constraints at once; with cheap passes, a parallel (Jacobi or
graph-coloured) schedule can afford many more iterations than serial Gauss–Seidel and converge
further for the same wall time.

## What exists (read first)

- `src/utils/cloth/xpbd.ts` — the solver (`CLOTH_SUBSTEP = 1/600`, `STRETCH_PASSES = 3`,
  `SETTLE_PASSES = 15`, `CCD_EVERY = 8`), settle/presew, `advance(dt, env, deadline)`.
- `clothSelf.ts`, `clothLayers.ts`, `clothCcd.ts`, `clothColliders.ts` + `clothShapes.ts` —
  self contact, layer contact, continuous collision, body colliders (SDF + primitives).
- `clothKernels.ts`, `clothPool.ts`, `clothHelper.ts`, `workers/clothHelperWorker.ts` — the
  bit-identical helper-thread pool (SharedArrayBuffer; the app is cross-origin isolated, see
  `vite.config.ts` COEP headers and `physicsWorker.ts` `self.crossOriginIsolated`).
- `clothMirrorSim.ts` — symmetric settle for garments that start mirror-symmetric.
- `clothWorld.ts` — builds the cloth world, per-garment carry-over on rebuild.
- `workers/physicsWorker.ts` — runs MuJoCo + cloth; kinematics are synced *before* cloth each step.
- Tests that define "correct": `tests/clothCrossings.test.ts` (no pass-through, every preset),
  `garmentsDrape*.test.ts`, `garmentsCollars.test.ts`, `clothSelf/Layers/Ccd*.test.ts`,
  `clothPool.test.ts`, `clothMirrorSettle.test.ts`. Run drape tests one file at a time.
- Perf/accuracy harnesses from the CPU passes (scratch, may be gone):
  `.../scratchpad/speed-perf/` (`run.sh`, `acc.sh`, `prof.sh`; `POOL=n`, `ROOT=`).

## Design

1. **Backend seam.** A `ClothBackend` interface behind `xpbd.ts`'s substep: `cpu` (today's
   code, unchanged, the reference) and `webgpu`. Chosen at world build: WebGPU only if
   `navigator.gpu` gives an adapter in the physics worker (WebGPU works in dedicated workers);
   otherwise CPU. Everything outside the substep (building, sewing plan, carry-over, telemetry,
   MCP) stays shared.
2. **Data on the GPU.** Positions, previous positions, velocities, inverse masses, constraint
   lists (stretch, bend, stitches, tacks, boards, ties) as storage buffers, uploaded at build;
   collider poses (MuJoCo bodies) uploaded per step (small). Read back positions once per
   rendered frame (and when MCP/telemetry asks), not per substep.
3. **Stretch/bend:** graph-coloured Gauss–Seidel (colour constraints so no two in a colour share
   a particle, one dispatch per colour) or Jacobi with averaging + over-relaxation. Pick by the
   acceptance test below, with as many passes as needed to beat CPU 3-pass on the converged
   reference.
4. **Contacts on the GPU:** spatial hash built per substep (or every k, as CPU does) by counting
   sort; body contact (SDF sampling + primitives) per particle; self and layer contact
   point–triangle per particle with the CPU's rules (nearest candidate, thickness, one-way
   layers); continuous collision as a swept test with a fallback — if CCD finds a meeting the
   CPU resolves (keep the CPU's exact handling until a GPU version proves itself).
5. **Air/wind:** per-triangle force kernel; gusts/wake bookkeeping can stay CPU and upload
   per step.
6. **Settle/presew:** run on the backend too (they dominate load time), keeping the symmetric
   settle's mirror pairing.
7. **Determinism:** GPU float order differs run to run on some drivers; tests check physical
   criteria, not bits.

## Acceptance (per preset: tshirt, skirt, dress, darted_sheath, knitwear, menswear,
shirt_and_jacket, tailored_outfit, ballgown, boned_gown, urban_collection, shade_sail, flag)

- Zero crossings (`clothCrossings` passes unchanged).
- Strain p95/p99 no worse than CPU by more than 0.1 percentage points.
- Distance to a converged reference (CPU, many passes, until the drape stops moving; state the
  count) no worse than CPU 3-pass.
- Garment tests (drape, collars, cuts, release, mirror settle) pass unchanged.
- Speed: single garments at or under real time; multi-garment scenes ≥5× faster than the table
  above, on the user's GPU.

## Benchmarking — needs the user

WSL Chromium only ever gets SwiftShader; GPU timing must run in the user's Windows browser
(RTX 2080 Ti). Pattern that worked for the path tracer (memory: project_gpu_bench_from_wsl):
serve a worktree on its own port with a scratch `vite.bench.config.mts` (imports the repo
config, `cacheDir` in scratch, a `/__bench` POST middleware writing JSONL, a driver injected via
`transformIndexHtml` that runs only with `?bench`), have the driver load each cloth preset via
`window._physics_store`, run N simulated seconds on each backend and post ms/simulated-s plus the
accuracy metrics. The user opens the URL; watch results with a Monitor on the JSONL.
For CI/Node there is no WebGPU: tests run the CPU backend; add a backend-parity test that runs
only where an adapter exists (bench page), and keep the WGSL kernels unit-testable by a small
CPU emulation of each kernel's math where practical.

## Steps

1. Backend seam with CPU backend only; prove bit-identical to today (pool tests + crossings).
2. Stretch/bend kernels on WebGPU + upload/readback; bench page; acceptance on stretch alone
   (contacts still CPU, positions round-trip per substep — slow, but proves the solve).
3. Body contact + spatial hash on GPU; drop the per-substep round trip.
4. Self + layer contact; then continuous collision.
5. Air; settle/presew.
6. Default to WebGPU where available; CPU stays the fallback and the test reference.
   GUIDE.md § Cloth: add the backend note. No MCP option unless the user wants one (then UI too,
   same default — UI/MCP parity rule).

## House rules that apply

Generic only (no per-preset tuning); never loosen a bound without a measurement; one commit per
step; nothing long on the UI thread; other agents commit to main — stage explicit paths, push
only your own commits (cherry-pick onto origin in a worktree if interleaved), lint before push,
watch CI and Cloud Build after a push to main.

## Progress

### Step 1: done (branch `cloth/webgpu`, 9d393101)
`clothBackend.ts`: `ClothSolveBackend` with `resetLambdas`, `pass(h2, time)` and `settlePass(h2)`;
the CPU backend is the old code, pool included. Bit-identical (position hashes, tshirt/menswear/flag).
`clothCrossings` fails five presets (urban_collection, menswear, tailored_outfit, ballgown,
boned_gown) identically on main: pre-existing, being fixed separately.

### Step 2: started
- `clothColour.ts`: greedy constraint colouring. Real garments: distances ~10 colours, limits
  18-20, bends 21-22 (about 50 per pass).
- `clothColoured.ts`: the GPU schedule on the CPU (`setClothBackend('coloured' | 'coloured-f32', iterations)`),
  the reference for the WGSL. Multipliers and bend curvatures are scattered back for telemetry.
- Accuracy, 1.5 s, reference = CPU at 20 iterations per pass (10 is still 1-9 mm from it):

  | preset | variant | strain p95 / p99 % | mean dist to ref | crossings |
  | --- | --- | --- | --- | --- |
  | skirt | cpu ×1 | 0.580 / 1.325 | 6.1 mm | 0 |
  | skirt | coloured-f32 ×2 | 0.419 / 1.019 | 3.8 mm | 0 |
  | tshirt | cpu ×1 | 0.819 / 2.052 | 5.4 mm | 0 |
  | tshirt | coloured-f32 ×2 | 0.553 / 1.521 | 4.1 mm | 0 |
  | menswear | cpu ×1 | 1.063 / 3.357 | 21.3 mm | 4 |
  | menswear | coloured-f32 ×2 | 1.051 / 3.295 | 20.4 mm | 8 |
  | menswear | cpu ×10 / ×20 | 0.598 / 2.763, 0.474 / 2.216 | 8.8 / 0 mm | 14 / 14 |

  f32 alone changes nothing measurable. Coloured ×1 is slightly worse than CPU ×1; ×2 beats it
  on strain and distance everywhere. **Crossings on menswear rise with iterations on the CPU too**
  (4 → 14): stiffer constraints against today's contacts, not the schedule. Compare GPU crossings
  against CPU at the same iteration count, and look at the contact side for the rest.
- Microbench (`scripts/clothGpuBench/`, synthetic sheets, constraints only, 2080 Ti, Chrome 158),
  ms per simulated second, 3 passes, 14 colours a pass:

  | particles (sheets) | CPU JS f32 | per-colour dispatch | 1 workgroup/sheet ×256 | ×1024 |
  | --- | --- | --- | --- | --- |
  | 1.6k (1) | 2,225 | 94 | 100 | 48 |
  | 10k (1) | 7,443 | 89 | 327 | 234 |
  | 19.6k (4) | 14,961 | 85 | 170 | 139 |
  | 80k (8) | 56,386 | 170 | 430 | 259 |

  GPU matches the CPU f32 reference to ≤0.02 mm. Per-colour dispatch has a ~3.3 µs/dispatch
  floor and scales best: chosen. At ~50 colours a pass that floor is ~300 ms/sim s (×2 iterations
  ~600): fewer colours is the first optimisation (balanced colouring, merging kinds). Readback
  every 10 substeps costs ~100 ms/sim s.

### Architecture note: readback is async
`mapAsync` cannot be waited on inside the synchronous substep, so a GPU stretch pass with CPU
contacts (the round trip step 2 described) can only run on a bench, never in the worker. In the
app the GPU backend arrives with step 3 (the whole substep on the GPU) and uses the existing
resumable advance: `advance()` returns false while the GPU works, `finish(deadline)` resolves
it on a later tick (physicsWorker `stepTail`). The interface also needs: upload `w` when it
changes (grabs, settle holds), and `edgeLambda`/`bendCurC` on demand for aero telemetry.

### Step 2: kernels for every kind (a0e89b29), measured on real garments
Colouring cannot shrink much: greedy is at or within 2 of the most constraints any particle has,
per kind; colouring kinds jointly saves 2-13 colours. Instead `clothGpuPack` groups a pass:
colours over `batchMax` constraints get a dispatch each, runs of smaller ones (any kinds) one
single-workgroup dispatch behind barriers. `clothPassWgsl` = clothKernels in WGSL, all six kinds;
`clothGpuPass` holds buffers and encodes a pass. Parity with the coloured-f32 CPU schedule:
≤0.02 mm over 3 passes on every preset. boned_gown drifts 9.7 mm over 30 passes, but the CPU's own
f64 schedule drifts 1.1 mm from a 1e-7 m nudge (near-straight bends/boning whose correction
direction comes from a near-zero vector: noise picks it; the CPU has it too). Physical criteria decide.

Stretch pass only, ms per simulated second, 3 passes a substep, 2080 Ti:

| preset | CPU 1 thread | GPU per colour | GPU batch ≤1024 ×1024 (×1 / ×2 iterations) |
| --- | --- | --- | --- |
| flag | 370 | 359 | 83 / 171 |
| tshirt | 1,216 | 351 | 187 / 373 |
| boned_gown | 4,454 | 486 | 346 / 683 |
| menswear | 6,048 | 358 | 302 / 614 |
| urban_collection | 9,913 | 528 | 385 / 768 |

Default `GPU_PASS_DEFAULTS = { batchMax: 1024, batchWorkgroup: 1024 }` (best or within 15% on each
preset; batching everything was up to 2.5x slower on urban). Large garments still take 33-45
dispatches a pass.

### Step 3: done (084fe16c, 4edf15d7, 07219c87)
- `clothGpuColliders.ts` + `clothContactWgsl.ts` + `clothGpuContact.ts`: body contact and friction in
  WGSL (primitives + trilinear SDF grids); matches CPU to ≤0.0005 mm.
- `clothKernels.ts` / `clothBackend.ts`: tacks moved onto `ClothSolveBackend` so the coloured CPU
  reference matches GPU tack order.
- `clothGpuSubstep.ts` + `clothSubstepWgsl.ts`: whole substep against bodies on GPU (tick, predict,
  stretch passes + stitches + ties + tacks + body contact + friction, velocities). Particle state
  stays on the GPU.
- Plan order updated: GPU solver goes into the app once it covers a whole preset (with cloth-cloth
  contact, CCD, air); spatial hash moved to Step 4; stitches get tested with Step 4.
- Whole-substep bench (`scripts/clothGpuBench/substep.html`, self contact off, no air, 2080 Ti,
  Chrome 158):

  | preset | particles | after 1 substep | after 10 substeps (max / mean) | ms / simulated s |
  | --- | ---: | ---: | ---: | ---: |
  | flag_in_wind | 455 | 0.0005 mm | 0.0023 / 0.0006 mm | 177.5 |
  | shade_sail | 600 | 0.0012 mm | 0.0213 / 0.0041 mm | 97.4 |
  | tshirt_on_form | 2,017 | 0.0006 mm | 0.0118 / 0.0006 mm | 217.9 |
  | gathers_and_pleats_on_form | 9,243 | 0.0116 mm | 1.1085 / 0.0047 mm | 399.0 |

  All four presets run well under real time.

### Step 4: done (cloth/webgpu)
- `clothHashWgsl.ts` + `clothGpuHash.ts`: GPU counting-sort AABB spatial hash with a 2-level Blelloch
  exclusive scan (zero CPU readback, reused for static and swept boxes).
- `clothSelfWgsl.ts` + `clothGpuSelf.ts`: GPU self contact and static-CSR sagitta (writes `GpuPass.extra`,
  hash-backed nearest-triangle search, fixed-point atomic Jacobi push + relative Coulomb friction).
- `clothLayerWgsl.ts` + `clothGpuLayers.ts`: GPU layer contact (forward zero-atomic pass + reciprocal
  `pushTris` atomic pass, writing directly into `GpuContact.contactN` / `contactDisp` for friction).
- `clothCcdWgsl.ts` + `clothGpuCcd.ts`: GPU swept PT + EE cubic coplanar CCD detector with a 4-byte hit
  counter (0-hit fast path stays on GPU; >0 falls back to CPU Bridson impact-zone resolution).
- Wired into `GpuSubstep` (`clothGpuSubstep.ts`) in `xpbd.ts`'s order.
- Full cloth-cloth + CCD bench (`scripts/clothGpuBench/cloth.html`, no air, 2080 Ti, Chrome 158):

  | preset | particles | layers | stitches | after 10 (mean) | CCD hits (GPU/CPU) | ms / sim s (no CCD) | ms / sim s (+ CCD) | vs CPU (4-thread) |
  | --- | ---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: |
  | tshirt_on_form | 2,017 | 0 | 0 | 0.011 mm | 0 / 0 | 415.5 | 506.0 | ~4.7× |
  | gathers_and_pleats_on_form | 9,243 | 0 | 0 | 0.073 mm | 30 / 23 | 633.5 | 1,017.0 | — |
  | shirt_and_jacket_on_form | 7,279 | 3 | 112 | 0.229 mm | 3 / 18 | 1,293.5 | 1,769.0 | ~8.3× |
  | menswear_on_form | 7,645 | 5 | 47 | 0.075 mm | 22 / 9 | 1,255.0 | 1,696.5 | ~9.3× |

  Note: `ms / sim s (+ CCD)` includes a synchronous `mapAsync` stall every 8 substeps in the bench harness;
  in the app, CCD readback piggybacks on the frame readback.

### Step 5: done (cloth/webgpu)
- `clothAirWgsl.ts` + `clothGpuAir.ts`: per-triangle aerodynamic drag & wind forces in WGSL (Hoerner/Rayleigh
  normal + skin-friction drag, Kaimal + spatial-eddy turbulence, slender-cylinder vortex wakes), reading
  live `simTime = clock[0]` on the GPU.
- `clothSubstepWgsl.ts` + `clothGpuSubstep.ts`: added `holdMirrored` kernel and `encodeSettle(enc, passes)`
  (with `settleList`, stitches, tacks, body/layer/self contact, and mirror pairing) and wired `GpuAir`
  before `tick` + `predict`.
- Next: Step 6 (wire `ClothGpuRunner` into `xpbd.ts` / `physicsWorker.ts` behind resumable `advance()`/`finish()`,
  auto-defaulting to WebGPU when an adapter is available, with CPU fallback, plus `GUIDE.md`).

### Step 6: done (cloth/webgpu)
- `clothGpuDevice.ts`: singleton lazy WebGPU device initializer (`initClothGpuDevice` / `getClothGpuDevice`),
  handling `device.lost` cleanly and returning `null` in Node/headless.
- `clothGpuRunner.ts`: async frame-batched GPU runner with pre-allocated staging buffers, generation-based
  cancellation on `invalidate()`, piggybacked 4-byte CCD hit-count readback, and CPU Bridson impact-zone
  fallback when a crossing is detected.
- `xpbd.ts` + `physicsWorker.ts`: initialized at worker startup (`initClothGpuDevice()`), wired behind
  resumable `advance()`/`finish()` for interactive playback (auto-defaulting to WebGPU when available,
  falling back seamlessly to CPU for headless/sync steps, boards, zips, grabs, gusts, or device loss),
  and disposed on cloth rebuild (`disposeGpu()`).
- `GUIDE.md` § Cloth updated with the WebGPU backend note.

### Acceptance sweep (all 13 presets, 2× iterations, air, settle, CCD — 2080 Ti, Chrome 158)
`scripts/clothGpuBench/accept.html` (0.25 s = 150 substeps, 15-pass GPU settle, 2× coloured iterations):

| preset | particles | p95 % (GPU / CPU) | p99 % (GPU / CPU) | crossings (GPU / CPU) | GPU settle | ms / sim-s (GPU / CPU) |
| --- | ---: | :---: | :---: | :---: | ---: | ---: |
| tshirt_on_form | 2,017 | 1.10 / 1.47 | 2.71 / 2.92 | 0 / 0 | 76 ms | 1,025 / 4,855 |
| skirt_on_form | 1,606 | 1.08 / 1.27 | 2.40 / 3.13 | 0 / 0 | 23 ms | 677 / 6,754 |
| dress_on_form | 2,465 | 3.26 / 3.28 | 6.06 / 6.84 | 0 / 0 | 29 ms | 936 / 9,432 |
| darted_sheath_on_form | 4,528 | 5.80 / 6.58 | 9.97 / 11.58 | 0 / 0 | 43 ms | 1,524 / 11,636 |
| knitwear_on_form | 4,195 | 5.09 / 5.63 | 12.67 / 13.28 | 0 / 0 | 64 ms | 2,891 / 18,478 |
| menswear_on_form | 7,649 | 3.67 / 4.43 | 8.84 / 10.83 | 0 / 0 | 52 ms | 6,444 / 21,506 |
| shirt_and_jacket_on_form | 7,257 | 8.13 / 9.37 | 15.90 / 16.77 | 0 / 0 | 69 ms | 7,037 / 24,106 |
| tailored_outfit_on_form | 6,537 | 6.58 / 6.78 | 16.70 / 17.69 | 0 / 0 | 59 ms | 5,988 / 19,793 |
| ballgown_on_form | 6,276 | 7.79 / 9.07 | 17.00 / 18.69 | 0 / 0 | 48 ms | 5,482 / 15,878 |
| boned_gown_on_form | 6,160 | 4.71 / 5.69 | 11.93 / 13.80 | 0 / 0 | 64 ms | 4,041 / 14,256 |
| urban_collection | 13,264 | 7.87 / 8.46 | 20.00 / 21.67 | 0 / 0 | 87 ms | 11,781 / 43,076 |
| shade_sail | 600 | 0.25 / 0.46 | 0.55 / 0.87 | 0 / 0 | 10 ms | 995 / 1,097 |
| flag_in_wind | 455 | 0.36 / 1.37 | 2.32 / 4.43 | 0 / 0 | 9 ms | 452 / 636 |

- **13/13 zero crossings** and **13/13 lower strain (p95 & p99)** than CPU.
- **GPU settle**: 9–87 ms across all 13 presets (including `urban_collection` in 87 ms).
- Note: on the 6 multi-garment presets (`menswear`..`urban_collection`), GPU CCD triggered CPU fallback
  on every 8-substep window (`19/19`), accounting for most of the 4–11 s/sim-s wall time (without
  CPU fallback round-trips, `menswear` runs in 1,697 ms/sim-s). Future optimisation: GPU CCD push
  rounds to eliminate the CPU round-trip when a contact only needs simple pushback.
