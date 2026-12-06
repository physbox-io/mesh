/**
 * Cloth: fabric as MuJoCo flex. A cloth body is cut from flat pieces, each an
 * outline in pattern space, placed in 3D, then sewn together and tied to
 * other bodies. The same few parts make a t-shirt (pieces sewn edge to edge)
 * and a shade sail (one piece tied to four posts): nothing here is garment-
 * or sail-specific. See utils/cloth/.
 *
 * Everything is metres, in the cloth body's own frame, MuJoCo Z-up.
 */

/** A 2D point in pattern space: u across the piece, v up it. */
export type UV = [number, number];

/** One named stretch of a piece's outline, in order round the piece. */
export interface ClothEdge {
  id: string;
  /** Polyline. Its last point is the next edge's first and is not repeated there. */
  pts: UV[];
}

/** An interior cutout hole in a flat piece: a closed loop of 3 or more 2D points in pattern space (metres). */
export interface ClothHole {
  /** Optional edge name so seams, ties, trims or elastics can reference this hole's boundary loop. */
  id?: string;
  /** Closed polygon vertices in order round the hole (the closing segment back to pts[0] is implicit). */
  pts: UV[];
}

/**
 * Where a flat piece is put before anything is sewn. Pattern (u, v) maps to:
 *  - plane: origin + u*uAxis + v*vAxis.
 *  - wrap: rolled round an axis, v running along `axis`, u round it starting
 *    at `ref` and turning right-handed about `axis`. `radius` is the radius at
 *    v = 0; `taper` adds that much radius per metre of v, making a cone (a
 *    flared skirt, a sleeve that narrows). `clockwise` turns it the other way,
 *    which is how the right sleeve is the mirror of the left.
 */
export interface WrapPlacement {
  kind: 'wrap';
  origin: number[];
  axis: number[];
  ref: number[];
  radius: number;
  taper?: number;
  startU?: number;
  clockwise?: boolean;
  /** Outward radial step per full 2π turn (metres). When unset and the piece wraps > 1 full turn, defaults to thickness-derived clearance so overlapping turns start clear. */
  layerOffset?: number;
  /** Helical advance along `axis` per full 2π turn (metres), for diagonal/helical wraps (scarf, toga). */
  pitch?: number;
  /** Body form node name in the scene to wrap round using actual body section radii and SDF clearance. */
  fitTo?: string;
  /** Explicit body form measurements to wrap round (when `fitTo` is not set). */
  form?: BodyFormMeasurements;
  /** Stand-off clearance from the body surface when `fitTo` / `form` is set (metres, default 0.008). */
  gap?: number;
}

export type ClothPlacement =
  | { kind: 'plane'; origin?: number[]; uAxis?: number[]; vAxis?: number[] }
  | WrapPlacement
  | GirthPlacement
  | AlongPlacement
  | PathPlacement;

/**
 * Ruled-surface placement along a smooth 3D curve through `stations`: `u` (or
 * `v` when `along: 'v'`) runs by arc length along the spline through `p`, and
 * the transverse axis (from the pattern's centreline) runs along the unit
 * transverse ruling `across` (projected orthogonal to the curve tangent).
 */
export interface PathPlacement {
  kind: 'path';
  along?: 'u' | 'v';
  stations: { p: number[]; across: number[] }[];
}

/**
 * Round a body: each row of the piece (each v) wrapped round the body's
 * cross-section at that height, by arc length from the centre of the piece
 * out to its side seam, stood `gap` clear of it. `profile` gives the
 * cross-section by height (v = 0 at `origin`, up the z axis) as its radius at
 * even angles round a centre `centreY` toward +y from the axis, angle 0 at +x
 * turning toward +y. Each row reaches round exactly to the side (+-x), so a
 * front and a back placed this way meet at their side seams; a row longer
 * than that is stood further off, so the cloth never starts inside the body.
 * `facing` -y puts the piece's centre at the front.
 */
export interface GirthPlacement {
  kind: 'girth';
  /** Reference origin `[x, y, z]` (v = 0 sits at `origin[2]`). Optional when `fitTo` or `form` is given (defaults to `[0, 0, 0]`). */
  origin?: number[];
  /** Explicit cross-section profile by height; optional when `fitTo` or `form` is given (computed automatically from the body form). */
  profile?: { v: number; centreY: number; radii: number[] }[];
  /** Body form node name in the scene whose cross-sections to wrap round. */
  fitTo?: string;
  /** Explicit body form measurements whose cross-sections to wrap round (when `fitTo` is not set). */
  form?: BodyFormMeasurements;
  /** Which side of the body the wrap starts on: `'front'` (-y, default), `'back'` (+y), `'left'` (+x), or `'right'` (-x). */
  facing?: 'front' | 'back' | 'left' | 'right';
  /** Stand-off clearance from the body surface, metres (default 0.008). */
  gap?: number;
  /** Outward radial step per full 2π turn (metres) when wrapping > 1 turn around the body. Defaults to thickness-derived clearance so overlapping turns never cross. */
  layerOffset?: number;
  /** Helical advance along +z per full 2π turn (metres), for diagonal/helical wraps (scarf, toga). */
  pitch?: number;
  /** Pattern u coordinate placed at `facing`. */
  startU?: number;
  /** Reverse wrap direction around +z (clockwise as seen from above). */
  clockwise?: boolean;
}

/**
 * Along edges of pieces already placed: u runs along their 3D path (by
 * fraction of its length, from the first edge's start), v along `up`. How a
 * neckband starts on the neckline it will be sewn to.
 */
export interface AlongPlacement {
  kind: 'along';
  path: SeamSide;
  up: number[];
}

export interface ClothPatternPrint {
  /** Raw SVG markup (or data URL) printed onto the fabric. */
  svg: string;
  /** Width of one tile on the cloth in metres (default 0.25), or scale factor when `tile` is false. */
  scale?: number;
  /** Whether the SVG tiles across the fabric (default true) or fits each piece once. */
  tile?: boolean;
  /** Rotation of the print in degrees relative to the grain line (+v). */
  angle?: number;
}

export interface ClothPiece {
  name: string;
  edges: ClothEdge[];
  /** Interior cutout holes, each a closed loop in pattern space (metres). Optional `id` exposes the hole loop as a named edge for seams, ties, trims and elastics. */
  holes?: ClothHole[];
  /**
   * Where the piece is cut: its rest shape, flat as the pattern was, which
   * is what its stretch and bend are measured against.
   */
  placement?: ClothPlacement;
  /**
   * Where it starts, if not there: wrapped round the form, say, with its
   * seams almost met, so it is sewn in a moment instead of pulled across the
   * room. Rest shape and lengths still come from `placement`.
   */
  start?: ClothPlacement;
  rgba?: number[];
  /** Fabric material for this piece (defaults to the cloth's material). */
  material?: FabricName;
  /** Printed SVG pattern on this piece (overrides the cloth's own). */
  pattern?: ClothPatternPrint;
  /** Trims along this piece's edges or scattered across its area. */
  trims?: GarmentTrim[];
  /** Placed appliqué motifs on this piece (by pattern-space [u, v] or 3D point). */
  motifs?: GarmentMotif[];
  /** Mesh finer or coarser than the cloth's spacing, e.g. 0.5 for a narrow band. */
  spacingScale?: number;
  /** Stiffer or softer than the cloth's material, e.g. 0.1 for rib knit. */
  stiffnessScale?: number;
  /** Grain angle in degrees relative to +v (0 = straight/warp along +v, 90 = cross-grain/weft, 45 = true bias). Default 0. */
  grain?: number;
}

/** One side of a seam: edges walked in order, each optionally backwards. */
export type SeamSide = { piece: string; edge: string; reversed?: boolean }[];

/**
 * Two edge chains sewn together. Stitches pair the two sides by fraction of
 * their length, so a longer side is eased onto a shorter one.
 */
export interface ClothSeam {
  name?: string;
  a: SeamSide;
  b: SeamSide;
}

/**
 * Cloth held to something. `edge` with `at` (0..1 along it) ties one point;
 * `edge` alone ties every point of that edge. `to` is a body name, or the
 * world when absent. `anchor` is where the point goes, in `to`'s frame (world
 * for the world): when given, the tie winds in to it over the cloth's
 * `sewTime` — how a sail corner is tensioned. Without it the point is held
 * where it starts.
 */
/**
 * A point of a cloth drawn to a place before the scene starts (ClothSpec.arrange):
 * the point of piece `piece` (a panel's or a piece's name: `hood`, `frontL`)
 * at `at` on its flat pattern, metres; `to` in the cloth's own frame (a
 * garment's, its form's), metres, Z up.
 */
