// Shared between App.tsx (UI preset dropdown) and useMCPBridge.ts (MCP LOAD_PRESET
// handler) so both paths produce the same note card for a given built-in preset
// instead of App.tsx's copy silently diverging from — or simply not being reachable
// from — the MCP bridge.
import { bodyLocalMatrix, transformBox, type Box3Like } from './bodyWorld';

export interface NoteCard { id: string; markdown: string; minimized: boolean; x: number; y: number }

/** The geom fields the bounding-box estimate reads; any SceneGeom qualifies. */
export interface BoundsGeom {
  type?: string;
  size?: number[];
  pos?: number[];
  quat?: number[];
  euler?: number[];
  csg?: string;
  fromto?: number[];
  vertices?: number[];
  renderVertices?: number[];
}

/** The node fields the note-card helpers read; any SceneNode qualifies. */
export interface BoundsNode {
  id?: string;
  name?: string;
  width?: number;
  depth?: number;
  height?: number;
  radius?: number;
  majorRadius?: number;
  tubeRadius?: number;
  geoms?: BoundsGeom[];
  /** Body-local offset of a child, and the children measured relative to it. */
  pos?: number[];
  quat?: number[];
  euler?: number[];
  children?: BoundsNode[];
}

/** The accessors App.tsx hangs on `window` for the MCP bridge and the copilot. */
interface PhysicsGlobals {
  _physics_getNoteCards?: () => NoteCard[];
  _physics_setNoteCards?: (cards: NoteCard[]) => void;
  _physics_store?: { getState: () => { sceneGraph?: { nodes?: BoundsNode[] } } };
}

