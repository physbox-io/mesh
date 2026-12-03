/**
 * The built-in fabrics: each one's numbers as the cloth solver takes them
 * (ClothMaterial), its name in the editor, and the family it is listed in.
 * Pure data, imported by the solver, the editor and the pattern alike.
 *
 * Shade cloth (a membrane) is given as the solver takes it. Every other is
 * written in the units fabric is measured in (g/m², mm,
 * tensile stiffness N/m, flexural rigidity µN·m per metre width, friction,
 * stretch and ease as fractions) and converted below, each a value chosen
 * inside the range the sources report for that cloth:
 *
 * - Weights and thicknesses: typical trade weights and caliper thicknesses
 *   (M. Humphries, Fabric Reference, 4th ed., Pearson 2009; Fabric Glossary,
 *   4th ed., Pearson 2009); a thickness is the cloth's at the KES 0.5 gf/cm²
 *   (≈ 50 Pa) reference pressure.
 * - Bending: KES-F bending rigidity B (S. Kawabata, The Standardization and
 *   Analysis of Hand Evaluation, 2nd ed., Textile Machinery Society of Japan
 *   1980; S. Kawabata & M. Niwa, "Fabric performance in clothing and clothing
 *   manufacture", J. Text. Inst. 80(1) 1989, 19-50) and FAST bending
 *   rigidity (P. G. Minazio, "FAST - fabric assurance by simple testing",
 *   Int. J. Clothing Sci. Tech. 7(2/3) 1995, 43-48). 1 gf·cm²/cm ≈ 98 µN·m.
 *   Shirtings and silks are 0.01-0.1 gf·cm²/cm (1-10 µN·m), worsted suiting
 *   5-12 µN·m by FAST, coatings and corduroy an order more. A fused
 *   composite bends several times stiffer than its shell (J. Fan, W.
 *   Leeuwner & L. Hunter, "Compatibility of outer and fusible interlining
 *   fabrics in tailored garments", Text. Res. J. 67, 1997).
 * - Stretch: the tensile stiffness at small strain from KES-F tensile
 *   curves (Kawabata 1980; J. Hu, Structure and Mechanics of Woven Fabrics,
 *   Woodhead 2004): a few kN/m for knits and sheers, ~10 kN/m for a firm
 *   twill. The solver caps it to what its step can hold (stableYoung), so
 *   these set the order between fabrics more than the strain itself.
 * - Friction: fabric-on-fabric kinetic coefficients 0.2-0.7, silks and
 *   satins lowest, napped and piled cloth highest (J. O. Ajayi, "Fabric
 *   smoothness, friction, and handle", Text. Res. J. 62(1) 1992, 52-59).
 * - Air: about 1.2 square on for a closed cloth; a sheer or a net lets the
 *   air through and takes less of it (G. I. Taylor, "Air resistance of a
 *   flat plate of very porous material", ARC R&M 2236, 1944).
 * - Give (how far it stretches to take a shape it was not cut to) and
 *   easeIn (how much longer than its seam an edge can be eased in): a knit's
 *   give from its usable stretch (knit fabric stretch guides: single jersey
 *   15-25 %, interlock and ponte ~20 %, fleece and terry 20-30 %), a
 *   woven's 1-5 % (more for crepe, whose twisted yarns give); easeIn from
 *   tailoring practice (wool eases and shrinks in with steam, 6-10 %;
 *   cotton and linen 3-5 %; silks, organza and laminates barely). The cap
 *   and elbow dart rules read these (garmentFullness.capEase, garmentPlan).
 */

import type { ClothMaterial, ClothMaterialName, FabricLook } from '../../types/cloth';