export interface ClothPull {
  piece: string;
  at: [number, number];
  to: [number, number, number];
  /** Places it is drawn through on the way, in order (as a hand takes a hood up over the back of the head, not through it). */
  via?: [number, number, number][];
}

/** A point of a cloth, by its piece and where it is on the piece's flat pattern, metres. */
export interface ClothPoint {
  piece: string;
  at: [number, number];
}

/** Two points of a cloth held together (ClothSpec.fasten), drawn closed over the sew time; `trim` drawn where it fastens, at `a`. */
export interface ClothFastening {
  a: ClothPoint;
  b: ClothPoint;
  trim?: { kind: GarmentTrim['kind']; size?: number; height?: number; rgba?: number[] };
}

/**
 * A piece sewn on along a line turned about that line before the scene starts
 * (ClothSpec.arrange): `turn` degrees from hanging down, 90 stood straight
 * out off the garment, about 165 turned up and over (a hood put up, a collar
 * turned up, a cap's peak set out at 90, a cuff turned back).
 */
export interface ClothTurn {
  piece: string;
  turn: number;
}

export interface ClothTie {
  name?: string;
  /** Flat-piece tie: piece name (required unless `line` is set). */
  piece?: string;
  /** Flat-piece tie: edge id on `piece` (required unless `line` is set). */
  edge?: string;
  /** Named line on this garment/cloth (matched via `linePicks`, e.g. `'hem'`, `'waist'`, `'neckline'`, `'cuffL'`, or a custom curve name). Alternative to `piece` + `edge`. */
  line?: string;
  /** Optional `[from, to]` fraction `0..1` along `line` (wrapping across 0 on a closed line when `from > to`, as `GarmentAttachment.span`). */
  span?: [number, number];
  at?: number;
  to?: string;
  anchor?: number[];
  /**
   * Another cloth (its node's name) to sew the point or line to instead of a body:
   * when `toLine` is set, points along `line` (or `piece`+`edge`) are matched along
   * that named line on `toCloth`; otherwise each point is sewn to the nearest point
   * of `toCloth` where the two start, drawn together over the sew time.
   */
  toCloth?: string;
  /** Named line on `toCloth` to sew onto (matched via `linePicks`). */
  toLine?: string;
  /** Optional `[from, to]` fraction `0..1` along `toLine` (wrapping across 0 on a closed line when `from > to`). */
  toSpan?: [number, number];
  /** Reverse pairing direction along `toLine` relative to `line` (when unset, auto-oriented to minimize endpoint distance). */
  reverse?: boolean;
}

/** The built-in fabrics (utils/cloth/clothFabricData: each with its numbers, look and sources). */
export type ClothMaterialName =
  | 'jersey' | 'rib' | 'spandex' | 'woven' | 'canvas' | 'ripstop' | 'shadeCloth' | 'denim' | 'leather' | 'taffeta' | 'velvet'
  | 'chiffon' | 'organza' | 'tulle' | 'cottonLawn' | 'cottonPoplin' | 'chambray' | 'linen' | 'silkCharmeuse' | 'satin' | 'crepe'
  | 'twill' | 'corduroy' | 'woolSuiting' | 'woolMelton' | 'flannel' | 'fleece' | 'frenchTerry' | 'ponte'
  | 'fusibleWoven' | 'fusibleKnit' | 'quilted';

/** A fabric by name: a built-in one, or one the scene defines (SceneGraph.fabrics). */
export type FabricName = ClothMaterialName | (string & {});

/**
 * How a fabric catches the light: its surface look, independent of its physics.
 * Every field is a fraction in [0, 1].
 */
export interface FabricLook {
  /** Surface roughness (0 mirror-smooth .. 1 matte). */
  roughness?: number;
  /** Clearcoat sheen layer (leather, satin, coated nylon). */
  clearcoat?: number;
  /** Grazing-angle cloth sheen (velvet, silk, knits). */
  sheen?: number;
  /** Metallic reflectance (lamé, metallic brocade, lurex). */
  metalness?: number;
  /** Micro-glint sparkle intensity (sequins, glitter, lurex threads). */
  sparkle?: number;
  /** Optical transmission for sheer / translucent cloth (chiffon, organza, tulle, lace). */
  transmission?: number;
  /** Fuzzy cut-pile depth (velvet, corduroy, fleece, faux fur). */
  pile?: number;
}

/** A fabric's surface look in full, every property resolved to a number in [0, 1]. */
export interface ResolvedFabricLook {
  roughness: number;
  clearcoat: number;
  sheen: number;
  metalness: number;
  sparkle: number;
  transmission: number;
  pile: number;
}

/**
 * A fabric of the scene's own (SceneGraph.fabrics): a built-in one with its
 * numbers and/or surface look changed, under a name of its own, for any cloth
 * or piece of the scene to use by that name. Its weave normal map comes from
 * `base`; its surface look starts from `base`'s and applies `look`.
 */
export interface SceneFabric {
  /** What cloth names it by: not a built-in fabric's name. */
  name: string;
  /** The built-in fabric it starts from: every number and look property not overridden, plus its weave. */
  base: ClothMaterialName;
  /** Its numbers changed from `base`'s, as a cloth's own `materialOverrides` (thickness in metres). */
  overrides?: Partial<ClothMaterial>;
  /** Its surface look changed from `base`'s (roughness, clearcoat, sheen, metalness, sparkle, transmission, pile; each 0..1). */
  look?: FabricLook;
}

/** A fabric's numbers in full, with the built-in fabric its weave comes from and its resolved surface look. */
export interface ResolvedFabric extends ClothMaterial {
  base: ClothMaterialName;
  look?: ResolvedFabricLook;
}

/**
 * An elastic band embedded along a chain of piece edges. Gathers the fabric edge
 * down toward its relaxed length (by `ratio` of the flat cut length or `length`
 * in metres) with axial stiffness `stiffness` (E*A, newtons), while the cut
 * cloth stops stretching once pulled out to its full flat length.
 */
export interface ClothElastic {
  name?: string;
  along: SeamSide | { piece: string; edge: string; reversed?: boolean };
  /** Relaxed elastic length over the flat cut length (0..1, default 0.75). */
  ratio?: number;
  /** Relaxed elastic length, metres (overrides `ratio` when given). */
  length?: number;
  /** Axial stiffness E*A, newtons (force per unit strain; default 12, soft: much stiffer gathers into a sawtooth). */
  stiffness?: number;
}

export interface ClothMaterial {
  /** kg/m^2. */
  arealDensity: number;
  /** Young's modulus, Pa, of a sheet `thickness` thick (along warp / grain). */
  young: number;
  /**
   * Tensile stiffness along weft (cross-grain, 90° to grain) relative to warp `young`.
   * Default 1 (isotropic).
   */
  weftScale?: number;
  /**
   * Tensile stiffness along 45° bias relative to warp `young`.
   * Default 1 when isotropic, or `0.5 * (1 + weftScale)` if only `weftScale` is set.
   */
  biasScale?: number;
  poisson: number;
  /** Metres. Sets stiffness with `young`; contact is separate. */
  thickness: number;
  /** Whether it resists bending as well as stretch. A membrane need not, and is cheaper. */
  bending: boolean;
  /**
   * Dimensionless flexural-rigidity factor relative to a monolithic solid plate
   * (`E t^3 / 12`), defaulting to 1. Textiles are yarn networks whose fibres
   * slide past each other when bent, so soft knits like jersey bend roughly an
   * order of magnitude more easily than a solid rubber sheet of the same
   * tensile modulus and thickness.
   */
  bendFactor?: number;
  damping: number;
  friction: number;
  /**
   * Drag coefficient against wind blowing square on. About 1.2 for a solid
   * sheet; less for an open weave, which lets air through.
   */
  windCd: number;
  /**
   * How far it stretches to take a shape it was not cut to, as a fraction.
   * A knit gives, and goes over a bust as it is; a woven barely does, and a
   * garment of it is shaped there with darts.
   */
  give: number;
  /**
   * How much longer than its seam an edge of it can be eased in, shrunk with
   * the iron and never seen, as a fraction: a wool or cotton sleeve's cap
   * into its armhole. Leather and crisp silks barely ease and take a dart
   * instead; a knit needs neither, it gives.
   */
  easeIn: number;
}