export const PRESET_NOTE_CARDS: Record<string, string> = {
  tshirt_on_form: `# A t-shirt, drafted to fit\n\nA front, a back, two set-in sleeves and a neckband, cut from a pattern drafted to the **dress form's measurements**, then sewn and draped as MuJoCo cloth.\n\n## Try it\n- Press **Play**: the pieces are sewn round the form, weightless, then fall into place\n- Select the **form** to change its measurements (chest, waist, hip, height, arms); the shirt is redrafted to fit\n- Select the **shirt** to change its ease, sleeves and fabric\n\nCloth costs more than solids to simulate, so it plays in slow motion.`,
  dress_on_form: `# A dress, drafted to fit\n\nA sleeveless A-line dress: a woven front with side bust darts and a back, shaped in at the waist and flared from the hip, drafted to the **dress form's measurements**, then sewn and draped as MuJoCo cloth.\n\n## Try it\n- Press **Play** to sew and drape it\n- Select the **dress** to change its length, flare, sleeves and fabric, or swap it for a t-shirt or skirt\n- Select the **form** to change its measurements; the dress is redrafted to fit`,
  urban_collection: `# Urban collection\n\nTwo looks side by side, every garment built from the same general parts. A **puffer jacket** quilted with drawn seams and sculpted channels, over belted shorts, a neckerchief tied under it and a cap with a stiff peak. A **hoodie** with its hood pulled up, drawstrings and a front pocket, over cut-off jeans with a ragged hem, and a leather handbag on the arm.\n\n## Try it\n- Press **Play**: everything is sewn and settled first, then it hangs and moves\n- Drag the puffer's **zip slider** up and down, or drag any cloth to pull it\n- Select a **form** and change its pose (arms, elbows, feet, knees): the clothes follow\n\nCloth costs far more than solids to simulate, so it plays in slow motion.`,
  menswear_on_form: `# Jeans, t-shirt and leather jacket\n\nThree layers on a male form, each drafted to its measurements: jeans next to the body, a jersey t-shirt over them, and a leather jacket over that, its zip undone and studs round the neckline and cuffs. No layer passes through another.\n\n## Try it\n- Press **Play** to sew and drape the outfit\n- Drag the jacket's **zip slider** to do it up or undo it as it runs\n- Select a garment to change its fit, length or fabric; select the **form** to change its measurements or pose`,
  shirt_and_jacket_on_form: `# Shirt and jacket\n\nA shirt under a single-breasted jacket, both collared from the draft. The shirt's collar stands on a band of its own, buttoned at the front, with a fall folded over it; the jacket's fronts turn back into notched lapels from the top button, its collar running round from one lapel to the other.\n\n## Try it\n- Press **Play** to sew and drape both\n- Select the **jacket** to change its lapels (break, width, notch) or collar (stand, fall)\n- Select the **form** to change its measurements: both are redrafted to fit`,
  tailored_outfit_on_form: `# Tailored outfit\n\nThree layers showing the garment add-ons: denim trousers with patch pockets, belt loops and a buckled leather belt drawn in; a spandex top cut smaller than the body, with a printed pattern and elastic cuffs; and a rib-knit cardigan buttoned down the front, with a chest pocket and gathered cuffs and hem.\n\n## Try it\n- Press **Play** to sew and drape the outfit\n- Select a garment to change its trims, pockets, elastics or fabric\n- Select the **form** to change its measurements`,
  knitwear_on_form: `# Knitwear\n\nGarments that go round a limb: a knit hat over the crown in six panels, a sock on each foot, and leg warmers over the socks, each a tube round its own stretch of the limb.\n\n## Try it\n- Press **Play** to sew them on\n- Select one to change which limb it goes on, how far along it runs, and whether it closes at the end\n- Select the **form** to change its measurements or pose`,
  skirt_on_form: `# A flared skirt\n\nA woven skirt hung from a waistband on a female form, flared from the hip and drafted to the form's waist and hip.\n\n## Try it\n- Press **Play** to sew it and let it fall into folds\n- Select the **skirt** to change its length, flare, fabric or ease, or add pleats or gathers at a seam\n- Select the **form** to change its measurements`,
  ballgown_on_form: `# Ballgown\n\nA taffeta ballgown to the floor, with a train and batwing sleeves cut deep from the waist to a narrow cuff, and a large velvet bow folded from one ribbon and sewn onto its back.\n\n## Try it\n- Press **Play** to sew and drape it\n- Select the **gown** to change its length, train, flare or sleeves\n- Select the **form** to change its measurements`,
  boned_gown_on_form: `# Boned gown\n\nA strapless gown under a cropped velvet spencer, every part from the draft: princess seams to the hem, a zip done up the centre back, steel bones in the bodice's seams, and a hoop round the skirt near the floor in a seam of its own. The spencer's left front laps over the right on a button stand.\n\n## Try it\n- Press **Play** to sew and drape it\n- Drag the gown's **zip slider** to undo it\n- Select the **gown** to change its bones or hoop`,
  darted_sheath_on_form: `# Darted sheath dress\n\nA fitted woven dress shaped by darts alone, on a form with its elbows bent: double-ended back waist darts, and on each three-quarter sleeve an elbow dart across the bend and a dart down over the cap.\n\n## Try it\n- Press **Play** to sew and drape it\n- Select the **dress** to add, move or remove darts\n- Select the **form** to change its elbow bend: the darted sleeves follow`,
  gathers_and_pleats_on_form: `# Gathers and pleats\n\nFullness sewn in: a dress whose skirt is gathered into its bodice at a waist seam, twice the waist's length of cloth, with release tucks up the back bodice; and a skirt knife-pleated from a yoke, the pleats stitched down 10 cm and falling open below.\n\n## Try it\n- Press **Play** to sew and drape both\n- Select a garment to change its fullness: gathers, knife, box or inverted pleats, how much, and how far they are stitched\n- Select a **form** to change its measurements`,
  shade_sail: `# Shade sail\n\nA 4 m knitted shade cloth sail, cut 4% small with curved edges and tied to four posts of two heights, so it twists into a saddle.\n\n## Try it\n- Press **Play**: the corners wind in to the posts and tension the sail\n- Select the **sail** to read the pull on each corner: what the posts and fixings must carry\n- Set **Wind** in Settings: it blows on the sail as on a flat plate, square-on and across, and the corner loads climb with it\n\nThe loads are an estimate for sizing, not an engineering sign-off: the simulated cloth is a little stretchier than real HDPE, which reads them somewhat low.`,

  cut_tutorial: `# Making an Exact Part

An empty scene. You build everything below in ten short steps, about twenty
minutes. Every size here is a number you type.

---

## 1. Say the size, don't drag it

Click **Lattice** in the left sidebar: a 40 mm cube, with the modelling tools open.

- Press **2** (Select), drag a box around the whole cube to catch all eight corners.
- In **Dimensions**, type \`60\` into the X **Size** box, Enter.

It stretches to 60 mm about its own middle. **At** moves the selection instead of
resizing it. Works on a face, an edge, a loop or a handful of corners.

*The grid is 0.1 mm, so a typed number lands on it: ask for 6.35 and the box
reads back 6.4.*

---

## 2. Cut a hole where you point

- Press **2** and click the **top face**.
- **Cut → Hole**, then type \`6\` into **Ø mm**.
- Press **Done** to leave the tools and see it.

A 6 mm bore, straight through. The hole goes where you clicked, square to that
surface.

---

## 3. Depth means depth

Select the part; the same **Cut** controls are in **Boolean Modifiers** on the right.

- Press **Thru** to turn the through-hole off.
- Type \`10\` into **Deep mm**.

10 mm into the material, measured from the surface under the hole.

---

## 4. Now check it

Cut a second hole 30 mm from the first, then measure the pair.

- Press **D**. The mode chip at the bottom-left says *Measure · Distance*.
- Click near the middle of one hole, then near the middle of the other.

It snaps to the nearest feature rather than the click itself: corners, edge
midpoints, the axis of a cylinder, and the centre of any circle the surrounding
surface lies on. Two rough clicks give you centre-to-centre, and the label shows
the diameter it found on the way. This works on boolean results and imported
meshes, where the hole is only a rim of triangles.

- **A** measures an angle instead: one arm, the corner, the other arm.
- Click off the part, or press **Esc**, to clear the reading. **Esc** again puts
  the tape away.

*The viewport still orbits on the right mouse button the whole time, so left-click
is free for picking.*

---

## 5. Any surface, any angle

- **Edit Lattice** again. Press **3** (Extrude) and drag the **+X side face** out ~40 mm.
- Extrude the **top of that new arm** up ~40 mm. You have an L.
- Press **2**, click the **top of the tall arm**, press **S**, move inward, click.

The four walls under it are now slanted.

- Click one slanted wall → **Cut → Hole**.

Square to that wall. Try the same on the **low arm's top**: a 10 mm hole there
is 10 mm into *that* arm, not measured from the tall one.

---

## 6. Round things are polygons, and that is fine

A circle here is a polygon rounded onto the 0.1 mm grid, within 0.05 mm of the
true arc.

- Press **4** (Circle). Click a point on the top face for the centre, move out,
  and watch the chip count the diameter. Click again to keep it.
- Press **3** and drag that round face up. A cylinder.

The **Corners** box decides how many sides. Leave it on **auto** and it works the
count out from the radius, so a 2 mm hole stays light and a 60 mm disc is smooth.
Set it to **6** for a hex boss, **4** for a square post.

What you placed is an ordinary face. Extrude it, select it and type its diameter
into **Dimensions**, mirror it. It behaves like any other face.

---

## 7. Put it on the lathe

Extrude makes prisms. **Revolve** makes turned shapes (a boss, a spigot, a knob,
the bell of a funnel) by taking a profile round an axis.

- Press **1** (Place) and draw an open run of points that is the *side view* of
  the thing you want: start on the axis, come out, curve back in. Press **Esc**
  rather than closing it into a face.
- Press **2** and click along that run, **Shift-clicking** to add each edge.
- In **Revolve**, choose the axis, leave 360, press **Turn**.

Each point's distance from the axis is its radius, so move the profile to set
it. A point sitting *on* the axis becomes the pole: a cone is a two-point
profile. Less than 360° leaves an arc, capped at both ends.

---

## 8. Break the edges

Select an edge and give it a radius.

- Press **2**, click an edge, press **L** to grow it to its whole loop.
- Put \`2\` in **Edge radius**.
- **Chamfer** for a flat, **Fillet** for a round, or press **B** or **R**.

A chamfer stays flat under smoothing. A fillet is rounded by smoothing, so set
**Smoothing 1×** to see the radius you asked for. At Smoothing 0 a fillet looks
the same as a chamfer.

Now go back to step 4 and measure the chamfer.

---

## 9. Booleans in general

A body is a list of shapes, and **Cut** is how you add one that subtracts.

- Drag a **Cube** into the scene, click a face, then **Cut → Dish**.

That is a sphere subtracted from a cube. Both shapes now live on **one body**,
which is what a boolean needs.

In **Boolean Modifiers**, the list shows every shape the body is made of. Switch
one to **subtract** and it becomes a hole; **intersect** keeps only the overlap.
A body must keep at least one adding shape, or there would be nothing left.

**Collision** decides how the result is felt: *Convex sectors* makes a hole real
enough for a peg to pass through; *Source primitives* is exact contact with the
holes filled in; *Convex hull* wraps the whole thing.

---

## 10. Two bodies you already built

- Drag in a **Cube** and a **Sphere**. Move one so they overlap: drag it while
  the simulation runs, or type a position in the panel.
- Click the cube, then **Shift-click** the sphere. Both light up.
- **Combine → － Subtract**.

The sphere turns into a red outline, a hole in the cube where it was sitting,
and one body is left. **Add** keeps both shapes as one body;
**Intersect** keeps only the overlap.

Anything can come in this way: a lattice part, a sculpt, an imported STL. Build
the shape you want to remove, put it where you want it, and subtract it.

---

## Worth a poke

- **Smoothing** 1× or 2× on a lattice with a hole already in it.
- A circle, extruded, then filleted round the top rim.
- **Slot** and **Dish** as well as Hole.
- Move a face the hole sits in. The hole travels with the material.
- Measure between two *corners* rather than two holes, and watch it snap to the
  corner rather than to the face you were nearer.
`,

  empty: `# Blank Scene\n\nAn empty world with just the ground plane.\n\n## Getting started\n- Drag components from the left sidebar into the scene\n- Select a body to edit its mass, size, and material\n- Press **Play** to start the simulation`,

  pendulum: `# Double Pendulum\n\nTwo rigid rods connected by **hinge joints**, exhibiting chaotic motion.\n\n## Physics\n- **Hinge joints** constrain each rod to 1-DOF rotation\n- Small changes in initial angle lead to wildly different trajectories (**deterministic chaos**)\n- Energy is conserved (no damping by default)\n\n## Try it\n- Change the initial angle of either bob to see chaos emerge\n- Add joint damping to watch energy decay`,

  cubes: `# Stacked Cubes\n\nRigid-body stacking with contact forces and friction.\n\n## Physics\n- **Free joints** give each cube 6 degrees of freedom\n- Resting contact is resolved by the **constraint solver** (PGS)\n- Stack height is limited by friction and the solver's penetration tolerance\n\n## Try it\n- Reduce floor friction to watch the stack slide\n- Change cube masses to shift the centre of mass`,

  gears: `# Gear System\n\nAn 18-tooth spur gear driving a 30-tooth one: true involute teeth, module 1.5, 8 mm thick, the same parts *Gears & Drives* makes, ready to print.\n\n## Physics\n- The motor holds the 18T gear at 3 rad/s; the 30T gear turns the other way at **18/30** of that\n- The pair is linked by a **joint equality constraint** at the tooth ratio rather than by tooth contact, which would chatter\n- The pitch circles touch: the centres are m × (z1 + z2) / 2 = 36 mm apart\n\n## Try it\n- Turn on **Dims** to read each gear's teeth, module and pitch diameter\n- Build a different pair from *Gears & Drives* in the Parts palette`,

  machine: `# Gear Train Machine\n\nThree involute gears in a row, **18T → 30T → 42T**, module 1.5. The output gear carries a red arm that sweeps a block off a shelf.\n\n## Physics\n- Each meshing pair is coupled at its tooth ratio; direction alternates down the train\n- Output speed = input × 18/42: the 30T idler in the middle reverses the direction but cancels out of the ratio\n- The gears themselves don't collide (they are coupled); the arm does\n\n## Try it\n- Change the motor speed on gear1 and watch the arm follow at 3/7 of it`,

  rack_pinion: `# Rack and Pinion\n\nA 16-tooth involute pinion on a 40-tooth rack, module 1.5: **rotary motion** in, **linear motion** out. The rack pushes a block along the floor.\n\n## Physics\n- Pinion angle and rack travel are linked by a **joint equality constraint**: travel = angle × pitch radius (12 mm), 75 mm a turn\n- The rack's slide is limited to its own length, so it stops before it runs off the pinion\n\n## Try it\n- Drive the pinion with a script: \`api.applyJointForce('pinion_hinge', 0.2)\`\n- Make the block heavier and watch the motor's torque limit`,

  inclined_plane: `# Inclined Plane\n\nClassic mechanics: a block sliding down a ramp under gravity.\n\n## Physics\n- Net force along the plane: *F = mg sin θ − μmg cos θ*\n- **Static friction** prevents motion when *tan θ < μ*\n- Once sliding, **kinetic friction** is lower than static\n\n## Try it\n- Adjust the wedge angle to find the critical slip angle\n- Change the block's friction coefficient in the properties panel`,
  oval_track: `# Oval Curve Track\n\nA marble circulating on a **banked oval** built from the Curve component, a closed Catmull-Rom spline decomposed into convex box segments.\n\n## Physics\n- **Banked turns**: the −18° bank tilts the contact normal inward, supplying centripetal force\n- Equilibrium speed: *v² = g·r·tan θ*. The marble is launched near this speed\n- Too fast → drifts up the bank; too slow → slides down it (self-correcting within the track width)\n\n## Try it\n- Select the track and **drag the blue control-point handles** to reshape the oval live\n- Adjust Bank Angle in the properties panel and watch the marble's line change\n- Increase the marble's **Launch Velocity** (joint panel) to see it climb the bank`,

  pulley_system: `# Atwood Machine

Two unequal weights on a rope over a single wheel. Acceleration depends on the mass *difference* but inertia depends on the mass *sum*.

## Physics
- Left weight **2 kg**, right weight **1 kg**, joined by an inextensible rope
- Acceleration *a = g(m₁ − m₂)/(m₁ + m₂ + I/r²)* ≈ **3.1 m/s²**, well under free fall
- The rope constrains *x_left = −x_right*, and *x = r·θ* turns the wheel with it
- Travel limits stand in for the rope's length

## Key concepts
- Adding equal mass to *both* sides slows it down without changing the net force
- The wheel's own inertia *I/r²* adds to the system mass, so a heavy pulley matters
- This is a single fixed wheel, so there is **no mechanical advantage** (MA = 1); lifting the load still takes its full weight

## Try it
- Even the masses up and watch it hold still
- Make the difference tiny (2.0 vs 1.9 kg) to slow the acceleration right down
- Increase the wheel's mass to see *I/r²* drag the acceleration below the ideal`,

  volt_gripper: `# Volt Gripper\n\nA jaw on a hinge, made to be **driven from Volt**. Open Volt's **Gripper with Limit Switch** example, press **Link Mesh** there, then **Run** in Volt.\n\n## What drives what\n- A 100:1 gearmotor in Volt's circuit turns **jaw_hinge**. Volt solves the electrics; Mesh does the mechanics — the motor's torque law, its rotor inertia and friction, and whatever the jaw hits\n- A **Mesh Signal** in Volt reads jaw_hinge's angle as a limit switch: at 1.15 rad the sketch brakes the motor\n- While linked, Volt owns the clock and the play button hands it back\n\n## Try it\n- Run it with the block out of the way: the jaw sweeps shut and stops at the switch\n- **Drag the blue block into the jaw's sweep** and run again: the jaw stalls on it, the motor draws its stall current, and the fuse in Volt's circuit blows\n`,
  volt_stepper_dial: `# Volt Stepper Dial\n\nA dial on a shaft, made to be **driven from Volt**. Open Volt's **NEMA 17 Stepper** example, press **Link Mesh** there, then **Run** in Volt.\n\n## What drives what\n- A NEMA 17 on a step driver in Volt's circuit turns **stepper_shaft**: 200 steps a second at 1/4 stepping, 45° one way and back\n- Volt sends the motor's force law, which Mesh applies at the shaft's own angle every step — the stepper's magnetic spring is integrated here, sub-stepped when it needs to be\n\n## Try it\n- Watch the pointer against the red mark: it should turn step for step with Volt's count\n- Give the dial more mass and the motor lags further behind each step, or slips\n`,
  cartpole: `# Cartpole\n\nA cart-pole balancing system controlled by an **LQR controller**.\n\n## Physics\n- The cart slides on a frictionless track (slide joint)\n- The pole pivots on a hinge: an **inverted pendulum**, inherently unstable\n- A **Linear Quadratic Regulator (LQR)** applies horizontal force to keep the pole upright\n\n## Control law\n*F = −(k_x·x + k_v·ẋ + k_θ·θ + k_ω·θ̇)*\n\n| Gain | Value | Role |\n|------|-------|------|\n| k_x | 8.0 | Commanded lean from cart position |\n| k_θ | 40.0 | Vertical catch |\n\n## Try it\n- Increase the pole's mass to stress-test the controller\n- Modify gains in the control script`,

  newtons_cradle: `# Newton's Cradle\n\nConservation of **momentum and energy** in elastic collisions.\n\n## Physics\n- Each ball is a pendulum on a hinge joint\n- Collisions are nearly elastic (high restitution)\n- Momentum is transferred through the stationary balls, so only the end ball swings out\n- *n* balls swung in → *n* balls swing out (momentum + energy conservation)\n\n## Try it\n- Pull back 2 balls instead of 1 and observe the output`,

  suspension_bridge: `# Suspension Bridge\n\nA catenary plank footbridge demonstrating **tension equilibrium** across a hinged chain.\n\n## Physics\n- Ten wooden planks (\`plank_1\`–\`plank_10\`) are chained end-to-end by **hinge joints** between two fixed piers (\`support_l\`, \`support_r\`)\n- The far end (\`plank_10\`) is pinned to \`support_r\` via a **connect constraint** (\`connectTargetId\`)\n- Because the hinges have zero bending stiffness, the span hangs in a **catenary** and carries vertical loads in tension along the chain\n\n## Try it\n- Drop a heavy object onto the middle of the bridge and watch the catenary sag deepen\n- Clear \`connectTargetId\` on \`plank_10\` to release the right-hand anchor and watch the span swing down`,

  paper_plane: `# Paper Plane\n\nAerodynamic flight with **lift, drag, and pitch stability**.\n\n## Physics\n- The wing and both elevons are **aerodynamic bodies** (\`isAerodynamic = true\`)\n- Lift: *L = ½ ρ v² C_L A* where *C_L* depends on angle of attack *α*\n- Drag: *D = ½ ρ v² C_D A*\n- Forces and pitching moments are computed each timestep by the built-in aerodynamic solver\n\n## Key concepts\n- Too steep an angle of attack → stall (lift collapses)\n- Upward-angled elevons at the trailing edge supply nose-up trim and roll damping\n\n## Try it\n- Adjust launch velocity and angle in the joint initial velocity\n- Change wind speed in Environment settings`,

  monkey_head: `# Monkey Head\n\nA physics-active body built from **compound primitive geoms**, no mesh required.\n\n## Physics\n- A **free joint** gives the head full 6-DOF motion: it falls, bounces, and rolls\n- The shape is approximated by ~15 ellipsoids, spheres, and boxes (skull, snout, cheeks, eyes, ears…)\n- MuJoCo computes the **composite inertia tensor** automatically from all geoms\n- Collision is handled per geom, so each primitive has its own contact normal\n\n## Key concepts\n- Compound bodies share one free joint on the root geom\n- Primitives are exact and cheap where they fit. A shape they do not fit can now be a single concave mesh instead: it is broken into convex pieces automatically\n\n## Try it\n- Increase restitution (bounciness) in the geom friction settings\n- Drop it from different heights via Launch Velocity`,

  golden_gate: `# Golden Gate Bridge (Primitive)\n\nA suspension bridge built from **primitive geoms** (boxes and capsules).\n\n## Physics\n- \`gg_towers\` is a static body holding the two towers, the parabolic main cables, and the vertical hangers\n- \`gg_deck\` is suspended between the towers on a spring-damped **ball joint** (\`gg_sway\`) anchored at the overhead cable line (*z* = 0.32 m), so the roadway deflects and sways under load while the towers and cables stay fixed\n- Primitive collision hulls are exact for each box and capsule member\n\n## Try it\n- Drop a free sphere onto the deck and watch the suspended span dip and sway\n- Adjust \`stiffness\` and \`damping\` on \`gg_sway\` to tune the deck's suspension compliance`,

  golden_gate_mesh: `# Golden Gate Bridge (Mesh)\n\nThe same bridge reconstructed with **custom mesh geoms**.\n\n## Physics\n- Deck, towers, and cables are static mesh bodies\n- MuJoCo collides a mesh as its **convex hull**; anything concave enough to be misrepresented by that is broken into convex pieces first, automatically\n\n## Key concepts\n- Mesh vertices authored in Three.js Y-up; Y↔Z swap is automatic\n- Face winding must be outward-facing (CCW viewed from outside)`,

  mesh_collision: `# Mesh Collision Demo\n\nShows a **dynamic convex mesh** (pyramid) interacting with a static ramp.\n\n## Physics\n- The pyramid is a **dynamic mesh** (dynamic: true) with a free joint\n- A pyramid is already convex, so its hull IS the shape and collision is exact\n- A concave mesh would not be: those are decomposed into convex pieces first (**Collision** in the body panel)\n- renderVertices are in raw Z-up space for Three.js rendering alignment\n\n## Key concepts\n- Body position tracks the mesh's **volume centroid** (not the base)\n- Set body_pos.z to centroid height to sit flush with the ground`,

  coin_flip: `# Coin Flip\n\nA probabilistic physics experiment demonstrating **initial condition sensitivity**.\n\n## Physics\n- The coin has a free joint (6-DOF)\n- A control script randomises angular velocity at *t = 0* using \`api.setAngularVelocity()\`\n- Heads/tails outcome is determined by which face is up when it lands\n\n## Key concepts\n- Coin toss is deterministic given exact initial conditions\n- Randomness comes from the random seed applied in the script\n\n## Try it\n- Run headless 1000× via MCP to measure heads/tails ratio`,

  windmill: `# Wind Turbine (Aerodynamic)\n\nA three-blade turbine driven by **aerodynamic lift on the blades**.\n\n## Physics\n- Each blade is marked isAerodynamic = true\n- Lift is computed from relative wind velocity and angle of attack\n- The hub hinge converts blade lift torque to rotational speed\n- Wind is set globally via Environment → Wind X\n\n## Key equations\n*L = ½ ρ v_rel² C_L A*\n*T = L × arm_length*\n\n## Try it\n- Increase wind speed to raise RPM\n- Change blade pitch angle to find optimal attack angle`,

  physics_only_windmill: `# Wind Turbine (No Aerodynamics)\n\nThe same turbine geometry driven by a **direct script torque** instead of aerodynamics.\n\n## Physics\n- Aerodynamic forces are disabled; a constant shaft torque (0.4 N·m) is applied via \`api.applyJointForce('rotor_hinge', 0.4)\`\n- Useful for isolating mechanical rotor inertia and damping from aerodynamic forces\n- Terminal speed is set by hinge damping alone: *ω = τ / d* = 0.4 / 0.05 = 8 rad/s\n\n## Try it\n- Edit the torque in \`rotor\`'s control script or vary hinge damping to verify *ω = τ / d*\n- Compare with the aerodynamic **Wind Turbine** example, where RPM varies with Wind X`,

  traditional_windmill: `# Traditional Windmill (4-Blade)\n\nA four-sail Dutch windmill driven by a **Blade Element Momentum (BEM)** control script and active yaw control.\n\n## Physics\n- The \`rotor\` script integrates lift and drag across 5 radial stations along the 4 sails (*R* = 0.25 m, pitch = 18°) from \`api.getWind()\` and \`api.getJointVelocity('rotor_hinge')\`\n- The \`nacelle\` script runs a PD yaw controller on \`yaw_hinge\` to steer the rotor head into the wind direction\n- Hinge damping on \`rotor_hinge\` represents the milling load\n\n## Try it\n- Change **Wind X / Wind Y** in Environment settings and watch the nacelle yaw into the wind\n- Edit \`pitch\` or \`R_blade\` in the \`rotor\` control script to change the torque curve`,

  drone: `# Quadcopter Drone\n\nThree quadrotors side by side comparing **mast-constrained**, **PD-stabilised**, and **unstabilised** flight.\n\n## Physics\n- Each rotor spins at ±270 rad/s via a velocity actuator while its aerodynamic blades (\`isAerodynamic = true\`) generate upward lift\n- **Mast drone** (\`drone_body\`): constrained to vertical slide and yaw on a test stand\n- **Free stabilised drone** (\`free_drone_body\`): 6-DOF free body whose control script reads \`api.getOrientation()\` and \`api.getAngularVelocity()\` and applies PD restoring torque (\`api.applyTorque\`) to stay level\n- **Unstable drone** (\`unstable_drone_body\`): identical 6-DOF quadrotor with no attitude controller, which tips over and tumbles\n\n## Control law\n*τ = k_p × tilt_error − k_d × ω*\n\n## Try it\n- Adjust \`Kp\` and \`Kd\` gains in \`free_drone_body\`'s control script to tune stability\n- Change rotor actuator target velocity (\`ctrlValue\`) to climb, hover, or descend`,

  boolean_shapes: `# Boolean Cutouts

Four bodies whose shape comes from **subtracting** one primitive from another, dropped onto the floor.

## How they're built
None of these is a special shape type. Each body is just two or three ordinary geoms with one marked \`csg: 'difference'\`, compiled into a mesh by OpenSCAD. The **primitives stay the source of truth**: select a body and every size slider still reshapes it, then the mesh is regenerated.

| Body | Recipe |
|------|--------|
| Ring | ellipsoid − taller ellipsoid |
| Crescent | disc − *offset* disc |
| Hollow cube | cube − three square shafts |
| Chopped cone | cone − box above the cut |

## The physics catch
MuJoCo takes the **convex hull** of every mesh geom, so a hole would not exist for contact and a ring would collide as a solid disc. Each body picks a strategy:

- **Ring, crescent, hollow cube**, \`auto\`: the result is sliced into convex sectors around the hole axis, so the hole is *real*. At 20 sectors the colliders intrude only ~1.2% of the hole radius.
- **Chopped cone**, \`hull\`: exact, because a frustum is already convex.

Sector slicing works about a single axis, so the hollow cube's other two shafts are handled the general way instead — broken into convex pieces by V-HACD. Every hollow shape gets that treatment now, whether or not anything pierces it.

## Try it
- Select a body and drag the **negative shape** around (drawn as a red outline)
- Switch a body's **Collision** mode to \`Convex hull\` and watch the hole stop working
- Drop a small sphere through the ring's hole while it lies flat`,

  bouncy_balls: `# Bouncy Balls\n\n20 multicolored spheres with **high restitution** colliding under gravity.\n\n## Physics\n- Each ball has a **free joint** (6-DOF) and a unique radius (180–270 mm)\n- Uses MuJoCo's **spring-damper contact model**: \`solref=[timeconst, dampingRatio]\`\n- \`solref=[0.04, 0.2]\` = 40 ms contact spring, 20% damping → lively bounce\n- \`dampingRatio < 1\` = underdamped = bouncy; \`= 1\` = critically damped = no bounce\n\n## Try it\n- Use the **Bounciness slider** in the properties panel to tune each ball\n- Change gravity in Environment settings to see low-gravity chaos`,

  openscad_demo: `# OpenSCAD Showcase\n\nA tray whose shape is written as **code**, not dragged out of a palette.\n\n## How it works\n- The body's \`scad\` source is compiled by **openscad-wasm** into a triangle mesh\n- Because MuJoCo collides each mesh as its **convex hull** (which would seal the open top like a lid), the concave tray is decomposed into **convex collider pieces** (floor and four walls) so the cavity stays open to contact\n- Edit the source or sliders and press **Compile** — both the mesh and its convex colliders rebuild to match\n\n## Try it\n- Open the **SCAD editor** on \`scad_container\`, change \`box_size\` or \`inner_size\`, and press **Compile**\n- Drop a sphere in and watch it land inside the cavity rather than on the hull`,

  rope_bridge: `# Rope Bridge\n\nA **cable composite**: 25 linked capsules with a heavy ball dropped onto it.\n\n## Physics\n- MuJoCo expands the composite into a chain of bodies joined by ball joints, welded to the anchor at each end\n- The chain has no bending stiffness, so it hangs in a **catenary** and carries load purely in tension\n- The ball's weight is shared along the span; the shallower the sag, the higher the tension\n\n## Try it\n- Increase the ball's mass and watch the sag deepen\n- Move an anchor apart to pull the rope taut. Tension climbs steeply as it straightens`,

  casting_flask: `# Sand Casting Flask (Cope & Drag)

Two open frames that clamp a sand mould between them. The **drag** sits on the board, the **cope** goes on top, and the parting line between them is where the pattern lifts out.

Each half is a **300 x 300 mm** ring, **60 mm** deep, with a **20 mm** wall — an extruded rectangle with a smaller one subtracted right through it. Because the void passes clean through, each half unwraps as one closed outline with one hole rather than as six shelled faces.

## Why it is here
It is the shape nobody can cut whole. A 300 x 300 slab of 60 mm timber is not something people have in the rack; **60 mm bar is**.

## Try it
- **Export Laser Cut (SVG)**, set the material to **60 mm**, and it reports both halves too big for the sheet.
- Open **Use several stock sizes…** and add a piece about **320 x 40 x 60 mm**.
- Tick **cut parts too big for the rack as joined pieces**. Each half comes off as **four mitred lengths, 300 x 20 mm**, that glue up into the same frame.
- Drop the stock to 18 mm and the export refuses: a flask in 18 mm is not a thinner flask, it is a different depth of mould, and the joints would fit each other perfectly while it happened.`,

  birdhouse: `# Birdhouse (Primitives)\n\nA 6-panel wooden birdhouse constructed out of primitive boxes and a CSG entrance cutout.\n\n## Laser Cutting\n- Designed for **laser cut face unwrapping**\n- Features interlocking **finger joints** or **glue edge** profiles\n- Front panel has a circular entrance hole cut via CSG boolean difference\n\n## Try it\n- Click **Export Laser Cut (SVG)** in the top toolbar to generate laser vector cut paths`,

  birdhouse_scad: `# Birdhouse (OpenSCAD)\n\nA 3D birdhouse model generated from OpenSCAD code.\n\n## Laser Cutting\n- Evaluates OpenSCAD polyhedral mesh into 2D coplanar panel clusters\n- Extracts boundary cutouts and finger joint edges\n\n## Try it\n- Click **Export Laser Cut (SVG)** in the top toolbar to view unwrapped 2D sheet layout`,

  soap_dish: `# Soap Dish (Solid Milling)

An **80 x 60 x 20 mm** soap dish, made to be milled from a solid block. It has work on both faces: an oval **well** in the domed top, and a **pocket** underneath with two ribs across it, joined by a **drain**. Neither face can be reached from the other side, so it is cut in two setups.

## Cutting it
- Open **Solid Machining**. The defaults are two-sided: side A cuts the top, the block is turned over on its two **registration pins**, and side B cuts the underside. Tabs hold the part in its frame until you cut it free.
- **Add Simulation** cuts both programs out of one block and puts the result in the scene. Switch it to **Overlay** to lay it over the model, where a missed area or an over-cut shows.

## Why it is lopsided
The ribs and the drain are **off centre** on purpose. A symmetric part comes out right even when side B is read back to front, so it cannot show the commonest two-sided mistake. This one can: a drain or rib in the wrong place is plain in the simulation.

## Try it
- It is **OpenSCAD**: change its variables (length, well depth, rib width, drain position) and the part and both programs follow.`,
  lattice_bracket: `# Wall Bracket (Lattice Modelling)

A shelf bracket drawn on a grid: a **50 mm** arm off a **60 mm** wall plate, both **5 mm** thick, stiffened by a **4 mm** gusset. Every dimension is a whole millimetre: a lattice vertex is a triple of integers on the grid.

## What it is made of
- One **cage**: six quads pushed out from a side-view outline, plus the gusset's three.
- The mesh you see is *derived* from that cage. Select the body and press **Edit Lattice** to get the cage back.
- Edges around the outline are marked **sharp**, so turning smoothing on rounds the corners and leaves the mounting faces flat.

## Try it
- **Edit Lattice**, pick the *Select* tool (2), click the end face of the arm, then **E**-drag or the *Extrude* tool to make the shelf longer. It moves in whole grid steps.
- Select the top face of the wall plate and press **I**, then move the pointer to size the inset and click to keep it. Then extrude the inner face downward for a recess.
- Select a face and press **S**, then **X**, **Y** or **Z**, to scale it along one axis alone. **G** (or **M**) moves it instead: a whole face, a loop, or a boxful of corners.
- Set **Smoothing** to 1x. The corners round; the flats stay flat, because of the creases. Press **H** on an edge to hold another one sharp.
- Set the grid to **1 mm** and the part is detailed in tenths of a millimetre without any of the coarse work moving.

## Why a lattice and not a primitive
Lattice modelling is for parts like this: exact coordinates and arbitrary topology.`,

  oak_tree: `# Oak Tree

A young open-grown English oak, **3,000 mm** tall with a **3,800 mm** crown. Not sculpted: grown, by a recursive branching rule, so the shape is a record of how it got there rather than a lump pushed into a tree silhouette.

## What makes it an oak
- A short, stout bole that forks **low**, at 1,000 mm of a 3,000 mm tree, with a buttressed flare over the bottom 270 mm.
- Five first-order limbs leaving **near horizontal** from a range of heights, reaching out before they turn up. That candelabra is the thing you recognise an oak by from across a field. All the limbs leaving one whorl would give you a palm.
- Every fork keeps the wood: the children's cross-sections add up to the parent's, so a limb that splits in two drops to about **0.73** of its radius, not half. That one rule is most of why the taper looks right.
- Branches **wander**. Each is drawn in four sub-segments with a little heading jitter, because a branch drawn as a straight tube reads as a broom handle.
- Foliage sits in **discrete clumps at the twig ends**, 2 to 3 lumpy blobs each, so the crown has sky in it. A single green ball on a stick is the classic wrong answer.

## Numbers
| | |
|---|---|
| Height | 3,030 mm |
| Crown spread | 3,790 x 3,820 mm |
| Trunk at the base / flare | 220 / 370 mm |
| Crown to trunk | 16 : 1 |
| Lowest foliage | 990 mm |
| Wood / foliage triangles | 5,850 / 26,320 |

## Try it
- The whole tree comes from one seed. Change the seed passed to buildOakTree and you get a different tree of the same species.
- Raise the starting upward bias from 0.10 and the limbs leave steeply: you get a lombardy poplar.
- Drop the twig threshold below 0.011 for finer branching, at a cost in triangles.

It is scenery — no joint, and neither mesh collides, because the convex hull of a tree is a dome nothing should bump into.`,

  mega_bust_studio: `# Mega Bust & Stress Studio

A **solver stress test** dressed as a sculpture studio: one dense mesh standing still while 30-odd loose bodies fall over around it.

## What is in the scene
| Piece | Bodies | What it is for |
|-------|--------|----------------|
| Classical bust | 1, fixed | 120 x 80 procedural lathe, about **19,000 triangles** |
| Wrecking pendulum | 2 | Hinged arm with a 0.8 kg bob, the heaviest single impact here |
| Collapse tower | 16 | 8 tiers of two blocks, each tier laid across the one below |
| Domino arc | 16 | A 270 degree arc; domino #1 starts leaning 15 degrees |

## Physics
- Every loose body carries a **free joint** (6-DOF), so this is roughly 34 free bodies and a hinge in one contact-rich scene. The number that matters is contacts per step, not bodies
- The bust has **no joint at all**: it is welded to the world and acts as the anvil everything else works against
- Its mesh geom collides as its **convex hull**, so the nose and the undercut of the neck are visual only, so a domino resting against the chin touches the hull, not the face
- The pendulum stand is \`contype: 0, conaffinity: 0\`, so it holds the arm up without ever taking part in a contact
- The hinge is damped at **0.0005**, low enough that the bob keeps swinging back through the wreckage

## Try it
- Press play and leave it: the leaning domino starts the cascade, which reaches the tower
- Watch the **step time** climb as the tower comes down. Peak contact count, not body count, is what costs
- Raise the bob mass and drop it into the tower directly to skip the dominoes
- Turn the friction on the dominoes down and watch the cascade slide out instead of toppling`,

  spaghetti_towers: `# 🍝 Spaghetti Towers

Two towers of dry spaghetti and putty, each with a 50 g weight on top, 20 mm off centre. Nothing is fixed down or glued in the editor: every strand is a separate part, and when you press **play** each one is stuck into the putty balls it reaches.

## Why one stands and one doesn't
Putty doesn't hold a strand rigidly. Lean on a joint and it gives, like a pin. So:
- **Left:** every face is a triangle, and a triangle of pins can't change shape. It stands.
- **Right:** square faces with nothing across them. A square of pins folds into a parallelogram.

## Try it
- Select a putty ball and set **Made of** in its **Joint** card to **Hot glue**. Glue holds rigid, so even the square tower stands.
- Drop the **Putty** tile (left sidebar) where strands meet to make your own joints. Make a ball bigger and it holds more, because more of each strand is buried in it.
- Make the weight heavier and see where it gives.`,

  spaghetti_bridge: `# 🍝 Spaghetti Bridge

A 300 mm span between two tables, made of dry spaghetti and putty, carrying a 100 g weight. It is two Pratt trusses, braced to each other across the deck, the top and the ends, and it just rests on the tables.

Every strand is a separate part. When you press **play**, each one is stuck into the putty balls it reaches, and putty gives like a pin when it's leaned on. The bridge holds because every panel is a triangle.

## Try it
- Make the weight heavier and see where it gives.
- Delete a diagonal: that panel becomes a square, and squares fold.
- Set every joint to **Hot glue** in its **Joint** card and compare.`,

  shatter: `# 💥 Shatter

Five ways for a thing to stop being rigid, all at once. Press **play** and leave it — nothing is scripted, the ball just swings.

## The tower — welds that shear
The courses are welded to each other at **25–120 N** and every one fails. The bottom course holds at **1400 N**, so the ball leaves a stump on the plinth. Standing still those welds carry almost nothing: the tower's weight goes down through the blocks, not through the welds. What breaks them is shear.

## The vase — porcelain that shatters
The ball clips it at about **1.7 N·s**, over its **1.2 N·s** threshold, and it bursts into pieces crowded around the point of impact. The pieces are cut from the vase's own outline and weigh exactly what it weighed. Its two cobalt handles are welded at **12 N** and leave first.

Set **Pieces break: once more** in its Fracture panel and the shards come apart again when they land. It is off by default because each break rebuilds the model, so a cascade hitches.

## The plate — the same blow, twice, with different answers
Two weights, **identical mass, identical drop**. The steel one lands about **10.9 N·s** and craters the plate; the rubber one lands **5.6 N·s**, stays unmarked by the plate and squashes itself instead. Each of the pair damages exactly one thing, and it is not the same thing.

The difference is not the weight, it is the *time*: momentum is momentum, but the soft one spreads it over tens of milliseconds instead of one or two.

The crater is the shape of whatever made it — a flat-ended slug leaves a flat-bottomed pit its own width — and it grows **wider as well as deeper** the harder the blow, so raising the weight or its mass shows.

## The foil — a blow that goes straight through
The spike arrives at about **11 N·s** against a sheet that pierces at **7**, and the material under it is gone rather than pushed aside. Below that it only marks.

## The bracket — steel that takes a set
Off on its own, a shelf arm rigid up to **3 N·m**. The slug dropped on it puts far more through the root, and the arm folds under its own weight and **stays** folded. A spring would come back.

## What is cosmetic, and how to change that
Breaking, shattering and crumpling are real: the solver knows about them. **Dents and holes are not, by default** — the plate looks cratered and the foil looks holed, but contact goes on using the whole original surface, so the spike rests on the hole it made.

Tick **Damage is real, not just seen** on any surface and that stops being true: things fall through its holes, and an edge worn away stops holding what it used to. It is slow on purpose. Damage reaches the solver by rebuilding the model, and the surface must then be broken into convex pieces too — MuJoCo collides a mesh as its convex hull, and a hull fills every crater and every hole straight back in.

## None of it is an edit
The scene still says the vase is whole and everything is welded on. Nothing you save, export or share is changed, and none of it enters the undo history. Press **reset** and it all comes back.

## Try it
- Select any piece for its **Constraints**, **Fracture**, **Denting** and **Crumple Zone** panels
- Raise the plate's yield past 11 N·s and even the steel weight leaves it clean
- Drag the steel weight higher before pressing play, or give it more mass, and the crater grows
- Drop the foil's pierce limit to 3 N·s and almost anything goes through it`,

  california_relief: `# California Relief Map\n\nThe real state, at real proportions, built to be carved into a **150 mm square** block.\n\n## Geography\n- Projected in **EPSG:3310 "California Albers"**, the state's official projection, equal area everywhere on the block\n- Terrain from open 1 km DEM tiles: **-82 m** at Badwater to **3,973 m** on the Sierra crest\n- Carves **104.0 × 120.0 mm**, 1 mm to about 8.8 km\n\n## Relief Carving\n- Height is exaggerated roughly **18×**; at true scale the Sierra would stand 0.5 mm proud and the board would read as flat\n- The lowest 15% of the depth is a plinth, so the coastline steps up from the background instead of fading into it\n- Set **Fit** to *manual, 100%* to keep the 120 mm size\n\n## Try it\n- Click **Export Relief Carve (G-code)**, rough with a 6.35 mm flat mill, finish with a 3.175 mm ball nose`,

  flower_stand: `# 🪴 3ft Flower Stand (Joinery Breakdown)

A **3 ft (915 mm) tall** hardwood flower stand designed for **Bandsaw + Desktop CNC** construction with only wood and PVA glue.

## Dimensions & Structure
| Member | Qty | Dimensions | Role |
|--------|-----|------------|------|
| **Corner Legs** (\`Leg_FL..BR\`) | 4 | 45 × 45 × 891 mm | Vertical posts with upper & lower mortises on two adjacent inner faces |
| **Upper Aprons** (\`Apron_Front..Right\`) | 4 | 250 × 22 × 60 mm (clear) | Support the plant platform; 45° mitered tenon tips where two aprons meet inside a 45 mm leg |
| **Lower Stretchers** (\`Stretcher_Front..Right\`) | 4 | 250 × 22 × 45 mm (clear) | Anti-racking tier 220 mm off the floor |
| **Plant Platform Top** (\`Stand_Top\`) | 1 (splits to 2 planks) | 380 × 380 × 24 mm | Edge-glued top with alignment dowels and seasonal expansion Z-clip slots |

## How to Break Down into Stock & Cuts
1. Open **\`Build\`** on the bottom status bar and pick **\`Timber frame\`**
2. Inspect the **exploded 3D mortise-and-tenon preview**, **stopped edge roundovers**, **sliding CNC window setups** (for the 891 mm legs on a 300 mm CNC bed), and **Per-Part Fabrication Cards**
3. Click **\`Apply Joinery to Scene\`** to replace the block model with the 14 tenoned, mortised, and profiled individual parts`,

  pipe_greenhouse: `# 🌱 Mini Greenhouse

A 1.2 × 1.8 m pitched-roof greenhouse frame, three bays, built from **3/4" Schedule 40 PVC** struts that meet end to end.

## Make it
1. Open **\`Build\`** on the bottom status bar and pick **\`Pipe frame\`**
2. Pick the pipe and the stick length: the cut list packs every strut onto the sticks to buy, kerf included
3. **Add 3D-Printable Hub Connectors to Scene** puts a hub at every joint the hardware store does not sell
4. **Add Simulation** cuts every tube to its listed length and seats it hub to hub, to check the list before you saw`,

  pipe_yard_pub: `# 🍺 Yard Pub Canopy

A 1.8 × 1.2 m canopy over a bar counter, open at the back, built from **3/4" Schedule 40 PVC** struts that meet end to end.

## Make it
1. Open **\`Build\`** on the bottom status bar and pick **\`Pipe frame\`**
2. Pick the pipe and the stick length: the cut list packs every strut onto the sticks to buy, kerf included
3. **Add 3D-Printable Hub Connectors to Scene** puts a hub at every joint the hardware store does not sell
4. **Add Simulation** cuts every tube to its listed length and seats it hub to hub, to check the list before you saw`,

  pipe_carport: `# 🚗 Carport Frame

A 2.8 × 3.9 m carport, four bays under a pitched roof, built from **3/4" Schedule 40 PVC** struts that meet end to end.

## Make it
1. Open **\`Build\`** on the bottom status bar and pick **\`Pipe frame\`**
2. Pick the pipe and the stick length: the cut list packs every strut onto the sticks to buy, kerf included
3. **Add 3D-Printable Hub Connectors to Scene** puts a hub at every joint the hardware store does not sell
4. **Add Simulation** cuts every tube to its listed length and seats it hub to hub, to check the list before you saw`,

  pipe_geodesic_dome: `# 🔺 Geodesic Dome

A 2.4 m geodesic dome of 25 struts at angles no fitting is sold for, built from **3/4" Schedule 40 PVC** struts that meet end to end.

## Make it
1. Open **\`Build\`** on the bottom status bar and pick **\`Pipe frame\`**
2. Pick the pipe and the stick length: the cut list packs every strut onto the sticks to buy, kerf included
3. **Add 3D-Printable Hub Connectors to Scene** puts a hub at every joint the hardware store does not sell
4. **Add Simulation** cuts every tube to its listed length and seats it hub to hub, to check the list before you saw`,

  brick_smoker: `# 🔥 Brick Smoker

A garden smoker drawn to **UK brick** (215 × 102.5 × 65, 10 mm joints): walls half a brick thick, five bricks by four, with a firebox below, a cooking chamber above, a concrete roof slab and a chimney. The openings are sized to the bricks, so it builds from whole bricks.

## Build it in brick
1. Select **Smoker walls**
2. Open **\`Build\`** → **\`Brick\`**: UK standard, stretcher bond
3. Pick **In place of the shape** and **Lay in scene**

It lays **261 bricks**, all whole but **12 half bricks** at the sides of the openings, and asks for a lintel over each opening. The door, slab, lintels and steel stay as they are: only the walls are brick.

## What else is real here
- A steel **baffle** spreads the fire's heat, open at the back for the smoke to rise; the **grate** sits above it
- The steel **door** is on a hinge: select it and push it open`,

  toy_castle: `# 🏰 Toy Brick Castle

A castle 320 mm square, drawn on the 8 mm stud grid of **toy bricks**: four towers, curtain walls two studs thick with battlements, and a gateway with the drawbridge down.

## Build it in toy bricks
1. Select the **Castle**
2. Open **\`Build\`** → **\`Brick\`** and pick **Toy bricks**; untick sizes you have none of, or say how many you have
3. Pick **In place of the shape** and **Lay in scene**

It builds in **538 bricks**, biggest first (173 × 4×10, 121 × 2×10, 117 × 2×2 for the battlements and smaller), in one piece: every brick grips the course below, and the gateway is spanned by bricks reaching the studs either side.`,

  chest_of_drawers: `# 🗄️ Chest of Drawers

Four drawers on **400 mm full-extension ball-bearing runners**, eight runners in all, each opening in turn and closing again.

## What is real here
- Each runner is three steel members on two slides, so a drawer comes out **its own length** and stops
- The drawer boxes are **25.4 mm narrower** than the cabinet inside: 12.7 mm each side, the side space every ball-bearing runner is made for
- The runners are fixed in the cabinet. Each drawer is welded to one runner's slide, and the other runner follows it slide for slide

## Try it
- Press **Play**: the bottom drawer opens first, and each one above it two seconds later
- Select a drawer and change the cabinet's width: the **DFM** check says how far off the side space is, and by how much to change the drawer
- **Make → Parts list** in the bottom bar lists the runners to buy`,

  xy_plotter: `# ✏️ XY Plotter on Linear Rails

A cross-slide plotter: an **MGN15** rail along X carries a printed cross slide, which carries an **MGN12** rail along Y, which carries the pen.

## What is real here
- Both carriages run on slides as long as their rails less their own length, with **hard stops** at the ends
- The rails sit in **rail seats**: 1.5 mm locating channels with a heat-set insert hole at every bolt
- Each axis is driven the way a belt would drive it, by a force held to a **Lissajous** path

## Try it
- Press **Play** and watch the pen trace a 3:2 figure on the sheet
- Select a rail and change its length: its seat, its holes and its travel all follow`,

  stepper_turntable: `# 💿 Stepper Turntable

A **NEMA17** stepper turns a 220 mm platter carried on a **6001 bearing**. Three cubes ride the platter.

## What is real here
- The bearing's inner race is a body of its own on a hinge; the platter is welded to it
- The motor's shaft is coupled to the inner race, and its torque is limited to its **0.42 N·m holding torque**
- The cubes stay on by friction alone (PLA on PLA, about 0.4): the outermost lets go first

## Try it
- Press **Play**: it spins up over nine seconds, then slows
- Swap the motor for a **NEMA23** in its card, and the spin-up keeps pace with the speed asked for`,

  pachinko: `# 🎰 Pachinko

A **360 × 500 mm** tabletop machine, leaning back 8°, that plays itself for as long as you let it.

## What is real here
- A **sprung hammer** comes up between two rails and throws the ball seated on them up the lane. Each shot pulls it back a different distance, so each lands somewhere new
- The ball runs round the **arc** and drops into **212 pins**, two free-spinning **windmills** and three **tulips**
- Everything lands on a **sloping floor** that rolls it back to the hammer. Nothing resets the balls
- The arc and tulips are hollow on the ball's side. They collide as their real curved shape, cut into exact convex pieces
- The front is a real pane: it is nearly invisible, and it is what keeps the balls in

## Try it
- Hold **Space** to pull the hammer yourself, and let go to fire
- Turn on **Render** mode: the neon is real light there, and it falls on the board and the balls
- Select a part and change its **Glow** in the Main tab
`,

  spring_launcher: `# 🎯 Spring Launcher

A ball in a cup on a **Ø16 × 50 mm compression spring**, rate **2 N/mm**.

## What is real here
- The spring's top is on a slide whose stiffness **is** the spring's rate, and it bottoms out at its **18 mm solid height**
- Every four seconds the cup is held down to solid for two seconds, then let go

## Try it
- Press **Play** and watch the ball rise and fall back into the cup
- Change the spring to **Ø20 × 60** (2.6 N/mm) and it throws higher`,

  sealed_jar: `# 🫙 Sealed Jar

A printed jar whose lid seals on a **nitrile O-ring**, in a face groove the app cut to fit the jar's 5 mm wall.

## What is real here
- The groove is the cord's **static gland**: depth and width from the maker's tables, in the middle of the wall
- The ring lies in it, and the **DFM** check measures it against the lid: squeeze, how full the groove is, and whether the lid covers the whole ring

## Try it
- Open **DFM**: the ring **seals**
- Lift the lid half a millimetre: it now says the ring is squeezed too little, and how far to bring the lid back down
- Slide the lid sideways: it says the lid misses part of the ring`,

  bearing_cart: `# 🛹 Skate Bearing Cart

A printed cart rolling down a 10° ramp on four wheels, each on a **608 skate bearing**. Its deck is held on by four **M3 cap screws**.

## What is real here
- Each bearing is pressed into a pocket in its wheel. Its inner race turns on its own hinge and is fixed to the chassis, so the wheel spins about the axle and nothing else
- Each screw sits in a counterbore in the deck, is sized to reach into the tapping hole under it, and holds the deck to the chassis
- Bearings and screws are **bought parts**: they are left out of the print

## Try it
- Press **Play** and watch it roll
- Delete a screw: the deck stays on while another holds it. Delete all four and it comes off at the bottom
- **Parts** lists 4 bearings and 4 screws to buy`,

  extrusion_frame: `# 🏗️ 2020 Extrusion Frame

A 300 mm cube of **20 × 20 T-slot extrusion**, held together by **16 corner brackets**. One upright is **V-slot**, with a wheel carriage running up and down it.

## What is real here
- Each bracket is fixed to one profile and welds the other to it. Take a bracket out and that joint comes apart
- The profiles are drawn as their real section, and weigh what a metre of it weighs

## Try it
- Press **Play**: the carriage rides up and down its post
- **Make → Parts list** in the bottom bar packs the twelve profiles onto the bar lengths extrusion is sold in`,

  marimba_cascade: `# 🎶 Pentatonic Marimba & Chime

A mechanical music-box cylinder and six spring-returned hinged mallets play Edvard Grieg's **Morning Mood** (*Peer Gynt*) on five arch-tuned **rosewood marimba bars** (**C4–D4–E4–G4–A4**) and a **C5 steel chime**.

## Hear & interact
1. Open **⚙️ Environment** (top right) and turn on **Sound**
2. Press **Run** — every note is a real rigid-body mallet-on-bar impact (grab and hold a mallet in the viewport and its note goes silent!)
3. Select any bar and open **Shape → Concert Pitch** to **Tap** or re-tune it`,

  metallophone_carillon: `# 🔔 Steel Glockenspiel Carillon

The metallic sister to the rosewood marimba: six **high-carbon steel glockenspiel bars** (**G4–A4–C5–D5–E5–G5**, Q ≈ 950 for long, shimmering bell sustain) struck by solid **brass mallets** to play **Amazing Grace**.

## Wood vs Steel in Modal Synthesis
- **Rosewood Marimba** (E ≈ 12.5 GPa, Q ≈ 145): warm, woody attack that decays in ~0.25 s
- **Steel Glockenspiel** (E ≈ 200 GPa, Q ≈ 950): bright metallic transient and ~2 s crystalline sustain where consecutive notes ring together into chords!`,

  soundbox_lyre: `# 🎸 Acoustic Soundbox Lyre

Five **80/20 bronze strings** (**C4–D4–E4–G4–A4**) stretched across a hollowed **2.5 L spruce soundbox** with a **Ø52 mm soundhole** (f_H ≈ 122 Hz Helmholtz air resonance), strummed by an oscillating plectrum.

## What is physical here
- **Mersenne's Law + Fletcher Inharmonicity**: pitch comes from wire tension T, gauge, density, and vibrating span L, with transverse MuJoCo stiffness k = 4T/L
- **Bridge → Soundbox Coupling**: string harmonics drive the soundbox's **Helmholtz air mode** and **top-plate mode**

## Try it
- Turn on **Sound** in **⚙️ Environment** (top right) and press **Run** to hear the plectrum strum back and forth
- Select **Spruce Soundbox** → resize \`soundhole\` or \`air_chamber\` in **Shape** and watch the Helmholtz air resonance shift`,

  bowed_cello: `# 🎻 Bowed Cello Automaton (Bach Suite No. 1)

An **80 g Pernambuco & horsehair bow** on a concentric arched-bridge gimbal plays the opening arpeggio of **J.S. Bach's Cello Suite No. 1 in G Major (BWV 1007)** (**G2–D3–B3–A3–B3–D3–B3–D3**) across four standard baritone cello strings (**C2–G2–D3–A3**) over a hollowed **~8.2 L spruce & maple cello body** with **twin CSG f-holes**, while a **3D left-hand finger** stops **B3** on the **A3** string.

## What is physical here
- **Complete 3D Load Path**: strings bear on the **arched ebony nut** (y = +0.295 m) and the **standing arched maple bridge** (R = 86 mm, y = -0.045 m) planted on the **4.5 mm spruce belly**, while \`cello_finger_b3\` stops the **A3** wire at 8/9 scale for **B3 (246.9 Hz)**.
- **Helmholtz Stick-Slip & Schelleng Bow Wedge**: MuJoCo bow sliding speed v_bow, normal rosin force F_bow, and contact station β = x_bow / L drive analytical Helmholtz/Cremer stick-slip harmonics.
- **3D Vibro-Acoustic Impulse-Response Convolution**: Mesh runs a 48 kHz 3D coupled Kirchhoff-shell + FDTD air-cavity simulation directly on \`cello_soundbox\` + \`cello_bridge\` (including the CSG f-holes and 4.5 mm spruce belly) from each string's 3D bridge foot, loading the measured 85 ms impulse response into a WebAudio \`ConvolverNode\`.

## Try it
- Turn on **Sound** in **⚙️ Environment** (top right) and press **Run**
- Grab **Left-Hand Stopping Finger (B3)** with your mouse and hold it off the A-string: all the **B3** notes drop to open **A3 (220 Hz)**!
- Delete or slide **Arched Maple Bridge** (\`cello_bridge\`), or resize \`f_hole_left\` / \`f_hole_right\`, to hear bridge coupling and corpus formants respond live`,

  compliant_flexures: `# 🧬 Compliant Flexures & Snap Toggle

Three **monolithic 3D-printed PETG mechanisms** on one frame — no pins, bearings, or metal springs:
1. **Cross-Strip Flexure Pivot** (left): ±45° crossed leaves giving a frictionless, zero-backlash pendulum hinge
2. **Bistable Von Mises Snap Toggle** (middle): inclined double-arch leaves with **two stable equilibria** (q = 0 and q = 2h₀ ≈ 6.4 mm), flipped back and forth across its snap-through barrier
3. **Serpentine Linear Stage** (right): folded-beam parallel guided stage

## Try it
- Press **Run** and watch the center toggle snap and hold each latched position unassisted between pushes
- Select any of the three moving stages → **Physics → Compliant Flexure** to change leaf thickness, span, or polymer (switching to **PLA** warns about sustained-load creep)`,

  flexures_at_work: `# 🛠️ Flexures at Work

Four printable compliant joints doing real jobs on one bench, each run by real actuators (lead-screw feeders, a lift screw, a servo clamp, a cam motor):

1. **Letter scale — cross-strip pivot**: a frictionless pivot whose spring rate is the calibration. The tray hangs from a stirrup, so a weight reads the same wherever it lands; the dial is marked from the flexure's own stiffness and the needle steps 10 → 20 → 30 g as the feeder adds weights.
2. **Non-return flap — TPU blade hinge**: balls push the flap open and pass; it springs shut against its stop bar and holds the balls that roll back.
3. **Keyswitch — serpentine springs**: an eccentric cam presses the key 5.5 mm, the folded springs return it; the script counts strokes past the 2 mm actuation point.
4. **Shock indicator — bistable arches**: on a drop tester, 10 and 20 mm drops leave it alone; the 50 mm landing snaps the proof mass over and the red flag drops into view. A clamp holds the carriage down while a plunger resets it.

## Try it
- Press **Run**; the log reports when the indicator trips, and the script state counts keystrokes
- Select the **Scale Beam**, **Keycap** or **Shock Indicator** → **Physics → Compliant Flexure** to change a leaf: the scale then reads off its dial, the key's force changes, the trip threshold moves`,

  wind_instruments: `# 🎺 Brass Cornet & Keyed Clarinet Duet

Real-time **1D Kelly–Lochbaum bore waveguide** + **nonlinear reed / lip-reed synthesis** running at 48 kHz (~0.15% CPU):

1. **Grenadilla & Silver Clarinet** (front, bars 1–4): cylindrical bore (λ = 4L, warm woody odd harmonics f, 3f, 5f) with four articulated silver pad keys playing the opening phrase of Beethoven's ***Ode to Joy*** (**G3–D4**).
2. **Folded 3-Valve Spun-Brass Cornet** (back, bars 5–8): continuous folded brass tubing flaring into a Ø112 mm Bessel bell, with three mother-of-pearl piston valves (-2, -1, -3 st) answering ***Ode to Joy*** an octave higher (**G4–D5**)!

## Try it
- Turn on **Sound** in **⚙️ Environment** (top right) and press **Run**
- Hold down a **Silver Key** or **Piston Valve** with your mouse while it plays — the waveguide length and pitch respond live!`,

  percussion_kit: `# 🥁 Timpani, Snare & Crash Gong

Three **2D membrane** and **nonlinear thin-plate** percussion voices spread across the stereo stage, plus **physical felt-pad contact choking**:

1. **Parabolic Copper Kettle Timpani** (left, **F2 = 87.3 Hz**): an enclosed ~18 L spun-copper kettle stiffens the axisymmetric (0,1) head mode while air-mass loading shifts the azimuthal Bessel modes (1,1) : (2,1) : (3,1) from inharmonic 1 : 1.59 : 2.14 into orchestral **1 : 1.50 : 1.99**!
2. **Dual-Head Concert Snare Drum** (center, **G3**): coated batter film over a vented maple shell and bottom mylar snare head, modeling **hard-strike tension pitch-glide** and sympathetic **coiled snare-wire rattle**.
3. **Thin B20 Bronze Crash Cymbal & Felt Choke Arm** (right): high-energy strikes cross the **von Kármán** deflection threshold (w_max / h > 0.5), pumping energy upward over 50–250 ms into shimmering Rossing–Chladni cascade modes — until the hinged **crimson felt damper arm** drops onto the bow at t = 0.96 s and physically chokes the sustain!

## Try it
- Turn on **Sound** in **⚙️ Environment** and press **Run**
- Grab the **Thin B20 Bronze Crash Cymbal** with your mouse right after a crash hit to choke it by hand, or hold the **Felt Cymbal Choke Damper** clear so the shimmer rings out!`,

  singing_bowl_friction: `# 🥣 Singing Bowl & Rolling Chute

Real-time **tribological contact-friction synthesis** driven directly by MuJoCo normal force F_n, slip speed v_slip, rolling ratio, and surface roughness R_a:

1. **Cast-Bronze Tibetan Singing Bowl** (left): a motorized suede-wrapped rosewood **puja mallet** circles the Ø164 mm hollow bronze rim at 1.75 rad/s (F_n ≈ 1.4 N). Circumferential tangential slip locks onto the bowl's quadrupole shell modes (convolved through its **3D vibro-acoustic impulse response**) with a revolving nodal-line shimmer beat Δf = v_slip / (π · R_rim).
2. **Stepped Hardwood & Slate Zig-Zag Chute** (right): **bearing-steel** and **cobalt-glass** marbles roll down a maple track, drop onto a rough slate tier (R_a ≈ 0.85), and land in a motorized **±9.5° rocking soundboard trough** alongside a gliding **slate whetstone block** — contrasting pure Hertzian **rolling**, broadband **scraping**, and **singing-rim** lock-in!

## Try it
- Turn on **Sound** in **⚙️ Environment** and press **Run**
- Pull the **Leather-Wrapped Rosewood Puja Mallet** away from the bowl rim with your mouse to hear the singing bloom release, or change \`puja_orbit_hinge\`'s motor speed to shift the quadrupole shimmer beat!`,

  crystal_bowls: `# 🔮 Crystal Singing Bowls

A serene trio of **frosted fused-quartz crystal singing bowls** resting on white silicone O-ring cushions and turned pale-maple plinths, tuned to an open-fifth harmonic triad (**C4 261.63 Hz · G4 392.00 Hz · D5 587.33 Hz**):

1. **G4 Rose-Quartz Bowl** (left, Ø236 mm) & **C4 Pearl-White Quartz Bowl** (right, Ø290 mm): rubbed **occasionally** (never constantly) by concealed-drive **ivory-suede crystal wands** that pre-spin tangentially before kissing the frosted quartz rim, bloom into an ultra-pure quadrupole shimmer, and lift clear so the high-Q quartz shell rings out naturally for seconds.
2. **D5 Aqua-Quartz Bowl** (front-center, Ø190 mm): gently **tapped occasionally** (three unhurried strikes per 24 s cycle) by a pivoted **soft silicone-ball mallet** that immediately retracts clear of the rim, letting the luminous 587.33 Hz crystal fundamental and delicate 2.76× overtone sustain unobstructed.

## Try it
- Press **Run** (Sound is enabled automatically) and listen as the C4 and G4 wands alternate and overlap in open fifths while D5 chimes gently overhead.
- Drag any mallet or wand with your mouse to tap or rub the bowls by hand!`,

  vibraphone_resonators: `# 🎹 Motorized Vibraphone

Six arch-tuned **6061 aluminum vibraphone bars** (**C4–D4–E4–G4–A4–C5**, Q ≈ 780) suspended on cord rails over individual open-top / closed-bottom **quarter-wave (λ/4) cylindrical resonator tubes**:

1. **Bar ↔ Tube Radiation Tradeoff**: each stopped tube (f₁ = c / [4(L + 0.6133r)]) boosts its bar's fundamental radiation by ~+8 dB while drawing vibrational energy out of the bar faster when open, and restoring long dry bell sustain when closed.
2. **Rotating Butterfly Tremolo Fans**: a single motor shaft spins six golden disks inside the tube mouths at Ω = 5.5π rad/s, opening and occluding each resonator **twice per shaft revolution** (f_trem = |Ω|/π = 5.5 Hz amplitude + throat-formant shimmer).
3. **Spring-Return Pedal Felt Damper Bar**: cord-wound mallets voice jazz **C6** and **Dm7/G9** chords before the crimson felt damper bar lifts against the underside of all six bars (t = 1.42–1.96 s) to mute the harmony cleanly!

## Try it
- Turn on **Sound** in **⚙️ Environment** and press **Run**
- Select **Rotating Butterfly Tremolo Fans** (\`tremolo_motor_shaft\`) and vary \`vibe_tremolo_shaft\`'s actuator speed — or stop it at 0 rad/s to compare open vs closed tube sustain!`,

  mark_tree: `# ✨ Mark Tree (Bar Chimes)

Twenty-two linearly graduated solid **6061 aluminum-alloy chime rods** (Ø9 mm, **220 mm → 92 mm**, ~835 Hz – 4.78 kHz) suspended on braided cords from a satin walnut crossbar inside a matte-steel concert frame:

1. **Starfall Glissando**: because flexural beam frequency scales as f ∝ 1/L², linear rod graduation creates the signature shimmering, slightly microtonal cascading wash rather than a rigid diatonic scale.
2. **Contour-Following Brass Striker**: the brass-tipped walnut striker glides along an angled brushed-steel rail parallel to the diagonal bottom silhouette of the chimes, hitting every rod at ~13–15% from its free end (clear of the 22.4% nodal line) for maximum sparkle.
3. **Free Dual-Axis Gimbal Swing**: each rod hangs on two orthogonal micro-hinges so it kicks away smoothly as the striker passes, rings out freely, and gently kisses its neighbors for secondary tinkling shimmer.

## Try it
- Press **Run** (Sound is enabled automatically) to hear alternating ascending and descending starfall sweeps.
- Grab and swipe the **Brass Sweeper Striker** (or flick individual silver chimes!) directly in the 3D viewport!`,

  reed_and_slide_winds: `# 🎷 Harmonica, Oboe & Slide Trombone

Three winds take turns through a **12-second loop**, each driven by a different kind of exciter:

1. **Diatonic Harmonica (free reed)**: a short blues phrase around **C5**. On the third note the breath pressure more than doubles, which bends the **D5** down by about a semitone.
2. **Conical Oboe (double reed)**: a five-step melody played by four hinged silver keys. Each key opens a real tonehole in the hollow grenadilla bore, and that changes the pitch.
3. **Tenor Trombone (continuous slide)**: the outer slide runs out **0.42 m** and back on a slide joint. Its live position sets the bore length, so the pitch glides down from **B♭3** and returns.

## Try it
- Press **Run** (Sound is enabled automatically): harmonica first, oboe at 4 s, trombone at 8 s.
- Select the harmonica and change its free-reed bend to hear the third note bend more or less.`,

  bongo_drums: `# 🪘 Afro-Cuban Bongo Drums

A pair of bongos with hollow, open-bottomed **hardwood shells** and **calfskin heads**, joined by a hardwood bridge and played by three hinged hands:

1. **Macho and Hembra**: the small drum (Ø170 mm) is tuned to **F♯4** (~370 Hz) and the large one (Ø215 mm) to **B3** (~247 Hz), a perfect fifth below.
2. **Open Tone and Slap**: one hand plays Macho's open tones while a separate finger strikes near the rim, fast, for the bright slap. The pitch of each head starts high and settles as it rings.
3. **Martillo Groove**: a two-second bar at **120 BPM**, with slaps on beat 2 and the "and" of 3, and Hembra's low tone on beat 4.

## Try it
- Press **Run** (Sound is enabled automatically) and listen for the low Hembra tone at the end of each bar.
- Select a drum head and change its material or size to retune it.`,

  shaker_percussion: `# 🪇 Shaker & Granular Percussion

Three instruments whose sound comes from many small grains colliding. How each body moves decides how hard its grains hit:

1. **Gourd Maraca**: quick wrist flicks every 0.14 s in a strong–weak–medium–weak pattern. The sharp reversals throw the seeds against the shell.
2. **Bamboo Rainstick**: a 480 mm tube that tilts slowly to about 50° each way over **6 seconds**, so gravity pours the seeds from end to end.
3. **Concert Tambourine**: a snap and a smaller rebound, then stillness, so the **12 brass zill modes** ring on into the rest.

## Try it
- Press **Run** (Sound is enabled automatically).
- Grab an instrument in the viewport and shake it yourself: faster reversals are louder.`,

  tuning_fork_c4: `# 🎵 Middle C Tuning Fork & Spruce Soundbox

A machined **4140 steel U-shaped tuning fork** physically tuned to **Middle C (C4 = 261.63 Hz)** mounted over an open-ended **spruce Helmholtz resonance box**:

1. **Off-Thread 3D Tet-FEM Modal Solver**: the multi-part steel fork is solved asynchronously in a Web Worker for genuine 3D flexural tine modes, Rayleigh radiation efficiency, frequency-dependent Q_k(ω_k), and 3D barycentric strike-position weighting.
2. **Live WebGPU Stereo Body IR**: the hollow spruce soundbox bakes a 250 ms orthotropic stereo FDTD impulse response in the background and hot-swaps automatically.
3. **Periodic Rubber Mallet Tap**: the pivoted rubber striker taps the upper tine every 2.8 s and retracts clear so the pure C4 fundamental rings out undamped.

## Try it
- Turn on **Sound** in **⚙️ Environment** and press **Run**
- Change the fork's material (e.g. **Steel → Aluminum** or **Brass**) or resize the tines to hear the 3D Tet-FEM pitch shift immediately!`,

  concert_guitar: `# 🎸 Acoustic Concert Guitar

Six phosphor-bronze strings in **standard guitar tuning (E2–A2–D3–G3–B3–E4)** driven by the **2-polarization time-domain plucked string waveguide** through a **live WebGPU stereo FDTD spruce soundbox**:

1. **Two-Stage Decay**: each string propagates coupled vertical (fast soundboard radiation) and horizontal (long sustaining) polarizations with subtle beating.
2. **Kirchhoff–Carrier Pitch Droop**: strong plucks sharpen the initial transient pitch proportionally to string deflection energy before relaxing cleanly to nominal pitch.
3. **3D Fretboard Action Height**: each string measures its real 3D clearance above \`guitar_fretboard\` (\`actionHeightMm\`), adding subtle authentic fret buzz on forte sweeps.

## Try it
- Turn on **Sound** in **⚙️ Environment** and press **Run**
- Watch the subtle **Baking stereo IR** pill as the WebGPU orthotropic body IR upgrades live mid-strum, or pluck individual strings directly in the viewport!`,

  grand_piano: `# 🎹 Concert Grand Piano (Trichord Felt-Hammer Waveguide)

A life-size **Sitka spruce concert grand piano** with **8 trichord/bichord steel string courses**, **2-way coupled bridge admittance**, and **8 hinged wool-felt hammers** driven by a single-shot let-off escapement:

1. **Coupled Felt-Hammer Interaction**: each hinged felt hammer collides physically with its unison strings using a nonlinear Hunt–Crossley felt contact law (\`feltHardness\`, \`feltHysteresis\`).
2. **2-Way Bridge & Sympathetic Coupling**: all ringing strings couple live through a shared bridge velocity bus and shared stereo Sitka spruce soundboard convolver.
3. **VST Voicing Controls**: select any string to dial in **Felt hardness**, **Soundboard bloom (ms)**, and **Hammer knock** directly in the Acoustic Tuning sidebar.

## Try it
- Turn on **Sound** in **⚙️ Environment** and press **Run** to hear the Cmaj9 concert-grand arpeggio and rolled chord!`,

  ceramic_ocarina: `# 🪈 Ceramic Ocarina (3D Reflection-Function Wind)

A globular **glazed ceramic sweet-potato ocarina** synthesized via a **512-tap causal passive 3D reflection impulse response** r[n] = IFFT((Z_in(ω) - Z_0)/(Z_in(ω) + Z_0)) coupled sample-by-sample to a flute/labium jet exciter:

1. **Non-Tubular 3D Cavity Acoustics**: unlike 1D flutes or clarinets, a globular ocarina resonates as a 3D Helmholtz chamber whose pitch depends on total open fingerhole area rather than bore length.
2. **Live Crossfaded Fingerholes**: four articulated finger pads open and close sequentially through a melody phrase, smoothly crossfading r[n] inside \`windBoreProcessor.js\`.

## Try it
- Turn on **Sound** in **⚙️ Environment** and press **Run**
- Lift or close individual **Finger Pads** (\`oca_hole_1\`–\`oca_hole_4\`) with your mouse to play custom Helmholtz intervals live!`,

  hydrostatic_flotation: `# ⛵ Self-Righting Buoy, Skiff & Flooding Cup

Four demonstrations of **exact clipped-triangle Archimedes hydrostatics** and **inverse auto-balance (\`Stand / Spin / Float\`)** inside a bounded **Glass Aquarium Tank** (80% water fill):

1. **Unbalanced Red Buoy** (left): top-heavy polymer + heavy lantern (CoM above CoB) — capsizes upside-down on **Run**!
2. **Auto-Balanced Green Buoy** (center-left): identical outer silhouette processed by **Float → Balance Part** (carves an upper internal void + seats bought-in steel hex nuts in the keel) — snaps upright from a **42° knockdown**!
3. **Open-Hull Cedar Skiff** (center-right): floats high on displaced interior hull air with hydrostatic roll righting torque.
4. **Porcelain Cup + Brass Rim Weight** (right): dense 2350 kg/m³ ceramic floats upright on its trapped air pocket until the falling brass pebble dips its rim underwater, flooding and sinking it!

## Try it
- Press **Run** to watch the green buoy self-right, the red buoy capsize, and the porcelain cup flood and sink
- Select **Glass Aquarium Tank** → **Physics → Container Water** to raise or lower the tank's water level
- Click **Reset**, select **Unbalanced Red Buoy** → **Physics (bottom) → Stand / Spin / Float → Float → Balance Part**, then press **Run** again: it now self-rights too!`,

  flag_in_wind: `# 🚩 Coastal Flagpole in the Wind

An ultralight **55 g/m² marine ripstop nylon** signal ensign (920 × 560 mm) flying above a heavy **400 g/m² cotton duck canvas** regatta burgee (460 × 260 mm) on a hollow Ø54 mm anodized aluminum mast in a fresh 8.8 m/s coastal breeze.

## Physics
1. **Kármán Vortex Wake Flutter**: the cylindrical mast sheds an alternating leeward vortex street (f_wake ≈ 0.20 U / D) that convects downstream across the cloth, sustaining travelling flutter waves instead of letting the sheet freeze flat in the wind.
2. **Curle Trailing-Edge Whip-Snaps**: when a travelling fold reaches a free fly corner and reverses normal velocity against sudden XPBD membrane arrest tension, it radiates an asymmetric N-wave acoustic shock whose spectral peak shifts inversely with fabric areal density σ — crisp **~2.8 kHz crackle** on ripstop nylon (\`ensign_flag\`) vs warm **~500 Hz thwack** on heavy canvas (\`burgee_pennant\`).
3. **Weave-Strain Rustle**: continuous inter-triangle hinge bending and tensile gust strain drive a high-shelf weave rustle (2.2–5.5 kHz), brighter on thin ripstop and warmer on heavy canvas.
4. **Mast Modal Coupling & Strouhal Hum**: sharp halyard grommet tie jerks and the swinging brass **\`halyard_shackle\`** excite the 3D flexural/hollow-tube modes of the aluminum **\`flagpole\`**, while the taut Ø6 mm stainless halyard stay emits a subtle high-Q Strouhal Aeolian wind hum (f_c ≈ 0.21 U / d ≈ 309 Hz).

## Try it
- Turn on **Sound** in **⚙️ Environment** and press **Play** to hear the ripstop ensign crackle, the canvas burgee thwack, the brass shackle clink, and the halyard hum in 3D stereo
- Adjust **Wind X / Wind Y** in **⚙️ Environment** — drop wind to \`0 m/s\` to watch both flags settle silently, or raise it to \`10 m/s\` for brisker whip-snaps
- Select **\`ensign_flag\`** or **\`burgee_pennant\`** in the Inspector to press **Whip Snap** or swap **Fabric** between **Ripstop nylon**, **Taffeta** (silk), **Woven**, and **Canvas**!`,
};


