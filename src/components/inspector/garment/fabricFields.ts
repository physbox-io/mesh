import type { ClothMaterial, ResolvedFabricLook } from '../../../types/cloth';
import { FABRIC_LIMITS, FABRIC_LOOK_LIMITS } from '../../../utils/cloth/clothFabrics';

type NumberKey = keyof typeof FABRIC_LIMITS;
type LookKey = keyof typeof FABRIC_LOOK_LIMITS;

export interface FabricNumberField {
  key: NumberKey;
  label: string;
  unit: string;
  scale: number;
  decimals: number;
  min: number;
  max: number;
  tip: string;
}

/**
 * A fabric's numbers as the fabric editor shows them, each a materialOverrides
 * field (as MCP writes it) in the units fabric is talked about in: weight in
 * g/m², thickness in mm, stretch and ease in %. `scale` takes the stored value
 * to the shown one; `min`/`max` are in stored SI units (allowing stiff buckram
 * 1.5e8 Pa and visor boards 1e9+ Pa up to 1e10 Pa).
 */
export const FABRIC_FIELDS: FabricNumberField[] = ([
  { key: 'arealDensity', label: 'Weight', unit: 'g/m²', scale: 1000, decimals: 0, tip: 'Areal density: what a square metre of it weighs' },
  { key: 'thickness', label: 'Thickness', unit: 'mm', scale: 1000, decimals: 2, tip: 'How thick it is; with the modulus, sets how hard it is to stretch and bend' },
  { key: 'young', label: 'Stretch modulus', unit: 'MPa', scale: 1e-6, decimals: 2, tip: "Young's modulus: times the thickness, how hard it is to stretch (N/m)" },
  { key: 'weftScale', label: 'Weft stiffness', unit: '×', scale: 1, decimals: 2, tip: 'Cross-grain (weft) stretch stiffness relative to warp (1 = isotropic, <1 = stretchier across)' },
  { key: 'biasScale', label: 'Bias stiffness', unit: '×', scale: 1, decimals: 2, tip: '45° bias stretch stiffness relative to warp (1 = isotropic, <1 = gives on the bias)' },
  { key: 'bendFactor', label: 'Bend factor', unit: '×', scale: 1, decimals: 3, tip: 'Bending stiffness over a solid sheet of the same modulus and thickness: yarns slide when cloth bends, so well under 1' },
  { key: 'poisson', label: 'Poisson ratio', unit: '', scale: 1, decimals: 2, tip: 'How much it narrows across as it is stretched along' },
  { key: 'give', label: 'Give', unit: '%', scale: 100, decimals: 1, tip: 'How far it stretches to take a shape it was not cut to: a knit goes over a bust or an elbow as it is; under 6% the garment is darted there' },
  { key: 'easeIn', label: 'Ease-in', unit: '%', scale: 100, decimals: 1, tip: "How much longer than its seam an edge of it can be eased in (a sleeve's cap); what it cannot, a dart takes up" },
  { key: 'friction', label: 'Friction', unit: '', scale: 1, decimals: 2, tip: 'Against itself, other cloth and bodies: silks low, napped cloth high' },
  { key: 'windCd', label: 'Air drag', unit: '', scale: 1, decimals: 2, tip: 'Drag coefficient square on to the wind: about 1.2 closed, less for a sheer or a net' },
  { key: 'damping', label: 'Damping', unit: '%', scale: 100, decimals: 0, tip: 'How quickly it stops swinging' },
] as const).map((f) => ({ ...f, min: FABRIC_LIMITS[f.key].min, max: FABRIC_LIMITS[f.key].max }));

/** A number as the field shows it. */
export const shownValue = (m: ClothMaterial, key: NumberKey) =>
  key === 'biasScale' ? (m.biasScale ?? 0.5 * (1 + (m.weftScale ?? 1))) : (m[key] ?? 1);

/** A fabric's surface look sliders (0..100%). */
export const FABRIC_LOOK_FIELDS: { key: LookKey; label: string; tip: string }[] = [
  { key: 'roughness', label: 'Roughness', tip: 'Surface roughness: 0% mirror-smooth, 100% matte' },
  { key: 'sheen', label: 'Sheen', tip: 'Grazing-angle cloth sheen (silk, velvet, knits)' },
  { key: 'clearcoat', label: 'Clearcoat', tip: 'Glossy top coat (leather, satin, coated nylon)' },
  { key: 'metalness', label: 'Metallic', tip: 'Metallic reflectance (lamé, metallic brocade, lurex)' },
  { key: 'sparkle', label: 'Sparkle', tip: 'Micro-glint shimmer (sequins, glitter, lurex threads)' },
  { key: 'transmission', label: 'Sheer', tip: 'Optical translucency (chiffon, organza, tulle, lace)' },
  { key: 'pile', label: 'Pile', tip: 'Fuzzy cut-pile plushness (velvet, corduroy, fleece)' },
];

/** A look value as the field shows it. */
export const shownLookValue = (l: ResolvedFabricLook, key: LookKey) => l[key];