export interface ClothSpec {
  /**
   * A garment modelled in 3D round a body form (utils/cloth/garmentShell):
   * the cloth is its shell, cut into panels at its seams and flattened into
   * pieces. Otherwise the cloth is `pieces`, placed and sewn.
   */
  garment?: GarmentDraft;
  pieces?: ClothPiece[];
  seams?: ClothSeam[];
  ties?: ClothTie[];
  /**
   * The cloth arranged by hand before the scene starts, as a wearer arranges
   * what they wear: each a point of it drawn to a place, held a moment and
   * let go to settle. A hood pulled up over a head, a collar turned up, a
   * sleeve pushed up, a peak set straight.
   */
  arrange?: (ClothPull | ClothTurn)[];
  /**
   * Points held together, as a clasp, a snap, a button through its hole or a
   * hook holds them: a bag's flap to its front, a wrap dress's corner to its
   * side, a cuff's tab to its sleeve.
   */
  fasten?: ClothFastening[];
  /** Elastic bands embedded along piece edges. */
  elastics?: ClothElastic[];
  /** Printed SVG pattern across the cloth's pieces. */
  pattern?: ClothPatternPrint;
  material?: FabricName;
  /** Overrides of the named material. */
  materialOverrides?: Partial<ClothMaterial>;
  /**
   * The scene's own fabrics this cloth names (SceneGraph.fabrics), resolved:
   * filled in where the cloth is built (clothInputs), never stored or sent
   * over MCP, so a fabric edited in the scene reaches every cloth using it.
   */
  sceneFabrics?: Record<string, ResolvedFabric>;
  /** Default grain angle in degrees relative to +v for flat pieces (0 = straight/warp along +v, 90 = cross-grain, 45 = bias). */
  grain?: number;
  /** Mesh edge length, metres. Finer drapes better and costs more. */
  spacing?: number;
  /**
   * Seconds over which seams close and anchored ties wind in. The cloth is
   * held weightless until then, as garment CAD does: falling while the seams
   * close would drop the pieces before they meet.
   */
  sewTime?: number;
  /**
   * Kept off itself and off the other cloth of its layer: folds, pleats, a
   * sleeve against the body, two tails (utils/cloth/clothSelf). Default true.
   */
  selfCollide?: boolean;
  /**
   * Which layer it is worn as: cloth lies outside every cloth of a lower
   * layer (a jacket, 2, over a shirt, 1, over jeans, 0). Cloth of one layer
   * keeps off itself (selfCollide), both ways.
   */
  layer?: number;
  /**
   * Set when the cloth was drafted for a body form: regenerate from these
   * whenever the form's measurements change. See utils/cloth/garments.ts.
   */
  draft?: GarmentDraft;
  /**
   * How a garment starts: worn, sewn on the form (the default); or as its
   * pieces, each laid out flat a little off where it goes, sewn up over the
   * sew time when the scene plays.
   */
  layout?: 'worn' | 'pieces';
}

/**
 * An edge of a garment as it is cut (`neckline`, `hem`, `waist`, `cuff`,
 * `armhole`, `opening`, a tube's `top` and `end`) or one of its seams by
 * name (`side`, `centre`, `armholeL`, `underarmL`, `elbowL`, `dartL`, ...).
 */
export type GarmentLine = string;

/** Trim hardware and decorative notions placed along lines, at points, or scattered across panels. */
export type TrimKind =
  | 'stud' | 'spike' | 'safetyPin' | 'button' | 'buttonhole' | 'bead' | 'zipper' | 'buckle' | 'stitch'
  | 'sequin' | 'rhinestone' | 'pearl' | 'eyelet' | 'hook' | 'pompom' | 'tassel' | 'piping' | 'ribbon';

/**
 * Area scatter configuration for distributing trims across panel interiors
 * using deterministic Poisson-disk / blue-noise sampling in flat UV space.
 */
export interface GarmentTrimScatter {
  /** Panel name(s) to scatter over (`'front'`, `'backL'`, `'sleeve'`, ...); unset scatters over all panels. */
  on?: string | string[];
  /** Target number of trims to place across the selected area (subject to minimum spacing). */
  count?: number;
  /** Minimum UV distance between adjacent scattered trims, metres (default from count or trim spacing). */
  spacing?: number;
  /** Deterministic PRNG seed (default 1). */
  seed?: number;
  /** Organic blue-noise jitter 0..1 within Poisson rings (default 0.85). */
  jitter?: number;
  /** Optional garment-frame height band `[zMin, zMax]` (metres or named BodyHeight). */
  z?: [GarmentHeight, GarmentHeight];
}

/**
 * Something fixed along a line of a garment, at a point, or scattered over an
 * area: studs, buttons (with matching buttonholes across an open seam), beads,
 * sequins, rhinestones, pearls, eyelets, hooks, pompoms, tassels, piping,
 * ribbons, buckles, topstitching, or a zipper whose teeth run the whole line.
 */
export interface GarmentTrim {
  kind: TrimKind;
  /** The line they go along. */
  along?: GarmentLine;
  /** Instead of along a line, one at this point on the garment (a place on the form or [x, y, z] metres: a cap's button where its panels meet). */
  at?: GarmentPoint;
  /** Scatter trims deterministically over panel area(s) via Poisson-disk sampling in flat UV space. */
  scatter?: GarmentTrimScatter;
  /** Between one and the next, metres; a zipper's teeth set their own. */
  spacing?: number;
  /** Across one, metres. */
  size?: number;
  /** Optional height out along the surface normal, metres (e.g. tall cone spikes; defaults to the kind's aspect * size). */
  height?: number;
  rgba?: number[];
  /**
   * For buttons or a zip along an open seam (`opening`): whether each button
   * is fastened through its matching buttonhole on the opposite edge, or the
   * zip done up, holding the two sides together (default true). A number is
   * how much of it is done up from the bottom, 0 to 1 (a zip undone at the
   * neck: 0.85; the top button open). Buttons on a stand are all or none.
   * A zip's is done to it as the scene runs, not built in: changed while it
   * runs, its slider moves there and its teeth shut or open without the
   * garment being remade; dragging its slider (or the pull below it) in the
   * viewport moves it along the zip and writes the result back here.
   */
  fastened?: boolean | number;
  /** For buttons on an opening: the wearer's side whose front laps over and carries the holes (default 'right'). */
  lap?: 'left' | 'right';
  /** For buttons on an opening: how far the lapping front runs on over the other, metres (default 2.2 buttons; 0 for edge to edge; no wider than the front it laps over is across, warned if it is). */
  stand?: number;
  /**
   * Set off across the line, metres: into the cloth from an edge (from a seam, into one side of it, the same all
   * along; negative, the other); several, a row at each (topstitching in a double row: [0.003, 0.009]).
   */
  offset?: number | number[];
}

/** Silhouette shape of a placed appliqué motif. */
export type MotifKind = 'star' | 'heart' | 'diamond' | 'circle' | 'crest' | 'flower' | 'badge' | 'patch';

/**
 * A placed appliqué motif sewn flat or raised onto a garment or cloth piece,
 * following its host triangles via barycentric tacks with 0 crossings.
 */
export interface GarmentMotif {
  /** Optional piece name (defaults to `motif_<index>`). */
  name?: string;
  /** Optional panel name to restrict placement (`'front'`, `'frontL'`, `'back'`, `'sleeveL'`, ...). */
  on?: string;
  /** Where to place the motif: a GarmentPoint on a garment, or `[u, v]` (metres) on a flat ClothPiece. */
  at: GarmentPoint;
  /** Across the motif, metres (default 0.06). */
  size?: number;
  /** Motif silhouette shape (default `'star'`). */
  kind?: MotifKind;
  rgba?: number[];
  /** Fabric material for the appliqué (defaults to the garment's material). */
  material?: FabricName;
  /** In-plane rotation in degrees (default 0). */
  rotation?: number;
  /** Extra outward raised relief height at the motif center, metres (default 0: flat appliqué). */
  raised?: number;
  /** Also place its mirror across the body's centre (x to -x). */
  mirror?: boolean;
}

/** Quilting stitch pattern in flat pattern space. */
export type QuiltingPattern = 'diamond' | 'channel' | 'box' | 'grid';

/**
 * Physical quilting puff between an outer shell and an inner backing/lining
 * layer: stitched tight along the quilting grid while chamber interiors puff
 * outward by `puff` with lofted rest lengths and dynamic XPBD tacks.
 */
export interface GarmentQuilting {
  /** Stitch pattern in flat UV space (default `'diamond'`). */
  pattern?: QuiltingPattern;
  /** Distance between adjacent quilting stitch lines, metres (default 0.08). */
  spacing?: number;
  /** Outward puff loft at the center of each quilted chamber, metres (default 0.012). */
  puff?: number;
  /** Draw topstitching along quilting stitch lines (default true). */
  stitch?: boolean;
  /** Optional panel name(s) to quilt (`'front'`, `'back'`, `'sleeve'`, ...); unset quilts all panels. */
  panels?: string[];
}