/** The note card shown when a built-in preset is loaded, or null if it has none. */
export function makePresetNoteCard(presetKey: string): NoteCard | null {
  const md = PRESET_NOTE_CARDS[presetKey];
  if (!md) return null;
  return { id: `preset_note_${presetKey}`, markdown: md, minimized: false, x: 16, y: 16 };
}

/**
 * The box round a body and everything hung off it, in the body's own frame.
 *
 * Children are placed by their whole pose, not centred on their `pos`: a
 * child's shape is rarely centred on its origin (a lattice part sits on its
 * centre of mass, a leg hangs below its hinge), and centring it there was what
 * reported a chair 686 mm deep that is 360. A negative (`csg: 'difference'`)
 * takes material away and adds nothing to the size.
 */
function nodeLocalBox(node: BoundsNode): Box3Like | null {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const include = (box: Box3Like) => {
    for (let a = 0; a < 3; a++) {
      if (box.min[a] < min[a]) min[a] = box.min[a];
      if (box.max[a] > max[a]) max[a] = box.max[a];
    }
  };

  if (node.width !== undefined || node.depth !== undefined || node.height !== undefined) {
    const w = node.width ?? 0.1;
    const d = node.depth ?? 0.1;
    const h = node.height ?? 0.1;
    include({ min: [-w / 2, -d / 2, -h / 2], max: [w / 2, d / 2, h / 2] });
  }
  if (node.radius !== undefined && node.height !== undefined) {
    const r = node.radius;
    const h = node.height;
    include({ min: [-r, -r, -h / 2], max: [r, r, h / 2] });
  }
  if (node.majorRadius !== undefined && node.tubeRadius !== undefined) {
    const R = node.majorRadius + node.tubeRadius;
    const r = node.tubeRadius;
    include({ min: [-R, -R, -r], max: [R, R, r] });
  }

  for (const g of node.geoms ?? []) {
    if (g.csg === 'difference') continue;
    const frame = bodyLocalMatrix(g);
    const verts = g.renderVertices || g.vertices;
    if (Array.isArray(verts) && verts.length >= 3) {
      const lo = [Infinity, Infinity, Infinity];
      const hi = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i + 2 < verts.length; i += 3) {
        for (let a = 0; a < 3; a++) {
          const v = verts[i + a];
          if (v < lo[a]) lo[a] = v;
          if (v > hi[a]) hi[a] = v;
        }
      }
      include(transformBox({ min: lo, max: hi }, frame));
    } else if (g.fromto && g.fromto.length >= 6) {
      const [x1, y1, z1, x2, y2, z2] = g.fromto;
      const r = (g.size && g.size[0]) ? g.size[0] : 0.05;
      include({
        min: [Math.min(x1, x2) - r, Math.min(y1, y2) - r, Math.min(z1, z2) - r],
        max: [Math.max(x1, x2) + r, Math.max(y1, y2) + r, Math.max(z1, z2) + r],
      });
    } else if (g.size && Array.isArray(g.size)) {
      if (g.type === 'plane' || g.type === 'mesh') continue;
      let sx: number, sy: number, sz: number;
      if (g.type === 'sphere') {
        sx = sy = sz = g.size[0] ?? 0.05;
      } else if (g.type === 'cylinder' || g.type === 'capsule') {
        sx = sy = g.size[0] ?? 0.05;
        sz = (g.size[1] ?? sx) + (g.type === 'capsule' ? sx : 0);
      } else {
        sx = g.size[0] ?? 0.05;
        sy = g.size[1] ?? sx;
        sz = g.size[2] ?? sx;
      }
      include(transformBox({ min: [-sx, -sy, -sz], max: [sx, sy, sz] }, frame));
    }
  }

  for (const child of node.children ?? []) {
    const box = nodeLocalBox(child);
    if (box) include(transformBox(box, bodyLocalMatrix(child)));
  }

  return min[0] === Infinity ? null : { min, max };
}

