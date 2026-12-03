# Cloth Paradigm Redesign: Sleeves, Lining & Articulated Pose Draping

## Problem Statement

Coarse `~22 mm` SurfaceNets shells pre-posed on an `80°`-bent arm, paired with a separate `2.6 mm`-offset duplicate lining mesh, produce three structurally coupled defects:

1. **Jagged triangular elbow notches ("tin-foil crumple")**: A `~350 mm` sleeve circumference has only ~14–18 triangles around it (`H_MAX = 25 mm`). Any `15 mm`-radius elbow fold forces a `22 mm` triangle to crease sharply, and its flat chord sagitta (`~4.8 mm`) exceeds the `2.6 mm` lining gap.
2. **Duplicate-mesh lining poke-through**: Simulating a separate coarse satin tube `2.6 mm` inside a coarse woven tube at the same `ClothModel.layer` guarantees interpenetration under bending and gravity.
3. **Static pre-posed shell vs. real kinematic bending**: Extracting a 3D shell on an `80°`-bent arm swallows `2 R tan(θ/2) ≈ 130–160 mm` of inner-crook tube length into a sharp miter crease; static analytic pre-bending produces physically impossible initial states instead of letting cloth slide axially and crease naturally as the elbow bends.

---

## Three-Pillar Ground-Up Architecture

### Pillar 1 — Composite Two-Sided Lined-Shell (Zero Lining Poke-Through)
- **Composite physics (`src/utils/cloth/clothFabricData.ts`)**: Add `lined(outer, lining)` combining outer + lining areal density (`ρ_o + ρ_l`), thickness (`t_o + t_l`), membrane tensile stiffness, unfused parallel-plate bending rigidity (`B_o + B_l`), and mass-weighted damping.
- **Single simulated shell, full 2D lining/facing pattern parity (`src/utils/cloth/clothModel.ts`)**:
  - When `lining` is enabled and `!hasQuiltPuff` (`!(quilting && quilting.puff > 0)`), apply `lined(pm, liningMat)` to lined shell panels & lined attached pieces, remove the `liningRoom` inflation from `standLayer`, and emit **pattern-only** `ClothRenderGroup`s (`particles: [], tris: []`) for all lining & facing pieces while preserving `flat` (`uv`, `outline`, `edges`, `ids`, `mirror`, `strain95`, `grain`) and `cut.joins`.
  - Keep physical inner lining meshes only when `quilting && quilting.puff > 0` (lofted chambers).
- **Two-sided inside-face rendering (`src/utils/cloth/garments.ts`, `src/components/scene/ClothLayer.tsx`)**:
  - `garmentPieceInside()` falls back to `liningSettings(draft)` (`rgba`, `material`, `pattern`) when `draft.lining` is enabled and `!role` (explicit `inside` overrides).
  - `ClothLayer.tsx` skips `vertnum === 0` pattern-only flexes and adds lining half-thickness to `clothPieceHalfThickness`.
- **Result**: Mathematically zero lining poke-through, ~45% fewer simulated vertices on lined jackets, 100% intact 2D SVG/DXF patterns, BOM yardage, and `pieceDetails`, and unskips `tests/garmentHoodAndSewOnLining.test.ts`.

### Pillar 2 — Fine Isotropic 2D-Pattern Sleeve Remeshing (`~11 mm`)
- **Keep `garmentShell` coarse (`H_MAX = 25 mm`)**: Preserves fast 3D SDF, `surfaceNet`, `coarsenSurface`, LSCM/ARAP flattening, and all `shellInvariants`.
- **2D isotropic remeshing (`src/utils/cloth/sleeveRemesh.ts`, hooked in `src/utils/cloth/clothModel.ts`)**:
  - Post-`flattenPanel`, remesh sleeve panels (`sleeveL*`, `sleeveR*`) in 2D UV space at `step = 0.011 m` (11 mm) using a 60° equilateral triangular lattice + constrained Delaunay (`delaunay.ts`).
  - Keep all coarse boundary/seam vertices as fixed constrained boundary points (so armhole seams stay 1:1 welded to the bodice, keeping `addSeamBends`, `patternNotches`, `sewOnSleeve`, and `trimPoints` intact), while passing interior darts as constrained edges/holes.
  - Lift interior 2D vertices back to 3D via barycentric interpolation on the coarse flattened triangles.
  - Preserve exact mirror pairing: remesh canonical `+x` sleeve (`sleeveL*`) only, reflect `u -> -u` with reversed winding for `sleeveR*`, keeping `flat.mirror` intact.

### Pillar 3 — Articulated-Bone Kinematic Pose Draping inside XPBD (CPU & WebGPU)
- **Draft sleeves at `DRAFT_ELBOW = 15°` (`src/utils/cloth/garmentShell.ts`)**:
  - When `|form.elbowBend - DRAFT_ELBOW| > 1°` and the garment covers `armL`/`armR`, map arm-region draft inputs `form.elbowBend -> DRAFT_ELBOW` via `reposeDraft` and build the shell on `draftForm = { ...form, elbowBend: DRAFT_ELBOW }`.
  - Result: `points === cut` on arms (uniform isotropic triangles, 0.0% pattern drift across `0°..130°`, zero miter swallow).
- **Articulated arm colliders with zero per-substep SDF rebuilds (`src/utils/cloth/kinematicArmRig.ts`, `src/utils/cloth/clothWorld.ts`)**:
  - Because `LimbPath` forearm points (`s >= jointAt + tl`) undergo an exact rigid rotation about `(P_elbow, axis)`, split each arm into two cached `SdfGrid`s:
    - `upperArm_sdf` (`s ∈ [0, jointAt]`, capped at `P_elbow`): stationary (`M_body`).
    - `forearm_sdf` (`s ∈ [jointAt, palmLen]`, capped at `P_elbow`): rigidly rotated by `M_forearm(β) = M_body * T(P_elbow) * R(axis, β - β_ref) * T(-P_elbow)`.
  - Existing `thumbL/R` and finger `SdfGrid`s share `M_forearm(β)`.
  - Gate via `worldInit[ci]` (honored by both CPU `clothKernels.ts` and WebGPU `clothContactWgsl.ts`): articulated colliders active during the kinematic bend, then swap to the monolithic posed `armL/R` `SdfGrid` at `β === m.elbowBend`.
- **Smoothstep kinematic bend in `ClothSim.settleNow()` & `settleNowAsync()` (`src/utils/cloth/xpbd.ts`, `src/utils/cloth/gpu/`)**:
  - After initial `15°` relaxation & sewing, smoothly ramp `β(k)` from `DRAFT_ELBOW` to `m.elbowBend` over `K = clamp(ceil(|Δβ| / 2), 24, 60)` substeps (`~2°/substep`, ~1.5 mm wrist motion/substep), maintaining exact L/R mirror symmetry (`holdMirrored` + `holdMirroredVel` on both CPU and WebGPU), followed by a brief fine `CLOTH_SUBSTEP` settle on the final posed arm SDF.
  - `arrange` pulls execute after the kinematic bend completes.

---

## Follow-Up Items (Out of Scope for This Pass)
- `shirt_and_jacket_on_form` collar/lapel fold geometry & settle audit (tracked in `plans/posed-sleeves-hypotheses.md`).
- Optional per-triangle `insideSelf` facing/turn-up material split on `clothSlabGeometry` for open lapels and turned-up hems/cuffs.
