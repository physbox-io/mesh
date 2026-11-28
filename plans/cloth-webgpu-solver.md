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