export function computeNodeBoundingBox(node: BoundsNode): { x: number; y: number; z: number } {
  const box = nodeLocalBox(node);
  if (!box) return { x: 0.1, y: 0.1, z: 0.1 };
  return {
    x: Math.max(0.001, box.max[0] - box.min[0]),
    y: Math.max(0.001, box.max[1] - box.min[1]),
    z: Math.max(0.001, box.max[2] - box.min[2]),
  };
}

/** The bodies worth listing: everything but a ground plane. */
function majorComponents(nodes: BoundsNode[]): BoundsNode[] {
  return nodes.filter(n => {
    const name = (n.name || n.id || '').toLowerCase();
    if (name === 'floor' || name === 'ground' || name === 'world') {
      if (n.geoms && n.geoms.some(g => g.type === 'plane')) return false;
    }
    return true;
  });
}

export function formatComponentBoundingBoxes(nodes: BoundsNode[]): string {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return 'No major components in scene.';
  }

  const majorNodes = majorComponents(nodes);

  const targets = majorNodes.length > 0 ? majorNodes : nodes;

  const formatMm = (valM: number) => {
    const mm = valM * 1000;
    return mm >= 100 ? `${Math.round(mm)}mm` : `${mm.toFixed(1).replace(/\.0$/, '')}mm`;
  };

  const lines = targets.map(n => {
    const bbox = computeNodeBoundingBox(n);
    const displayName = n.name || n.id || 'Component';
    const dimStr = `${formatMm(bbox.x)} × ${formatMm(bbox.y)} × ${formatMm(bbox.z)}`;
    return `- **${displayName}**: ${dimStr}`;
  });

  return lines.join('\n');
}