/** A fabric as it is measured. */
interface Measured {
  /** Areal density, g/m². */
  gsm: number;
  /** Thickness, mm. */
  mm: number;
  /** Tensile stiffness at small strain, N/m (E·t). */
  tensile: number;
  /** Flexural rigidity, µN·m (per metre width). */
  bending: number;
  poisson: number;
  friction: number;
  windCd: number;
  give: number;
  easeIn: number;
  damping?: number;
  /** Cross-grain (weft) tensile stiffness relative to warp (default 1). */
  weftScale?: number;
  /** 45° bias tensile stiffness relative to warp (default 1 when isotropic, or 0.5*(1+weftScale)). */
  biasScale?: number;
}

/** The solver's numbers for a measured fabric: E from E·t, and the bend factor that makes `bendFactor E t³ / 12` its measured rigidity. */
function fromMeasured(m: Measured): ClothMaterial {
  const thickness = m.mm / 1000, young = m.tensile / thickness;
  return {
    arealDensity: m.gsm / 1000, young, poisson: m.poisson, thickness, bending: true,
    bendFactor: (12 * m.bending * 1e-6) / (young * thickness ** 3),
    damping: m.damping ?? 0.2, friction: m.friction, windCd: m.windCd, give: m.give, easeIn: m.easeIn,
    ...(m.weftScale !== undefined ? { weftScale: m.weftScale } : {}),
    ...(m.biasScale !== undefined ? { biasScale: m.biasScale } : {}),
  };
}

/*
 * Damping 0.2 throughout. At MuJoCo's lighter defaults a tensioned sheet on a
 * fine mesh rang itself apart, and at 0.05 a shade sail still grew a flutter
 * that tore it loose after ~15 s, calm or windy. Damping does not change where
 * cloth comes to rest (the sail's corner loads were the same), only whether
 * it gets there. Cloth is heavily damped in life too: it does not ring.
 */
const TUNED = {
  // Knitted HDPE shade cloth. Open, so it takes less of the wind; a membrane
  // with no bending stiffness worth paying for.
  shadeCloth: { arealDensity: 0.185, young: 1e7, poisson: 0.3, thickness: 0.0008, bending: false, damping: 0.2, friction: 0.6, windCd: 0.8, give: 0.05, easeIn: 0 },
} satisfies Record<string, ClothMaterial>;

/*
 * The first garment fabrics, once tuned by hand on the presets, now as
 * measured. Their stretch and weight were about right; their bending was the
 * solid-plate E t^3 / 12 of a sheet modelled up to 1.5 mm thick, 30 to 140
 * times what cloth measures (woven 1125 uN.m against shirting's ~8; taffeta
 * 500, denim 730, velvet 850, leather 2900), so a shirt hung like card and
 * a collar stood up on its own. Each bending figure here is the KES-F or
 * FAST rigidity for that cloth, checked against its Peirce bending length
 * c = (D / w)^(1/3) (F. T. Peirce, "The handle of cloth as a measurable
 * quantity", J. Text. Inst. 21, 1930; the cantilever test of BS 3356):
 * shirting ~1.6 cm, taffeta ~2.6, velvet ~2.2, denim ~3.4, duck ~4.2,
 * garment leather ~3.9. Thicknesses are the cloth's caliper (shirting 0.28
 * mm, not 1.5), with the stretch E t kept as it was.
 */