/**
 * Elastic embedded along a named garment edge or seam (`waist`, `cuff`, `hem`,
 * `neckline`, ...; `top` is the garment's top opening, whatever it is called).
 */
export interface GarmentElastic {
  along: GarmentLine;
  /** Relaxed elastic length over the flat cut length (0..1, default 0.75). */
  ratio?: number;
  /** Relaxed elastic length, metres (overrides `ratio` when given). */
  length?: number;
  /** Axial stiffness E*A, newtons (force per unit strain; default 12, soft: much stiffer gathers into a sawtooth). */
  stiffness?: number;
}

/**
 * Boning: a stiff strip in a channel along a line of the garment (a seam, or
 * an edge), holding its modelled shape: bones up a bodice's princess seams, a
 * hoop round a skirt along a seam at a height, a wire in a brim. It does not
 * stretch, and resists bending by its flexural rigidity.
 */
export interface GarmentRod {
  along: GarmentLine;
  /** What it is: spiral or flat steel (corsetry), plastic (Rigilene), or hoop steel (crinolines). Sets its stiffness and weight. */
  kind?: 'spiralSteel' | 'flatSteel' | 'plastic' | 'hoopSteel';
  /** Flexural rigidity E*I, N m^2, over its kind's. */
  stiffness?: number;
  /** Only between these heights above the floor, metres or named BodyHeight (a bodice's bones stop at the waist). */
  z?: [GarmentHeight, GarmentHeight];
}

/**
 * A patch pocket on a panel of the garment, sewn on round its sides and
 * bottom, open at the top: placed as a pattern marks it, on the flat piece.
 */
export interface GarmentPocket {
  /** The panel it goes on (`front`, `backL`, `sleeveL`, ...); a name without its L or R takes both, mirrored. */
  panel: string;
  /** Where its middle is, as fractions across and up the panel's flat piece (default 0.5, 0.6); across is mirrored on a right-hand panel. */
  at?: [number, number];
  /** Width across the pocket, metres (default 0.11). */
  width?: number;
  /** Height of the pocket, metres (default 0.12). */
  height?: number;
  rgba?: number[];
}

/**
 * A strap: a flat strip sewn at both ends to two places on a garment, routed
 * clear over the body (shoulder, neck, back, direct, or explicit via-points).
 */
export interface GarmentStrap {
  /** Piece name (a mirrored pair is named with L and R). */
  name?: string;
  /** Where the strap starts on the garment. */
  from: GarmentPoint;
  /** Where the strap ends on the garment. */
  to: GarmentPoint;
  /** Width of the strap, metres (default 0.02). */
  width?: number;
  /** How it routes over the body: 'shoulder' (default), 'neck', 'back', 'direct', or explicit via-points. */
  over?: 'shoulder' | 'neck' | 'back' | 'direct' | GarmentPoint[];
  /** Also its mirror image across the body's centre (x to -x): a left/right pair. */
  mirror?: boolean;
  material?: FabricName;
  rgba?: number[];
  pattern?: ClothPatternPrint;
  /** Grain angle in degrees relative to +v (0 = straight/warp, 90 = cross-grain, 45 = true bias). */
  grain?: number;
}

/**
 * A cord threaded through or tied onto a garment: criss-cross lacing across
 * an opening, a drawstring gathering a casing/edge, or a tie with optional bow.
 */
export interface GarmentCord {
  /** Cord name. */
  name?: string;
  /** Lacing across an opening, drawstring along a casing/edge, or a tie anchored at a point/pair. */
  kind: 'lacing' | 'drawstring' | 'tie';
  /** Named garment line (e.g. 'opening', 'waist', 'hem', 'neckline', 'hoodFace', or a curve name). */
  along?: GarmentLine;
  /** Optional `[from, to]` fraction `0..1` along `along`. */
  span?: [number, number];
  /** Anchor point (for 'tie', or start point). */
  from?: GarmentPoint;
  /** Optional second anchor point (for 'tie' spanning two places). */
  to?: GarmentPoint;
  /** Number of eyelet pairs for lacing (default 5). */
  pairs?: number;
  /** How tight lacing or drawstring draws the opening/casing together (0..1, default 0.5). */
  pull?: number;
  /** Add a tied bow (two loops + hanging tails) at the end/exit/anchor (default false). */
  bow?: boolean;
  /** Cord radius, metres (default 0.002). */
  radius?: number;
  rgba?: number[];
  /** Hanging tail length, metres (default 0.12). */
  tail?: number;
}

/**
 * A belt round a garment, buckled at the front, drawn in so it takes the
 * garment in: along its top edge if it hangs from a band, else round the
 * waist; or round it at a height (round both legs, below the body).
 */
export interface GarmentBelt {
  /** Strap width, metres (default 0.032). */
  width?: number;
  /** Its length over the length round where it goes (default 0.97): how tight. */
  ratio?: number;
  /** Round the garment at this height above the floor, metres or named BodyHeight. */
  at?: GarmentHeight;
  material?: FabricName;
  rgba?: number[];
  /** Show a buckle at the centre front (default true). */
  buckle?: boolean;
}

/**
 * A collar: a piece of its own sewn to the neckline by arc length, standing
 * up the neck by `stand` and folding over at its top (the roll line) into a
 * fall `fall` wide that comes down over the stand and onto the garment. Cut
 * flat from that shape as modelled, and pressed in it. The families are
 * settings of the same few numbers: a band (mandarin) is all stand, no fall;
 * a shirt collar a stand and a fall a little wider; a flat (Peter Pan)
 * collar next to no stand and a wide fall lying on the shoulders, its
 * corners rounded; a notched collar meets lapels at their gorge. On an open
 * neckline it runs from one front edge to the other (from lapel to lapel);
 * round a closed one, it meets itself at the centre front.
 */
export interface GarmentCollar {
  /** Up the neck from the neckline to the roll line, metres (default 0.03; 0 lies flat from the seam). */
  stand?: number;
  /** The stand at the collar's front ends, metres, easing to it from the centre back (default `stand`; a notched collar's falls to about 0.01, where it meets the lapels). */
  standFront?: number;
  /** From the roll line over and down, metres (default 0.045; 0 for a band collar). */
  fall?: number;
  /** How far the fall's front corners reach on past the ends of the neckline, metres; negative holds them back (a spread collar). Default 0. */
  point?: number;
  /** Radius the fall's front corners are rounded to, metres (default 0: square; a Peter Pan collar's are round). */
  round?: number;
  /** The stand cut as a piece of its own, sewn to the fall along the roll line (a shirt's collar band). Default false: one piece, folded. */
  separateStand?: boolean;
  material?: FabricName;
  /** Its fabric changed from `material`'s: interfaced or padded, so it stands (a puffer's stand collar, a shirt collar's band). */
  materialOverrides?: Partial<ClothMaterial>;
  rgba?: number[];
}

/**
 * Lapels: the fronts of an opening turned back from the top button (the
 * break) up to the neckline along a roll line, the facing showing. The front
 * is cut along the roll line and runs on past it, past the opening, into the
 * lapel (one pattern piece), which starts folded back over the front and is
 * pressed so. Its top edge meets the collar at the gorge: a notched lapel's
 * point stands clear of the collar's end; a shawl collar is a lapel whose
 * top runs on round the neck (`shawl`). Needs an `opening`.
 */
export interface GarmentLapels {
  /** The break: where the lapel starts to turn back, metres below the neck point (default 0.22). */
  break?: number;
  /** Across the lapel at its top, from the roll line to its point, metres (default 0.075). */
  width?: number;
  /** How far the lapel's point stands above square to the roll line, metres: about 0 a notched lapel, more a peak lapel (default 0.01). */
  peak?: number;
  /** Where the roll line meets the neckline, as a fraction of the way out from the centre front to the neck's side (default 0.8). */
  rollAt?: number;
  /** How much of the lapel's top edge, from its point, stands free of the collar (the notch), metres; the rest is the gorge seam, sewn to the collar's end (default 0.035). */
  notch?: number;
  /** A shawl collar: the lapels run on round the back of the neck, cut in one with the fronts and seamed at the centre back, no collar of their own (`collar` gives the stand and fall round the neck). */
  shawl?: boolean;
}