export function extractTitle(assistantMarkdown?: string, userPrompt?: string, nodes?: BoundsNode[]): string {
  // 1. Check primary node name from active scene nodes (excluding ground/floor/world)
  if (Array.isArray(nodes) && nodes.length > 0) {
    const primaryNode = nodes.find(n => {
      const nm = (n.name || n.id || '').toLowerCase();
      return nm !== 'floor' && nm !== 'ground' && nm !== 'world';
    });
    if (primaryNode) {
      const name = primaryNode.name || primaryNode.id;
      if (name && name.length <= 40 && !/^(node_\d+|body_\d+)/i.test(name)) {
        return name.charAt(0).toUpperCase() + name.slice(1);
      }
    }
  }

  // 2. Check assistant Markdown header
  if (assistantMarkdown) {
    const firstLine = assistantMarkdown.split('\n')[0]?.trim();
    if (firstLine && firstLine.startsWith('# ')) {
      const extracted = firstLine.substring(2).trim();
      if (extracted && !/^(Generated|MCP|Physics|Scene Summary|What is this|Explain|Diagnostics)/i.test(extracted)) {
        return extracted;
      }
    }
  }

  // 3. Check user prompt if it's not a generic query
  if (userPrompt) {
    const clean = userPrompt
      .replace(/^🪄\s*Generate\s*Scene:\s*/i, '')
      .replace(/^🛠️\s*Mutate\s*Scene:\s*/i, '')
      .replace(/^⚡\s*/i, '')
      .replace(/^🖨️\s*/i, '')
      .trim();
    
    const isQuestion = /^(what|how|why|explain|is|can|run|diagnose|tell|does)\b/i.test(clean) || clean.endsWith('?');
    if (!isQuestion && clean.length > 0 && clean.length <= 40) {
      return clean.charAt(0).toUpperCase() + clean.slice(1);
    }
  }

  return 'Physics Scene';
}

