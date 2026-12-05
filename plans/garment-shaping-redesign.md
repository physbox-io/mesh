# Next-Session Plan: Garment Sculpting & 2D/3D Shaping Redesign

Context: In the 2026-12-05 audit, we applied quick fixes (cross-seam stroke continuity, live stroke preview dots, dab coalescing, `PatternPieceSvg` drag-capture & dynamic viewBox, auto-pause on sculpt/draw, and disabled-state fixes on dart/insert checkboxes). The deeper architectural redesign below is deferred to a dedicated session.

## 1. Two-Phase Interactive 3D Garment Sculpting
- **Problem:** Today every `pointerup` triggers a full 2–5 s `modelShell` + MJCF + XPBD pre-drape rebuild, strokes pick on the *draped* mesh but apply to the *un-draped* SDF shell (causing centimetres of drift on skirts/sleeves/hems), "Draw in" clamps at `min(off, rest)`, and scalar SDF inflation collapses under gravity on soft fabrics.
- **Redesign:**
  1. **Live 60 fps mesh deformation**: During sculpting, deform the live 3D cloth mesh directly on the main thread (radial normal inflate/deflate, directional grab/move, smooth, and erase brushes) accumulating into a session buffer with undo/redo per stroke.
  2. **Vertex-correspondence back-projection**: Map picked `flexvert` indices back to their un-draped `shell.points` / `flat.uv` coordinates instead of raw draped world `[x, y, z]`, eliminating draped-vs-shell spatial drift.
  3. **Deferred "Apply & Re-drape"**: Consolidate the session's net displacement field into clean `draft.sculpt` / pattern outline updates and trigger a single worker rebuild when the user clicks Apply (or pauses sculpting).
  4. **Explicit auto-dart preview/toggle**: Surface `sculptDarts` (Gaussian curvature > 0.14 rad) with a visual indicator and toggle instead of silently slicing darts.

## 2. Pop-Out / Split-Pane 2D Pattern Editor
- **Problem:** `PatternPieceSvg` is cramped inside a 260 px sidebar with 30–48 unlabeled handles, no zoom/pan, no edge labels (`neckline`, `armhole`, `side`, `hem`), no seam-length matching (editing one panel doesn't update its sewn mate, causing puckering), and no self-intersection guard in `warpPiece`.
- **Redesign:**
  1. **Dedicated resizable 2D Pattern Viewport** (split-pane or modal alongside 3D viewport) with zoom/pan, mm grid/rulers, symmetry axis, and edge labels.
  2. **Corner-first / Bézier handle simplification** (10–16 clean handles by default instead of 30–48 dense dots).
  3. **Live seam-length matching**: Highlight sewn edge pairs with length deltas (mm) and offer optional synchronized editing of both sides of a seam, plus triangle-inversion/self-intersection guard in `pieceOutline.ts:warpPiece`.

## 3. Interactive 3D Gizmos for Curves, Planes, Darts & Unified Pin-and-Arrange
- Render existing `draft.curves`, `draft.seams`/`cuts`, and `draft.darts` directly on the 3D garment as selectable overlays with draggable control handles (reusing `CurveControlHandles` from `SceneLayer.tsx`).
- Expose cut-plane normal/tilt, front/back, and landmark X offset in `GarmentPlanesPanel` (fixing hardcoded back-facing cut planes and uneditable `Princess seams`) with a translucent 3D plane preview.
- Unify `ClothArrangePanel` (currently buried in the Physics tab) with live `useClothGrab`: let users drag/pin live simulated cloth interactively and bake the pinned/pulled state into `cloth.arrange` in one click.