/**
 * A plane through a garment, and where on it it applies: the generic line a
 * draft cuts or seams along (a princess seam, a yoke, a centre-back zip, a
 * one-shoulder neckline, a backless cut). Metres, in the form's frame: Z up,
 * +x the wearer's left, -y the front.
 */
export interface GarmentPlane {
  /** A point the plane passes through (a place on the form or [x, y, z] metres). */
  point: GarmentPoint;
  /** Its normal; a cut takes away the cloth on this side. */
  normal: number[];
  /**
   * Scope to specific form parts (`'skin'`, `'armL'`, `'armR'`, `'legL'`, `'legR'`, `'head'`)
   * or panel regions (`'front'`, `'back'`, `'frontL'`, `'frontR'`, `'backL'`, `'backR'`,
   * `'torso'`, `'sleeve'`, `'sleeveL'`, `'sleeveR'`). Accepts a single name or an array.
   */
  on?: string | string[];
  /** Only on the garment's front (true) or back (false). */
  front?: boolean;
  /** Only between these heights, metres or named BodyHeight; and these x, either side. */
  z?: [GarmentHeight, GarmentHeight];
  x?: [number, number];
  /** Also its mirror image across the body's centre (x to -x): a pair, left and right. */
  mirror?: boolean;
}

/** A seam along a plane: sewn, or cut and left `open` (an opening, fastened by its trims). */
export interface GarmentPlaneSeam extends GarmentPlane {
  name: string;
  open?: boolean;
}

/** A height on the body by name: the high point of the shoulder, the shoulder, bust, waist, hip, crotch. */
export type BodyHeight = 'hps' | 'shoulder' | 'bust' | 'waist' | 'hip' | 'crotch';

/** A garment height: metres above the floor, a named body height, or a height offset by `dz`. */
export type GarmentHeight = number | BodyHeight | { z: number | BodyHeight; dz?: number };

/**
 * A place on the form, found on the garment where it lies over it, so it
 * follows the form when the form's measurements change. Metres, the form's
 * frame (Z up, +x the wearer's left, -y the front). One of:
 * - a point, `[x, y, z]`;
 * - a landmark of the form (its +x one), moved by `offset`;
 * - on the body's front (or `back`) at a height (a number, or a named one
 *   moved by `dz`), `x` across from the centre;
 * - on a limb: `along` it from its root (a fraction of its length, `joint`:
 *   the elbow or ankle, or `apex`: the tip of its dome cap), moved `dAlong`
 *   metres, on the side of it that `face` points to (`[0, 1, 0]`: the back of
 *   an arm; optional at `apex`).
 */
export type GarmentPoint =
  | number[]
  | { landmark: 'bustPoint' | 'shoulderPoint' | 'armOrigin'; offset?: number[] }
  | { z: number | BodyHeight; dz?: number; x?: number; back?: boolean }
  | { limb: FormLimbName; along: number | 'joint' | 'apex'; dAlong?: number; face?: number[] };

/**
 * One sample of where a piece sewn on lies as worn (GarmentAttachment.worn):
 * either `[u, v, x, y, z]` in metres, or `[u, v, place]` where `place` is a
 * GarmentPoint so the piece follows another figure or size.
 */
export type WornPoint = number[] | [number, number, GarmentPoint];

/**
 * A dart: a wedge of cloth folded out and sewn, so a flat piece takes a
 * shape it could not lie flat in. The garment is slit along a line from the
 * apex (straight as seen from the apex's side: the line through the apex
 * that its direction and the way the garment faces there span); flattened,
 * the slit opens into the dart's wedge, both legs the length of the line;
 * worn, they are sewn closed. Its width at the open end (its take-up) is not
 * asked for: it is what the piece opens by when laid flat, which is how much
 * the cloth must give there.
 */
export interface GarmentDart {
  /** Its name, as a garment line (a trim or rod can run along it); a mirrored pair is named with L and R. */
  name: string;
  /** Its point, where the shaping is and the stitching ends; for a double-ended dart, its middle, where it is widest. */
  apex: GarmentPoint;
  /** Which way it runs from the apex toward its open end: a direction in the form's frame... */
  direction?: number[];
  /** ...or toward a place on the form (one or the other; `to` wins). */
  to?: GarmentPoint;
  /**
   * How far it runs from the apex, metres, measured along its direction.
   * Unset, on until it meets a seam or an edge: single-ended, open there.
   */
  length?: number;
  /** Double-ended (a fish-eye, inside a panel): it also runs this far back the other way from the apex, metres. */
  back?: number;
  /** Also its mirror image across the body's centre (x to -x): a pair, left and right. */
  mirror?: boolean;
  /**
   * Round the limb its apex is on (a point on a limb), not straight: from the
   * seam under the limb round to the apex, at the apex's place along it (an
   * elbow's dart). `direction`, `to`, `length` and `back` are not read.
   */
  round?: boolean;
}

/**
 * Fullness: more cloth on one side of a seam than the seam is long, sewn in.
 * The extra lives in the flat piece and the sewing, and the drape makes of it
 * what it makes: a sleeve cap eased into its armhole with no visible fold,
 * a skirt gathered into a bodice in soft folds, pleats folded and stitched at
 * a waist and falling open below, tucks stitched down a way as shaping.
 */
export interface GarmentFullness {
  /** The seam the fuller cloth is sewn into: a draft seam's name (`waist`, `yoke`) or the garment's own (`armhole` takes both armholes). */
  along: GarmentLine;
  /**
   * How the extra goes in: `ease`, a little (up to ~6%) spread evenly, flattened
   * into the piece and never seen; `gather`, evenly over the seam (or `from`..`to`
   * of it) in soft folds; or folded into pleats: `knife` (all one way), `box`
   * (two folds turned away from each other under a flat face) or `inverted`
   * (two folds meeting). A tuck is a knife pleat stitched down (`stitched`).
   */
  kind?: 'ease' | 'gather' | 'knife' | 'box' | 'inverted';
  /** Cloth along the seam over the seam's length: ease about 1.03, gathers 1.5 to 2.5, knife pleats edge to edge 3. */
  ratio?: number;
  /** Pleats on each panel, evenly spaced (default 6). */
  count?: number;
  /** Or where each pleat's middle is, as fractions along each panel's stretch of the seam, from its left as you look at its outside. */
  at?: number[];
  /** Gathers only over this stretch of each panel's seam, as fractions from its left (default 0 to 1). */
  from?: number;
  to?: number;
  /** Pleats stitched down this far from the seam, metres (pressed pleats, release tucks); open below. */
  stitched?: number;
  /**
   * Pleats pressed: their creases set to the hem (default true). Unpressed,
   * they are folded only as far as they are stitched, and fall open below.
   */
  pressed?: boolean;
  /** Which way knife pleats' folds face, as you look at a panel's outside (default right: round the body one way). */
  facing?: 'left' | 'right';
  /** Which side of the seam carries it: the panels `below` it (a skirt from a waist) or `above` (release tucks up a bodice from its waist). Default: the one on a limb at a seam between a limb and the body (a sleeve), else below. */
  side?: 'below' | 'above';
  /** Or the panels that carry it, by name (`front` takes frontL and frontR). */
  panels?: string[];
}

/** How a sleeve joins the body: an armhole seam, a raglan seam from the neckline, or cut in one with the bodice. */
export type SleeveCut = 'setIn' | 'raglan' | 'cutOn';

export type GarmentKind = 'tshirt' | 'dress' | 'skirt' | 'gown' | 'jacket' | 'trousers' | 'tube' | 'sock' | 'hat';

/** A limb of a body form, as a tube garment goes over it. */
export type FormLimbName = 'armL' | 'armR' | 'legL' | 'legR' | 'head';

/**
 * A level that varies along a line: points [t, value], t from 0 to 1, joined
 * straight; past the first and last, held level. `repeat`: the whole profile
 * that many times over t's span (points, scallops).
 */
export interface EdgeProfile {
  points: number[][];
  repeat?: number;
}

/**
 * One open edge of a garment shaped by a profile.
 * - `neckline`: t across from the centre (0) to the side (1); value = how far
 *   it drops there, as a fraction of its depth (round is sqrt(1 - t^2), a V
 *   1 - t). `side` front (default) or back; `width` widens it, metres each side.
 * - `hem`, `top` (a band's top edge; a tube's or hat's start, its band), `cuff` (both sleeves' ends), `end` (a
 *   tube's): t round the part from the centre front (a limb: from its
 *   underside; an upright one, the head, from its front) toward the wearer's left, back at 0.5; value = metres longer
 *   there (lower for a hem, higher for a top, further along for a cuff).
 */