export function extractConciseSummary(assistantMarkdown?: string, userPrompt?: string): string {
  if (assistantMarkdown) {
    const cleanText = assistantMarkdown
      .replace(/```[\s\S]*?```/g, '')
      .replace(/^\|[\s\S]*?\|$/gm, '')
      .replace(/\|.*\|/g, '')
      .replace(/---+/g, '')
      .replace(/modeled using a combined OpenSCAD procedural CSG definition and a MuJoCo [a-z]+ collision hull\.?/gi, '')
      .replace(/using a combined OpenSCAD procedural CSG definition\.?/gi, '')
      .replace(/MuJoCo [a-z]+ collision hull\.?/gi, '')
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0 && !line.startsWith('#'))
      .join(' ')
      .replace(/\s+/g, ' ');
    
    if (cleanText.length > 0) {
      const sentences = cleanText.match(/[^.!?]+[.!?]+/g);
      if (sentences && sentences.length > 0) {
        return sentences.slice(0, 2).join(' ').trim();
      }
      return cleanText.length > 180 ? cleanText.substring(0, 180) + '...' : cleanText;
    }
  }

  if (userPrompt) {
    const cleanPrompt = userPrompt
      .replace(/^🪄\s*Generate\s*Scene:\s*/i, '')
      .replace(/^🛠️\s*Mutate\s*Scene:\s*/i, '')
      .trim();
    if (!/^(what|explain|how|diagnose)\b/i.test(cleanPrompt)) {
      return `Physics scene configured for: ${cleanPrompt.length > 100 ? cleanPrompt.substring(0, 100) + '...' : cleanPrompt}`;
    }
  }

  return 'Interactive 3D rigid-body physics scene.';
}