const RECALIBRATED = {
  // 160 g/m2 cotton jersey, a t-shirt: 0.8 mm. Its yarn loops slide when
  // bent: ~11 uN.m (Peirce bending length ~1.9 cm), a tenth of a solid plate
  // of its stretch and thickness; as a solid plate, a folded hood sprang back
  // up like neoprene, and modelled 2 mm thick it could not follow the form
  // into the armpit. Unchanged.
  jersey: { gsm: 160, mm: 0.8, tensile: 2000, bending: 10.67, poisson: 0.2, friction: 0.6, windCd: 1.2, give: 0.15, easeIn: 0, weftScale: 0.45, biasScale: 0.6 },
  // 2x2 rib knit: heavier and softer to stretch across the wales, for cuffs, waistbands, socks and close-fitting tops.
  rib: { gsm: 220, mm: 1.2, tensile: 1800, bending: 15, poisson: 0.25, friction: 0.65, windCd: 1.2, give: 0.35, easeIn: 0, weftScale: 0.3, biasScale: 0.5 },
  // Elastane (spandex, Lycra) jersey: soft to stretch, and gives up to 60%.
  spandex: { gsm: 190, mm: 0.7, tensile: 560, bending: 6, poisson: 0.35, friction: 0.65, windCd: 1.2, give: 0.6, easeIn: 0, weftScale: 0.65, biasScale: 0.7 },
  // Shirting or poplin.
  woven: { gsm: 120, mm: 0.28, tensile: 6000, bending: 8, poisson: 0.2, friction: 0.5, windCd: 1.2, give: 0.02, easeIn: 0.06, weftScale: 0.9, biasScale: 0.45 },
  // 12 oz cotton duck.
  canvas: { gsm: 400, mm: 0.8, tensile: 10000, bending: 300, poisson: 0.25, friction: 0.7, windCd: 1.2, give: 0.01, easeIn: 0.03, weftScale: 0.95, biasScale: 0.55 },
  // 55 g/m2 marine ripstop nylon: ultralight, tight plain weave with a reinforcing grid, crisp in the wind. Its bending was right; unchanged.
  ripstop: { gsm: 55, mm: 0.2, tensile: 1600, bending: 5.333, poisson: 0.22, friction: 0.30, windCd: 1.25, give: 0.01, easeIn: 0.01, damping: 0.16, weftScale: 0.95, biasScale: 0.6 },
  // 12 oz denim: heavy, stiff, barely gives.
  denim: { gsm: 400, mm: 0.9, tensile: 10800, bending: 150, poisson: 0.25, friction: 0.7, windCd: 1.2, give: 0.02, easeIn: 0.04, weftScale: 0.88, biasScale: 0.5 },
  // Garment leather, about 1 mm: heavy and stiff to bend, no give to speak of.
  leather: { gsm: 700, mm: 1.2, tensile: 24000, bending: 400, poisson: 0.35, friction: 0.8, windCd: 1.2, give: 0.01, easeIn: 0, damping: 0.25 },
  // Silk taffeta: light and crisp, tight plain weave so a full skirt stands out in broad folds rather than bias crinkles.
  taffeta: { gsm: 90, mm: 0.2, tensile: 6000, bending: 35, poisson: 0.2, friction: 0.35, windCd: 1.2, give: 0.01, easeIn: 0.02, weftScale: 0.95, biasScale: 0.8 },
  // Velvet: heavy and soft, its pile thick.
  velvet: { gsm: 300, mm: 1.2, tensile: 4000, bending: 30, poisson: 0.25, friction: 0.8, windCd: 1.2, give: 0.03, easeIn: 0.02, damping: 0.25, weftScale: 0.9, biasScale: 0.5 },
} satisfies Record<string, Measured>;

