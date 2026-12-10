# Agent Guidelines

## 1. Browser testing and telemetry
- **Pair-Programming Rule**: Never execute automated browser testing scripts during pair-programming sessions. Always present layout changes, UI enhancements, and functional updates directly for manual approval.
- **No External Browser/Puppeteer Spawning**: Do not launch Puppeteer, Playwright, or separate headless browser instances to test web apps or inspect state. Use the MCP tools instead.
- **Use MCP Endpoints First**: Use the MCP tools (e.g. `detect_apps`, `physics_get_state`, `physics_get_scene_summary`, `circuit_get_state`, `send_command`) to verify simulation state.
- **Use Viewport Screenshots**: To check layout, alignment, or rendering, call `physics_get_screenshot`.
- **No Source Hacks for Debugging**: Do not modify application source files to inject temporary telemetry or debug logs. Use the MCP protocol surface.

## 2. Shell environment (WSL on a Windows host)
- **PowerShell vs Bash Redirection**: When executing commands via `run_command` (default shell is PowerShell on Windows), do not use `> /dev/null` in top-level commands; PowerShell treats `/dev/null` as the Windows file `C:\dev\null`. Wrap bash redirections inside `wsl -e bash -c "..."` or use `| Out-Null` / `$null`.
- **Statement Separators**: Do not use `&&` in top-level PowerShell command strings. Wrap chained bash commands in `wsl -e bash -c "cmd1 && cmd2"`.
- **WSL Path & Context**: Run Linux/WSL operations through `wsl -e bash -c "..."` or target `/Ubuntu-20.04/home/boab/...` WSL paths.
- **No `npx` Usage**: Do not use `npx` to execute commands. Run local binaries directly (e.g. `./node_modules/.bin/vitest`) or package scripts via `npm run <script>` inside the WSL environment.

## 3. Task boundaries & CI/CD ownership in multi-agent runs
- **CI/CD Failure = You Fix It**: Whenever a CI/CD run or repo-wide check (`tsc -b`, `npm run lint`, `vitest`, `npm run build:image`, or Cloud Build) fails on `main` — even if the failure was introduced by another commit or touches files outside your initial task scope — diagnose and fix it so CI/CD turns green and deploys cleanly.
- **Cancel Superseded CI Runs**: When pushing a follow-up commit or CI fix to `main` while an earlier GitHub Actions run is still `in_progress` or `queued`, cancel the superseded run (`env -u GITHUB_TOKEN gh run cancel <id>`) so the latest commit starts immediately instead of waiting behind an obsolete run.
- **Respect Uncommitted Concurrent Edits**: Do not overwrite or `git add -A` uncommitted working-tree files actively being edited by another local agent; stage explicit paths/hunks only (`git add <paths>`) and revert only accidental local edits of your own (`git checkout <file>`).
- **Verification Before Push**: Always use `./node_modules/.bin/tsc -b --noEmit` (never bare `tsc --noEmit`, because the root `tsconfig.json` uses project `references` with `"files": []`), and **wait for `tsc`, `eslint`, and targeted `vitest` to exit `0` after the final edit** before `git push` (never push while a typecheck/lint task is still running).

## 4. Companion MCP server (`~/physbox_mcp`) & repo conventions
- **Read `CLAUDE.md` and `GUIDE.md`**: Consult `CLAUDE.md` at the repo root for repo-wide traps and multi-file sync checklists.
- **Keep `~/physbox_mcp` Aligned**: The companion MCP server lives at `~/physbox_mcp` (`/home/boab/physbox_mcp`, **not** `~/physics`). Whenever you add or modify MCP commands, tool arguments, or `mcp-docs.json` in `~/mesh`:
  1. Update `~/physbox_mcp/physbox_mcp/mcp-docs/physics.json` to stay aligned with `mcp-docs.json`.
  2. Update `~/physbox_mcp/physbox_mcp/server.py` if tool signatures, docstrings, or payload mappings changed, and run `~/physbox_mcp/venv/bin/pytest ~/physbox_mcp/tests`.
  3. Check `src/components/systemInstructions.txt` so the in-app copilot prompt stays consistent with MCP docs.
  4. Restart the running `server.py` process if live MCP tool schemas/docs need to reload.
- **Intentional Product & API Conventions**:
  - **No "Download .nc" in Relief Carve UI**: Omitting a `.nc` download button in `ExportReliefCarveModal` is an intentional product choice (Mesh streams directly to the machine) — do not flag it as a bug or add one.
  - **JS `camelCase` vs Python `snake_case`**: `camelCase` in Mesh JS/TS/UI and `snake_case` in Python `physbox-mcp` tool signatures (translated to `camelCase` on the wire) is the intended convention. Only flag `camelCase` parameters *inside Python MCP tool signatures* as an inconsistency.

