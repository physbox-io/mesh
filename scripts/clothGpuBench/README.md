# Cloth GPU bench

Timing WebGPU cloth kernels needs a real GPU: WSL's Chromium only has SwiftShader. Serve this
folder from WSL and open it in the Windows browser; every result is POSTed back and appended to
`results.jsonl` (or `$BENCH_OUT`).

    python3 -I scripts/clothGpuBench/server.py 5191        # then open http://localhost:5191/

- `index.html` — synthetic sheets: per-colour dispatch vs one workgroup a sheet.
- `garments.html` — real presets through `src/utils/cloth/gpu`. Needs `garments.js` and
  `dumps/<preset>.{json,bin}` beside it (both ignored by git):

      npx rolldown scripts/clothGpuBench/garments.ts -o scripts/clothGpuBench/garments.js -f esm
      DUMP_DIR=scripts/clothGpuBench/dumps PRESETS=tshirt_on_form,menswear_on_form npx vitest run tests/clothGpuDump.test.ts

- `contact.html` — body contact and friction (`clothGpuContact`) against the CPU's, from the same dumps
  (`<preset>.contact.{json,bin}`); bundle `contact.ts` to `contact.js` the same way.

- `substep.html` — whole substeps against bodies (`clothGpuSubstep`: prediction, passes, stitches, ties,
  tacks, body contact, friction, velocities) against the CPU's own substep on its coloured f32
  schedule, self contact off and no air (`<preset>.substep.{json,bin}`, `SUBSTEP_PRESETS=`).

- `cloth.html` — Step 4 full cloth-cloth substeps (self contact, layer contact, stitches, tacks, body
  contact, friction) + swept GPU CCD every 8 substeps (`<preset>.full.{json,bin}`, `FULL_PRESETS=`).

`?quick` runs a short version; `garments.html?presets=a,b` picks presets.