/** Garment fabrics as measured (see the sources above). */
const MEASURED = {
  // Light and sheer.
  // Silk or polyester chiffon: crepe-twisted yarns, open and limp; floats in folds, takes less air.
  chiffon: { gsm: 40, mm: 0.12, tensile: 3000, bending: 0.8, poisson: 0.2, friction: 0.35, windCd: 1.0, give: 0.04, easeIn: 0.03, weftScale: 0.9, biasScale: 0.4 },
  // Silk or polyester organza: as light, but crisp; stands away in folds and barely eases.
  organza: { gsm: 45, mm: 0.15, tensile: 5000, bending: 4, poisson: 0.2, friction: 0.35, windCd: 1.0, give: 0.01, easeIn: 0.01, weftScale: 0.95, biasScale: 0.5 },
  // Nylon tulle (bridal net): a hexagonal mesh, mostly air; the mesh gives on the bias.
  tulle: { gsm: 25, mm: 0.3, tensile: 1500, bending: 0.6, poisson: 0.3, friction: 0.4, windCd: 0.5, give: 0.12, easeIn: 0, weftScale: 0.75, biasScale: 0.45 },
  // Cotton lawn: fine, light plain weave (blouses, nightwear, linings).
  cottonLawn: { gsm: 75, mm: 0.15, tensile: 4000, bending: 3, poisson: 0.2, friction: 0.5, windCd: 1.2, give: 0.02, easeIn: 0.05, weftScale: 0.9, biasScale: 0.45 },
  // Light and mid wovens.
  // Cotton poplin: shirting, fine cross-ribbed plain weave.
  cottonPoplin: { gsm: 115, mm: 0.22, tensile: 6000, bending: 9, poisson: 0.2, friction: 0.5, windCd: 1.2, give: 0.02, easeIn: 0.04, weftScale: 0.85, biasScale: 0.45 },
  // Chambray: plain weave, coloured warp on a white weft.
  chambray: { gsm: 140, mm: 0.3, tensile: 6000, bending: 10, poisson: 0.2, friction: 0.55, windCd: 1.2, give: 0.02, easeIn: 0.05, weftScale: 0.9, biasScale: 0.45 },
  // Mid-weight linen: crisp, creases, little give.
  linen: { gsm: 185, mm: 0.4, tensile: 8000, bending: 20, poisson: 0.2, friction: 0.55, windCd: 1.2, give: 0.015, easeIn: 0.04, weftScale: 0.92, biasScale: 0.5 },
  // Silk charmeuse: satin face, crepe back; very fluid and slippery.
  silkCharmeuse: { gsm: 90, mm: 0.15, tensile: 3500, bending: 1.5, poisson: 0.25, friction: 0.3, windCd: 1.2, give: 0.03, easeIn: 0.02, weftScale: 0.85, biasScale: 0.35 },
  // Satin (polyester or acetate): long floats, smooth and lustrous, a little body.
  satin: { gsm: 130, mm: 0.25, tensile: 5000, bending: 6, poisson: 0.25, friction: 0.3, windCd: 1.2, give: 0.02, easeIn: 0.02, weftScale: 0.85, biasScale: 0.4 },
  // Crepe (wool or polyester): pebbly, matte, drapes well and gives a little.
  crepe: { gsm: 150, mm: 0.35, tensile: 3500, bending: 5, poisson: 0.3, friction: 0.45, windCd: 1.2, give: 0.05, easeIn: 0.06, weftScale: 0.85, biasScale: 0.4 },
  // Heavier wovens.
  // Cotton twill (drill, chino): firm diagonal weave for trousers and workwear.
  twill: { gsm: 250, mm: 0.55, tensile: 10000, bending: 40, poisson: 0.25, friction: 0.6, windCd: 1.2, give: 0.02, easeIn: 0.04, weftScale: 0.9, biasScale: 0.45 },
  // Corduroy (11 wale): cut-pile ribs, heavy and soft, stiff across the wales.
  corduroy: { gsm: 300, mm: 1.3, tensile: 9000, bending: 45, poisson: 0.25, friction: 0.7, windCd: 1.2, give: 0.03, easeIn: 0.03, damping: 0.25, weftScale: 0.85, biasScale: 0.5 },
  // Worsted wool suiting: smooth, springy, tailors and eases well with steam.
  woolSuiting: { gsm: 260, mm: 0.45, tensile: 7000, bending: 9, poisson: 0.3, friction: 0.55, windCd: 1.2, give: 0.03, easeIn: 0.08, weftScale: 0.9, biasScale: 0.45 },
  // Wool melton (coating): dense, felted, thick; stands away from the body.
  woolMelton: { gsm: 550, mm: 2.5, tensile: 12000, bending: 150, poisson: 0.3, friction: 0.7, windCd: 1.2, give: 0.02, easeIn: 0.05, damping: 0.25 },
  // Wool flannel: brushed, soft and warm; eases well.
  flannel: { gsm: 280, mm: 0.9, tensile: 6000, bending: 15, poisson: 0.3, friction: 0.65, windCd: 1.2, give: 0.03, easeIn: 0.08, weftScale: 0.9, biasScale: 0.5 },
  // Knits.
  // Polyester fleece: a brushed knit, thick and light for its bulk, gives.
  fleece: { gsm: 260, mm: 3.0, tensile: 1500, bending: 15, poisson: 0.3, friction: 0.8, windCd: 1.2, give: 0.25, easeIn: 0, weftScale: 0.5, biasScale: 0.65 },
  // French terry: jersey face, looped back; sweatshirts.
  frenchTerry: { gsm: 300, mm: 1.2, tensile: 2000, bending: 15, poisson: 0.25, friction: 0.7, windCd: 1.2, give: 0.2, easeIn: 0, weftScale: 0.5, biasScale: 0.65 },
  // Ponte di Roma: a firm double knit, holds its shape; gives moderately.
  ponte: { gsm: 320, mm: 1.0, tensile: 3000, bending: 18, poisson: 0.25, friction: 0.6, windCd: 1.2, give: 0.2, easeIn: 0, weftScale: 0.6, biasScale: 0.7 },
  // Interfaced and padded.
  // A shirting fused to a woven interfacing: what a collar band, cuff or facing is cut as; stiff, no ease.
  fusibleWoven: { gsm: 160, mm: 0.45, tensile: 9000, bending: 60, poisson: 0.2, friction: 0.5, windCd: 1.2, give: 0.01, easeIn: 0.02, weftScale: 0.95, biasScale: 0.6 },
  // A jersey fused to a knit (tricot) interfacing: firmer, still gives a little.
  fusibleKnit: { gsm: 200, mm: 0.9, tensile: 3500, bending: 25, poisson: 0.25, friction: 0.55, windCd: 1.2, give: 0.06, easeIn: 0, weftScale: 0.65, biasScale: 0.75 },
  // Quilted: a nylon shell and lining over ~100 g/m² batting, stitched through; a puffer's or a gilet's.
  quilted: { gsm: 350, mm: 6, tensile: 8000, bending: 400, poisson: 0.25, friction: 0.6, windCd: 1.2, give: 0.01, easeIn: 0.01, damping: 0.3 },
} satisfies Record<string, Measured>;

