# Posed Bent-Elbow Sleeves: Root Cause & Hypotheses for Next-Level Draping

## What Happens Today at High `elbowBend` (e.g. `80°`)

`garmentShell.ts` builds the initial 3D shell (`points`) on the **posed** implicit union (`min(d_upperArm, d_forearm) - off = 0`), then computes the 2D pattern reference (`cut`) by unbending points back to `DRAFT_ELBOW = 15°` via `formCarry`.

On an `80°`-bent arm of sleeve radius `R ≈ 75–95 mm`:
1. **Boolean-union miter swallow (`2 R tan(θ/2)`)**: Inside the concave crook, the upper-arm and forearm cylinders intersect along the bisecting miter plane at `s = jointAt ± R tan(40°) ≈ jointAt ± 65–80 mm`. Around `130–160 mm` of true sleeve tube length lies *inside* the union of the two cylinders and disappears from the 3D surface.
2. **Discontinuous medial-axis jump**: Points just above vs. just below the miter crease (`~15 mm` apart in 3D) project onto `ls.posed.closest(p)` at `jointAt - 30 mm` vs. `jointAt + 30 mm`, concentrating ~`60 mm` of 2D rest length into a narrow `15 mm` 3D band (`4x` axial compression) while leaving the rest of the bicep/forearm at `1x`.
3. **Current mitigation (`garmentShell.ts`)**: Conforming midpoint subdivision splits compressed miter-crease triangles down to `< 0.95 * hMax` in `cut` and seeds an outward normal cosine wave (`WAVE_M = 36 mm`) so zero-gravity `settle` folds outward rather than Euler-buckling into single-triangle spikes.

## Hypotheses to Make Posed Sleeves Truly Perfect in a Future Session

1. **Hypothesis A — Draft-First Kinematic Pose Draping (Eliminate Boolean-Union Miter Swallow Completely)**:
   - Instead of extracting `points` from the 80°-bent implicit union (which destroys `2 R tan(θ/2)` of inner-crook topology and forces `cut` to reconstruct it discontinuously across a miter seam), extract and mesh the sleeve shell **on the `15°` drafted arm (`l.straight`)** where `points === cut` has uniform, isotropic `~20 mm` triangles and zero compression.
   - Then **kinematically bend** the form from `15°` to `m.elbowBend` over ~20–30 fast XPBD pre-settle substeps (interpolating bone colliders `15° -> 80°`, identical to how a real human bends their arm inside an already-sewn sleeve!).
   - *Why this is the gold standard*: Real sleeve creases form by axial sliding + circumferential hoop tension as the joint bends; kinematic joint articulation distributes excess crook cloth naturally up the bicep and down the forearm, respects fabric bending stiffness (`taffeta` puffer baffles vs. `jersey` hoodie vs. `rib` cardigan), and eliminates `formCarry` medial-axis projection artifacts altogether.

2. **Hypothesis B — Continuous Arc-Length Reparameterization Across the Crook (`s` Monotonicity)**:
   - If keeping single-shot static `points` construction (no animated pre-bend), replace `ls.posed.closest(p)` inside `[jointAt - R tan(θ/2), jointAt + R tan(θ/2)]` with a smooth harmonic/geodesic axial coordinate `s(p)` solved along the sleeve surface from `armhole` (`s = 0`) to `cuff` (`s = sleeveLen`).
   - Map `points[i]` onto an explicit **cylindrical accordion tube** outside the arm collider whose axial compression ratio `ds_3d / ds_cut` is spread smoothly over `±100 mm` around the elbow (`~0.75x` everywhere instead of `0.22x` on one miter line), with 2–3 analytical outward bellow lobes (`r(s) = r0 + A sin²(...)`) whose arc length matches `ds_cut` to within `< 5%` before `settleNow()` even starts.

3. **Hypothesis C — Default Mannequin Pose (`FIGURE_DEFAULTS.elbowBend`)**:
   - `FIGURE_DEFAULTS` currently sets `elbowBend: 80` (`armAngle: 45`), holding forearms nearly horizontal in front of the torso. Standard dressmakers' / LookBook studio forms use a relaxed `20°–30°` elbow bend (`dartedSheath` uses `25°`). Keep `80°+` in pose/dart/two-piece-sleeve tests (`garmentDraftPose.test.ts`, `garmentTwoPieceSleeve.test.ts`), and consider whether `25°–35°` is a better studio default once Hypothesis A is in place.

## Follow-Up Notes (2026-12-02)

1. **Physical Realism of Garment Construction vs. Analytic Shell Carry**:
   - `kinematicSleeveBend.ts` currently drafts on `15°` and carries the sleeve onto a refilleted `R_turn = R_sleeve + 18 mm` tube before `ClothSim.settleNow()`. While visually clean and free of lining poke-through, analytic pre-deformations and shell-first construction can still introduce physically impossible initial states compared to sewing flat cut panels around a real articulated skeleton and bending the limb kinematically inside the XPBD solver. Revisit full physical-first construction / articulated-bone XPBD pose draping in a dedicated pass.
2. **Collar / Lapel on `shirt_and_jacket_on_form`**:
   - The jacket collar and lapel fold on `shirt_and_jacket_on_form` sit/crease awkwardly near the neckline/break. Needs a dedicated collar/lapel geometry & settle audit.
