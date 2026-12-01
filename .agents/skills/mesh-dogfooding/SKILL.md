---
name: mesh-dogfooding
description: >-
  Run a multi-subagent Mesh dogfooding session where N subagents each get an isolated
  git worktree, Vite dev server, and headless Chromium tab, build assigned parts using
  only Mesh MCP tools (no local code generation), audit visual fidelity and/or exported
  CNC G-code & machining proposals, and report back for a coordinator audit and fix pass.
  Use when the user asks for a dogfooding session or parallel end-to-end Mesh workflow testing.
---

# Mesh Multi-Agent Dogfooding Workflow

## 1. Coordinator Setup & Subagent Launch

1. Check that ports `5181..518N` are free (`ss -tlnp | grep -E "518[0-9]"`), and locate the Linux Chromium binary (e.g. `/home/boab/.cache/ms-playwright/chromium-1140/chrome-linux/chrome`).
2. Launch all `N` subagents in parallel via `invoke_subagent` with `TypeName: "self"` and `Workspace: "share"` (creates an isolated git worktree per subagent).
3. Assign each subagent:
   - A distinct **project brief** (design + fabrication workflow to exercise).
   - A unique **Vite port** (`5181`, `5182`, ...), **CDP port** (`9221`, `9222`, ...), and **Chrome profile dir** (`/tmp/mesh-dogfood-518X`).
   - An export output folder under `<artifactDir>/scratch/<slug>/`.

## 2. Subagent Environment & Isolation Rules

Include these exact setup steps in every subagent prompt:

1. **Symlink `node_modules`** (untracked in git worktrees):
   ```bash
   [ -e node_modules ] || ln -s /home/boab/mesh/node_modules node_modules
   ```
2. **Start Vite** as a background daemon (`IsDaemon: true`):
   ```bash
   ./node_modules/.bin/vite --port 518X --strictPort
   ```
3. **Launch headless Chromium** with hardware GPU WebGL and MCP bridge port `3142` (`IsDaemon: true`):
   - **On WSL2 (recommended — uses native Windows D3D11 GPU, avoids 2022 Linux Mesa `d3d12_dri.so` shader-link SIGSEGV):**
     ```bash
     "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe" \
       --headless=new --ignore-gpu-blocklist \
       --use-gl=angle --use-angle=d3d11 \
       --window-size=1280,800 --remote-debugging-port=922X \
       --user-data-dir="C:\Temp\mesh-dogfood-518X" \
       "http://localhost:518X/?mcpPort=3142" < /dev/null
     ```
   - **Fallback on headless Linux without Windows Chrome / GPU passthrough:**
     ```bash
     /home/boab/.cache/ms-playwright/chromium-1140/chrome-linux/chrome \
       --headless=new --no-sandbox --disable-gpu-sandbox \
       --use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader \
       --window-size=1280,800 --remote-debugging-port=922X \
       --user-data-dir=/tmp/mesh-dogfood-518X "http://localhost:518X/?mcpPort=3142"
     ```
4. **Session routing (critical):**
   - Call `list_sessions` and pick the `sessionId` whose `href` contains `localhost:518X`.
   - **Never** call `use_session` (pinning is global across agents).
   - **Always** pass `session: "<sessionId>"` on every `physics_*` MCP tool call.
   - **Never** touch the user's live tab (`mesh.physbox.io` or `localhost:5175`).

## 3. Subagent Dogfooding Rules (Two-Stage Visual Critique)

- **Mesh MCP tools only:** Build, inspect, DFM-check, simulate, and export strictly through Mesh MCP tools. Do not write local Python/Node/SCAD scripts to generate geometry or meshes.
- **Report-only on Mesh bugs (default):** Do **not** edit Mesh source code inside subagent worktrees unless the coordinator explicitly requests live fixes. Work around blockers where possible and log all bugs, timeouts, friction, and MCP doc gaps in your report so the coordinator can deduplicate and fix them once on `main`.
- **Stage 1 — Part Hero Review (pause before mold/export):**
  1. Model and color/paint the assigned part to match its reference image with high fidelity (`watertight: true`).
  2. Frame a **tight 3/4 hero close-up of the part itself** (filling ~65–75% of the viewport, matching the reference angle — not a distant expanse of tooling). In a fresh browser tab, warm the path-tracer shader once with `physics_get_screenshot(render=true, prepare_only=true)`, then capture in **ray-traced Render mode** (`physics_get_screenshot(clean=true, render=true, render_samples=64)`).
  3. Pause and send the hero screenshot path, camera pose, and `sessionId` to the coordinator for visual approval (leave Vite + Chrome running).
