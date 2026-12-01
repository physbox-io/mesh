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