export const CLOTH_MATERIALS: Record<ClothMaterialName, ClothMaterial> = {
  ...(Object.fromEntries(Object.entries(RECALIBRATED).map(([k, m]) => [k, fromMeasured(m)])) as Record<keyof typeof RECALIBRATED, ClothMaterial>),
  ...TUNED,
  ...(Object.fromEntries(Object.entries(MEASURED).map(([k, m]) => [k, fromMeasured(m)])) as Record<keyof typeof MEASURED, ClothMaterial>),
};

/** The families fabrics are listed in, in order. */
export const FABRIC_GROUPS = ['Knits', 'Sheer and light', 'Shirting and dress', 'Heavier wovens', 'Wool', 'Interfaced and padded', 'Outdoor and technical'] as const;
export type FabricGroup = (typeof FABRIC_GROUPS)[number];

/** Each built-in fabric's name in the editor and its family. */
export const FABRIC_INFO: Record<ClothMaterialName, { label: string; group: FabricGroup }> = {
  jersey: { label: 'Jersey', group: 'Knits' },
  rib: { label: 'Rib knit', group: 'Knits' },
  spandex: { label: 'Spandex', group: 'Knits' },
  fleece: { label: 'Fleece', group: 'Knits' },
  frenchTerry: { label: 'French terry', group: 'Knits' },
  ponte: { label: 'Ponte', group: 'Knits' },
  chiffon: { label: 'Chiffon', group: 'Sheer and light' },
  organza: { label: 'Organza', group: 'Sheer and light' },
  tulle: { label: 'Tulle', group: 'Sheer and light' },
  cottonLawn: { label: 'Cotton lawn', group: 'Sheer and light' },
  silkCharmeuse: { label: 'Silk charmeuse', group: 'Sheer and light' },
  woven: { label: 'Woven', group: 'Shirting and dress' },
  cottonPoplin: { label: 'Cotton poplin', group: 'Shirting and dress' },
  chambray: { label: 'Chambray', group: 'Shirting and dress' },
  linen: { label: 'Linen', group: 'Shirting and dress' },
  satin: { label: 'Satin', group: 'Shirting and dress' },
  crepe: { label: 'Crepe', group: 'Shirting and dress' },
  taffeta: { label: 'Taffeta', group: 'Shirting and dress' },
  twill: { label: 'Cotton twill', group: 'Heavier wovens' },
  denim: { label: 'Denim', group: 'Heavier wovens' },
  corduroy: { label: 'Corduroy', group: 'Heavier wovens' },
  canvas: { label: 'Canvas', group: 'Heavier wovens' },
  velvet: { label: 'Velvet', group: 'Heavier wovens' },
  leather: { label: 'Leather', group: 'Heavier wovens' },
  woolSuiting: { label: 'Wool suiting', group: 'Wool' },
  flannel: { label: 'Wool flannel', group: 'Wool' },
  woolMelton: { label: 'Wool melton (coating)', group: 'Wool' },
  fusibleWoven: { label: 'Fused (woven interfacing)', group: 'Interfaced and padded' },
  fusibleKnit: { label: 'Fused (knit interfacing)', group: 'Interfaced and padded' },
  quilted: { label: 'Quilted / padded', group: 'Interfaced and padded' },
  ripstop: { label: 'Ripstop nylon', group: 'Outdoor and technical' },
  shadeCloth: { label: 'Shade cloth', group: 'Outdoor and technical' },
};