- **Stage 2 — Fabrication & Export (after coordinator approval):**
  - Run DFM (`physics_check_dfm`), build fabrication tooling/molds/simulations, export deliverables to `<artifactDir>/scratch/<slug>/`, add a scene note card (`physics_set_note_cards`), leave Vite + Chrome running, and report back (`sessionId`, screenshot paths, tool sequence, timings, DFM/export summary, and deduplicatable bugs/doc gaps).

## 3B. CNC / Relief G-Code Audit Mode (when testing machining/relief workflows)

When dogfooding CNC machining or relief carving (rather than visual hero renders), skip complex photo references and use **basic canonical geometries** designed to stress-test toolpath edge cases:
- **Canonical geometry matrix:** steep slopes + narrow valleys/slots (`2–3 mm`), recessed pockets with sharp 90° corners, thin ribs (`1–1.5 mm`) + deliberate overhangs/undercuts, shallow terraced medallions, and circular/compact cut-through shapes.
- **Audit Mesh's default proposal first:** Call `physics_export_relief` / `physics_export_machining` with minimal args first and critique the proposed tools, strategies, stepdowns, feeds, warnings, and depth/scale modes before sweeping overrides.
- **Required parameter sweeps:** Test `roughing_tool_dia_mm > finishing_tool_dia_mm` vs equal diameters (catches rest-layering blowups), `cut_through_mm > 0` with `holding_tabs: true` in both `skip` and `carve` background modes, `v_bit`/`flat`/`ball_nose`, `vertical_scale_mode` (`auto`/`model`/`fill`/`proportional`), `roughing_enabled: false`, and `material: 'aluminium'`.
- **Mandatory G-code audit script (audit-only, never geometry generation):** Write a small Python auditor in `<artifactDir>/scratch/<slug>/` to parse every exported `.nc` file and flag:
  1. `G0` lateral rapids below `Z = 0` or `G0` vertical plunges into uncut stock.
  2. Straight vertical `G1` plunges `> 1.5×` stepdown or excessive plunge-rate (`F_plunge`) zigzag travel.
  3. Holding-tab severing or incomplete perimeter cutouts (`cut_through_mm > 0`).
  4. Silent post-`T2 M6` Z-origin shifts, out-of-bounds X/Y/Z moves, or missing retract/spindle-off before tool change.
  5. Pass-count or runtime explosions when changing roughing bit diameter, strategy, or material.

## 4. Coordinator Visual Critique, Audit, Fixes & Release

1. **Strict Stage 1 Visual Critique (do not rubber-stamp):**
   - Compare every subagent's close-up ray-traced **Render mode** hero shot side-by-side against its reference image.
   - Explicitly audit: **surface decoration/relief**, **handle/appendage shape & cross-section orientation**, **lip/rim profile**, **attachment joins/fillets**, and **color/glaze boundaries**.
   - If any clear discrepancy exists, send concrete revision instructions via `send_message` and re-inspect before approving Stage 2.
2. **Audit Tool Calls, Workflows & MCP Docs:**
   - Check whether subagents used native Mesh tools cleanly, where they retried or hit schema mismatches, and update `mcp-docs.json`, `~/physbox_mcp/physbox_mcp/mcp-docs/physics.json`, `~/physbox_mcp/physbox_mcp/server.py`, and `src/components/systemInstructions.txt` as needed.
3. **Fix All Actionable Findings, Verify Before Push & Watch CI/CD:**
   - Fix **all** actionable machining, optimality, and UX bugs surfaced by the dogfooding session on `main` before closing out — do **not** defer verified bugs into a "Remaining Backlog / Recommended Follow-Ups" table unless the user explicitly defers them.
   - Wait for `./node_modules/.bin/tsc -b --noEmit`, `eslint`, and targeted `vitest` tests (plus `~/physbox_mcp/venv/bin/pytest` if `physbox_mcp` changed) to exit `0` **after the final edit** before running `git push`.
   - Have a read-only `research` subagent review the final commit(s) before pushing.
   - Push `main` (and release `physbox-mcp` if changed), cancel any superseded CI runs (`env -u GITHUB_TOKEN gh run cancel <id>`), watch GitHub Actions to green, and verify Cloud Build (`gcloud builds list`).
4. **Clean Up & Report:**
   - Stop temporary Vite + Chrome processes, kill finished subagents to remove worktrees, copy all final reference/hero/Stage-2 screenshots into `<artifactDir>`, and present a visual gallery artifact highlighting the **ray-traced hero renders** alongside the audit and landed fixes.
   - **Image embedding rule:** Copy images into `<artifactDir>` and embed them using **relative paths** (`![caption](./image.png)` on its own line — never `/absolute/path`, `file:///`, `carousel`, or fenced code blocks) so they render inline in the artifact viewer.