export function extractCustomSections(assistantMarkdown?: string): string {
  if (!assistantMarkdown) return '';
  // Extract custom Markdown sections (e.g. ## Physics, ## Design Decisions, ## Component Details, ## Try it)
  // excluding ## Component Bounding Boxes or ## Latest Summary
  const lines = assistantMarkdown.split('\n');
  const customLines: string[] = [];
  let capturing = false;

  for (const line of lines) {
    if (line.startsWith('## ')) {
      const sectionName = line.substring(3).trim();
      if (/^(Component Bounding Boxes|Latest Summary)/i.test(sectionName)) {
        capturing = false;
      } else {
        capturing = true;
        customLines.push(line);
      }
    } else if (capturing) {
      if (line.startsWith('# ') && !line.startsWith('## ')) {
        capturing = false;
      } else {
        customLines.push(line);
      }
    }
  }

  return customLines.join('\n').trim();
}

export function updateOrCreateNotecard(options: {
  mode: 'generate' | 'explain' | 'mutate' | 'mcp';
  userPrompt?: string;
  assistantMarkdown?: string;
  nodes?: BoundsNode[];
}) {
  const globals = window as Window & PhysicsGlobals;
  const getter = globals._physics_getNoteCards;
  const setter = globals._physics_setNoteCards;
  if (!setter) return;

  const currentCards: NoteCard[] = getter ? getter() : [];

  const nodeArray: BoundsNode[] = (options.nodes && options.nodes.length > 0)
    ? options.nodes
    : (globals._physics_store?.getState ? globals._physics_store.getState().sceneGraph?.nodes || [] : []);

  const title = extractTitle(options.assistantMarkdown, options.userPrompt, nodeArray);
  // An 'mcp' call is a programmatic scene edit, not a conversation turn: its
  // userPrompt (when a caller passes one at all) is an internal command label
  // like "MCP UPDATE_OBJECT (pentacle_pendant)", never something a human wrote.
  // Feeding that to extractConciseSummary turns it into prose on the card
  // ("Physics scene configured for: MCP UPDATE_OBJECT (...)"), which describes
  // the plumbing rather than the scene. An MCP caller that wants to say
  // something about the scene passes assistantMarkdown, or writes the card
  // itself via SET_NOTE_CARDS.
  const summaryText = extractConciseSummary(
    options.assistantMarkdown,
    options.mode === 'mcp' ? undefined : options.userPrompt
  );
  const bboxMarkdown = formatComponentBoundingBoxes(nodeArray);
  const customSections = extractCustomSections(options.assistantMarkdown);

  if (currentCards.length > 0) {
    const existingCard = currentCards[0];
    const existingMd = existingCard.markdown || '';

    // Check if the existing card is a "Blank Scene" or getting started placeholder
    const isBlankCard = /#\s*Blank\s+Scene/i.test(existingMd) || /An\s+empty\s+world/i.test(existingMd) || /Drag\s+components/i.test(existingMd);

    // 'mcp' used to be lumped in here, which made every programmatic edit -
    // including a one-geom tweak via UPDATE_OBJECT - discard the card's whole
    // body (Design Decisions, Physics, Printability, anything the LLM or user
    // had written) and rebuild it from the auto-derived title/summary alone.
    // It also silently clobbered the card LOAD_PRESET had just installed. MCP
    // edits now take the preserving path below, which keeps existing prose and
    // refreshes only the derived Component Bounding Boxes; a caller that really
    // does want to rewrite the card has SET_NOTE_CARDS for that.
    // The Blank Scene card is right about an empty scene: rewriting it then
    // (as the refresh after loading 'empty' did) swapped it for a generic
    // "Physics Scene" card describing nothing.
    if (isBlankCard && options.mode !== 'generate' && majorComponents(nodeArray).length === 0) return;

    if (options.mode === 'generate' || isBlankCard) {
      // Completely replace stale preset / Blank Scene card with the new scene title & summary!
      const contentMiddle = customSections ? `${summaryText}\n\n${customSections}` : summaryText;
      const updatedMd = `# ${title}\n\n${contentMiddle}\n\n## Component Bounding Boxes\n${bboxMarkdown}`.trim();

      const updatedCards = [
        { ...existingCard, markdown: updatedMd },
        ...currentCards.slice(1)
      ];
      setter(updatedCards);
      return;
    }

    // For Mutate or Explain on an active custom card:
    let cardTitle = title;
    const firstLine = existingMd.split('\n')[0]?.trim();
    if (firstLine && firstLine.startsWith('# ')) {
      const existingTitle = firstLine.substring(2).trim();
      if (existingTitle && !/^(Blank Scene|What is this)/i.test(existingTitle)) {
        cardTitle = existingTitle;
      }
    }

    const bboxIdx = existingMd.search(/##\s+Component\s+Bounding\s+Boxes/i);
    let baseSections = '';
    if (bboxIdx !== -1) {
      const parts = existingMd.substring(0, bboxIdx).split('\n\n');
      if (parts.length > 1 && parts[0].startsWith('# ')) {
        baseSections = parts.slice(1).join('\n\n').trim();
      }
    } else {
      const parts = existingMd.split('\n\n');
      if (parts.length > 1 && parts[0].startsWith('# ')) {
        baseSections = parts.slice(1).join('\n\n').trim();
      }
    }

    const sectionsToInclude = customSections || baseSections || summaryText;
    const updatedMd = `# ${cardTitle}\n\n${sectionsToInclude}\n\n## Component Bounding Boxes\n${bboxMarkdown}`.trim();

    const updatedCards = [
      { ...existingCard, markdown: updatedMd },
      ...currentCards.slice(1)
    ];
    setter(updatedCards);
  } else {
    // Create a new notecard if none exists!
    const contentMiddle = customSections ? `${summaryText}\n\n${customSections}` : summaryText;
    const newCard = {
      id: `note_card_${Date.now()}`,
      markdown: `# ${title}\n\n${contentMiddle}\n\n## Component Bounding Boxes\n${bboxMarkdown}`,
      minimized: false,
      x: 16,
      y: 16
    };
    setter([newCard]);
  }
}