/** A fabric's name as people read it: a built-in one's label, a scene fabric's own name. */
export const fabricLabel = (name: string): string => (Object.hasOwn(FABRIC_INFO, name) ? FABRIC_INFO[name as ClothMaterialName].label : name);

/**
 * How each built-in fabric catches the light: pure data shared by the renderer,
 * the fabric editor and MCP (physics_list_fabrics). Sheer fabrics carry
 * `transmission`; napped / cut-pile fabrics carry `pile`.
 */
export const BUILT_IN_FABRIC_LOOK: Record<ClothMaterialName, FabricLook> = {
  jersey: { roughness: 0.95, sheen: 0.3 },
  rib: { roughness: 0.95, sheen: 0.35 },
  spandex: { roughness: 0.45, clearcoat: 0.15, sheen: 0.4 },
  woven: { roughness: 0.85 },
  canvas: { roughness: 1 },
  ripstop: { roughness: 0.35, clearcoat: 0.12, sheen: 0.25 },
  shadeCloth: { roughness: 0.9, transmission: 0.25 },
  denim: { roughness: 0.9 },
  leather: { roughness: 0.45, clearcoat: 0.5 },
  taffeta: { roughness: 0.3, sheen: 0.5 },
  velvet: { roughness: 1, sheen: 1, pile: 0.85 },
  chiffon: { roughness: 0.6, sheen: 0.35, transmission: 0.55 },
  organza: { roughness: 0.35, sheen: 0.45, transmission: 0.65 },
  tulle: { roughness: 0.7, sheen: 0.2, transmission: 0.75 },
  cottonLawn: { roughness: 0.85, transmission: 0.12 },
  cottonPoplin: { roughness: 0.75, sheen: 0.1 },
  chambray: { roughness: 0.9 },
  linen: { roughness: 0.95 },
  silkCharmeuse: { roughness: 0.2, sheen: 0.8 },
  satin: { roughness: 0.15, clearcoat: 0.2, sheen: 0.7 },
  crepe: { roughness: 0.95, sheen: 0.1 },
  twill: { roughness: 0.9 },
  corduroy: { roughness: 1, sheen: 0.7, pile: 0.65 },
  woolSuiting: { roughness: 0.8, sheen: 0.15 },
  woolMelton: { roughness: 1, sheen: 0.2, pile: 0.25 },
  flannel: { roughness: 1, sheen: 0.3, pile: 0.4 },
  fleece: { roughness: 1, sheen: 0.5, pile: 0.75 },
  frenchTerry: { roughness: 0.95, sheen: 0.3 },
  ponte: { roughness: 0.8, sheen: 0.2 },
  fusibleWoven: { roughness: 0.8 },
  fusibleKnit: { roughness: 0.9, sheen: 0.2 },
  quilted: { roughness: 0.4, clearcoat: 0.15, sheen: 0.3 },
};