export interface GarmentEdge {
  along: 'neckline' | 'hem' | 'top' | 'cuff' | 'end';
  profile: EdgeProfile;
  side?: 'front' | 'back';
  width?: number;
}

/**
 * A dab of sculpting on a garment's silhouette: the cloth stood further off
 * the body round a point (or closer, negative), falling smoothly to nothing
 * at `radius`. Dabs add up; a stroke is a run of them. In the form's frame
 * (Z up, metres, +x the wearer's left, -y the front), as the garment is
 * modelled, before it hangs.
 */
export interface GarmentSculpt {
  at: GarmentPoint;
  radius: number;
  /** Metres further off at the middle; negative, closer (never inside the fit it would have with no ease). */
  amount: number;
  /** Also its mirror across the centre (x to -x). Default true. */
  mirror?: boolean;
}

/**
 * A line drawn on a garment, any curve: its points in order on the garment
 * as modelled (the form's frame, Z up, metres — or places on the form so
 * it follows another figure or size), laid on its surface and followed
 * between them.
 * - `seam`: cut and sewn back, a panel line where the pieces part (a curved
 *   yoke, a spiral, a panel no one has a name for). Ended inside a panel, it
 *   is sewn shut and opens flat as a dart.
 * - `open`: cut and left open: a slit, a vent, an opening.
 * - `cut`: cut, and the smaller part it cuts off taken away: a closed one a
 *   cut-out, an open one from an edge back to an edge a new line for it (a
 *   neckline, a hem, an armhole drawn by hand). Its edge is named `name`.
 * - `line`: only marked, nothing cut: a named line on the garment for trims,
 *   topstitching or a piece sewn on to follow (a jeans fly's curve, a yoke's).
 */
export interface GarmentCurve {
  name: string;
  kind: 'seam' | 'open' | 'cut' | 'line';
  points: GarmentPoint[];
  /** Round to its first point again. */
  closed?: boolean;
  /** Also its mirror across the centre (x to -x), the pair named L and R. */
  mirror?: boolean;
  /**
   * Drawn on a piece sewn on (by its name), not on the garment: it cuts,
   * seams or opens that piece alone, never the garment's cloth under it.
   * Unset, it is on the garment's own panels.
   */
  on?: string;
}

/**
 * A piece cut flat to its own outline and let into a slit in the garment: an
 * underarm gusset, a godet, a crotch gusset. The slit runs along one of the
 * garment's lines (a seam, an edge, a drawn curve or mark), as long as the
 * outline from `ends[0]` to `ends[1]`, centred at `near` (or `at`); it is
 * opened to the outline's shape laid on the cloth there, and the outline's
 * two sides between its ends are sewn to the slit's two lips, point for
 * point by length along each (a side longer than the cloth it meets past
 * an edge, a godet's below a hem, stays free).
 */
export interface GarmentInsert {
  name: string;
  /** Its outline flat, metres, in order round. */
  outline: [number, number][];
  /** The outline's points at the slit's two ends. Default [0, half way round]. */
  ends?: [number, number];
  /** The line the slit runs along, by name (`side`, `sideL`, a drawn curve's name); a name without its L or R takes both. */
  along: string;
  /** Where on the line its middle is: the point of the line nearest this (a place on the form or [x, y, z] metres); one insert, on the run nearest. */
  near?: GarmentPoint;
  /** Or as a fraction along each run of the line (0 to 1; default 0.5): one insert on each, named by side. Kept within the run. */
  at?: number;
  material?: FabricName;
  rgba?: number[];
  pattern?: ClothPatternPrint;
  materialOverrides?: Partial<ClothMaterial>;
  /** Grain angle in degrees relative to +v (0 = straight/warp, 90 = cross-grain, 45 = bias). */
  grain?: number;
}

/**
 * A piece of cloth of any shape sewn onto a garment along one of its lines:
 * a ruffle, a ribbon, a flounce, a cape, a peplum, a panel nobody has named.
 * Drawn flat as a pattern piece is; the stretch of its outline that is sewn
 * goes along the line (gathered or eased by however much longer it is), the
 * rest hangs from there as the cloth falls.
 */
/** Which lip of an opening a piece is sewn to (GarmentAttachment.lip): the one lying that way from the line, or both. */
export type AttachLip = 'left' | 'right' | 'above' | 'below' | 'front' | 'back' | 'both';

export interface GarmentAttachment {
  name: string;
  /** Its outline flat, metres, in order round. */
  outline: [number, number][];
  /** Optional interior cutout holes, each a closed loop in pattern space (metres). */
  holes?: ClothHole[];
  /** The stretch of the outline sewn on: from point `sewn[0]` round the way the outline runs to point `sewn[1]`. Default [0, 1], its first side. */
  sewn?: [number, number];
  /**
   * The garment line it is sewn along, by name: an edge (`hem`, `neckline`, `cuff`), a seam (`side`, `armholeL`), a drawn curve. A name with L and R takes both.
   * Unset (with `worn`): sewn on where it lies, onto the garment under its sewn side (a patch pocket on a panel).
   */
  along?: string;
  /**
   * Along an opening (a line left open: a slit, a vent, a jacket's front), which of its two lips it is sewn to:
   * the one lying that way from the line (`left`/`right` the wearer's, `above`, `below`, `front`, `back`), or
   * `both` (sewn in between them, closing the opening along its span). Default: the lip on the side away from
   * where the piece's own cloth lies, so it laps over the opening (a flap on a slit's upper lip, a stand off one
   * front over the other). Ignored on a line with one side.
   */
  lip?: AttachLip;
  /**
   * From where to where along the line, as fractions of its length. Default the whole of it.
   * Round a closed line (a hem, a neckline, a cuff) 0 is the point of it furthest to the front, and it runs toward
   * the wearer's left; a span from more to less runs across 0 (from 0.9 to 0.1, across the front).
   */
  span?: [number, number];
  /** That many of it side by side along the span, each sewn along its share (a fringe, a row of ribbons, scallops). Default 1. */
  repeat?: number;
  /**
   * Stretches of its own outline sewn together, each from one point round the way the outline runs to another, paired
   * by fraction along each (`reversed`: the second's end to the first's start): a hood's crown folded and sewn, a tube, a pouch.
   */
  joins?: { a: [number, number]; b: [number, number]; reversed?: boolean; /** `b` is a stretch of this other piece sewn on (by its name): two halves of a hood sewn along their curved back seam. */ with?: string }[];
  material?: FabricName;
  rgba?: number[];
  /** Its fabric's properties changed from `material`'s (a cap's peak: a stiff board, thick and hard to bend), as a cloth's own `materialOverrides`. */
  materialOverrides?: Partial<ClothMaterial>;
  /** Printed on it (a bandana's paisley, a scarf's check). */
  pattern?: ClothPatternPrint;
  /** More stretches of its outline sewn down onto the garment where they lie as worn (`worn`), each from one point round to another: a pocket's sides, a loop's two ends. */
  tacked?: [number, number][];
  /**
   * Where it lies as worn: points [u, v, x, y, z] or [u, v, place] (a place on
   * its flat outline (u, v) and where that is on the form — raw metres or a
   * GarmentPoint so it follows another figure or size). It starts so, the cloth
   * between following (a piece detached from a collar or a pocket keeps its
   * shape and place), instead of hung from its line; its sewn side still goes
   * onto `along` when that is set.
   */
  worn?: WornPoint[];
  /**
   * Its mesh as it was made, when `worn` holds every point of it: triangles
   * by sample index, its outline the first samples in order. While its
   * outline is still those points it is built on this mesh as it was (a
   * detached piece keeps its points); redrawn, it is meshed afresh.
   */
  wornTris?: number[];
  /** Held on the garment where it starts lying over it: free to lift off, not to slide (a patch pocket's body, a belt through its loops). */
  lies?: boolean;
  /**
   * Starts worn over the part of the body its line goes round (a limb, the
   * head), on along it from the line, instead of hanging from the line.
   * Where the line goes round none, it hangs. Default false.
   */
  fit?: boolean;
  /** Worn over its part (`fit`), then pushed back over its line before the scene starts, as a hand pushes a hood back, and let fall. Default false. */
  pushedBack?: boolean;
  /**
   * Stretches of its outline with elastic in a casing, or a drawstring in a
   * channel drawn up, each from one point round to another: drawn in to
   * `ratio` of its length (default 0.75), `stiffness` its E*A in newtons.
   */
  elastics?: { edge: [number, number]; ratio?: number; stiffness?: number }[];
  /** Rests in the shape it starts in (`worn`), not flat: pressed, or interfaced (a collar's roll). */
  pressed?: boolean;
  /** Trims on it, each at a point of its flat outline (u, v): a buckle, buttons on a stand. */
  trims?: { kind: GarmentTrim['kind']; at: [number, number]; size?: number; height?: number; rgba?: number[] }[];
  /**
   * Set in a curve, metres: bent round an axis running out from the middle
   * of its sewn side, this radius, its sides turned down toward the garment
   * it is sewn to (negative: up). It rests so; a board holds it (a cap's
   * pre-curved peak, a curved brim). Unset, it rests flat.
   */
  bend?: number;
  /** Grain angle in degrees relative to +v (0 = straight/warp, 90 = cross-grain, 45 = bias). */
  grain?: number;
}