## 5. Fabrication, casting & molding option design
- **Check Sibling-Method Parity**: Whenever adding or updating a placement or geometry override (e.g. `sprue_at_mm`, `riser_at_mm`, `parting_from_base_mm`, `pull_direction`, `draft_mode`) on one casting/molding method, check whether sibling methods (`sand`, `lost-pla`, `rigid` clamshell, `silicone` pour box, `slip` cast, `add_draft`, `set_cast_prep`, and `physics_add_simulation(kind='mold_cast')` chains) should support it too — and wire it end-to-end (exporter → MCP bridge → UI panel → `~/physbox_mcp` → `mcp-docs.json` / `physics.json` → `systemInstructions.txt`).
- **Never Silently Drop or Fall Back on Caller Options**:
  - Every parameter validated in an MCP handler (`castCommands.ts`, `slipCommands.ts`, `moldWorkerClient.ts`) must actually be assigned to `options` or explicitly rejected with an actionable error.
  - Reject invalid enum values instead of silently falling back to defaults, and accept common UK/US spelling variants (e.g. `'centre'` / `'center'`) where applicable.
  - Emit a warning when a caller passes method-specific options that do not apply to the chosen method (e.g. sand-only args on `lost-pla`, or `placement='overlay'` on unsupported chains).
- **Guard User-Placed Features Against Overlaps & Disabled-State Side Effects**:
  - When two user-placed features can collide (e.g. `sprue_at_mm` and `riser_at_mm`), check clearance and warn if they overlap or leave an unprintable/unrammable wall.
  - Gate optional feature overrides behind their enable flag (e.g. `riserWanted`) so disabled features never silently steer other geometry.

## 6. Acoustics, instrument presets & audio lifecycle
- **Never Fake Instrument Geometry**: Every acoustic instrument preset must use real physical 3D geometry — hollow CSG chambers (`csgEnabled: true`), real CSG fingerholes/soundholes/windways/labium windows, and finger pads/keys aligned to the exact CSG hole coordinates (never solid primitives with decorative floating pucks). Exclude mouthpiece/windway/labium CSG cuts from side-breach detection and keep padded-hole deduplication tight (`~0.035` axial tolerance) so genuine unpadded breaches still leak.
- **Verify Actual Audio Parameters Across All Playing States**: When authoring or modifying acoustic presets or solvers, write tests that assert real synthesis outputs — not just compilation:
  - For struck/Tet-FEM resonators, verify `resolveTwoBodyImpact` yields audible fundamental gain, physical RT80 `decaySec`, `radiationScale`, and coupled `bodyIr` (watch for $\sqrt{\sigma_k}$ pressure vs $\sigma_k$ power normalization, downstream `decaySec` clamps in `voiceSympathyPool.ts` / `modalAudioProcessor.js`, and soft spherical `plastic` mallet `tauC` spectral zeros).
  - For wind instruments, measure `extractBoreWaveguide` across **every** fingering/key state (`0..N` open holes) to confirm `breachFactor === 0`, monotonic pitch progression, and no accidental octave jump to a higher chamber mode.
- **Gate Play-Start on Acoustic Bakes & Silence Synchronously on Stop**:
  - Do not start stepping physics in `togglePlay()` (or worker-recycle resume paths) while WebGPU stereo IR bakes or off-thread 3D Tet-FEM jobs are still pending (`hasPendingAcousticBakes()`).
  - Stopping or pausing the simulation must call `silenceAllLiveAcoustics()` synchronously and immediately zero both `wgGain` and `voiceGain` (never rely solely on async store subscribers or slow `setTargetAtTime` ramps for continuous wind/bowed voices).
- **Parallel Adversarial Review Before Push**: For multi-file physics/acoustics changes, run a read-only reviewer subagent in parallel with tests to catch cross-module integration gaps (e.g., new voice banks missing live IR hot-swap or play-gate bypasses).
- **Derive Geometry-Dependent Physics From the 3D Object First**: Never hardcode acoustic parameters in worklets when they can be computed from 3D geometry (e.g. Benade tonehole-lattice cutoff, bell-flare formant Q, hole-to-bore radiation ratio, 3D `cane_reed` cantilever cutoff & slit air, brass `mp_cup`/`mp_shank` Helmholtz cutoff & lip Q, flute/ocarina `labium_window` Bernoulli jet length, thin drumhead thickness & 3D `snare_wire` bands, and string-to-fretboard 3D action height). Include exciter/wire geoms (even `role: 'visual'`) in bore/string cache signatures so live 3D edits invalidate caches and update sound immediately.
- **Expose All Lumped Acoustic Voicing Constants for the VST (No Worklet Magic Numbers)**: Any non-geometric lumped micro-material or performer voicing constant (e.g. `feltHardness`, `feltHysteresis`, `soundboardBloomMs`, `hammerKnockGain`, `unisonDetuneCents`, `sympatheticResonance`, `vibratoRateHz`, `vibratoDepth`, `reedStiffness`, `breathSmoothingMs`, `snareStrainerTension`, `rimshotSensitivity`) must be typed on `src/types/scene.ts`, registered in `src/utils/sceneUnits.ts`, wired end-to-end into the AudioWorklet, and exposed in `AcousticTuningCard.tsx` (do not include global studio reverb in per-instrument VST params).
- **Hold Heavy Parallel Tests/Lint During Interactive Audio Auditioning**: While iterating interactively on instrument timbre while the user auditions in the browser, verify changes with lightweight single-process Node scripts (`node --check` / standalone PCM checks) and wait until the user asks (or before pushing) to run `tsc -b`, `eslint`, and multi-worker `vitest`, since CPU saturation causes AudioWorklet dropouts.