/**
 * Fusible interfacings, as fused to a shell (InterfacingKind): what each adds
 * to the shell's weight, thickness and stretch, and how many times stiffer to
 * bend the fused composite is than the shell alone. Fusing stiffens bending
 * several times over, more for a woven interfacing than a knit (J. Fan, W.
 * Leeuwner & L. Hunter, "Compatibility of outer and fusible interlining
 * fabrics in tailored garments", Text. Res. J. 67, 1997: composite bending
 * 2-10x the outer's); weights are the trade's light-to-medium fusibles
 * (30-60 g/m2). Fused, the shell no longer gives beyond the interfacing.
 */
export const INTERFACINGS: Record<'woven' | 'knit', { gsm: number; mm: number; tensile: number; bendScale: number; give: number; label: string }> = {
  woven: { gsm: 45, mm: 0.15, tensile: 3000, bendScale: 6, give: 0.01, label: 'Woven fusible interfacing' },
  knit: { gsm: 40, mm: 0.12, tensile: 1200, bendScale: 3, give: 0.08, label: 'Knit fusible interfacing' },
};

/** A fabric fused to interfacing `kind`: the composite's numbers. */
export function fused(m: ClothMaterial, kind: 'woven' | 'knit'): ClothMaterial {
  const f = INTERFACINGS[kind];
  const thickness = m.thickness + f.mm / 1000, tensile = m.young * m.thickness + f.tensile;
  const young = tensile / thickness;
  const bending = ((m.bendFactor ?? 1) * m.young * m.thickness ** 3 / 12) * f.bendScale;
  return {
    ...m, arealDensity: m.arealDensity + f.gsm / 1000, thickness, young,
    bendFactor: (12 * bending) / (young * thickness ** 3),
    give: Math.min(m.give, f.give), easeIn: Math.min(m.easeIn, 0.02),
  };
}

/**
 * A shell fabric backed by an unfused lining: combined areal density and caliper
 * thickness, parallel membrane tensile stiffness (0.85 slip factor on the lining),
 * unfused parallel-plate bending rigidity (B_outer + B_lining), and mass-weighted
 * damping.
 */
export function lined(outer: ClothMaterial, lining: ClothMaterial): ClothMaterial {
  const arealDensity = outer.arealDensity + lining.arealDensity;
  const thickness = outer.thickness + lining.thickness;
  const tensile = outer.young * outer.thickness + 0.85 * lining.young * lining.thickness;
  const young = tensile / thickness;
  const outerB = ((outer.bendFactor ?? 1) * outer.young * outer.thickness ** 3) / 12;
  const liningB = ((lining.bendFactor ?? 1) * lining.young * lining.thickness ** 3) / 12;
  const bending = outerB + liningB;
  const damping = arealDensity > 0
    ? (outer.arealDensity * outer.damping + lining.arealDensity * lining.damping) / arealDensity
    : outer.damping;
  return {
    ...outer,
    arealDensity,
    thickness,
    young,
    bendFactor: (12 * bending) / (young * thickness ** 3),
    damping,
  };
}