/**
 * A pattern piece redrawn: points on its outline as cut (`from`, in order
 * round it, in the piece's flat frame as the pattern draws it, metres) moved
 * to `to`. The outline between two of them follows the pair (turned and
 * stretched with it), the cloth inside with the outline, and the garment is
 * sewn from the piece so drawn: one source for the pattern and the drape.
 */
export interface GarmentOutline {
  /** The piece, by its exact name: a panel of the garment (`frontL`, `back`, `sleeveR`). */
  piece: string;
  from: [number, number][];
  to: [number, number][];
  /** Also on the piece cut as its mirror image (frontR of frontL), mirrored. Default true. */
  mirror?: boolean;
}

/** What a piece is fused to: a woven or a knit (tricot) fusible interfacing. */
export type InterfacingKind = 'woven' | 'knit';

/**
 * A piece fused to interfacing, as a tailor fuses a jacket's fronts and
 * collar: its fabric made firmer to bend and stretch, a little heavier, and
 * no longer giving (clothFabricData.fused). By piece name, as pieceFabrics
 * names them (`front` takes frontL and frontR; `collar`, `collarStand`).
 */
export interface GarmentInterfacing {
  piece: string;
  /** Default woven. */
  kind?: InterfacingKind;
}

/**
 * A piece of a garment in a fabric or colour of its own: one of its panels
 * (`front` takes frontL and frontR, as a pocket's panel does) or a piece sewn
 * on (`collar`, a pocket, an attachment by its name). A yoke in a contrast
 * colour, sleeves in another cloth, a leather collar on a wool coat.
 */
export interface GarmentPieceFabric {
  piece: string;
  material?: FabricName;
  /** Its fabric's properties changed from `material`'s, as a cloth's own `materialOverrides`. */
  materialOverrides?: Partial<ClothMaterial>;
  rgba?: number[];
  /** Its face toward the body drawn otherwise than its outside (a two-sided fabric), over the garment's `inside`. */
  inside?: GarmentFace;
}

/**
 * How the face of a fabric toward the body looks, where it is not as the
 * outside: a two-sided fabric (a bonded double-face wool, a suede-backed
 * leather, a reversible print). Only how it is drawn; the cloth is one sheet.
 * Shows wherever that face is seen: inside the neck and cuffs, an open front,
 * a lapel or cuff turned back.
 */
export interface GarmentFace {
  rgba?: number[];
  /** Printed on that face instead of the outside's print (none: plain). */
  pattern?: ClothPatternPrint;
  /** How that face catches the light, as this fabric's (its weight and stretch stay the cloth's). */
  material?: FabricName;
}

/**
 * A lining drafted from the garment: its body pieces again, less the facings
 * and a little less ease, sewn inside it to the facings at its openings and
 * neckline and to the turn-up of its hem and cuffs, so it shows at none of
 * them. Its pieces are named `lining_<panel>`, the facings `facing_<panel>`.
 */
export interface GarmentLining {
  /** Its fabric (default taffeta). */
  material?: FabricName;
  /** Its colour (default the garment's, darker). */
  rgba?: number[];
  pattern?: ClothPatternPrint;
  /** Round the body less than the shell, metres of circumference (default what lying inside it takes: it rests just inside). */
  ease?: number;
  /** Facing width along the faced lines, metres (default 0.06; 0: no facings, the lining sewn right at the edge). */
  facing?: number;
  /** The lines faced (default every opening and the top: the neckline or a band); the other open edges are turned up. */
  faced?: GarmentLine[];
  /** How far up the hem, cuffs and other open edges are turned, the lining sewn to the turn-up's edge, metres (default 0.04). */
  turnUp?: number;
  /** The jump pleat at a turn-up: lining cut this much longer than where it is sewn, a fold that lets the shell move, metres (default 0.015; pattern only). */
  jump?: number;
  /** Optional quilting puff stitching the shell and lining together into puffed chambers. */
  quilting?: boolean | GarmentQuilting;
}

export interface GarmentDraft {
  garment: GarmentKind;
  /** Name of the body form it is fitted to, refitted whenever that form changes. */
  fitTo?: string;
  /**
   * The measurements it is cut to when it is on no form (`fitTo` unset): its
   * form was deleted, or it was made without one. It starts as it would be
   * worn on a form of these and, with nothing inside it, falls.
   */
  form?: BodyFormMeasurements;
  /**
   * Where it starts on the body: at the neck, with a neckline (a bodice); or
   * from a band, at a named body height (`'waist'`, `'bust'`, ...), an offset
   * `{ z, dz }`, or a height above the floor in metres (a strapless bodice, a
   * hip-slung skirt). Not for a tube (`over`).
   */
  top?: 'neck' | GarmentHeight;
  /** Follows each leg down (trousers) instead of hanging past them (a skirt, a dress). */
  legs?: boolean;
  /** Ease over the body, metres of circumference at chest, waist and hip. */
  ease?: number;
  /** For a garment from a waistband (`top: 'waist'`): ease round the waist itself, metres of circumference, snug so it holds. */
  waistEase?: number;
  /** Hem below the waist, metres (trousers: waistband to hem). Past the floor, it lies on it. */
  length?: number;
  /** Skirt flare: hem circumference over hip circumference. Trousers: hem over thigh. */
  flare?: number;
  /** Extra length at the centre back, metres, tapering off to the sides: a train. */
  train?: number;
  /** Sleeve length from the shoulder point, metres; 0 for sleeveless. */
  sleeve?: number;
  /** Left-arm sleeve length from the shoulder point, metres (overrides `sleeve`; 0 omits the left sleeve). */
  sleeveL?: number;
  /** Right-arm sleeve length from the shoulder point, metres (overrides `sleeve`; 0 omits the right sleeve). */
  sleeveR?: number;
  /** Round the sleeve at its cuff, metres; 0 for as wide as the sleeve. */
  cuff?: number;
  /**
   * A set-in sleeve cut in one piece (1: an underarm seam, its elbow shaping
   * eased in there and the rest an elbow dart) or two (2: a tailored top and
   * under sleeve, seamed through the crook and down the back of the elbow,
   * the elbow's shaping taken up in the curved hind-arm seam, no dart).
   * Unset: one.
   */
  sleevePieces?: 1 | 2;
  /**
   * How the sleeves join the body (SleeveCut): `setIn` (an armhole seam round
   * the arm's root), `raglan` (a seam from the neckline down to under the arm,
   * the sleeve's top making the shoulder) or `cutOn` (in one with the bodice,
   * no armhole seam: a kimono, as deep under the arm as `armhole` says a
   * dolman). Unset: cut on where `armhole` is over 0.05, else set in.
   */
  sleeveCut?: SleeveCut;
  /** The left sleeve's cut (overrides `sleeveCut`). */
  sleeveCutL?: SleeveCut;
  /** The right sleeve's cut (overrides `sleeveCut`). */
  sleeveCutR?: SleeveCut;
  /**
   * Sleeveless: the armhole cut this much deeper, metres. A cut-on sleeve: how
   * far below the arm's root it runs into the side (at least just under the
   * arm: a kimono; deep, a dolman or batwing). A raglan's seams meet this much lower under the arm.
   */
  armhole?: number;
  /** Front neckline below the neck point, metres. */
  neckline?: number;
  /** Open down the centre front, its edges left unsewn: a jacket, a coat. */
  opening?: boolean;
  /** More cuts, each taking away the cloth on its normal's side: shaping a neckline, a back, a shoulder. Their edges are named `cut`, or by `name`. */
  cuts?: (GarmentPlane & { name?: string })[];
  /** More seams, each cutting the garment along a plane: princess lines, a yoke, a centre-back opening. */
  seams?: GarmentPlaneSeam[];
  /** Studs, buttons, zippers, beads, sequins, pearls, etc.: along lines, at points, or scattered over panels. */
  trims?: GarmentTrim[];
  /** Placed appliqué motifs (star, heart, diamond, circle, crest, flower, badge, patch) sewn onto panels. */
  motifs?: GarmentMotif[];
  /** Boning in channels along the garment's lines (`side`, a draft seam's name, `top`, `hem`, ...). */
  rods?: GarmentRod[];
  /**
   * Fullness sewn into seams: ease, gathers, pleats, tucks. A seam between a
   * limb and the body (a set-in sleeve's armhole) is eased by default, by as
   * much as the fabric does not give (woven 3%, leather 4%, knits none); an
   * entry for it with `ratio: 1` turns that off.
   */
  fullness?: GarmentFullness[];
  /** Elastic bands embedded along named garment lines (`waist`, `cuff`, `top`, `neckline`, `hem`, ...). */
  elastics?: GarmentElastic[];
  /** Patch pockets sewn onto the garment's panels (sides and bottom stitched, top open). */
  pockets?: GarmentPocket[];
  /** Loops for a belt, sewn on over where it runs (true for 5, or how many; 5 with a belt unless false or 0). */
  beltLoops?: boolean | number;
  /** A belt round the waist (with belt loops unless `beltLoops` is false/0). */
  belt?: boolean | GarmentBelt;
  /** Straps sewn at both ends to different places on the garment, lying over the body (shoulder, halter, cross-back). */
  straps?: GarmentStrap[];
  /** Cords threaded or tied on the garment: lacing across openings, drawstrings along casings/edges, and ties/bows. */
  cords?: GarmentCord[];
  /** Printed SVG pattern across the garment's pieces. */
  pattern?: ClothPatternPrint;
  /** A collar sewn to the neckline (a garment from the neck). */
  collar?: GarmentCollar;
  /** The fronts turned back into lapels above the top button (with an `opening`). */
  lapels?: GarmentLapels;
  /**
   * A tube garment (sock, glove, hood, cuff): the limb it goes round, from
   * and to where along it (0 the root, 1 the end: a leg's toe, an arm's
   * fingertips, the crown), and whether it closes over the `to` end.
   */
  over?: FormLimbName;
  from?: number;
  to?: number;
  cap?: boolean;
  /** How many panels round a tube garment, cut along it; a dome wants more (a hat's crown six), a sock two. */
  gores?: number;
  /**
   * Shaped to the body under the bust, with darts (a fitted dress); or not,
   * hanging straight from its widest above (a t-shirt). A front with neither
   * cannot be cut flat.
   */
  fitted?: boolean;
  /**
   * Steam-blocked or pressed in 3D as modelled (a structured cap's buckram
   * crown, a moulded piece): its pattern pieces still cut flat, while its
   * bending stencils rest at the modelled 3D curvature rather than flat.
   */
  pressed?: boolean;
  /**
   * The darts it is shaped with. Unset or true: the bust and waist darts a
   * bodice gets where it needs them; false: none (the draft's own seams
   * shape it instead: princess lines). A list: these as well, anywhere (an
   * elbow, a back waist, a skirt's waist), the plan's own left out where one
   * of these already shapes (its apex near theirs).
   */
  darts?: boolean | GarmentDart[];
  /**
   * Its open edges shaped: each a profile of the edge's level along it,
   * instead of one level all round. A V or square or sweetheart neckline, a
   * high-low or pointed or scalloped hem, a sleeve drawn out to a point.
   */
  edges?: GarmentEdge[];
  /**
   * Its silhouette sculpted: the stand-off off the body pushed out or drawn
   * in round points, any shape (a bubble, a cocoon, a shoulder, a shelf).
   * The pieces are cut to whatever it makes.
   */
  sculpt?: GarmentSculpt[];
  /** Whether high-curvature sculpted domes automatically generate flattening darts (default true). */
  sculptAutoDarts?: boolean;
  /** Curves drawn on it: seams, openings, and cuts that take cloth away. */
  curves?: GarmentCurve[];
  /** Cloth of any shape sewn on along its lines: ruffles, ribbons, capes, flounces. */
  attached?: GarmentAttachment[];
  /**
   * Pieces let into slits (GarmentInsert): a gusset, a godet. Unset or true:
   * the plan's own where the garment needs one (a woven cut-on sleeve's
   * underarm gusset); false: none; a list: these as well, a plan's of the
   * same name replaced.
   */
  inserts?: boolean | GarmentInsert[];
  /** Its panels' pattern pieces redrawn (GarmentOutline): the garment is cut and sewn to them. */
  outlines?: GarmentOutline[];
  /** Pieces in a fabric or colour of their own, over the garment's; later entries win. */
  pieceFabrics?: GarmentPieceFabric[];
  /** Grain angle in degrees per named piece relative to +v (0 = straight/warp, 90 = cross-grain, 45 = true bias). */
  pieceGrains?: Record<string, number>;
  /**
   * Pieces fused to interfacing. Unset: its collar and stand, and what the kind
   * fuses (a jacket's fronts), when its fabric is a woven (gives under 6%); [] fuses none.
   */
  interfacing?: GarmentInterfacing[];
  /** Its fabric's face toward the body, where that is not as its outside (two-sided fabric). Unset: the same both sides. */
  inside?: GarmentFace;
  /** Lined: true for the default lining, or one of these. Unset or false: unlined. */
  lining?: boolean | GarmentLining;
  /** Quilted puff between outer shell and inner backing/lining: true for default diamond quilting, or a GarmentQuilting spec. */
  quilting?: boolean | GarmentQuilting;
  material?: FabricName;
  rgba?: number[];
}

/**
 * A dress form's measurements, metres. Circumferences are round the body,
 * as a tape measures them; heights are from the floor.
 */
export type BodyFigure = 'male' | 'female';

export interface BodyFormMeasurements {
  /** The figure's build: where the waist and hips sit, the bust, the set of the shoulders. */
  figure: BodyFigure;
  height: number;
  /** Round the fullest part of the chest (the bust, on a female figure). */
  chest: number;
  /** Round the ribcage just under the bust; equal to the chest for no bust. */
  underbust: number;
  waist: number;
  hip: number;
  neck: number;
  /** Shoulder point to shoulder point, across the back. */
  shoulderWidth: number;
  /** Shoulder point to wrist. */
  armLength: number;
  /** Round the upper arm. */
  upperArm: number;
  /** Arms down from horizontal, degrees: 90 hangs straight, 45 is an A-pose. */
  armAngle: number;
  /** How far the forearm turns forward from the upper arm at the elbow, degrees: 0 is straight. */
  elbowBend: number;
  /** Each leg swung out from the hip, degrees, front view, the feet on the floor: 0 stands with the feet under the hips, more is wider. */
  stance: number;
  /** How far the knees bend, degrees: 0 is locked straight; the hips come down, the feet stay planted and the torso upright. */
  kneeBend: number;
  /*
   * The rest are optional: unset, each is the usual proportion for the
   * figure at its height (formProportions.ts), and the form is exactly the
   * one those proportions give. Set, it fixes its landmark. Heights chain
   * up from the floor and are kept in order (see resolveHeights).
   */
  /** Crotch to floor, straight down the inside leg. */
  inseam?: number;
  /** Crotch depth: from the crotch straight up to the waist. */
  rise?: number;
  /** From the waist straight down to the fullest part of the hips. */
  waistToHip?: number;
  /** Nape to waist down the centre back; the nape taken at the top of the shoulders (HPS). */
  backLength?: number;
  /** From the top of the shoulder at the neck (HPS) straight down to the level of the bust points. */
  shoulderToBust?: number;
  /** Bust point to bust point. */
  bustSpan?: number;
  /** Round the wrist. */
  wrist?: number;
  /** Round the thigh, about halfway from the crotch to the knee. */
  thigh?: number;
  /** Round the knee. */
  knee?: number;
  /** Round the fullest part of the calf. */
  calf?: number;
  /** Round the narrowest part of the leg above the ankle bone. */
  ankle?: number;
  /**
   * Complexion along a perceptual human-tone spectrum (0..1, spanning deep
   * espresso, reddish mahogany, warm umber, golden bronze, terracotta, olive,
   * honey, peach and rosy porcelain). Unset: neutral studio plaster. Visual
   * only — does not alter form geometry or garment fitting.
   */
  skinTone?: number;
  /**
   * The standard size the measurements were started from ('UK 12', 'US 8',
   * 'EU 38'; utils/cloth/sizeCharts.ts). Given in a change, it sets them to
   * that size's; any measurement can then be changed. A label, not a
   * measurement: the form is built from the measurements alone.
   */
  size?: string;
}
